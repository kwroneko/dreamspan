import { applyTaskEvent, taskSnapshot, type TaskEvent, type TaskEntry } from "@dreamspan/shared/workshopTasks.ts"
import type { SqlClient } from "effect/sql"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"
import {
  branchOwned,
  type ChatState,
  type FoldableEvent,
  foldState,
  type StateEventData
} from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { lastShown } from "./forks.ts"
import { pathEvents } from "./pathSegments.ts"
import { displayEvents, displayThrough, pathPieces, positionOf, slotPlace, type PathPiece } from "./displayPath.ts"
import { attachedApplies, eventApplies, eventOrder, slotDeletedIn } from "./forkState.ts"

/**
 * The state events that apply at `slotId` (StateEventsAt) in fork `fork` (null: the chat's current fork), in fold order: chat-wide ones, then by depth. An
 * event attached to a version applies while the fork shows it. Its cost is the path's
 * segments and events, not its length.
 */
type StateEventRow = { key: string; scope: string | null; value_json: string }
type ProvenancedEventRow = StateEventRow & {
  readonly id: string
  readonly origin: string
  readonly version_id: string | null
  readonly slot_id: string | null
}

const eventsOnPath = <A extends StateEventRow>(
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string | null,
  columns: string,
  shown: ReadonlyArray<PathPiece> | null = null,
  /** Only these keys (the change markers' read); null: every key. */
  keys: ReadonlyArray<string> | null = null,
  /** This version stands for its message, shown or not: what the reply being written sees. */
  as: string | null = null
) => {
  const view = fork ?? sql`(SELECT current_fork_id FROM chats WHERE id = ${chatId})`
  const attached = attachedApplies(sql, view, "s", "ev.version_id")
  return sql<A>`
    ${shown === null ? pathEvents(sql, chatId, slotId) : displayEvents(sql, chatId, shown)}
    SELECT ${sql.literal(columns)}
    FROM path_events ev LEFT JOIN slots s ON s.id = ev.slot_id
    WHERE ${eventApplies(sql, view, "ev")}
      AND (ev.slot_id IS NULL OR NOT ${slotDeletedIn(sql, view, "s")})
      AND ${
        as === null
          ? attached
          : sql`(ev.version_id = ${as} OR (${attached} AND (ev.version_id IS NULL
              OR ev.slot_id IS NOT (SELECT slot_id FROM version_records WHERE id = ${as}))))`
      }
      AND ${keys === null ? sql`1` : sql`ev.key IN ${sql.in(keys)}`}
    ORDER BY ${sql.literal(shown === null ? eventOrder("ev") : eventOrder("ev", "ev.position"))}`
}

/**
 * The display path through `slotId` in `fork` (null: the chat's current fork), when the fork
 * places insertions (`displayThrough`); null: the structural path is the display path.
 */
const displayIn = (sql: SqlClient.SqlClient, chatId: ChatId, slotId: SlotId | null, fork: string | null) =>
  Effect.gen(function* () {
    if (slotId === null) return null
    const id =
      fork ??
      (yield* sql<{ id: string | null }>`SELECT current_fork_id AS id FROM chats WHERE id = ${chatId}`)[0]?.id ??
      null
    return (yield* displayThrough(sql, chatId, id, slotId))?.pieces ?? null
  })

type PositionedRow = ProvenancedEventRow & { readonly origin_ref: string | null; readonly depth: number | null }

/** Retain display depths for historical macros and event ids for frozen requests. */
export const positionedStateRows = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  leaf: SlotId | null,
  fork: string | null,
  shown: ReadonlyArray<PathPiece> | null,
  as: string | null = null,
  keys: ReadonlyArray<string> | null = null
) =>
  eventsOnPath<PositionedRow>(
    sql,
    chatId,
    leaf,
    fork,
    `ev.id, ev.origin, ev.origin_ref, ev.version_id, ev.slot_id, ev.key, ev.scope, ev.value_json,
   ${shown === null ? "ev.slot_depth" : "ev.position"} AS depth`,
    shown,
    keys,
    as
  )

const functionKeys = [
  "function.bind",
  "function.remove",
  "function.archive",
  "function.attach",
  "function.detach"
] as const
const boardKeys = ["board.put", "board.remove", "board.active"] as const
const taskKeys = ["workshop.task", "workshop.task_edit", "workshop.task_remove"] as const

// These events describe state at a point in the conversation (DESIGN §3.4).
// Note revisions and switches follow the scene. The current note.audience
// still controls who may receive that text or access it through tools.
const timelineKeys: ReadonlySet<string> = new Set<StateEventData["key"]>([
  "participant.join",
  "participant.leave",
  "presence.set",
  "away.set",
  "cast.role",
  "played_by_me.set",
  "note.binding",
  "note.activate",
  "note.deactivate",
  ...boardKeys,
  ...functionKeys,
  ...taskKeys,
  "var.set",
  "chat.background",
  "chat.asset",
  "chat.asset_remove"
])

/**
 * Start with the state before the reply. Keep current generation settings for
 * every swipe, and all current user changes for the last message shown on this
 * branch. A running stage also sees its own writes, even after another swipe
 * was selected. Preserve the original fold order and depths.
 */
export const replyStateRows = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: string,
  fork: string | null,
  as: string | null = null,
  keys: ReadonlyArray<string> | null = null
) {
  const [branch] = yield* sql<{ id: string; tip_slot_id: SlotId | null }>`
    SELECT id, tip_slot_id FROM forks WHERE chat_id = ${chatId}
      AND id = coalesce(${fork}, (SELECT current_fork_id FROM chats WHERE id = ${chatId}))`
  const slot = yield* slotPlace(sql, chatId, slotId)
  if (!branch || !slot) return []
  const pieces = yield* pathPieces(sql, chatId, branch.id, branch.tip_slot_id)
  const depth = positionOf(pieces, slot)
  // Never project another path's settings onto an off-path position.
  const path = depth === null ? yield* pathPieces(sql, chatId, branch.id, slotId) : pieces
  const cut = depth ?? positionOf(path, slot)
  const last = depth !== null && (yield* lastShown(sql, chatId, branch, pieces)) === slotId
  const rows = yield* positionedStateRows(sql, chatId, branch.tip_slot_id, branch.id, path, as, keys)
  return rows.filter(
    (row) =>
      row.depth === null ||
      (cut !== null && row.depth < cut) ||
      (row.version_id === null &&
        (row.origin === "user" || row.origin === "changeset") &&
        (last || !timelineKeys.has(row.key))) ||
      (as !== null && row.slot_id === slotId && row.version_id === as)
  )
})

/**
 * The chat's state at `slotId` (null: the fork's end), folded from `keys` alone: enough for a write
 * that depends on a few settings, inside its own transaction.
 */
export const stateOfKeys = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string | null,
  keys: ReadonlyArray<StateEventData["key"]>
) =>
  Effect.gen(function* () {
    const [tip] =
      slotId !== null
        ? [{ tip: slotId as string | null }]
        : yield* sql<{ tip: string | null }>`SELECT tip_slot_id AS tip FROM forks
            WHERE id = ${fork ?? sql`(SELECT current_fork_id FROM chats WHERE id = ${chatId})`}`
    const at = (tip?.tip ?? null) as SlotId | null
    const rows = yield* eventsOnPath<StateEventRow>(
      sql,
      chatId,
      at,
      fork,
      "ev.key, ev.scope, ev.value_json",
      yield* displayIn(sql, chatId, at, fork),
      keys
    )
    return foldState(
      rows.map((row) => ({
        scope: row.scope,
        data: { key: row.key, value: JSON.parse(row.value_json) }
      })) as ReadonlyArray<FoldableEvent>
    ) satisfies ChatState
  })

/**
 * The events of some keys on the fork's display path through `slotId`, in fold order. `versionId`:
 * as the reply of that version sees them, its own included when another swipe is shown by now, and
 * no other swipe's of its message. Each says the message and version it is on.
 */
const eventsAsReply =
  (keys: ReadonlyArray<StateEventData["key"]>) =>
  (sql: SqlClient.SqlClient, chatId: ChatId, slotId: SlotId | null, fork: string, versionId: string | null) =>
    versionId && slotId
      ? replyStateRows(sql, chatId, slotId, fork, versionId, keys)
      : Effect.flatMap(displayIn(sql, chatId, slotId, fork), (shown) =>
          eventsOnPath<StateEventRow & Pick<ProvenancedEventRow, "slot_id" | "version_id">>(
            sql,
            chatId,
            slotId,
            fork,
            "ev.key, ev.scope, ev.value_json, ev.slot_id, ev.version_id",
            shown,
            keys,
            versionId
          )
        )
/** The stored-function events. */
export const functionEventsThrough = eventsAsReply(functionKeys)
/** The map events. */
export const boardEventsThrough = eventsAsReply(boardKeys)

/** The same branch projection as StateEventsAt, rechecked inside the writer transaction. */
export const tasksStillMatch = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string | null,
  expected: string,
  versionId?: string
) =>
  Effect.gen(function* () {
    const rows =
      versionId && slotId
        ? yield* replyStateRows(sql, chatId, slotId, fork, versionId, taskKeys)
        : yield* eventsOnPath<StateEventRow>(
            sql,
            chatId,
            slotId,
            fork,
            "ev.key, ev.scope, ev.value_json",
            yield* displayIn(sql, chatId, slotId, fork),
            taskKeys
          )
    let list: ReadonlyArray<TaskEntry> = []
    for (const row of rows)
      list = applyTaskEvent(list, { key: row.key, value: JSON.parse(row.value_json) } as TaskEvent)
    return taskSnapshot(list) === expected
  })

/** The existing assembly/editor projection, without provenance columns. */
export const stateEventsOnPath = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string | null = null
) => eventsOnPath<StateEventRow>(sql, chatId, slotId, fork, "ev.key, ev.scope, ev.value_json")

/**
 * `stateEventsOnPath` on the fork's display path (spec/MESSAGE-INSERT.md §3.1): in a fork that
 * places insertions, the events through `slotId` in display order, so an inserted message's
 * events fold between those of the messages around it. Without insertions it's
 * `stateEventsOnPath`, after one walk of the fork's lineage by parent.
 */
export const stateEventsThrough = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string | null = null
) =>
  Effect.flatMap(displayIn(sql, chatId, slotId, fork), (shown) =>
    eventsOnPath<StateEventRow>(sql, chatId, slotId, fork, "ev.key, ev.scope, ev.value_json", shown)
  )

/** `stateEventsThrough`, each with the chat's `state_seq` when it was written (null: before those were kept). */
export const stateWritesThrough = (sql: SqlClient.SqlClient, chatId: ChatId, slotId: SlotId | null, fork: string) =>
  Effect.flatMap(displayIn(sql, chatId, slotId, fork), (shown) =>
    eventsOnPath<
      StateEventRow & { readonly id: string; readonly slot_id: string | null; readonly fork_seq: number | null }
    >(sql, chatId, slotId, fork, "ev.id, ev.slot_id, ev.key, ev.scope, ev.value_json, ev.fork_seq", shown)
  )

/**
 * The cards in the cast by the card each came in as: a swap (`card.swap`) folds after the events at
 * messages, so those are stored under the card's id from before it.
 */
export const originalCards = (events: ReadonlyArray<FoldableEvent>): ReadonlyMap<string, string> => {
  const originals = new Map<string, string>(
    foldState(events.filter((e) => !branchOwned.has(e.data.key))).participants.map((id) => [id, id])
  )
  for (const { data: e } of events) {
    if (e.key !== "card.swap" || e.value.entity === e.value.replaces) continue
    const original = originals.get(e.value.replaces)
    if (original === undefined) continue
    originals.delete(e.value.replaces)
    originals.set(e.value.entity, original)
  }
  return originals
}

/**
 * Events with identity and provenance on the fork's display path, as `stateEventsThrough`.
 */
export const stateEventRowsThrough = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string | null
) =>
  Effect.flatMap(displayIn(sql, chatId, slotId, fork), (shown) =>
    eventsOnPath<ProvenancedEventRow & { readonly origin_ref: string | null }>(
      sql,
      chatId,
      slotId,
      fork,
      "ev.id, ev.origin, ev.origin_ref, ev.version_id, ev.slot_id, ev.key, ev.scope, ev.value_json",
      shown
    )
  )

/**
 * The away marks (`away.set`) that apply on the fork's display path through `slotId`, in fold
 * order, with where each was written and by whom: the timeline's away rows (contextsui CU3).
 */
export const awayEventsThrough = (sql: SqlClient.SqlClient, chatId: ChatId, slotId: SlotId | null, fork: string) =>
  Effect.map(
    Effect.flatMap(displayIn(sql, chatId, slotId, fork), (shown) =>
      eventsOnPath<ProvenancedEventRow & { readonly slot_id: string | null }>(
        sql,
        chatId,
        slotId,
        fork,
        "ev.id, ev.origin, ev.slot_id, ev.version_id, ev.key, ev.scope, ev.value_json",
        shown
      )
    ),
    (rows) => rows.filter((row) => row.key === "away.set")
  )

/**
 * The events of `keys` that apply on the fork's display path through `slotId`, in fold order,
 * with where each was written: the timeline's change markers (`db/stateMarks.ts`). The path's
 * segments and its events, as every state read; nothing per message.
 */
export const markEventsThrough = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  slotId: SlotId | null,
  fork: string,
  keys: ReadonlyArray<string>
) =>
  Effect.flatMap(displayIn(sql, chatId, slotId, fork), (shown) =>
    eventsOnPath<ProvenancedEventRow>(
      sql,
      chatId,
      slotId,
      fork,
      "ev.id, ev.origin, ev.slot_id, ev.version_id, ev.key, ev.scope, ev.value_json",
      shown,
      keys
    )
  )

/**
 * A card fork carries every note switch and audience on the path, including switches on unselected
 * versions and deleted slots: swiping or restoring later must retain those settings.
 * Keep this positional projection separate from stateEventsOnPath's public row shape.
 */
export const noteSwitchesOnPath = (sql: SqlClient.SqlClient, chatId: ChatId, slotId: SlotId | null, fork: string) =>
  Effect.flatMap(
    displayIn(sql, chatId, slotId, fork),
    (shown) => sql<{
      key: "note.activate" | "note.deactivate" | "note.audience"
      value_json: string
      slot_id: string | null
      version_id: string | null
    }>`
      ${shown === null ? pathEvents(sql, chatId, slotId) : displayEvents(sql, chatId, shown)}
      SELECT ev.key, ev.value_json, ev.slot_id, ev.version_id FROM path_events ev
      WHERE ev.key IN ('note.activate', 'note.deactivate', 'note.audience') AND ${eventApplies(sql, fork, "ev")}
      ORDER BY ${sql.literal(shown === null ? eventOrder("ev") : eventOrder("ev", "ev.position"))}`
  )
