// Who owns a `ScratchStore`, and for how long (spec/JAVASCRIPT.md §8). Each live stage run,
// Workshop reply or subagent acquires its own for as long as its scope lasts. What it kept is
// dropped at once when the run ends or when something it may use is taken away, also between two
// scripts. Nothing here is stored.
//
//   const scratch = yield* actors.acquire({ permit, scope, tools, onReset: journal.scratchReset })
//   for each `run_js` call:
//     const result = yield* scratch.script(({ store, signal }) =>
//       Effect.promise(() => runJavaScript({ ...options, scratch: store, signal })))
//     ...record the script's step...
//     const report = yield* recorded ? scratch.publish(result.scratch) : scratch.discard(result.scratch)
//     ...give the model `scratchNote(report)` with the result, then `scratch.acknowledge(report)`...
//
// `result.scratch` is missing when the script never started. The signal also ends with the script's
// own fiber, so Stop needs nothing more.
import { Cause, Context, Effect, Exit, Fiber, Layer, Schema, type Scope, Semaphore } from "effect"
import { AppConfig } from "../../config.ts"
import { Reader } from "../../db/Database.ts"
import type { NestedResult } from "../toolExecutor.ts"
import { type ScratchReport, type ScratchReset, type ScratchResetReason, ScratchStore } from "./scratch.ts"
import { isReduced, readAccess, type ScratchActorAccess } from "./scratchAccess.ts"

/** Whose scratch: the same three the script journal keeps a script under. */
export interface ScratchOwner {
  readonly userId: string
  readonly rolloutId: string
  /** The run's receipt scope: the workflow stage where several share the rollout, else null. */
  readonly scope: string | null
}

/** Another live run has this owner. Two must never share a store, and neither may take the other's. */
export class ScratchOwnerLive extends Schema.TaggedError<ScratchOwnerLive>()("ScratchOwnerLive", {
  rolloutId: Schema.String,
  scope: Schema.NullOr(Schema.String)
}) {}

export interface ScratchActorOptions extends ScratchActorAccess {
  readonly scope: string | null
  /** This run replaces one whose scratch is gone, so the first script's report says so. */
  readonly after?: "resumed" | "restarted"
  /**
   * Told of each reset that lost something kept or stopped a script, once it is done. It must not
   * call this actor. A failure is only logged.
   */
  readonly onReset?: (reset: ScratchReset) => Effect.Effect<unknown, unknown>
}

export interface ScratchActor {
  readonly owner: ScratchOwner
  /**
   * Runs one script, after checking what the actor may use. `signal` aborts with the `ScratchReset`
   * as its reason when the run ends, or when access is reduced while this script may hold a copy of
   * what was kept. After the run's end it is aborted from the start.
   */
  readonly script: <A, E, R>(
    body: (script: { readonly store: ScratchStore; readonly signal: AbortSignal }) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
  /** `ScratchStore.publish`, after any check of access under way. */
  readonly publish: (report: ScratchReport) => Effect.Effect<ScratchReport>
  readonly discard: (report: ScratchReport) => Effect.Effect<ScratchReport>
  readonly acknowledge: (report: ScratchReport) => void
  /**
   * For every call that was refused, with `NestedResult.reason`: catches a reduction no write told
   * of. `revoked` always resets, `unavailable` only if access did shrink, and a declined question
   * or bad arguments never do.
   */
  readonly denied: (reason: NestedResult["reason"]) => Effect.Effect<void>
  /** Ends it before its scope does, or with a reason the scope can't know. Only the first end counts. */
  readonly end: (reason: ScratchResetReason) => Effect.Effect<void>
}

interface Live extends ScratchActor {
  readonly store: ScratchStore
  /** Marks what it may use as possibly changed; `check` then reads it. */
  readonly suspect: () => void
  readonly check: Effect.Effect<void>
}

/** An access that can't be read this long counts as reduced. */
const ACCESS_TIMEOUT = "5 seconds"
/** UTF-16 units of a value shown at once. */
const SHOWN_VALUE = 16_384

const keyOf = ({ userId, rolloutId, scope }: ScratchOwner) => JSON.stringify([userId, rolloutId, scope])

export class ScratchActors extends Context.Service<
  ScratchActors,
  {
    /**
     * A store for one live run, gone with the scope: `stopped` when that is interrupted, else
     * `ended`. Acquire it in the run's own scope, never in one that outlives it.
     */
    readonly acquire: (options: ScratchActorOptions) => Effect.Effect<ScratchActor, ScratchOwnerLive, Scope.Scope>
    /** Ends whatever still lives of a run, all its stages, before it is resumed or edited. */
    readonly endRun: (
      run: Pick<ScratchOwner, "userId" | "rolloutId">,
      reason: ScratchResetReason
    ) => Effect.Effect<void>
    /** Something an account may use could have changed (every account's without one): done once each live run is checked. */
    readonly accessChanged: (userId?: string) => Effect.Effect<void>
    /**
     * What a live run keeps now: keys and sizes. Null when it isn't live. The caller has already
     * found this script through a version the viewer may read, and applies its spoiler rules.
     */
    readonly inspect: (owner: ScratchOwner) => Effect.Effect<ReturnType<ScratchStore["inspect"]> | null>
    /** One value's JSON text, at most 16,384 characters. As `inspect`; also null for a missing key. */
    readonly inspectValue: (
      owner: ScratchOwner,
      key: string,
      length?: number
    ) => Effect.Effect<{ readonly text: string; readonly truncated: boolean } | null>
  }
>()("rp/agent/ScratchActors") {
  static readonly layer = Layer.effect(
    ScratchActors,
    Effect.gen(function* () {
      const { javaScript } = yield* AppConfig
      const reader = yield* Reader
      const scope = yield* Effect.scope
      const live = new Map<string, Live>()
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...live.values()], (actor) => actor.end("stopped"), { discard: true })
      )

      const make = (options: ScratchActorOptions): Live => {
        const { permit, onReset } = options
        const owner = { userId: permit.userId, rolloutId: permit.rolloutId, scope: options.scope }
        const store = new ScratchStore({ config: javaScript, ...(options.after && { after: options.after }) })
        const scripts = new Set<{ readonly controller: AbortController; readonly copied: boolean }>()
        const gate = Semaphore.makeUnsafe(1)
        /** As last read; undefined before the first script, and when it couldn't be. */
        let access: Effect.Success<ReturnType<typeof readAccess>> | undefined
        let suspected = false
        let ended = false
        /** A script began since the last reset, so there can be something to lose. */
        let used = false

        /** Empties the store and stops scripts in one go; only telling of it takes time. */
        const reset = (reason: ScratchResetReason) =>
          Effect.suspend(() => {
            const held = store.inspect().entries.length > 0
            // A script that began with nothing holds nothing of the actor's: its calls are checked one by one.
            const stopped = [...scripts].filter(({ copied }) => ended || held || copied)
            const done = store.clear(reason)
            used = false
            for (const { controller } of stopped) controller.abort(done)
            if (!onReset || (!held && stopped.length === 0)) return Effect.void
            return onReset(done).pipe(
              Effect.asVoid,
              Effect.catchCause((cause) => Effect.logWarning("A scratch reset couldn't be recorded", cause))
            )
          }).pipe(Effect.uninterruptible)

        const read = readAccess(reader, options).pipe(
          Effect.timeout(ACCESS_TIMEOUT),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.as(
                  Effect.logWarning("What a script's run may use couldn't be read; its scratch goes", cause),
                  undefined
                )
          )
        )
        /** `starting`: a script is about to begin, so what may be used must be known from here on. */
        const checkFor = (starting: boolean) =>
          gate.withPermits(1)(
            Effect.suspend(() => {
              if (ended || !suspected || (!used && !starting)) return Effect.void
              // Cleared before reading: a change during the read asks for another.
              suspected = false
              return read.pipe(
                Effect.onInterrupt(() => Effect.sync(() => (suspected = true))),
                Effect.flatMap((now) => {
                  const reduced = access === undefined || now === undefined || isReduced(access, now)
                  access = now
                  return reduced && used && !ended ? reset("permissions") : Effect.void
                }),
                // Still under the gate, so a change waiting for it finds this script's run in use.
                Effect.tap(() => Effect.sync(() => (used ||= starting)))
              )
            })
          )
        const suspect = () => {
          suspected = true
        }
        const check = checkFor(false)
        const recheck = Effect.andThen(Effect.sync(suspect), check)
        const end = (reason: ScratchResetReason) =>
          Effect.suspend(() => {
            if (ended) return Effect.void
            ended = true
            live.delete(keyOf(owner))
            return reset(reason)
          })

        return {
          owner,
          store,
          suspect,
          check,
          script: (body) =>
            Effect.sync(suspect).pipe(
              Effect.andThen(checkFor(true)),
              Effect.andThen(
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    const script = { controller: new AbortController(), copied: store.inspect().entries.length > 0 }
                    if (ended) script.controller.abort(store.reset)
                    scripts.add(script)
                    return script
                  }),
                  ({ controller }) => body({ store, signal: controller.signal }),
                  (script) =>
                    Effect.sync(() => {
                      scripts.delete(script)
                      script.controller.abort()
                    })
                )
              )
            ),
          publish: (report) =>
            Effect.andThen(
              check,
              Effect.sync(() => (ended ? store.discard(report) : store.publish(report)))
            ),
          discard: (report) => Effect.sync(() => store.discard(report)),
          acknowledge: (report) => store.acknowledge(report),
          denied: (reason) =>
            reason === "revoked"
              ? // Nothing is left to do where the check, or the write that took it away, already did.
                Effect.andThen(
                  recheck,
                  Effect.suspend(() => (used && !ended ? reset("permissions") : Effect.void))
                )
              : reason === "unavailable"
                ? recheck
                : Effect.void,
          end
        }
      }

      /** Checked first, so a value never shows after the access to it went. */
      const look = Effect.fnUntraced(function* <A>(owner: ScratchOwner, show: (store: ScratchStore) => A) {
        const key = keyOf(owner)
        const actor = live.get(key)
        if (!actor) return null
        yield* actor.check
        return live.get(key) === actor ? show(actor.store) : null
      })

      return {
        acquire: (options) =>
          Effect.acquireRelease(
            Effect.suspend(() => {
              const actor = make(options)
              const key = keyOf(actor.owner)
              if (live.has(key)) return Effect.fail(new ScratchOwnerLive(actor.owner))
              live.set(key, actor)
              return Effect.succeed(actor)
            }),
            (actor, exit) => actor.end(Exit.hasInterrupts(exit) ? "stopped" : "ended")
          ),
        endRun: ({ userId, rolloutId }, reason) =>
          Effect.suspend(() =>
            Effect.forEach(
              [...live.values()].filter(({ owner }) => owner.userId === userId && owner.rolloutId === rolloutId),
              (actor) => actor.end(reason),
              { discard: true }
            )
          ),
        accessChanged: (userId) =>
          Effect.suspend(() => {
            const actors = [...live.values()].filter(({ owner }) => userId === undefined || owner.userId === userId)
            if (actors.length === 0) return Effect.void
            for (const actor of actors) actor.suspect()
            // On its own fiber: whoever changed it may be gone, and may not be interruptible.
            return Effect.forEach(actors, ({ check }) => check, { concurrency: "unbounded", discard: true }).pipe(
              Effect.forkIn(scope),
              Effect.flatMap(Fiber.await),
              Effect.asVoid
            )
          }),
        inspect: (owner) => look(owner, (store) => store.inspect()),
        inspectValue: (owner, key, length = SHOWN_VALUE) =>
          look(
            owner,
            (store) => store.inspectValue(key, Math.max(0, Math.min(SHOWN_VALUE, Math.trunc(length) || 0))) ?? null
          )
      }
    })
  )
}
