// Blind roleplay ("Russian roulette") state in user `settings` (`blind.chats`): tracks chats
// started blindly whose card identity and definitions stay hidden until explicitly revealed.
// Stored as a single user setting row so existing databases need no schema migration.
import { BLIND_CHATS_KEY, type BlindChatRecord, BlindChatsMap, type BlindStartInput } from "@dreamspan/shared/blind.ts"
import type { ChatId, EntityId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import { titleFor } from "./pendingChats.ts"
import { putUserSetting } from "./settings.ts"
import { query, transaction } from "./tx.ts"

const decode = Schema.decodeUnknownOption(BlindChatsMap)

/** All unrevealed blind chats for `userId`, keyed by chat id. */
export const readBlindChats = (sql: SqlClient.SqlClient, userId: string) =>
  sql<{
    value_json: string
  }>`SELECT value_json FROM settings WHERE scope = 'user' AND scope_id = ${userId} AND key = ${BLIND_CHATS_KEY}`.pipe(
    Effect.map(([row]): BlindChatsMap => {
      if (!row) return {}
      try {
        const parsed = decode(JSON.parse(row.value_json))
        return parsed._tag === "Some" ? parsed.value : {}
      } catch {
        return {}
      }
    })
  )

/** Card entity ids adopted specifically for an unrevealed blind chat (hidden from library/grids). */
export const hiddenBlindEntities = (sql: SqlClient.SqlClient, userId: string) =>
  readBlindChats(sql, userId).pipe(
    Effect.map((map): ReadonlySet<string> => {
      const hidden = new Set<string>()
      for (const record of Object.values(map)) if (record.ownedCard) hidden.add(record.entityId)
      return hidden
    })
  )

const putBlindChats = (sql: SqlClient.SqlClient, userId: string, map: BlindChatsMap) =>
  putUserSetting(sql, userId, BLIND_CHATS_KEY, map)

/** Records a newly started chat as blind inside the caller's writer transaction. */
export const markBlindChat = (sql: SqlClient.SqlClient, userId: string, chatId: ChatId, record: BlindChatRecord) =>
  Effect.gen(function* () {
    const current = yield* readBlindChats(sql, userId)
    yield* putBlindChats(sql, userId, { ...current, [chatId]: record })
  })

/** Removes a chat from blind mode inside a writer transaction and bumps its shell stamp. */
export const revealBlindChat = (sql: SqlClient.SqlClient, userId: UserId, chatId: ChatId) =>
  Effect.gen(function* () {
    const [chat] = yield* sql<{ id: string; title: string; created_at: number }>`
      SELECT id, title, created_at FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
    if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
    const current = yield* readBlindChats(sql, userId)
    const entry = current[chatId]
    if (!entry) return { chatId, entityId: null as EntityId | null, revealed: false }
    const next: Record<string, BlindChatRecord> = { ...current }
    delete next[chatId]
    yield* putBlindChats(sql, userId, next)
    if (chat.title === "Blind chat") {
      const [ref] = yield* sql<{ label: string }>`
        SELECT label FROM entity_refs WHERE entity_id = ${entry.entityId} ORDER BY id LIMIT 1`
      const revealedTitle = ref ? titleFor([ref.label], chat.created_at) : chat.title
      yield* sql`UPDATE chats SET title = ${revealedTitle}, row_version = row_version + 1, shell_stamp = shell_stamp + 1 WHERE id = ${chatId}`
    } else {
      yield* sql`UPDATE chats SET row_version = row_version + 1, shell_stamp = shell_stamp + 1 WHERE id = ${chatId}`
    }
    return { chatId, entityId: entry.entityId, revealed: true }
  })

export const makeBlindChatReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    GetBlindChats: ({ userId }) => readBlindChats(sql, userId).pipe(query("GetBlindChats"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})

export const makeBlindChatWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    RevealBlindChat: ({ userId, chatId }) =>
      revealBlindChat(sql, userId, chatId).pipe(transaction(sql, "RevealBlindChat"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})

export type { BlindStartInput }
