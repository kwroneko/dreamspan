// The script journal for the host that runs `run_js` (spec/JAVASCRIPT.md §7): the order its steps
// go in, and what the rest of the run needs from it. Storage: db/scriptJournalOps.ts.
//
//   const journal = scriptJournal({ reader, writer, userId, rolloutId, scope })
//   const began = yield* journal.start(outerCallId, code)
//   if (began.state === "replay") return began.result          // never run it again
//   for each call the guest makes, in issue order:
//     const call = yield* journal.issue(began.scriptId, { tool: tool.id, recovery: scriptRecovery(tool), args })
//     ...ask for approval, and mark it used, under call.callId...
//     yield* journal.dispatch(began.scriptId, call.callId)
//     ...run the tool with context.toolCallId = call.callId...
//     const settled = yield* journal.settle(began.scriptId, call.callId, { status, output, error })
//     if (settled.status === "unknown") return yield* journal.interrupt(began.scriptId)
//   const end = yield* journal.finish(began.scriptId, { status, result, details: { logs, logsTruncated, scratch } })
//   // Only now are scratch changes kept, and only if this result is the recorded one.
//   yield* journal.scratchSettled(began.scriptId, end.replayed ? store.discard(scratch) : store.publish(scratch))
//   return end
//
// Use the status and result these answer with, not the ones passed in: storage may know better (a
// timed-out MCP call is `unknown`, a result already recorded stands). `issue` refuses `uncertain`
// where the same call may already have happened in this run or one it resumes; before a direct call
// with outside effects, ask `uncertain` the same question.
//
// Give tools `callId`, unscoped: a workflow stage's scoped reader and writer add the stage once, and
// `receiptId` is what that comes to. MCP calls, approvals and subagents keep the raw id.
//
// Around a stored function: `functionStart` before its code runs, `functionEnd` after, and its frame
// as `frame` of every call its code makes and `parent` of every function it calls. When `functionStart`
// is refused or can't be saved, the function doesn't run and the script ends: its code can't catch that,
// so nothing goes on unrecorded. Don't try it again, since the first may have been saved. What a script may
// handle (a function that is gone, a cycle, a ninth level) is decided before `functionStart`. A function's
// error is written by its code, so take secrets out of it as out of logs.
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
  type ScriptResult
} from "@dreamspan/shared/scriptJournal.ts"
import type { ScriptHandoffCall } from "@dreamspan/shared/scriptHandoffs.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Reader, Writer } from "../db/Database.ts"
import type { KeptScriptImage } from "./javascript/recordedResult.ts"
import type { RolloutTool } from "./tools.ts"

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

/** Where the shipped tools' code is. A plugin's tool, also a changed copy of one of them, is elsewhere. */
const SHIPPED = new URL("../", import.meta.url).href

/**
 * The shipped tools that only look something up, or show a passing status: one cut off changed
 * nothing, sent nothing that matters, cost nothing, and may be called again with the same arguments.
 * The effect class `read` is wider: it says a tool changes nothing in the chat by itself, and also
 * covers paid image generation (`generate_image`), starting, messaging and stopping subagents, a
 * plugin's own checks (`plugin_check`), and reads that leave a mark (`open_remote_card`,
 * `check_card_update`). Those stay out, and so does any new tool until it is added here
 * (scriptRecovery.test.ts fails for one nobody decided on).
 */
export const HARMLESS_READS: ReadonlySet<string> = new Set([
  // The conversation, its summaries and its runs
  "search_chat",
  "read_messages",
  "read_story",
  "search_story",
  "open_story_summary",
  "search_story_summaries",
  "expand_summary",
  "search_summaries",
  "read_run",
  "read_result",
  "search_chats",
  "read_chat",
  "history_search",
  "list_chats",
  "get_cast",
  "lookup_lore",
  // A roll is recorded with its result; one without a result was never seen.
  "roll_dice",
  // The library and settings
  "list_library",
  "read_card",
  "read_lorebook",
  "read_preset",
  "read_note",
  "list_notes",
  "list_shared_notes",
  "list_chat_notes",
  "read_revision",
  "diff_revisions",
  "list_revisions",
  "read_settings",
  "list_export_formats",
  "list_imports",
  "read_import",
  // Files, images and kept command output
  "read_file",
  "list_files",
  "search_files",
  "read_card_file",
  "ref_list_files",
  "ref_read_file",
  "ref_search_files",
  "bash_output",
  "list_assets",
  // A preview keeps its draft under the hash of its contents: made again, it is the same one.
  "read_board",
  "preview_board",
  "query_board",
  "inspect_image",
  // Card sources
  "list_card_sources",
  "card_source_filters",
  "search_card_source",
  "remote_card_family",
  // Loading, subagent status and plugin source
  "tool_search",
  "load_skill",
  "list_agents",
  "agent_status",
  "wait_agent",
  "report_progress",
  "plugin_api",
  "app_source",
  "plugin_list",
  "plugin_read",
  "plugin_search",
  "plugin_diff",
  "plugin_log"
])

/**
 * What an interruption can prove about a tool. Pass the real tool the call runs, after the kind's
 * own variant is chosen (execution.ts `toolForKind`), never only its name or its frozen definition:
 * a plugin may have replaced a shipped tool under the same name, and nothing is known of its code.
 * Everything not known to be safe is `external`, which without a receipt "may have happened".
 */
export const scriptRecovery = (tool: Pick<RolloutTool, "id" | "effect" | "source" | "mcp">): ScriptRecovery => {
  if (tool.effect === "mcp" && tool.mcp !== undefined) return "mcp"
  if (tool.source?.startsWith(SHIPPED) !== true) return "external"
  if (tool.effect === "read") return HARMLESS_READS.has(tool.id) ? "read" : "external"
  // A shipped chat-state tool's whole work is one write, made together with its receipt.
  return tool.effect === "chat_state" ? "receipted" : "external"
}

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
     * by a stop or a timeout as `cancelled`, and one whose tool answered with an error as `failed`,
     * always with the tool's text in `output` or `error`. The answer says what storage proves:
     * `completed` for one that got done all the same, `unknown` for one that may have happened (an
     * MCP request without an answer included). `unknown` must end the script (`interrupt`).
     * Whatever is too large is cut, never refused.
     */
    settle: (
      scriptId: string,
      callId: string,
      outcome: {
        readonly status: ScriptOutcome
        /**
         * `text` and `data` as the code got them, and `presentation` from the tool's own
         * `ToolOutput.presentation` for the call's step: never made from what a server returned.
         */
        readonly output?: ScriptOutput
        /** The tool itself cut its output. */
        readonly truncated?: boolean
        readonly error?: ScriptError
        readonly media?: ReadonlyArray<string>
        readonly loads?: ReadonlyArray<string>
      }
    ) => writer.SettleScriptCall({ userId, scriptId, callId, ...outcome }),

    /**
     * Store the exact result before the model is told it. Every call must be settled. Give the
     * model the text this answers: where the outer call already had a receipt, that one stands.
     */
    finish: (
      scriptId: string,
      end: {
        readonly status: "completed" | "failed"
        readonly result: ScriptResult
        readonly error?: ScriptError
        readonly media?: ReadonlyArray<string>
        /** What `keepScriptImages` answered (javascript/recordedResult.ts), for giving the result again. */
        readonly images?: ReadonlyArray<KeptScriptImage>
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

    /**
     * For a direct call with outside effects: the script call, of this run or one it resumes, that
     * may already have done the same, or null.
     */
    uncertain: (tool: string, args: unknown) => reader.UncertainScriptCall({ userId, rolloutId, tool, args }),
    /** The same of any call of the tool, where a direct call's arguments can't be compared. */
    uncertainTool: (tool: string) => reader.UncertainScriptCall({ userId, rolloutId, tool })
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
