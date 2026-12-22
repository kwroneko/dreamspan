// What still uses a library item, for Undo of its creation: the account's defaults, chats on any
// live branch as they are now, and the presets and workflows that name it.
import type { ChatId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { onForkPath } from "./forks.ts"
import { eventAppliesSql } from "./forkState.ts"
import {
  DEFAULT_LCM,
  DEFAULT_PERSONA,
  DEFAULT_PRESET,
  DEFAULT_WORKFLOW,
  WORKFLOW_SLOT_BINDINGS
} from "./generationSettings.ts"
import { listed } from "./listedChats.ts"
import type { RefRow } from "./library.ts"
import { stateOfKeys } from "./stateRead.ts"

/** The account settings that choose an item, as a message names each. */
const defaults: Readonly<Record<string, string>> = {
  [DEFAULT_PRESET]: "your default preset",
  [DEFAULT_WORKFLOW]: "your default workflow",
  [DEFAULT_PERSONA]: "your default persona",
  [DEFAULT_LCM]: "your summary preset",
  [WORKFLOW_SLOT_BINDINGS]: "a stage's default preset",
  "workshop.defaults": "your workshop defaults"
}
const presetKeys = ["preset.binding", "slot.preset.binding", "lcm.settings", "lcm.stage_settings"] as const
const keysOf: Readonly<Record<string, ReadonlyArray<StateEventData["key"]>>> = {
  card: ["participant.join", "participant.leave", "card.swap", "played_by_me.set"],
  preset: [...presetKeys, "preset.unbind", "slot.preset.unbind"],
  lorebook: ["lorebook.attach", "lorebook.detach", "lorebook.remove"],
  workflow: ["workflow.binding", "workflow.unbind"]
}

export const defaultUses = (sql: SqlClient.SqlClient, userId: UserId, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ key: string; value_json: string }>`SELECT key, value_json FROM settings
      WHERE scope = 'user' AND scope_id = ${userId} AND key IN ${sql.in(Object.keys(defaults))}`
    const bound = yield* sql`SELECT 1 FROM connections
      WHERE owner_user_id = ${userId} AND deleted_at IS NULL AND preset_override_ref_id IN ${sql.in(ids)} LIMIT 1`
    return [
      ...Object.keys(defaults).flatMap((key) =>
        rows.some((row) => row.key === key && ids.some((id) => row.value_json.includes(id))) ? [defaults[key]!] : []
      ),
      ...(bound.length > 0 ? ["a connection's own preset"] : [])
    ]
  })

/**
 * The chats that use an item: a card, where a reply was made with it or it is in the cast at a
 * branch's end; anything else, where a choice of it applies on a branch. A choice that was undone
 * applies nowhere but on branches made before that.
 */
const chatUses = (sql: SqlClient.SqlClient, userId: UserId, ref: Pick<RefRow, "id" | "entity_id" | "kind">) =>
  Effect.gen(function* () {
    const keys = keysOf[ref.kind]
    if (keys === undefined) return []
    const card = ref.kind === "card"
    const id = card ? ref.entity_id : ref.id
    const uses = new Map<string, string>()
    if (card)
      for (const chat of yield* sql<{ id: string; title: string }>`SELECT c.id, c.title
          FROM card_chat_membership m CROSS JOIN chats c ON c.id = m.chat_id
          WHERE m.entity_id = ${id} AND c.owner_user_id = ${userId} AND ${listed(sql, "c")}`)
        uses.set(chat.id, chat.title)
    const rows = yield* sql<{
      id: string
      title: string
      fork: string
      tip_slot_id: string | null
      slot_id: string | null
    }>`SELECT c.id, c.title, f.id AS fork, f.tip_slot_id, e.slot_id
      FROM chats c CROSS JOIN state_events e ON e.chat_id = c.id CROSS JOIN forks f ON f.chat_id = c.id
      WHERE c.owner_user_id = ${userId} AND ${listed(sql, "c")} AND e.key IN ${sql.in(keys)}
        AND instr(e.value_json, ${id}) AND f.deleted_at IS NULL AND ${sql.literal(eventAppliesSql("f.id", "e"))}`
    const folded = new Set<string>()
    for (const { id: chatId, title, fork, tip_slot_id, slot_id } of rows) {
      if (uses.has(chatId)) continue
      if (slot_id !== null && !(yield* onForkPath(sql, chatId, { id: fork, tip_slot_id }, slot_id))) continue
      if (card) {
        if (folded.has(fork)) continue
        folded.add(fork)
        const state = yield* stateOfKeys(sql, chatId as ChatId, null, fork, keys)
        if (!state.participants.includes(id) && !state.playedByMe.includes(id)) continue
      }
      uses.set(chatId, title)
    }
    return [...uses.values()]
  })

/** What uses an item now, named for the user; `chats` counts the chats among them. */
export const itemUses = (sql: SqlClient.SqlClient, userId: UserId, ref: Pick<RefRow, "id" | "entity_id" | "kind">) =>
  Effect.gen(function* () {
    const ids = [ref.id, ref.entity_id]
    const chats = yield* chatUses(sql, userId, ref)
    const docs =
      ref.kind === "preset" || ref.kind === "lorebook"
        ? yield* sql<{ label: string; kind: string }>`SELECT r.label, e.kind FROM entities e
            JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
            WHERE e.owner_user_id = ${userId} AND e.kind IN ('preset', 'workflow') AND e.deleted_at IS NULL
              AND e.id <> ${ref.entity_id} AND instr(h.doc_json, ${ref.id})`
        : []
    const names = [
      ...(yield* defaultUses(sql, userId, ids)),
      ...docs.map(({ label, kind }) => `the ${kind} “${label}”`),
      ...chats.map((title) => `“${title}”`)
    ]
    return {
      chats: chats.length,
      names: names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names
    }
  })
