// The script journal for the host that runs `run_js` (spec/JAVASCRIPT.md §7): the order its steps
// go in, and what the rest of the run needs from it. Storage: db/scriptJournalOps.ts.
//
//   const journal = scriptJournal({ reader, writer, userId, rolloutId, scope })
//   const began = yield* journal.start(outerCallId, code)
//   if (began.state === "replay") return began.result          // never run it again
//   for each call the guest makes, in issue order:
//     const call = yield* journal.issue(began.scriptId, { tool, recovery, args })
//     ...ask for approval, and mark it used, under call.callId...
//     yield* journal.dispatch(began.scriptId, call.callId)
//     ...run the tool with context.toolCallId = call.callId...
//     yield* journal.settle(began.scriptId, call.callId, { status, output })
//   const end = yield* journal.finish(began.scriptId, { status, result, details: { logs, logsTruncated, scratch } })
//   // Only now are scratch changes kept, and only if this result is the recorded one.
//   yield* journal.scratchSettled(began.scriptId, end.replayed ? store.discard(scratch) : store.publish(scratch))
//   return end
//
// Give tools `callId`, unscoped: a workflow stage's scoped reader and writer add the stage once, and
// `receiptId` is what that comes to. MCP calls, approvals and subagents keep the raw id.
//
// Around a stored function: `functionStart` before its code runs, `functionEnd` after, and its frame
// as `frame` of every call its code makes and `parent` of every function it calls. When `functionStart`
// is refused the function doesn't run: throw the refusal to the code that called it. Its error is
// written by its code, so take secrets out of it as out of logs.
import type { UserId } from "@dreamspan/shared/domain.ts"
import type {
  ScratchReport,
  ScratchReset,
  ScriptEndDetails,
  ScriptFunctionRef
} from "@dreamspan/shared/scriptDetails.ts"
import {
  SCRIPT_CALL_PREFIX,
  type ScriptError,
  type ScriptOutcome,
  type ScriptOutput,
  type ScriptRecovery,
  type ScriptResult,
  type ScriptRun
} from "@dreamspan/shared/scriptJournal.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Reader, Writer } from "../db/Database.ts"

/** The guest API a script was written for, kept with its source. */
const SCRIPT_API_VERSION = "1"

/**
 * Whether a new assistant turn uses an id only this app may give. Check it with `registerCalls`,
 * before anything in the turn is dispatched, and only on turns a provider just sent: stored
 * transcripts are read as they are.
 */
export const usesReservedCallId = (message: AgentMessage) =>
  message.role === "assistant" &&
  message.content.some((part) => part.type === "toolCall" && part.id.startsWith(SCRIPT_CALL_PREFIX))

/**
 * What an interruption can prove about a tool, from its effect class. A library or setup tool whose
 * whole work is one storage write may be given `receipted` instead; one that also does other work
 * may not, because a missing receipt would then be read as "nothing changed".
 */
export const scriptRecovery = (effect: string): ScriptRecovery =>
  effect === "read" ? "read" : effect === "chat_state" ? "receipted" : effect === "mcp" ? "mcp" : "external"

export const scriptJournal = (run: {
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  readonly userId: UserId
  readonly rolloutId: string
  /** The run's receipt scope: the workflow stage where several share the rollout, else null. */
  readonly scope: string | null
}) => {
  const { reader, writer, userId, rolloutId, scope } = run
  return {
    /** Record the outer call before its helper starts, or learn that it already has a result. */
    start: (outerCallId: string, source: string) =>
      writer.StartScript({ userId, rolloutId, outerCallId, scope, source, apiVersion: SCRIPT_API_VERSION }),

    /**
     * Record a call's intent and get its id. `args` must already have secrets taken out. Set
     * `repeatUncertain` only after the user chose to repeat an action that may have happened.
     */
    issue: (
      scriptId: string,
      call: {
        readonly tool: string
        readonly recovery: ScriptRecovery
        readonly args: unknown
        readonly repeatUncertain?: boolean
        /** The function whose code made it, so its question can name it. */
        readonly frame?: number
      }
    ) => writer.IssueScriptCall({ userId, scriptId, ...call }),

    /** The last thing before the tool runs. Refused while its approval isn't used. */
    dispatch: (scriptId: string, callId: string) => writer.DispatchScriptCall({ userId, scriptId, callId }),

    /**
     * Record what became of a call before its promise settles in the guest. Report a call cut off
     * by a stop or a timeout as `cancelled`: the answer says what storage proves (`unknown` when it
     * may have happened), and `unknown` must end the script.
     */
    settle: (
      scriptId: string,
      callId: string,
      outcome: {
        readonly status: ScriptOutcome
        readonly output?: ScriptOutput
        /** The tool itself cut its output. */
        readonly truncated?: boolean
        readonly error?: ScriptError
        readonly media?: ReadonlyArray<string>
        readonly loads?: ReadonlyArray<string>
      }
    ) => writer.SettleScriptCall({ userId, scriptId, callId, ...outcome }),

    /** Store the exact result before the model is told it. Every call must be settled. */
    finish: (
      scriptId: string,
      end: {
        readonly status: "completed" | "failed"
        readonly result: ScriptResult
        readonly error?: ScriptError
        readonly media?: ReadonlyArray<string>
        readonly counters?: Readonly<Record<string, number>>
        /** For Steps only. `scratch` as the runtime answered it, not yet published. */
        readonly details?: ScriptEndDetails
      }
    ) => writer.FinishScript({ userId, scriptId, ...end }),

    /**
     * End a script whose helper is gone while the run goes on: settles its open calls and answers
     * the result to give the model. When the run itself stops, leave the script open instead:
     * Resume closes it, or starts it once more if it had not used any tool. `details` saves what is
     * known of such a script while it stays open. However it ends without succeeding, scratch
     * changes that waited are recorded as dropped.
     */
    interrupt: (scriptId: string, stopped = false, details?: ScriptEndDetails) =>
      writer.InterruptScript({ userId, scriptId, stopped, ...(details === undefined ? {} : { details }) }),
    details: (scriptId: string, details: ScriptEndDetails) => writer.RecordScriptDetails({ userId, scriptId, details }),

    /**
     * What the store's `publish` or `discard` answered, after `finish`. Safe to call with any
     * report: only changes that waited get an outcome, and the first stands. Copies of the script
     * that a Resume or an edit already made get it too.
     */
    scratchSettled: (scriptId: string, report: ScratchReport) =>
      writer.SettleScriptScratch({ userId, scriptId, report }),
    /** What the store's `clear` answered. Kept with this actor's last script here; null: it ran none. */
    scratchReset: (reset: ScratchReset) => writer.RecordScratchReset({ userId, rolloutId, scope, reset }),

    functionStart: (scriptId: string, called: ScriptFunctionRef, parent: number | null) =>
      writer.StartScriptFunction({
        userId,
        scriptId,
        parent,
        name: called.name,
        functionId: called.functionId,
        revisionId: called.revisionId
      }),
    /**
     * `error` with secrets taken out. Functions still open when their script ends, or when a function
     * that called them does, are closed with it, and their calls that weren't sent can't be.
     */
    functionEnd: (
      scriptId: string,
      frame: number,
      end: { readonly status: "completed" | "failed"; readonly error?: ScriptError }
    ) => writer.SettleScriptFunction({ userId, scriptId, frame, ...end }),

    /**
     * After the run has ended: close every script it left open, as Resume and a restart of the
     * server do. `restartable` may be started once more: they never used a tool. Does nothing while
     * the run is still going.
     */
    reconcile: () => writer.ReconcileRolloutScripts({ userId, rolloutId }),

    /**
     * The run's scripts with their calls. `detail` adds code, arguments and outputs. `steps` adds
     * `details` (logs, scratch keys, functions) and is for Steps alone, behind its spoiler rule.
     */
    scripts: (
      options: {
        readonly scriptIds?: ReadonlyArray<string>
        readonly detail?: boolean
        readonly steps?: boolean
      } = {}
    ) => reader.RolloutScripts({ userId, rolloutId, ...options }),

    /** For a direct call: the script call that may already have done the same, or null. */
    uncertain: (tool: string, args: unknown) => reader.UncertainScriptCall({ userId, rolloutId, tool, args })
  }
}

/** A call as workflow handoffs read one (agent/workflowEngine.ts `RecordedCall`). */
interface RecordedCall {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly result: string
  readonly isError: boolean
}

/**
 * A stage's calls with each script's own calls right after it, in the order they were issued, so
 * its rolls and state changes reach the handoff once each and `include_call_ids` can name them.
 * `scripts` are the run's, read with `detail` and without `steps`; only `scope`'s are used. Calls
 * that changed nothing because they never ran are left out.
 */
export const withScriptCalls = (
  calls: ReadonlyArray<RecordedCall>,
  scripts: ReadonlyArray<ScriptRun>,
  scope: string | null
): Array<RecordedCall> => {
  const byOuter = new Map(scripts.filter((s) => s.scope === scope).map((s) => [s.outerCallId, s]))
  const listed = new Set<string>()
  return calls.flatMap((call) => {
    // Older transcripts may repeat an id. Its script is still listed once.
    const script = listed.has(call.id) ? undefined : byOuter.get(call.id)
    listed.add(call.id)
    const children = (script?.calls ?? []).flatMap((child) =>
      child.status === "completed" || child.status === "failed"
        ? [
            {
              id: child.callId,
              name: child.tool,
              args: (child.args ?? {}) as Readonly<Record<string, unknown>>,
              result: child.output?.text ?? child.error?.message ?? "",
              isError: child.status === "failed"
            }
          ]
        : []
    )
    return [call, ...children]
  })
}
