// Canonical built-in shared slot definitions and scope-key helpers for Story Workflows
// (spec/WORKFLOWS.md §3, §4.2). A user's selection for a built-in shared slot persists across
// every workflow that declares it; custom slots are scoped to a single workflow.
import { Schema } from "effect"

export const BUILTIN_PREFIX = "builtin:"

export const isBuiltinRef = (id: string): boolean => id.startsWith(BUILTIN_PREFIX) && id.length > BUILTIN_PREFIX.length

export const builtinIdOf = (ref: string): string | null => (isBuiltinRef(ref) ? ref.slice(BUILTIN_PREFIX.length) : null)

export const builtinRefOf = (id: string): string => `${BUILTIN_PREFIX}${id}`

export const SlotKind = Schema.Literals(["model", "preset", "tool"])
export type SlotKind = typeof SlotKind.Type

export const SlotScope = Schema.Literals(["builtin", "custom"])
export type SlotScope = typeof SlotScope.Type

export const ModelSlotCardinality = Schema.Literals(["single", "multi"])
export type ModelSlotCardinality = typeof ModelSlotCardinality.Type

export const ToolSlotSuggestedKind = Schema.Literals(["mcp", "image_model", "builtin"])
export type ToolSlotSuggestedKind = typeof ToolSlotSuggestedKind.Type

export const WorkflowStageKind = Schema.Literals(["reply", "stage"])
export type WorkflowStageKind = typeof WorkflowStageKind.Type

export const WORKFLOW_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** Prototype-polluting property names forbidden as workflow slugs or tool IDs. */
export const FORBIDDEN_WORKFLOW_SLUGS: ReadonlySet<string> = new Set(["constructor", "prototype", "__proto__"])

export const isValidWorkflowSlug = (slug: string): boolean =>
  WORKFLOW_SLUG_PATTERN.test(slug) && !FORBIDDEN_WORKFLOW_SLUGS.has(slug)

/** Valid built-in or plugin rollout tool identifier (letters/digits/underscore/hyphen, never `mcp_*` or `mcp:*`). */
export const BUILTIN_TOOL_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/

export const isValidBuiltinToolId = (toolId: string): boolean =>
  BUILTIN_TOOL_ID_PATTERN.test(toolId) && !/^mcp[_:]/i.test(toolId) && !FORBIDDEN_WORKFLOW_SLUGS.has(toolId)

export interface BuiltinModelSlotDef {
  readonly id: "main" | "agent" | "fast" | "vision" | "subagents"
  readonly scope: "builtin"
  readonly label: string
  readonly cardinality: ModelSlotCardinality
  readonly defaultDescription: string
}

export interface BuiltinPresetSlotDef {
  readonly id: "main" | "agent" | "fast" | "vision"
  readonly scope: "builtin"
  readonly label: string
  readonly defaultDescription: string
}

export interface BuiltinToolSlotDef {
  readonly id: "research" | "images" | "extra"
  readonly scope: "builtin"
  readonly label: string
  readonly suggestedKinds: ReadonlyArray<ToolSlotSuggestedKind>
  readonly defaultDescription: string
}

export const BUILTIN_MODEL_SLOTS: ReadonlyArray<BuiltinModelSlotDef> = [
  {
    id: "main",
    scope: "builtin",
    label: "Main",
    cardinality: "single",
    defaultDescription: "Primary model used to write the reply."
  },
  {
    id: "agent",
    scope: "builtin",
    label: "Agent",
    cardinality: "single",
    defaultDescription: "Behind-the-scenes DM, referee, or general agent stages."
  },
  {
    id: "fast",
    scope: "builtin",
    label: "Fast",
    cardinality: "single",
    defaultDescription: "Lightweight research, lookup, or state-sync stages."
  },
  {
    id: "vision",
    scope: "builtin",
    label: "Vision",
    cardinality: "single",
    defaultDescription: "Multimodal, visual inspection, or art-direction stages."
  },
  {
    id: "subagents",
    scope: "builtin",
    label: "Subagents",
    cardinality: "multi",
    defaultDescription: "Model pool for subagent helper tools."
  }
]

export const BUILTIN_PRESET_SLOTS: ReadonlyArray<BuiltinPresetSlotDef> = [
  {
    id: "main",
    scope: "builtin",
    label: "Main",
    defaultDescription: "Primary prompt preset used for the reply."
  },
  {
    id: "agent",
    scope: "builtin",
    label: "Agent",
    defaultDescription: "Prompt preset for agent or DM stages."
  },
  {
    id: "fast",
    scope: "builtin",
    label: "Fast",
    defaultDescription: "Prompt preset for lightweight research or sync stages."
  },
  {
    id: "vision",
    scope: "builtin",
    label: "Vision",
    defaultDescription: "Prompt preset for multimodal or visual stages."
  }
]

export const BUILTIN_TOOL_SLOTS: ReadonlyArray<BuiltinToolSlotDef> = [
  {
    id: "research",
    scope: "builtin",
    label: "Research & lore",
    suggestedKinds: ["mcp", "builtin"],
    defaultDescription: "External lore, rulebook, search, or compendium MCP servers."
  },
  {
    id: "images",
    scope: "builtin",
    label: "Image tools",
    suggestedKinds: ["image_model", "mcp"],
    defaultDescription: "Native image generation models and/or image MCP servers."
  },
  {
    id: "extra",
    scope: "builtin",
    label: "Extra tools",
    suggestedKinds: ["mcp", "builtin", "image_model"],
    defaultDescription: "General user-supplied MCP servers, plugin tools, or extra built-ins."
  }
]

const modelSlotById = new Map<string, BuiltinModelSlotDef>(BUILTIN_MODEL_SLOTS.map((slot) => [slot.id, slot]))
const presetSlotById = new Map<string, BuiltinPresetSlotDef>(BUILTIN_PRESET_SLOTS.map((slot) => [slot.id, slot]))
const toolSlotById = new Map<string, BuiltinToolSlotDef>(BUILTIN_TOOL_SLOTS.map((slot) => [slot.id, slot]))

export const getBuiltinModelSlot = (id: string): BuiltinModelSlotDef | undefined => modelSlotById.get(id)
export const getBuiltinPresetSlot = (id: string): BuiltinPresetSlotDef | undefined => presetSlotById.get(id)
export const getBuiltinToolSlot = (id: string): BuiltinToolSlotDef | undefined => toolSlotById.get(id)

export const isBuiltinSlotId = (kind: SlotKind, id: string): boolean => {
  switch (kind) {
    case "model":
      return modelSlotById.has(id)
    case "preset":
      return presetSlotById.has(id)
    case "tool":
      return toolSlotById.has(id)
  }
}

/**
 * Storage and lock key for a workflow slot binding:
 * - Built-in shared slot: `"builtin:<kind>:<slotId>"`
 * - Custom per-workflow slot: `"custom:<workflowKey>:<kind>:<slotId>"`
 *   where `workflowKey` is the Library workflow's `EntityId` or `"builtin:<id>"`.
 */
export const slotScopeKey = (workflowKey: string, scope: SlotScope, kind: SlotKind, slotId: string): string =>
  scope === "builtin" ? `builtin:${kind}:${slotId}` : `custom:${workflowKey}:${kind}:${slotId}`

export type ParsedSlotScopeKey =
  | { readonly scope: "builtin"; readonly kind: SlotKind; readonly slotId: string }
  | { readonly scope: "custom"; readonly workflowKey: string; readonly kind: SlotKind; readonly slotId: string }

const isSlotKind = (value: string): value is SlotKind => value === "model" || value === "preset" || value === "tool"

/** Parses a canonical `slotScopeKey`, preserving colons inside `builtin:<id>` workflow keys. */
export const parseSlotScopeKey = (scopeKey: string): ParsedSlotScopeKey | null => {
  if (scopeKey.startsWith("builtin:")) {
    const rest = scopeKey.slice("builtin:".length)
    const sep = rest.indexOf(":")
    if (sep <= 0) return null
    const kind = rest.slice(0, sep)
    const slotId = rest.slice(sep + 1)
    if (!isSlotKind(kind) || !isValidWorkflowSlug(slotId)) return null
    return { scope: "builtin", kind, slotId }
  }
  if (scopeKey.startsWith("custom:")) {
    const rest = scopeKey.slice("custom:".length)
    const lastSep = rest.lastIndexOf(":")
    if (lastSep <= 0) return null
    const slotId = rest.slice(lastSep + 1)
    const beforeSlot = rest.slice(0, lastSep)
    const kindSep = beforeSlot.lastIndexOf(":")
    if (kindSep <= 0) return null
    const kind = beforeSlot.slice(kindSep + 1)
    const workflowKey = beforeSlot.slice(0, kindSep)
    if (workflowKey.length === 0 || !isSlotKind(kind) || !isValidWorkflowSlug(slotId)) return null
    return { scope: "custom", workflowKey, kind, slotId }
  }
  return null
}

/** Builds a declared `WorkflowModelSlot` from a built-in shared slot definition. */
export const builtinModelSlot = (id: BuiltinModelSlotDef["id"], description?: string) => {
  const def = modelSlotById.get(id)!
  return {
    id: def.id,
    scope: "builtin" as const,
    label: def.label,
    cardinality: def.cardinality,
    description: description ?? def.defaultDescription
  }
}

/** Builds a declared `WorkflowPresetSlot` from a built-in shared slot definition. */
export const builtinPresetSlot = (id: BuiltinPresetSlotDef["id"], description?: string) => {
  const def = presetSlotById.get(id)!
  return {
    id: def.id,
    scope: "builtin" as const,
    label: def.label,
    description: description ?? def.defaultDescription
  }
}

/** Builds a declared `WorkflowToolSlot` from a built-in shared slot definition. */
export const builtinToolSlot = (
  id: BuiltinToolSlotDef["id"],
  options?: { readonly description?: string; readonly required?: boolean }
) => {
  const def = toolSlotById.get(id)!
  return {
    id: def.id,
    scope: "builtin" as const,
    label: def.label,
    description: options?.description ?? def.defaultDescription,
    ...(options?.required ? { required: true } : {}),
    suggestedKinds: [...def.suggestedKinds]
  }
}
