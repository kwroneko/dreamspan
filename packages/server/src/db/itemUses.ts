// What still uses a library item, for Undo of its creation: the account's defaults, connections and
// persona locks, chats on any branch as they are now (one not started yet, too), the notes that show
// a shared note, and the presets and workflows that name it. What is in the bin and can come back
// counts, too, and is named so.
import type { ChatId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { SqlClient, SqlError, Statement } from "effect/sql"
import { onForkPath } from "./forks.ts"
import { eventAppliesSql, slotDeletedIn } from "./forkState.ts"
import {
  DEFAULT_LCM,
  DEFAULT_PERSONA,
  DEFAULT_PRESET,
  DEFAULT_WORKFLOW,
  WORKFLOW_SLOT_BINDINGS
} from "./generationSettings.ts"
import { committed } from "./listedChats.ts"
import type { RefRow } from "./library.ts"
import { noteLinks } from "./sharedNotes.ts"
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
  lorebook: ["lorebook.attach", "lorebook.detach", "lorebook.remove", "lorebook.binding"],
  note: ["note.activate", "note.deactivate"],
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
 * SQL: whether a row in the bin is there because the Undo of its creation by the assistant put it
 * there: Revert all takes back what used an item before the item, so that holds nothing.
 */
const takenBackSql = (kind: "entity" | "chat", row: string) => `EXISTS (SELECT 1 FROM rollout_effects x
  WHERE x.target_kind = '${kind}' AND x.target_id = ${row}.id AND x.kind IN ('library.create', 'chat.create')
    AND x.undone_at >= ${row}.deleted_at)`

/** The characters a persona is locked to; `binned`: a character in the bin keeps its lock. */
export const lockedTo = (sql: SqlClient.SqlClient, persona: string) =>
  sql<{ id: string; label: string; binned: number }>`SELECT e.id, r.label, e.deleted_at IS NOT NULL AS binned
    FROM persona_locks l JOIN entities e ON e.id = l.character_entity_id JOIN entity_refs r ON r.entity_id = e.id
    WHERE l.persona_entity_id = ${persona} AND e.purged_at IS NULL
      AND NOT ${sql.literal(takenBackSql("entity", "e"))} ORDER BY binned, r.label`

type Item = Pick<RefRow, "id" | "entity_id" | "kind">
/** One use, named for the user; `chat`: the one it is in, which counts once. */
interface Use {
  readonly name: string
  readonly binned: boolean
  readonly chat?: string
}
/** Where a chat has it: as it is now, or in what of it is in the bin. */
type Where = "now" | "chat" | "branch" | "message"
const inBin = (name: string) => `${name} in the bin`
const titled = (title: string | null) => `“${title || "Untitled chat"}”`
/** SQL: a chat's title, or for the new-chat page's chat before its first turn, what it is. */
const titleSql = "CASE WHEN c.status = 'pending' THEN NULL ELSE coalesce(c.title, '') END AS title"
const chatUse = (chat: string, title: string | null, where: Where): Use => ({
  chat,
  binned: where !== "now",
  name:
    where === "now"
      ? title === null
        ? "a new chat not started yet"
        : titled(title)
      : inBin(where === "chat" ? titled(title) : `a ${where === "branch" ? "branch" : "message"} of ${titled(title)}`)
})

/** The chats where a reply was made with a card, or by it: a greeting is one, also before the first turn. */
const replyUses = (sql: SqlClient.SqlClient, userId: UserId, card: string) =>
  Effect.map(
    sql<{ id: string; title: string | null; binned: number; place: number }>`
      SELECT /* chat:includes-pending: it holds the card, too */ c.id, ${sql.literal(titleSql)}, c.deleted_at IS NOT NULL AS binned,
        min(CASE WHEN s.deleted_at IS NULL AND v.deleted_at IS NULL THEN 0
          WHEN (SELECT b.kind FROM bin_items b WHERE b.id = coalesce(s.bin_item_id, v.bin_item_id)) IN ('message', 'version')
            THEN 2 ELSE 1 END) AS place
      FROM version_participants p CROSS JOIN versions v ON v.id = p.version_id CROSS JOIN slots s ON s.id = v.slot_id
        CROSS JOIN chats c ON c.id = s.chat_id
      WHERE p.entity_id = ${card} AND v.purged_at IS NULL AND s.purged_at IS NULL
        AND c.owner_user_id = ${userId} AND NOT ${sql.literal(takenBackSql("chat", "c"))}
      GROUP BY c.id`,
    (rows) =>
      rows.map(({ id, title, binned, place }) => ({
        id,
        title,
        where: (binned ? "chat" : (["now", "branch", "message"] as const)[place]!) as Where
      }))
  )

interface StateRow {
  readonly id: string
  readonly title: string | null
  readonly chat_binned: number
  readonly fork: string
  readonly fork_binned: number
  readonly tip_slot_id: string | null
  readonly slot_id: string | null
  readonly version_gone: number
  readonly key: string
  readonly value_json: string
}
/**
 * Where a choice of a chat's applies in one of its branches: in what the branch shows, or on a
 * message or a swipe deleted there that is still in the bin. Null: nowhere it could be seen again.
 */
const placeOf = (sql: SqlClient.SqlClient, row: StateRow) =>
  Effect.gen(function* () {
    if (row.slot_id === null) return "shown" as const
    const [slot] = yield* sql<{ gone: number; binned: number }>`SELECT ${slotDeletedIn(sql, row.fork, "s")} AS gone,
        EXISTS (SELECT 1 FROM bin_items b WHERE b.target_id = s.id AND b.kind = 'message'
          AND json_extract(b.origin_json, '$.forkId') = ${row.fork}) AS binned
      FROM slots s WHERE s.id = ${row.slot_id} AND s.purged_at IS NULL`
    if (slot === undefined) return null
    // A deleted branch's own messages are marked with it, and come back with it.
    if (
      (slot.gone === 0 || row.fork_binned === 1) &&
      (yield* onForkPath(sql, row.id, { id: row.fork, tip_slot_id: row.tip_slot_id }, row.slot_id))
    )
      return row.version_gone ? ("deleted" as const) : ("shown" as const)
    return slot.binned ? ("deleted" as const) : null
  })

/**
 * The chats whose events `matching` (over the event `e`) apply on a branch, each with the place it
 * is still in use, a live one if there is any. A choice that was undone applies nowhere but on
 * branches made before that. `folded`: whether a branch as it is now has it, for what can be
 * switched off again.
 */
export const stateUses = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  matching: Statement.Fragment,
  folded?: {
    readonly now: (chatId: string, fork: string) => Effect.Effect<boolean, SqlError.SqlError>
    /** Whether an event takes it out: a branch in the bin goes by its last one. */
    readonly off: (row: StateRow) => boolean
  }
) =>
  Effect.gen(function* () {
    const rows = yield* sql<StateRow>`SELECT /* chat:includes-pending: what it was given holds, too */ c.id,
        ${sql.literal(titleSql)}, c.deleted_at IS NOT NULL AS chat_binned, f.id AS fork,
        f.deleted_at IS NOT NULL AS fork_binned, f.tip_slot_id, e.slot_id, e.key, e.value_json,
        coalesce((SELECT v.deleted_at IS NOT NULL FROM versions v WHERE v.id = e.version_id), 0) AS version_gone
      FROM chats c CROSS JOIN state_events e ON e.chat_id = c.id CROSS JOIN forks f ON f.chat_id = c.id
      WHERE c.owner_user_id = ${userId} AND f.purged_at IS NULL AND ${matching}
        AND ${sql.literal(eventAppliesSql("f.id", "e"))} AND NOT ${sql.literal(takenBackSql("chat", "c"))}
        AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.id = e.version_id AND v.purged_at IS NOT NULL)
      ORDER BY coalesce(e.fork_seq, e.seq)`
    const uses = new Map<string, { readonly id: string; readonly title: string | null; readonly where: Where }>()
    const branches = [...Map.groupBy(rows, (row) => row.fork).values()].sort(
      ([a], [b]) => a!.fork_binned - b!.fork_binned
    )
    for (const events of branches) {
      const { id, title, chat_binned, fork, fork_binned } = events[0]!
      const live = !chat_binned && !fork_binned
      if (uses.has(id) && (!live || uses.get(id)!.where === "now")) continue
      let where: Where | null = null
      if (live && folded && (yield* folded.now(id, fork))) where = "now"
      for (const row of where === "now" ? [] : events) {
        const off = folded?.off(row) === true
        const place = yield* placeOf(sql, row)
        if (place === "shown" && live) {
          if (folded) continue
          where = "now"
          break
        }
        if (place === "shown") where = off ? null : chat_binned ? "chat" : "branch"
        else if (place === "deleted" && !off) where ??= chat_binned ? "chat" : fork_binned ? "branch" : "message"
      }
      if (where !== null) uses.set(id, { id, title, where })
    }
    return [...uses.values()]
  })

/** The chats that use an item: a card also where a reply was made with it. */
const chatUses = (sql: SqlClient.SqlClient, userId: UserId, ref: Item) =>
  Effect.gen(function* () {
    const keys = keysOf[ref.kind]
    if (keys === undefined) return []
    const { entity_id: entity } = ref
    if (ref.kind === "note") {
      // A chat's own note is part of the chat: being on there is no use of it by something else.
      const [own] = yield* sql`SELECT 1 FROM entity_refs r JOIN entity_revisions h ON h.id = r.head_revision_id
        WHERE r.id = ${ref.id} AND json_extract(h.doc_json, '$.owner.chat') IS NOT NULL`
      if (own) return []
    }
    const named = sql`e.key IN ${sql.in(keys)} AND instr(e.value_json, ${ref.kind === "card" || ref.kind === "note" ? entity : ref.id})`
    const chosen = yield* stateUses(
      sql,
      userId,
      named,
      ref.kind === "card" || ref.kind === "note"
        ? {
            now: (chatId, fork) =>
              Effect.map(
                stateOfKeys(sql, chatId as ChatId, null, fork, keys),
                (state) =>
                  state.participants.includes(entity) ||
                  state.playedByMe.includes(entity) ||
                  state.activeNotes.includes(entity)
              ),
            off: ({ key, value_json }) =>
              key === "participant.leave" ||
              key === "note.deactivate" ||
              (key === "card.swap" && (JSON.parse(value_json) as { entity: string }).entity !== entity)
          }
        : undefined
    )
    const uses = new Map(chosen.map((use) => [use.id, use]))
    if (ref.kind === "card")
      for (const use of yield* replyUses(sql, userId, entity))
        if (uses.get(use.id)?.where !== "now" && (use.where === "now" || !uses.has(use.id))) uses.set(use.id, use)
    return [...uses.values()].map(({ id, title, where }) => chatUse(id, title, where))
  })

/** The notes that show a shared note's text: by their saved text, or by a chat's own version of it. */
const linkUses = (sql: SqlClient.SqlClient, userId: UserId, entity: string, apart: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const links = (yield* sql<{
      note: string
      card: string | null
      chat: string | null
      name: string | null
      binned: number
    }>`SELECT n.id AS note, k.id AS card, c.id AS chat, CASE WHEN k.id IS NULL THEN c.title
          ELSE (SELECT label FROM entity_refs WHERE entity_id = k.id LIMIT 1) END AS name,
        coalesce(n.deleted_at, k.deleted_at, c.deleted_at) IS NOT NULL AS binned
      FROM entities n JOIN entity_refs r ON r.entity_id = n.id JOIN entity_revisions h ON h.id = r.head_revision_id
        LEFT JOIN entities k ON k.id = json_extract(h.doc_json, '$.owner.card')
        LEFT JOIN chats c ON c.id = json_extract(h.doc_json, '$.owner.chat') AND ${committed(sql, "c")}
      WHERE n.owner_user_id = ${userId} AND n.kind = 'note' AND n.purged_at IS NULL AND k.purged_at IS NULL
        AND json_extract(h.doc_json, '$.link') = ${entity} AND coalesce(k.id, c.id) IS NOT NULL
        AND NOT ${sql.literal(takenBackSql("entity", "n"))} AND NOT ${sql.literal(takenBackSql("entity", "k"))}
        AND NOT ${sql.literal(takenBackSql("chat", "c"))}
      ORDER BY binned, name`).filter(({ note, card }) => !apart.includes(note) && !(card && apart.includes(card)))
    const uses: Array<Use> = links.map(({ card, chat, name, binned }) => {
      const owner = card ? `the card “${name}”` : titled(name)
      const text = `a note of ${owner}`
      return { name: binned ? inBin(text) : text, binned: binned === 1, ...(chat && !card ? { chat } : {}) }
    })
    // A chat's own version is a revision its branches choose, wherever the note's saved text points.
    const own = yield* noteLinks(sql, userId, entity)
    for (const [binned, revisions] of Map.groupBy(own, (row) => row.binned === 1)) {
      const at = revisions.flatMap((row) => (apart.includes(row.note) ? [] : [row.revision]))
      if (at.length === 0) continue
      const chosen = yield* stateUses(
        sql,
        userId,
        sql`e.key = 'note.binding' AND json_extract(e.value_json, '$.revision') IN (SELECT value FROM json_each(${JSON.stringify(at)}))`
      )
      for (const { id, title, where } of chosen) {
        const text = `a note of ${titled(title)}`
        uses.push(where === "now" ? { chat: id, binned, name: binned ? inBin(text) : text } : chatUse(id, title, where))
      }
    }
    return uses
  })

/** The presets and workflows whose saved text names an item. */
const documentUses = (sql: SqlClient.SqlClient, userId: UserId, ref: Item, apart: ReadonlyArray<string>) =>
  Effect.map(
    sql<{ id: string; label: string; kind: string; binned: number }>`SELECT e.id, r.label, e.kind,
        e.deleted_at IS NOT NULL AS binned FROM entities e
      JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
      WHERE e.owner_user_id = ${userId} AND e.kind IN ('preset', 'workflow') AND e.purged_at IS NULL
        AND e.id <> ${ref.entity_id} AND instr(h.doc_json, ${ref.id}) AND NOT ${sql.literal(takenBackSql("entity", "e"))}
      ORDER BY binned, r.label`,
    (rows) =>
      rows.flatMap(({ id, label, kind, binned }): ReadonlyArray<Use> => {
        const name = `the ${kind} “${label}”`
        return apart.includes(id) ? [] : [{ name: binned ? inBin(name) : name, binned: binned === 1 }]
      })
  )

/**
 * What uses an item, named for the user: what is live first, then what is in the bin and can come
 * back. `chats` counts the chats among them. `apart`: entities taken back together with it.
 */
export const itemUses = (sql: SqlClient.SqlClient, userId: UserId, ref: Item, apart: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const ids = [ref.id, ref.entity_id]
    const binnedConnection = yield* sql`SELECT 1 FROM connections WHERE owner_user_id = ${userId}
      AND deleted_at IS NOT NULL AND purged_at IS NULL AND preset_override_ref_id IN ${sql.in(ids)} LIMIT 1`
    const uses: ReadonlyArray<Use> = [
      ...(yield* defaultUses(sql, userId, ids)).map((name) => ({ name, binned: false })),
      ...binnedConnection.map(() => ({ name: inBin("a connection's own preset"), binned: true })),
      ...(ref.kind === "card"
        ? (yield* lockedTo(sql, ref.entity_id)).flatMap(({ id, label, binned }): ReadonlyArray<Use> => {
            const name = `the persona lock of “${label}”`
            return apart.includes(id) ? [] : [{ name: binned ? inBin(name) : name, binned: binned === 1 }]
          })
        : []),
      ...(ref.kind === "note" ? yield* linkUses(sql, userId, ref.entity_id, apart) : []),
      ...(ref.kind === "preset" || ref.kind === "lorebook" ? yield* documentUses(sql, userId, ref, apart) : []),
      ...(yield* chatUses(sql, userId, ref))
    ]
    const names = [
      ...new Set([...uses.filter((use) => !use.binned), ...uses.filter((use) => use.binned)].map((use) => use.name))
    ]
    return {
      chats: new Set(uses.flatMap((use) => (use.chat === undefined ? [] : [use.chat]))).size,
      names: names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names
    }
  })
