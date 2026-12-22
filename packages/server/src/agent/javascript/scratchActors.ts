// Who owns a `ScratchStore`, and for how long (spec/JAVASCRIPT.md §8). Each live stage run,
// Workshop reply or subagent acquires its own for as long as its scope lasts. What it kept is
// dropped at once when the run ends or when something it may use is taken away, also between two
// scripts. Nothing here is stored.
//
//   const scratch = yield* actors.acquire({ permit, scope, tools, onReset: journal.scratchReset })
//   for each `run_js` call:
//     const result = yield* scratch.script(({ store, signal }) =>
//       Effect.promise(() => runJavaScript({ ...options, scratch: store, signal })))
//     ...record the script's step, with `scratchNote(result.scratch)` in what the model is given...
//     if (recorded) scratch.acknowledge(result.scratch)
//     yield* recorded ? scratch.publish(result.scratch) : scratch.discard(result.scratch)
//
// `run_js` (runTool.ts) does all of this.
// `result.scratch` is missing when the script never started. The signal also ends with the script's
// own fiber, so Stop needs nothing more.
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Schema, type Scope, Semaphore } from "effect"
import { AppConfig } from "../../config.ts"
import { Reader } from "../../db/Database.ts"
import type { NestedResult } from "../toolExecutor.ts"
import {
  type ScratchLost,
  type ScratchReport,
  type ScratchReset,
  type ScratchResetReason,
  ScratchStore
} from "./scratch.ts"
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

/** One moment of a store. */
interface ScratchLook extends ReturnType<ScratchStore["inspect"]> {
  readonly value: { readonly key: string; readonly text: string; readonly truncated: boolean } | null
}

export interface ScratchActorOptions extends ScratchActorAccess {
  readonly scope: string | null
  /** Its transcript has scripts whose scratch it doesn't have, so the first script's report says why. */
  readonly after?: ScratchLost
  /**
   * Told of each reset that lost something kept or stopped a script, once it is done, one at a
   * time and in order. Whoever caused the reset waits at most 2 seconds for it, and it is cut off
   * after 30. A failure is only logged.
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
  /** `end` without the waiting: empties and stops everything, and gives what waits until that is told. */
  readonly stop: (reason: ScratchResetReason) => Effect.Effect<Effect.Effect<void>>
  /** Marks what it may use as possibly changed; `check` then reads it. */
  readonly suspect: () => void
  readonly check: Effect.Effect<void>
}

/** An access that can't be read this long counts as reduced. */
const ACCESS_TIMEOUT = "5 seconds"
/** How long a reset waits until it has been told. Recording it goes on after that. */
const TOLD_TIMEOUT = "2 seconds"
/** Then telling of a reset is given up, so that later ones are told. */
const TELLING_TIMEOUT = "30 seconds"

const nothing = Effect.succeed(Effect.void)

/** All of them are emptied and stopped before any is waited for. */
const endAll = (actors: ReadonlyArray<Live>, reason: ScratchResetReason) =>
  Effect.forEach(actors, (actor) => actor.stop(reason)).pipe(
    Effect.uninterruptible,
    Effect.flatMap((told) => Effect.forEach(told, (wait) => wait, { concurrency: "unbounded", discard: true }))
  )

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
    /** Whether it has a store now. Looks into nothing, so it can be asked for many at once. */
    readonly isLive: (owner: ScratchOwner) => Effect.Effect<boolean>
    /**
     * What a live run keeps now: keys and sizes, and the JSON text of `key`'s value, at most 16,384
     * characters (null when none was asked for or it isn't there). All of it is of one moment, after
     * any check under way of what the agent may use. Null when the run isn't live. It asks nothing
     * about the viewer: the caller has already found this script through a version they may read,
     * and applies its spoiler rules.
     */
    readonly inspect: (owner: ScratchOwner, key?: string) => Effect.Effect<ScratchLook | null>
  }
>()("rp/agent/ScratchActors") {
  static readonly layer = Layer.effect(
    ScratchActors,
    Effect.gen(function* () {
      const { javaScript } = yield* AppConfig
      const reader = yield* Reader
      const scope = yield* Effect.scope
      const live = new Map<string, Live>()
      yield* Effect.addFinalizer(() => endAll([...live.values()], "stopped"))

      const make = (options: ScratchActorOptions): Live => {
        const { permit, onReset } = options
        const owner = { userId: permit.userId, rolloutId: permit.rolloutId, scope: options.scope }
        const store = new ScratchStore({ config: javaScript, ...(options.after && { after: options.after }) })
        const scripts = new Set<{ readonly controller: AbortController; readonly copied: boolean }>()
        const gate = Semaphore.makeUnsafe(1)
        const telling = Semaphore.makeUnsafe(1)
        /** As last read; undefined before the first script, and when it couldn't be. */
        let access: Effect.Success<ReturnType<typeof readAccess>> | undefined
        let suspected = false
        let ended = false
        /** Asked of the store and the scripts themselves: one let in before a reset may still keep something after it. */
        const losable = () => store.holding || scripts.size > 0

        /** On a fiber of its own, so neither a slow journal nor a caller cut off matters to the reset. */
        const tell = (done: ScratchReset, record: NonNullable<typeof onReset>) =>
          telling
            .withPermits(1)(Effect.suspend(() => record(done)).pipe(Effect.timeout(TELLING_TIMEOUT)))
            .pipe(
              Effect.asVoid,
              Effect.catchCause((cause) => Effect.logWarning("A scratch reset couldn't be recorded", cause)),
              Effect.forkDetach,
              Effect.map((fiber) =>
                Fiber.await(fiber).pipe(
                  Effect.timeoutOption(TOLD_TIMEOUT),
                  Effect.flatMap((told) =>
                    Option.isSome(told) ? Effect.void : Effect.logWarning("A scratch reset is slow to be recorded")
                  )
                )
              )
            )
        /** Empties the store and stops scripts in one go. What it gives waits until that is told. */
        const reset = (reason: ScratchResetReason): Effect.Effect<Effect.Effect<void>> =>
          Effect.suspend(() => {
            const held = store.inspect().entries.length > 0
            // A script that began with nothing holds nothing of the actor's: its calls are checked one by one.
            const stopped = [...scripts].filter(
              ({ controller, copied }) => !controller.signal.aborted && (ended || held || copied)
            )
            const done = store.clear(reason)
            for (const { controller } of stopped) controller.abort(done)
            return onReset && (held || stopped.length > 0) ? tell(done, onReset) : nothing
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
        /** Only under the gate. */
        const review = Effect.suspend(() => {
          if (ended || !suspected) return nothing
          // Cleared before reading: a change during the read asks for another.
          suspected = false
          return read.pipe(
            Effect.onInterrupt(() => Effect.sync(() => (suspected = true))),
            Effect.flatMap((now) => {
              const reduced = access === undefined || now === undefined || isReduced(access, now)
              access = now
              return reduced && losable() && !ended ? reset("permissions") : nothing
            })
          )
        })
        const suspect = () => {
          suspected = true
        }
        // Telling of a reset is waited for outside the gate, so it never holds up the next check.
        const check = Effect.flatten(gate.withPermits(1)(Effect.suspend(() => (losable() ? review : nothing))))
        const recheck = Effect.andThen(Effect.sync(suspect), check)
        const stop = (reason: ScratchResetReason) =>
          Effect.suspend(() => {
            if (ended) return nothing
            ended = true
            live.delete(keyOf(owner))
            return reset(reason)
          })

        return {
          owner,
          store,
          suspect,
          check,
          stop,
          script: (body) =>
            Effect.suspend(() => {
              const controller = new AbortController()
              const script = { controller, copied: false }
              suspect()
              // What may be used is read, and the script counted, under one hold of the gate: from
              // there on, a change finds it running.
              const admitted = Effect.tap(review, () =>
                Effect.sync(() => {
                  script.copied = store.inspect().entries.length > 0
                  if (ended) controller.abort(store.reset)
                  scripts.add(script)
                })
              )
              return Effect.flatten(gate.withPermits(1)(admitted)).pipe(
                Effect.andThen(Effect.suspend(() => body({ store, signal: controller.signal }))),
                Effect.ensuring(
                  Effect.sync(() => {
                    scripts.delete(script)
                    controller.abort()
                  })
                )
              )
            }),
          publish: (report) =>
            Effect.andThen(
              check,
              Effect.sync(() => (ended ? store.discard(report) : store.publish(report)))
            ),
          discard: (report) => Effect.sync(() => store.discard(report)),
          acknowledge: (report) => store.acknowledge(report),
          denied: (reason) =>
            reason === "revoked"
              ? // Again where a check just did: the script that was refused is still running.
                Effect.andThen(
                  recheck,
                  Effect.flatten(Effect.suspend(() => (losable() && !ended ? reset("permissions") : nothing)))
                )
              : reason === "unavailable"
                ? recheck
                : Effect.void,
          end: (reason) => Effect.flatten(stop(reason))
        }
      }

      const inspect = Effect.fnUntraced(function* (owner: ScratchOwner, key?: string) {
        const place = keyOf(owner)
        const actor = live.get(place)
        if (!actor) return null
        // Checked first, so a value never shows after the agent's access to it went.
        yield* actor.check
        if (live.get(place) !== actor) return null
        // Nothing can run between these two: a value never goes with another moment's keys or reset.
        const value = key === undefined ? undefined : actor.store.inspectValue(key)
        return { ...actor.store.inspect(), value: value ? { key: key!, ...value } : null }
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
            endAll(
              [...live.values()].filter(({ owner }) => owner.userId === userId && owner.rolloutId === rolloutId),
              reason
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
        isLive: (owner) => Effect.sync(() => live.has(keyOf(owner))),
        inspect
      }
    })
  )
}
