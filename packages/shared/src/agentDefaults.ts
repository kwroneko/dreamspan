// Shared resolution of story agent settings (spec/AGENTIC-RP.md): explicit per-chat overrides on
// a branch win over optional defaults carried by the active prompt preset (`PresetDoc.agent_defaults`),
// which in turn win over account/app defaults (and for MCP servers, over the account's Stories switch).
import type { PresetAgentDefaults, SplitWorkflowMode } from "./docs/preset.ts"
import { DEFAULT_REQUEST_CAP, DEFAULT_WORKING_BUDGET, type SidecarTiming } from "./state.ts"

export type StoryOutputContract = "send_message" | "final_text" | "both"

/** Human-readable options for the 4 built-in turn workflows. */
export const SPLIT_WORKFLOW_OPTIONS: ReadonlyArray<{
  readonly value: SplitWorkflowMode
  readonly label: string
  readonly shortLabel: string
  readonly description: string
}> = [
  {
    value: "single",
    label: "Single model",
    shortLabel: "Single model",
    description: "One model handles all enabled tools and writes the reply in a single phase."
  },
  {
    value: "agent_writer",
    label: "Agent + plain writer",
    shortLabel: "Agent → Write",
    description:
      "Prep model acts as behind-the-scenes DM/referee (all tools, no prose); reply model writes prose with no tools."
  },
  {
    value: "research_writer",
    label: "Research + plain writer",
    shortLabel: "Research → Write",
    description:
      "Prep model fetches lore, memories, and pins only; reply model writes prose with no tools; optional Post-sync saves state."
  },
  {
    value: "research_agent",
    label: "Research + agent writer",
    shortLabel: "Research → Agent",
    description:
      "Prep model fetches lore/MCP references; reply model keeps DM tools (dice & notes) and writes the reply."
  }
]

/** Account-level split-model defaults (`GenerationDefaults`). */
export interface AccountPrepDefaults {
  readonly splitMode?: SplitWorkflowMode | null | undefined
  readonly prepModel?: "summary" | { readonly connection: string; readonly model: string } | null | undefined
  readonly prepPostSync?: boolean | undefined
  readonly postSyncModel?:
    "off" | "prep" | "write" | "summary" | { readonly connection: string; readonly model: string } | null | undefined
  readonly imageModel?: { readonly connection: string; readonly model: string } | null | undefined
  readonly sidecarModel?:
    "off" | "prep" | "write" | "summary" | { readonly connection: string; readonly model: string } | null | undefined
  readonly sidecarTiming?: SidecarTiming | null | undefined
}

/** Parsed Prep / tools model pick (`"same"`, `"summary"`, or a specific model). */
export type ParsedPrepModel =
  | { readonly kind: "same" }
  | { readonly kind: "summary" }
  | { readonly kind: "model"; readonly connection: string; readonly model: string }

/** Parsed Post-reply sync model pick (`"off"`, `"prep"`, `"write"`, `"summary"`, or a specific model). */
export type ParsedPostSyncModel =
  | { readonly kind: "off" }
  | { readonly kind: "prep" }
  | { readonly kind: "write" }
  | { readonly kind: "summary" }
  | { readonly kind: "model"; readonly connection: string; readonly model: string }

/** Converts an account-level `prepModel` setting into the canonical string pick (`"same"`, `"summary"`, or `"<conn> <model>"`). */
export const accountPrepModelPick = (prepModel: AccountPrepDefaults["prepModel"]): string => {
  if (!prepModel) return "same"
  if (prepModel === "summary") return "summary"
  return `${prepModel.connection} ${prepModel.model}`
}

/** Converts an account-level `postSyncModel` setting into its canonical string pick. */
export const accountPostSyncModelPick = (
  postSyncModel: AccountPrepDefaults["postSyncModel"],
  legacyPostSync?: boolean
): string => {
  if (postSyncModel != null) {
    if (typeof postSyncModel === "string") return postSyncModel
    return `${postSyncModel.connection} ${postSyncModel.model}`
  }
  return legacyPostSync === true ? "prep" : "off"
}

/** Parses a Prep model pick string into its structured form; unrecognized or empty values resolve to `"same"`. */
export const parsePrepModelPick = (pick: string | null | undefined): ParsedPrepModel => {
  if (!pick || pick === "same") return { kind: "same" }
  if (pick === "summary") return { kind: "summary" }
  const space = pick.indexOf(" ")
  if (space <= 0 || space === pick.length - 1) return { kind: "same" }
  return { kind: "model", connection: pick.slice(0, space), model: pick.slice(space + 1) }
}

/** Parses a Post-reply sync model pick string into its structured form; unrecognized or empty values resolve to `"off"`. */
export const parsePostSyncModelPick = (pick: string | null | undefined): ParsedPostSyncModel => {
  if (!pick || pick === "off") return { kind: "off" }
  if (pick === "prep") return { kind: "prep" }
  if (pick === "write") return { kind: "write" }
  if (pick === "summary") return { kind: "summary" }
  const space = pick.indexOf(" ")
  if (space <= 0 || space === pick.length - 1) return { kind: "off" }
  return { kind: "model", connection: pick.slice(0, space), model: pick.slice(space + 1) }
}

/** Converts an account-level `imageModel` setting into its canonical `"<conn> <model>"` pick or null. */
export const accountImageModelPick = (imageModel: AccountPrepDefaults["imageModel"]): string | null =>
  imageModel ? `${imageModel.connection} ${imageModel.model}` : null

/** Converts an account-level `sidecarModel` setting into its canonical string pick. */
export const accountSidecarModelPick = (sidecarModel: AccountPrepDefaults["sidecarModel"]): string => {
  if (!sidecarModel) return "off"
  if (typeof sidecarModel === "string") return sidecarModel
  return `${sidecarModel.connection} ${sidecarModel.model}`
}

/** Parses a Sidecar model pick string into its structured form. */
export const parseSidecarModelPick = parsePostSyncModelPick

/** Parses an image model pick (`"<connection> <model>"`) into its structured form or null. */
export const parseImageModelPick = (
  pick: string | null | undefined
): { readonly connection: string; readonly model: string } | null => {
  if (!pick) return null
  const space = pick.indexOf(" ")
  if (space <= 0 || space === pick.length - 1) return null
  return { connection: pick.slice(0, space), model: pick.slice(space + 1) }
}

/** The subset of `ChatState` or `Cast` that holds per-chat agent overrides. */
export interface AgentSettingsInput {
  readonly agentEnabled?: boolean | null | undefined
  readonly agentTools?: ReadonlyArray<string> | null | undefined
  readonly spoilerSafe?: boolean | null | undefined
  readonly outputContract?: string | null | undefined
  readonly requestCap?: number | null | undefined
  readonly workingBudget?: number | null | undefined
  readonly splitMode?: SplitWorkflowMode | null | undefined
  readonly prepModel?: string | null | undefined
  readonly postSync?: boolean | null | undefined
  readonly postSyncModel?: string | null | undefined
  readonly imageModel?: string | null | undefined
  readonly sidecarModel?: string | null | undefined
  readonly sidecarTiming?: SidecarTiming | null | undefined
  readonly sidecarTools?: ReadonlyArray<string> | null | undefined
  readonly agentMcp?: Readonly<Record<string, boolean>> | undefined
  readonly agentMcpHelper?: Readonly<Record<string, boolean>> | undefined
  readonly agentMcpSidecar?: Readonly<Record<string, boolean>> | undefined
}

export interface ResolvedAgentSettings {
  readonly enabled: boolean
  readonly tools: ReadonlyArray<string> | null
  readonly spoilerSafe: boolean
  readonly outputContract: StoryOutputContract
  readonly requestCap: number
  readonly workingBudget: number
  /** Active turn workflow mode (`single`, `agent_writer`, `research_writer`, or `research_agent`). */
  readonly splitMode: SplitWorkflowMode
  /** Where `splitMode` came from. */
  readonly splitModeSource: "chat" | "preset" | "account" | "default"
  /** Canonical Prep / tools model pick (`"same"`, `"summary"`, or `"<connection> <model>"`). */
  readonly prepModel: string
  /** Where `prepModel` came from: branch lock, preset default, account default, or app default (`same`). */
  readonly prepModelSource: "chat" | "preset" | "account" | "default"
  /** Canonical Post-reply sync model pick (`"off"`, `"prep"`, `"write"`, `"summary"`, or `"<connection> <model>"`). */
  readonly postSyncModel: string
  /** Convenience boolean: true whenever `postSyncModel !== "off"`. */
  readonly postSync: boolean
  /** Where `postSyncModel` / `postSync` came from. */
  readonly postSyncSource: "chat" | "preset" | "account" | "default"
  /** Canonical default image model pick (`"<connection> <model>"`) or null. */
  readonly imageModel: string | null
  readonly imageModelSource: "chat" | "preset" | "account" | "default"
  /** Canonical Sidecar model pick (`"off"`, `"prep"`, `"write"`, `"summary"`, or `"<connection> <model>"`). */
  readonly sidecarModel: string
  readonly sidecar: boolean
  readonly sidecarSource: "chat" | "preset" | "account" | "default"
  /** Trigger timing for Sidecar (`during_write` after Prep, or `after_write`). */
  readonly sidecarTiming: SidecarTiming
  /** Explicit Sidecar tool IDs override, or null for the default media/asset tool set. */
  readonly sidecarTools: ReadonlyArray<string> | null
  /** Preset MCP defaults overlaid with the branch's explicit `agent.mcp` choices. */
  readonly mcpChoices: Readonly<Record<string, boolean>>
  /** Preset MCP helper defaults overlaid with the branch's explicit `agent.mcp_helper` choices. */
  readonly mcpHelperChoices: Readonly<Record<string, boolean>>
  /** Preset MCP sidecar defaults overlaid with the branch's explicit `agent.mcp_sidecar` choices. */
  readonly mcpSidecarChoices: Readonly<Record<string, boolean>>
  /** Preset-level MCP server defaults alone, keyed by connection id (for UI inheritance hints). */
  readonly presetMcp: Readonly<Record<string, boolean>>
  /** Preset-level MCP helper defaults alone, keyed by connection id (for UI inheritance hints). */
  readonly presetMcpHelper: Readonly<Record<string, boolean>>
  /** Preset-level MCP sidecar defaults alone, keyed by connection id. */
  readonly presetMcpSidecar: Readonly<Record<string, boolean>>
}

const storyContract = (value: string | null | undefined): StoryOutputContract | null =>
  value === "send_message" || value === "final_text" || value === "both" ? value : null

const splitModeOf = (value: string | null | undefined): SplitWorkflowMode | null =>
  value === "single" || value === "agent_writer" || value === "research_writer" || value === "research_agent"
    ? value
    : null

/** Combines explicit branch overrides with optional preset defaults and account/app defaults. */
export const resolveAgentSettings = (
  chat: AgentSettingsInput | null | undefined,
  preset?: PresetAgentDefaults | null | undefined,
  account?: AccountPrepDefaults | null | undefined
): ResolvedAgentSettings => {
  const presetMcp: Record<string, boolean> = {}
  const presetMcpHelper: Record<string, boolean> = {}
  const presetMcpSidecar: Record<string, boolean> = {}
  for (const entry of preset?.mcp_servers ?? []) {
    presetMcp[entry.id] = entry.enabled
    if (entry.helper !== undefined) presetMcpHelper[entry.id] = entry.helper
    if (entry.sidecar !== undefined) presetMcpSidecar[entry.id] = entry.sidecar
  }
  const mcpChoices: Record<string, boolean> = { ...presetMcp, ...(chat?.agentMcp ?? {}) }
  const mcpHelperChoices: Record<string, boolean> = { ...presetMcpHelper, ...(chat?.agentMcpHelper ?? {}) }
  const mcpSidecarChoices: Record<string, boolean> = { ...presetMcpSidecar, ...(chat?.agentMcpSidecar ?? {}) }

  const prepModelSource: ResolvedAgentSettings["prepModelSource"] =
    chat?.prepModel != null
      ? "chat"
      : preset?.prep_model !== undefined
        ? "preset"
        : account?.prepModel != null
          ? "account"
          : "default"
  const prepModel =
    chat?.prepModel ??
    preset?.prep_model ??
    (account?.prepModel != null ? accountPrepModelPick(account.prepModel) : "same")

  const chatMode = splitModeOf(chat?.splitMode)
  const presetMode = splitModeOf(preset?.split_mode)
  const accountMode = splitModeOf(account?.splitMode)
  const splitModeSource: ResolvedAgentSettings["splitModeSource"] =
    chatMode !== null
      ? "chat"
      : presetMode !== null
        ? "preset"
        : accountMode !== null
          ? "account"
          : prepModel !== "same"
            ? prepModelSource
            : "default"
  // Backwards compatibility: existing setups that chose a distinct `prepModel` before `splitMode`
  // existed automatically resolve to `"agent_writer"` instead of silently turning split-model off.
  const splitMode: SplitWorkflowMode =
    chatMode ?? presetMode ?? accountMode ?? (prepModel !== "same" ? "agent_writer" : "single")

  const accountPostPick = accountPostSyncModelPick(account?.postSyncModel, account?.prepPostSync)
  const defaultActivePostPick = accountPostPick !== "off" ? accountPostPick : splitMode !== "single" ? "prep" : "write"

  let postSyncModel: string
  let postSyncSource: ResolvedAgentSettings["postSyncSource"]
  if (chat?.postSyncModel != null) {
    postSyncModel = chat.postSyncModel
    postSyncSource = "chat"
  } else if (chat?.postSync != null) {
    postSyncModel = chat.postSync ? defaultActivePostPick : "off"
    postSyncSource = "chat"
  } else if (preset?.post_sync_model !== undefined) {
    postSyncModel = preset.post_sync_model
    postSyncSource = "preset"
  } else if (preset?.post_sync !== undefined) {
    postSyncModel = preset.post_sync ? defaultActivePostPick : "off"
    postSyncSource = "preset"
  } else if (account?.postSyncModel != null || account?.prepPostSync !== undefined) {
    postSyncModel = accountPostPick
    postSyncSource = "account"
  } else {
    postSyncModel = "off"
    postSyncSource = "default"
  }

  const accountImagePick = accountImageModelPick(account?.imageModel)
  const imageModelSource: ResolvedAgentSettings["imageModelSource"] =
    chat?.imageModel != null
      ? "chat"
      : preset?.image_model !== undefined
        ? "preset"
        : accountImagePick !== null
          ? "account"
          : "default"
  const imageModel = chat?.imageModel ?? preset?.image_model ?? accountImagePick

  const accountSidecarPick = accountSidecarModelPick(account?.sidecarModel)
  const defaultActiveSidecarPick =
    accountSidecarPick !== "off" ? accountSidecarPick : splitMode !== "single" ? "prep" : "write"
  let sidecarModel: string
  let sidecarSource: ResolvedAgentSettings["sidecarSource"]
  if (chat?.sidecarModel != null) {
    sidecarModel = chat.sidecarModel
    sidecarSource = "chat"
  } else if (preset?.sidecar_model !== undefined) {
    sidecarModel = preset.sidecar_model
    sidecarSource = "preset"
  } else if (preset?.sidecar !== undefined) {
    sidecarModel = preset.sidecar ? defaultActiveSidecarPick : "off"
    sidecarSource = "preset"
  } else if (account?.sidecarModel != null) {
    sidecarModel = accountSidecarPick
    sidecarSource = "account"
  } else {
    sidecarModel = "off"
    sidecarSource = "default"
  }
  const sidecarTiming: SidecarTiming =
    chat?.sidecarTiming ?? preset?.sidecar_timing ?? account?.sidecarTiming ?? "after_write"
  const sidecarTools = chat?.sidecarTools ?? preset?.sidecar_tools ?? null

  return {
    enabled: chat?.agentEnabled ?? preset?.enabled ?? false,
    tools: chat?.agentTools ?? preset?.tools ?? null,
    spoilerSafe: chat?.spoilerSafe ?? preset?.spoiler_safe ?? false,
    outputContract: storyContract(chat?.outputContract) ?? preset?.output_contract ?? "send_message",
    requestCap: chat?.requestCap ?? preset?.request_cap ?? DEFAULT_REQUEST_CAP,
    workingBudget: chat?.workingBudget ?? preset?.working_budget ?? DEFAULT_WORKING_BUDGET,
    splitMode,
    splitModeSource,
    prepModel,
    prepModelSource,
    postSyncModel,
    postSync: postSyncModel !== "off",
    postSyncSource,
    imageModel,
    imageModelSource,
    sidecarModel,
    sidecar: sidecarModel !== "off",
    sidecarSource,
    sidecarTiming,
    sidecarTools,
    mcpChoices,
    mcpHelperChoices,
    mcpSidecarChoices,
    presetMcp,
    presetMcpHelper,
    presetMcpSidecar
  }
}

export type PresetAgentDefaultsInput = {
  readonly [K in keyof PresetAgentDefaults]?: PresetAgentDefaults[K] | undefined
}

/** Strips empty/undefined fields from `PresetAgentDefaults`; returns `undefined` when nothing is set. */
export const cleanPresetAgentDefaults = (
  input: PresetAgentDefaultsInput | undefined
): PresetAgentDefaults | undefined => {
  if (!input) return undefined
  const mcp = input.mcp_servers?.filter((entry) => entry.id.trim().length > 0)
  const out: {
    enabled?: boolean
    tools?: ReadonlyArray<string>
    spoiler_safe?: boolean
    output_contract?: StoryOutputContract
    request_cap?: number
    working_budget?: number
    split_mode?: SplitWorkflowMode
    prep_model?: string
    post_sync?: boolean
    post_sync_model?: string
    sidecar?: boolean
    sidecar_timing?: SidecarTiming
    sidecar_tools?: ReadonlyArray<string>
    sidecar_model?: string
    image_model?: string
    mcp_servers?: ReadonlyArray<{
      readonly id: string
      readonly enabled: boolean
      readonly helper?: boolean
      readonly sidecar?: boolean
    }>
  } = {}
  if (input.enabled !== undefined) out.enabled = input.enabled
  if (input.tools !== undefined) out.tools = [...input.tools]
  if (input.spoiler_safe !== undefined) out.spoiler_safe = input.spoiler_safe
  if (input.output_contract !== undefined) out.output_contract = input.output_contract
  if (input.request_cap !== undefined) out.request_cap = input.request_cap
  if (input.working_budget !== undefined) out.working_budget = input.working_budget
  if (input.split_mode !== undefined) out.split_mode = input.split_mode
  if (input.prep_model !== undefined && input.prep_model.trim() !== "") out.prep_model = input.prep_model.trim()
  if (input.post_sync !== undefined) out.post_sync = input.post_sync
  if (input.post_sync_model !== undefined && input.post_sync_model.trim() !== "")
    out.post_sync_model = input.post_sync_model.trim()
  if (input.sidecar !== undefined) out.sidecar = input.sidecar
  if (input.sidecar_timing !== undefined) out.sidecar_timing = input.sidecar_timing
  if (input.sidecar_tools !== undefined) out.sidecar_tools = [...input.sidecar_tools]
  if (input.sidecar_model !== undefined && input.sidecar_model.trim() !== "")
    out.sidecar_model = input.sidecar_model.trim()
  if (input.image_model !== undefined && input.image_model.trim() !== "") out.image_model = input.image_model.trim()
  if (mcp && mcp.length > 0)
    out.mcp_servers = mcp.map((entry) => ({
      id: entry.id.trim(),
      enabled: entry.enabled,
      ...(entry.helper === undefined ? {} : { helper: entry.helper }),
      ...(entry.sidecar === undefined ? {} : { sidecar: entry.sidecar })
    }))
  return Object.keys(out).length > 0 ? out : undefined
}
