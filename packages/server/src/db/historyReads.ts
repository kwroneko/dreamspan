import { listed } from "./listedChats.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
import { HistoryRejected, type HistoryEdit, type HistoryHit } from "@dreamspan/shared/historyApi.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import {
  inFork,
  shownIn,
  shownVersionDeletedIn,
  selectedIn,
  shownJoin,
  slotDeletedIn,
  versionDeletedIn
} from "./forkState.ts"
import { historyCurrent, historyFork, historySummaryRevision } from "./historyShared.ts"
import { pathSegments } from "./pathSegments.ts"
import { displayLength, displayPositionSql, displaySlots, pathPieces, rearranges } from "./displayPath.ts"
import { scanHistory } from "./historyScan.ts"
import { stateEventsThrough } from "./stateRead.ts"
import { displayEndOf } from "./displayPath.ts"
import { withoutPurged } from "./stateRefs.ts"
import { query } from "./tx.ts"
import { audienceScope, firstUnknownPosition, inputsKnown, viewerAudience } from "./lcmAudience.ts"
import { agentToken, characterIds } from "@dreamspan/shared/agentAudience.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { agentRows, ownedBy, stageScope } from "./lcmStage.ts"
import { pathView } from "./lcmDisplay.ts"
import { readSummary } from "./lcmReads.ts"
import type { ReadOps } from "./ops.ts"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"

export const makeHistoryReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  /**
   * The display path of a fork that places insertions (spec/MESSAGE-INSERT.md §3.3); null for
   * any other, which is read by the structural code as before, where positions are depths.
   */
  const displayPieces = (chatId: string, forkId: string, tipSlotId: string | null) =>
    Effect.gen(function* () {
      if (!(yield* rearranges(sql, chatId, forkId))) return null
      return yield* pathPieces(sql, chatId, forkId, tipSlotId)
    })
  return {
    PreviewHistory: ({ userId, chatId, forkId, search, cursor, viewer, stageId, allViews, trackSummaries }) =>
      Effect.gen(function* () {
        const fork = yield* historyFork(sql, userId, chatId, forkId)
        if (viewer?.startsWith("@agent:")) return yield* new NotFound({ entity: "summary viewer", id: viewer })
        // Summaries kept per view (unit C7): the shared ones, and a named character's own.
        const character =
          viewer === undefined
            ? undefined
            : fork.tip_slot_id === null
              ? [viewer]
              : (yield* viewerAudience(sql, chatId, fork.tip_slot_id, viewer)).identities
        // And a persistent agent's own, with the shared ones it still uses (db/lcmStage.ts).
        const identities =
          fork.tip_slot_id === null || allViews === true
            ? character
            : (yield* stageScope(
                sql,
                userId,
                chatId,
                fork.tip_slot_id,
                stageId,
                character && { identities: character }
              ))?.identities
        const token = agentToken(identities)
        const shownPath = token === undefined ? null : yield* pathView(sql, chatId, fork.tip_slot_id)
        const read = (id: string) => readSummary(sql, userId, id, undefined, undefined, shownPath ?? undefined)
        // The agent's own on this path, which decide the shared ones it no longer uses.
        const own: Array<Summary> = []
        if (token !== undefined)
          for (const row of yield* sql<{ id: string }>`SELECT s.id FROM summaries s WHERE s.chat_id=${chatId}
            AND s.sealed=1 AND s.status IN ('complete','truncated') AND ${ownedBy(sql, "s", token)}
            AND ${audienceScope(sql, "s", identities)}`)
            if (yield* historyCurrent(sql, fork, { kind: "summary_revision", targetId: row.id })) {
              const summary = yield* read(row.id)
              if (summary.status !== "superseded") own.push(summary)
            }
        // A character's view lists its own summaries, the shared ones ending before its first
        // missed message, and of those only the ones it knew every input of: never a summary
        // that could hold a scene it wasn't present for.
        const unknownFrom =
          identities === undefined || fork.tip_slot_id === null
            ? null
            : yield* firstUnknownPosition(sql, chatId, fork.tip_slot_id, identities)
        const pieces = yield* displayPieces(chatId, forkId, fork.tip_slot_id)
        const audience =
          allViews === true
            ? sql`1`
            : unknownFrom === null
              ? audienceScope(sql, "s", identities)
              : sql`${audienceScope(sql, "s", identities)} AND (${characterIds(identities) === undefined ? sql`s.audience_json IS NOT NULL` : sql`EXISTS (SELECT 1 FROM json_each(s.audience_json) m WHERE substr(m.value, 1, 7) <> '@agent:')`} OR ${sql.literal(pieces === null ? "b.depth" : displayPositionSql("b"))} < ${unknownFrom})`
        // With insertions, the windows, hits and cursor are positions on the display path.
        // Validate patterns even when the scope is empty.
        yield* scanHistory([], search)
        const hits: HistoryHit[] = []
        const summaryIds: Array<string> = []
        const tracked = () => (trackSummaries ? { summaryIds } : {})
        const kinds =
          cursor?.kind === "summary_revision"
            ? (["summary_revision"] as const)
            : (["version_replace", "summary_revision"] as const)
        for (const kind of kinds) {
          if (kind === "version_replace" && !search.messages && !search.swipes) continue
          if (kind === "summary_revision" && !search.summaries) continue
          const afterSeq = cursor?.kind === kind ? cursor.seq : 0
          const fromDepth = cursor?.kind === kind ? (cursor.depth ?? 0) : 0
          const throughDepth = fromDepth + 99
          // FTS is safe only for a complete ASCII word in literal whole-word mode. Include
          // non-ASCII texts too: JS word boundaries and unicode61 token boundaries differ.
          const term =
            !search.regex && search.wholeWord && search.pairs.every((p) => /^[A-Za-z]+$/.test(p.find))
              ? search.pairs.map((p) => '"' + p.find + '"').join(" OR ")
              : null
          type Row = {
            seq: number
            targetId: string
            beforeId: string
            before: string
            slotId: string
            depth: number
            toDepth: number
            selected: number
            level: number
          }
          const versionFilters = sql`AND NOT ${slotDeletedIn(sql, forkId, "s")} AND NOT ${versionDeletedIn(sql, forkId, "o")}
            AND v.deleted_at IS NULL AND v.purged_at IS NULL AND v.status <> 'generating'
            AND (CASE WHEN o.id=${selectedIn(sql, forkId, "s")} THEN ${search.messages ? 1 : 0} ELSE ${search.swipes ? 1 : 0} END)
            AND (${term} IS NULL OR v.seq IN (SELECT rowid FROM versions_fts WHERE versions_fts MATCH ${term ?? '""'}) OR v.content GLOB '*[^ -~]*')`
          const summaryRows = sql`SELECT r.seq, s.id AS targetId, r.id AS beforeId, r.content AS before, a.id AS slotId,
            ${sql.literal(pieces === null ? "a.depth" : displayPositionSql("a"))} AS depth,
            ${sql.literal(pieces === null ? "b.depth" : displayPositionSql("b"))} AS toDepth, 1 AS selected, s.level
          FROM summaries s JOIN slots a ON a.id=s.first_slot_id JOIN slots b ON b.id=s.last_slot_id
            JOIN summary_revisions r ON r.id=${historySummaryRevision(sql, forkId, "s")}
          WHERE s.chat_id=${chatId} AND s.sealed=1 AND s.status <> 'superseded' AND r.seq>${afterSeq} AND ${audience}`
          const summaryTerm = sql`(${trackSummaries ? 1 : 0} OR ${term} IS NULL OR r.seq IN (SELECT rowid FROM summary_revisions_fts WHERE summary_revisions_fts MATCH ${term ?? '""'}) OR r.content GLOB '*[^ -~]*')`
          const rows =
            pieces !== null
              ? kind === "version_replace"
                ? // The window's positions, inserted messages included, in display order.
                  yield* sql<Row>`
          ${displaySlots(sql, pieces, fromDepth, throughDepth)}
          SELECT o.seq, o.id AS targetId, v.id AS beforeId, v.content AS before, s.id AS slotId, d.position AS depth, d.position AS toDepth,
            o.id=${selectedIn(sql, forkId, "s")} AS selected, 0 AS level
          FROM display_slots d JOIN slots s ON s.id=d.id AND s.chat_id=${chatId}
          JOIN versions o ON ${search.messages && !search.swipes ? sql`o.id=${selectedIn(sql, forkId, "s")}` : sql`o.slot_id=s.id AND o.fork_id IS NULL`} ${shownJoin(sql, forkId)}
          WHERE (d.position>${fromDepth} OR o.seq>${afterSeq}) ${versionFilters}
          ORDER BY d.position, o.seq LIMIT 101`
                : // A summary is in the fork's history when its first and last messages are shown.
                  yield* sql<Row>`
          ${displaySlots(sql, pieces, 0, displayLength(pieces) - 1)}
          SELECT * FROM (${summaryRows} AND ${summaryTerm}) WHERE depth IS NOT NULL AND toDepth IS NOT NULL
          ORDER BY seq LIMIT 101`
              : kind === "version_replace"
                ? yield* sql<Row>`
          ${pathSegments(sql, chatId, fork.tip_slot_id, null)}
          SELECT o.seq, o.id AS targetId, v.id AS beforeId, v.content AS before, s.id AS slotId, s.depth, s.depth AS toDepth,
            o.id=${selectedIn(sql, forkId, "s")} AS selected, 0 AS level
          FROM segments g CROSS JOIN slots s ON s.chat_id=${chatId} AND s.chain_id=g.chain_id AND s.depth BETWEEN max(g.lo, ${fromDepth}) AND min(g.hi, ${throughDepth})
          JOIN versions o ON ${search.messages && !search.swipes ? sql`o.id=${selectedIn(sql, forkId, "s")}` : sql`o.slot_id=s.id AND o.fork_id IS NULL`} ${shownJoin(sql, forkId)}
          WHERE (s.depth>${fromDepth} OR o.seq>${afterSeq}) ${versionFilters}
          ORDER BY s.depth, o.seq LIMIT 101`
                : yield* sql<Row>`
          ${pathSegments(sql, chatId, fork.tip_slot_id, null)}
          ${summaryRows}
            AND EXISTS(SELECT 1 FROM segments WHERE chain_id=a.chain_id AND a.depth BETWEEN lo AND hi)
            AND EXISTS(SELECT 1 FROM segments WHERE chain_id=b.chain_id AND b.depth BETWEEN lo AND hi)
            AND ${summaryTerm}
          ORDER BY r.seq LIMIT 101`
          const page = rows.slice(0, 100)
          if (page.some((r) => r.before.length > 2_000_000))
            return yield* new HistoryRejected({ message: "A text is too large. Narrow the search." })
          const results = yield* scanHistory(
            page.map((r) => r.before),
            search
          )
          for (const [index, row] of page.entries()) {
            const result = results[index]!
            if (
              kind === "summary_revision" &&
              identities !== undefined &&
              !(yield* inputsKnown(sql, row.targetId, identities, fork.id))
            )
              continue
            if (kind === "summary_revision" && token !== undefined) {
              const summary = yield* read(row.targetId)
              if (summary.status === "superseded") continue
              if (!(yield* agentRows(sql, chatId, fork.tip_slot_id!, token, [summary], own)).length) continue
            }
            if (kind === "summary_revision") summaryIds.push(row.targetId)
            if (!result.matches.length) continue
            hits.push({ ...row, kind, after: result.after, matches: result.matches, selected: row.selected === 1 })
          }
          if (rows.length > 100)
            return {
              hits,
              ...tracked(),
              next: {
                kind,
                seq: page.at(-1)!.seq,
                ...(kind === "version_replace" ? { depth: page.at(-1)!.depth } : {})
              }
            }
          if (kind === "version_replace" && pieces !== null) {
            if (displayLength(pieces) - 1 > throughDepth)
              return { hits, ...tracked(), next: { kind, seq: 0, depth: throughDepth + 1 } }
          } else if (kind === "version_replace") {
            const [tip] = yield* sql<{ depth: number }>`SELECT depth FROM slots WHERE id=${fork.tip_slot_id}`
            if (tip && tip.depth > throughDepth)
              return { hits, ...tracked(), next: { kind, seq: 0, depth: throughDepth + 1 } }
          }
        }
        return { hits, ...tracked(), next: null }
      }).pipe(inFork(sql, chatId, forkId, null), query("PreviewHistory")),
    ListHistoryEdits: ({ userId, chatId, forkId }) =>
      Effect.gen(function* () {
        const fork = yield* historyFork(sql, userId, chatId, forkId)
        // Application rows are immutable; flattening a long fork lineage must retain history.
        const rows = yield* sql<{
          id: string
          group_id: string
          title: string
          created_at: number
          fork_id: string
          name: string | null
          workshop_chat: ChatId | null
          workshop_name: string | null
          workshop_version: string | null
          workshop_slot: string | null
          workshop_call: string | null
        }>`
        WITH RECURSIVE ancestry(id, bound) AS (
          SELECT ${forkId}, 9223372036854775807 UNION ALL
          SELECT f.parent_fork_id, min(a.bound, f.branched_at) FROM ancestry a JOIN forks f ON f.id=a.id WHERE f.parent_fork_id IS NOT NULL
         ) SELECT c.*, f.name, w.id AS workshop_chat,w.title AS workshop_name,
          coalesce((SELECT wm.id FROM versions wm WHERE wm.id=${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.version'),
            (SELECT wm.id FROM versions wm WHERE wm.rollout_id=${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.rollout' ORDER BY wm.created_at DESC,wm.id DESC LIMIT 1)) AS workshop_version,
          coalesce((SELECT ws.id FROM slots ws WHERE ws.id=${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.slot'),
            (SELECT wm.slot_id FROM versions wm WHERE wm.rollout_id=${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.rollout' ORDER BY wm.created_at DESC,wm.id DESC LIMIT 1),
            (SELECT wr.leaf_slot_id FROM rollouts wr WHERE wr.id=${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.rollout')) AS workshop_slot,
          ${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.toolCall' AS workshop_call FROM ancestry a JOIN changesets c ON c.fork_id=a.id AND c.seq<=a.bound
          JOIN forks f ON f.id=c.fork_id
          LEFT JOIN rollout_payloads p ON p.rollout_id=c.rollout_id
          LEFT JOIN chats w ON w.id=${sql.literal(sqlSnapshotMeta("p"))} ->> '$.workshop.chat' AND w.owner_user_id=${userId} AND w.deleted_at IS NULL
          WHERE c.chat_id=${chatId} ORDER BY c.created_at DESC, c.id DESC`
        return yield* Effect.forEach(rows, (row) =>
          Effect.gen(function* () {
            const raw = yield* sql<{
              id: number
              target_kind: HistoryEdit["kind"]
              target_id: string
              before_json: string
              after_json: string
            }>`SELECT * FROM changeset_items WHERE changeset_id=${row.id} ORDER BY id`
            const items = yield* Effect.forEach(raw, (item) =>
              Effect.gen(function* () {
                const before = JSON.parse(item.before_json) as { id: string; content: string; slotId: string | null }
                const after = JSON.parse(item.after_json) as { id: string; content: string }
                const current = yield* historyCurrent(sql, fork, { kind: item.target_kind, targetId: item.target_id })
                return {
                  id: item.id,
                  kind: item.target_kind,
                  targetId: item.target_id,
                  beforeId: before.id,
                  before: before.content,
                  after: after.content,
                  slotId: before.slotId,
                  applied: current?.id === after.id && current.content === after.content
                }
              })
            )
            const n = items.filter((i) => i.applied).length
            return {
              id: row.id,
              groupId: row.group_id,
              title: row.title,
              createdAt: row.created_at,
              madeIn: row.fork_id,
              madeInName: row.name ?? "Unnamed fork",
              inherited: row.fork_id !== forkId,
              status:
                n === items.length ? ("applied" as const) : n === 0 ? ("undone" as const) : ("partly undone" as const),
              items,
              ...(row.workshop_chat
                ? {
                    workshop: {
                      chatId: row.workshop_chat,
                      name: row.workshop_name ?? "Workshop",
                      versionId: row.workshop_version,
                      slotId: row.workshop_slot,
                      toolCallId: row.workshop_call ?? ""
                    }
                  }
                : {})
            }
          })
        )
      }).pipe(query("ListHistoryEdits")),
    HistoryEditCost: ({ userId, chatId, forkId, fromDepth, retainedDepth, summaryIds }) =>
      Effect.gen(function* () {
        const fork = yield* historyFork(sql, userId, chatId, forkId)
        // With insertions, `fromDepth` and `retainedDepth` are positions on the display path.
        const pieces = yield* displayPieces(chatId, forkId, fork.tip_slot_id)
        const from = Math.max(fromDepth, retainedDepth)
        const [messages] = yield* sql<{ messages: number; tokens: number }>`
        ${pieces === null ? pathSegments(sql, chatId, fork.tip_slot_id, null) : displaySlots(sql, pieces, from, displayLength(pieces) - 1)}
        SELECT count(*) AS messages,coalesce(sum((length(CAST(v.content AS BLOB))+3)/4+4),0) AS tokens
        FROM ${
          pieces === null
            ? sql`segments g CROSS JOIN slots s ON s.chat_id=${chatId} AND s.chain_id=g.chain_id AND s.depth BETWEEN max(g.lo,${from}) AND g.hi`
            : sql`display_slots d JOIN slots s ON s.id=d.id AND s.chat_id=${chatId}`
        }
        JOIN version_records v ON v.id=${shownIn(sql, forkId, "s")} WHERE NOT ${slotDeletedIn(sql, forkId, "s")} AND NOT ${shownVersionDeletedIn(sql, forkId, "v")}
        AND ${contextExcludedIn(sql, forkId)}=0 AND v.status <> 'generating'`
        const [summaries] = yield* sql<{ summaries: number; tokens: number }>`
        SELECT count(*) AS summaries,coalesce(sum(r.token_count),0) AS tokens FROM summaries s JOIN summary_revisions r ON r.id=${historySummaryRevision(sql, forkId, "s")}
        WHERE s.chat_id=${chatId} AND s.id IN (SELECT value FROM json_each(${JSON.stringify(summaryIds)}))`
        return {
          messages: messages!.messages,
          summaries: summaries!.summaries,
          tokens: messages!.tokens + summaries!.tokens
        }
      }).pipe(query("HistoryEditCost")),
    RenameHistoryTargets: ({ userId, entityId }) =>
      Effect.gen(function* () {
        const [card] =
          yield* sql`SELECT id FROM entities WHERE id=${entityId} AND owner_user_id=${userId} AND deleted_at IS NULL AND kind='card'`
        if (!card) return yield* new NotFound({ entity: "card", id: entityId })
        const forks = yield* sql<{ chatId: ChatId; forkId: ForkId; tip: SlotId | null }>`
        SELECT c.id AS chatId, f.id AS forkId, f.tip_slot_id AS tip FROM chats c JOIN forks f ON f.chat_id=c.id
        WHERE c.owner_user_id=${userId} AND ${listed(sql, "c")} AND f.deleted_at IS NULL AND f.purged_at IS NULL`
        const targets: Array<{ chatId: ChatId; forkId: ForkId }> = []
        for (const fork of forks) {
          // The fork as it stands: through its display end, an inserted message after the tip included.
          const end = yield* displayEndOf(sql, fork.chatId, { id: fork.forkId, tip_slot_id: fork.tip })
          const events = yield* stateEventsThrough(sql, fork.chatId, end as SlotId | null, fork.forkId)
          const parsed = events.map((e) => ({
            scope: e.scope,
            data: { key: e.key, value: JSON.parse(e.value_json) }
          })) as FoldableEvent[]
          const state = foldState(yield* withoutPurged(sql, parsed))
          if (state.participants.includes(entityId)) targets.push({ chatId: fork.chatId, forkId: fork.forkId })
        }
        return targets
      }).pipe(query("RenameHistoryTargets"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
