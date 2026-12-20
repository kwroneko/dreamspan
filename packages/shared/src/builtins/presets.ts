// Live code-backed registry of built-in Prompt Presets (spec/WORKFLOWS.md §3.1 [D]).
// Single source of truth shared by both the live preset registry and server assembly
// (`packages/server/src/db/assemblySources.ts` `builtinPreset`).
import {
  PRESET_SCHEMA_VERSION,
  promptPreset,
  type LegacyPresetDoc,
  type PresetDoc,
  type PresetPrompt,
  type PromptOrderEntry
} from "../docs/preset.ts"
import { BUILTIN_PRESET_LABEL } from "../generation.ts"
import { withEndOfRequest } from "../presetConditions.ts"
import { agentInstructionsPrompt, newestMessage, ownTurnNotes, presetOrder } from "../presetOrder.ts"
import { canonicalDocHash } from "./docHash.ts"
import { builtinIdOf, builtinRefOf } from "./slots.ts"

export const DEFAULT_PRESET_REF = "builtin:default"
export const APPEND_ONLY_RP_PRESET_REF = "builtin:append-only-rp"

export interface BuiltinPreset {
  readonly id: string
  readonly ref: string
  readonly label: string
  readonly description: string
  readonly order: number
  readonly doc: PresetDoc
  readonly docHash: string
}

const stPrompt = (
  fields: Pick<PresetPrompt, "identifier" | "name"> &
    Partial<Pick<PresetPrompt, "content" | "marker" | "forbid_overrides">>
): PresetPrompt => ({
  identifier: fields.identifier,
  name: fields.name,
  role: "system",
  content: fields.content ?? "",
  system_prompt: true,
  marker: fields.marker ?? false,
  injection_position: "relative",
  injection_depth: 4,
  injection_order: 100,
  injection_trigger: [],
  forbid_overrides: fields.forbid_overrides ?? false
})

const DEFAULT_BASE_PROMPTS: ReadonlyArray<PresetPrompt> = [
  stPrompt({
    identifier: "main",
    name: "Main Prompt",
    content: "Write {{char}}'s next reply in a fictional chat between {{charIfNotGroup}} and {{user}}.",
    forbid_overrides: true
  }),
  stPrompt({ identifier: "nsfw", name: "Auxiliary Prompt" }),
  stPrompt({ identifier: "dialogueExamples", name: "Chat Examples", marker: true }),
  stPrompt({ identifier: "jailbreak", name: "Post-History Instructions", forbid_overrides: true }),
  stPrompt({ identifier: "chatHistory", name: "Chat History", marker: true }),
  stPrompt({ identifier: "worldInfoAfter", name: "World Info (after)", marker: true }),
  stPrompt({ identifier: "worldInfoBefore", name: "World Info (before)", marker: true }),
  stPrompt({
    identifier: "enhanceDefinitions",
    name: "Enhance Definitions",
    content:
      "If you have more knowledge of {{char}}, add to the character's lore and personality to enhance them but keep the Character Sheet's definitions absolute."
  }),
  stPrompt({ identifier: "charDescription", name: "Char Description", marker: true }),
  stPrompt({ identifier: "charPersonality", name: "Char Personality", marker: true }),
  stPrompt({ identifier: "scenario", name: "Scenario", marker: true }),
  stPrompt({ identifier: "personaDescription", name: "Persona Description", marker: true }),
  newestMessage,
  ownTurnNotes
]

const DEFAULT_BASE_ORDER: ReadonlyArray<PromptOrderEntry> = [
  "main",
  "worldInfoBefore",
  "personaDescription",
  "charDescription",
  "charPersonality",
  "scenario",
  "enhanceDefinitions",
  "nsfw",
  "worldInfoAfter",
  "dialogueExamples",
  "chatHistory",
  "newestMessage",
  "ownTurnNotes",
  "jailbreak"
].map((identifier) => ({ identifier, enabled: identifier !== "enhanceDefinitions" }))

const defaultBaseWithEndOfRequest = withEndOfRequest<LegacyPresetDoc>({
  schema_version: PRESET_SCHEMA_VERSION,
  prompts: [...DEFAULT_BASE_PROMPTS],
  order: presetOrder(DEFAULT_BASE_PROMPTS, DEFAULT_BASE_ORDER),
  samplers: {
    temperature: 1,
    frequency_penalty: 0,
    presence_penalty: 0,
    top_p: 1,
    top_k: 0,
    top_a: 0,
    min_p: 0,
    repetition_penalty: 1,
    openai_max_context: 4095,
    openai_max_tokens: 300,
    max_context_unlocked: false,
    seed: -1,
    n: 1,
    reasoning_effort: "auto",
    verbosity: "auto"
  },
  utility_prompts: {
    impersonation_prompt: "",
    new_chat_prompt: "[Start a new Chat]",
    new_group_chat_prompt: "[Start a new group chat. Group members: {{group}}]",
    new_example_chat_prompt: "[Example Chat]",
    continue_nudge_prompt: "",
    group_nudge_prompt: "",
    send_if_empty: "",
    wi_format: "{0}",
    scenario_format: "{{scenario}}",
    personality_format: "{{personality}}"
  },
  names_behavior: "default",
  squash: false,
  postprocess: "none",
  use_sysprompt: false,
  prefill: {
    assistant: "",
    impersonation: "",
    continue: false,
    continue_postfix: " "
  },
  regex: [],
  regex_approved: false,
  extensions: {},
  unsupported: {}
}).doc

/**
 * Full legacy-compatible default built-in preset (including ST sampler/wire defaults), used by
 * server assembly (`assemblySources.ts` `builtinPreset`) as the single source of truth.
 */
export const builtinDefaultLegacyPreset: LegacyPresetDoc = {
  ...defaultBaseWithEndOfRequest,
  prompts: [...defaultBaseWithEndOfRequest.prompts, agentInstructionsPrompt],
  order: [...defaultBaseWithEndOfRequest.order, { identifier: agentInstructionsPrompt.identifier, enabled: true }]
}

/** Portable prompt-only document for `builtin:default`. */
export const builtinDefaultPresetDoc: PresetDoc = promptPreset(builtinDefaultLegacyPreset)

const APPEND_ONLY_RP_PROMPTS: ReadonlyArray<PresetPrompt> = [
  stPrompt({
    identifier: "main",
    name: "Main Prompt",
    content:
      "Write {{char}}'s next reply in a fictional chat between {{charIfNotGroup}} and {{user}}. Lore entries, note updates, and speaker cues may appear inline in <system-reminder> blocks; each cue applies only to the immediately following response.",
    forbid_overrides: true
  }),
  stPrompt({ identifier: "dialogueExamples", name: "Chat Examples", marker: true }),
  stPrompt({ identifier: "chatHistory", name: "Chat History", marker: true }),
  stPrompt({ identifier: "charDescription", name: "Char Description", marker: true }),
  stPrompt({ identifier: "charPersonality", name: "Char Personality", marker: true }),
  stPrompt({ identifier: "scenario", name: "Scenario", marker: true }),
  stPrompt({ identifier: "personaDescription", name: "Persona Description", marker: true })
]

const APPEND_ONLY_RP_ORDER: ReadonlyArray<PromptOrderEntry> = [
  "main",
  "personaDescription",
  "charDescription",
  "charPersonality",
  "scenario",
  "dialogueExamples",
  "chatHistory"
].map((identifier) => ({ identifier, enabled: true }))

const appendOnlyRpLegacyPreset: LegacyPresetDoc = withEndOfRequest<LegacyPresetDoc>({
  schema_version: PRESET_SCHEMA_VERSION,
  prompts: [...APPEND_ONLY_RP_PROMPTS, agentInstructionsPrompt],
  order: [...APPEND_ONLY_RP_ORDER, { identifier: agentInstructionsPrompt.identifier, enabled: true }],
  samplers: defaultBaseWithEndOfRequest.samplers,
  utility_prompts: {
    ...defaultBaseWithEndOfRequest.utility_prompts,
    group_nudge_prompt: "[Next speaker: {{char}}]"
  },
  names_behavior: "default",
  squash: false,
  postprocess: "none",
  use_sysprompt: false,
  prefill: {
    assistant: "",
    impersonation: "",
    continue: false,
    continue_postfix: " "
  },
  regex: [],
  regex_approved: false,
  extensions: {},
  unsupported: {}
}).doc

/** Portable prompt-only document for `builtin:append-only-rp`. */
export const builtinAppendOnlyRpPresetDoc: PresetDoc = promptPreset(appendOnlyRpLegacyPreset)

const definePreset = (entry: {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly order: number
  readonly doc: PresetDoc
}): BuiltinPreset => ({
  id: entry.id,
  ref: builtinRefOf(entry.id),
  label: entry.label,
  description: entry.description,
  order: entry.order,
  doc: entry.doc,
  docHash: canonicalDocHash(entry.doc)
})

export const BUILTIN_PRESETS: ReadonlyArray<BuiltinPreset> = [
  definePreset({
    id: "default",
    label: BUILTIN_PRESET_LABEL,
    description: "Standard SillyTavern-compatible chat-completion prompt preset.",
    order: 10,
    doc: builtinDefaultPresetDoc
  }),
  definePreset({
    id: "append-only-rp",
    label: "Append-Only RP",
    description:
      "Clean append-only roleplay preset without volatile post-history prompts or prefill, keeping thinking signatures and KV cache intact across turns.",
    order: 20,
    doc: builtinAppendOnlyRpPresetDoc
  })
]

const presetById = new Map<string, BuiltinPreset>(BUILTIN_PRESETS.map((entry) => [entry.id, entry]))

/** Looks up a built-in preset by bare ID (`"default"`) or full ref (`"builtin:default"`). */
export const getBuiltinPreset = (idOrRef: string): BuiltinPreset | undefined => {
  const id = builtinIdOf(idOrRef) ?? idOrRef
  return presetById.get(id)
}

export const listBuiltinPresets = (): ReadonlyArray<BuiltinPreset> => BUILTIN_PRESETS
