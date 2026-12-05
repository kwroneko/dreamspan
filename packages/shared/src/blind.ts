// Blind roleplay ("Russian roulette") state: a chat started blindly from a card source keeps
// its card's identity and definitions hidden until the user explicitly reveals it. Stored per
// user in `settings` (`blind.chats`) so existing databases need no schema migration.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChatId, EntityId } from "./chat.ts"
import { NotFound, ServerError } from "./errors.ts"

export const BLIND_CHATS_KEY = "blind.chats"

/** How a blind chat was started: whether name and portrait stay hidden alongside definitions. */
export const BlindStartInput = Schema.Struct({
  hideIdentity: Schema.Boolean
})
export type BlindStartInput = typeof BlindStartInput.Type

/** One unrevealed blind chat, keyed by its chat id in user `settings`. */
export const BlindChatRecord = Schema.Struct({
  /** The card entity hidden until this chat is revealed. */
  entityId: EntityId,
  /** Whether the card was newly adopted for this blind chat (hidden from library & binned with chat). */
  ownedCard: Schema.Boolean,
  /** Hide the character's name and blur the portrait in addition to hiding definitions. */
  hideIdentity: Schema.Boolean,
  /** When the blind chat started, ms. */
  startedAt: Schema.Number
})
export type BlindChatRecord = typeof BlindChatRecord.Type

export const BlindChatsMap = Schema.Record(Schema.String, BlindChatRecord)
export type BlindChatsMap = typeof BlindChatsMap.Type

export class BlindChatsApi extends RpcGroup.make(
  /** Every unrevealed blind chat of this user, keyed by chat id. */
  Rpc.make("GetBlindChats", {
    success: BlindChatsMap,
    error: ServerError
  }),
  /** Permanently lifts blind mode on a chat and makes its adopted card visible in the library. */
  Rpc.make("RevealBlindChat", {
    payload: { chatId: ChatId },
    success: Schema.Struct({
      chatId: ChatId,
      entityId: Schema.NullOr(EntityId),
      revealed: Schema.Boolean
    }),
    error: Schema.Union([NotFound, ServerError])
  })
) {}
