// Summary settings of a workflow's persistent agents (spec/PERSISTENT-AGENTS.md §4). Main (the
// Writer) is the source: its settings are the chat's `lcm.settings` and models. An agent stores
// only what it changes (`lcm.stage_settings`), and everything else is Main's as it is now, so a
// change to Main reaches every agent that follows it. Inheritance is of the configured values:
// each agent's own model, fitting and thresholds come after.
import { DEFAULT_WORKFLOW_REF } from "./builtins/workflows.ts"
import type { WorkflowDoc, WorkflowStage } from "./docs/workflow.ts"
import {
  type AgentSummarizer,
  LCM_BUILTIN,
  type LcmDefaults,
  type LcmField,
  type LcmSettings,
  loweredTarget,
  type ResolvedLcm,
  resolveLcm,
  type StageLcmFields
} from "./lcmSettings.ts"
import { type ChatState, stageLcmKey } from "./state.ts"

/** The Writer, whose context is Main: `stageId` "" everywhere summaries are read or changed. */
export const MAIN_STAGE = ""

type Binding = { readonly connection: string; readonly model: string }

/** What only the reader knows of the agent: its slot's model and the account default. */
export interface StageLcmContext {
  /**
   * The model the agent's stage answers with. A summary model that is "same as current" is this
   * one; without it, the chat's model stays in its place.
   */
  readonly model?: Binding | null | undefined
  /** The account default, under Main's own settings. */
  readonly defaults?: LcmDefaults | null | undefined
}

/** The workflow the branch runs: `builtin:<id>` or a Library ref, as `workflow.binding` stores it. */
export const stateWorkflowRef = (state: Pick<ChatState, "workflowBinding">): string =>
  state.workflowBinding?.ref ?? DEFAULT_WORKFLOW_REF

/** What the agent sets for itself in the branch's workflow; null for Main and for one that follows it. */
export const stageLcmFields = (state: ChatState, stageId: string): StageLcmFields | null =>
  stageId === MAIN_STAGE ? null : (state.stageLcm?.[stageLcmKey(stateWorkflowRef(state), stageId)] ?? null)

/** The agent's own choice of summary model; null: it follows Main's. */
export const stageSummarizer = (own: StageLcmFields | null): AgentSummarizer | null =>
  own?.agentModel
    ? "agent"
    : own?.connection !== undefined && own.model !== undefined
      ? { connection: own.connection, model: own.model }
      : null

const settingsOf = (own: StageLcmFields | null): Partial<LcmSettings> => {
  const { connection: _connection, model: _model, agentModel: _agentModel, ...settings } = own ?? {}
  return settings
}

/** The settings the agent has of its own, by field; `summarizer` for its summary model. */
export const stageLcmCustomized = (own: StageLcmFields | null): ReadonlyArray<LcmField | "summarizer"> => [
  ...(Object.keys(settingsOf(own)) as Array<LcmField>),
  ...(stageSummarizer(own) === null ? [] : (["summarizer"] as const))
]

/**
 * Half of a pair may be the agent's and half Main's, and Main's may move later. A target that is
 * then at or above its maximum is lowered under it, as when the maximum itself is lowered in the
 * settings. The stored values stay as they are.
 */
const orderedPair = (
  merged: LcmSettings,
  main: Partial<LcmSettings>,
  defaults: LcmDefaults | null | undefined,
  target: "recentTarget" | "layerTarget",
  max: "recentMax" | "layerMax"
): Partial<LcmSettings> => {
  const low = merged[target] ?? defaults?.[target] ?? LCM_BUILTIN[target]
  const high = merged[max] ?? defaults?.[max] ?? LCM_BUILTIN[max]
  if (low < high) return {}
  const was = main[max] ?? defaults?.[max] ?? LCM_BUILTIN[max]
  return { [target]: loweredTarget(low, Math.max(was, low + 1), high) ?? low }
}

/**
 * The chat's state as the agent's own summary context reads it: `lcm` and `modelBindings` with the
 * agent's settings over Main's. Raw `stage.id`, or `""` for the Writer, which gets the same
 * state back. Everything that reads those two (assembly, planning, jobs) then needs no case for
 * agents. Never fold later events into the result, nor store it.
 *
 * Pass `context.model` wherever it is known: "same as current" means the agent's model.
 */
export const stageLcmState = (state: ChatState, stageId: string, context: StageLcmContext = {}): ChatState => {
  if (stageId === MAIN_STAGE) return state
  const own = stageLcmFields(state, stageId)
  const settings = settingsOf(own)
  let lcm = state.lcm
  if (Object.keys(settings).length > 0) {
    const merged = { ...(state.lcm ?? { enabled: false }), ...settings } as LcmSettings
    const main = state.lcm ?? {}
    lcm = {
      ...merged,
      ...orderedPair(merged, main, context.defaults, "recentTarget", "recentMax"),
      ...orderedPair(merged, main, context.defaults, "layerTarget", "layerMax")
    }
  }
  const summarizer = stageSummarizer(own)
  if (!context.model && summarizer === null) return lcm === state.lcm ? state : { ...state, lcm }
  const modelBindings: Record<string, Binding> = { ...state.modelBindings }
  if (context.model) {
    // The narrator's model is the Writer's; an agent answers with its slot's.
    delete modelBindings["narrator"]
    modelBindings[""] = context.model
  }
  if (summarizer === "agent") {
    const model = context.model ?? modelBindings["narrator"] ?? modelBindings[""]
    // Set, not left out: without a summarizer here the account's would apply.
    if (model) modelBindings["summarizer"] = model
    else delete modelBindings["summarizer"]
  } else if (summarizer !== null) modelBindings["summarizer"] = summarizer
  return { ...state, lcm, modelBindings }
}

/** Where a setting that applies to an agent comes from: its own, else wherever Main has it from. */
export type StageLcmSource = "agent" | "chat" | "account" | "builtin"

export interface ResolvedStageLcm {
  /** The state to read the agent's context with (`stageLcmState`). */
  readonly state: ChatState
  readonly own: StageLcmFields | null
  readonly customized: ReadonlyArray<LcmField | "summarizer">
  readonly resolved: ResolvedLcm
  /** Main's, which every field not in `customized` equals. */
  readonly main: ResolvedLcm
  readonly source: (field: LcmField) => StageLcmSource
}

/** The settings that apply to an agent, each its own or Main's (from the chat, the account or built in). */
export const resolveStageLcm = (state: ChatState, stageId: string, context: StageLcmContext = {}): ResolvedStageLcm => {
  const own = stageLcmFields(state, stageId)
  const customized = stageLcmCustomized(own)
  const of = stageLcmState(state, stageId, context)
  const main = resolveLcm(state.lcm, context.defaults)
  const resolved = resolveLcm(of.lcm, context.defaults)
  return {
    state: of,
    own,
    customized,
    resolved: { ...resolved, from: { ...main.from, ...pickFrom(resolved.from, customized) } },
    main,
    source: (field) => (customized.includes(field) ? "agent" : main.from[field])
  }
}

const pickFrom = (from: ResolvedLcm["from"], fields: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(from).filter(([field]) => fields.includes(field))) as Partial<ResolvedLcm["from"]>

/**
 * The agents with a history of their own to compact: enabled secondary stages that are
 * persistent. The Writer isn't listed: it is Main. Per-turn stages start fresh each turn.
 */
export const persistentAgents = (doc: Pick<WorkflowDoc, "stages">): ReadonlyArray<WorkflowStage> =>
  doc.stages.filter((stage) => stage.enabled && stage.kind !== "reply" && stage.continuity === "persistent")

/** `stageId` for a request: left out for the Writer, so an ordinary chat's calls stay as they are. */
export const stageParam = (stageId: string | null | undefined): { readonly stageId?: string } =>
  stageId ? { stageId } : {}
