// A `run_js` call as Steps shows it (spec/JAVASCRIPT.md §7): the script, and the calls its code
// made as ordinary steps. Read from the script journal on demand. Nothing here is part of the
// provider's transcript, which holds only the outer call and its one result.
import { Schema } from "effect"
import { ToolStep } from "./agent.ts"
import { FunctionDefinition, FunctionRevisionId } from "./functions.ts"
import { SCRIPT_DETAIL_LIMITS, ScratchReset, ScriptDetails } from "./scriptDetails.ts"
import { ScriptError, ScriptOutcome, ScriptResult, ScriptRun } from "./scriptJournal.ts"
import { RolloutEffect } from "./workshopApi.ts"

/** Characters of one call's arguments, text or data shown before the user asks for all of it. */
export const SCRIPT_SHOWN_CHARS = 4_000

/**
 * How the script's calls stand. `open`: issued and not settled; `waiting`: calls that ask the user,
 * by themselves or through a subagent they started.
 */
const ScriptCounts = Schema.Struct({
  total: Schema.Int,
  completed: Schema.Int,
  failed: Schema.Int,
  refused: Schema.Int,
  cancelled: Schema.Int,
  unknown: Schema.Int,
  open: Schema.Int,
  waiting: Schema.Int
})
export type ScriptCounts = typeof ScriptCounts.Type

/** A script at a glance: no code, arguments or outputs of its calls. */
export const ScriptStep = Schema.Struct({
  id: Schema.String,
  /** The outer call's id: its step's. Unique only within its run and stage. */
  callId: Schema.String,
  /** The run it belongs to: the reply's own, a background stage's or a subagent's. */
  rolloutId: Schema.String,
  /** A subagent's run, whose steps are under that subagent's row. */
  subagent: Schema.Boolean,
  stageId: Schema.NullOr(Schema.String),
  status: ScriptRun.fields.status,
  /** Its run is still going, so its scratch can still be settled, cleared or looked at. */
  runLive: Schema.Boolean,
  /** It had `scratch` and reported what it did there. */
  scratch: Schema.Boolean,
  /**
   * The scratch it used is still in memory: `GetStepScratch` can show what's in it. False once its
   * stage is over, also while other stages of the run go on, and in a read of one call.
   */
  scratchLive: Schema.Boolean,
  /**
   * Changes whenever `ScriptDetail.details` does, which no count of calls says: a function that
   * started or ended, output saved while it runs, scratch settled or cleared after its end.
   */
  noted: Schema.String,
  counts: ScriptCounts,
  /** Its calls whose subagent is still at work, which may outlast the script. */
  working: Schema.Int,
  /** Changes outside the chat its calls made in this run. */
  changes: Schema.Int,
  /**
   * From its start to its end; null while it runs or when it never started, and for one that was
   * stopped or interrupted: its record was closed later, so how long it ran isn't known.
   */
  ms: Schema.NullOr(Schema.Int),
  /** The start of its result; null without one. */
  preview: Schema.NullOr(Schema.String),
  error: Schema.NullOr(ScriptError)
})
export type ScriptStep = typeof ScriptStep.Type

export const ScriptCallView = Schema.Struct({
  /** The call as a direct one's step: its label, arguments, result, open question and subagent. */
  step: ToolStep,
  /** How it ended; null while it's open. A direct step only has done and failed. */
  outcome: Schema.NullOr(ScriptOutcome),
  /** Null also when it was closed after its script had stopped, so nobody saw when it ended. */
  ms: Schema.NullOr(Schema.Int),
  /** The structured value the code got beside the text, as JSON. */
  data: Schema.optionalKey(Schema.String),
  /** This read cut its arguments, text or data: read the call alone for all of it. */
  clipped: Schema.Boolean,
  /** Only the start of its output was kept. */
  truncated: Schema.Boolean,
  /** Its arguments' size, when they were too large to keep. */
  droppedArgsBytes: Schema.optionalKey(Schema.Int),
  error: Schema.NullOr(ScriptError),
  /** What became of its questions to the user, a pending or declined one first; null when it asked none. */
  approval: Schema.NullOr(Schema.Literals(["pending", "allowed", "denied", "cancelled", "used"])),
  /** The questions of it that no longer wait, by the id an answer names: a live step may still show one. */
  answered: Schema.Array(Schema.String),
  media: ScriptRun.fields.media,
  loads: Schema.Array(Schema.String),
  /** What it changed outside the chat, each as Changes lists it. */
  effects: Schema.Array(RolloutEffect)
})
export type ScriptCallView = typeof ScriptCallView.Type

/** A script opened. Each part is a section of its own (client `scriptSections`). */
export const ScriptDetail = Schema.Struct({
  ...ScriptStep.fields,
  source: Schema.String,
  result: Schema.NullOr(ScriptResult),
  /** The images the code chose to show the model. */
  media: ScriptRun.fields.media,
  /** In the order the code made them. */
  calls: Schema.Array(ScriptCallView),
  /** Its console output, scratch activity and stored functions; absent from a read of one call. */
  details: Schema.optionalKey(ScriptDetails)
})
export type ScriptDetail = typeof ScriptDetail.Type

/** What the live run behind a script keeps in `scratch` now, which later scripts may have changed. */
export const StepScratch = Schema.Struct({
  bytes: Schema.Int,
  maxBytes: Schema.Int,
  entries: Schema.Array(Schema.Struct({ key: Schema.String, bytes: Schema.Int })),
  /** The start of the value asked for, as JSON; null when none was, or its key is gone. */
  value: Schema.NullOr(Schema.Struct({ key: Schema.String, text: Schema.String, truncated: Schema.Boolean })),
  /** The last time it was emptied. */
  reset: Schema.NullOr(ScratchReset)
})
export type StepScratch = typeof StepScratch.Type
export const StepScratchKey = Schema.String.check(Schema.isMaxLength(SCRIPT_DETAIL_LIMITS.scratchKeyLength))

/** The exact revision a script's function call ran, whatever its name stands for since. */
export const StepFunction = Schema.Struct({
  revisionId: FunctionRevisionId,
  definition: FunctionDefinition,
  createdAt: Schema.Number
})
export type StepFunction = typeof StepFunction.Type
