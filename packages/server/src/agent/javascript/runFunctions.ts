// The saved functions each `run_js` call of one run has (spec/JAVASCRIPT.md §9): the table frozen with
// the run, moved on by the run's own saves and removals between two scripts and by nothing else.
//
//   const functions = runFunctions({ initial, applied, scope, journal, context }) // one per actor of the run
//   javaScriptTool({ ...host,
//     prepare: (script) => functions.prepare(script).pipe(
//       Effect.map((table) => ({ catalog: catalogWith(table), functions: { table, load } })),
//       Effect.orDie),                    // the script is then recorded as failed, and not run
//     onCall: (call) => Effect.andThen(functions.onCall(call), ...),
//     onEnd: (end) => Effect.andThen(functions.onEnd(end), ...) })
//
// What the run changed is known from its calls as they are reported, or read back from the journal and
// the receipts: all of it once, before the first script (a Resume, a swipe and an edited copy bring
// earlier scripts along), and later one script's where its reports leave a doubt. The branch as it is
// now is never asked, so no other agent's change and no other swipe's gets in.
import type { FrozenFunction, FunctionChanged } from "@dreamspan/shared/functions.ts"
import type { ScriptRun } from "@dreamspan/shared/scriptJournal.ts"
import { Effect, Schema } from "effect"
import type { scriptJournal } from "../scriptJournal.ts"
import {
  functionChangeOf,
  functionErrorCode,
  functionTableFrom,
  functionTools,
  recoverFunctionChange
} from "../tools/functions.ts"
import type { RolloutTool, ToolContext } from "../tools.ts"
import type { ScriptCallReport, ScriptEndReport } from "./runTool.ts"

type Table = ReadonlyArray<FrozenFunction>
interface Change {
  /** The call's place among those applied together. */
  readonly order: number
  readonly changed: FunctionChanged | null
}

/**
 * The tools whose receipts hold a change of the branch, by name. The app's own, not what the run offers
 * now: a run resumed with less access still made the changes it made.
 */
const CHANGING = new Map(
  functionTools({ read: true, write: true, workshop: false }).flatMap((tool) =>
    tool.effect === "chat_state" ? [[tool.id, tool as RolloutTool<never>] as const] : []
  )
)

/** What the run changed can't be told now. The next `prepare` tries again. */
export class RunFunctionsUnreadable extends Schema.TaggedError<RunFunctionsUnreadable>()("RunFunctionsUnreadable", {
  message: Schema.String
}) {}
const unreadable = (what: string) =>
  new RunFunctionsUnreadable({ message: `The saved functions of this run can't be told: ${what}.` })

/** The latest script that got a table, and what is known of it. */
interface Latest {
  readonly scriptId: string
  readonly table: Table
  /** No script of this actor comes after it in the journal. */
  readonly last: boolean
  readonly reported: Set<string>
  readonly changes: Array<Change>
  /** A call may have changed something its report doesn't say. */
  doubt: boolean
  /** The calls it made, once it ended. */
  calls: number | undefined
}

export const runFunctions = (run: {
  /**
   * What the run froze before its first script. On Resume and in a version made from another one, what
   * that run froze: the scripts brought along are applied to it.
   */
  readonly initial: Table
  /** The same record's `appliedScripts`: scripts that came with the run and `initial` already counts. */
  readonly applied: ReadonlyArray<string> | undefined
  /** The receipt scope: the workflow stage where several share the rollout, else null. */
  readonly scope: string | null
  /** Of this user, rollout and scope. */
  readonly journal: Pick<ReturnType<typeof scriptJournal>, "scripts">
  /** The actor's, of the same rollout. Its reader adds `scope` to receipts, as for any of its tools. */
  readonly context: ToolContext
}) => {
  const { initial, scope, journal, context } = run
  const applied = new Set(run.applied)
  let latest: Latest | undefined

  const read = (scriptIds?: ReadonlyArray<string>) =>
    journal.scripts(scriptIds ? { scriptIds } : {}).pipe(
      Effect.mapError(() => unreadable("the script journal couldn't be read")),
      Effect.map((scripts) =>
        scripts.filter(({ scope: its, calls: [first] }) => its === scope && !(first && applied.has(first.callId)))
      )
    )

  /** `table` after everything `scripts` changed, from the receipts. */
  const after = (table: Table, scripts: ReadonlyArray<ScriptRun>) =>
    Effect.map(
      Effect.forEach(
        scripts.flatMap((script) =>
          script.calls.flatMap((call) => {
            const tool = CHANGING.get(call.tool)
            // Another tool under the name (`receipted` is only ours), or one that never ran.
            return tool && call.recovery === "receipted" && call.dispatchedAt !== null ? [{ tool, call }] : []
          })
        ),
        ({ tool, call }, order) =>
          recoverFunctionChange(tool, { ...context, toolCallId: call.callId }).pipe(
            Effect.mapError(() => unreadable(`the receipt of ${call.callId} couldn't be read`)),
            // It was done, so going on without it would give a table the run never had.
            Effect.filterOrFail(
              (changed) => changed !== null || call.status !== "completed",
              () => unreadable(`${call.callId} has no usable receipt`)
            ),
            Effect.map((changed): Change => ({ order, changed }))
          )
      ),
      (changes) => functionTableFrom(table, changes)
    )

  /** From the start, up to `scriptId`, and whether it is the last. */
  const rebuilt = (scriptId: string) =>
    Effect.gen(function* () {
      const scripts = yield* read()
      const at = scripts.findIndex((script) => script.id === scriptId)
      if (at < 0) return yield* unreadable(`script ${scriptId} isn't in its journal`)
      return { table: yield* after(initial, scripts.slice(0, at)), last: at === scripts.length - 1 }
    })

  /** What `one` leaves to the script after it. */
  const leftBy = (one: Latest) =>
    Effect.gen(function* () {
      if (!one.doubt && one.calls === one.reported.size) return functionTableFrom(one.table, one.changes)
      const scripts = yield* read([one.scriptId])
      if (scripts.length === 0) return yield* unreadable(`script ${one.scriptId} isn't in its journal`)
      return yield* after(one.table, scripts)
    })

  return {
    /** What all its scripts left: the `functions` of a follow-up that keeps this run's plan, once it ended. */
    left: () => Effect.flatMap(read(), (scripts) => after(initial, scripts)),

    /**
     * The table of one invocation, which nothing changes afterwards: asked again for the same script, or
     * for one started once more after a restart, it is the one it had. One script at a time, as the run
     * makes them. A failure changes nothing: the script must not run.
     */
    prepare: ({
      scriptId,
      restarted
    }: {
      readonly scriptId: string
      readonly restarted: boolean
    }): Effect.Effect<Table, RunFunctionsUnreadable> =>
      Effect.gen(function* () {
        if (latest?.scriptId === scriptId) return latest.table
        const { table, last } =
          // One started again has its place in the journal already, maybe not at the end.
          latest === undefined || !latest.last || restarted
            ? yield* rebuilt(scriptId)
            : { table: yield* leftBy(latest), last: true }
        latest = { scriptId, table, last, reported: new Set(), changes: [], doubt: false, calls: undefined }
        return table
      }),

    /** `JavaScriptHost.onCall`, for every call. Keeps nothing of the output but the change. */
    onCall: ({
      scriptId,
      callId,
      ordinal,
      tool,
      status,
      output
    }: Pick<ScriptCallReport, "scriptId" | "callId" | "ordinal" | "tool" | "status" | "output">) =>
      Effect.sync(() => {
        if (latest?.scriptId !== scriptId || latest.reported.has(callId)) return
        latest.reported.add(callId)
        if (!CHANGING.has(tool)) return
        const changed = functionChangeOf(output)
        if (changed) latest.changes.push({ order: ordinal, changed })
        // Refused, or failed with a reason of the tool's own: nothing was saved. Any other answer without
        // its change, as one from a receipt or one that was lost, says nothing about it.
        else if (status !== "refused" && [undefined, "failed"].includes(functionErrorCode(output))) latest.doubt = true
      }),

    /** `JavaScriptHost.onEnd`. Without it the script's record is read. */
    onEnd: ({ scriptId, counters }: Pick<ScriptEndReport, "scriptId" | "counters">) =>
      Effect.sync(() => {
        if (latest?.scriptId === scriptId) latest.calls = counters["calls"]
      })
  }
}
