// What Steps can show of one `run_js` call beside its journal (spec/JAVASCRIPT.md §§4, 7–9): its
// console output, what it did with `scratch`, and the stored functions it ran. Only a read of the
// journal that asks for `steps` carries it; the model, handoffs and ordinary views never get it.
//
// Logs, scratch keys and function errors can all hold hidden rolls and private values. The host takes
// secrets out of each before it is recorded, and a page shows them under the same spoiler rule as the
// script's code and result.
import { Schema } from "effect"

export const SCRIPT_DETAIL_LIMITS = {
  /** A script's console output as kept, in UTF-8 bytes and in lines. */
  logBytes: 8 * 1024,
  logLines: 1000,
  /** Function calls in one script. The next is refused (`limit`) before its code runs. */
  functions: 512,
  /** Functions calling functions: the deepest call that runs. */
  functionDepth: 8,
  /** Keys in one list of a scratch report, and UTF-16 units in one key. */
  scratchListed: 50,
  scratchKeyLength: 200,
  /** Resets kept after one script. The first says what was lost: the store is empty from then on. */
  scratchResets: 8
} as const

const ScratchKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SCRIPT_DETAIL_LIMITS.scratchKeyLength))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const listed = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).check(Schema.isMaxLength(SCRIPT_DETAIL_LIMITS.scratchListed))

/** The store was emptied, or (`forked`) a fork began without its parent's. `keys`: how many it lost, or null when they went with the process. */
export const ScratchReset = Schema.Struct({
  reason: Schema.Literals(["ended", "stopped", "resumed", "edited", "permissions", "restarted", "forked"]),
  keys: Schema.NullOr(Count)
})
export type ScratchReset = typeof ScratchReset.Type

/** What one script did with `scratch`, as the runtime's store reports it: keys and sizes, never values. */
export const ScratchReport = Schema.Struct({
  /** `pending`: its changes weren't published or dropped yet, or nobody recorded which. */
  outcome: Schema.Literals(["none", "pending", "committed", "discarded"]),
  /**
   * `expired`: nobody published them while several later scripts ended; `memory`: the server had no
   * room to keep them; `foreign`: the store that was asked never held them.
   */
  discarded: Schema.optionalKey(Schema.Literals(["failed", "cleared", "superseded", "expired", "memory", "foreign"])),
  read: listed(Schema.Struct({ key: ScratchKey, bytes: Count })),
  missing: listed(ScratchKey),
  changes: listed(
    Schema.Struct({ key: ScratchKey, action: Schema.Literals(["added", "replaced", "deleted"]), bytes: Count })
  ),
  truncated: Schema.optionalKey(Schema.Literal(true)),
  /** It was ended while it ran, so `changes` may be too short, or empty though it changed something. */
  partial: Schema.optionalKey(Schema.Literal(true)),
  /** A reset the model wasn't told of before. Several scripts can report the same one. */
  reset: Schema.optionalKey(ScratchReset)
})
export type ScratchReport = typeof ScratchReport.Type

/** What the host knows of a script when it ends. Secrets are already taken out. */
export const ScriptEndDetails = Schema.Struct({
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The runtime already left some output out. Storage marks its own cut without being told. */
  logsTruncated: Schema.optionalKey(Schema.Boolean),
  scratch: Schema.optionalKey(ScratchReport)
})
export type ScriptEndDetails = typeof ScriptEndDetails.Type

const FunctionError = Schema.Struct({ code: Schema.String, message: Schema.String })
export const ScriptFunctionEnd = Schema.Literals(["completed", "failed"])

/** The exact stored function a frame runs. Its source is read by revision, and may be purged since. */
export const ScriptFunctionRef = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  functionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  revisionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))
})
export type ScriptFunctionRef = typeof ScriptFunctionRef.Type

/** One call of a stored function. */
const ScriptFunctionUse = Schema.Struct({
  ...ScriptFunctionRef.fields,
  /** Its place in the order the script's functions were called; names it within the script. */
  frame: Schema.Int,
  /** The frame that called it; null: the script's own code. */
  parent: Schema.NullOr(Schema.Int),
  depth: Schema.Int,
  /** `interrupted`: its script, or a function that called it, ended before it returned. */
  status: Schema.Literals(["running", ...ScriptFunctionEnd.literals, "interrupted"]),
  /** Written by the function's code, so as private as a log line: redacted, and spoiler-filtered. */
  error: Schema.NullOr(FunctionError),
  /** How many tool calls the whole script had made when it began: its place among them. */
  callsBefore: Schema.Int,
  /** The tool calls its own code made, in order, from the moment each was asked for. */
  callIds: Schema.Array(Schema.String),
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number)
})

export const ScriptDetails = Schema.Struct({
  logs: Schema.Array(Schema.String),
  logsTruncated: Schema.Boolean,
  /** Null when the script had no `scratch`, or was lost before it could report. */
  scratch: Schema.NullOr(ScratchReport),
  /** When `scratch` got its final outcome, for changes that waited to be published. */
  scratchSettledAt: Schema.NullOr(Schema.Number),
  /** Resets after this script and before the next. */
  scratchResets: Schema.Array(Schema.Struct({ ...ScratchReset.fields, at: Schema.Number })),
  /** In the order they were called. */
  functions: Schema.Array(ScriptFunctionUse)
})
export type ScriptDetails = typeof ScriptDetails.Type
