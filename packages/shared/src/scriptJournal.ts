// The durable record of one `run_js` call and the tool calls its code made (spec/JAVASCRIPT.md §7).
// The provider's transcript holds only the outer call and its one result; these rows sit beside it.
import { Schema } from "effect"
import { ScriptDetails } from "./scriptDetails.ts"

/** The tool that runs a script: the one call of it a provider's transcript holds. */
export const RUN_JS = "run_js"

/**
 * Every child call's id starts with this. Providers' own ids must not: a run refuses such a call
 * before it dispatches anything (agent/scriptJournal.ts), so a child is never taken for a
 * provider's call. Transcripts from before scripts existed are read as they are.
 */
export const SCRIPT_CALL_PREFIX = "dsjs_"

/**
 * Whether a question to the user is one `callId` asks: its own permit, kept under the call's id, or
 * one asked while it runs, kept beside it (server agent/approvals.ts `askUser`): a subagent's
 * restart (`:ask`), a subagent's copy (`:copy`) or a look at part of the library (`:class:<id>`).
 * The questions table's join is db/scriptJournal.ts `asks`, which must know the same ones.
 */
export const asksOf = (callId: string, questionId: string) =>
  questionId === callId ||
  questionId === `${callId}:ask` ||
  questionId === `${callId}:copy` ||
  questionId.startsWith(`${callId}:class:`)

export const SCRIPT_LIMITS = {
  sourceBytes: 256 * 1024,
  calls: 256,
  toolChars: 200,
  presentationTitleChars: 300,
  presentationSubtitleChars: 1_000,
  /** One call's arguments as kept. Larger ones run, and only their size and digest are kept. */
  argsBytes: 256 * 1024,
  /** One call's output as kept; a larger one keeps the start of its text, marked `truncated`. */
  outputBytes: 256 * 1024,
  /** Everything one script's calls keep together: arguments, outputs, errors, images and loads. */
  retainedBytes: 8 * 1024 * 1024,
  /**
   * What each call may always keep, however full the script is: `retainedBytes` holds this much
   * back for every call, so rolls, short arguments and image ids are never the part left out.
   */
  callArgsBytes: 4 * 1024,
  callOutputBytes: 4 * 1024,
  /** An error, for a call or the script. */
  errorBytes: 1024,
  /** A call's image ids, and as much again for the names it loaded. */
  callListBytes: 2 * 1024,
  /** The same lists where there is room, and the script's own list of images. */
  listBytes: 16 * 1024,
  counters: 32,
  /** The images one result shows, and its record keeps. */
  images: 16,
  excerptChars: 4_000,
  /** The outer result, which is always kept exactly. */
  resultBytes: 256 * 1024,
  /** Times the frozen source may start: once, and once more if the helper was lost before any call. */
  starts: 2
} as const

/**
 * What can be proved about a call that was dispatched and never answered (agent/scriptJournal.ts
 * `scriptRecovery` says which a tool is):
 * - `read`: it changes, sends and spends nothing, so it is closed as not finished;
 * - `receipted`: its change and its receipt are one write, so no receipt means no change;
 * - `mcp`: `mcp_calls` holds every request sent and how it ended, so no row means nothing was
 *   sent, and one that never got the server's answer may have happened, whatever the tool said;
 * - `external`: without a receipt, or a subagent it is known to have started, it may have happened.
 */
export const ScriptRecovery = Schema.Literals(["read", "receipted", "mcp", "external"])
export type ScriptRecovery = typeof ScriptRecovery.Type

/** `unknown`: it was sent and may have happened. */
export const ScriptOutcome = Schema.Literals(["completed", "failed", "refused", "cancelled", "unknown"])
export type ScriptOutcome = typeof ScriptOutcome.Type
const ScriptCallStatus = Schema.Literals(["issued", "dispatched", ...ScriptOutcome.literals])

export const ScriptFinish = Schema.Literals(["completed", "failed", "stopped"])
const ScriptStatus = Schema.Literals(["running", ...ScriptFinish.literals, "interrupted"])

export const ScriptError = Schema.Struct({ code: Schema.String, message: Schema.String })
export type ScriptError = typeof ScriptError.Type

/**
 * How the tool words its result's step: `ToolOutput.presentation`, as a direct call's step shows
 * it. The host passes only that field on, never anything out of the result's text or data.
 */
export const ScriptPresentation = Schema.Struct({ title: Schema.String, subtitle: Schema.optionalKey(Schema.String) })
export type ScriptPresentation = typeof ScriptPresentation.Type

/** What a call gave the script, with secrets already taken out by the host. */
export const ScriptOutput = Schema.Struct({
  text: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
  /** For its step alone: the code never gets it. A longer one is cut (`presentation*Chars`). */
  presentation: Schema.optionalKey(ScriptPresentation)
})
export type ScriptOutput = typeof ScriptOutput.Type

/** Numbers the host measured: active time, elapsed time, bridge bytes, tokens. */
export const ScriptCounters = Schema.Record(Schema.String, Schema.Number)

/** The outer call's one result, exactly as the model is sent it. */
export const ScriptResult = Schema.Struct({ text: Schema.String, isError: Schema.Boolean })
export type ScriptResult = typeof ScriptResult.Type

const ScriptMedia = Schema.Struct({
  id: Schema.String,
  /** The user can still open it: rollout images nobody kept are pruned. */
  available: Schema.Boolean
})

const ScriptCall = Schema.Struct({
  callId: Schema.String,
  /** The id its receipt, effects and state events are stored under: `callId` within the script's scope. */
  receiptId: Schema.String,
  ordinal: Schema.Int,
  tool: Schema.String,
  recovery: ScriptRecovery,
  status: ScriptCallStatus,
  argsBytes: Schema.Int,
  /** With `detail`, unless they were too large to keep; `argsBytes` is their real size. */
  args: Schema.optionalKey(Schema.Unknown),
  output: Schema.optionalKey(ScriptOutput),
  /** Its output, images or loads are not all kept, or the tool cut its own output. */
  truncated: Schema.Boolean,
  error: Schema.NullOr(ScriptError),
  /** The images it gave; for `attach_image`, the one it put on the message. */
  media: Schema.Array(ScriptMedia),
  /** Tools and skills this call really loaded, as the host tracked them. */
  loads: Schema.Array(Schema.String),
  approval: Schema.NullOr(Schema.Literals(["pending", "allowed", "denied", "cancelled", "used"])),
  /** Its library, setup and file changes; `rolloutId`, `receiptId` and `seq` name one to Undo. */
  effects: Schema.Array(
    Schema.Struct({
      rolloutId: Schema.String,
      seq: Schema.Int,
      kind: Schema.String,
      targetKind: Schema.String,
      targetId: Schema.String,
      title: Schema.String,
      undone: Schema.Boolean
    })
  ),
  /** The keys of the branch state events it wrote. */
  state: Schema.Array(Schema.String),
  /** The subagent run it started, or the newest run carrying that one on. */
  subagent: Schema.NullOr(Schema.String),
  issuedAt: Schema.Number,
  dispatchedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number)
})

export const ScriptRun = Schema.Struct({
  id: Schema.String,
  rolloutId: Schema.String,
  /** The record this one was copied from, on a resumed, edited or partly swiped version. */
  sourceScriptId: Schema.NullOr(Schema.String),
  outerCallId: Schema.String,
  scope: Schema.NullOr(Schema.String),
  receiptId: Schema.String,
  apiVersion: Schema.String,
  /** A script whose run ended before it did reads as `interrupted`. */
  status: ScriptStatus,
  /** It lost its helper before any call and may start once more. */
  restartable: Schema.Boolean,
  starts: Schema.Int,
  sourceBytes: Schema.Int,
  /** With `detail`. */
  source: Schema.optionalKey(Schema.String),
  result: Schema.NullOr(ScriptResult),
  error: Schema.NullOr(ScriptError),
  media: Schema.Array(ScriptMedia),
  counters: ScriptCounters,
  createdAt: Schema.Number,
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  calls: Schema.Array(ScriptCall),
  /** With `steps`: console output, scratch activity and stored-function calls. */
  details: Schema.optionalKey(ScriptDetails)
})
export type ScriptRun = typeof ScriptRun.Type

/**
 * The journal refused a step:
 * - `reserved_id`: the provider's call id is in the child ids' namespace;
 * - `not_running`: the run, the script or the calling function has ended, or one that called it has;
 * - `busy`: this outer call's script is already running;
 * - `changed`: the outer call id was recorded with other code;
 * - `limit`: a size or count is over its limit;
 * - `approval`: the call's question isn't answered, or was refused;
 * - `uncertain`: the same action may already have happened and nobody chose to repeat it;
 * - `unsettled`: a script can't finish while its calls are open, nor keep scratch changes before it has.
 */
export class ScriptRefused extends Schema.TaggedError<ScriptRefused>()("ScriptRefused", {
  reason: Schema.Literals([
    "reserved_id",
    "not_running",
    "busy",
    "changed",
    "limit",
    "approval",
    "uncertain",
    "unsettled"
  ]),
  message: Schema.String
}) {}
