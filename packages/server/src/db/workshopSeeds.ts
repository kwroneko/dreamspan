// The library items the first workshop seeds (spec/WORKSHOP-CONTEXT.md §4.3): a registered,
// extendable set. Each is created once per user as an ordinary editable library entry; the
// entry marked `default` of each kind is what new workshops start with. More assistant cards
// can be registered (the owner: "We will likely supply some default ones of our own").
import { newCardDoc } from "@dreamspan/shared/editing.ts"
import { promptPreset, type PresetDoc } from "@dreamspan/shared/docs/preset.ts"
import { charDefinitions, mainPrompt, newestMessage } from "@dreamspan/shared/presetOrder.ts"
import { makeRegistry } from "@dreamspan/shared/registry.ts"
import { workshopPieces } from "@dreamspan/shared/workshopPreset.ts"
import { builtinPreset } from "./assemblySources.ts"

export interface WorkshopSeed {
  readonly id: string
  readonly kind: "card" | "preset"
  readonly order: number
  readonly label: string
  /** `entity_revisions.origin_ref` of its first revision: `builtin:<id>@<version>`. */
  readonly originRef: string
  /** What new workshops start with, of its kind (the first by order when several say so). */
  readonly default?: boolean
  readonly doc: () => object
}

const SKILL_LISTS: ReadonlySet<string> = new Set(["skillsIndex", "cardSkills"])

const assistant = {
  ...newCardDoc("Assistant"),
  description:
    "Practical and brief. You say what you're about to change, change it, then say what you changed. You don't describe changes you haven't made.",
  first_mes: "What would you like to work on, {{user}}?"
}

/** The Workshop preset as shipped: what a first workshop seeds and New preset can start from. */
export const workshopPreset = (): PresetDoc => {
  const base = promptPreset(builtinPreset)
  const pieces = workshopPieces()
  return {
    ...base,
    prompts: [
      {
        ...mainPrompt,
        content:
          "You are the workshop assistant in a roleplay app. You help {{user}} with the app itself: characters, chats, prompt presets, lorebooks, settings, and plugins that change how the app works. You don't roleplay here."
      },
      charDefinitions,
      { ...newestMessage, identifier: "chatHistory", name: "Chat history" },
      newestMessage,
      ...pieces.map((p) => p.prompt)
    ],
    // The skill lists stay off until the user wants them (§4.2). Workspace instructions are on and
    // empty, which sends nothing until the user writes some.
    order: [
      ...[
        "main",
        "charDefinitions",
        ...pieces.map((p) => p.prompt.identifier).filter((id) => !SKILL_LISTS.has(id)),
        "chatHistory",
        "newestMessage"
      ].map((identifier) => ({ identifier, enabled: true })),
      ...[...SKILL_LISTS].map((identifier) => ({ identifier, enabled: false }))
    ],
    utility_prompts: { ...builtinPreset.utility_prompts, new_chat_prompt: "", new_group_chat_prompt: "" },
    prefill: { assistant: "", impersonation: "", continue: false, continue_postfix: "" }
  }
}

/**
 * The seeds, read in the writer worker by `CreateWorkshop`. A registration made on the main
 * thread doesn't reach that worker yet: shipping more default cards means adding entries here.
 * @public
 */
export const workshopSeeds = makeRegistry<WorkshopSeed>([
  {
    id: "workshop-assistant",
    kind: "card",
    order: 10,
    label: "Assistant",
    originRef: "builtin:workshop-assistant@1",
    default: true,
    doc: () => assistant
  },
  {
    id: "workshop-preset",
    kind: "preset",
    order: 10,
    label: "Workshop",
    originRef: "builtin:workshop-preset@4",
    default: true,
    doc: workshopPreset
  }
])

/** The default seed of a kind: the first by order marked default, else the first. */
export const defaultSeed = (kind: WorkshopSeed["kind"]) => {
  const seeds = workshopSeeds
    .list()
    .filter((s) => s.kind === kind)
    .toSorted((a, b) => a.order - b.order)
  return seeds.find((s) => s.default) ?? seeds[0]
}
