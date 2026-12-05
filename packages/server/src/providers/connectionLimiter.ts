// Per-connection request concurrency, sliding-window rate limit, and provider Retry-After pause
// queue (ARCHITECTURE §6). Every outgoing request on a saved connection shares this queue so
// `maxConcurrent` and `rateLimit` hold across chat streams, agent turns, summaries, decisions,
// model/endpoint/price fetches, and remote token counting.
import type { RateLimit } from "@dreamspan/shared/providers.ts"
import { Data, Effect } from "effect"

/** Node's maximum safe setTimeout delay (2^31 - 1 ms, ~24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647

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
}

interface Waiter {
  readonly maxPauseMs: number | null
  readonly onPause?: ((delayMs: number) => void) | undefined
  pauseAnnounced: boolean
  readonly resume: (
    result: { readonly ok: true; readonly handle: SlotHandle } | { readonly ok: false; readonly retryAfterMs: number }
  ) => void
}

interface ConnectionState {
  maxConcurrent: number | null
  rateLimit: RateLimit | null
  active: number
  /** Start timestamps of admitted requests within the sliding window, kept in non-decreasing order. */
  timestamps: Array<Stamp>
  pausedUntil: number
  queue: Array<Waiter>
  timer: ReturnType<typeof setTimeout> | null
  timerAt: number | null
}

const sameRateLimit = (a: RateLimit | null, b: RateLimit | null): boolean =>
  a === b || (a !== null && b !== null && a.requests === b.requests && a.windowS === b.windowS)

const sameLimits = (state: ConnectionState, limits: ConnectionLimits): boolean =>
  state.maxConcurrent === limits.maxConcurrent && sameRateLimit(state.rateLimit, limits.rateLimit)

export interface ConnectionLimiter {
  /** Updates a connection's limits and immediately wakes any queued requests that can now proceed. */
  readonly configure: (connectionId: string, limits: ConnectionLimits) => void
  /** Clears limits and pause state for a deleted connection, waking any queued waiters. */
  readonly clear: (connectionId: string) => void
  /** Extends a provider-requested Retry-After pause on this connection. */
  readonly pause: (connectionId: string, retryAfterMs: number) => void
  /** Whether a provider-requested Retry-After pause is currently active on this connection. */
  readonly isPaused: (connectionId: string) => boolean
  /** Runs `use` holding one concurrency and rate-limit slot for `connectionId`, queueing in arrival order. */
  readonly withSlot: <A, E, R>(
    connectionId: string,
    limits: ConnectionLimits,
    use: (slot: Pick<SlotHandle, "touch">) => Effect.Effect<A, E, R>,
    options?: {
      readonly maxPauseMs?: number | null
      readonly onPause?: (delayMs: number) => void
    }
  ) => Effect.Effect<A, E | ConnectionPausedError, R>
  /** Promise/AbortSignal acquisition sharing the same per-connection queue (for gated fetch wrappers). */
  readonly acquireAsync: (
    connectionId: string,
    limits: ConnectionLimits,
    options?: {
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
    if (state.active === 0 && state.queue.length === 0 && state.pausedUntil <= t && state.timestamps.length === 0) {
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
    while (state.queue.length > 0) {
      if (state.maxConcurrent !== null && state.active >= state.maxConcurrent) {
        break
      }

      const t = now()
      const head = state.queue[0]!

      const pauseWait = state.pausedUntil - t
      if (pauseWait > 0) {
        if (head.maxPauseMs !== null && pauseWait > head.maxPauseMs) {
          state.queue.shift()
          head.resume({ ok: false, retryAfterMs: pauseWait })
          continue
        }
        if (!head.pauseAnnounced) {
          head.pauseAnnounced = true
          head.onPause?.(pauseWait)
        }
        scheduleWake(connectionId, state, state.pausedUntil)
        break
      }

      pruneStamps(state, t)
      if (state.rateLimit !== null && state.timestamps.length >= state.rateLimit.requests) {
        const windowMs = state.rateLimit.windowS * 1000
        const unlockAt = state.timestamps[state.timestamps.length - state.rateLimit.requests]!.at + windowMs
        scheduleWake(connectionId, state, unlockAt)
        break
      }

      state.queue.shift()
      state.active += 1
      const stamp: Stamp | null = state.rateLimit !== null ? { at: t } : null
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
          state.active = Math.max(0, state.active - 1)
          drain(connectionId, state)
          cleanupIfIdle(connectionId, state)
        }
      }
      head.resume({ ok: true, handle })
    }

    if (state.queue.length === 0) {
      clearTimer(state)
    }
  }

  const ensureState = (connectionId: string, limits?: ConnectionLimits): ConnectionState => {
    let state = states.get(connectionId)
    if (!state) {
      state = {
        maxConcurrent: limits?.maxConcurrent ?? null,
        rateLimit: limits?.rateLimit ?? null,
        active: 0,
        timestamps: [],
        pausedUntil: 0,
        queue: [],
        timer: null,
        timerAt: null
      }
      states.set(connectionId, state)
    } else if (limits !== undefined && !sameLimits(state, limits)) {
      state.maxConcurrent = limits.maxConcurrent
      state.rateLimit = limits.rateLimit
      if (limits.rateLimit === null) state.timestamps.length = 0
      clearTimer(state)
    }
    return state
  }

  const configure: ConnectionLimiter["configure"] = (connectionId, limits) => {
    const existing = states.get(connectionId)
    if (!existing) return
    if (sameLimits(existing, limits)) return
    existing.maxConcurrent = limits.maxConcurrent
    existing.rateLimit = limits.rateLimit
    if (limits.rateLimit === null) existing.timestamps.length = 0
    clearTimer(existing)
    drain(connectionId, existing)
    cleanupIfIdle(connectionId, existing)
  }

  const clear: ConnectionLimiter["clear"] = (connectionId) => {
    const existing = states.get(connectionId)
    if (!existing) return
    existing.maxConcurrent = null
    existing.rateLimit = null
    existing.pausedUntil = 0
    existing.timestamps.length = 0
    clearTimer(existing)
    drain(connectionId, existing)
    cleanupIfIdle(connectionId, existing)
  }

  const pause: ConnectionLimiter["pause"] = (connectionId, retryAfterMs) => {
    if (retryAfterMs <= 0) return
    const state = ensureState(connectionId)
    const until = now() + retryAfterMs
    if (until > state.pausedUntil) state.pausedUntil = until
  }

  const isPaused: ConnectionLimiter["isPaused"] = (connectionId) => {
    const state = states.get(connectionId)
    return state !== undefined && state.pausedUntil > now()
  }

  const withSlot: ConnectionLimiter["withSlot"] = (connectionId, limits, use, options) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const state = ensureState(connectionId, limits)
        let acquired: SlotHandle | null = null
        const wait = Effect.callback<SlotHandle, ConnectionPausedError>((resume) => {
          const waiter: Waiter = {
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
