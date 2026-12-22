// The presets and the model a chat's replies really use at a position. A chat that chose none
// follows a default, so its state alone doesn't say: the resolution is `ReadStoryWorkflow`'s, the
// one its replies are written with. `get_cast` tells a workshop's assistant, and the library
// presets among them are in view beside the story (librarySight.ts, spec/WORKSHOP-CARDS.md §2.1).
import { DEFAULT_PRESET_REF, getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { BUILTIN_PRESET_LABEL, type GenerationDefaults } from "@dreamspan/shared/generation.ts"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { type Connection, type Model, resolveModel } from "@dreamspan/shared/providers.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import type {
  ModelSlotChoice,
  ResolvedPresetSlot,
  ResolvedWorkflowSlots
} from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"
import type { LibrarySight } from "./librarySight.ts"
import type { ToolContext } from "./tools.ts"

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

/** An enabled stage of the chat's workflow, as the app's stage settings show it. */
interface StageInUse {
  readonly name: string
  /** Where its preset is chosen; stages with the same one share the choice. Null: it uses the chat's preset. */
  readonly scopeKey: string | null
  /** Its own preset; null while it follows the chat's. */
  readonly preset: PresetInUse | null
  /** The chat chose for it, if only to follow the chat's preset. */
  readonly locked: boolean
}

/** The account's defaults as they would be after a change to them. */
export type DefaultsInstead = Partial<Pick<GenerationDefaults, "model" | "preset">>

/** The preset a new default model brings, as the app saves it: that of another connection's own. */
export const presetBrought = ({ reader, userId }: Pick<ToolContext, "reader" | "userId">, change: DefaultsInstead) =>
  Effect.gen(function* () {
    if (!change.model || change.preset !== undefined) return null
    const saved = yield* reader.GetGenerationDefaults({ userId })
    if (change.model.connection === saved.model?.connection) return null
    const connection = yield* reader
      .GetConnection({ userId, connectionId: change.model.connection })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    return connection?.presetOverrideRefId ?? null
  })

/**
 * `workflow`: whether the chat's replies run its workflow, as a story's do. A workshop's, and a
 * story's in agent mode without a workflow, take the chat's preset or else the account's, and pass
 * over the connection's. A chat whose workflow is gone can't reply until another is chosen, so it
 * uses no preset (`preset` null).
 */
export const setupInUse = (
  reader: Reader["Service"],
  userId: UserId,
  state: ChatState,
  { workflow, defaults }: { readonly workflow: boolean; readonly defaults?: DefaultsInstead | undefined }
) =>
  Effect.gen(function* () {
    const { workflowBinding, ...chosenHere } = storyWorkflowInput(state)
    const without = { ...chosenHere, ...(defaults ? { defaults } : {}) }
    const bound = workflow && workflowBinding ? { workflowBinding } : {}
    const read = yield* reader
      .ReadStoryWorkflow({ userId, ...without, ...bound })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    // Without its workflow, only the model is still known.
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
    const modelInUse = model ? { ...model, connectionName: connection?.name, from: slots.models["main"]!.source } : null
    // No workflow of its own: a workshop's replies run none.
    if (read === null) return { preset: null, stagePresets: [], model: modelInUse, workflow: null }

    const main = slots.presets["main"]
    const resolved: PresetInUse = main ? chosen(main) : { ref: DEFAULT_PRESET_REF, from: "app" }

    let preset = resolved
    if (!workflow || (!found.explicit && state.agentEnabled === true)) {
      if (resolved.from !== "chat") {
        const account =
          state.presetBindings[""] === undefined
            ? { ...(yield* reader.GetGenerationDefaults({ userId })), ...defaults }.preset
            : null
        preset = account === null ? { ref: DEFAULT_PRESET_REF, from: "app" } : { ref: account, from: "account" }
      }
    } else if (resolved.from === "account" && connection?.presetOverrideRefId === resolved.ref)
      preset = { ...resolved, from: "connection" }

    const enabled = workflow ? found.doc.stages.filter((stage) => stage.enabled) : []
    const stages = new Map<string, { readonly preset: PresetInUse; readonly stages: Array<string> }>()
    for (const stage of enabled) {
      const slot = slots.presets[stage.presetSlot]
      if (!slot || slot.slot.id === "main") continue
      if (slot.preset.ref === preset.ref && slot.preset.revision === preset.revision) continue
      const known = stages.get(slot.slot.id)
      if (known) known.stages.push(stage.name)
      else stages.set(slot.slot.id, { preset: chosen(slot), stages: [stage.name] })
    }
    return {
      preset,
      stagePresets: [...stages.values()],
      model: modelInUse,
      workflow: workflow
        ? {
            ref: found.workflowRef,
            /** The built-in's ref, or the library workflow's entity. */
            key: found.workflowKey,
            name: found.workflowLabel,
            /** False: the chat chose none, so it is a plain chat, or an agent's in agent mode. */
            chosen: found.explicit,
            agentMode: !found.explicit && state.agentEnabled === true,
            stages: enabled.map((stage): StageInUse => {
              const slot = slots.presets[stage.presetSlot]
              return {
                name: stage.name,
                scopeKey: !slot || slot.slot.id === "main" ? null : slot.scopeKey,
                preset: !slot || slot.slot.id === "main" || slot.isFollowingMain ? null : chosen(slot),
                locked: slot !== undefined && slot.slot.id !== "main" && slot.locked
              }
            })
          }
        : null
    }
  })
export type SetupInUse = Effect.Success<ReturnType<typeof setupInUse>>

/** The library presets among them, each with the saved version it stays on, if any. */
export const libraryPresetsOf = (setup: SetupInUse) =>
  [...(setup.preset ? [setup.preset] : []), ...setup.stagePresets.map((stage) => stage.preset)].flatMap(
    ({ ref, revision }) =>
      isBuiltinRef(ref) ? [] : [{ ref: ref as RefId, ...(revision ? { revision: revision as RevisionId } : {}) }]
  )

/** A model as the app's pickers name it, or nothing once it's gone. */
export const modelName = (reader: Reader["Service"], userId: UserId, model: ModelSlotChoice) =>
  Effect.gen(function* () {
    const found = yield* reader.GetModel({ userId, modelId: model.model })
    const connection = yield* reader.GetConnection({ userId, connectionId: model.connection })
    return pickerName(found, connection)
  }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)))
export const pickerName = (model: Model, connection: Connection) =>
  resolveModel(model.key, model.upstream, model.overrides, connection.compat, connection.providerSettings, connection)
    .name.value

/** Whether the assistant may open this preset now without a question. Outside a workshop nothing limits it. */
const mayOpen = (sight: LibrarySight | undefined, entityId: string) =>
  Effect.gen(function* () {
    if (!sight || (yield* sight.inView(entityId))) return true
    return sight.allows ? yield* sight.allows("library.presets") : false
  })

type FactsContext = Pick<ToolContext, "reader" | "userId" | "sight">

const FROM: Record<From, string> = {
  chat: "this chat",
  connection: "the connection's own preset",
  account: "the account's current preset",
  app: "the app, as nothing else is chosen"
}

const presetFacts = ({ reader, userId, sight }: FactsContext, preset: PresetInUse, stages?: ReadonlyArray<string>) =>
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
          ? "This is the app's built-in preset. It can't be edited in place. change_chat with SlotPreset chooses another for these stages."
          : "This is the app's built-in preset. It can't be edited in place. To give this chat its own, create_preset makes an editable copy, then change_chat with Preset uses it here."
      }
    const ref = yield* reader
      .GetLibraryRef({ userId, refId: preset.ref as RefId })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    const shown = ref !== null && (yield* mayOpen(sight, ref.entityId))
    const note = [
      ref && !shown ? "Its name isn't given here, as opening it needs the user's permission." : "",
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
      ...(shown ? { entityId: ref.entityId, name: ref.label } : {}),
      ...(preset.revision === undefined ? {} : { revision: preset.revision }),
      from,
      ...forStages,
      ...(note ? { note } : {})
    }
  })

/** A stage's own preset as its line names it: by name where the assistant may open it, else by id. */
const stagePresetName = ({ reader, userId, sight }: FactsContext, { ref }: PresetInUse) =>
  Effect.gen(function* () {
    if (isBuiltinRef(ref)) return getBuiltinPreset(ref)?.label ?? BUILTIN_PRESET_LABEL
    const found = yield* reader
      .GetLibraryRef({ userId, refId: ref as RefId })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    return found && (yield* mayOpen(sight, found.entityId)) ? found.label : ref
  })

const workflowFacts = (context: FactsContext, workflow: NonNullable<SetupInUse["workflow"]>) =>
  Effect.gen(function* () {
    const builtIn = isBuiltinRef(workflow.ref)
    const named = builtIn || (yield* mayOpen(context.sight, workflow.key))
    return {
      id: workflow.ref,
      ...(named ? { name: workflow.name } : {}),
      ...(builtIn ? { builtIn } : {}),
      from: workflow.chosen ? "this chat" : "the app, as nothing else is chosen",
      ...(workflow.agentMode ? { note: "Agent mode is on, so its replies use tools without a workflow." } : {}),
      stages: yield* Effect.forEach(workflow.stages, (stage) =>
        Effect.gen(function* () {
          const preset = stage.preset ? yield* stagePresetName(context, stage.preset) : "the chat's preset"
          const from = stage.locked ? "this chat" : stage.preset ? "the account's choice for this stage" : null
          return { stage: stage.name, preset, ...(from ? { from } : {}) }
        })
      )
    }
  })

/**
 * What `get_cast` says in place of the chat's own choices, which are null while it follows a default.
 * It asks the user nothing: a preset the assistant couldn't open without a question goes unnamed.
 */
export const setupFacts = (context: FactsContext, setup: SetupInUse) =>
  Effect.gen(function* () {
    const { reader, userId } = context
    const { model, stagePresets } = setup
    const name = model ? yield* modelName(reader, userId, model) : undefined
    return {
      preset: setup.preset
        ? yield* presetFacts(context, setup.preset)
        : {
            note: "This chat's workflow is gone, so it uses no preset and can't write a reply until another workflow is chosen."
          },
      ...(stagePresets.length === 0
        ? {}
        : {
            stagePresets: yield* Effect.forEach(stagePresets, ({ preset, stages }) =>
              presetFacts(context, preset, stages)
            )
          }),
      model: model
        ? {
            connection: model.connection,
            ...(model.connectionName === undefined ? {} : { connectionName: model.connectionName }),
            model: model.model,
            ...(name === undefined ? {} : { name }),
            from: model.from === "chat" ? "this chat" : "the account's current model"
          }
        : { note: "No model is chosen for this chat or the account, so it can't write a reply yet." },
      ...(setup.workflow
        ? { workflow: yield* workflowFacts(context, setup.workflow) }
        : setup.preset
          ? {}
          : { workflow: { note: "The workflow this chat chose is gone. change_chat with Workflow chooses another." } })
    }
  })
