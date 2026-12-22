import { boardIndicator } from "../db/boardRevision.ts"
import { snapshotState, libraryView, cardsView, forksView } from "../db/shellViews.ts"
import type { ShellForksView } from "@dreamspan/shared/chatSetupApi.ts"
import { OperationCall } from "../agent/operations.ts"
import { chatNotesAt } from "../chat/chatNotesAt.ts"
import { offeredGreetings, greetingPick } from "@dreamspan/shared/greetings.ts"
import { EditRefused } from "@dreamspan/shared/editorApi.ts"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
// RPC handlers for chat setup, speakers and the send queue (@dreamspan/shared/chatSetupApi.ts).
// Every handler acts as the authenticated user; storage enforces ownership, so another
// user's ids are NotFound. Changes are published to the chat's subscribers.
import { type AppApi, CurrentUser } from "@dreamspan/shared/api.ts"
import { CastCard, type ChatId, type EntityId, type ForkId, type SlotId } from "@dreamspan/shared/chat.ts"
import { GenerationUnavailable } from "@dreamspan/shared/chatApi.ts"
import {
  Cast,
  CardForChat,
  type CastChange,
  HudNote,
  ShellCards,
  ShellForks,
  ShellLibrary
} from "@dreamspan/shared/chatSetupApi.ts"
import { StartChatInput } from "@dreamspan/shared/chatStart.ts"
import { NextRequestUnavailable } from "@dreamspan/shared/inspectorApi.ts"
import { cardTextOfDoc } from "../db/cards.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { awayAt } from "@dreamspan/shared/knowledge.ts"
import { readNoteCondition } from "@dreamspan/shared/docs/note.ts"
import type { PresetAgentDefaults } from "@dreamspan/shared/docs/preset.ts"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { type ChatState, foldState, type StateEventData, swappedCard } from "@dreamspan/shared/state.ts"
import { Effect, Option, Queue, Schema, Semaphore, Stream } from "effect"
import { ChatHub } from "../chat/ChatHub.ts"
import { nextRequest } from "../chat/nextOffer.ts"
import { AppConfig } from "../config.ts"
import { McpConnections } from "../mcp/McpConnections.ts"
import { Generations } from "../chat/Generations.ts"
import { Generator } from "../chat/Generator.ts"
import { ExecutionRegistry } from "../execution.ts"
import { Reader, Writer } from "../db/Database.ts"
import type { ChatSummaries } from "../db/forkSummaries.ts"
import { shellCardsUpdate, shellForksUpdate } from "@dreamspan/shared/shellUpdates.ts"
import { freezeTemplate } from "../chat/macros.ts"
import { internal } from "./internal.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { remoteOf } from "@dreamspan/shared/cardSources.ts"
import { NotFound, ServerError } from "@dreamspan/shared/errors.ts"
import { CardSources } from "../sources/CardSources.ts"
import { applyTaskEvent, type TaskEvent, taskListProblem, taskSnapshot } from "@dreamspan/shared/workshopTasks.ts"
import { newTaskId } from "../agent/tools/tasks.ts"

/** How long a branch list waits for the shared shell snapshot before it lists the rows stored so far. */
export const PARTIAL_AFTER = "300 millis"
/** How often a branch list that is filling in is read again while the first pass goes on. */
const PROGRESS_EVERY = "1 second"
/** Coalesce chat notifications before resolving their owners. */
const SHELL_INVALIDATION_BATCH = "16 millis"

/** A cast change as the state event it records (DATA-MODEL §5.3), chat-wide. */
const toEvent = (change: Exclude<CastChange, { readonly _tag: "Persona" }>): StateEventData => {
  switch (change._tag) {
    case "Swap":
      return { key: "card.swap", value: { entity: change.entityId, replaces: change.replaces } }
    case "Join":
      return { key: "participant.join", value: { entity: change.entityId } }
    case "Leave":
      return { key: "participant.leave", value: { entity: change.entityId } }
    case "Presence":
      return { key: "presence.set", value: { entity: change.entityId, present: change.present } }
    case "Away":
      return { key: "away.set", value: { entity: change.entityId, away: change.away } }
    case "Role":
      return { key: "cast.role", value: { entity: change.entityId, role: change.role } }
    case "PlayedByMe":
      return { key: "played_by_me.set", value: { entities: change.entityIds } }
    case "Model":
      return { key: "model.binding", value: { connection: change.connection, model: change.model } }
    case "Preset":
      return { key: "preset.binding", value: change.ref === null ? {} : { ref: change.ref } }
    case "DefaultModel":
      return { key: "model.unbind", value: {} }
    case "DefaultPreset":
      return { key: "preset.unbind", value: {} }
    case "Workflow":
      return change.ref === null
        ? { key: "workflow.unbind", value: {} }
        : {
            key: "workflow.binding",
            value: {
              ref: change.ref,
              ...(change.revision === undefined ? {} : { revision: change.revision })
            }
          }
    case "StageTrigger":
      return { key: "workflow.stage_trigger", value: { stageId: change.stageId, trigger: change.trigger } }
    case "SlotModel":
      return change.picks === null
        ? { key: "slot.model.unbind", value: { scopeKey: change.scopeKey } }
        : { key: "slot.model.binding", value: { scopeKey: change.scopeKey, picks: change.picks } }
    case "SlotPreset":
      return change.ref === null
        ? { key: "slot.preset.unbind", value: { scopeKey: change.scopeKey } }
        : {
            key: "slot.preset.binding",
            value: {
              scopeKey: change.scopeKey,
              ref: change.ref,
              ...(change.revision === undefined ? {} : { revision: change.revision })
            }
          }
    case "SlotTool":
      return change.items === null
        ? { key: "slot.tool.unbind", value: { scopeKey: change.scopeKey } }
        : { key: "slot.tool.binding", value: { scopeKey: change.scopeKey, items: change.items } }
    case "SubagentModels":
      return { key: "subagents.models", value: { picks: change.picks } }
    case "RefusalRetry":
      return { key: "refusal.retry", value: { config: change.config } }
    case "SummaryModel":
      return change.model === null
        ? { key: "model.unbind", value: {} }
        : { key: "model.binding", value: { connection: change.model.connection, model: change.model.model } }
    case "MacroBinding":
      return change.value === null
        ? { key: "macro.unbind", value: { name: change.name } }
        : { key: "macro.binding", value: { name: change.name, value: change.value } }
    case "Roles":
      return { key: "roles.projection", value: change.projection }
    case "MergeLayout":
      return { key: "merge.layout", value: change.layout }
    case "ContextPerSpeaker":
      return { key: "context.per_speaker", value: change.view }
    case "Lorebook":
      return { key: change.active ? "lorebook.attach" : "lorebook.detach", value: { ref: change.ref } }
    case "Note":
      return { key: change.active ? "note.activate" : "note.deactivate", value: { note: change.entityId } }
    case "NoteAudience":
      return { key: "note.audience", value: { note: change.entityId, agents: change.agents } }
    case "CardLorebook":
      return { key: "lorebook.embedded", value: { entity: change.entityId, on: change.on } }
    case "RemoveLorebook":
      return { key: "lorebook.remove", value: { ref: change.ref } }
    case "LoreBelowHistory":
      return { key: "lorebook.below_history", value: { on: change.on } }
    case "HtmlDepth":
      return { key: "context.html_depth", value: change.depth }
    case "WorkshopFolder":
      // The inode is the host's to find (ChangeCast); a bare path is only a fallback.
      return { key: "workshop.folder", value: { path: change.path, inode: null } }
    case "ReplyOrder":
      return { key: "reply.order", value: change.order }
    case "ReplySingle":
      return { key: "reply.single", value: { on: change.on } }
    case "CardsRotation":
      return { key: "cards.rotation", value: { on: change.on } }
    case "AgentEnabled":
      return { key: "agent.enabled", value: { on: change.on } }
    case "AgentTools":
      return { key: "agent.tools", value: { tools: change.tools } }
    case "SendPresence":
      return { key: "agent.send_presence", value: { mode: change.mode } }
    case "RequestCap":
      return { key: "agent.request_cap", value: { cap: change.cap } }
    case "OutputContract":
      return { key: "output.contract", value: change.contract }
    case "DecisionPoints":
      return { key: "decision.points", value: { off: [...new Set(change.off)] } }
    case "AgentPermission":
      return { key: "agent.permission", value: { ...change.target, on: change.on } }
    case "McpConnection":
      return { key: "agent.mcp", value: { connection: change.connection, on: change.on } }
    case "McpHelper":
      return { key: "agent.mcp_helper", value: { connection: change.connection, on: change.on } }
    case "SpoilerSafe":
      return { key: "agent.spoiler_safe", value: { on: change.on } }
    case "JavaScriptMode":
      return { key: "agent.javascript", value: { mode: change.mode } }
    case "JavaScriptDefault":
      return { key: "agent.javascript_default", value: { on: change.follow } }
    case "SplitMode":
      return { key: "agent.split_mode", value: { mode: change.mode } }
    case "PrepModel":
      return { key: "agent.prep_model", value: { pick: change.pick } }
    case "PostSync":
      return { key: "agent.post_sync", value: { on: change.on } }
    case "PostSyncModel":
      return { key: "agent.post_sync_model", value: { pick: change.pick } }
    case "ImageModel":
      return { key: "agent.image_model", value: { pick: change.pick } }
    case "SidecarModel":
      return { key: "agent.sidecar_model", value: { pick: change.pick } }
    case "SidecarTiming":
      return { key: "agent.sidecar_timing", value: { timing: change.timing } }
    case "SidecarTools":
      return { key: "agent.sidecar_tools", value: { tools: change.tools } }
    case "McpSidecar":
      return { key: "agent.mcp_sidecar", value: { connection: change.connection, on: change.on } }
    case "WorkingUnpin":
      return {
        key: "agent.working_unpin",
        value: {
          ...(change.id === undefined ? {} : { id: change.id }),
          ...(change.all === undefined ? {} : { all: change.all })
        }
      }
    case "WorkingBudget":
      return { key: "agent.working_budget", value: { tokens: change.tokens } }
    case "StoryReferenceFolder":
      return { key: "story.reference_folder", value: { path: change.path, inode: null } }
    case "WorkshopTaskAdd":
      return {
        key: "workshop.task",
        value: { id: newTaskId(change.kind), kind: change.kind, text: change.text.trim() }
      }
    case "WorkshopTaskEdit": {
      const { _tag, expectedText: _expectedText, ...value } = change
      return { key: "workshop.task_edit", value }
    }
    case "WorkshopTaskRemove": {
      const { _tag, ...value } = change
      return { key: "workshop.task_remove", value }
    }
  }
}

const StartChatPayload = Schema.Struct(StartChatInput)
type StartChatPayload = typeof StartChatPayload.Type

/** A source's card as a pending chat reads it, from the file adding it would store. */
const draftCardOf = (entityId: EntityId, docJson: string) => {
  const text = cardTextOfDoc(entityId, docJson)
  const { avatarCrop: _, ...card } = text.card
  return new CardForChat({
    card: new CastCard({ ...card, avatarMediaId: null }),
    greetings: text.greetings,
    groupGreetings: text.groupGreetings,
    description: text.description,
    personality: text.personality,
    scenario: text.scenario
  })
}

/**
 * A new chat's greetings as `StartChat` writes them: who greets (the preview's choices, else
 * every card in the supplied order), each greeter's greetings, and every greeting's random and
 * time macros frozen, whatever the client sent: the values it saw in the preview are kept, and
 * any it didn't send are drawn now. `PreviewChat` draws the same way.
 */
export const drawGreeters = <E>(
  reader: Reader["Service"],
  id: UserId,
  input: Pick<StartChatPayload, "cards" | "persona" | "greeting"> & {
    readonly frozen: StartChatPayload["frozen"] | undefined
    readonly greeters: StartChatPayload["greeters"] | undefined
  },
  cardForChat: (entityId: EntityId) => Effect.Effect<CardForChat, E>,
  /** `picked`: only each greeter's picked greeting, frozen (a preview reads no other). */
  only: "all" | "picked" = "all"
) =>
  Effect.gen(function* () {
    const { cards, persona, greeting, frozen, greeters } = input
    // The names the greetings show with: the persona's and each card's, as in the preview.
    const [player] = persona === null ? [] : yield* reader.CastCards({ userId: id, entityIds: [persona] })
    const asked =
      greeters ??
      cards.map((entityId, index) => ({
        entityId,
        greeting: index === 0 ? (greeting ?? 0) : 0,
        frozen: index === 0 ? frozen : undefined
      }))
    return yield* Effect.forEach(asked, (greeter) =>
      Effect.map(cardForChat(greeter.entityId), (card) => {
        const options = offeredGreetings(card, new Set(cards.filter((entity) => entity !== persona)).size)
        const picked =
          greeters === undefined && cards.length > 1 && !(greeter.entityId === cards[0] && greeting !== null)
            ? (options[Math.floor(Math.random() * options.length)]?.index ?? 0)
            : (greetingPick(options, greeter.greeting)?.index ?? 0)
        const fields = { description: card.description, personality: card.personality, scenario: card.scenario }
        const names = {
          user: player?.modelName ?? player?.name ?? "User",
          char: card.card.modelName ?? card.card.name
        }
        return {
          entityId: greeter.entityId,
          // A single card's greeting as asked, or a group's preview/random choice.
          greeting: picked,
          // Resolve the registry once: workers persist this trusted snapshot instead
          // of consulting a separate registry in another isolate.
          options: (only === "all" ? options : options.filter((option) => option.index === picked)).map((option) => ({
            index: option.index,
            text: option.text,
            ...(option.groupOnly ? { groupOnly: true } : {}),
            frozen: freezeTemplate(option.text, fields, names, option.index === picked ? (greeter.frozen ?? {}) : {})
          }))
        }
      })
    )
  })

/**
 * The first request of a chat not sent yet (`PreviewChat`, DESIGN §2.1): `StartChat`'s
 * preparation, then the request built over stand-ins (db/draftSources.ts). Nothing is written,
 * no generation starts, and no provider is asked anything, not even a token count. A card from
 * a card source reads the file adding it would store, from the source's cache.
 */
export const makeDraftPreviewHandlers = Effect.gen(function* () {
  const execution = yield* Effect.serviceOption(ExecutionRegistry)
  const config = yield* AppConfig
  const mcp = yield* Effect.serviceOption(McpConnections)
  const reader = yield* Reader
  const sources = yield* Effect.serviceOption(CardSources)
  return {
    PreviewChat: ({ cards, persona, greeting, first, frozen, greeters, replier }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const id = user.id
        const remote = [...new Set(cards)].flatMap((entityId) => {
          const from = remoteOf(entityId)
          return from === null ? [] : [{ entityId, ...from }]
        })
        if (persona !== null && remoteOf(persona) !== null) return yield* new NotFound({ entity: "card", id: persona })
        if (remote.length > 0 && Option.isNone(sources))
          return yield* new NotFound({ entity: "card", id: remote[0]!.entityId })
        // Every card it names is the caller's, as StartChat's writes require: the persona, and
        // who speaks or replies is one of the chat's cards.
        if (persona !== null) yield* reader.GetCardForChat({ userId: id, entityId: persona })
        for (const greeter of greeters ?? [])
          if (!cards.includes(greeter.entityId)) return yield* new NotFound({ entity: "card", id: greeter.entityId })
        const members = new Set<string>([...cards, ...(persona === null ? [] : [persona])])
        for (const named of [first.speakerEntityId, replier ?? null])
          if (named !== null && !members.has(named)) return yield* new NotFound({ entity: "card", id: named })
        const fromSources = new Map(
          yield* Effect.forEach(remote, (card) =>
            Effect.map(
              sources.pipe(Option.getOrThrow).preparePreview(user, card.sourceId, card.remoteId),
              ({ payload }) => [card.entityId as string, payload.file] as const
            ).pipe(
              Effect.catchTag("SourceFailed", (error) =>
                Effect.fail(new ServerError({ message: `The card couldn't be read. ${error.message}` }))
              )
            )
          )
        )
        const localCards = new Map(
          yield* Effect.forEach(
            [...new Set(cards)].filter((entityId) => remoteOf(entityId) === null),
            (entityId) =>
              Effect.map(reader.GetCardForChat({ userId: id, entityId }), (card) => [entityId, card] as const)
          )
        )
        const drawn = yield* drawGreeters(
          reader,
          id,
          { cards, persona, greeting, frozen, greeters },
          (entityId) => {
            const file = fromSources.get(entityId)
            return file
              ? Effect.succeed(draftCardOf(entityId, file.docJson))
              : Effect.succeed(localCards.get(entityId)!)
          },
          "picked"
        )
        return yield* reader.AssembleDraftChat({
          userId: id,
          cards,
          persona,
          greeters: drawn,
          first,
          replier: replier ?? null,
          remote: [...fromSources].map(([entity, file]) => ({
            entity,
            docJson: file.docJson,
            notes: [...(file.noteDocJson === null ? [] : [file.noteDocJson]), ...(file.notesDocJson ?? [])]
          })),
          now: Date.now()
        })
      }).pipe(internal("PreviewChat")),

    // The request a chat's next reply would send, assembled and counted in a reader: nothing is
    // sent. The chat, leaf and fork are checked as the caller's first. With it, the agent runs the
    // turn would start and the tools each would be offered (chat/nextOffer.ts).
    GetNextRequest: ({ chatId, leafSlotId, forkId }) =>
      Effect.gen(function* () {
        const { id: userId } = yield* CurrentUser
        const position = { userId, chatId, leafSlotId, forkId: forkId ?? null }
        const at = yield* reader.NextContextAccess(position)
        if (Option.isNone(execution)) {
          const { run: _run, ...request } = yield* reader.NextRequest({ ...position, builtinWorkshop: true })
          return request
        }
        return yield* nextRequest(
          { reader, execution: execution.value, config, mcp: Option.getOrUndefined(mcp) },
          position,
          at
        )
      }).pipe(
        Effect.catchTag("NextRequestUnbuilt", ({ reason, message }) =>
          reason === "no_model" ? Effect.succeed(null) : Effect.fail(new NextRequestUnavailable({ message, runs: [] }))
        ),
        internal("GetNextRequest")
      ),

    GetChatCost: ({ chatId }) =>
      Effect.flatMap(CurrentUser, (user) => reader.ChatCost({ userId: user.id, chatId })).pipe(internal("GetChatCost"))
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
})

/** The chat's `card.binding`s in a fold, as the database operations take them. */
const bindingsOf = (state: ChatState) =>
  Object.fromEntries(
    Object.entries(state.cardBindings).map(([entity, { ref, revision }]) => [
      entity,
      { ref: ref ?? null, revision: revision ?? null }
    ])
  )

export const makeChatSetupHandlers = Effect.gen(function* () {
  // A pending chat's cast changes, one at a time per chat (ChangeCast).
  const castQueues = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>()
  const oneCastChangeAt = <A, E, R>(chatId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const entry = castQueues.get(chatId) ?? { lock: Semaphore.makeUnsafe(1), users: 0 }
      castQueues.set(chatId, entry)
      entry.users++
      return entry.lock.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (--entry.users === 0) castQueues.delete(chatId)
          })
        )
      )
    })
  const reader = yield* Reader
  const writer = yield* Writer
  const files = yield* WorkshopFiles
  const warmth = yield* CacheWarmth
  const hub = yield* ChatHub
  const generations = yield* Generations
  const generator = yield* Generator
  // A first send with a card from a card source adds it (spec/CARD-SOURCES.md §4.5).
  const sources = yield* Effect.serviceOption(CardSources)
  // Background writes outlive the request, not the server.
  const scope = yield* Effect.scope

  const userId = Effect.map(CurrentUser, (user) => user.id)

  const decoded = new WeakMap<object, ReturnType<typeof snapshotState>>()
  const decode = (snapshot: Parameters<typeof snapshotState>[0]) => {
    const known = decoded.get(snapshot)
    if (known) return known
    const state = snapshotState(snapshot)
    decoded.set(snapshot, state)
    return state
  }
  const shellState = (id: UserId) => reader.ShellMaterialize({ userId: id }).pipe(Effect.map(decode))
  const libraries = new WeakMap<object, ReturnType<typeof libraryView>>()
  const readLibrary = (id: UserId) =>
    shellState(id).pipe(
      Effect.map((decoded) => {
        const known = libraries.get(decoded)
        if (known) return known
        const library = libraryView(decoded.state)
        libraries.set(decoded, library)
        return library
      })
    )
  const libraryResponses = new WeakMap<object, ShellLibrary>()
  const readCards = (id: UserId) => shellState(id).pipe(Effect.map(({ state }) => cardsView(state)))
  const readForks = (id: UserId, view: ShellForksView) =>
    shellState(id).pipe(Effect.map(({ state, labels }) => forksView(state, view, labels)))
  /**
   * The branch lists don't wait for a cold library's first pass (seconds to minutes at scale):
   * the shared snapshot if it is ready within `PARTIAL_AFTER`, else one from the stored summaries
   * alone, its other rows `pending` (`loading` says how many are ready). The pass goes on meanwhile.
   */
  const readForksNow = (id: UserId, view: ShellForksView) =>
    reader.ShellMaterialize({ userId: id }).pipe(
      Effect.timeoutOption(PARTIAL_AFTER),
      Effect.flatMap(
        Option.match({
          onSome: (snapshot) => Effect.succeed(snapshot),
          onNone: () => reader.ShellMaterializePartial({ userId: id })
        })
      ),
      Effect.map((snapshot) => {
        const { state, labels } = decode(snapshot)
        return forksView(state, view, labels)
      })
    )

  /** Store a shared snapshot once, asynchronously, in parts so other writes go between them. */
  const storing = new WeakSet<ReadonlyArray<ChatSummaries>>()
  const storeFresh = (id: UserId, fresh: ReadonlyArray<ChatSummaries>) =>
    Effect.suspend(() => {
      if (fresh.length === 0 || storing.has(fresh)) return Effect.void
      storing.add(fresh)
      return Effect.forEach(
        Array.from({ length: Math.ceil(fresh.length / 250) }, (_, n) => fresh.slice(n * 250, n * 250 + 250)),
        (chats) => writer.StoreForkSummaries({ userId: id, chats }),
        { discard: true }
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => storing.delete(fresh)).pipe(
            Effect.andThen(Effect.logWarning("StoreForkSummaries failed", cause))
          )
        ),
        (effect) => Effect.forkIn(effect, scope),
        Effect.asVoid
      )
    })

  const shellWatchers = new Map<UserId, { gate: Semaphore.Semaphore; signals: Set<Queue.Queue<void>> }>()
  const changedChats = new Set<ChatId>()
  const changedOwners = new Set<UserId>()
  const changes = yield* Queue.dropping<void>(1)
  yield* hub.listen((chatId, event, owner) => {
    if (shellWatchers.size === 0) return
    if (owner !== undefined) {
      changedOwners.add(owner)
      changedChats.delete(chatId)
    } else if (event !== undefined) changedChats.add(chatId)
    else return
    Queue.offerUnsafe(changes, undefined)
  })
  yield* Effect.gen(function* () {
    yield* Queue.take(changes)
    yield* Effect.sleep(SHELL_INVALIDATION_BATCH)
    Queue.takeUnsafe(changes)
    const chatIds = [...changedChats]
    const owners = new Set(changedOwners)
    changedChats.clear()
    changedOwners.clear()
    if (shellWatchers.size === 0) return
    if (chatIds.length > 0) {
      const found = yield* reader
        .ShellChatOwners({ chatIds })
        .pipe(Effect.catch((error) => Effect.as(Effect.logWarning("Shell chat invalidation failed", error), [])))
      for (const owner of found) owners.add(owner)
    }
    for (const owner of owners)
      for (const signal of shellWatchers.get(owner)?.signals ?? []) Queue.offerUnsafe(signal, undefined)
  }).pipe(Effect.forever, Effect.forkScoped)

  // Subscribe before the first read. A one-place signal also keeps a change that
  // arrives while this stream is reading.
  // `filling`: the answer has rows the first pass hasn't read yet. It is read again once the
  // pass is done or `PROGRESS_EVERY` from now, whichever is first, so the rows fill in as it goes.
  const watchShell = <A, E>(
    read: (id: UserId, live: boolean) => Effect.Effect<A, E>,
    filling?: (answer: A) => boolean
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = yield* userId
        let initial = true
        const signals = yield* Queue.dropping<void>(1)
        const streamScope = yield* Effect.scope
        const watcher = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const watcher = shellWatchers.get(id) ?? { gate: Semaphore.makeUnsafe(1), signals: new Set() }
            watcher.signals.add(signals)
            shellWatchers.set(id, watcher)
            return watcher
          }),
          (watcher) =>
            Effect.sync(() => {
              watcher.signals.delete(signals)
              if (watcher.signals.size === 0) shellWatchers.delete(id)
            }).pipe(Effect.andThen(Queue.shutdown(signals)))
        )
        const again = Effect.raceFirst(
          Effect.ignore(reader.ShellMaterialize({ userId: id })),
          Effect.sleep(PROGRESS_EVERY)
        ).pipe(Effect.andThen(Effect.sync(() => Queue.offerUnsafe(signals, undefined))), Effect.forkIn(streamScope))
        return Stream.concat(Stream.succeed(undefined), Stream.fromQueue(signals)).pipe(
          Stream.mapEffect(() => {
            const reading = read(id, !initial).pipe(
              Effect.tap((answer) =>
                Effect.suspend(() => {
                  initial = false
                  return filling?.(answer) === true ? Effect.asVoid(again) : Effect.void
                })
              )
            )
            return initial ? reading : watcher.gate.withPermit(reading)
          }),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b))
        )
      })
    )

  /**
   * The fold of the chat's state after `slotId`, with every card it names, by the name and
   * avatar of the version the chat uses there (its own version's, say).
   */
  const castAt = (
    user: UserId,
    chatId: ChatId,
    slotId: SlotId | null,
    forkId?: ForkId | null,
    displayEnd = true,
    past = false,
    includeHud = false
  ) => Effect.map(castsAt(user, chatId, [slotId], forkId, displayEnd, past, includeHud), ([cast]) => cast!)

  /**
   * The casts at several positions of one fork, as `castAt` reads each: the state at each, then
   * the cards once for every position that binds them alike, and the role projections once.
   * A chat's messages display at their own positions, one cast each (GetCasts). With `past`
   * (GetCast at the display end), each cast also names who wrote on the fork's path and is no
   * longer in it (`pastMembers`), with their cards.
   */
  const castsAt = (
    user: UserId,
    chatId: ChatId,
    slotIds: ReadonlyArray<SlotId | null>,
    forkId?: ForkId | null,
    displayEnd = true,
    past = false,
    includeHud = false
  ) =>
    Effect.gen(function* () {
      const authors = past
        ? yield* reader.PathAuthors({ userId: user, chatId, forkId: forkId ?? null, slotId: slotIds[0] ?? null })
        : []
      const positions = yield* Effect.forEach(
        slotIds,
        (slotId) =>
          Effect.map(
            reader.StateEventsAt({ userId: user, chatId, slotId, forkId: forkId ?? null, displayEnd }),
            (events) => ({ slotId, events, state: foldState(events) })
          ),
        { concurrency: 2 }
      )
      const idsOf = ({ events, state }: (typeof positions)[number]) => [
        ...new Set([...castIds(events, state), ...authors])
      ]
      // One read of the cards for each set of version bindings among the positions.
      const groups = new Map<
        string,
        { bindings: ReturnType<typeof bindingsOf>; ids: Set<string>; active: Set<EntityId> }
      >()
      for (const position of positions) {
        const bindings = bindingsOf(position.state)
        const key = JSON.stringify(bindings)
        const group = groups.get(key) ?? { bindings, ids: new Set<string>(), active: new Set<EntityId>() }
        for (const id of idsOf(position)) group.ids.add(id)
        for (const id of [...position.state.participants, ...position.state.playedByMe])
          group.active.add(id as EntityId)
        groups.set(key, group)
      }
      const read = new Map<string, ReadonlyArray<CastCard>>()
      for (const [key, group] of groups)
        read.set(
          key,
          yield* reader.CastCards({
            userId: user,
            entityIds: [...group.ids] as Array<Cast["participants"][number]>,
            chat: {
              chatId,
              bindings: group.bindings,
              history: {
                forkId: forkId ?? null,
                slotId: slotIds[0] ?? null,
                active: [...group.active],
                ...(!displayEnd ? { through: true } : {})
              }
            }
          })
        )
      const roleProjections = yield* reader.RoleProjections()
      const mergeLayouts = yield* reader.MergeLayouts()
      const contextViews = yield* reader.ContextViews()
      const hudNotes =
        includeHud && slotIds.length === 1 && positions[0]
          ? (() => {
              const st = positions[0].state
              const awaySet = new Set(awayAt(st))
              const presentSet = new Set<string>(
                [...st.participants, ...st.playedByMe].filter((id) => !st.absent.includes(id) && !awaySet.has(id))
              )
              return presentSet
            })()
          : null
      const resolvedHudNotes =
        hudNotes !== null
          ? (yield* chatNotesAt(reader, user, { chatId, slotId: slotIds[0] ?? null, forkId }).pipe(
              Effect.orElseSucceed(() => [])
            ))
              .filter((note) => {
                if (!note.active || note.doc["hud"] !== true || note.doc["hidden"] === true) return false
                const condition = readNoteCondition(note.doc["condition"])
                const rawSubjects: ReadonlyArray<EntityId> =
                  note.card !== null
                    ? [note.card]
                    : condition.when === "not_muted" || condition.when === "turn"
                      ? condition.cards
                      : []
                const subjects = rawSubjects.map((id) => swappedCard(positions[0]!.events, id) as EntityId)
                // Character-scoped HUD notes show only while at least one subject character is present
                // (not departed, muted, or away). Chat-wide HUD notes always show.
                return subjects.length === 0 || subjects.some((id) => hudNotes.has(id))
              })
              .map((note) => {
                const condition = readNoteCondition(note.doc["condition"])
                const rawSubject: EntityId | undefined =
                  note.card !== null
                    ? note.card
                    : (condition.when === "not_muted" || condition.when === "turn") && condition.cards.length === 1
                      ? condition.cards[0]
                      : undefined
                const subjectCard = rawSubject ? (swappedCard(positions[0]!.events, rawSubject) as EntityId) : undefined
                const rawSummary = note.doc["summary"]
                const summary =
                  typeof rawSummary === "string" ? rawSummary.replace(/\s+/g, " ").trim().slice(0, 120) : ""
                const rawTitle = typeof note.doc["title"] === "string" ? note.doc["title"].trim() : ""
                return new HudNote({
                  entityId: note.ref.entityId,
                  refId: note.ref.id,
                  revisionId: note.ref.headRevisionId,
                  ...(subjectCard ? { card: subjectCard } : {}),
                  title: rawTitle || note.ref.label || "Note",
                  ...(summary ? { summary } : {}),
                  content: String(note.doc["content"] ?? "")
                })
              })
          : []
      const presetDefaultsByKey = new Map<string, PresetAgentDefaults | null>()
      for (const position of positions) {
        const b = position.state.presetBindings[""]
        const key = JSON.stringify(b ?? null)
        if (presetDefaultsByKey.has(key)) continue
        presetDefaultsByKey.set(
          key,
          yield* reader
            .GetPresetAgentDefaults({
              userId: user,
              binding: b
                ? {
                    ...(b.ref === undefined ? {} : { ref: b.ref as RefId }),
                    ...(b.revision === undefined ? {} : { revision: b.revision as RevisionId })
                  }
                : null
            })
            .pipe(Effect.orElseSucceed(() => null))
        )
      }
      return positions.map((position) => {
        const ids = idsOf(position)
        const all = read.get(JSON.stringify(bindingsOf(position.state)))!
        const cards = all.filter((card) => ids.includes(card.entityId))
        const presetAgentDefaults =
          presetDefaultsByKey.get(JSON.stringify(position.state.presetBindings[""] ?? null)) ?? undefined
        const cast = castOf(
          position.slotId,
          position.state,
          cards,
          roleProjections,
          mergeLayouts,
          contextViews,
          presetAgentDefaults
        )
        // A card the fork swapped out (Fork for this chat, Use another version) still names the
        // messages it wrote before; they are its replacement's now, as a reply reads them, so
        // the replacement stands for it here, and it isn't listed in its own right.
        const replaced = [...new Set(authors.map((id) => swappedCard(position.events, id) as EntityId))]
        const pastMembers = replaced.filter(
          (id) =>
            !position.state.participants.includes(id) &&
            !position.state.playedByMe.includes(id) &&
            cards.some((card) => card.entityId === id)
        )
        const swappedEntries = position.events
          .flatMap(({ data }) => (data.key === "card.swap" ? [data.value.replaces] : []))
          .filter((id, i, all) => all.indexOf(id) === i)
          .flatMap((id) => {
            const current = swappedCard(position.events, id) as EntityId | null
            return current && current !== id ? ([[id, current]] as const) : []
          })
        const swappedCards = swappedEntries.length > 0 ? Object.fromEntries(swappedEntries) : undefined
        return pastMembers.length === 0 && swappedCards === undefined && resolvedHudNotes.length === 0
          ? cast
          : new Cast({
              ...cast,
              ...(pastMembers.length === 0 ? {} : { pastMembers }),
              ...(swappedCards === undefined ? {} : { swappedCards }),
              ...(resolvedHudNotes.length === 0 ? {} : { hudNotes: resolvedHudNotes })
            })
      })
    })

  /** Every card the state names: the cast, and those departed that still name messages they wrote. */
  const castIds = (events: Effect.Success<ReturnType<typeof reader.StateEventsAt>>, state: ChatState) => {
    // Departed cards still name the messages they wrote, including old personas and
    // impersonated turns. Retain their faces without adding them to the active cast.
    const previous = events.flatMap(({ data }) => {
      switch (data.key) {
        case "card.swap":
          return [data.value.replaces, data.value.entity]
        case "participant.join":
        case "participant.leave":
          return [data.value.entity]
        case "played_by_me.set":
          return data.value.entities
        default:
          return []
      }
    })
    return [...new Set([...state.participants, ...state.playedByMe, ...previous])]
  }

  const castOf = (
    slotId: SlotId | null,
    state: ChatState,
    cards: ReadonlyArray<CastCard>,
    roleProjections: Cast["roleProjections"],
    mergeLayouts: Cast["roleProjections"] = [],
    contextViews: Cast["roleProjections"] = [],
    presetAgentDefaults?: PresetAgentDefaults
  ) => {
    const persona = cards.find((card) => card.entityId === state.playedByMe.at(-1))
    return new Cast({
      slotId,
      ...(state.background === null ? {} : { background: state.background }),
      participants: state.participants as Cast["participants"],
      absent: state.absent as Cast["absent"],
      ...(awayAt(state).length ? { away: awayAt(state) as Cast["absent"] } : {}),
      ...(Object.keys(state.roles).length ? { roles: state.roles } : {}),
      playedByMe: state.playedByMe as Cast["playedByMe"],
      model: (state.modelBindings[""] ?? null) as Cast["model"],
      ...(state.modelBindings["summarizer"]
        ? { summaryModel: state.modelBindings["summarizer"] as NonNullable<Cast["summaryModel"]> }
        : {}),
      ...(state.subagentModels ? { subagentModels: state.subagentModels } : {}),
      ...(state.refusalRetry ? { refusalRetry: state.refusalRetry } : {}),
      preset: (state.presetBindings[""]?.ref ?? null) as Cast["preset"],
      presetLocked: state.presetBindings[""] !== undefined,
      ...(state.workflowBinding
        ? {
            workflowBinding: {
              ref: state.workflowBinding.ref,
              ...(state.workflowBinding.revision === undefined
                ? {}
                : { revision: state.workflowBinding.revision as RevisionId })
            }
          }
        : {}),
      ...(state.stageTriggers ? { stageTriggers: state.stageTriggers } : {}),
      ...(state.slotModelBindings ? { slotModelBindings: state.slotModelBindings } : {}),
      ...(state.slotPresetBindings
        ? {
            slotPresetBindings: Object.fromEntries(
              Object.entries(state.slotPresetBindings).map(([k, v]) => [
                k,
                {
                  ref: v.ref,
                  ...(v.revision === undefined ? {} : { revision: v.revision as RevisionId })
                }
              ])
            )
          }
        : {}),
      ...(state.slotToolBindings ? { slotToolBindings: state.slotToolBindings } : {}),
      lorebooks: state.lorebooks as Cast["lorebooks"],
      cardLorebooksOff: Object.entries(state.embeddedLorebooks).flatMap(([entity, on]) =>
        on ? [] : [entity as Cast["cardLorebooksOff"][number]]
      ),
      cardLorebookBindings: state.lorebookBindings,
      listedLorebooks: state.listedLorebooks as Cast["listedLorebooks"],
      loreBelowHistory: state.loreBelowHistory ?? true,
      macroBindings: state.macroBindings,
      macroNames: {
        user: state.macroBindings.user ?? ((persona?.modelName ?? persona?.name) || "User"),
        char:
          state.macroBindings.char ??
          state.participants
            .filter((id) => !state.playedByMe.includes(id))
            .flatMap((id) => {
              const card = cards.find((c) => c.entityId === id)
              return card ? [card.modelName ?? card.name] : []
            })
            .join(", ")
      },
      rolesProjection: state.rolesProjection,
      ...(state.replyOrder === null ? {} : { replyOrder: state.replyOrder }),
      ...(state.replySingle === true ? { replySingle: true } : {}),
      ...(state.agentEnabled === null ? {} : { agentEnabled: state.agentEnabled }),
      ...(state.cardsRotation === true ? { cardsRotation: true } : {}),
      ...(state.htmlDepth === null ? {} : { htmlDepth: state.htmlDepth }),
      ...(state.workshopFolder ? { workshopFolder: state.workshopFolder } : {}),
      ...(state.workshopTasks ? { workshopTasks: state.workshopTasks } : {}),
      ...(state.agentTools ? { agentTools: state.agentTools } : {}),
      ...(state.sendPresence ? { sendPresence: state.sendPresence } : {}),
      ...(state.requestCap === undefined ? {} : { requestCap: state.requestCap }),
      ...(state.outputContract === null ? {} : { outputContract: state.outputContract }),
      ...(state.decisionsOff?.length ? { decisionsOff: state.decisionsOff } : {}),
      ...(state.agentMcp ? { agentMcp: state.agentMcp } : {}),
      ...(state.agentMcpHelper ? { agentMcpHelper: state.agentMcpHelper } : {}),
      ...(state.spoilerSafe === undefined ? {} : { spoilerSafe: state.spoilerSafe }),
      ...(state.javaScript === undefined ? {} : { javaScript: state.javaScript }),
      ...(state.javaScriptFollowsAccount ? { javaScriptFollowsAccount: true as const } : {}),
      ...(state.splitMode === undefined ? {} : { splitMode: state.splitMode }),
      ...(state.prepModel === undefined ? {} : { prepModel: state.prepModel }),
      ...(state.postSync === undefined ? {} : { postSync: state.postSync }),
      ...(state.postSyncModel === undefined ? {} : { postSyncModel: state.postSyncModel }),
      ...(state.imageModel === undefined ? {} : { imageModel: state.imageModel }),
      ...(state.boards === undefined ? {} : { boards: boardIndicator(state.boards) }),
      ...(state.sidecarModel === undefined ? {} : { sidecarModel: state.sidecarModel }),
      ...(state.sidecarTiming === undefined ? {} : { sidecarTiming: state.sidecarTiming }),
      ...(state.sidecarTools === undefined ? {} : { sidecarTools: state.sidecarTools }),
      ...(state.agentMcpSidecar ? { agentMcpSidecar: state.agentMcpSidecar } : {}),
      ...(state.workingPins?.length ? { workingPins: state.workingPins } : {}),
      ...(state.workingBudget === undefined ? {} : { workingBudget: state.workingBudget }),
      ...(state.storyReferenceFolder ? { storyReferenceFolder: state.storyReferenceFolder } : {}),
      ...(presetAgentDefaults === undefined ? {} : { presetAgentDefaults }),
      roleProjections,
      ...(state.mergeLayout === null ? {} : { mergeLayout: state.mergeLayout }),
      ...(mergeLayouts.length ? { mergeLayouts } : {}),
      ...(state.contextPerSpeaker === null ? {} : { contextPerSpeaker: state.contextPerSpeaker }),
      ...(contextViews.length ? { contextViews } : {}),
      cards
    })
  }

  const handlers = {
    // The summaries the read computed are stored after the answer, never before it
    // (db/forkSummaries.ts); a failure only leaves them for the next read to compute.
    GetShellLibrary: () =>
      Effect.flatMap(userId, (id) =>
        readLibrary(id).pipe(
          Effect.tap(({ fresh }) => storeFresh(id, fresh)),
          // Decoded from the reader already: no second validation of thousands of rows.
          Effect.map((value) => {
            const known = libraryResponses.get(value)
            if (known) return known
            const { fresh: _, ...library } = value
            const response = new ShellLibrary(library, { disableChecks: true })
            libraryResponses.set(value, response)
            return response
          })
        )
      ).pipe(internal("GetShellLibrary")),
    GetShellCards: () =>
      Effect.flatMap(userId, (id) =>
        readCards(id).pipe(
          Effect.tap(({ fresh }) => storeFresh(id, fresh)),
          Effect.map(({ fresh: _, ...cards }) => new ShellCards(cards, { disableChecks: true }))
        )
      ).pipe(internal("GetShellCards")),
    WatchShellCards: () => {
      let previous: ShellCards | undefined
      return watchShell((id, live) =>
        (live
          ? reader
              .ShellCardsLive({ userId: id })
              .pipe(Effect.flatMap((answer) => (answer === null ? readCards(id) : Effect.succeed(answer))))
          : readCards(id)
        ).pipe(
          Effect.tap(({ fresh }) => storeFresh(id, fresh)),
          Effect.map(({ fresh: _, ...cards }) => new ShellCards(cards, { disableChecks: true })),
          internal("WatchShellCards")
        )
      ).pipe(
        Stream.map((next) => {
          const update = shellCardsUpdate(previous, next)
          previous = next
          return update
        })
      )
    },
    WatchShellForks: (view) => {
      let previous: ShellForks | undefined
      return watchShell(
        (id, live) =>
          (live
            ? reader
                .ShellForksLive({ userId: id, view })
                .pipe(Effect.flatMap((answer) => (answer === null ? readForksNow(id, view) : Effect.succeed(answer))))
            : readForksNow(id, view)
          ).pipe(
            Effect.tap(({ fresh }) => storeFresh(id, fresh)),
            Effect.map(({ fresh: _, ...forks }) => new ShellForks(forks, { disableChecks: true })),
            internal("WatchShellForks")
          ),
        (forks) => forks.loading !== undefined
      ).pipe(
        Stream.map((next) => {
          const update = shellForksUpdate(previous, next)
          previous = next
          return update
        })
      )
    },
    GetShellForks: (view) =>
      Effect.flatMap(userId, (id) =>
        readForks(id, view).pipe(
          Effect.tap(({ fresh }) => storeFresh(id, fresh)),
          Effect.map(({ fresh: _, ...forks }) => new ShellForks(forks, { disableChecks: true }))
        )
      ).pipe(internal("GetShellForks")),
    SetChatPin: (input) =>
      Effect.flatMap(userId, (id) => writer.SetChatPin({ ...input, userId: id })).pipe(internal("SetChatPin")),
    SetHomePinsCollapsed: (input) =>
      Effect.flatMap(userId, (id) => writer.SetHomePinsCollapsed({ ...input, userId: id })).pipe(
        internal("SetHomePinsCollapsed")
      ),
    SetCardFavourite: (input) =>
      Effect.flatMap(userId, (id) => writer.SetCardFavourite({ ...input, userId: id })).pipe(
        internal("SetCardFavourite")
      ),
    ListCards: () => Effect.flatMap(userId, (id) => reader.ListCards({ userId: id })).pipe(internal("ListCards")),
    LorebookPresets: ({ ref }) =>
      Effect.flatMap(userId, (id) => reader.LorebookPresets({ userId: id, ref })).pipe(internal("LorebookPresets")),
    GetCardPromptUse: () =>
      Effect.flatMap(userId, (id) => reader.GetCardPromptUse({ userId: id })).pipe(internal("GetCardPromptUse")),
    ListCardUsage: () =>
      Effect.flatMap(userId, (id) => reader.CardUsage({ userId: id })).pipe(internal("ListCardUsage")),
    ListChatGroups: () =>
      Effect.flatMap(userId, (id) => reader.ChatGroups({ userId: id })).pipe(internal("ListChatGroups")),
    ListGroupChats: ({ chatId }) =>
      Effect.flatMap(userId, (id) => reader.GroupChats({ userId: id, chatId })).pipe(internal("ListGroupChats")),

    // The group read, then its chats renamed only while still named as read; each open chat hears.
    RenameGroup: ({ chatId, name }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const { chats } = yield* reader.GroupChats({ userId: id, chatId })
        const renamed = yield* writer.RenameChats({
          userId: id,
          chats: chats.map((chat) => ({ chatId: chat.id, from: chat.title })),
          name
        })
        for (const chat of renamed) hub.publish(chat.id, { _tag: "Chat", chat })
        return yield* reader.GroupChats({ userId: id, chatId })
      }).pipe(internal("RenameGroup")),

    SetPersona: ({ entityId, persona }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* writer.SetPersona({ userId: id, entityId, persona })
        const [card] = yield* reader.CastCards({ userId: id, entityIds: [entityId] })
        return card!
      }).pipe(internal("SetPersona")),

    GetCardForChat: ({ entityId }) =>
      Effect.flatMap(userId, (id) => reader.GetCardForChat({ userId: id, entityId })).pipe(internal("GetCardForChat")),

    // Once the chat is written, a first reply starts even if the caller has gone.
    StartChat: ({
      guidance,
      cards,
      persona,
      greeting,
      first,
      frozen,
      greeters,
      title,
      blind,
      workflow,
      stageTriggers
    }) =>
      Effect.gen(function* () {
        if (first._tag === "Generate" && Option.isNone(generator)) {
          return yield* new GenerationUnavailable({
            message: "This server has nothing to generate with yet: the context assembler isn't built."
          })
        }
        const user = yield* CurrentUser
        const id = user.id
        // Cards from a card source, under their placeholder ids (§4.2): read from the source's
        // cache for the greetings, and added in the transaction that makes the chat (§4.5).
        const remote = [...new Set(cards)].flatMap((entityId) => {
          const from = remoteOf(entityId)
          return from === null ? [] : [{ entityId, ...from }]
        })
        if (persona !== null && remoteOf(persona) !== null) return yield* new NotFound({ entity: "card", id: persona })
        if (remote.length > 0 && Option.isNone(sources))
          return yield* new NotFound({ entity: "card", id: remote[0]!.entityId })
        const notSent = (error: { readonly message: string }) =>
          Effect.fail(
            new ServerError({ message: `The card couldn't be added, so the message wasn't sent. ${error.message}` })
          )
        const fromSources = new Map(
          yield* Effect.forEach(remote, (card) =>
            Effect.map(
              Effect.all({
                shown: sources.pipe(Option.getOrThrow).forChat(user, card.sourceId, card.remoteId, blind === undefined),
                prepared: sources.pipe(Option.getOrThrow).prepareAdoption(user, card.sourceId, card.remoteId)
              }),
              ({ shown, prepared }) => [card.entityId as string, { shown: shown.card, prepared }] as const
            ).pipe(Effect.catchTag("SourceFailed", notSent))
          )
        )
        const drawn = yield* drawGreeters(reader, id, { cards, persona, greeting, frozen, greeters }, (entityId) => {
          const from = fromSources.get(entityId)
          return from ? Effect.succeed(from.shown) : reader.GetCardForChat({ userId: id, entityId })
        })
        const start = {
          guidance: guidance ?? false,
          userId: id,
          cards,
          persona,
          greeters: drawn,
          first,
          title: title ?? null,
          ...(workflow === undefined ? {} : { workflow }),
          ...(stageTriggers === undefined ? {} : { stageTriggers })
        }
        const prepared = [...fromSources.values()].map((card) => card.prepared)
        const { adopted, ...result } =
          prepared.length === 0
            ? { ...(yield* writer.StartChat(start)), adopted: undefined }
            : yield* sources.pipe(Option.getOrThrow).storingAdoptions(
                prepared,
                writer
                  .AdoptAndStartChat({
                    adopt: [...fromSources.entries()].map(([placeholder, card]) => ({
                      placeholder: placeholder as EntityId,
                      ...card.prepared.payload
                    })),
                    start,
                    ...(blind === undefined ? {} : { blind })
                  })
                  .pipe(Effect.catchTag("RefOperationRefused", notSent)),
                (started) => started.adopted.map((card) => !card.existing)
              )
        if (first._tag === "Generate") {
          yield* generations.start({
            userId: id,
            chatId: result.chat.id,
            slotId: result.slotId,
            versionId: result.version.id,
            ...(result.chat.currentForkId === null ? {} : { forkId: result.chat.currentForkId })
          })
        } else {
          // A first send without a reply still commits the cards' live greetings into the chat:
          // checkpoint any active card drafts now (ARCHITECTURE §14.2a).
          const liveIds = [...new Set([...cards, ...(persona === null ? [] : [persona])])].filter(
            (entityId) => remoteOf(entityId) === null
          )
          const used = yield* Effect.forEach(liveIds, (entityId) =>
            reader.GetCardForChat({ userId: id, entityId }).pipe(
              Effect.flatMap((card) =>
                card.refId === undefined
                  ? Effect.succeed(null)
                  : reader.GetRef({ userId: id, refId: card.refId }).pipe(
                      Effect.map(({ ref }) => ({
                        entity: entityId as string,
                        ref: ref.id as string,
                        revision: ref.headRevisionId as string
                      }))
                    )
              ),
              Effect.catchTag("NotFound", () => Effect.succeed(null))
            )
          ).pipe(Effect.map((entries) => entries.filter((entry) => entry !== null)))
          if (used.length > 0) {
            const { cut } = yield* writer.CheckpointLiveText({
              userId: id,
              chatId: result.chat.id,
              forkId: result.chat.currentForkId,
              slotId: result.slotId,
              versionId: result.version.id,
              leafSlotId: result.slotId,
              message: 1,
              used
            })
            if (cut > 0) hub.publish(result.chat.id, { _tag: "State" })
          }
        }
        const { entry } = yield* reader.GetSlot({ userId: id, slotId: result.slotId })
        return {
          entry,
          chat: result.chat,
          composer: result.composer,
          ...(adopted === undefined
            ? {}
            : {
                adopted: adopted.map((card) => ({
                  placeholder: card.placeholder,
                  entityId: card.entityId,
                  name: fromSources.get(card.placeholder)!.prepared.name,
                  existing: card.existing
                }))
              })
        }
      }).pipe(Effect.uninterruptible, internal("StartChat")),

    GetCast: ({ chatId, slotId, forkId }) =>
      Effect.gen(function* () {
        const call = yield* OperationCall
        const exact = (call?.expected as { proof?: { storyAt?: unknown } } | undefined)?.proof?.storyAt !== undefined
        const id = yield* userId
        // Who wrote earlier and left (the Cast tab's "Earlier in this chat"), at the display end only.
        const cast = yield* castAt(id, chatId, slotId, forkId, !exact, !exact, !exact)
        if (cast.background?.mode !== "image") return cast
        const available = yield* reader
          .GetMediaFile({ userId: id, mediaId: cast.background.mediaId, backgroundOnly: true })
          .pipe(
            Effect.as(true),
            Effect.catchTag("NotFound", () => Effect.succeed(false))
          )
        if (available) return cast
        const { background: _, ...rest } = cast
        return new Cast(rest)
      }).pipe(internal("GetCast")),

    GetCasts: ({ chatId, slotIds, forkId }) =>
      Effect.flatMap(userId, (id) => castsAt(id, chatId, slotIds, forkId)).pipe(internal("GetCasts")),

    // The cards as the next request reads them after `slotId`: the bindings there decide.
    ListChatCards: ({ chatId, slotId, entityIds, forkId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const state = foldState(
          yield* reader.StateEventsAt({ userId: id, chatId, slotId, forkId: forkId ?? null, displayEnd: true })
        )
        return yield* reader.ChatCards({ userId: id, chatId, entityIds, bindings: bindingsOf(state) })
      }).pipe(internal("ListChatCards")),

    ForkCardForChat: (input) =>
      Effect.gen(function* () {
        const id = yield* userId
        const made = yield* writer
          .ForkCardForChat({ userId: id, ...input })
          .pipe(
            Effect.catchTag("RefOperationRefused", (error) => Effect.fail(new EditRefused({ message: error.reason })))
          )
        hub.publish(input.chatId, { _tag: "State" })
        for (const choice of made.choices) hub.publish(input.chatId, { _tag: "ComposerChoice", choice })
        hub.publish(input.chatId, {
          _tag: "Queue",
          queue: yield* reader.ListQueued({ userId: id, chatId: input.chatId })
        })
        yield* warmth.refreshUser(id)
        return made.ref
      }).pipe(internal("ForkCardForChat")),

    ChangeCast: ({ chatId, slotId: asked, change, forkId, pending: shownPending }) =>
      Effect.gen(function* () {
        let slotId = asked
        const id = yield* userId
        const call = yield* OperationCall
        const displayEnd =
          (call?.expected as { proof?: { storyAt?: unknown } } | undefined)?.proof?.storyAt === undefined
        // A pending chat's greetings follow who's in it, as a group start's would (DESIGN §2.1):
        // its cast change and its greetings are written together, so a first send or another
        // change from another tab sees both or neither.
        const chat = yield* reader.GetChat({ userId: id, chatId })
        // A story's stages choose for themselves; only a Workshop branch has a mode of its own.
        if (change._tag === "JavaScriptMode" && chat.kind !== "workshop")
          return yield* new NotFound({ entity: "workshop", id: chatId })
        // Asked for on the pending page, but a first send from another tab started the chat
        // first: an ordinary cast change, after what was said, not at its start.
        if (shownPending === true && asked === null && chat.status !== "pending") slotId = chat.activeLeafSlotId
        if (["Join", "Leave", "Swap", "PlayedByMe", "Persona"].includes(change._tag) && chat.status === "pending") {
          // One pending cast change at a time per chat: each draws its greetings for the cast the
          // one before it left (two joins at once each see the other, group-only greetings and all).
          const synced = yield* oneCastChangeAt(
            chatId,
            Effect.gen(function* () {
              const before = yield* castAt(id, chatId, null, forkId, displayEnd)
              // A persona switch is worked out by the writer, from the cast in its transaction: two at
              // once go one after the other.
              const events =
                change._tag === "Persona" ? [] : [toEvent(change as Exclude<CastChange, { readonly _tag: "Persona" }>)]
              // Greetings for everyone the change may leave in the cast; the writer takes the cast's.
              const player =
                change._tag === "Persona"
                  ? change.entityId
                  : change._tag === "PlayedByMe"
                    ? (change.entityIds[0] ?? null)
                    : (before.playedByMe[0] ?? null)
              const playing = new Set<string>(
                change._tag === "Persona"
                  ? [change.entityId]
                  : change._tag === "PlayedByMe"
                    ? change.entityIds
                    : before.playedByMe
              )
              const joining = change._tag === "Join" || change._tag === "Swap" ? [change.entityId] : []
              // Not who the change takes out, nor one already there that can't be read for a chat any
              // more (moved to the bin): those keep the message they have, or go with the change.
              const leaving =
                change._tag === "Leave" ? [change.entityId] : change._tag === "Swap" ? [change.replaces] : []
              const readable = (entity: EntityId) =>
                joining.includes(entity)
                  ? Effect.succeed(true)
                  : reader.GetCardForChat({ userId: id, entityId: entity }).pipe(
                      Effect.as(true),
                      Effect.catchTag("NotFound", () => Effect.succeed(false))
                    )
              const candidates = yield* Effect.filter(
                [...new Set([...before.participants, ...joining])].filter(
                  (entity) => !playing.has(entity) && !leaving.includes(entity)
                ),
                readable
              )
              const drawn = yield* drawGreeters(
                reader,
                id,
                {
                  cards: candidates,
                  persona: player,
                  greeting: null,
                  frozen: undefined,
                  greeters: candidates.map((entityId) => ({ entityId, greeting: 0 }))
                },
                (entityId) => reader.GetCardForChat({ userId: id, entityId })
              )
              return yield* writer.SyncPendingGreetings({
                userId: id,
                chatId,
                forkId: forkId ?? null,
                events,
                ...(change._tag === "Persona" ? { persona: change.entityId } : {}),
                candidates: drawn
              })
            })
          )
          if (synced.refusedPersona)
            return yield* new ServerError({
              message: "A workshop beside a story can't use the story's persona or one of its characters."
            })
          if (synced.pending) {
            if (synced.changed) hub.publish(chatId, { _tag: "Reload" })
            hub.publish(chatId, { _tag: "State" })
            return yield* castAt(id, chatId, slotId, forkId, displayEnd)
          }
          // It started since (a first send from another tab): an ordinary cast change, after what
          // was said, not at a start that has its greetings now.
          slotId = (yield* reader.GetChat({ userId: id, chatId })).activeLeafSlotId
        }
        if (change._tag === "Persona") {
          const before = yield* castAt(id, chatId, slotId, forkId, displayEnd)
          const persona = new Set(before.cards.flatMap((card) => (card.persona ? [card.entityId] : [])))
          yield* writer.AddStateEvents({
            userId: id,
            chatId,
            forkId: forkId ?? null,
            slotId,
            displayEnd,
            data: [
              ...(before.participants.includes(change.entityId)
                ? []
                : [toEvent({ _tag: "Join", entityId: change.entityId })]),
              toEvent({ _tag: "PlayedByMe", entityIds: [change.entityId] }),
              ...before.playedByMe
                .filter((e) => e !== change.entityId && before.participants.includes(e) && persona.has(e))
                .map((e) => toEvent({ _tag: "Leave", entityId: e }))
            ]
          })
        } else if (change._tag === "WorkshopFolder") {
          // A folder of the user's Files, with its inode (spec/FILES-AND-ENVIRONMENT.md §2.1), and
          // remembered for the workshop's assistant card and as the account's last pick (§2.3).
          const chat = yield* reader.GetChat({ userId: id, chatId })
          if (chat.kind !== "workshop") return yield* new NotFound({ entity: "workshop", id: chatId })
          // A folder on the server (§3.7): an admin's, under HOST_FOLDERS, by its real path; not
          // remembered for the card or among the recent folders.
          if (change.host === true) {
            const user = yield* CurrentUser
            // Never for another account, whatever the request says: as if there were no such folder.
            if (user.role !== "admin") return yield* new NotFound({ entity: "folder", id: change.path })
            const host = yield* Effect.tryPromise(() => files.hostFolders.check(change.path)).pipe(
              Effect.mapError(() => new NotFound({ entity: "folder", id: change.path }))
            )
            yield* writer.AddStateEvent({
              userId: id,
              chatId,
              forkId: forkId ?? null,
              slotId,
              displayEnd,
              versionId: null,
              scope: null,
              data: { key: "workshop.folder", value: { path: host.path, inode: host.inode, host: true } }
            })
          } else {
            const folder = yield* files
              .folderAt(id, change.path)
              .pipe(Effect.mapError(() => new NotFound({ entity: "folder", id: change.path })))
            yield* writer.AddStateEvent({
              userId: id,
              chatId,
              forkId: forkId ?? null,
              slotId,
              displayEnd,
              versionId: null,
              scope: null,
              data: { key: "workshop.folder", value: folder }
            })
            const before = yield* castAt(id, chatId, slotId, forkId, displayEnd)
            const assistant = before.cards.find((card) => !card.persona && before.participants.includes(card.entityId))
            yield* writer.RememberWorkshopFolder({ userId: id, cardId: assistant?.entityId ?? null, ...folder })
          }
        } else if (change._tag === "StoryReferenceFolder") {
          const chat = yield* reader.GetChat({ userId: id, chatId })
          if (chat.kind === "workshop") return yield* new NotFound({ entity: "story", id: chatId })
          const value =
            change.path === null
              ? { path: null, inode: null }
              : yield* files
                  .folderAt(id, change.path)
                  .pipe(Effect.mapError(() => new NotFound({ entity: "folder", id: change.path! })))
          yield* writer.AddStateEvent({
            userId: id,
            chatId,
            forkId: forkId ?? null,
            slotId,
            displayEnd,
            versionId: null,
            scope: null,
            data: { key: "story.reference_folder", value }
          })
        } else if (
          change._tag === "WorkshopTaskAdd" ||
          change._tag === "WorkshopTaskEdit" ||
          change._tag === "WorkshopTaskRemove"
        ) {
          if (chat.kind !== "workshop") return yield* new NotFound({ entity: "workshop", id: chatId })
          const list = (yield* castAt(id, chatId, slotId, forkId, displayEnd)).workshopTasks ?? []
          // An entry the assistant removed meanwhile, or of another swipe.
          if (change._tag !== "WorkshopTaskAdd" && change.id !== undefined && !list.some((e) => e.id === change.id))
            return yield* new NotFound({ entity: "task", id: change.id })
          if (
            change._tag === "WorkshopTaskEdit" &&
            change.expectedText !== undefined &&
            list.find((entry) => entry.id === change.id)?.text !== change.expectedText
          )
            return yield* new ServerError({
              message: "This entry changed while you were editing. Reopen it before saving."
            })
          const data = toEvent(change) as TaskEvent
          const problem =
            data.key === "workshop.task"
              ? taskListProblem([...list, data.value])
              : data.key === "workshop.task_edit"
                ? taskListProblem(applyTaskEvent(list, data))
                : null
          if (problem !== null) return yield* new ServerError({ message: problem })
          yield* writer
            .AddStateEvent({
              userId: id,
              chatId,
              forkId: forkId ?? null,
              slotId,
              displayEnd,
              versionId: null,
              scope: null,
              data,
              expectedTasks: taskSnapshot(list)
            })
            .pipe(
              Effect.catchTag("StorageError", (error) =>
                Effect.fail(error.operation === "WorkshopTasks" ? new ServerError({ message: error.message }) : error)
              )
            )
        } else if (change._tag === "NoteAudience") {
          yield* writer
            .SetNoteAudience({
              userId: id,
              chatId,
              forkId: forkId ?? null,
              slotId,
              note: change.entityId,
              agents: change.agents,
              ...(change.expected === undefined ? {} : { expected: change.expected })
            })
            .pipe(
              Effect.catchTag("StorageError", (error) =>
                Effect.fail(error.operation === "NoteAudience" ? new EditRefused({ message: error.message }) : error)
              )
            )
        } else {
          yield* writer.AddStateEvent({
            userId: id,
            chatId,
            forkId: forkId ?? null,
            slotId,
            displayEnd,
            versionId: null,
            // The summary model is the "summarizer" role's own binding; everything else is chat-wide.
            scope: change._tag === "SummaryModel" ? "summarizer" : null,
            data: toEvent(change)
          })
        }
        hub.publish(chatId, { _tag: "State" })
        return yield* castAt(id, chatId, slotId, forkId, displayEnd, false, true)
      }).pipe(internal("ChangeCast")),

    // The notes the context assembler reads at this position: the chat's own and its characters'.
    ListChatNotes: ({ chatId, slotId, forkId }) =>
      Effect.flatMap(userId, (id) => chatNotesAt(reader, id, { chatId, slotId, forkId })).pipe(
        internal("ListChatNotes")
      ),

    CreateChatNote: ({ chatId, title, link, forkId, replaces, content, use }) =>
      Effect.flatMap(userId, (id) =>
        writer.CreateChatNote({
          userId: id,
          chatId,
          title,
          ...(replaces === undefined ? {} : { replaces }),
          ...(content === undefined ? {} : { content }),
          ...(use === undefined ? {} : { use }),
          ...(forkId === undefined ? {} : { forkId }),
          ...(link === undefined ? {} : { link })
        })
      ).pipe(
        // Listed in every branch: the chat's open tabs read their notes again.
        Effect.tap(() => Effect.sync(() => hub.publish(chatId, { _tag: "State" }))),
        internal("CreateChatNote")
      ),

    GetGlobalRegex: () =>
      Effect.flatMap(userId, (id) => reader.GetGlobalRegex({ userId: id })).pipe(internal("GetGlobalRegex")),
    SetGlobalRegex: ({ scripts, expectedRevision }) =>
      Effect.flatMap(userId, (id) =>
        // The next context's prompt scripts change with them.
        writer.SetGlobalRegex({ userId: id, scripts, expectedRevision }).pipe(Effect.tap(() => warmth.refreshUser(id)))
      ).pipe(internal("SetGlobalRegex")),

    ListQueued: ({ chatId }) =>
      Effect.flatMap(userId, (id) => reader.ListQueued({ userId: id, chatId })).pipe(internal("ListQueued")),

    EditQueued: ({ queuedId, content, speakerEntityId, expectedRowVersion, draft }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const { queued, queue } = yield* writer.EditQueued({
          userId: id,
          queuedId,
          content,
          speakerEntityId,
          ...(draft === undefined ? {} : { draft }),
          expectedRowVersion
        })
        hub.publish(queued.chatId, { _tag: "Queue", queue })
        return queued
      }).pipe(internal("EditQueued")),

    WithdrawQueued: ({ queuedId, expectedRowVersion }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const { queued, queue } = yield* writer.WithdrawQueued({ userId: id, queuedId, expectedRowVersion })
        hub.publish(queued.chatId, { _tag: "Queue", queue })
        return queued
      }).pipe(internal("WithdrawQueued"))
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
  return handlers
})
