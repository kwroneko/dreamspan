// Thinking controls, thinking-preservation settings, turn reminders, and provider-native
// compactions (@dreamspan/shared/thinkingApi.ts).
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { ChatId, EntityId, ForkId, SlotId, ThinkingPart, VersionId } from "@dreamspan/shared/chat.ts"
import type { ThinkingPreservationChange } from "@dreamspan/shared/thinkingPreservation.ts"
import { Effect } from "effect"
import { ChatHub } from "../chat/ChatHub.ts"
import { Notices } from "../chat/Notices.ts"
import { Reader, Writer } from "../db/Database.ts"
import { internal } from "./internal.ts"

export const makeThinkingHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const notices = yield* Notices
  const userId = Effect.map(CurrentUser, (u) => u.id)
  return {
    SetThinkingHidden: ({
      versionId,
      part,
      forkId,
      hidden
    }: {
      readonly versionId: VersionId
      readonly part: ThinkingPart
      readonly forkId?: ForkId | null
      readonly hidden: boolean
    }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const written = yield* writer.SetThinkingHidden({ userId: id, versionId, part, forkId: forkId ?? null, hidden })
        const { chatId, entry } = yield* reader.GetSlot({ userId: id, slotId: written.slotId, forkId: written.forkId })
        hub.publish(chatId, { _tag: "Slot", entry })
        return entry
      }).pipe(Effect.uninterruptible, internal("SetThinkingHidden")),
    ChangeThinkingSettings: ({
      chatId,
      change,
      forkId
    }: {
      readonly chatId: ChatId
      readonly change: ThinkingPreservationChange
      readonly forkId?: ForkId | null
    }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* writer.ChangeThinkingSettings({ userId: id, chatId, change, forkId: forkId ?? null })
        hub.publish(chatId, { _tag: "State" })
      }).pipe(internal("ChangeThinkingSettings")),
    ListTurnReminders: ({
      chatId,
      forkId,
      leafSlotId,
      stageId
    }: {
      readonly chatId: ChatId
      readonly forkId?: ForkId | null
      readonly leafSlotId?: SlotId | null
      readonly stageId?: string
    }) =>
      Effect.flatMap(userId, (id) =>
        reader.ListTurnReminders({
          userId: id,
          chatId,
          ...(forkId !== undefined ? { forkId } : {}),
          ...(leafSlotId !== undefined ? { leafSlotId } : {}),
          ...(stageId !== undefined ? { stageId } : {})
        })
      ).pipe(internal("ListTurnReminders")),
    ListProviderCompactions: ({
      chatId,
      forkId,
      leafSlotId,
      stageId
    }: {
      readonly chatId: ChatId
      readonly forkId?: ForkId | null
      readonly leafSlotId?: SlotId | null
      readonly stageId?: string
    }) =>
      Effect.flatMap(userId, (id) =>
        reader.ListProviderCompactions({
          userId: id,
          chatId,
          ...(forkId !== undefined ? { forkId } : {}),
          ...(leafSlotId !== undefined ? { leafSlotId } : {}),
          ...(stageId !== undefined ? { stageId } : {})
        })
      ).pipe(internal("ListProviderCompactions")),
    ConvertProviderCompaction: ({
      chatId,
      forkId,
      leafSlotId,
      compactionId,
      stageId
    }: {
      readonly chatId: ChatId
      readonly forkId?: ForkId | null
      readonly leafSlotId?: SlotId | null
      readonly compactionId: string
      readonly stageId?: string
    }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const result = yield* writer.ConvertProviderCompaction({
          userId: id,
          chatId,
          compactionId,
          ...(forkId !== undefined ? { forkId } : {}),
          ...(leafSlotId !== undefined ? { leafSlotId } : {}),
          ...(stageId !== undefined ? { stageId } : {})
        })
        hub.publish(chatId, { _tag: "State" })
        hub.publish(chatId, { _tag: "Lcm" })
        return result
      }).pipe(internal("ConvertProviderCompaction")),
    MoveNoteToTail: ({ chatId, entityId }: { readonly chatId: ChatId; readonly entityId: EntityId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* writer.MoveNoteToTail({ userId: id, entityId })
        hub.publish(chatId, { _tag: "State" })
        notices.publish(id, { _tag: "LibraryChanged" })
      }).pipe(internal("MoveNoteToTail"))
  }
})
