// change_chat's workflow, preset and model changes: what the assistant names, turned into the change
// the chat header's own controls make, and what the user is asked. Each holds from the position the
// change is made at, on that branch only. Account choices for a stage stay the user's (exclusions.ts).
import { BUILTIN_PRESETS } from "@dreamspan/shared/builtins/presets.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { BUILTIN_WORKFLOWS, DEFAULT_WORKFLOW_REF, getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { Chat, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { EntityKind, LibraryRef, RefId } from "@dreamspan/shared/library.ts"
import { SLOT_SAME } from "@dreamspan/shared/workflowResolution.ts"
import { type ChatState, foldState } from "@dreamspan/shared/state.ts"
import { Effect, Schema } from "effect"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { GenerationDefaultsChange } from "@dreamspan/shared/generation.ts"
import { classOfKind } from "../capabilities.ts"
import { CANT_WORK_OUT, namedItems, openedBySetup, storyState } from "../librarySight.ts"
import { setOpened } from "../operations.ts"
import { presetBrought, type SetupInUse, setupInUse, storyWorkflowInput } from "../setupInUse.ts"
import type { ToolContext } from "../tools.ts"
import { type Said, sayChatChange, sayDefaultsChange } from "./setupCards.ts"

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

/**
 * Finds the library item a change names. `check` refuses one the change can't take, by all the items
 * the name may mean: also before the user is asked about it, so it says the same if there is none.
 */
export type Find = (
  kind: EntityKind,
  value: unknown,
  check?: (found: ReadonlyArray<LibraryRef>) => Effect.Effect<void, unknown>
) => Effect.Effect<LibraryRef, unknown>

/** A built-in by id or name, else the user's own by the rule for any library item. */
export const chosenWorkflow = (ctx: ToolContext, find: Find, wanted: string) =>
  Effect.gen(function* () {
    const byId = isBuiltinRef(wanted) ? getBuiltinWorkflow(wanted) : undefined
    if (byId) return byId.ref
    const label = wanted.toLocaleLowerCase()
    const builtIn = BUILTIN_WORKFLOWS.find((entry) => entry.label.toLocaleLowerCase() === label)
    if (!builtIn) return (yield* find("workflow", wanted)).id
    const own = yield* ctx.reader.ListLibrary({ userId: ctx.userId, kind: "workflow", tag: null, archived: false })
    const same = own.filter((ref) => ref.label.toLocaleLowerCase() === label)
    if (same.length === 0) return builtIn.ref
    const { sight } = ctx
    const kind = classOfKind("workflow")
    if (sight && (yield* Effect.filter(same, (ref) => sight.inView(ref.entityId))).length === 0) {
      // Off, one of that name isn't told of: the name is then the built-in's.
      if (yield* sight.isOff?.(kind) ?? Effect.succeed(false)) return builtIn.ref
      const allowed = yield* sight.gate(kind, `It wants to open the workflow “${same[0]!.label}”.`)
      if (!allowed.ok) return yield* fail(allowed.text)
    }
    return yield* fail("More than one workflow has that name. Choose it by its id from list_chat_options.")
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

/** A change worked out before it is made: its words, what it opens, and all of it that must hold. */
interface WorkedOut {
  readonly said: Said
  readonly opened: ReadonlyArray<LibraryRef>
  readonly proved: object
}
const CHANGED_MEANWHILE =
  "The setup or a default changed while the question was open, so nothing was changed. Try again."
const bound = ({ proved, opened }: WorkedOut) => JSON.stringify([proved, opened.map((ref) => [ref.id, ref.rowVersion])])
const asking = ({ asks }: Said, items: ReadonlyArray<LibraryRef>) =>
  `It wants to ${asks}, which lets it open ${namedItems(items)}.`

const saidKey = (ctx: ToolContext) => `setup:said:${ctx.toolCallId}`
/** The words of the change as last worked out: its card shows what its proof holds. */
export const saidChange = (ctx: ToolContext) => ctx.cache.get(saidKey(ctx)) as Said
/** What a question of this call named already, before the rest was worked out. */
const namedKey = (ctx: ToolContext) => `setup:named:${ctx.toolCallId}`

/**
 * The question about an item a change names (`kind`), with the whole change in it: with nothing more
 * to ask, its answer makes the change. `named`: every item the change names.
 */
export const changeQuestion = (
  ctx: ToolContext,
  kind: EntityKind,
  named: ReadonlyArray<LibraryRef>,
  workOut: Effect.Effect<WorkedOut, unknown>
) =>
  Effect.gen(function* () {
    const found = yield* workOut
    const { sight } = ctx
    const unseen = sight
      ? yield* Effect.filter(named, (ref) => Effect.map(sight.inView(ref.entityId), (seen) => !seen))
      : []
    const items = new Map(
      [...unseen, ...found.opened]
        .filter((ref) => classOfKind(ref.kind) === classOfKind(kind))
        .map((ref) => [ref.id, ref])
    )
    ctx.cache.set(namedKey(ctx), bound(found))
    return asking(found.said, [...items.values()])
  })
/** Forgets what an earlier look at this call worked out. */
export const startChange = (ctx: ToolContext) => Effect.sync(() => ctx.cache.delete(namedKey(ctx)))

/**
 * What the change opens, allowed: each class of it is asked for, saying the change. A default, a
 * stage's preset or a link may change while a question is open; the answer allows only what was
 * named, so once anything was asked it is worked out again, and refused if it isn't the same.
 */
const settled = (ctx: ToolContext, workOut: Effect.Effect<WorkedOut, unknown>) =>
  Effect.gen(function* () {
    const look = workOut.pipe(Effect.mapError(() => new Error(CANT_WORK_OUT)))
    const found = yield* look
    const named = ctx.cache.get(namedKey(ctx))
    if (named !== undefined && named !== bound(found)) return yield* fail(CHANGED_MEANWHILE)
    const { sight } = ctx
    if (sight)
      for (const capability of new Set(found.opened.map((ref) => classOfKind(ref.kind)))) {
        const free = (yield* sight.allows?.(capability) ?? Effect.succeed(false)) === true
        const items = found.opened.filter((ref) => classOfKind(ref.kind) === capability)
        const allowed = yield* sight.gate(capability, asking(found.said, items))
        if (!allowed.ok) return yield* fail(`This change would open library items outside your view. ${allowed.text}`)
        if (!free && bound(yield* look) !== bound(found)) return yield* fail(CHANGED_MEANWHILE)
      }
    ctx.cache.set(saidKey(ctx), found.said)
    return found
  })

/**
 * Works out the setup a change would leave, before it is made: what that newly opens needs its
 * class's permission, and what the change alters joins the proof, so that a default, stage or preset
 * changed while a card was open refuses the change the card no longer describes.
 */
export const workOutChange = (
  ctx: ToolContext,
  at: SetupPosition,
  change: CastChange
): Effect.Effect<WorkedOut, unknown> =>
  Effect.gen(function* () {
    const { chat } = (ctx.cache.get(`operation:proof:${ctx.toolCallId}`) ?? {}) as { chat?: { title?: string } }
    const title = chat?.title ?? "this chat"
    if (!CHANGES_SETUP.has(change._tag)) {
      const said = yield* sayChatChange(ctx, change, title, null)
      return { said, opened: [], proved: { title: said.done } }
    }
    const { state, setup: now, workflow } = yield* setupAt(ctx, at)
    const after = yield* setupInUse(ctx.reader, ctx.userId, changedState(state, change), { workflow })
    const said = yield* sayChatChange(ctx, change, title, { state, now, after })
    return {
      said,
      opened: yield* openedBySetup(ctx, after),
      proved: { setup: yield* altered(ctx, now, after, change), title: said.done }
    }
  })
export const bindSetupChange = (ctx: ToolContext, at: SetupPosition, change: CastChange) =>
  Effect.gen(function* () {
    const { proved, opened } = yield* settled(ctx, workOutChange(ctx, at, change))
    yield* recordOpened(ctx, opened, proved, "ref" in change ? change.ref : undefined)
  })

/** A preset or workflow as a proof holds it, at its version. */
const versionOf = (ctx: ToolContext, one: { readonly ref: string; readonly revision?: string | undefined } | null) =>
  one === null || isBuiltinRef(one.ref)
    ? Effect.succeed(one && { ref: one.ref })
    : ctx.reader.GetLibraryRef({ userId: ctx.userId, refId: one.ref as RefId }).pipe(
        Effect.map(({ headRevisionId, rowVersion }) => ({
          ref: one.ref,
          revision: one.revision ?? headRevisionId,
          rowVersion
        }))
      )
/** What a change alters of the setup, and the stages it is for: nothing else can overtake its card. */
const altered = (ctx: ToolContext, before: SetupInUse, after: SetupInUse, change: CastChange) =>
  Effect.gen(function* () {
    const differs = (was: unknown, is: unknown) => JSON.stringify(was) !== JSON.stringify(is)
    const { model, preset, workflow } = after
    const chosen = (one: SetupInUse["workflow"]) => one && [one.ref, one.chosen, one.agentMode]
    const used = (one: SetupInUse["model"]) => one && [one.connection, one.model, one.from]
    const another = differs(chosen(before.workflow), chosen(workflow))
    const stages = (workflow?.stages ?? []).filter(
      (stage) =>
        another ||
        (change._tag === "SlotPreset" && stage.scopeKey === change.scopeKey) ||
        !before.workflow?.stages.some((was) => was.scopeKey === stage.scopeKey && !differs(was.preset, stage.preset))
    )
    return {
      ...(differs(used(before.model), used(model))
        ? { model: model && { connection: model.connection, model: model.model } }
        : {}),
      ...(differs(before.preset, preset) ? { preset: yield* versionOf(ctx, preset) } : {}),
      ...(another ? { workflow: yield* versionOf(ctx, workflow) } : {}),
      stages: yield* Effect.forEach(stages, (stage) =>
        Effect.map(versionOf(ctx, stage.preset), (own) => ({ name: stage.name, scopeKey: stage.scopeKey, preset: own }))
      )
    }
  })

/** The same rule for the account's defaults, while the story beside the workshop follows them. */
export const workOutDefaults = (
  ctx: ToolContext,
  change: GenerationDefaultsChange
): Effect.Effect<WorkedOut & { readonly brought: string | null }, unknown> =>
  Effect.gen(function* () {
    const { sight, storyAt, reader, userId } = ctx
    const brought = yield* presetBrought(ctx, change)
    const said = yield* sayDefaultsChange(ctx, change, brought)
    const proved = {
      title: said.done,
      ...(brought === null ? {} : { brought: yield* versionOf(ctx, { ref: brought }) })
    }
    // Another default changes nothing in the story; the writer still checks the items it chooses.
    if (!sight || !storyAt || (change.model === undefined && change.preset === undefined))
      return { said, proved, brought, opened: [] }
    const after = yield* setupInUse(reader, userId, yield* storyState(ctx, storyAt), {
      workflow: true,
      defaults: {
        ...(change.model === undefined ? {} : { model: change.model }),
        ...(change.preset === undefined ? (brought ? { preset: brought } : {}) : { preset: change.preset })
      }
    })
    return { said, proved, brought, opened: yield* openedBySetup(ctx, after) }
  })
export const bindDefaultsChange = (ctx: ToolContext, change: GenerationDefaultsChange) =>
  Effect.gen(function* () {
    let brought: string | null = null
    const workOut = Effect.tap(workOutDefaults(ctx, change), (found) => Effect.sync(() => (brought = found.brought)))
    const { opened, proved } = yield* settled(ctx, workOut)
    yield* recordOpened(ctx, opened, proved, change.preset ?? brought)
  })

const without = (state: ChatState, key: "presetBindings" | "modelBindings"): ChatState => {
  const { [""]: _gone, ...rest } = state[key]
  return { ...state, [key]: rest }
}
