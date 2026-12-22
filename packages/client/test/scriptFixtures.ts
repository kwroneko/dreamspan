// Scripts, their calls and subagents as Steps reads them. Synthetic data only.
import type { SubagentRow } from "@dreamspan/shared/agent.ts"
import type { RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import type { ScriptCallView, ScriptCounts, ScriptDetail, ScriptStep } from "@dreamspan/shared/scriptSteps.ts"
import type { StepActionProps } from "../src/features/chat/agent/stepActions.ts"

export const NONE: ScriptCounts = {
  total: 0,
  completed: 0,
  failed: 0,
  refused: 0,
  cancelled: 0,
  unknown: 0,
  open: 0,
  waiting: 0
}
export const script = (over: Partial<ScriptStep> = {}): ScriptStep => ({
  id: "s1",
  callId: "1",
  rolloutId: "r1",
  subagent: false,
  stageId: null,
  status: "completed",
  counts: { ...NONE, total: 2, completed: 2 },
  ms: 2000,
  preview: "Two harbors",
  error: null,
  working: 0,
  changes: 0,
  ...over
})
export type Step = StepActionProps["step"]
export const step = (over: Partial<Step> = {}): Step => ({
  kind: "tool",
  id: "1",
  tool: "run_js",
  label: "Run code",
  title: "",
  args: { code: "return 1" },
  effect: "external",
  status: "done",
  result: "Two harbors",
  ...over
})
export const approval = {
  rolloutId: "r1",
  toolCallId: "dsjs_a",
  digest: "d",
  capability: "library.write",
  capabilityLabel: "Create and edit library items",
  title: "Create the card",
  rows: [],
  uncertain: false
}
export const call = (id: string, over: Partial<ScriptCallView> = {}): ScriptCallView => ({
  step: step({ id, tool: "search_library", label: "Search the library", title: id, result: "found" }),
  outcome: "completed",
  ms: 10,
  clipped: false,
  truncated: false,
  error: null,
  approval: null,
  answered: [],
  media: [],
  loads: [],
  effects: [],
  ...over
})
export const detail = (calls: ReadonlyArray<ScriptCallView>, over: Partial<ScriptDetail> = {}): ScriptDetail => ({
  ...script(),
  source: "await tools.create_card({})",
  result: { text: "Two harbors", isError: false },
  media: [],
  calls,
  ...over
})
export const subagent = (over: Partial<SubagentRow> = {}): SubagentRow => ({
  rolloutId: "helper-run",
  handle: "research-1",
  type: "research",
  typeLabel: "Look things up",
  task: "Find a harbor",
  alias: "same",
  model: "synthetic",
  status: "running",
  count: 0,
  ms: null,
  cost: null,
  ...over
})
/** A direct call's change; one a script's call made also names the `run_js` call (`outerCallId`). */
export const effect = (over: Partial<RolloutEffect> = {}): RolloutEffect => ({
  rolloutId: "r1",
  toolCallId: "dsjs_a",
  seq: 0,
  kind: "library.create",
  targetKind: "entity",
  targetId: "e1",
  title: "Created the card Mara Quill",
  undo: { refId: "ref1" },
  undoResult: null,
  undoneAt: null,
  createdAt: 1,
  ...over
})
