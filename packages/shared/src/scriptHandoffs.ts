// What a stage's scripts leave for the stages after it (spec/JAVASCRIPT.md §7): the few facts a
// handoff states, read from the script journal by themselves. Code, logs, whole arguments and
// results nobody chose never leave the database.
import { Schema } from "effect"

/** The most of one result a handoff passes on; the read answers one character more when it is longer. */
export const HANDOFF_RESULT_CHARS = 24_000

const ScriptHandoffCall = Schema.Struct({
  callId: Schema.String,
  tool: Schema.String,
  status: Schema.Literals(["completed", "failed"]),
  /** What its arguments say it was about, and `hidden`. Absent where the journal kept no arguments. */
  args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]))),
  /** Storage shows that it changed the chat, also where it failed afterwards. */
  changed: Schema.Boolean,
  /** The keys of the branch state events it wrote, each once. */
  state: Schema.Array(Schema.String),
  /** The image it put on the message. */
  attached: Schema.NullOr(Schema.String),
  /** What was saved with the change, for a call that failed after it. */
  saved: Schema.NullOr(Schema.String),
  /** `data` as JSON text, only for a chosen call and only where it says more than the text. */
  output: Schema.optionalKey(Schema.Struct({ text: Schema.String, data: Schema.optionalKey(Schema.String) })),
  /** The journal or the tool itself kept only part of the output. */
  truncated: Schema.Boolean,
  error: Schema.NullOr(Schema.Struct({ message: Schema.String }))
})
export type ScriptHandoffCall = typeof ScriptHandoffCall.Type

export const ScriptHandoff = Schema.Struct({
  outerCallId: Schema.String,
  scope: Schema.NullOr(Schema.String),
  /** It made a hidden roll, or one whose arguments weren't kept, so its own result may tell it. */
  hiddenRoll: Schema.Boolean,
  /** It called a map tool, so its own result may tell what a map hides. */
  usedMap: Schema.Boolean,
  calls: Schema.Array(ScriptHandoffCall)
})
export type ScriptHandoff = typeof ScriptHandoff.Type
