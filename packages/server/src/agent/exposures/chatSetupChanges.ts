// change_chat's workflow, preset and model changes: what the assistant names, turned into the change
// the chat header's own controls make, and what the user is asked. Each holds from the position the
// change is made at, on that branch only. Account choices for a stage stay the user's (exclusions.ts).
import { BUILTIN_PRESETS, DEFAULT_PRESET_REF, getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { BUILTIN_WORKFLOWS, DEFAULT_WORKFLOW_REF, getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { Chat, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { EntityKind, LibraryRef, RefId } from "@dreamspan/shared/library.ts"
import type { ModelSlotChoice } from "@dreamspan/shared/workflowResolution.ts"
import { SLOT_SAME } from "@dreamspan/shared/workflowResolution.ts"
import { type ChatState, foldState } from "@dreamspan/shared/state.ts"
import { Effect, Schema } from "effect"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { classOfKind } from "../capabilities.ts"
import { CANT_WORK_OUT, namedItems, openedBySetup, storyState } from "../librarySight.ts"
import { type OperationExposure, setOpened } from "../operations.ts"
import { type DefaultsInstead, modelName, type SetupInUse, setupInUse, storyWorkflowInput } from "../setupInUse.ts"
import type { ToolContext } from "../tools.ts"

const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const fail = (message: string) => Effect.fail(new Error(message))

export const setupChangeSchemas = [
  Schema.TaggedStruct("Workflow", {
    ref: Schema.NullOr(name).annotate({ description: "By id or name from list_chat_options; null is Plain chat." })
  }),
  Schema.TaggedStruct("SlotPreset", {
    stage: name.annotate({ description: "A stage of the chat's workflow, by name from get_cast." }),
    ref: Schema.NullOr(name).annotate({
      description: "A preset, same (the chat's own preset), or null to drop the chat's choice for it."
    })
  }),
  Schema.TaggedStruct("DefaultPreset", {}),
  Schema.TaggedStruct("DefaultModel", {})
]

/** Where a chat's settings are read and changed, as `chatPayload` resolves it. */
export interface SetupPosition {
  readonly chatId: Chat["id"]
  readonly forkId: ForkId | null
  readonly slotId: SlotId | null
}

/** The chat's setup there: a story beside the workshop at the reply's position, exactly. */
export const setupAt = (ctx: ToolContext, at: SetupPosition) =>
  Effect.gen(function* () {
    const proof = ctx.cache.get(`operation:proof:${ctx.toolCallId}`) as { storyAt?: unknown } | undefined
    const chat = yield* ctx.reader.GetChat({ userId: ctx.userId, chatId: at.chatId })
    const events = yield* ctx.reader.StateEventsAt({
      userId: ctx.userId,
      ...at,
      ...(proof?.storyAt ? {} : { displayEnd: true })
    })
    const state = foldState(events)
    const workflow = chatKinds.get(chat.kind)?.allowsOutside !== true
    return { state, workflow, setup: yield* setupInUse(ctx.reader, ctx.userId, state, { workflow }) }
  })
type SetupAt = Effect.Success<ReturnType<typeof setupAt>>

type Find = (kind: EntityKind, value: unknown) => Effect.Effect<LibraryRef, unknown>

/** A built-in by id or name, else the user's own by the rule for any library item. */
const chosenWorkflow = (ctx: ToolContext, find: Find, wanted: string) =>
  Effect.gen(function* () {
    const byId = isBuiltinRef(wanted) ? getBuiltinWorkflow(wanted) : undefined
    if (byId) return byId.ref
    const label = wanted.toLocaleLowerCase()
    const builtIn = BUILTIN_WORKFLOWS.find((entry) => entry.label.toLocaleLowerCase() === label)
    if (!builtIn) return (yield* find("workflow", wanted)).id
    const own = yield* ctx.reader.ListLibrary({ userId: ctx.userId, kind: "workflow", tag: null, archived: false })
    const { sight } = ctx
    const known = !sight || (yield* sight.allows?.(classOfKind("workflow")) ?? Effect.succeed(false))
    // One the assistant may not open is not told of: the name is then the built-in's.
    const same = yield* Effect.filter(
      own.filter((ref) => ref.label.toLocaleLowerCase() === label),
      (ref) => (known ? Effect.succeed(true) : sight!.inView(ref.entityId))
    )
    if (same.length > 0)
      return yield* fail("More than one workflow has that name. Choose it by its id from list_chat_options.")
    return builtIn.ref
  })

const chosenStage = ({ setup, workflow }: SetupAt, wanted: string) =>
  Effect.gen(function* () {
    if (!workflow) return yield* fail("Only a story's chat has a workflow.")
    if (!setup.workflow) return yield* fail("This chat's workflow is gone. Choose another with Workflow first.")
    const { stages } = setup.workflow
    const stage = stages.find((entry) => entry.name.toLocaleLowerCase() === wanted.toLocaleLowerCase())
    if (!stage)
      return yield* fail(`Name one of its workflow's stages: ${JSON.stringify(stages.map((entry) => entry.name))}.`)
    if (stage.scopeKey === null)
      return yield* fail(`“${stage.name}” uses the chat's own preset. Change that with Preset.`)
    return { ...stage, scopeKey: stage.scopeKey }
  })

/** The app's own change for one of `setupChangeSchemas`, or null for another. */
export const adaptSetupChange = (
  ctx: ToolContext,
  at: SetupPosition,
  change: Readonly<Record<string, unknown>>,
  find: Find
) =>
  Effect.gen(function* () {
    if (!setupChangeSchemas.some((schema) => schema.fields._tag.ast.literal === change._tag)) return null
    const now = yield* setupAt(ctx, at)
    const { state } = now
    if (change._tag === "DefaultPreset") {
      if (state.presetBindings[""] === undefined)
        return yield* fail("This chat's preset isn't locked: it follows the default already.")
      return { _tag: "DefaultPreset" }
    }
    if (change._tag === "DefaultModel") {
      if (state.modelBindings[""] === undefined)
        return yield* fail("This chat's model isn't locked: it follows the default already.")
      return { _tag: "DefaultModel" }
    }
    if (change._tag === "Workflow") {
      if (!now.workflow) return yield* fail("Only a story's chat has a workflow.")
      const ref = change.ref === null ? DEFAULT_WORKFLOW_REF : yield* chosenWorkflow(ctx, find, String(change.ref))
      if (now.setup.workflow?.chosen && state.workflowBinding?.ref === ref && !state.workflowBinding.revision)
        return yield* fail("This chat uses that workflow already.")
      // One saved wrong would leave the story unable to reply.
      yield* ctx.reader
        .ReadStoryWorkflow({ userId: ctx.userId, ...storyWorkflowInput(state), workflowBinding: { ref } })
        .pipe(Effect.catchTag("NotFound", () => fail("That workflow can't be used. Open it in the app to see why.")))
      return { _tag: "Workflow", ref }
    }
    const { scopeKey, locked } = yield* chosenStage(now, String(change.stage))
    if (change.ref === null) {
      if (!locked) return yield* fail("This chat has no choice of its own for that stage.")
      return { _tag: "SlotPreset", scopeKey, ref: null }
    }
    const wanted = String(change.ref)
    const builtIn = BUILTIN_PRESETS.find((preset) => preset.ref === wanted)
    const ref = wanted === SLOT_SAME ? SLOT_SAME : (builtIn?.ref ?? (yield* find("preset", wanted)).id)
    return { _tag: "SlotPreset", scopeKey, ref }
  })

/** The changes that touch what a chat's replies are written with. */
const CHANGES_SETUP: ReadonlySet<CastChange["_tag"]> = new Set([
  "Workflow",
  "SlotPreset",
  "Preset",
  "DefaultPreset",
  "Model",
  "DefaultModel",
  "AgentEnabled"
])
/** The state as the app's own change leaves it, for those above. */
const changedState = (state: ChatState, change: CastChange): ChatState => {
  switch (change._tag) {
    case "Preset":
      return {
        ...state,
        presetBindings: { ...state.presetBindings, "": change.ref === null ? {} : { ref: change.ref } }
      }
    case "DefaultPreset":
      return without(state, "presetBindings")
    case "Model":
      return {
        ...state,
        modelBindings: { ...state.modelBindings, "": { connection: change.connection, model: change.model } }
      }
    case "DefaultModel":
      return without(state, "modelBindings")
    case "Workflow":
      return { ...state, workflowBinding: { ref: change.ref ?? DEFAULT_WORKFLOW_REF } }
    case "SlotPreset": {
      const { [change.scopeKey]: _gone, ...others } = state.slotPresetBindings ?? {}
      return {
        ...state,
        slotPresetBindings: change.ref === null ? others : { ...others, [change.scopeKey]: { ref: change.ref } }
      }
    }
    // Agent mode without a workflow passes over the connection's preset.
    case "AgentEnabled":
      return { ...state, agentEnabled: change.on }
    default:
      return state
  }
}

interface Proof {
  readonly refs?: ReadonlyArray<{ readonly refId: RefId; readonly rowVersion: number }>
}
/** What the change opens joins its proof, its card and what the writer checks again, with what it names itself. */
const recordOpened = (ctx: ToolContext, opened: ReadonlyArray<LibraryRef>, proved: object, chosen?: unknown) =>
  Effect.gen(function* () {
    const key = `operation:proof:${ctx.toolCallId}`
    const proof = (ctx.cache.get(key) ?? {}) as Proof
    const refs = [
      ...(proof.refs ?? []),
      ...opened.map((ref) => ({ refId: ref.id, rowVersion: ref.rowVersion, archivedAt: ref.archivedAt ?? null }))
    ]
    ctx.cache.set(key, { ...proof, ...proved, refs })
    // Worked out last: a question may have waited until now.
    const position = yield* ctx.sight?.position ?? Effect.succeed(null)
    if (position === null) return
    const beside = opened.filter((ref) => ref.id !== chosen)
    const names = beside.length === 0 ? null : namedItems(beside)
    setOpened(ctx, {
      shown: names === null ? null : names[0]!.toUpperCase() + names.slice(1),
      items: { ...position, refIds: [...new Set(refs.map((ref) => ref.refId))] }
    })
  })

const afterKey = (ctx: ToolContext) => `setup:after:${ctx.toolCallId}`

/** The change's row: what the chat was given, or follows now, by the name it has as it is made. */
const changeTitle = (ctx: ToolContext, change: CastChange, after: SetupInUse) =>
  Effect.gen(function* () {
    const { workflow, model } = after
    const preset = (used: { readonly ref: string } | null | undefined) =>
      Effect.map(used ? presetLabel(ctx, used.ref) : Effect.succeed(null), (label) => (label ? ` (now ${label})` : ""))
    switch (change._tag) {
      case "Preset":
        return `Changed the chat's preset to ${yield* presetLabel(ctx, change.ref)}`
      case "DefaultPreset":
        return `Unlocked the chat's preset${yield* preset(after.preset)}`
      case "Model":
        return `Changed the chat's model to ${(yield* modelName(ctx.reader, ctx.userId, change)) ?? "a deleted model"}`
      case "DefaultModel": {
        const name = model && (yield* modelName(ctx.reader, ctx.userId, model))
        return `Unlocked the chat's model${name ? ` (now ${name})` : ""}`
      }
      case "Workflow":
        return `Changed the chat's workflow${workflow ? ` to ${workflow.name}` : ""}`
      case "SlotPreset": {
        if (change.ref === SLOT_SAME) return "Changed a stage's preset to the chat's own"
        if (change.ref !== null) return `Changed a stage's preset to ${yield* presetLabel(ctx, change.ref)}`
        const stage = workflow?.stages.find((one) => one.scopeKey === change.scopeKey)
        return `Unlocked a stage's preset${stage ? yield* preset(stage.preset ?? after.preset) : ""}`
      }
      default:
        return undefined
    }
  })

/**
 * Works out the setup a change would leave, before it is made: what that newly opens needs its
 * class's permission, and the setup joins the proof, so that a default, stage or preset changed while
 * a card was open refuses the change the card no longer describes.
 */
export const bindSetupChange = (ctx: ToolContext, at: SetupPosition, change: CastChange) =>
  Effect.gen(function* () {
    ctx.cache.delete(afterKey(ctx))
    if (!CHANGES_SETUP.has(change._tag)) return yield* recordOpened(ctx, [], {})
    const now = yield* setupAt(ctx, at).pipe(Effect.mapError(() => new Error(CANT_WORK_OUT)))
    const { after, setup, title } = yield* Effect.gen(function* () {
      const after = yield* setupInUse(ctx.reader, ctx.userId, changedState(now.state, change), {
        workflow: now.workflow
      })
      return { after, setup: yield* promised(ctx, after), title: yield* changeTitle(ctx, change, after) }
    }).pipe(Effect.mapError(() => new Error(CANT_WORK_OUT)))
    const opened = yield* openedBySetup(ctx, after, "this chat's setup")
    ctx.cache.set(afterKey(ctx), after)
    yield* recordOpened(
      ctx,
      opened,
      { setup, ...(title === undefined ? {} : { title }) },
      "ref" in change ? change.ref : undefined
    )
  })
/** The setup as a proof holds it: every preset and the workflow at its version, and who uses which. */
const promised = (ctx: ToolContext, { model, preset, workflow }: SetupInUse) =>
  Effect.gen(function* () {
    const at = (one: { readonly ref: string; readonly revision?: string | undefined } | null) =>
      one === null || isBuiltinRef(one.ref)
        ? Effect.succeed(one && { ref: one.ref })
        : ctx.reader.GetLibraryRef({ userId: ctx.userId, refId: one.ref as RefId }).pipe(
            Effect.map(({ headRevisionId, rowVersion }) => ({
              ref: one.ref,
              revision: one.revision ?? headRevisionId,
              rowVersion
            }))
          )
    return {
      model: model && { connection: model.connection, model: model.model },
      preset: yield* at(preset),
      workflow: yield* at(workflow),
      stages: yield* Effect.forEach(workflow?.stages ?? [], (stage) =>
        Effect.map(at(stage.preset), (used) => ({ name: stage.name, scopeKey: stage.scopeKey, preset: used }))
      )
    }
  })

/** The same rule for the account's defaults, while the story beside the workshop follows them. */
export const bindDefaultsChange = (ctx: ToolContext, change: DefaultsInstead) =>
  Effect.gen(function* () {
    const { sight, storyAt, reader, userId } = ctx
    if (!sight || !storyAt || (change.model === undefined && change.preset === undefined)) return
    const after = yield* Effect.gen(function* () {
      const saved = yield* reader.GetGenerationDefaults({ userId })
      // As the app saves it: a model of another connection brings that connection's own preset.
      const itsPreset =
        change.model && change.preset === undefined && change.model.connection !== saved.model?.connection
          ? (yield* reader
              .GetConnection({ userId, connectionId: change.model.connection })
              .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null))))?.presetOverrideRefId
          : undefined
      return yield* setupInUse(reader, userId, yield* storyState(ctx, storyAt), {
        workflow: true,
        defaults: {
          ...(change.model === undefined ? {} : { model: change.model }),
          ...(change.preset === undefined ? (itsPreset ? { preset: itsPreset } : {}) : { preset: change.preset })
        }
      })
    }).pipe(Effect.mapError(() => new Error(CANT_WORK_OUT)))
    yield* recordOpened(ctx, yield* openedBySetup(ctx, after, "your defaults"), {})
  })

const presetLabel = (ctx: ToolContext, ref: string | null | undefined) =>
  ref === null || ref === undefined || isBuiltinRef(ref)
    ? Effect.succeed(getBuiltinPreset(ref ?? DEFAULT_PRESET_REF)?.label ?? "Default")
    : ctx.reader.GetLibraryRef({ userId: ctx.userId, refId: ref as RefId }).pipe(
        Effect.map((found) => found.label),
        Effect.catchTag("NotFound", () => Effect.succeed("a deleted preset"))
      )
const modelLabel = (ctx: ToolContext, model: ModelSlotChoice | null | undefined) =>
  Effect.gen(function* () {
    if (!model) return "none"
    const connection = yield* ctx.reader
      .GetConnection({ userId: ctx.userId, connectionId: model.connection })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    const shown = yield* modelName(ctx.reader, ctx.userId, model)
    return connection && shown ? `${connection.name} · ${shown}` : "a deleted model"
  })
const without = (state: ChatState, key: "presetBindings" | "modelBindings"): ChatState => {
  const { [""]: _gone, ...rest } = state[key]
  return { ...state, [key]: rest }
}

/** What the user is asked for a preset, model or workflow change, in names; null for any other. */
export const describeSetupChange = (
  payload: Readonly<Record<string, unknown>>,
  ctx: ToolContext,
  chat: string
): ReturnType<NonNullable<OperationExposure["describe"]>> =>
  Effect.gen(function* () {
    const change = payload.change as { readonly _tag: string; readonly ref?: string | null; readonly scopeKey?: string }
    if (!["Workflow", "SlotPreset", "Preset", "DefaultPreset", "Model", "DefaultModel"].includes(change._tag))
      return null
    const { state, setup } = yield* setupAt(ctx, payload as unknown as SetupPosition)
    // The setup the proof holds: the card names what will be used, or the change refuses.
    const after = ctx.cache.get(afterKey(ctx)) as SetupInUse
    const preset = setup.preset ? yield* presetLabel(ctx, setup.preset.ref) : "none"
    switch (change._tag) {
      case "Workflow": {
        const { ref } = change as { readonly ref: string }
        const label =
          getBuiltinWorkflow(ref)?.label ??
          (yield* ctx.reader.GetLibraryRef({ userId: ctx.userId, refId: ref as RefId })).label
        return {
          title: `Use the workflow “${label}” in “${chat}”`,
          rows: [{ label: "Now", value: setup.workflow?.name ?? "A deleted workflow" }]
        }
      }
      case "SlotPreset": {
        const ofSlot = (from: SetupInUse) =>
          (from.workflow?.stages ?? []).filter((stage) => stage.scopeKey === change.scopeKey)
        const stages = ofSlot(after)
        const current = ofSlot(setup)[0]?.preset
        const rows = [
          { label: stages.length === 1 ? "Stage" : "Stages", value: stages.map((stage) => stage.name).join(", ") },
          { label: "Now", value: current ? yield* presetLabel(ctx, current.ref) : `The chat's preset (${preset})` }
        ]
        return {
          title:
            change.ref === null
              ? `Unlock a stage's preset in “${chat}”`
              : change.ref === SLOT_SAME
                ? `Use the chat's preset for a stage in “${chat}”`
                : `Use the preset “${yield* presetLabel(ctx, change.ref)}” for a stage in “${chat}”`,
          rows
        }
      }
      case "Preset":
        return {
          title: `Lock the preset “${yield* presetLabel(ctx, change.ref)}” in “${chat}”`,
          rows: [{ label: "Now", value: preset }]
        }
      case "DefaultPreset": {
        return {
          title: `Unlock the preset in “${chat}”`,
          rows: [
            { label: "Locked now", value: yield* presetLabel(ctx, state.presetBindings[""]?.ref) },
            { label: "Will use", value: after.preset ? yield* presetLabel(ctx, after.preset.ref) : "none" }
          ]
        }
      }
      case "Model":
        return {
          title: `Lock the model “${yield* modelLabel(ctx, change as unknown as ModelSlotChoice)}” in “${chat}”`,
          rows: [{ label: "Now", value: yield* modelLabel(ctx, setup.model) }]
        }
      default:
        return {
          title: `Unlock the model in “${chat}”`,
          rows: [
            { label: "Locked now", value: yield* modelLabel(ctx, state.modelBindings[""] as ModelSlotChoice) },
            { label: "Will use", value: yield* modelLabel(ctx, after.model) }
          ]
        }
    }
  })
