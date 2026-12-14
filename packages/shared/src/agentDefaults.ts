// Shared resolution of story agent settings (spec/AGENTIC-RP.md): explicit per-chat overrides on
// a branch win over optional defaults carried by the active prompt preset (`PresetDoc.agent_defaults`),
// which in turn win over app defaults (and for MCP servers, over the account's Stories switch).
import type { PresetAgentDefaults } from "./docs/preset.ts"
import { DEFAULT_REQUEST_CAP, DEFAULT_WORKING_BUDGET } from "./state.ts"

export type StoryOutputContract = "send_message" | "final_text" | "both"

/** The subset of `ChatState` or `Cast` that holds per-chat agent overrides. */
export interface AgentSettingsInput {
  readonly agentEnabled?: boolean | null | undefined
  readonly agentTools?: ReadonlyArray<string> | null | undefined
  readonly spoilerSafe?: boolean | null | undefined
  readonly outputContract?: string | null | undefined
  readonly requestCap?: number | null | undefined
  readonly workingBudget?: number | null | undefined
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

/** Combines explicit branch overrides with optional preset defaults and app defaults. */
export const resolveAgentSettings = (
  chat: AgentSettingsInput | null | undefined,
  preset?: PresetAgentDefaults | null | undefined
): ResolvedAgentSettings => {
  const presetMcp: Record<string, boolean> = {}
  const presetMcpHelper: Record<string, boolean> = {}
  for (const entry of preset?.mcp_servers ?? []) {
    presetMcp[entry.id] = entry.enabled
    if (entry.helper !== undefined) presetMcpHelper[entry.id] = entry.helper
  }
  const mcpChoices: Record<string, boolean> = { ...presetMcp, ...(chat?.agentMcp ?? {}) }
  const mcpHelperChoices: Record<string, boolean> = { ...presetMcpHelper, ...(chat?.agentMcpHelper ?? {}) }
  return {
    enabled: chat?.agentEnabled ?? preset?.enabled ?? false,
    tools: chat?.agentTools ?? preset?.tools ?? null,
    spoilerSafe: chat?.spoilerSafe ?? preset?.spoiler_safe ?? false,
    outputContract: storyContract(chat?.outputContract) ?? preset?.output_contract ?? "send_message",
    requestCap: chat?.requestCap ?? preset?.request_cap ?? DEFAULT_REQUEST_CAP,
    workingBudget: chat?.workingBudget ?? preset?.working_budget ?? DEFAULT_WORKING_BUDGET,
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
    mcp_servers?: ReadonlyArray<{ readonly id: string; readonly enabled: boolean; readonly helper?: boolean }>
  } = {}
  if (input.enabled !== undefined) out.enabled = input.enabled
  if (input.tools !== undefined) out.tools = [...input.tools]
  if (input.spoiler_safe !== undefined) out.spoiler_safe = input.spoiler_safe
  if (input.output_contract !== undefined) out.output_contract = input.output_contract
  if (input.request_cap !== undefined) out.request_cap = input.request_cap
  if (input.working_budget !== undefined) out.working_budget = input.working_budget
  if (mcp && mcp.length > 0)
    out.mcp_servers = mcp.map((entry) => ({
      id: entry.id,
      enabled: entry.enabled,
      ...(entry.helper === undefined ? {} : { helper: entry.helper })
    }))
  return Object.keys(out).length > 0 ? out : undefined
}
