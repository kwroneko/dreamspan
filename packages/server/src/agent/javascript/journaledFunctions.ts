// The saved functions one script may use (spec/JAVASCRIPT.md §9), between the runtime's `fn`
// (functions.ts) and storage: each use is read from storage at that moment, and is in the script
// journal before its code runs.
//
//   const context = { ...toolContext, noteAgent }   // whose functions, at which version
//   prepare: () => Effect.succeed({ catalog, functions: { table, load: agentFunctions(context).load } })
import type { FrozenFunction } from "@dreamspan/shared/functions.ts"
import type { ScriptError } from "@dreamspan/shared/scriptJournal.ts"
import { Cause, Effect, Option } from "effect"
import type { scriptJournal } from "../scriptJournal.ts"
import { failureKind } from "../toolExecutor.ts"
import type { JavaScriptFunctions } from "./functions.ts"
import { JavaScriptCallError } from "./runtime.ts"

/** What gives one script `fn`. */
export interface ScriptFunctions {
  /**
   * The exact revisions this invocation has, whatever is saved meanwhile. Document the same ones in
   * its catalog. For a script started once more, the table it had the first time.
   */
  readonly table: ReadonlyArray<FrozenFunction>
  /**
   * `agentFunctions(context).load`, of the agent whose script it is. Asked before every use, with the
   * one entry of `table`: a failure keeps its code from running, and the script can handle it. It sees
   * only removals already saved, so a script must await its own; a use it let through runs to its end.
   */
  readonly load: (functions: ReadonlyArray<FrozenFunction>) => Effect.Effect<
    ReadonlyArray<{
      readonly function: Pick<FrozenFunction, "functionId" | "revisionId">
      readonly body: string
    }>,
    unknown
  >
}

/** The error of code a script ran, as it may be kept and told. `otherwise`: when `scrub` fails. */
export const scrubbedError = (
  scrub: ((text: string) => string) | undefined,
  error: ScriptError,
  otherwise: ScriptError
): Effect.Effect<ScriptError> =>
  scrub === undefined
    ? Effect.succeed(error)
    : Effect.sync(() => ({ code: scrub(error.code), message: scrub(error.message) })).pipe(
        // Never as it is: that secrets are out isn't known.
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning(`run_js: scrub failed (${failureKind(cause)})`), otherwise)
        )
      )

const NOT_RECORDED = "The use of a saved function couldn't be recorded, so the script was ended."

export const journaledFunctions = (options: {
  readonly functions: ScriptFunctions
  readonly journal: Pick<ReturnType<typeof scriptJournal>, "functionStart" | "functionEnd">
  readonly scriptId: string
  /** Takes secrets out of an error a function's code made, before it is recorded. */
  readonly scrub?: ((text: string) => string) | undefined
  /** Fails, ending the script, once it may not go on. */
  readonly mayGoOn: (signal: AbortSignal) => Effect.Effect<void, JavaScriptCallError>
  /** Ends the script. */
  readonly end: (error: ScriptError) => Effect.Effect<never, JavaScriptCallError>
  /** Runs one step. The script isn't closed before it is over. */
  readonly run: <A>(effect: Effect.Effect<A, JavaScriptCallError>, signal?: AbortSignal) => Promise<A>
  /** Has a step wait until the calls made before it are recorded, and those after it wait for it. */
  readonly inOrder: <A>(step: () => Promise<A>) => Promise<A>
}): JavaScriptFunctions => {
  const { functions, journal, scriptId, scrub, mayGoOn, end, run, inOrder } = options
  const table = [...functions.table]
  const frozen = new Map(table.map((fn) => [fn.name, fn]))

  const unavailable = (message: string) => Effect.fail(new JavaScriptCallError("function_unavailable", message))
  const unrecorded = (step: string, cause: Cause.Cause<unknown>) =>
    Effect.andThen(
      Effect.logWarning(`run_js: ${step} of a function of script ${scriptId} wasn't saved (${failureKind(cause)})`),
      end({ code: "unsaved", message: NOT_RECORDED })
    )
  const scrubbed = (error: ScriptError) =>
    scrubbedError(scrub, error, {
      code: "function_failed",
      message: "The function failed. Its error couldn't be kept."
    })

  return {
    table,
    load: ({ name }, signal) =>
      run(
        Effect.gen(function* () {
          yield* mayGoOn(signal)
          const gone = `fn.${name} is no longer available here.`
          const [found] = yield* Effect.suspend(() => functions.load([frozen.get(name)!])).pipe(
            Effect.catchCause((cause) => {
              const kind = failureKind(cause)
              // Removed, archived, detached or deleted since, or the reply it was read at is gone.
              if (kind === "FunctionRefused" || kind === "NotFound") return unavailable(gone)
              return Effect.andThen(
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.logWarning(`run_js: a function of script ${scriptId} couldn't be read (${kind})`),
                unavailable(`fn.${name} couldn't be read. Try again.`)
              )
            })
          )
          // The runtime checks that it is the frozen revision.
          return found ?? (yield* unavailable(gone))
        }),
        signal
      ),
    begin: ({ name, functionId, revisionId }, parent, signal) =>
      inOrder(() =>
        run(
          Effect.gen(function* () {
            yield* mayGoOn(signal)
            // Not tried again: the first may have been saved, and would be a second use.
            return yield* journal.functionStart(scriptId, { name, functionId, revisionId }, parent).pipe(
              Effect.catchCause((cause) => {
                const error = Option.getOrUndefined(Cause.findErrorOption(cause))
                return error?._tag === "ScriptRefused"
                  ? end({ code: error.reason, message: error.message })
                  : unrecorded("the start", cause)
              })
            )
          })
        )
      ),
    end: (frame, { status, error }) =>
      run(
        Effect.gen(function* () {
          const kept = error && (yield* scrubbed(error))
          const record = journal.functionEnd(scriptId, frame, { status, ...(kept ? { error: kept } : {}) })
          // The first end stands, so a second try can't change one that was saved after all.
          yield* record.pipe(
            Effect.catchCause(() => record),
            Effect.catchCause((cause) => unrecorded("the end", cause))
          )
        })
      )
  }
}
