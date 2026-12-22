// What Steps can show of one `run_js` call beside its journal (spec/JAVASCRIPT.md §§4, 7–9): its
// console output, what it did with `scratch`, and the stored functions it ran. Only a detailed read
// of the journal carries it; the model, handoffs and ordinary views never get it.
import { Schema } from "effect"

export const SCRIPT_DETAIL_LIMITS = {
  /** A script's console output as kept, in UTF-8 bytes and in lines. */
  logBytes: 8 * 1024,
  logLines: 1000,
  /** Function calls recorded for one script. Later ones run unrecorded (`functionsTruncated`). */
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

/** The store was emptied. `keys`: how many it lost, or null when they went with the process. */
export const ScratchReset = Schema.Struct({
  reason: Schema.Literals(["ended", "stopped", "resumed", "edited", "permissions", "restarted"]),
  keys: Schema.NullOr(Count)
})
export type ScratchReset = typeof ScratchReset.Type

/** What one script did with `scratch`, as the runtime's store reports it: keys and sizes, never values. */
export const ScratchReport = Schema.Struct({
  /** `pending`: its changes weren't published or dropped yet, or nobody recorded which. */
  outcome: Schema.Literals(["none", "pending", "committed", "discarded"]),
  discarded: Schema.optionalKey(Schema.Literals(["failed", "cleared", "superseded"])),
  read: listed(Schema.Struct({ key: ScratchKey, bytes: Count })),
  missing: listed(ScratchKey),
  changes: listed(
    Schema.Struct({ key: ScratchKey, action: Schema.Literals(["added", "replaced", "deleted"]), bytes: Count })
  ),
  truncated: Schema.optionalKey(Schema.Literal(true)),
  partial: Schema.optionalKey(Schema.Literal(true)),
  reset: Schema.optionalKey(ScratchReset)
})
export type ScratchReport = typeof ScratchReport.Type

/** What the host knows of a script when it ends. Secrets are already taken out. */
export const ScriptEndDetails = Schema.Struct({
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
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
  /** `interrupted`: its script ended before it returned. */
  status: Schema.Literals(["running", ...ScriptFunctionEnd.literals, "interrupted"]),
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
  functions: Schema.Array(ScriptFunctionUse),
  functionsTruncated: Schema.Boolean
})
export type ScriptDetails = typeof ScriptDetails.Type
