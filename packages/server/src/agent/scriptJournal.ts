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
//   return yield* journal.finish(began.scriptId, { status, result })
//
// Give tools `callId`, unscoped: a workflow stage's scoped reader and writer add the stage once, and
// `receiptId` is what that comes to. MCP calls, approvals and subagents keep the raw id.
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  SCRIPT_CALL_PREFIX,
  type ScriptError,
  type ScriptOutcome,
  type ScriptOutput,
  type ScriptRecovery,
  type ScriptResult
} from "@dreamspan/shared/scriptJournal.ts"
import type { ScriptHandoffCall } from "@dreamspan/shared/scriptHandoffs.ts"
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
      }
    ) => writer.FinishScript({ userId, scriptId, ...end }),

    /**
     * End a script whose helper is gone while the run goes on: settles its open calls and answers
     * the result to give the model. When the run itself stops, leave the script open instead:
     * Resume closes it, or starts it once more if it had not used any tool.
     */
    interrupt: (scriptId: string, stopped = false) => writer.InterruptScript({ userId, scriptId, stopped }),

    /**
     * After the run has ended: close every script it left open, as Resume and a restart of the
     * server do. `restartable` may be started once more: they never used a tool. Does nothing while
     * the run is still going.
     */
    reconcile: () => writer.ReconcileRolloutScripts({ userId, rolloutId }),

    /** The run's scripts with their calls; `detail` adds code, arguments and outputs. */
    scripts: (options: { readonly scriptIds?: ReadonlyArray<string>; readonly detail?: boolean } = {}) =>
      reader.RolloutScripts({ userId, rolloutId, ...options }),

    /** For a direct call: the script call that may already have done the same, or null. */
    uncertain: (tool: string, args: unknown) => reader.UncertainScriptCall({ userId, rolloutId, tool, args })
  }
}

/** A call as workflow handoffs read one (agent/workflowEngine.ts). */
export interface RecordedCall<Child = ScriptHandoffCall> {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly result: string
  readonly isError: boolean
  /** A script's own call, as the journal has it: absent for the provider's calls. */
  readonly child?: Child
}

/** What of a script's call its place in a stage's calls needs. */
interface ListedCall {
  readonly callId: string
  readonly tool: string
  readonly status: string
  readonly args?: unknown
  readonly output?: { readonly text: string }
  readonly error: { readonly message: string } | null
}

/**
 * A stage's calls with each script's own calls right after it, in the order they were issued, so
 * its rolls and state changes reach the handoff once each and `include_call_ids` can name them.
 * Only `scope`'s scripts are used. Calls that changed nothing because they never ran are left out.
 */
export const withScriptCalls = <Child extends ListedCall>(
  calls: ReadonlyArray<RecordedCall<Child>>,
  scripts: ReadonlyArray<{
    readonly outerCallId: string
    readonly scope: string | null
    readonly calls: ReadonlyArray<Child>
  }>,
  scope: string | null
): Array<RecordedCall<Child>> => {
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
              isError: child.status === "failed",
              child
            }
          ]
        : []
    )
    return [call, ...children]
  })
}
