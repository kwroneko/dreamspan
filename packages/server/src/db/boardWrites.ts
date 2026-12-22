// The map writes (ops.ts, BoardWriteOps). A document never changes: a change writes the new one and
// small `board.*` events naming it, so forks, swipes, Resume and deleted messages treat maps as they
// do every other state. Each change names the revision it replaces, checked in its transaction.
import type { Board, BoardChange } from "@dreamspan/shared/board.ts"
import { boardMediaIds, boardProblem, boardSetSizeProblem } from "@dreamspan/shared/boardEngine.ts"
import { BoardRefused } from "@dreamspan/shared/boardsApi.ts"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { canonicalJson } from "@dreamspan/shared/editing.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { promoteBackgroundMedia } from "./backgroundMedia.ts"
import type { Bin } from "./bin.ts"
import { boardRevision, sha256 } from "./boardRevision.ts"
import { makeBoardQueries } from "./boards.ts"
import { eventApplies, selectionIn } from "./forkState.ts"
import { makeGraphWrites } from "./graphWrites.ts"
import { toolMediaHeldBy } from "./media.ts"
import { NotFound, type WriteOps } from "./ops.ts"
import { effectRef, rolloutTarget } from "./rolloutEffects.ts"
import { transaction } from "./tx.ts"

const refuse = (reason: BoardRefused["reason"], message: string, currentRevision?: string) =>
  new BoardRefused({ reason, message, ...(currentRevision === undefined ? {} : { currentRevision }) })

/** Where a change goes; `reply` when it is a run's own, made in the version it writes. */
interface Target {
  readonly chatId: ChatId
  readonly forkId: ForkId
  readonly slotId: SlotId | null
  readonly reply?: { readonly versionId: VersionId; readonly ref: string }
}

export const makeBoardWrites = (sql: SqlClient.SqlClient, drafts: Bin["drafts"]) => {
  const graph = makeGraphWrites(sql, drafts, false, false, true)
  const { positionOf, boardsAt, boardSet, boardSetBytes } = makeBoardQueries(sql)

  /** A document is checked once, as it comes in and before the transaction; a stored one never again. */
  const checking =
    (change: BoardChange) =>
    <A, E, R>(write: Effect.Effect<A, E, R>) =>
      Effect.suspend((): Effect.Effect<A, E | BoardRefused, R> => {
        const problem = change.board === undefined ? null : boardProblem(change.board)
        return problem === null ? write : Effect.fail(refuse("invalid", problem))
      })

  /** Images a map shows are the account's from then on, so no cleanup takes one an earlier map has. */
  const holdImages = (userId: UserId, board: Board) =>
    Effect.forEach(
      new Set(boardMediaIds(board)),
      (mediaId) =>
        Effect.gen(function* () {
          const [held] = yield* sql`SELECT 1 FROM media_assets m WHERE m.id = ${mediaId}
            AND m.mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
            AND ${toolMediaHeldBy(sql, "m.id", userId)}`
          if (!held) return yield* new NotFound({ entity: "media", id: mediaId })
          yield* sql`INSERT INTO media_refs ${sql.insert({ media_id: mediaId, owner_user_id: userId })}
            ON CONFLICT DO NOTHING`
          yield* promoteBackgroundMedia(sql, userId, mediaId)
        }),
      { discard: true }
    )

  /**
   * Whose a user's change at this message is. One to a map that a swipe of the message changed goes
   * with the swipe shown: written for the message, it would reach the other swipes, which never had
   * that map, or have it otherwise. Any other is the message's, and stays when it's swiped.
   */
  const ownerOf = Effect.fnUntraced(function* ({ chatId, forkId, slotId, reply }: Target) {
    if (reply !== undefined) return () => reply.versionId as string | null
    if (slotId === null) return () => null
    const swiped = yield* sql<{ key: string; board: string | null }>`
      SELECT e.key, e.value_json ->> '$.board' AS board FROM state_events e
      WHERE e.chat_id = ${chatId} AND e.slot_id = ${slotId} AND e.version_id IS NOT NULL
        AND e.key IN ('board.put', 'board.remove', 'board.active') AND ${eventApplies(sql, forkId, "e")}`
    const shown = swiped.length === 0 ? null : ((yield* selectionIn(sql, forkId, slotId))?.version_id ?? null)
    return (data: StateEventData) => {
      const { board } = data.value as { readonly board: string | null }
      const touched = swiped.some(
        (one) => (board !== null && one.board === board) || (data.key === "board.active" && one.key === "board.active")
      )
      return touched ? shown : null
    }
  })

  const applyChange = Effect.fnUntraced(function* (userId: UserId, at: Target, change: BoardChange, operation: string) {
    const versionId = at.reply?.versionId ?? null
    const before = yield* boardsAt(at, versionId)
    const current = boardRevision(before)
    if (change.revision !== current)
      return yield* refuse("stale", "The maps changed since that revision. Read them again first.", current)
    const ownerFor = yield* ownerOf(at)
    const write = (data: StateEventData) =>
      graph.insertStateEvent(userId, at.chatId, at.slotId, ownerFor(data), null, data, at.forkId, {
        origin: at.reply === undefined ? "user" : "rollout",
        ref: at.reply?.ref ?? null
      })

    const { board, remove, active } = change
    const docs = new Map(before?.list.map((one) => [one.id, one.doc]))
    let shown = before?.active ?? null
    if (remove !== undefined) {
      if (!docs.delete(remove)) return yield* refuse("missing", `There is no map "${remove}" here.`, current)
      yield* write({ key: "board.remove", value: { board: remove } })
      if (shown === remove) shown = null
    }
    if (board !== undefined) {
      if (board.id === remove) return yield* refuse("invalid", "One change can't both save and remove a map.")
      const json = canonicalJson(board)
      const doc = sha256(json)
      if (docs.get(board.id) !== doc) {
        yield* holdImages(userId, board)
        yield* sql`INSERT INTO story_boards ${sql.insert({
          chat_id: at.chatId,
          id: doc,
          byte_size: Buffer.byteLength(json, "utf8"),
          created_at: Date.now(),
          doc_json: json
        })} ON CONFLICT DO NOTHING`
        yield* write({ key: "board.put", value: { board: board.id, name: board.name, doc } })
        docs.set(board.id, doc)
      }
    }
    if (active !== undefined && active !== shown) {
      if (active !== null && !docs.has(active))
        return yield* refuse("missing", `There is no map "${active}" here.`, current)
      yield* write({ key: "board.active", value: { board: active } })
    }

    // Read back as everyone will; a refusal takes the whole change with it. Taking a map away is
    // never refused for what the others hold: swipes can bring more together than one save may.
    const after = yield* boardsAt(at, versionId)
    if (board !== undefined && after !== undefined) {
      const problem = boardSetSizeProblem(after.list.length, yield* boardSetBytes(at.chatId, after))
      if (problem !== null) return yield* refuse("limit", problem, current)
    }
    const set = yield* boardSet(at.chatId, after, operation)
    return { set, changed: set.revision !== current }
  })

  return {
    ChangeBoard: ({ userId, chatId, forkId, leafSlotId, change }) =>
      Effect.gen(function* () {
        const position = yield* positionOf(userId, { chatId, forkId, leafSlotId })
        if (!position.story) return yield* refuse("read_only", "Only a story has maps.")
        // Saving doesn't start the chat, so a sweep of unused new-chat pages would take the map.
        if (position.pending)
          return yield* refuse("read_only", "Start the chat before saving a map: it has no first message yet.")
        if (position.slotId !== position.end)
          return yield* refuse(
            "stale",
            "The story has moved on since these maps were shown. Open them again.",
            boardRevision(yield* boardsAt({ ...position, slotId: position.end }))
          )
        return yield* applyChange(userId, position, change, "ChangeBoard")
      }).pipe(transaction(sql, "ChangeBoard"), checking(change)),

    ApplyBoardEffect: ({ userId, rolloutId, toolCallId, change, result }) =>
      Effect.gen(function* () {
        const target = yield* rolloutTarget(sql, userId, rolloutId)
        const at = {
          chatId: target.chat_id as ChatId,
          forkId: (yield* positionOf(userId, {
            chatId: target.chat_id as ChatId,
            forkId: target.fork_id as ForkId | null,
            leafSlotId: target.slot_id as SlotId
          })).forkId,
          slotId: target.slot_id as SlotId,
          reply: { versionId: target.version_id as VersionId, ref: effectRef(rolloutId, toolCallId) }
        } satisfies Target
        const [receipt] = yield* sql`SELECT 1 FROM rollout_receipts
          WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (receipt) {
          const [made] = yield* sql`SELECT 1 FROM state_events WHERE chat_id = ${at.chatId}
            AND origin_ref = ${at.reply.ref} AND key IN ('board.put', 'board.remove', 'board.active') LIMIT 1`
          if (!made) return yield* refuse("invalid", "This call already has its answer, and changed no map.")
          return yield* boardSet(at.chatId, yield* boardsAt(at, at.reply.versionId), "ApplyBoardEffect")
        }
        if (target.status !== "running" && target.status !== "created")
          return yield* new NotFound({ entity: "running rollout", id: rolloutId })
        if (chatKinds.get(target.chat_kind)?.allowsOutside !== false)
          return yield* refuse("read_only", "Only a story has maps.")
        // A story's helper only reads (agent/subagents.ts), whatever tool it was offered.
        if (target.role === "subagent")
          return yield* refuse("read_only", "A story's helper can read maps, not change them.")
        const { set, changed } = yield* applyChange(userId, at, change, "ApplyBoardEffect")
        // Names and pieces can be what the player hasn't found yet: the default says none of them.
        const text =
          result ?? `${changed ? "Story maps updated." : "The story maps already were so."} Revision: ${set.revision}`
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: toolCallId,
          result_json: JSON.stringify(text),
          created_at: Date.now()
        })}`
        return set
      }).pipe(transaction(sql, "ApplyBoardEffect"), checking(change))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
}
