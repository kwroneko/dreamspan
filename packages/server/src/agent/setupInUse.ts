// The presets and the model a chat's replies really use at a position. A chat that chose none
// follows a default, so its state alone doesn't say: the resolution is `ReadStoryWorkflow`'s, the
// one its replies are written with. `get_cast` tells a workshop's assistant, and the library
// presets among them are in view beside the story (librarySight.ts, spec/WORKSHOP-CARDS.md §2.1).
import { DEFAULT_PRESET_REF, getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { BUILTIN_PRESET_LABEL } from "@dreamspan/shared/generation.ts"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import type { ResolvedPresetSlot, ResolvedWorkflowSlots } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"

/** A chat's folded choices of workflow, models, presets and tools, as `ReadStoryWorkflow` takes them. */
export const storyWorkflowInput = (state: ChatState) => {
  const mainPreset = state.presetBindings[""]
  return {
    ...(state.workflowBinding
      ? {
          workflowBinding: {
            ref: state.workflowBinding.ref,
            ...(state.workflowBinding.revision ? { revision: state.workflowBinding.revision as RevisionId } : {})
          }
        }
      : {}),
    ...(state.slotModelBindings ? { slotModelBindings: state.slotModelBindings } : {}),
    ...(state.slotPresetBindings
      ? {
          slotPresetBindings: Object.fromEntries(
            Object.entries(state.slotPresetBindings).map(([k, v]) => [
              k,
              { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
            ])
          )
        }
      : {}),
    ...(state.slotToolBindings ? { slotToolBindings: state.slotToolBindings } : {}),
    mainModelBinding: state.modelBindings[""] ?? null,
    mainPresetBinding:
      mainPreset !== undefined
        ? {
            ref: mainPreset.ref ?? null,
            ...(mainPreset.revision ? { revision: mainPreset.revision as RevisionId } : {}),
            locked: true
          }
        : null
  }
}

type From = "chat" | "connection" | "account" | "app"
interface PresetInUse {
  /** `builtin:<id>`, or the preset's library id. */
  readonly ref: string
  readonly revision?: string | undefined
  readonly from: From
}

/**
 * `workflow`: whether the chat's replies run its workflow, as a story's do. A workshop's, and a
 * story's in agent mode without a workflow, take the chat's preset or else the account's, and pass
 * over the connection's.
 */
export const setupInUse = (
  reader: Reader["Service"],
  userId: UserId,
  state: ChatState,
  { workflow }: { readonly workflow: boolean }
) =>
  Effect.gen(function* () {
    const input = storyWorkflowInput(state)
    const read = yield* reader
      .ReadStoryWorkflow({ userId, ...input })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    // Its workflow is gone, so it can't reply until another is chosen: what it uses without one.
    const { workflowBinding: _gone, ...without } = input
    const found = read ?? (yield* reader.ReadStoryWorkflow({ userId, ...without }))
    const slots = JSON.parse(found.resolvedSlotsJson) as ResolvedWorkflowSlots
    const model = slots.models["main"]?.models[0]
    const connection = model
      ? yield* reader
          .GetConnection({ userId, connectionId: model.connection })
          .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
      : null
    const chosen = (slot: ResolvedPresetSlot): PresetInUse => ({
      ...slot.preset,
      from: slot.source === "default" ? "app" : slot.source
    })
    const main = slots.presets["main"]
    const resolved: PresetInUse = main ? chosen(main) : { ref: DEFAULT_PRESET_REF, from: "app" }

    let preset = resolved
    if (!workflow || (!found.explicit && state.agentEnabled === true)) {
      if (resolved.from !== "chat") {
        const account =
          state.presetBindings[""] === undefined ? (yield* reader.GetGenerationDefaults({ userId })).preset : null
        preset = account === null ? { ref: DEFAULT_PRESET_REF, from: "app" } : { ref: account, from: "account" }
      }
    } else if (resolved.from === "account" && connection?.presetOverrideRefId === resolved.ref)
      preset = { ...resolved, from: "connection" }

    const stages = new Map<string, { readonly preset: PresetInUse; readonly stages: Array<string> }>()
    for (const stage of workflow ? found.doc.stages : []) {
      const slot = slots.presets[stage.presetSlot]
      if (!stage.enabled || !slot || slot.slot.id === "main") continue
      if (slot.preset.ref === preset.ref && slot.preset.revision === preset.revision) continue
      const known = stages.get(slot.slot.id)
      if (known) known.stages.push(stage.name)
      else stages.set(slot.slot.id, { preset: chosen(slot), stages: [stage.name] })
    }
    return {
      preset,
      stagePresets: [...stages.values()],
      model: model ? { ...model, connectionName: connection?.name, from: slots.models["main"]!.source } : null,
      workflowGone: read === null
    }
  })
export type SetupInUse = Effect.Success<ReturnType<typeof setupInUse>>

/** The library presets among them, by library id. */
export const libraryPresetsOf = (setup: SetupInUse): ReadonlyArray<string> =>
  [setup.preset, ...setup.stagePresets.map((stage) => stage.preset)].flatMap(({ ref }) =>
    isBuiltinRef(ref) ? [] : [ref]
  )

const FROM: Record<From, string> = {
  chat: "this chat",
  connection: "the connection's own preset",
  account: "the account's current preset",
  app: "the app, as nothing else is chosen"
}

const presetFacts = (reader: Reader["Service"], userId: UserId, preset: PresetInUse, stages?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const from = stages && preset.from === "account" ? "the account's choice for these stages" : FROM[preset.from]
    const forStages = stages ? { stages } : {}
    if (isBuiltinRef(preset.ref))
      return {
        builtIn: true,
        name: getBuiltinPreset(preset.ref)?.label ?? BUILTIN_PRESET_LABEL,
        from,
        ...forStages,
        note: stages
          ? "This is the app's built-in preset. It can't be edited in place, and change_chat doesn't choose a stage's preset: that is done in the app."
          : "This is the app's built-in preset. It can't be edited in place. To give this chat its own, create_preset makes an editable copy, then change_chat with Preset uses it here."
      }
    const ref = yield* reader
      .GetLibraryRef({ userId, refId: preset.ref as RefId })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    const note = [
      preset.from === "chat"
        ? ""
        : `This chat follows a default. Other chats that follow it use this preset too, so an edit reaches them.`,
      preset.revision === undefined
        ? ""
        : `This chat stays on the saved version in revision, so an edit to the preset doesn't change its replies${stages ? "" : " until change_chat sets the preset again"}.`
    ]
      .filter(Boolean)
      .join(" ")
    return {
      id: preset.ref,
      ...(ref ? { entityId: ref.entityId, name: ref.label } : {}),
      ...(preset.revision === undefined ? {} : { revision: preset.revision }),
      from,
      ...forStages,
      ...(note ? { note } : {})
    }
  })

/** What `get_cast` says in place of the chat's own choices, which are null while it follows a default. */
export const setupFacts = (reader: Reader["Service"], userId: UserId, setup: SetupInUse) =>
  Effect.gen(function* () {
    const { model, stagePresets } = setup
    const key = model
      ? yield* reader.GetModel({ userId, modelId: model.model }).pipe(
          Effect.map((found) => found.key),
          Effect.catchTag("NotFound", () => Effect.succeed(undefined))
        )
      : undefined
    return {
      preset: yield* presetFacts(reader, userId, setup.preset),
      ...(stagePresets.length === 0
        ? {}
        : {
            stagePresets: yield* Effect.forEach(stagePresets, ({ preset, stages }) =>
              presetFacts(reader, userId, preset, stages)
            )
          }),
      model: model
        ? {
            connection: model.connection,
            ...(model.connectionName === undefined ? {} : { connectionName: model.connectionName }),
            model: model.model,
            ...(key === undefined ? {} : { name: key }),
            from: model.from === "chat" ? "this chat" : "the account's current model"
          }
        : { note: "No model is chosen for this chat or the account, so it can't write a reply yet." },
      ...(setup.workflowGone
        ? { workflowNote: "This chat's workflow is gone, so it can't write a reply until another is chosen." }
        : {})
    }
  })
