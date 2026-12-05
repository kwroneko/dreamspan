// Per-connection request concurrency, sliding-window rate limit, and provider Retry-After pause
// queue (ARCHITECTURE §6). Every outgoing request on a saved connection shares this queue, and
// each limit independently chooses whether it applies to all endpoints ("all", default) or only
// inference requests ("inference", leaving models, prices, and token counting unrestricted).
import type { LimitScope, RateLimit } from "@dreamspan/shared/providers.ts"
import { Data, Effect } from "effect"

/** Node's maximum safe setTimeout delay (2^31 - 1 ms, ~24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647

type RequestKind = "inference" | "auxiliary"

export class ConnectionPausedError extends Data.TaggedError("ConnectionPausedError")<{
  readonly retryAfterMs: number
  readonly message: string
}> {}

const pausedError = (retryAfterMs: number) =>
  new ConnectionPausedError({
    retryAfterMs,
    message: `the provider asked to wait ${Math.ceil(retryAfterMs / 1000)} s`
  })

export interface ConnectionLimits {
  readonly maxConcurrent: number | null
  readonly maxConcurrentScope?: LimitScope
  readonly rateLimit: RateLimit | null
}

interface SlotHandle {
  /** Updates this request's rate-limit timestamp to now (e.g. after waiting on cold-cache stagger). */
  readonly touch: () => void
  /** Releases the concurrency slot; idempotent. */
  readonly release: () => void
}

interface Stamp {
  at: number
  readonly kind: RequestKind
}

interface Waiter {
  readonly kind: RequestKind
  readonly maxPauseMs: number | null
  readonly onPause?: ((delayMs: number) => void) | undefined
  pauseAnnounced: boolean
  readonly resume: (
    result: { readonly ok: true; readonly handle: SlotHandle } | { readonly ok: false; readonly retryAfterMs: number }
  ) => void
}

interface ConnectionState {
  maxConcurrent: number | null
  maxConcurrentScope: LimitScope
  rateLimit: RateLimit | null
  rateLimitScope: LimitScope
  activeInference: number
  activeAuxiliary: number
  /** Start timestamps of admitted requests within the sliding window, kept in non-decreasing order. */
  timestamps: Array<Stamp>
  pausedUntil: { inference: number; auxiliary: number }
  queue: Array<Waiter>
  timer: ReturnType<typeof setTimeout> | null
  timerAt: number | null
}

const concurrencyScopeOf = (limits: ConnectionLimits): LimitScope => limits.maxConcurrentScope ?? "all"
const rateLimitScopeOf = (limits: ConnectionLimits): LimitScope => limits.rateLimit?.scope ?? "all"

const sameRateLimit = (a: RateLimit | null, b: RateLimit | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.requests === b.requests &&
    a.windowS === b.windowS &&
    (a.scope ?? "all") === (b.scope ?? "all"))

const sameLimits = (state: ConnectionState, limits: ConnectionLimits): boolean =>
  state.maxConcurrent === limits.maxConcurrent &&
  state.maxConcurrentScope === concurrencyScopeOf(limits) &&
  sameRateLimit(state.rateLimit, limits.rateLimit)

export interface ConnectionLimiter {
  /** Updates a connection's limits and immediately wakes any queued requests that can now proceed. */
  readonly configure: (connectionId: string, limits: ConnectionLimits) => void
  /** Clears limits and pause state for a deleted connection, waking any queued waiters. */
  readonly clear: (connectionId: string) => void
  /** Extends a provider-requested Retry-After pause on this connection. */
  readonly pause: (connectionId: string, retryAfterMs: number, kind?: RequestKind) => void
  /** Whether a provider-requested Retry-After pause is currently active on this connection. */
  readonly isPaused: (connectionId: string, kind?: RequestKind) => boolean
  /** Runs `use` holding one concurrency and rate-limit slot for `connectionId`, queueing in arrival order. */
  readonly withSlot: <A, E, R>(
    connectionId: string,
    limits: ConnectionLimits,
    use: (slot: Pick<SlotHandle, "touch">) => Effect.Effect<A, E, R>,
    options?: {
      readonly kind?: RequestKind
      readonly maxPauseMs?: number | null
      readonly onPause?: (delayMs: number) => void
    }
  ) => Effect.Effect<A, E | ConnectionPausedError, R>
  /** Promise/AbortSignal acquisition sharing the same per-connection queue (for gated fetch wrappers). */
  readonly acquireAsync: (
    connectionId: string,
    limits: ConnectionLimits,
    options?: {
      readonly kind?: RequestKind
      readonly signal?: AbortSignal | null
      readonly maxPauseMs?: number | null
    }
  ) => Promise<SlotHandle>
  /** Cancels all pending wake timers on shutdown. */
  readonly dispose: () => void
}

export const makeConnectionLimiter = (now: () => number = Date.now): ConnectionLimiter => {
  const states = new Map<string, ConnectionState>()
  let disposed = false

  const clearTimer = (state: ConnectionState) => {
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
      state.timerAt = null
    }
  }

  const pruneStamps = (state: ConnectionState, t: number) => {
    if (state.rateLimit === null) {
      if (state.timestamps.length > 0) state.timestamps.length = 0
      return
    }
    const cutoff = t - state.rateLimit.windowS * 1000
    while (state.timestamps.length > 0 && state.timestamps[0]!.at <= cutoff) {
      state.timestamps.shift()
    }
  }

  const cleanupIfIdle = (connectionId: string, state: ConnectionState) => {
    const t = now()
    pruneStamps(state, t)
    if (
      state.activeInference === 0 &&
      state.activeAuxiliary === 0 &&
      state.queue.length === 0 &&
      state.pausedUntil.inference <= t &&
      state.pausedUntil.auxiliary <= t &&
      state.timestamps.length === 0
    ) {
      clearTimer(state)
      if (states.get(connectionId) === state) states.delete(connectionId)
    }
  }

  const scheduleWake = (connectionId: string, state: ConnectionState, targetAt: number) => {
    if (disposed) return
    if (state.timer !== null && state.timerAt !== null && state.timerAt <= targetAt) return
    clearTimer(state)
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, targetAt - now()))
    state.timerAt = targetAt
    state.timer = setTimeout(() => {
      state.timer = null
      state.timerAt = null
      if (disposed) return
      drain(connectionId, state)
      cleanupIfIdle(connectionId, state)
    }, delay)
    // Don't keep a test or shutting-down process alive solely for an unreferenced timer.
    state.timer.unref?.()
  }

  const drain = (connectionId: string, state: ConnectionState) => {
    let inferenceBlocked = false
    let auxiliaryBlocked = false
    let nextWakeAt: number | null = null

    const noteWake = (at: number) => {
      if (nextWakeAt === null || at < nextWakeAt) nextWakeAt = at
    }

    let i = 0
    while (i < state.queue.length) {
      const waiter = state.queue[i]!
      const kind = waiter.kind
      if (kind === "inference" ? inferenceBlocked : auxiliaryBlocked) {
        i++
        continue
      }

      const t = now()
      const pauseTarget = state.pausedUntil[kind]
      const pauseWait = pauseTarget - t
      if (pauseWait > 0) {
        if (waiter.maxPauseMs !== null && pauseWait > waiter.maxPauseMs) {
          state.queue.splice(i, 1)
          waiter.resume({ ok: false, retryAfterMs: pauseWait })
          continue
        }
        if (!waiter.pauseAnnounced) {
          waiter.pauseAnnounced = true
          waiter.onPause?.(pauseWait)
        }
        noteWake(pauseTarget)
        if (kind === "inference") inferenceBlocked = true
        else auxiliaryBlocked = true
        i++
        continue
      }

      const cappedByConcurrency =
        state.maxConcurrent !== null &&
        (state.maxConcurrentScope === "all"
          ? state.activeInference + state.activeAuxiliary >= state.maxConcurrent
          : kind === "inference" && state.activeInference >= state.maxConcurrent)
      if (cappedByConcurrency) {
        if (state.maxConcurrentScope === "all") {
          inferenceBlocked = true
          auxiliaryBlocked = true
        } else {
          inferenceBlocked = true
        }
        i++
        continue
      }

      pruneStamps(state, t)
      let rateUnlockAt: number | null = null
      if (state.rateLimit !== null && (state.rateLimitScope === "all" || kind === "inference")) {
        const relevant =
          state.rateLimitScope === "all" ? state.timestamps : state.timestamps.filter((s) => s.kind === "inference")
        if (relevant.length >= state.rateLimit.requests) {
          const windowMs = state.rateLimit.windowS * 1000
          rateUnlockAt = relevant[relevant.length - state.rateLimit.requests]!.at + windowMs
        }
      }
      if (rateUnlockAt !== null) {
        noteWake(rateUnlockAt)
        if (state.rateLimitScope === "all") {
          inferenceBlocked = true
          auxiliaryBlocked = true
        } else {
          inferenceBlocked = true
        }
        i++
        continue
      }

      state.queue.splice(i, 1)
      if (kind === "inference") state.activeInference += 1
      else state.activeAuxiliary += 1
      const stamp: Stamp | null = state.rateLimit !== null ? { at: t, kind } : null
      if (stamp !== null) state.timestamps.push(stamp)

      let released = false
      const handle: SlotHandle = {
        touch: () => {
          if (stamp === null || state.rateLimit === null) return
          const updated = now()
          if (updated <= stamp.at) return
          const idx = state.timestamps.indexOf(stamp)
          if (idx !== -1) state.timestamps.splice(idx, 1)
          stamp.at = updated
          state.timestamps.push(stamp)
        },
        release: () => {
          if (released) return
          released = true
          if (kind === "inference") state.activeInference = Math.max(0, state.activeInference - 1)
          else state.activeAuxiliary = Math.max(0, state.activeAuxiliary - 1)
          drain(connectionId, state)
          cleanupIfIdle(connectionId, state)
        }
      }
      waiter.resume({ ok: true, handle })
    }

    if (nextWakeAt !== null) {
      scheduleWake(connectionId, state, nextWakeAt)
    } else if (state.queue.length === 0) {
      clearTimer(state)
    }
  }

  const applyLimits = (state: ConnectionState, limits: ConnectionLimits) => {
    state.maxConcurrent = limits.maxConcurrent
    state.maxConcurrentScope = concurrencyScopeOf(limits)
    state.rateLimit = limits.rateLimit
    state.rateLimitScope = rateLimitScopeOf(limits)
    if (limits.rateLimit === null) state.timestamps.length = 0
    clearTimer(state)
  }

  const ensureState = (connectionId: string, limits?: ConnectionLimits): ConnectionState => {
    let state = states.get(connectionId)
    if (!state) {
      state = {
        maxConcurrent: limits?.maxConcurrent ?? null,
        maxConcurrentScope: limits ? concurrencyScopeOf(limits) : "all",
        rateLimit: limits?.rateLimit ?? null,
        rateLimitScope: limits ? rateLimitScopeOf(limits) : "all",
        activeInference: 0,
        activeAuxiliary: 0,
        timestamps: [],
        pausedUntil: { inference: 0, auxiliary: 0 },
        queue: [],
        timer: null,
        timerAt: null
      }
      states.set(connectionId, state)
    } else if (limits !== undefined && !sameLimits(state, limits)) {
      applyLimits(state, limits)
    }
    return state
  }

  const configure: ConnectionLimiter["configure"] = (connectionId, limits) => {
    const existing = states.get(connectionId)
    if (!existing) return
    if (sameLimits(existing, limits)) return
    applyLimits(existing, limits)
    drain(connectionId, existing)
    cleanupIfIdle(connectionId, existing)
  }

  const clear: ConnectionLimiter["clear"] = (connectionId) => {
    const existing = states.get(connectionId)
    if (!existing) return
    existing.maxConcurrent = null
    existing.maxConcurrentScope = "all"
    existing.rateLimit = null
    existing.rateLimitScope = "all"
    existing.pausedUntil.inference = 0
    existing.pausedUntil.auxiliary = 0
    existing.timestamps.length = 0
    clearTimer(existing)
    drain(connectionId, existing)
    cleanupIfIdle(connectionId, existing)
  }

  const pause: ConnectionLimiter["pause"] = (connectionId, retryAfterMs, kind = "inference") => {
    if (retryAfterMs <= 0) return
    const state = ensureState(connectionId)
    const until = now() + retryAfterMs
    if (until > state.pausedUntil[kind]) state.pausedUntil[kind] = until
    if (kind === "inference" && (state.maxConcurrentScope === "all" || state.rateLimitScope === "all")) {
      if (until > state.pausedUntil.auxiliary) state.pausedUntil.auxiliary = until
    }
  }

  const isPaused: ConnectionLimiter["isPaused"] = (connectionId, kind = "inference") => {
    const state = states.get(connectionId)
    return state !== undefined && state.pausedUntil[kind] > now()
  }

  const withSlot: ConnectionLimiter["withSlot"] = (connectionId, limits, use, options) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const state = ensureState(connectionId, limits)
        let acquired: SlotHandle | null = null
        const wait = Effect.callback<SlotHandle, ConnectionPausedError>((resume) => {
          const waiter: Waiter = {
            kind: options?.kind ?? "inference",
            maxPauseMs: options?.maxPauseMs ?? null,
            onPause: options?.onPause,
            pauseAnnounced: false,
            resume: (result) => {
              if (result.ok) {
                acquired = result.handle
                resume(Effect.succeed(result.handle))
              } else {
                resume(Effect.fail(pausedError(result.retryAfterMs)))
              }
            }
          }
          state.queue.push(waiter)
          drain(connectionId, state)
          return Effect.sync(() => {
            const index = state.queue.indexOf(waiter)
            if (index !== -1) {
              state.queue.splice(index, 1)
              drain(connectionId, state)
              cleanupIfIdle(connectionId, state)
            }
          })
        })
        const handle = yield* restore(wait).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              acquired?.release()
            })
          )
        )
        return yield* restore(use({ touch: handle.touch })).pipe(Effect.ensuring(Effect.sync(handle.release)))
      })
    )

  const acquireAsync: ConnectionLimiter["acquireAsync"] = (connectionId, limits, options) => {
    const signal = options?.signal ?? null
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"))
    }
    return new Promise<SlotHandle>((resolve, reject) => {
      const state = ensureState(connectionId, limits)
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        const index = state.queue.indexOf(waiter)
        if (index !== -1) {
          state.queue.splice(index, 1)
          drain(connectionId, state)
          cleanupIfIdle(connectionId, state)
        }
        reject(signal!.reason ?? new DOMException("The operation was aborted.", "AbortError"))
      }
      const waiter: Waiter = {
        kind: options?.kind ?? "inference",
        maxPauseMs: options?.maxPauseMs ?? null,
        pauseAnnounced: false,
        resume: (result) => {
          if (settled) {
            if (result.ok) result.handle.release()
            return
          }
          settled = true
          signal?.removeEventListener("abort", onAbort)
          if (result.ok) resolve(result.handle)
          else reject(pausedError(result.retryAfterMs))
        }
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      state.queue.push(waiter)
      drain(connectionId, state)
    })
  }

  const dispose: ConnectionLimiter["dispose"] = () => {
    disposed = true
    for (const state of states.values()) clearTimer(state)
    states.clear()
  }

  return { configure, clear, pause, isPaused, withSlot, acquireAsync, dispose }
}
