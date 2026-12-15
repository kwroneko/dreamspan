// Shared resolution of story agent settings (spec/AGENTIC-RP.md): explicit per-chat overrides on
// a branch win over optional defaults carried by the active prompt preset (`PresetDoc.agent_defaults`),
// which in turn win over account/app defaults (and for MCP servers, over the account's Stories switch).
import type { PresetAgentDefaults } from "./docs/preset.ts"
import { DEFAULT_REQUEST_CAP, DEFAULT_WORKING_BUDGET } from "./state.ts"

export type StoryOutputContract = "send_message" | "final_text" | "both"

/** Account-level split-model defaults (`GenerationDefaults.prepModel` / `prepPostSync`). */
export interface AccountPrepDefaults {
  readonly prepModel?: "summary" | { readonly connection: string; readonly model: string } | null | undefined
  readonly prepPostSync?: boolean | undefined
}

/** Parsed Prep / tools model pick (`"same"`, `"summary"`, or a specific model). */
export type ParsedPrepModel =
  | { readonly kind: "same" }
  | { readonly kind: "summary" }
  | { readonly kind: "model"; readonly connection: string; readonly model: string }

/** Converts an account-level `prepModel` setting into the canonical string pick (`"same"`, `"summary"`, or `"<conn> <model>"`). */
export const accountPrepModelPick = (prepModel: AccountPrepDefaults["prepModel"]): string => {
  if (!prepModel) return "same"
  if (prepModel === "summary") return "summary"
  return `${prepModel.connection} ${prepModel.model}`
}

/** Parses a Prep model pick string into its structured form; unrecognized or empty values resolve to `"same"`. */
export const parsePrepModelPick = (pick: string | null | undefined): ParsedPrepModel => {
  if (!pick || pick === "same") return { kind: "same" }
  if (pick === "summary") return { kind: "summary" }
  const space = pick.indexOf(" ")
  if (space <= 0 || space === pick.length - 1) return { kind: "same" }
  return { kind: "model", connection: pick.slice(0, space), model: pick.slice(space + 1) }
}

/** The subset of `ChatState` or `Cast` that holds per-chat agent overrides. */
export interface AgentSettingsInput {
  readonly agentEnabled?: boolean | null | undefined
  readonly agentTools?: ReadonlyArray<string> | null | undefined
  readonly spoilerSafe?: boolean | null | undefined
  readonly outputContract?: string | null | undefined
  readonly requestCap?: number | null | undefined
  readonly workingBudget?: number | null | undefined
  readonly prepModel?: string | null | undefined
  readonly postSync?: boolean | null | undefined
  readonly agentMcp?: Readonly<Record<string, boolean>> | undefined
  readonly agentMcpHelper?: Readonly<Record<string, boolean>> | undefined
}

export interface ResolvedAgentSettings {
  readonly enabled: boolean
  readonly tools: ReadonlyArray<string> | null
  readonly spoilerSafe: boolean
  readonly outputContract: StoryOutputContract
  readonly requestCap: number
  readonly workingBudget: number
  /** Canonical Prep / tools model pick (`"same"`, `"summary"`, or `"<connection> <model>"`). */
  readonly prepModel: string
  /** Where `prepModel` came from: branch lock, preset default, account default, or app default (`same`). */
  readonly prepModelSource: "chat" | "preset" | "account" | "default"
  /** Whether optional post-reply note sync runs after the writer reply (Off by default). */
  readonly postSync: boolean
  /** Where `postSync` came from. */
  readonly postSyncSource: "chat" | "preset" | "account" | "default"
  /** Preset MCP defaults overlaid with the branch's explicit `agent.mcp` choices. */
  readonly mcpChoices: Readonly<Record<string, boolean>>
  /** Preset MCP helper defaults overlaid with the branch's explicit `agent.mcp_helper` choices. */
  readonly mcpHelperChoices: Readonly<Record<string, boolean>>
  /** Preset-level MCP server defaults alone, keyed by connection id (for UI inheritance hints). */
  readonly presetMcp: Readonly<Record<string, boolean>>
  /** Preset-level MCP helper defaults alone, keyed by connection id (for UI inheritance hints). */
  readonly presetMcpHelper: Readonly<Record<string, boolean>>
}

const storyContract = (value: string | null | undefined): StoryOutputContract | null =>
  value === "send_message" || value === "final_text" || value === "both" ? value : null

/** Combines explicit branch overrides with optional preset defaults and account/app defaults. */
export const resolveAgentSettings = (
  chat: AgentSettingsInput | null | undefined,
  preset?: PresetAgentDefaults | null | undefined,
  account?: AccountPrepDefaults | null | undefined
): ResolvedAgentSettings => {
  const presetMcp: Record<string, boolean> = {}
  const presetMcpHelper: Record<string, boolean> = {}
  for (const entry of preset?.mcp_servers ?? []) {
    presetMcp[entry.id] = entry.enabled
    if (entry.helper !== undefined) presetMcpHelper[entry.id] = entry.helper
  }
  const mcpChoices: Record<string, boolean> = { ...presetMcp, ...(chat?.agentMcp ?? {}) }
  const mcpHelperChoices: Record<string, boolean> = { ...presetMcpHelper, ...(chat?.agentMcpHelper ?? {}) }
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
  const postSyncSource: ResolvedAgentSettings["postSyncSource"] =
    chat?.postSync != null
      ? "chat"
      : preset?.post_sync !== undefined
        ? "preset"
        : account?.prepPostSync !== undefined
          ? "account"
          : "default"
  const postSync = chat?.postSync ?? preset?.post_sync ?? account?.prepPostSync ?? false
  return {
    enabled: chat?.agentEnabled ?? preset?.enabled ?? false,
    tools: chat?.agentTools ?? preset?.tools ?? null,
    spoilerSafe: chat?.spoilerSafe ?? preset?.spoiler_safe ?? false,
    outputContract: storyContract(chat?.outputContract) ?? preset?.output_contract ?? "send_message",
    requestCap: chat?.requestCap ?? preset?.request_cap ?? DEFAULT_REQUEST_CAP,
    workingBudget: chat?.workingBudget ?? preset?.working_budget ?? DEFAULT_WORKING_BUDGET,
    prepModel,
    prepModelSource,
    postSync,
    postSyncSource,
    mcpChoices,
    mcpHelperChoices,
    presetMcp,
    presetMcpHelper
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
    prep_model?: string
    post_sync?: boolean
    mcp_servers?: ReadonlyArray<{ readonly id: string; readonly enabled: boolean; readonly helper?: boolean }>
  } = {}
  if (input.enabled !== undefined) out.enabled = input.enabled
  if (input.tools !== undefined) out.tools = [...input.tools]
  if (input.spoiler_safe !== undefined) out.spoiler_safe = input.spoiler_safe
  if (input.output_contract !== undefined) out.output_contract = input.output_contract
  if (input.request_cap !== undefined) out.request_cap = input.request_cap
  if (input.working_budget !== undefined) out.working_budget = input.working_budget
  if (input.prep_model !== undefined && input.prep_model.trim() !== "") out.prep_model = input.prep_model.trim()
  if (input.post_sync !== undefined) out.post_sync = input.post_sync
  if (mcp && mcp.length > 0)
    out.mcp_servers = mcp.map((entry) => ({
      id: entry.id,
      enabled: entry.enabled,
      ...(entry.helper === undefined ? {} : { helper: entry.helper })
    }))
  return Object.keys(out).length > 0 ? out : undefined
}
