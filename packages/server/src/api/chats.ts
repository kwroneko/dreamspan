import { savedStageJavaScript, type StageJavaScript, unresolvedStageJavaScript } from "../agent/javaScript.ts"
import { compatiblePlan } from "../agent/stageResume.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { extractSplitPrep } from "../agent/splitTurn.ts"
import {
  attachedMediaIdsIn,
  isStageBoundary,
  scopedToolCallIdsIn,
  sliceTranscriptStages,
  stageBoundaryMessage
} from "../agent/workflowEngine.ts"
import { planWorkflowStages, type WorkflowStagePlan } from "@dreamspan/shared/workflowResolution.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import { stageRecord, withRunJs } from "../agent/javascript/frozenTools.ts"
import { countSteps, stepsOf } from "../agent/steps.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { CustomCssCopies } from "./customCssCopies.ts"
import { Notices } from "../chat/Notices.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { EffectUndoRefused } from "@dreamspan/shared/errors.ts"
import { GenerationFailed } from "../chat/Generator.ts"
import { autoConfigurationStamp } from "../chat/autoConfiguration.ts"
import { OperationCall } from "../agent/operations.ts"
// Chat RPC handlers (@dreamspan/shared/chatApi.ts). Every handler acts as the authenticated user;
// storage enforces ownership, so another user's ids are NotFound. Each change is published
// to the chat's subscribers, from every tab of the user, after it's committed.
import {
  editableThinking,
  originalReply,
  type ReplySections,
  sectionsWithThinking,
  thinkingInSections
} from "@dreamspan/shared/replySections.ts"
import { type AppApi, CurrentUser } from "@dreamspan/shared/api.ts"
import { BinItem } from "@dreamspan/shared/bin.ts"
import {
  Fork,
  PathEntry,
  type ChatId,
  type EntityId,
  type ForkId,
  type NewVersion,
  type SlotId,
  type Version
} from "@dreamspan/shared/chat.ts"
import { BranchSwitch, GenerationUnavailable, messageDraftKey, NotContinuable } from "@dreamspan/shared/chatApi.ts"
import { TextTooLong } from "@dreamspan/shared/composerApi.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { EditRefused } from "@dreamspan/shared/editorApi.ts"
import { renamedTitle } from "@dreamspan/shared/chatName.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { DraftHistoryPolicy } from "@dreamspan/shared/drafts.ts"
import { hasMacroMarker } from "@dreamspan/shared/macros/expand.ts"
import { foldState, swappedCard } from "@dreamspan/shared/state.ts"
import { Effect, Option, Stream } from "effect"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
import { shownModel } from "../chat/shownModel.ts"
import { ChatHub } from "../chat/ChatHub.ts"
import { Generator } from "../chat/Generator.ts"
import { Generations } from "../chat/Generations.ts"
import { SidecarRunner } from "../chat/SidecarRunner.ts"
import { Reader, Writer } from "../db/Database.ts"
import { rewriteText } from "../chat/rewrites.ts"
import { DraftTooLarge } from "../db/ops.ts"
import { makeAttachmentSend } from "../files/sendAttachments.ts"
import { notifyWorkshopDeletions } from "./bin.ts"
import { internal, toServerError } from "./internal.ts"

const userText = (
  content: string,
  origin: NewVersion["origin"],
  speakerEntityId: EntityId | null,
  sourceVersionId?: NewVersion["sourceVersionId"]
) => ({
  speakerEntityId,
  writer: "human" as const,
  content,
  status: "complete" as const,
  macroMode: "verbatim" as const,
  origin,
  ...(sourceVersionId ? { sourceVersionId } : {})
})

const generating = {
  speakerEntityId: null,
  writer: "model" as const,
  content: "",
  status: "generating" as const,
  macroMode: "verbatim" as const,
  origin: "generated" as const
}

/** What an edit's Save does to the version's thinking (`thinkingChange` in the handlers). */
type ThinkingChange =
  | { readonly _tag: "Kept" }
  | { readonly _tag: "Reasoning"; readonly text: string }
  /** The reply sections it has from now on; null: none. */
  | { readonly _tag: "Sections"; readonly sections: ReplySections | null }
const KEPT: ThinkingChange = { _tag: "Kept" }

/** Keep the existing script record (it has no per-field breakdown) and add newly recorded scripts once. */
const extendScriptRecord = <T>(previous: ReadonlyArray<T>, next: ReadonlyArray<T>) => {
  const recorded = new Set(previous.map((item) => JSON.stringify(item)))
  return [
    ...previous,
    ...next.filter((item) => {
      const key = JSON.stringify(item)
      if (recorded.has(key)) return false
      recorded.add(key)
      return true
    })
  ]
}

export const makeChatHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const files = yield* WorkshopFiles
  const sendAttachments = yield* makeAttachmentSend
  const notices = yield* Notices
  const cssCopies = yield* CustomCssCopies
  const hub = yield* ChatHub
  const warmth = yield* CacheWarmth
  const generations = yield* Generations
  const generator = yield* Generator
  const sidecars = yield* Effect.serviceOption(SidecarRunner)

  const userId = Effect.map(CurrentUser, (user) => user.id)

  const unavailable = new GenerationUnavailable({
    message: "This server has nothing to generate with."
  })
  const needGenerator = Option.isSome(generator) ? Effect.void : Effect.fail(unavailable)

  /**
   * Whom a new model version of a message speaks as when the one it replaces names no one
   * (older text written before versions kept their speaker): another version's speaker, else
   * the first version's, else, on the user's side, the first card the user plays there, so
   * a version of the user's own turn is never written as a character (DESIGN §3.1).
   */
  const speakerOf = (user: UserId, chatId: ChatId, entry: PathEntry) =>
    Effect.gen(function* () {
      const versions = yield* reader.ListVersions({
        userId: user,
        slotId: entry.slotId,
        forkId: entry.shownForkId ?? null
      })
      const named = versions.find((v) => v.speakerEntityId !== null)?.speakerEntityId ?? entry.firstSpeakerEntityId
      if (named !== null || entry.side !== "user") return named
      const state = foldState(
        yield* reader.StateEventsAt({
          userId: user,
          chatId,
          slotId: entry.slotId,
          reply: true,
          forkId: entry.shownForkId ?? null
        })
      )
      return (state.playedByMe[0] as EntityId | undefined) ?? null
    })

  const speakerNow = (user: UserId, chatId: ChatId, entry: PathEntry, speaker: EntityId | null) =>
    Effect.map(
      reader.StateEventsAt({
        userId: user,
        chatId,
        slotId: entry.slotId,
        reply: true,
        forkId: entry.shownForkId ?? null
      }),
      (events) => swappedCard(events, speaker) as EntityId | null
    )

  /**
   * A slot as it is now in a fork (null: the fork through it), published to its chat. Tabs
   * showing another fork read it again as theirs shows it (`PathEntry.shownForkId`).
   */
  // A fork a write returns shows its last message as the branch list does (greeting macros replaced).
  // Only a tip with a macro in it can read differently, so an ordinary fork costs no read.
  const withShownTip = (user: UserId, fork: Fork) =>
    !hasMacroMarker(fork.tipExcerpt)
      ? Effect.succeed(fork)
      : reader.ListForks({ userId: user, chatId: fork.chatId }).pipe(
          Effect.map((list) => {
            const listed = list.find((f) => f.id === fork.id)
            return listed === undefined ? fork : new Fork({ ...fork, tipExcerpt: listed.tipExcerpt })
          }),
          Effect.catch(() => Effect.succeed(fork))
        )
  const publishSlot = (user: UserId, slotId: SlotId, forkId: ForkId | null = null) =>
    Effect.map(reader.GetSlot({ userId: user, slotId, forkId }), ({ chatId, entry }) => {
      hub.publish(chatId, { _tag: "Slot", entry })
      return entry
    })

  const publishChat = (user: UserId, chatId: ChatId) =>
    Effect.map(reader.GetChat({ userId: user, chatId }), (chat) => {
      hub.publish(chatId, { _tag: "Chat", chat })
      return chat
    })

  /** Stops the chat's generations and sidecars whose versions went to the bin. */
  const stopDeleted = (user: UserId, chatId: ChatId) =>
    Effect.gen(function* () {
      const running = generations.runningIn(chatId)
      const sidecarVersions = Option.isSome(sidecars) ? sidecars.value.liveIn(chatId).map((s) => s.versionId) : []
      const all = [...new Set([...running, ...sidecarVersions])]
      const live = new Set(all.length === 0 ? [] : yield* reader.LiveVersions({ userId: user, versionIds: all }))
      yield* Effect.forEach(running, (versionId) =>
        live.has(versionId) ? Effect.void : Effect.ignore(generations.stop(user, versionId))
      )
      if (Option.isSome(sidecars)) {
        yield* Effect.forEach(sidecarVersions, (versionId) =>
          live.has(versionId) ? Effect.void : Effect.ignore(sidecars.value.stop(user, versionId))
        )
      }
    })

  /**
   * After a delete within a chat: reload, the leaf may have moved, and generations under
   * what went are stopped. Delete handlers are uninterruptible, so a caller going away
   * can't skip this.
   */
  const afterDelete = (user: UserId, chatId: ChatId) =>
    Effect.gen(function* () {
      hub.publish(chatId, { _tag: "Reload" })
      // Any delete can evict an older shared dependency from the user's bin.
      yield* warmth.refreshUser(user)
      yield* stopDeleted(user, chatId)
      yield* publishChat(user, chatId).pipe(Effect.catchTag("NotFound", () => Effect.void))
    })

  /**
   * A message or a reply under `parentSlotId`, posted or queued behind a reply still
   * being written (DESIGN §2.2). A posted reply starts generating.
   */
  const sendOrQueue = (
    user: UserId,
    params: {
      readonly chatId: ChatId
      readonly forkId: ForkId | null
      readonly parentSlotId: SlotId | null
      readonly branch: boolean
      readonly kind: "message" | "generate"
      readonly imageDraftIds?: readonly string[]
      readonly images?: import("@dreamspan/shared/chat.ts").MessageImages
      readonly library?: import("@dreamspan/shared/chat.ts").MessageLibrary
      readonly content: string
      readonly speakerEntityId: EntityId | null
      readonly replySpeakerEntityId: EntityId | null
      /** A message that posts without a reply (every character muted, DESIGN §3.5). */
      readonly noReply?: boolean
      readonly direction: string | null
      /** Who replies after its reply, in turn (DESIGN §2.3). */
      readonly round?: ReadonlyArray<EntityId> | undefined
      /** The reply's speaker and the round's are Auto's picks, which the decision model may change. */
      readonly autoPick?: boolean | undefined
      readonly composer: { readonly draftId: string; readonly session: number } | undefined
      readonly outputLimit?: number | undefined
      readonly immediate?: boolean | undefined
      /** An Auto turn and the token it presents (null: the run's first), db/autoGuard.ts. */
      readonly auto?: { readonly token: string | null } | undefined
    }
  ) =>
    Effect.gen(function* () {
      const began = performance.now()
      const { composer, round, autoPick, outputLimit, immediate, auto, ...send } = params
      // What the user sends goes through the scripts first, as ST's sendMessageAsUser.
      const written =
        params.kind === "message"
          ? yield* rewriteText(reader, {
              userId: user,
              chatId: params.chatId,
              forkId: params.forkId,
              at: { leafSlotId: params.parentSlotId, speakerEntityId: params.speakerEntityId },
              edit: false,
              content: params.content
            })
          : { content: params.content }
      const wasPending =
        params.kind === "message" && params.noReply === true
          ? yield* reader.GetChat({ userId: user, chatId: params.chatId }).pipe(
              Effect.map((chat) => chat.status === "pending"),
              Effect.catchTag("NotFound", () => Effect.succeed(false))
            )
          : false
      const prepared = performance.now()
      const outcome = yield* sendAttachments(user, params, (attachments) =>
        writer.SendOrQueue({
          userId: user,
          ...send,
          ...attachments,
          ...(immediate || outputLimit !== undefined || auto !== undefined ? { immediate: true } : {}),
          ...(auto === undefined || params.kind !== "generate"
            ? {}
            : { auto, autoConfiguration: autoConfigurationStamp() }),
          content: written.content,
          ...(written.rewrite ? { rewrite: written.rewrite } : {}),
          ...(round === undefined || round.length === 0 ? {} : { round }),
          ...(autoPick === true ? { autoPick } : {}),
          // The composer draft the text was taken from (DESIGN §6.2).
          commitDraft: composer === undefined ? null : { draftId: composer.draftId, session: composer.session }
        })
      )
      const writtenAt = performance.now()
      const timingMs = (startedAt: number) => ({
        prepare: Math.round(prepared - began),
        write: Math.round(writtenAt - prepared),
        start: Math.round(startedAt - writtenAt),
        publish: Math.round(performance.now() - startedAt)
      })
      if (outcome._tag === "Queued") {
        hub.publish(params.chatId, { _tag: "Queue", queue: outcome.queue })
        return {
          _tag: "Queued" as const,
          timingMs: timingMs(writtenAt),
          queued: outcome.queued,
          queue: outcome.queue,
          draft: outcome.draft,
          recovered: outcome.recovered
        }
      }
      const { result } = outcome
      // Its sender asks for the reply next: the estimate waits for it, off its path.
      if (params.kind === "message" && !params.noReply) warmth.expectReply(params.chatId)
      if (params.kind === "generate") {
        const operation = yield* OperationCall
        const proof = (
          operation?.expected as
            | {
                proof?: {
                  chat?: {
                    model?: {
                      connection: import("@dreamspan/shared/providers.ts").ConnectionId
                      model: import("@dreamspan/shared/providers.ts").ModelId
                    }
                  }
                }
              }
            | undefined
        )?.proof?.chat
        yield* generations.start({
          userId: user,
          chatId: params.chatId,
          slotId: result.slotId,
          versionId: result.version.id,
          ...(outputLimit === undefined ? {} : { outputBudget: { remaining: outputLimit } }),
          ...(outcome.auto ? { autoGuard: outcome.auto.token } : {}),
          ...(proof?.model ? { model: proof.model } : {}),
          ...(operation ? { replyOnly: true } : {}),
          forkId: result.forkId
        })
      }
      const startedAt = performance.now()
      // As the fork it was posted in shows it: naming it saves finding the fork through the slot.
      const entry = yield* publishSlot(user, result.slotId, result.forkId)
      if (wasPending) {
        // Committing a pending chat without a reply still uses its cards' live greetings:
        // checkpoint their active drafts now (ARCHITECTURE §14.2a).
        const events = yield* reader.StateEventsAt({
          userId: user,
          chatId: params.chatId,
          slotId: result.slotId,
          forkId: result.forkId,
          displayEnd: true
        })
        const participants = [...new Set(foldState(events).participants)]
        const used = yield* Effect.forEach(participants, (entityId) =>
          reader.GetCardForChat({ userId: user, entityId: entityId as EntityId }).pipe(
            Effect.flatMap((card) =>
              card.refId === undefined
                ? Effect.succeed(null)
                : reader.GetRef({ userId: user, refId: card.refId }).pipe(
                    Effect.map(({ ref }) => ({
                      entity: entityId as string,
                      ref: ref.id as string,
                      revision: ref.headRevisionId as string
                    }))
                  )
            ),
            Effect.catchTag("NotFound", () => Effect.succeed(null))
          )
        ).pipe(Effect.map((entries) => entries.filter((item) => item !== null)))
        if (used.length > 0) {
          const { cut } = yield* writer.CheckpointLiveText({
            userId: user,
            chatId: params.chatId,
            forkId: result.forkId,
            slotId: result.slotId,
            versionId: result.version.id,
            leafSlotId: result.slotId,
            message: entry.depth + 1,
            used
          })
          if (cut > 0) hub.publish(params.chatId, { _tag: "State" })
        }
      }
      hub.publish(params.chatId, { _tag: "Chat", chat: result.chat })
      // The rest of the round waits behind the reply just posted.
      if (outcome.queue !== undefined) hub.publish(params.chatId, { _tag: "Queue", queue: outcome.queue })
      return {
        _tag: "Posted" as const,
        timingMs: timingMs(startedAt),
        entry,
        chat: result.chat,
        draft: result.draft,
        recovered: result.recovered,
        ...(outcome.auto === undefined ? {} : { auto: outcome.auto })
      }
    })

  /** An edit's text through the scripts that run on edits, at the version it edits. */
  const editRewrite = (
    user: UserId,
    slotId: SlotId,
    forkId: ForkId | null | undefined,
    source: Version,
    content: string | undefined,
    /** Thinking typed in the edit: the reasoning scripts that run on edits rewrite it too. */
    thinking: ThinkingChange = KEPT
  ) =>
    Effect.gen(function* () {
      const { chatId } = yield* reader.GetSlot({ userId: user, slotId, forkId: forkId ?? null })
      const written = yield* rewriteText(reader, {
        userId: user,
        chatId,
        forkId,
        at: { slotId, versionId: source.id },
        edit: true,
        content: content ?? source.content,
        keepContent: content === undefined,
        ...(thinking._tag === "Reasoning" && thinking.text ? { reasoning: thinking.text } : {}),
        ...(thinking._tag === "Sections" && thinking.sections ? { sections: thinking.sections } : {})
      })
      if (content !== undefined || !source.rewrite) return written
      const raw = yield* reader.RawVersionText({ userId: user, versionId: source.id })
      return {
        ...written,
        rewrite: {
          applied: extendScriptRecord(source.rewrite.applied, written.rewrite?.applied ?? []),
          failed: extendScriptRecord(source.rewrite.failed, written.rewrite?.failed ?? []),
          raw: raw.content,
          rawReasoning: thinking._tag === "Reasoning" ? (written.rewrite?.rawReasoning ?? null) : raw.reasoning,
          rawSections: thinking._tag === "Sections" ? (written.rewrite?.rawSections ?? null) : raw.sections
        }
      }
    })

  /**
   * The thinking an edit's Save sets, from the field's text (`reasoning`; absent: not sent): the
   * version's reasoning, or without reasoning its reply sections (`thinkingInSections`), as the
   * field showed them. Text that reads as the version's thinking changes nothing.
   */
  const thinkingChange = (
    version: { readonly reasoning?: string | undefined; readonly replySections?: ReplySections | undefined },
    reasoning: string | undefined
  ): ThinkingChange => {
    if (reasoning === undefined || reasoning === editableThinking(version)) return KEPT
    return thinkingInSections(version)
      ? { _tag: "Sections", sections: sectionsWithThinking(version.replySections!, reasoning) }
      : { _tag: "Reasoning", text: reasoning }
  }

  const handlers = {
    ListChatSummaries: ({ chatIds }) =>
      Effect.flatMap(userId, (id) => reader.ChatSummaries({ userId: id, chatIds })).pipe(internal("ListChatSummaries")),
    ListChats: ({ limit, before, entityId, search }) =>
      Effect.flatMap(userId, (id) =>
        reader.ListChats({
          userId: id,
          limit,
          before,
          ...(entityId ? { entityId } : {}),
          ...(search ? { search } : {})
        })
      ).pipe(internal("ListChats")),

    CreateChat: ({ title }) =>
      Effect.flatMap(userId, (id) =>
        writer.CreateChat({
          userId: id,
          kind: "rp",
          status: "active",
          title: title.trim(),
          participants: [],
          greeting: null
        })
      ).pipe(
        // No participants or greeting, so nothing it names can be missing.
        Effect.catchTag("NotFound", toServerError("CreateChat")),
        internal("CreateChat")
      ),

    RenameChat: ({ chatId, name, from }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const [chat] = yield* writer.RenameChats({ userId: id, chats: [{ chatId, from: from ?? null }], name })
        if (chat === undefined) {
          // Left undone, its title no longer `from`: done already if it has the name (a retry of
          // one applied), else another rename came first, which stays (rev-dd4a #4).
          const current = yield* reader.GetChat({ userId: id, chatId })
          if (current.title === renamedTitle(current.title, name)) return current
          return yield* new EditRefused({ message: "The chat was renamed meanwhile." })
        }
        hub.publish(chatId, { _tag: "Chat", chat })
        return chat
      }).pipe(internal("RenameChat")),

    GetChat: ({ chatId }) =>
      Effect.flatMap(userId, (id) => reader.GetChat({ userId: id, chatId })).pipe(internal("GetChat")),

    ReadPath: ({ chatId, forkId, leafSlotId, range, limit }) =>
      Effect.flatMap(userId, (id) =>
        reader.ReadPath({ userId: id, chatId, forkId: forkId ?? null, leafSlotId, range, limit })
      ).pipe(internal("ReadPath")),

    ListVersions: ({ slotId, forkId }) =>
      Effect.flatMap(userId, (id) => reader.ListVersions({ userId: id, slotId, forkId: forkId ?? null })).pipe(
        internal("ListVersions")
      ),

    SendMessage: ({
      chatId,
      forkId,
      parentSlotId,
      branch,
      content,
      speakerEntityId,
      replySpeakerEntityId,
      images,
      imageDraftIds,
      library,
      reply,
      round,
      autoPick,
      composer
    }) =>
      Effect.flatMap(userId, (id) =>
        sendOrQueue(id, {
          chatId,
          forkId: forkId ?? null,
          parentSlotId,
          branch,
          kind: "message",
          ...(images === undefined ? {} : { images }),
          ...(imageDraftIds === undefined ? {} : { imageDraftIds }),
          ...(library === undefined || library.length === 0 ? {} : { library }),
          content,
          speakerEntityId: speakerEntityId ?? null,
          replySpeakerEntityId: replySpeakerEntityId ?? null,
          ...(reply === false ? { noReply: true } : {}),
          direction: null,
          round,
          autoPick,
          composer
        })
      ).pipe(
        // Only an Auto turn can be refused as one, and a message is never one.
        Effect.catchTag("AutoRefused", (refused) => Effect.die(refused)),
        internal("SendMessage")
      ),

    // Once the version is written, its generation starts even if the caller has gone:
    // otherwise it would stay `generating` with nothing behind it.
    Generate: ({
      chatId,
      forkId,
      parentSlotId,
      branch,
      speakerEntityId,
      direction,
      round,
      autoPick,
      composer,
      outputLimit,
      immediate,
      auto
    }) =>
      Effect.gen(function* () {
        yield* needGenerator
        const id = yield* userId
        return yield* sendOrQueue(id, {
          chatId,
          forkId: forkId ?? null,
          parentSlotId,
          branch,
          kind: "generate",
          content: "",
          speakerEntityId: speakerEntityId ?? null,
          replySpeakerEntityId: null,
          direction: direction ?? null,
          round,
          autoPick,
          composer,
          outputLimit,
          immediate,
          auto
        })
      }).pipe(Effect.uninterruptible, internal("Generate")),

    // The fork's stopped round goes on (DESIGN §2.3); its next reply starts as a queued one does.
    Round: ({ chatId, forkId, action }) =>
      Effect.gen(function* () {
        if (action === "continue") yield* needGenerator
        const id = yield* userId
        const outcome = yield* (action === "continue" ? writer.ContinueRound : writer.EndRound)({
          userId: id,
          chatId,
          forkId
        })
        yield* generations.continueQueue(id, outcome)
        return outcome.queue
      }).pipe(Effect.uninterruptible, internal("Round")),

    Regenerate: ({ slotId, forkId, expectedRowVersion, model: named, direction, autoRevert, excludeRoutes }) =>
      Effect.gen(function* () {
        yield* needGenerator
        const actor = yield* CurrentUser
        const id = actor.id
        // A swipe keeps the speaker and the direction of the version it replaces (DESIGN §2.2,
        // guidance on swipes), unless a direction is given now: an empty one is none.
        const { chatId, entry: before } = yield* reader.GetSlot({ userId: id, slotId, forkId: forkId ?? null })
        // "Regenerate with…" names a model; otherwise it's the one the composer shows here.
        const model = named ?? (yield* shownModel(reader, { userId: id, chatId, slotId, forkId: forkId ?? null }))
        if (!model && Option.isSome(generator) && generator.value.requiresModel === true)
          return yield* new GenerationUnavailable({ message: "No model is chosen for this chat. Choose one first." })
        const guidance = direction ?? before.version.direction
        const newVersion = {
          userId: id,
          slotId,
          forkId: forkId ?? null,
          version: {
            ...generating,
            ...(before.version.images === undefined ? {} : { images: before.version.images }),
            speakerEntityId: yield* speakerNow(
              id,
              chatId,
              before,
              before.version.speakerEntityId ?? (yield* speakerOf(id, chatId, before))
            ),
            ...(guidance?.trim() ? { direction: guidance } : {})
          } satisfies NewVersion,
          expectedRowVersion,
          ...(model ? { model } : {})
        }
        const fileEffects =
          autoRevert === undefined
            ? []
            : (yield* files.inspectSwipeFiles(
                actor,
                yield* reader.VersionEffects({ userId: id, versionId: autoRevert })
              )).filter(
                (effect) =>
                  effect.kind.startsWith("file.") &&
                  effect.undo !== null &&
                  effect.undoneAt === null &&
                  !effect.reversion?.of.every((field) => effect.reversion!.fields.includes(field))
              )
        if (fileEffects.some((effect) => !effect.swipe?.clean))
          return yield* new EffectUndoRefused({ message: "A file changed since this reply. Try the swipe again." })
        const added =
          autoRevert === undefined
            ? { ...(yield* writer.AddSelectedVersion(newVersion)), reverted: 0 }
            : yield* writer.RegenerateWorkshop({
                ...newVersion,
                sourceVersionId: autoRevert,
                fileKeys: fileEffects.map(({ rolloutId, toolCallId, seq }) => ({ rolloutId, toolCallId, seq }))
              })
        const prepare = added.reverted
          ? files.revertSwipeFiles(actor, added.version.id, fileEffects).pipe(
              Effect.mapError(
                () =>
                  new GenerationFailed({
                    class: "server",
                    message: "The previous swipe’s file changes could not be reverted."
                  })
              ),
              Effect.tap(() =>
                Effect.sync(() => {
                  hub.publish(added.chatId, {
                    _tag: "WorkshopSwipe",
                    message:
                      "Reverted the previous swipe’s changes for this retry. They’re still available on that swipe."
                  })
                  notices.publish(id, { _tag: "LibraryChanged" })
                })
              )
            )
          : undefined
        yield* generations.start({
          userId: id,
          chatId: added.chatId,
          slotId,
          versionId: added.version.id,
          forkId: added.forkId,
          ...(prepare ? { workshopSwipe: prepare } : {}),
          ...(model ? { model } : {}),
          ...(excludeRoutes?.length ? { excludeRoutes } : {})
        })
        const { entry } = yield* reader.GetSlot({ userId: id, slotId, forkId: added.forkId })
        hub.publish(added.chatId, { _tag: "Slot", entry })
        return entry
      }).pipe(Effect.uninterruptible, internal("Regenerate")),

    // Continue (ST's, DESIGN §7.5): a new version that starts as the text continued and
    // streams on from its end, the old version left as it was. Whoever wrote the version
    // continued (an edit is the user's), the new one is the model's. The slot is published before
    // the generation starts, so every tab has the starting text before the first delta.
    ContinueVersion: ({ versionId, forkId, expectedRowVersion, direction }) =>
      Effect.gen(function* () {
        yield* needGenerator
        const id = yield* userId
        const source = yield* reader.GetVersion({ userId: id, versionId })
        const refuse = (message: string) => Effect.fail(new NotContinuable({ versionId, message }))
        if (source.status === "generating") return yield* refuse("It's still being written.")
        if (originalReply(source.content, source.replySections).trim() === "")
          return yield* refuse("It has no text to continue.")
        const { chatId, entry: before } = yield* reader.GetSlot({
          userId: id,
          slotId: source.slotId,
          forkId: forkId ?? null
        })
        // The model the composer shows here, one chosen after the version stopped included.
        const model = yield* shownModel(reader, {
          userId: id,
          chatId,
          slotId: source.slotId,
          forkId: forkId ?? null
        })
        if (!model && Option.isSome(generator) && generator.value.requiresModel === true)
          return yield* refuse("No model is chosen for this chat. Choose one first.")
        const added = yield* writer.AddSelectedVersion({
          userId: id,
          slotId: source.slotId,
          forkId: forkId ?? null,
          ...(model ? { model } : {}),
          version: {
            ...generating,
            content: source.content,
            speakerEntityId: yield* speakerNow(id, chatId, before, source.speakerEntityId),
            sourceVersionId: source.id,
            ...(direction?.trim() ? { direction } : {}),
            ...(source.reasoning ? { reasoning: source.reasoning } : {}),
            ...(source.replySections ? { replySections: source.replySections } : {})
          },
          expectedRowVersion
        })
        const entry = yield* publishSlot(id, source.slotId, added.forkId)
        yield* generations.start({
          userId: id,
          chatId: added.chatId,
          slotId: source.slotId,
          versionId: added.version.id,
          forkId: added.forkId,
          ...(model ? { model } : {}),
          initial: {
            text: added.version.content,
            reasoning: added.version.reasoning ?? "",
            ...(added.version.replySections ? { sections: added.version.replySections } : {})
          }
        })
        return entry
      }).pipe(Effect.uninterruptible, internal("ContinueVersion")),

    StopGeneration: ({ versionId }) =>
      Effect.flatMap(userId, (id) =>
        generations.stop(id, versionId).pipe(
          // A Stop that loses the race with the natural finish (or comes twice) gets the
          // version as saved, as long as it's the user's and done.
          Effect.catchTag("NotFound", (notFound) =>
            reader
              .GetVersion({ userId: id, versionId })
              .pipe(
                Effect.flatMap((version) =>
                  version.status === "generating" ? Effect.fail(notFound) : Effect.succeed(version)
                )
              )
          ),
          internal("StopGeneration")
        )
      ),

    // Selecting a finished version lets what was queued behind the slot post (DESIGN §2.2).
    SelectVersion: ({ slotId, versionId, forkId, expectedVersionId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const outcome = yield* writer.SelectAndDrain({
          userId: id,
          slotId,
          versionId,
          forkId: forkId ?? null,
          expectedVersionId
        })
        // The queue event first, in commit order (Generations.continueQueue).
        yield* generations.continueQueue(id, outcome)
        return yield* publishSlot(id, slotId, forkId ?? null)
      }).pipe(Effect.uninterruptible, internal("SelectVersion")),

    // Starring and hiding a version change only the picker and the arrows, never the context.
    // They're the fork's (spec/FORK-INDEPENDENCE-DELTA.md §2.2): tabs on another fork leave the event.
    SetVersionFlags: ({ versionId, forkId, starred, hidden }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const {
          chatId,
          forkId: fork,
          version
        } = yield* writer.SetVersionFlags({
          userId: id,
          versionId,
          forkId: forkId ?? null,
          ...(starred === undefined ? {} : { starred }),
          ...(hidden === undefined ? {} : { hidden })
        })
        hub.publish(chatId, { _tag: "Version", version, forkId: fork })
        return version
      }).pipe(Effect.uninterruptible, internal("SetVersionFlags")),

    // Hiding is an edit (DESIGN §8): it changes what's sent next and starts nothing. The
    // slot's event also has the cache estimate read again (CacheWarmth listens).
    SetMessageHidden: ({ slotId, forkId, hidden }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* writer.SetSlotHidden({ userId: id, slotId, forkId: forkId ?? null, hidden })
        return yield* publishSlot(id, slotId, forkId ?? null)
      }).pipe(Effect.uninterruptible, internal("SetMessageHidden")),

    // Taking an image out is an edit too: it changes what's sent next and starts nothing.
    SetImageExcluded: ({ versionId, mediaId, forkId, excluded }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const written = yield* writer.SetImageExcluded({
          userId: id,
          versionId,
          mediaId,
          forkId: forkId ?? null,
          excluded
        })
        return yield* publishSlot(id, written.slotId, written.forkId)
      }).pipe(Effect.uninterruptible, internal("SetImageExcluded")),

    // An edit or a version the user writes is still the message's speaker's, as a swipe is:
    // an edit its source's, a written version the one shown's.
    // Its thinking is the source's unless the edit changed it: plain text either way, since a
    // version keeps no provider signature (signed blocks stay in the source's run transcript).
    EditVersion: ({
      images,
      slotId,
      forkId,
      sourceVersionId,
      content,
      blockEdits,
      reasoning,
      expectedRowVersion,
      draft,
      reasoningDraft
    }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const source = yield* reader.GetVersion({ userId: id, versionId: sourceVersionId })
        // An edit goes through the scripts that run on edits (ST's updateMessage), its thinking too.
        const change = thinkingChange(source, reasoning)
        const written = yield* editRewrite(id, slotId, forkId, source, content, change)
        const version = userText(written.content, "edited", source.speakerEntityId, sourceVersionId)
        const attachments = images ?? (content === undefined ? source.images : undefined)
        // The thinking goes with the text unless the edit changed it, its sections too (ST keeps
        // the reasoning block of an edited message).
        const thinking = change._tag === "Reasoning" ? (written.reasoning ?? change.text) : source.reasoning
        const sections =
          change._tag === "Sections" ? change.sections && (written.sections ?? change.sections) : source.replySections
        const added = yield* writer.AddSelectedVersion({
          userId: id,
          slotId,
          forkId: forkId ?? null,
          version: {
            ...version,
            ...(attachments === undefined ? {} : { images: attachments }),
            ...(thinking ? { reasoning: thinking } : {}),
            ...(sections?.sections.length ? { replySections: sections } : {}),
            ...(written.rewrite ? { rewrite: written.rewrite } : {})
          },
          expectedRowVersion,
          ...(blockEdits === undefined ? {} : { blockEdits }),
          ...(content === undefined ? { cloneWorkshop: true } : {}),
          commitDraft: draft ?? null,
          commitReasoningDraft: reasoningDraft
            ? { ...reasoningDraft, text: reasoning ?? editableThinking(source) }
            : null
        })
        return yield* publishSlot(id, slotId, added.forkId)
      }).pipe(internal("EditVersion")),

    // A wrong parse undone: the reply's text as it came, as an edit of it (model output stays frozen).
    ShowSectionsAsText: ({ versionId, forkId, expectedRowVersion }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const source = yield* reader.GetVersion({ userId: id, versionId })
        if (!source.replySections || source.status === "generating")
          return yield* new NotFound({ entity: "reply sections", id: versionId })
        const added = yield* writer.AddSelectedVersion({
          userId: id,
          slotId: source.slotId,
          forkId: forkId ?? null,
          version: {
            ...userText(
              originalReply(source.content, source.replySections),
              "edited",
              source.speakerEntityId,
              source.id
            ),
            ...(source.images ? { images: source.images } : {}),
            ...(source.reasoning ? { reasoning: source.reasoning } : {})
          },
          expectedRowVersion,
          commitDraft: null
        })
        return yield* publishSlot(id, source.slotId, added.forkId)
      }).pipe(internal("ShowSectionsAsText")),

    WriteVersion: ({ images, slotId, forkId, content, expectedRowVersion, draft }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const { entry } = yield* reader.GetSlot({ userId: id, slotId, forkId: forkId ?? null })
        const written = yield* editRewrite(id, slotId, forkId, entry.version, content)
        const version = userText(written.content, "user_written", entry.version.speakerEntityId)
        const added = yield* writer.AddSelectedVersion({
          userId: id,
          slotId,
          forkId: forkId ?? null,
          version: {
            ...version,
            images: images ?? entry.version.images ?? [],
            ...(written.rewrite ? { rewrite: written.rewrite } : {})
          },
          expectedRowVersion,
          commitDraft: draft ?? null
        })
        return yield* publishSlot(id, slotId, added.forkId)
      }).pipe(internal("WriteVersion")),

    RawVersionText: ({ versionId }) =>
      Effect.flatMap(userId, (id) => reader.RawVersionText({ userId: id, versionId })).pipe(internal("RawVersionText")),

    // The text from before the scripts, back as a new version of the slot; no script rewrites it.
    RestoreRawText: ({ slotId, forkId, versionId, expectedRowVersion }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const source = yield* reader.GetVersion({ userId: id, versionId })
        if (source.slotId !== slotId) return yield* new NotFound({ entity: "version", id: versionId })
        const raw = yield* reader.RawVersionText({ userId: id, versionId })
        if (raw.content === null && raw.reasoning === null && raw.sections === null)
          return yield* new NotFound({ entity: "original text", id: versionId })
        const sections = raw.sections ?? source.replySections
        const added = yield* writer.AddSelectedVersion({
          userId: id,
          slotId,
          forkId: forkId ?? null,
          version: {
            ...userText(raw.content ?? source.content, "edited", source.speakerEntityId, versionId),
            ...((raw.reasoning ?? source.reasoning) ? { reasoning: raw.reasoning ?? source.reasoning } : {}),
            ...(sections ? { replySections: sections } : {})
          },
          expectedRowVersion,
          commitDraft: null
        })
        return yield* publishSlot(id, slotId, added.forkId)
      }).pipe(internal("RestoreRawText")),

    VersionAmendments: ({ versionId }) =>
      Effect.flatMap(userId, (id) => reader.VersionAmendments({ userId: id, versionId })).pipe(
        internal("VersionAmendments")
      ),

    RestoreVersionAmendment: ({ versionId, amendmentId, forkId, expectedRowVersion }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const states = yield* reader.VersionAmendments({ userId: id, versionId })
        const state = states.find((state) => state.id === amendmentId)
        if (!state) return yield* new NotFound({ entity: "version amendment", id: String(amendmentId) })
        const version = yield* writer.AmendVersion({
          userId: id,
          versionId,
          forkId,
          content: state.content,
          ...(state.images === undefined ? {} : { images: state.images }),
          ...(state.reasoning === undefined ? {} : { reasoning: state.reasoning }),
          ...(state.sections === undefined ? {} : { replySections: state.sections }),
          expectedRowVersion,
          commitDraft: null
        })
        yield* publishSlot(id, version.slotId, forkId)
        return version
      }).pipe(internal("RestoreVersionAmendment")),

    MessageDraftHistory: ({ target, limit, before }) =>
      Effect.flatMap(userId, (id) =>
        reader.DraftHistory({
          userId: id,
          key: messageDraftKey(target),
          limit,
          ...(before === undefined ? {} : { before })
        })
      ).pipe(internal("MessageDraftHistory")),

    GetMessageDraft: ({ target }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const draft = yield* reader.GetDraft({ userId: id, key: messageDraftKey(target) })
        if (draft === null) return yield* new NotFound({ entity: "draft", id: messageDraftKey(target).targetId })
        return draft
      }).pipe(internal("GetMessageDraft")),

    RestoreMessageDraft: ({ target, ...restore }) =>
      Effect.flatMap(userId, (id) =>
        writer.RestoreDraftState({ userId: id, key: messageDraftKey(target), ...restore })
      ).pipe(internal("RestoreMessageDraft")),

    MessageDrafts: ({ chatId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        // Drafts are the user's own already; the chat must be too, as for every other read.
        yield* reader.GetChat({ userId: id, chatId })
        return yield* reader.ListMessageDrafts({ userId: id, chatId })
      }).pipe(internal("MessageDrafts")),

    SaveMessageDraft: ({ target, draftId, content, images, expectedRowVersion, expectedSession, observedDeletion }) =>
      Effect.flatMap(userId, (id) =>
        writer.SaveDraft({
          userId: id,
          key: messageDraftKey(target),
          draftId,
          ...(observedDeletion === undefined ? {} : { observedDeletion }),
          content,
          ...(images === undefined ? {} : { images }),
          expectedRowVersion,
          expectedSession,
          baseRevision: target._tag === "Queue" ? String(target.rowVersion) : null
        })
      ).pipe(
        Effect.catchIf(
          (error): error is DraftTooLarge => error instanceof DraftTooLarge,
          ({ length, max }) => Effect.fail(new TextTooLong({ length, max }))
        ),
        internal("SaveMessageDraft")
      ),

    QueueDraftHistory: ({ chatId, queuedId }) =>
      Effect.flatMap(userId, (id) =>
        reader.DraftHistory({
          userId: id,
          key: messageDraftKey({ _tag: "Queue", chatId, queuedId, rowVersion: 0 }),
          limit: DraftHistoryPolicy.maxEntries + 1
        })
      ).pipe(internal("QueueDraftHistory")),
    RestoreQueueDraft: ({ chatId, queuedId, ...restore }) =>
      Effect.flatMap(userId, (id) =>
        writer.RestoreDraftState({
          userId: id,
          key: messageDraftKey({ _tag: "Queue", chatId, queuedId, rowVersion: 0 }),
          ...restore
        })
      ).pipe(internal("RestoreQueueDraft")),
    DiscardMessageDraft: ({ target, draftId, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        writer.ClearDraft({
          userId: id,
          key: messageDraftKey(target),
          draftId,
          outcome: "discarded",
          expectedRowVersion
        })
      ).pipe(internal("DiscardMessageDraft")),

    // An amend another fork shows gives this fork a copy in its place: its message changed
    // here only, and tabs on other forks read it again as theirs shows it.
    AmendVersion: ({
      versionId,
      forkId,
      content,
      blockEdits,
      images,
      reasoning,
      expectedRowVersion,
      draft,
      reasoningDraft
    }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const amended = yield* reader.GetVersion({ userId: id, versionId })
        // Thinking typed differently from what it has is plain text, through the edit scripts.
        const change = thinkingChange(amended, reasoning)
        const written = yield* editRewrite(id, amended.slotId, forkId, amended, content, change)
        const version = yield* writer.AmendVersion({
          userId: id,
          versionId,
          forkId: forkId ?? null,
          content: written.content,
          ...(blockEdits === undefined ? {} : { blockEdits }),
          ...(content === undefined ? { keepContent: true } : {}),
          ...(written.rewrite ? { rewrite: written.rewrite } : {}),
          ...(images === undefined ? {} : { images }),
          ...(change._tag === "Reasoning" ? { reasoning: (written.reasoning ?? change.text) || null } : {}),
          ...(change._tag === "Sections"
            ? { replySections: change.sections && (written.sections ?? change.sections) }
            : {}),
          expectedRowVersion,
          commitDraft: draft ?? null,
          commitReasoningDraft: reasoningDraft
            ? { ...reasoningDraft, text: reasoning ?? editableThinking(amended) }
            : null
        })
        const { chatId, entry } = yield* reader.GetSlot({ userId: id, slotId: version.slotId, forkId: forkId ?? null })
        if (version.id === versionId) hub.publish(chatId, { _tag: "Version", version })
        else {
          hub.publish(chatId, { _tag: "Slot", entry })
          hub.publish(chatId, {
            _tag: "Version",
            version,
            ...(entry.shownForkId === undefined ? {} : { forkId: entry.shownForkId })
          })
        }
        return version
      }).pipe(internal("AmendVersion")),

    DeleteChat: ({ chatId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const item = yield* writer.DeleteChat({ userId: id, chatId })
        yield* notifyWorkshopDeletions(id, item.workshops)
        if (item.kind === "branch") {
          const forks = item.origin.forkIds as ReadonlyArray<ForkId>
          yield* Effect.forEach(generations.runningIn(chatId, forks), (versionId) =>
            Effect.ignore(generations.stop(id, versionId))
          )
          yield* afterDelete(id, chatId)
          return new BinItem(item)
        }
        yield* stopDeleted(id, chatId)
        // After the stopped versions, the subscriptions end.
        hub.close(chatId, { _tag: "Deleted" }, id)
        yield* warmth.refreshUser(id)
        return new BinItem(item)
      }).pipe(Effect.uninterruptible, internal("DeleteChat")),

    DeleteMessage: ({ slotId, forkId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const item = yield* writer.DeleteMessage({ userId: id, slotId, forkId: forkId ?? null })
        yield* afterDelete(id, item.origin.chatId as ChatId)
        return item
      }).pipe(Effect.uninterruptible, internal("DeleteMessage")),

    DeleteFork: ({ forkId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const item = yield* writer.DeleteFork({ userId: id, forkId })
        yield* notifyWorkshopDeletions(id, item.workshops)
        yield* afterDelete(id, item.origin.chatId as ChatId)
        return new BinItem(item)
      }).pipe(Effect.uninterruptible, internal("DeleteFork")),

    DeleteVersion: ({ versionId, forkId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const item = yield* writer.DeleteVersion({ userId: id, versionId, forkId: forkId ?? null })
        yield* afterDelete(id, item.origin.chatId as ChatId)
        return item
      }).pipe(Effect.uninterruptible, internal("DeleteVersion")),

    // Opens a fork; only one made for a line no fork followed is news to other tabs.
    SwitchBranch: ({ chatId, slotId, index, forkId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const target = yield* writer.SwitchBranch({ userId: id, chatId, slotId, index, forkId: forkId ?? null })
        return new BranchSwitch({ ...target, fork: yield* withShownTip(id, target.fork) })
      }).pipe(internal("SwitchBranch")),

    GetDisplayPrefs: () =>
      Effect.flatMap(userId, (id) => reader.GetDisplayPrefs({ userId: id })).pipe(internal("GetDisplayPrefs")),

    SetDisplayPrefs: ({ prefs }) =>
      Effect.flatMap(userId, (id) =>
        writer.SetDisplayPrefs({ userId: id, prefs }).pipe(
          Effect.tap(() => Effect.sync(() => notices.publish(id, { _tag: "DisplayPrefsChanged" }))),
          // The CSS's fonts and images are copied once typing has paused (api/customCssCopies.ts).
          Effect.tap(() => (prefs.customCss === undefined ? Effect.void : cssCopies.schedule(id)))
        )
      ).pipe(internal("SetDisplayPrefs")),

    ListBranches: ({ slotId, forkId }) =>
      Effect.flatMap(userId, (id) => reader.ListBranches({ userId: id, slotId, forkId: forkId ?? null })).pipe(
        internal("ListBranches")
      ),

    ListForks: ({ chatId }) =>
      Effect.flatMap(userId, (id) => reader.ListForks({ userId: id, chatId })).pipe(internal("ListForks")),

    PreviewForkNotes: (payload) =>
      Effect.flatMap(userId, (id) => reader.PreviewForkNotes({ userId: id, ...payload })).pipe(
        internal("PreviewForkNotes")
      ),

    CreateFork: ({ chatId, fromForkId, atSlotId, notes, name }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const made = yield* writer.CreateFork({
          userId: id,
          chatId,
          fromForkId,
          atSlotId,
          ...(notes ? { notes } : {}),
          ...(name === undefined ? {} : { name })
        })
        hub.publish(chatId, { _tag: "Chat", chat: made.chat })
        return { ...made, fork: yield* withShownTip(id, made.fork) }
      }).pipe(internal("CreateFork")),

    // The fork's first message shows its name among the alternates: subscribers get it again.
    NameFork: ({ forkId, name }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const named = yield* writer.SetForkName({ userId: id, forkId, name })
        if (named.startSlotId !== null)
          yield* publishSlot(id, named.startSlotId).pipe(Effect.catchTag("NotFound", () => Effect.void))
        return yield* withShownTip(id, named.fork)
      }).pipe(internal("NameFork")),

    PinFork: ({ forkId, pinned }) =>
      Effect.flatMap(userId, (id) =>
        Effect.flatMap(writer.SetForkPinned({ userId: id, forkId, pinned }), (fork) => withShownTip(id, fork))
      ).pipe(internal("PinFork")),

    // Through CacheWarmth, which waits while a reply runs in the chat, then works it out afresh.
    GetNextContext: ({ chatId, leafSlotId, forkId }) =>
      Effect.flatMap(userId, (id) => warmth.next(id, chatId, leafSlotId ?? null, forkId ?? null)).pipe(
        internal("GetNextContext")
      )
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
  return handlers
})

/** ChatEventsApi's handler, served by its own layer (its note). */
export const makeChatEventHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const hub = yield* ChatHub
  const warmth = yield* CacheWarmth
  const generations = yield* Generations
  const sidecars = yield* Effect.serviceOption(SidecarRunner)
  const userId = Effect.map(CurrentUser, (user) => user.id)
  return {
    SubscribeChat: ({ chatId }: { readonly chatId: ChatId }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const id = yield* userId
          const queue = yield* hub.subscribe(chatId, () => {
            const liveSidecars = Option.isSome(sidecars) ? sidecars.value.liveIn(chatId) : []
            return {
              _tag: "Hello",
              live: generations.live(chatId),
              ...(liveSidecars.length > 0 ? { liveSidecars } : {})
            }
          })
          // Checked once subscribed, so a chat deleted in between can't leave a subscription
          // its close missed. Nothing is sent before it, so nothing reaches another user.
          yield* reader.GetChat({ userId: id, chatId })
          yield* warmth.watch(id, chatId)
          return Stream.fromQueue(queue)
        }).pipe(internal("SubscribeChat"))
      )
  }
})

/** Reads and split-swipe writes served separately to keep core handler inference bounded. */
export const makeMessageVersionHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const generator = yield* Generator
  const generations = yield* Generations
  const notices = yield* Notices
  const sidecars = yield* Effect.serviceOption(SidecarRunner)
  const userId = Effect.map(CurrentUser, (user) => user.id)
  const needGenerator = Option.isSome(generator)
    ? Effect.void
    : Effect.fail(new GenerationUnavailable({ message: "Generation isn't configured on this server." }))
  const publishSlot = (id: UserId, slotId: SlotId, forkId: ForkId | null = null) =>
    Effect.gen(function* () {
      const { chatId, entry } = yield* reader.GetSlot({ userId: id, slotId, forkId })
      hub.publish(chatId, { _tag: "Slot", entry })
      return entry
    })
  const speakerNow = (user: UserId, chatId: ChatId, entry: PathEntry, speaker: EntityId | null) =>
    Effect.map(
      reader.StateEventsAt({
        userId: user,
        chatId,
        slotId: entry.slotId,
        reply: true,
        forkId: entry.shownForkId ?? null
      }),
      (events) => swappedCard(events, speaker) as EntityId | null
    )
  return {
    ReadMessageVersion: ({ chatId, forkId, versionId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const version = yield* reader.GetVersion({ userId: id, versionId })
        const slot = yield* reader.GetSlot({ userId: id, slotId: version.slotId, forkId })
        if (slot.chatId !== chatId) return yield* new NotFound({ entity: "version", id: versionId })
        return new PathEntry({ ...slot.entry, version })
      }).pipe(internal("ReadMessageVersion")),

    SplitSwipe: ({ versionId, forkId, expectedRowVersion, action: rawAction, stageId }) =>
      Effect.gen(function* () {
        const action: "rewrite_keep_upstream" | "rerun_stage" | "delete_stage" =
          rawAction === "rewrite_keep_prep" || rawAction === "rewrite_keep_upstream"
            ? "rewrite_keep_upstream"
            : rawAction === "post_sync" || rawAction === "rerun_stage"
              ? "rerun_stage"
              : "delete_stage"
        if (action !== "delete_stage") yield* needGenerator
        const id = yield* userId
        const source = yield* reader.GetVersion({ userId: id, versionId })
        if (source.status === "generating")
          return yield* new GenerationUnavailable({ message: "It's still being written." })
        const material = yield* reader.SplitSwipeMaterial({ userId: id, versionId })
        const rawSent = material.sentContext ? (JSON.parse(material.sentContext) as Record<string, unknown>) : null
        const rawPhases =
          rawSent && rawSent.phases && typeof rawSent.phases === "object" && !Array.isArray(rawSent.phases)
            ? (rawSent.phases as Record<string, Record<string, unknown>>)
            : null
        const rawStages =
          rawSent && rawSent.stages && typeof rawSent.stages === "object" && !Array.isArray(rawSent.stages)
            ? (rawSent.stages as Record<string, Record<string, unknown>>)
            : null
        const rawStageOrder =
          rawSent && Array.isArray(rawSent.stageOrder)
            ? (rawSent.stageOrder as ReadonlyArray<string>).filter((sid) => rawStages?.[sid] !== undefined)
            : rawStages
              ? Object.keys(rawStages)
              : []
        const sidecarList = material.sidecars ?? []
        if (!rawSent || (!rawPhases && !rawStages && sidecarList.length === 0))
          return yield* new NotFound({ entity: "split rollout", id: versionId })

        const snapshot = JSON.parse(material.snapshot) as {
          readonly agent?: { readonly tools?: ReadonlyArray<FrozenTool> }
          readonly workflow?: {
            readonly ref?: string
            readonly key?: string
            readonly javaScript?: StageJavaScript
            readonly stages?: ReadonlyArray<{
              readonly id: string
              readonly name: string
              readonly kind: "reply" | "stage"
              readonly blocking: boolean
              readonly after?: ReadonlyArray<string>
            }>
          }
        }
        const snapshotTools = snapshot.agent?.tools ?? []
        const transcript = material.transcript ? (JSON.parse(material.transcript) as ReadonlyArray<AgentMessage>) : []
        const usesStageBoundaries = transcript.some(isStageBoundary)
        const segments = sliceTranscriptStages(transcript)

        const parseTranscript = (json: string | null): ReadonlyArray<AgentMessage> =>
          json ? (JSON.parse(json) as ReadonlyArray<AgentMessage>) : []
        /** The background results a swipe keeps, one per stage: a later failed attempt isn't one. */
        const backgroundOf = (kept: typeof sidecarList, copies: Readonly<Record<string, string>>) =>
          kept
            .filter((sc) => sc.selected)
            .map((sc) => ({
              rolloutId: copies[sc.rolloutId]!,
              stageId: sc.stageId,
              stageName: sc.stageName,
              messages: parseTranscript(sc.transcript)
            }))
        const filterImages = (droppedMediaIds: ReadonlySet<string>) => {
          if (source.images === undefined || droppedMediaIds.size === 0) return source.images
          return source.images.filter((img) => !droppedMediaIds.has(img.mediaId))
        }

        const replyStageId =
          (rawStages ? rawStageOrder.find((sid) => rawStages[sid]?.stageKind === "reply") : undefined) ??
          snapshot.workflow?.stages?.find((s) => s.kind === "reply")?.id ??
          "reply"
        /** Stages as their run records name them: the Writer's is `""`. */
        const recordIds = (ids: Iterable<string>) => [...new Set([...ids].map((id) => (id === replyStageId ? "" : id)))]
        const replyOrderIdx = rawStageOrder.indexOf(replyStageId)
        const upstreamStageIds: ReadonlyArray<string> = rawStages
          ? replyOrderIdx >= 0
            ? rawStageOrder.slice(0, replyOrderIdx)
            : rawStageOrder.filter((sid) => rawStages[sid]?.stageKind !== "reply" && rawStages[sid]?.phase === "prep")
          : rawPhases?.prep
            ? ["prep"]
            : []
        const blockingDownstreamStageIds: ReadonlyArray<string> = rawStages
          ? replyOrderIdx >= 0
            ? rawStageOrder.slice(replyOrderIdx + 1)
            : rawStageOrder.filter((sid) => rawStages[sid]?.stageKind !== "reply" && rawStages[sid]?.phase === "post")
          : rawPhases?.post
            ? ["post"]
            : []

        const { chatId, entry: before } = yield* reader.GetSlot({
          userId: id,
          slotId: material.slotId,
          forkId: forkId ?? null
        })
        const speakerEntityId = yield* speakerNow(id, chatId, before, source.speakerEntityId)

        // A cloned child has no running fiber. Never create an unfinishable swipe.
        if (
          sidecarList.some((sc) => sc.status === "running" || sc.status === "created") ||
          (Option.isSome(sidecars) && sidecars.value.liveIn(chatId).some((sc) => sc.versionId === versionId))
        )
          return yield* new GenerationUnavailable({
            message: "Wait for the background stages to finish or stop them before changing this turn."
          })
        const saved = snapshot.workflow
        const plan = saved?.key && saved.stages ? { key: saved.key, stages: saved.stages } : undefined
        /**
         * How the new version's stages call their tools, saved with it (`sent`) and passed to its run
         * (`workflow`): what it keeps, as saved (an earlier rerun's included); what it runs again, unresolved.
         */
        const rerunJavaScript = (keeps: (stageId: string) => boolean) => {
          const sent = {
            ...(rawSent.javaScript as StageJavaScript | undefined),
            ...unresolvedStageJavaScript(plan?.stages ?? [], keeps)
          }
          const javaScript = savedStageJavaScript(saved?.javaScript, { javaScript: sent })
          return {
            sent: Object.keys(sent).length > 0 ? { javaScript: sent } : {},
            workflow: plan ? { workflow: { ...plan, ...(javaScript ? { javaScript } : {}) } } : {}
          }
        }
        if (action !== "delete_stage" && (usesStageBoundaries || saved || sidecarList.length)) {
          const binding = foldState(
            yield* reader.StateEventsAt({
              userId: id,
              chatId,
              slotId: before.slotId,
              reply: true,
              forkId: forkId ?? null
            })
          ).workflowBinding
          const current = yield* reader.ReadStoryWorkflow({
            userId: id,
            ...(binding
              ? {
                  workflowBinding: {
                    ref: binding.ref,
                    ...(binding.revision ? { revision: binding.revision as RevisionId } : {})
                  }
                }
              : {})
          })
          if (
            !plan ||
            !compatiblePlan(saved, current.workflowKey, current.workflowRef, current.doc) ||
            sidecarList.some((sc) => sc.selected && sc.workflowKey && sc.workflowKey !== current.workflowKey)
          )
            return yield* new GenerationUnavailable({
              message: "Restore the original workflow and its stages before reusing this turn’s work."
            })
        }

        // Build stage dependency edges (preferring snapshot's own workflow graph, falling back to sent stages or active branch workflow).
        const afterById = new Map<string, ReadonlyArray<string>>()
        let activePlan: WorkflowStagePlan | null = null
        const snapHasAfter = snapshot.workflow?.stages?.some((s) => Array.isArray(s.after)) ?? false
        if (snapHasAfter && snapshot.workflow?.stages) {
          for (const st of snapshot.workflow.stages) {
            afterById.set(st.id, st.after ?? [])
          }
        } else {
          const evs = yield* reader
            .StateEventsAt({ userId: id, chatId, slotId: before.slotId, reply: true, forkId: forkId ?? null })
            .pipe(Effect.orElseSucceed(() => []))
          const st = foldState(evs)
          const mainPreset = st.presetBindings[""]
          const mainModel = st.modelBindings[""]
          const wfData = yield* reader
            .ReadStoryWorkflow({
              userId: id,
              ...(st.workflowBinding
                ? {
                    workflowBinding: {
                      ref: st.workflowBinding.ref,
                      ...(st.workflowBinding.revision ? { revision: st.workflowBinding.revision as RevisionId } : {})
                    }
                  }
                : {}),
              ...(st.slotModelBindings ? { slotModelBindings: st.slotModelBindings } : {}),
              ...(st.slotPresetBindings
                ? {
                    slotPresetBindings: Object.fromEntries(
                      Object.entries(st.slotPresetBindings).map(([k, v]) => [
                        k,
                        { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
                      ])
                    )
                  }
                : {}),
              ...(st.slotToolBindings ? { slotToolBindings: st.slotToolBindings } : {}),
              mainModelBinding: mainModel ?? null,
              mainPresetBinding:
                mainPreset !== undefined
                  ? {
                      ref: mainPreset.ref ?? null,
                      ...(mainPreset.revision ? { revision: mainPreset.revision as RevisionId } : {}),
                      locked: true
                    }
                  : null
            })
            .pipe(Effect.orElseSucceed(() => null))
          if (wfData) {
            try {
              activePlan = planWorkflowStages(wfData.doc)
              for (const [sid, planned] of Object.entries(activePlan.byId)) {
                afterById.set(sid, planned.effectiveAfter)
              }
            } catch {
              // ignore invalid workflow doc
            }
          }
        }

        // Each stage's own `run_js` names its steps, as it does once they're read back.
        const stageJavaScript = savedStageJavaScript(saved?.javaScript, rawSent)
        const taggedStepsForSegments = (kept: ReadonlyArray<(typeof segments)[number]>) => {
          if (!usesStageBoundaries)
            return stepsOf(
              kept.flatMap((s) => s.messages),
              snapshotTools,
              true
            )
          const out: Array<import("@dreamspan/shared/agent.ts").RolloutStep> = []
          for (const seg of kept) {
            const phase = rawStages?.[seg.stageId]?.phase ?? seg.phase
            const position: "upstream" | "reply" | "downstream" =
              seg.kind === "reply"
                ? "reply"
                : phase === "post" || blockingDownstreamStageIds.includes(seg.stageId)
                  ? "downstream"
                  : "upstream"
            const segMsgs: ReadonlyArray<AgentMessage> = [
              stageBoundaryMessage({ stageId: seg.stageId, stageName: seg.stageName, kind: seg.kind }),
              ...seg.messages
            ]
            const stageTag = { id: seg.stageId, name: seg.stageName, kind: seg.kind, position }
            const segTools = withRunJs(snapshotTools, stageRecord(stageJavaScript, seg.stageId))
            for (const step of stepsOf(segMsgs, segTools, true)) out.push({ ...step, stage: stageTag })
          }
          return out
        }

        const hasAncestor = (stageKey: string, ancestorKey: string): boolean => {
          const visited = new Set<string>()
          const walk = (cur: string): boolean => {
            for (const dep of afterById.get(cur) ?? []) {
              if (dep === ancestorKey) return true
              if (!visited.has(dep)) {
                visited.add(dep)
                if (walk(dep)) return true
              }
            }
            return false
          }
          return walk(stageKey)
        }

        const collectDependents = (rootId: string): Set<string> => {
          const set = new Set<string>([rootId])
          for (const sid of afterById.keys()) {
            if (sid !== rootId && hasAncestor(sid, rootId)) set.add(sid)
          }
          return set
        }

        if (action === "rewrite_keep_upstream") {
          if (upstreamStageIds.length === 0) return yield* new NotFound({ entity: "split prep", id: versionId })
          const upstreamSet = new Set(upstreamStageIds)
          const keptSegments = segments.filter((s) => upstreamSet.has(s.stageId))
          const droppedSegments = segments.filter((s) => !upstreamSet.has(s.stageId))
          const keptMessages: ReadonlyArray<AgentMessage> = usesStageBoundaries
            ? keptSegments.flatMap((s) => [
                stageBoundaryMessage({ stageId: s.stageId, stageName: s.stageName, kind: s.kind }),
                ...s.messages
              ])
            : extractSplitPrep(transcript).prepMessages
          const dropCallIds = usesStageBoundaries
            ? droppedSegments.flatMap((s) => scopedToolCallIdsIn(s.stageId, s.messages))
            : [
                ...new Set([
                  ...extractSplitPrep(transcript).writeAndPostCallIds,
                  ...droppedSegments.flatMap((s) => scopedToolCallIdsIn(s.stageId, s.messages))
                ])
              ]
          const replyCascadeIds = collectDependents(replyStageId)
          const droppedSidecars = sidecarList.filter((sc) => replyCascadeIds.has(sc.stageId))
          const keptSidecars = sidecarList.filter((sc) => !replyCascadeIds.has(sc.stageId))
          const dropOriginPrefixes: Array<string> = []
          const droppedMediaIds = new Set<string>()
          for (const seg of droppedSegments) {
            for (const mediaId of attachedMediaIdsIn(seg.messages)) droppedMediaIds.add(mediaId)
          }
          for (const sc of droppedSidecars) {
            dropOriginPrefixes.push(`${sc.rolloutId}:`)
            const scMsgs = parseTranscript(sc.transcript)
            for (const mediaId of attachedMediaIdsIn(scMsgs)) droppedMediaIds.add(mediaId)
          }

          const javaScript = rerunJavaScript(
            (sid) => upstreamSet.has(sid) || keptSidecars.some((sc) => sc.stageId === sid)
          )
          const keptStages = rawStages
            ? Object.fromEntries(upstreamStageIds.flatMap((sid) => (rawStages[sid] ? [[sid, rawStages[sid]!]] : [])))
            : undefined
          const keptPhases: Record<string, Record<string, unknown>> = {}
          if (rawPhases?.prep) keptPhases.prep = rawPhases.prep
          const rootBase = (rawStages && rawStages[upstreamStageIds[0]!]) || rawPhases?.prep || rawSent
          const keptSentRoot: Record<string, unknown> = {
            ...rootBase,
            ...(keptStages ? { stages: keptStages, stageOrder: [...upstreamStageIds] } : {}),
            ...(Object.keys(keptPhases).length > 0 ? { phases: keptPhases } : {}),
            ...javaScript.sent
          }

          const model =
            (yield* shownModel(reader, {
              userId: id,
              chatId,
              slotId: material.slotId,
              forkId: forkId ?? null
            })) ??
            (material.connectionId && material.modelId
              ? { connection: material.connectionId, model: material.modelId }
              : undefined)
          if (!model && Option.isSome(generator) && generator.value.requiresModel === true)
            return yield* new GenerationUnavailable({ message: "No model is chosen for this chat. Choose one first." })

          const filteredImages = filterImages(droppedMediaIds)
          const prepStepsCount = countSteps(keptMessages)
          const prepSteps = taggedStepsForSegments(keptSegments)
          const newRolloutId = uuidv7()
          const newVersion: NewVersion = {
            ...generating,
            speakerEntityId,
            ...(filteredImages === undefined ? {} : { images: filteredImages }),
            ...(source.direction ? { direction: source.direction } : {})
          }

          const added = yield* writer.PrepareSplitSwipe({
            userId: id,
            sourceVersionId: source.id,
            forkId: forkId ?? null,
            expectedRowVersion,
            rolloutId: newRolloutId,
            completed: false,
            version: newVersion,
            ...(model ? { model } : {}),
            prepTranscript: JSON.stringify(keptMessages),
            prepSteps: prepStepsCount,
            keptSentContext: JSON.stringify(keptSentRoot),
            dropCallIds,
            dropStageIds: recordIds(
              [...afterById.keys(), ...segments.map((s) => s.stageId), replyStageId].filter(
                (sid) => !upstreamSet.has(sid) && !keptSidecars.some((sc) => sc.stageId === sid)
              )
            ),
            ...(dropOriginPrefixes.length > 0 ? { dropOriginPrefixes } : {}),
            ...(keptSidecars.length > 0 ? { keepSidecarRolloutIds: keptSidecars.map((sc) => sc.rolloutId) } : {})
          })
          if (dropCallIds.length > 0 || dropOriginPrefixes.length > 0) hub.publish(chatId, { _tag: "State" })
          const entry = yield* publishSlot(id, material.slotId, added.forkId)
          yield* generations.start({
            userId: id,
            chatId: added.chatId,
            slotId: material.slotId,
            versionId: added.version.id,
            forkId: added.forkId,
            ...(model ? { model } : {}),
            splitSwipe: {
              ...javaScript.workflow,
              mode: "rewrite_keep_upstream",
              rolloutId: newRolloutId,
              keptMessages,
              keptTools: snapshotTools,
              keptSteps: prepSteps,
              keptBackground: backgroundOf(keptSidecars, added.sidecarRolloutIds)
            }
          })
          return entry
        }

        // `rerun_stage` or `delete_stage`
        const upstreamSet = new Set<string>(upstreamStageIds)
        for (const sid of afterById.keys()) {
          if (hasAncestor(replyStageId, sid)) upstreamSet.add(sid)
        }
        const workflowDownstreamId =
          snapshot.workflow?.stages?.find((s) => s.blocking && s.id !== replyStageId && !upstreamSet.has(s.id))?.id ??
          activePlan?.downstreamWaves[0]?.[0]?.stage.id
        const targetStageId =
          stageId ??
          blockingDownstreamStageIds[0] ??
          (rawPhases?.post ? "post" : undefined) ??
          (action === "rerun_stage" ? workflowDownstreamId : sidecarList[0]?.stageId)
        if (!targetStageId) return yield* new NotFound({ entity: "stage", id: versionId })

        const isReplyTarget = targetStageId === replyStageId
        const isUpstreamTarget = upstreamSet.has(targetStageId)

        if (action === "delete_stage" && (isReplyTarget || isUpstreamTarget)) {
          return yield* new GenerationUnavailable({
            message: "Only stages downstream of Reply or background stages can be deleted with this action."
          })
        }

        // Redoing Reply or any upstream stage re-runs that stage and every stage that depends on / follows it.
        if (action === "rerun_stage" && (isReplyTarget || isUpstreamTarget)) {
          const dropStageIds = new Set<string>(collectDependents(targetStageId))
          dropStageIds.add(replyStageId)
          for (const dep of collectDependents(replyStageId)) dropStageIds.add(dep)
          for (const ds of blockingDownstreamStageIds) dropStageIds.add(ds)
          const keptSegments = segments.filter((s) => !dropStageIds.has(s.stageId))
          const droppedSegments = segments.filter((s) => dropStageIds.has(s.stageId))
          const keptStageIds = keptSegments.map((s) => s.stageId)
          const keptMessages: ReadonlyArray<AgentMessage> = usesStageBoundaries
            ? keptSegments.flatMap((s) => [
                stageBoundaryMessage({ stageId: s.stageId, stageName: s.stageName, kind: s.kind }),
                ...s.messages
              ])
            : isReplyTarget
              ? extractSplitPrep(transcript).prepMessages
              : []
          const dropCallIds = usesStageBoundaries
            ? droppedSegments.flatMap((s) => scopedToolCallIdsIn(s.stageId, s.messages))
            : isReplyTarget
              ? [
                  ...new Set([
                    ...extractSplitPrep(transcript).writeAndPostCallIds,
                    ...droppedSegments.flatMap((s) => scopedToolCallIdsIn(s.stageId, s.messages))
                  ])
                ]
              : transcript.flatMap((m) =>
                  m.role === "assistant" ? m.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) : []
                )
          const droppedSidecars = sidecarList.filter((sc) => dropStageIds.has(sc.stageId))
          const keptSidecars = sidecarList.filter((sc) => !dropStageIds.has(sc.stageId))
          const dropOriginPrefixes = droppedSidecars.map((sc) => `${sc.rolloutId}:`)
          const droppedMediaIds = new Set<string>()
          for (const seg of droppedSegments) {
            for (const mediaId of attachedMediaIdsIn(seg.messages)) droppedMediaIds.add(mediaId)
          }
          for (const sc of droppedSidecars) {
            const scMsgs = parseTranscript(sc.transcript)
            for (const mediaId of attachedMediaIdsIn(scMsgs)) droppedMediaIds.add(mediaId)
          }

          const javaScript = rerunJavaScript(
            (sid) => keptStageIds.includes(sid) || keptSidecars.some((sc) => sc.stageId === sid)
          )
          const keptStages = rawStages
            ? Object.fromEntries(Object.entries(rawStages).filter(([sid]) => !dropStageIds.has(sid)))
            : undefined
          const keptOrder = rawStages ? rawStageOrder.filter((sid) => !dropStageIds.has(sid)) : undefined
          const keptPhases: Record<string, Record<string, unknown>> = {}
          if (rawPhases?.prep && keptStageIds.length > 0) keptPhases.prep = rawPhases.prep
          const firstKeptId = keptOrder?.[0]
          const rootBase =
            (firstKeptId && rawStages?.[firstKeptId]) || (keptStageIds.length > 0 ? rawPhases?.prep : undefined) || {}
          const keptSentRoot: Record<string, unknown> = {
            ...rootBase,
            ...(keptStages && Object.keys(keptStages).length > 0 ? { stages: keptStages, stageOrder: keptOrder } : {}),
            ...(Object.keys(keptPhases).length > 0 ? { phases: keptPhases } : {}),
            ...javaScript.sent
          }

          const model =
            (yield* shownModel(reader, {
              userId: id,
              chatId,
              slotId: material.slotId,
              forkId: forkId ?? null
            })) ??
            (material.connectionId && material.modelId
              ? { connection: material.connectionId, model: material.modelId }
              : undefined)
          if (!model && Option.isSome(generator) && generator.value.requiresModel === true)
            return yield* new GenerationUnavailable({ message: "No model is chosen for this chat. Choose one first." })

          const filteredImages = filterImages(droppedMediaIds)
          const keptStepsCount = countSteps(keptMessages)
          const keptSteps = taggedStepsForSegments(keptSegments)
          const newRolloutId = uuidv7()
          const newVersion: NewVersion = {
            ...generating,
            speakerEntityId,
            ...(filteredImages === undefined ? {} : { images: filteredImages }),
            ...(source.direction ? { direction: source.direction } : {})
          }

          const added = yield* writer.PrepareSplitSwipe({
            userId: id,
            sourceVersionId: source.id,
            forkId: forkId ?? null,
            expectedRowVersion,
            rolloutId: newRolloutId,
            completed: false,
            version: newVersion,
            ...(model ? { model } : {}),
            prepTranscript: JSON.stringify(keptMessages),
            prepSteps: keptStepsCount,
            keptSentContext: JSON.stringify(keptSentRoot),
            dropCallIds,
            dropStageIds: recordIds(dropStageIds),
            ...(dropOriginPrefixes.length > 0 ? { dropOriginPrefixes } : {}),
            ...(keptSidecars.length > 0 ? { keepSidecarRolloutIds: keptSidecars.map((sc) => sc.rolloutId) } : {})
          })
          if (dropCallIds.length > 0 || dropOriginPrefixes.length > 0) hub.publish(chatId, { _tag: "State" })
          const entry = yield* publishSlot(id, material.slotId, added.forkId)
          yield* generations.start({
            userId: id,
            chatId: added.chatId,
            slotId: material.slotId,
            versionId: added.version.id,
            forkId: added.forkId,
            ...(model ? { model } : {}),
            splitSwipe: {
              ...javaScript.workflow,
              mode: isReplyTarget ? "rewrite_keep_upstream" : "rerun_upstream",
              targetStageId,
              keptStageIds,
              rolloutId: newRolloutId,
              keptMessages,
              keptTools: snapshotTools,
              keptSteps,
              keptBackground: backgroundOf(keptSidecars, added.sidecarRolloutIds)
            }
          })
          return entry
        }

        if (source.content.trim() === "")
          return yield* new GenerationUnavailable({ message: "There is no reply text to run this stage on." })

        const wfStageMeta =
          snapshot.workflow?.stages?.find((s) => s.id === targetStageId) ?? activePlan?.byId[targetStageId]?.stage
        const matchingSidecars = sidecarList.filter((sc) => sc.stageId === targetStageId)
        const isBlockingRecorded =
          rawStages?.[targetStageId] !== undefined || (rawPhases?.post !== undefined && targetStageId === "post")
        const isBackgroundTarget =
          !isBlockingRecorded && (matchingSidecars.length > 0 || (wfStageMeta !== undefined && !wfStageMeta.blocking))

        const cascadeStageIds = collectDependents(targetStageId)

        if (isBackgroundTarget) {
          const droppedSidecars = sidecarList.filter((sc) => cascadeStageIds.has(sc.stageId))
          const keptSidecars = sidecarList.filter((sc) => !cascadeStageIds.has(sc.stageId))
          if (action === "delete_stage" && droppedSidecars.length === 0)
            return yield* new NotFound({ entity: "background stage", id: targetStageId })
          if (action === "rerun_stage" && Option.isNone(sidecars))
            return yield* new GenerationUnavailable({ message: "Sidecar runner is unavailable on this server." })

          const dropOriginPrefixes: Array<string> = []
          const droppedMediaIds = new Set<string>()
          for (const sc of droppedSidecars) {
            dropOriginPrefixes.push(`${sc.rolloutId}:`)
            const scMsgs = parseTranscript(sc.transcript)
            for (const mediaId of attachedMediaIdsIn(scMsgs)) droppedMediaIds.add(mediaId)
          }
          const filteredImages = filterImages(droppedMediaIds)
          const newRolloutId = uuidv7()
          const newVersion: NewVersion = {
            ...userText(source.content, "edited", speakerEntityId, source.id),
            ...(filteredImages === undefined ? {} : { images: filteredImages }),
            ...(source.reasoning ? { reasoning: source.reasoning } : {}),
            ...(source.replySections ? { replySections: source.replySections } : {}),
            ...(source.direction ? { direction: source.direction } : {})
          }
          const added = yield* writer.PrepareSplitSwipe({
            userId: id,
            sourceVersionId: source.id,
            forkId: forkId ?? null,
            expectedRowVersion,
            rolloutId: newRolloutId,
            completed: true,
            preservePresence: true,
            version: newVersion,
            prepTranscript: JSON.stringify(transcript),
            prepSteps: countSteps(transcript),
            keptSentContext: JSON.stringify(
              action === "rerun_stage"
                ? { ...rawSent, ...rerunJavaScript((sid) => !cascadeStageIds.has(sid)).sent }
                : rawSent
            ),
            dropCallIds: [],
            dropStageIds: recordIds(cascadeStageIds),
            ...(dropOriginPrefixes.length > 0 ? { dropOriginPrefixes } : {}),
            ...(keptSidecars.length > 0 ? { keepSidecarRolloutIds: keptSidecars.map((sc) => sc.rolloutId) } : {}),
            completedDurationMs: material.prepDurationMs
          })
          if (dropOriginPrefixes.length > 0) hub.publish(chatId, { _tag: "State" })
          const entry = yield* publishSlot(id, material.slotId, added.forkId)
          if (action === "rerun_stage" && Option.isSome(sidecars)) {
            yield* sidecars.value.runManual({
              userId: id,
              versionId: added.version.id,
              forkId: added.forkId,
              stageId: targetStageId,
              cascade: true
            })
          }
          return entry
        }

        // Blocking downstream stage `rerun_stage` or `delete_stage`
        if (action === "delete_stage" && !isBlockingRecorded)
          return yield* new NotFound({ entity: "post-reply sync", id: versionId })
        if (action === "rerun_stage" && !isBlockingRecorded && wfStageMeta === undefined)
          return yield* new NotFound({ entity: "stage", id: targetStageId })

        const dropStageIds = cascadeStageIds
        const keptSegments = segments.filter((s) => !dropStageIds.has(s.stageId))
        const droppedSegments = segments.filter((s) => dropStageIds.has(s.stageId))
        const keptMessages: ReadonlyArray<AgentMessage> = usesStageBoundaries
          ? keptSegments.flatMap((s) => [
              stageBoundaryMessage({ stageId: s.stageId, stageName: s.stageName, kind: s.kind }),
              ...s.messages
            ])
          : extractSplitPrep(transcript).prePostMessages
        const dropCallIds = usesStageBoundaries
          ? droppedSegments.flatMap((s) => scopedToolCallIdsIn(s.stageId, s.messages))
          : [
              ...new Set([
                ...extractSplitPrep(transcript).postCallIds,
                ...extractSplitPrep(transcript).postCallIds.map((cid) => `post:${cid}`)
              ])
            ]
        const droppedSidecars = sidecarList.filter((sc) => dropStageIds.has(sc.stageId))
        const keptSidecars = sidecarList.filter((sc) => !dropStageIds.has(sc.stageId))
        const dropOriginPrefixes = droppedSidecars.map((sc) => `${sc.rolloutId}:`)
        const droppedMediaIds = new Set<string>()
        for (const seg of droppedSegments) {
          for (const mediaId of attachedMediaIdsIn(seg.messages)) droppedMediaIds.add(mediaId)
        }
        for (const sc of droppedSidecars) {
          const scMsgs = parseTranscript(sc.transcript)
          for (const mediaId of attachedMediaIdsIn(scMsgs)) droppedMediaIds.add(mediaId)
        }

        const javaScript = rerunJavaScript(
          (sid) =>
            action === "delete_stage" ||
            sid === replyStageId ||
            upstreamSet.has(sid) ||
            keptSegments.some((s) => s.stageId === sid) ||
            keptSidecars.some((sc) => sc.stageId === sid)
        )
        const keptStages = rawStages
          ? Object.fromEntries(Object.entries(rawStages).filter(([sid]) => !dropStageIds.has(sid)))
          : undefined
        const keptStageOrder = rawStages ? rawStageOrder.filter((sid) => !dropStageIds.has(sid)) : undefined
        const keptPhases: Record<string, Record<string, unknown>> = {}
        if (rawPhases?.prep) keptPhases.prep = rawPhases.prep
        if (rawPhases?.write) keptPhases.write = rawPhases.write
        if (rawPhases?.post && keptStages && Object.values(keptStages).some((sw) => sw.phase === "post")) {
          keptPhases.post = rawPhases.post
        }
        const keptSentRoot: Record<string, unknown> = {
          ...rawSent,
          ...(keptStages ? { stages: keptStages, stageOrder: keptStageOrder } : {}),
          ...(rawPhases ? { phases: keptPhases } : {}),
          ...javaScript.sent
        }

        const model =
          action === "delete_stage"
            ? undefined
            : ((yield* shownModel(reader, {
                userId: id,
                chatId,
                slotId: material.slotId,
                forkId: forkId ?? null
              })) ??
              (material.connectionId && material.modelId
                ? { connection: material.connectionId, model: material.modelId }
                : undefined))
        if (action !== "delete_stage" && !model && Option.isSome(generator) && generator.value.requiresModel === true)
          return yield* new GenerationUnavailable({ message: "No model is chosen for this chat. Choose one first." })

        const filteredImages = filterImages(droppedMediaIds)
        const prepStepsCount = countSteps(keptMessages)
        const prepSteps = taggedStepsForSegments(keptSegments)
        const newRolloutId = uuidv7()
        const newVersion: NewVersion =
          action === "delete_stage"
            ? {
                ...userText(source.content, "edited", speakerEntityId, source.id),
                ...(filteredImages === undefined ? {} : { images: filteredImages }),
                ...(source.reasoning ? { reasoning: source.reasoning } : {}),
                ...(source.replySections ? { replySections: source.replySections } : {}),
                ...(source.direction ? { direction: source.direction } : {})
              }
            : {
                ...generating,
                content: source.content,
                speakerEntityId,
                ...(filteredImages === undefined ? {} : { images: filteredImages }),
                ...(source.reasoning ? { reasoning: source.reasoning } : {}),
                ...(source.replySections ? { replySections: source.replySections } : {}),
                ...(source.direction ? { direction: source.direction } : {})
              }

        const added = yield* writer.PrepareSplitSwipe({
          userId: id,
          sourceVersionId: source.id,
          forkId: forkId ?? null,
          expectedRowVersion,
          rolloutId: newRolloutId,
          completed: action === "delete_stage",
          preservePresence: true,
          version: newVersion,
          ...(model ? { model } : {}),
          prepTranscript: JSON.stringify(keptMessages),
          prepSteps: prepStepsCount,
          keptSentContext: JSON.stringify(keptSentRoot),
          dropCallIds,
          dropStageIds: recordIds(dropStageIds),
          ...(dropOriginPrefixes.length > 0 ? { dropOriginPrefixes } : {}),
          ...(keptSidecars.length > 0 ? { keepSidecarRolloutIds: keptSidecars.map((sc) => sc.rolloutId) } : {}),
          ...(action === "delete_stage" ? { completedDurationMs: material.prepDurationMs } : {})
        })

        if (dropCallIds.length > 0 || dropOriginPrefixes.length > 0) hub.publish(chatId, { _tag: "State" })
        const entry = yield* publishSlot(id, material.slotId, added.forkId)

        if (action === "rerun_stage") {
          yield* generations.start({
            userId: id,
            chatId: added.chatId,
            slotId: material.slotId,
            versionId: added.version.id,
            forkId: added.forkId,
            ...(model ? { model } : {}),
            initial: {
              text: source.content,
              reasoning: source.reasoning ?? "",
              ...(source.replySections ? { sections: source.replySections } : {})
            },
            splitSwipe: {
              ...javaScript.workflow,
              mode: "rerun_stage",
              targetStageId,
              rolloutId: newRolloutId,
              keptMessages,
              keptTools: snapshotTools,
              keptSteps: prepSteps,
              keptBackground: backgroundOf(keptSidecars, added.sidecarRolloutIds)
            }
          })
        }
        return entry
      }).pipe(Effect.uninterruptible, internal("SplitSwipe")),
    RunSidecar: ({ versionId, forkId, stageId }) =>
      Effect.gen(function* () {
        yield* needGenerator
        if (Option.isNone(sidecars))
          return yield* new GenerationUnavailable({ message: "Sidecar runner is unavailable on this server." })
        const id = yield* userId
        const started = yield* sidecars.value.runManual({
          userId: id,
          versionId,
          forkId: forkId ?? null,
          ...(stageId ? { stageId, cascade: true } : {})
        })
        return { started }
      }).pipe(internal("RunSidecar")),
    StopSidecar: ({ versionId, stageId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const stopped = Option.isSome(sidecars) ? yield* sidecars.value.stop(id, versionId, stageId) : false
        return { stopped }
      }).pipe(internal("StopSidecar")),
    UpdateChatBackground: ({ chatId, mediaId, name, description }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const updated = yield* writer.UpdateChatBackground({
          userId: id,
          ...(chatId === undefined ? {} : { chatId }),
          mediaId,
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description })
        })
        notices.publish(id, { _tag: "DisplayPrefsChanged" })
        return updated
      }).pipe(internal("UpdateChatBackground"))
  } satisfies Pick<
    Parameters<typeof AppApi.of>[0],
    "ReadMessageVersion" | "SplitSwipe" | "RunSidecar" | "StopSidecar" | "UpdateChatBackground"
  >
})
