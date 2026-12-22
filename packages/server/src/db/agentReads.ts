import { resolveSummaryModel } from "../assembler/summaryModel.ts"
import { lcmPath } from "./lcmPath.ts"
import {
  hydratePayloadJson,
  hydratePayloadPairs,
  hydratePayloadValue,
  sqlSentMeta,
  sqlSnapshotMeta
} from "./rolloutPayloadCodec.ts"
import { rolloutBudget } from "../agent/rolloutBudget.ts"
import { recoveredOperationText } from "./operationReceipts.ts"
import { continuityEffectsReason, toRolloutEffect, withNoteChats } from "./workshopEffects.ts"
import { WorkerAssembler } from "../assembler/assembler.ts"
import { prepareTextTokens } from "../assembler/textTokens.ts"
import type { AssembledRequest, ModelInput, StageWire, WireContext } from "../assembler/types.ts"
import { sliceTranscriptStages, stageBoundaryMessage } from "../agent/workflowEngine.ts"
import { activeNativeRunCompaction, prefixWithoutHistory } from "../agent/compaction.ts"
import { compactionScopeForModel } from "../providers/compaction.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
// Agent rollouts' reads (spec/AGENTIC.md §5): a version's steps, projected from its stored
// transcript with the tools its snapshot froze, as the live display projects the running one;
// the same transcript verbatim for the run inspector; and a chat's Activity, its model work
// that made no message, from the usage ledger.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import type { ActivityCursor, ActivityRow, ContractOutcome, ContractRecord, CutSpan } from "@dreamspan/shared/agent.ts"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { withRunJs } from "../agent/javascript/frozenTools.ts"
import { placedSteps, stepsOf } from "../agent/steps.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { pairedLoads } from "../agent/toolLoading.ts"
import { type ImageGenerationMeta, NotFound, type ReadOps } from "./ops.ts"
import { STRETCH_VIEW } from "@dreamspan/shared/knowledge.ts"
import { pathPieces, positionOf, rearranges } from "./displayPath.ts"
import { shownIn, slotDeletedIn } from "./forkState.ts"
import { runRecords } from "./frozenRunTools.ts"
import { forkThrough } from "./forks.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
import { pathSegments } from "./pathSegments.ts"
import { makeLibraryQueries } from "./library.ts"
import { REPLACEABLE_CARD_FIELDS } from "@dreamspan/shared/docs/note.ts"
import { childCalls } from "./scriptJournal.ts"
import { query } from "./tx.ts"
import { recordedPromptTotalSql } from "./requestInput.ts"
import { transcriptEntries } from "./transcriptEntries.ts"
import { withSubagents } from "./subagents.ts"
import { workshopDefaultsOf } from "./workshopDefaults.ts"
import { contractAttempts, underSendContract } from "../agent/contract.ts"
import { knowsSql, readKnowers } from "./knowers.ts"
import { threadStretches } from "./threadStretches.ts"
import { stageLcmState } from "@dreamspan/shared/stageLcm.ts"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { readBackgroundHolds } from "./backgroundMedia.ts"
import { stateEventRowsThrough } from "./stateRead.ts"
import { withoutPurged } from "./stateRefs.ts"
import { eventApplies, imageExcludedIn, originalSql } from "./forkState.ts"
import type { CardDoc } from "@dreamspan/shared/docs/card.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { resolveLcm } from "@dreamspan/shared/lcmSettings.ts"
import { sqlSources } from "./assemblySources.ts"
import { AssemblySources } from "../assembler/pipeline.ts"
import { inFork } from "./forkState.ts"
import { withAssemblyModules } from "../assembler/modules.ts"
import type { McpCallRow } from "./mcpRows.ts"

/**
 * The outcome the run's end recorded, over the transcript's own: only the run knows it was
 * stopped, failed or capped. While it runs, its outcome stays open until the ending is recorded.
 */
const recordedOutcome = (
  record: ContractRecord,
  row: { readonly status: string; readonly outcome: ContractOutcome | null }
): ContractRecord => ({
  ...record,
  outcome: row.outcome ?? (row.status === "running" ? null : row.status === "stopped" ? "stopped" : record.outcome)
})

/** The names a request's context used (`AssembledRequest.names`), for the contract's records. */
const contextNames = (json: string | null): Array<string> => {
  if (json === null) return []
  const names = JSON.parse(json) as { user?: string; char?: string; group?: ReadonlyArray<string> }
  return [...new Set([names.user ?? "", names.char ?? "", ...(names.group ?? [])].filter((n) => n.trim() !== ""))]
}
import { markSubagentEffects } from "./subagentEffects.ts"
import { withReversions } from "./changeReversals.ts"

/** At most this many full-text matches in the chat, SearchChat starts from them. */
const FEW = 2000

/**
 * The spans resuming dropped (`rollout_branches`), each placed where the kept transcript ends
 * (`fork_index`, a message index) as an index into the entries.
 */
const cutSpans = (
  messages: ReadonlyArray<AgentMessage>,
  branches: ReadonlyArray<{ readonly reason: string; readonly fork_index: number; readonly messages_json: string }>,
  tools: number,
  turnCap: number
): Array<CutSpan> =>
  branches.flatMap((b) => {
    if (b.reason !== "resume" && b.reason !== "edit") return []
    const before = messages.slice(0, b.fork_index)
    const requests = before.filter((m) => m.role === "assistant").length
    return [
      {
        reason: b.reason,
        at: transcriptEntries(before, tools, turnCap).length,
        entries: transcriptEntries(
          JSON.parse(b.messages_json) as ReadonlyArray<AgentMessage>,
          tools,
          turnCap,
          [],
          requests
        )
      }
    ]
  })

/** A sum, or null when any row's count is unknown: unknown is never zero. */
const known = (column: string) => `CASE WHEN count(${column}) = count(*) THEN sum(${column}) END`

interface ActivitySqlRow {
  readonly gid: string
  readonly kind: ActivityRow["kind"]
  readonly started: number
  readonly ended: number | null
  readonly requests: number
  readonly running: number
  readonly input: number | null
  readonly input_total: number | null
  readonly cache_read: number | null
  readonly cache_write: number | null
  readonly output: number | null
  readonly cost: number | null
  readonly currency: string | null
  readonly estimated: number
  readonly status: string | null
  readonly model: string | null
  readonly connection: string | null
  readonly summary_id: string | null
  readonly summary_revision_id: string | null
  readonly slot_id: string | null
}

const listActivity = (
  sql: SqlClient.SqlClient,
  { userId, chatId, before, limit }: { userId: UserId; chatId: ChatId; before: ActivityCursor; limit: number }
) =>
  // One row a rollout and purpose (a judgment rides on the reply's rollout), or a request without
  // a rollout; the last request names the model and the status. Reads the chat's ledger by its index.
  sql.unsafe<ActivitySqlRow>(
    `WITH g AS (
      SELECT coalesce(q.rollout_id, q.id) AS gid, q.rollout_id AS rollout_id, q.purpose AS kind,
        min(q.started_at) AS started, max(q.ended_at) AS ended, count(*) AS requests,
        sum(q.status = 'running') AS running,
        ${known("q.input_uncached")} AS input, ${known("q.cache_read")} AS cache_read,
        CASE WHEN count(${recordedPromptTotalSql("q.")}) > 0 THEN
          ${known(`coalesce(${recordedPromptTotalSql("q.")}, q.input_uncached + coalesce(q.cache_read, 0) + coalesce(q.cache_write, 0))`)}
        END AS input_total,
        ${known("q.cache_write")} AS cache_write, ${known("q.output")} AS output,
        CASE WHEN count(q.cost) = count(*) AND count(DISTINCT q.cost_currency) <= 1 THEN sum(q.cost) END AS cost,
        max(q.cost_currency) AS currency, max(q.usage_source = 'estimated') AS estimated,
        max(q.version_id) AS version_id
      FROM llm_requests q
      WHERE q.chat_id = ? AND q.owner_user_id = ? AND q.purpose NOT IN ('generation', 'workshop', 'test')
      GROUP BY gid, q.purpose
      HAVING (min(q.started_at), gid, q.purpose) < (?, ?, ?)
      ORDER BY started DESC, gid DESC, kind DESC
      LIMIT ?
    ), last AS (
      SELECT g.*, (
        SELECT q.id FROM llm_requests q
        WHERE (g.rollout_id IS NULL AND q.id = g.gid) OR (q.rollout_id = g.rollout_id AND q.purpose = g.kind)
        ORDER BY q.started_at DESC, q.id DESC LIMIT 1
      ) AS last_id FROM g
    )
    SELECT last.gid, last.kind, last.started, last.ended, last.requests, last.running, last.input, last.input_total,
      last.cache_read, last.cache_write, last.output, last.cost, last.currency, last.estimated,
      q.status AS status, q.model_key AS model, c.name AS connection,
      CASE WHEN last.rollout_id IS NOT NULL AND last.kind IN ('summarize', 'condense') THEN coalesce(
        (SELECT sr.summary_id FROM summary_revisions sr WHERE sr.rollout_id = last.rollout_id LIMIT 1),
        (SELECT s.id FROM summaries s WHERE s.rollout_id = last.rollout_id LIMIT 1)
      ) END AS summary_id,
      CASE WHEN last.rollout_id IS NOT NULL AND last.kind IN ('summarize', 'condense') THEN
        (SELECT sr.id FROM summary_revisions sr WHERE sr.rollout_id = last.rollout_id LIMIT 1)
      END AS summary_revision_id,
      CASE WHEN last.kind = 'decision' THEN coalesce(
        (SELECT v.slot_id FROM versions v WHERE v.id = last.version_id AND v.deleted_at IS NULL),
        (SELECT r.slot_id FROM rollouts r WHERE r.id = last.rollout_id)
      ) END AS slot_id
    FROM last JOIN llm_requests q ON q.id = last.last_id LEFT JOIN connections c ON c.id = q.connection_id
    UNION ALL
    SELECT r.id AS gid,'edit' AS kind,coalesce(r.started_at,r.created_at) AS started,r.completed_at AS ended,
      0 AS requests,0 AS running,0 AS input,NULL AS input_total,0 AS cache_read,0 AS cache_write,0 AS output,0 AS cost,
      NULL AS currency,0 AS estimated,CASE WHEN r.status='completed' THEN 'complete' ELSE r.status END AS status,
      NULL AS model,NULL AS connection,NULL AS summary_id,NULL AS summary_revision_id,NULL AS slot_id
    FROM rollouts r JOIN chats c ON c.id=r.chat_id
    WHERE r.chat_id=? AND c.owner_user_id=? AND c.deleted_at IS NULL AND r.kind='edit'
      AND NOT EXISTS(SELECT 1 FROM llm_requests q WHERE q.rollout_id=r.id)
      AND (coalesce(r.started_at,r.created_at),r.id,'edit') < (?,?,?)
    ORDER BY started DESC,gid DESC,kind DESC LIMIT ?`,
    [
      chatId,
      userId,
      before.startedAt,
      before.id,
      before.kind,
      limit,
      chatId,
      userId,
      before.startedAt,
      before.id,
      before.kind,
      limit
    ]
  )

const activityRow = (row: ActivitySqlRow): ActivityRow => ({
  id: row.gid,
  kind: row.kind,
  status: row.running > 0 ? "running" : (row.status ?? "unknown"),
  model: row.model,
  connection: row.connection,
  startedAt: row.started,
  endedAt: row.running > 0 ? null : row.ended,
  requests: row.requests,
  ...(row.input_total === null ? {} : { inputTotal: row.input_total }),
  input: row.input,
  cacheRead: row.cache_read,
  cacheWrite: row.cache_write,
  output: row.output,
  cost: row.cost === null ? null : { amount: row.cost, currency: row.currency ?? "USD" },
  estimated: row.estimated === 1,
  summaryId: row.summary_id,
  summaryRevisionId: row.summary_revision_id,
  slotId: row.slot_id
})

export const makeAgentReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const lib = makeLibraryQueries(sql)
  const assembler = yield* WorkerAssembler
  return {
    AgentCards: ({ userId, chatId, entityIds, bindings }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (chat?.n !== 1) return yield* new NotFound({ entity: "chat", id: chatId })
        const cards = []
        for (const entityId of [...new Set(entityIds)].slice(0, 200)) {
          const library = yield* lib.cardLibraryRef(userId, entityId)
          if (library === null) continue
          const bound = bindings[entityId]
          const binding =
            bound && (bound.ref !== null || bound.revision !== null)
              ? { ref: bound.ref ?? undefined, revision: bound.revision ?? undefined }
              : undefined
          const used = yield* lib.cardInChat(userId, chatId, entityId, binding)
          const doc = yield* lib.loadDoc(used?.revisionId ?? library.head_revision_id)
          const text = (v: unknown) => (typeof v === "string" ? v : "")
          const editable = Array.isArray(doc["agent_editable_fields"]) ? doc["agent_editable_fields"] : []
          cards.push({
            entityId,
            name: text(doc["nickname"]) || text(doc["name"]),
            fields: Object.fromEntries(REPLACEABLE_CARD_FIELDS.map((f) => [f, text(doc[f])])),
            editableFields: editable.filter((f): f is string => typeof f === "string")
          })
        }
        return cards
      }).pipe(query("AgentCards")),

    RolloutSteps: ({ userId, versionId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          readonly transcript: string | null
          readonly tools: string | null
          readonly sent_meta: string | null
          readonly running: number
          readonly rollout_id: string
        }>`
          SELECT p.transcript_json AS transcript,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.tools') AS tools,
            ${sql.literal(sqlSentMeta("p"))} AS sent_meta,
            r.status IN ('pending', 'created', 'running') AS running, r.id AS rollout_id
          FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          JOIN rollouts r ON r.id = v.rollout_id LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE v.id = ${versionId} AND c.owner_user_id = ${userId}
            AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "version", id: versionId })
        const sidecarRows = yield* sql<{
          readonly id: string
          readonly status: string
          readonly agent_handle: string | null
          readonly transcript: string | null
          readonly tools: string | null
          readonly sidecar_meta: string | null
        }>`
          SELECT r.id, r.status, r.agent_handle, p.transcript_json AS transcript,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.tools') AS tools,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.sidecar') AS sidecar_meta
          FROM rollouts r LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE r.spawned_by_rollout_id = ${row.rollout_id} AND r.role = 'sidecar'
          ORDER BY r.started_at ASC, r.id ASC`

        const messages = row.transcript ? (JSON.parse(row.transcript) as ReadonlyArray<AgentMessage>) : []
        const tools = row.tools ? (JSON.parse(row.tools) as ReadonlyArray<FrozenTool>) : []
        const records = yield* runRecords(sql, row.rollout_id, messages)
        const hasStageMarkers = messages.some((m) => {
          const role = (m as { readonly role?: unknown }).role
          return role === "rpStage" || role === "rpSplitPhase"
        })

        // Single-stage / workshop / legacy rollouts without stage markers or background stages
        // return the exact untagged RolloutStep[] expected by existing callers.
        if (!hasStageMarkers && sidecarRows.length === 0) {
          if (!row.transcript) return []
          return yield* withSubagents(
            sql,
            row.rollout_id,
            stepsOf(messages, withRunJs(tools, records.own), row.running === 0, versionId),
            messages
          )
        }

        const stagePhaseById = new Map<string, string>()
        if (row.sent_meta) {
          try {
            const parsed = JSON.parse(row.sent_meta) as {
              readonly stages?: Record<string, { readonly phase?: string }>
            }
            if (parsed.stages) {
              for (const [sid, meta] of Object.entries(parsed.stages)) {
                if (typeof meta?.phase === "string") stagePhaseById.set(sid, meta.phase)
              }
            }
          } catch {
            // Ignore malformed sent_meta.
          }
        }

        const outSteps: Array<import("@dreamspan/shared/agent.ts").RolloutStep> = []
        if (messages.length > 0) {
          const segments = hasStageMarkers ? sliceTranscriptStages(messages) : []
          if (segments.length > 0) {
            const replyIdx = segments.findIndex((s) => s.kind === "reply")
            const parentRaw: Array<import("@dreamspan/shared/agent.ts").RolloutStep> = []
            for (let i = 0; i < segments.length; i++) {
              const seg = segments[i]!
              const recordedPhase = stagePhaseById.get(seg.stageId) ?? seg.phase
              const position: "upstream" | "reply" | "downstream" =
                seg.kind === "reply"
                  ? "reply"
                  : recordedPhase === "prep"
                    ? "upstream"
                    : recordedPhase === "post"
                      ? "downstream"
                      : replyIdx >= 0 && i > replyIdx
                        ? "downstream"
                        : "upstream"
              const segMsgs: ReadonlyArray<AgentMessage> = [
                stageBoundaryMessage({ stageId: seg.stageId, stageName: seg.stageName, kind: seg.kind }),
                ...seg.messages
              ]
              const segTools = withRunJs(tools, records.stage(seg.stageId))
              const segSteps = stepsOf(segMsgs, segTools, row.running === 0, versionId)
              const stageTag = { id: seg.stageId, name: seg.stageName, kind: seg.kind, position }
              for (const step of segSteps) parentRaw.push({ ...step, stage: stageTag })
            }
            const enriched = yield* withSubagents(sql, row.rollout_id, parentRaw, messages)
            outSteps.push(...enriched)
          } else {
            const raw = yield* withSubagents(
              sql,
              row.rollout_id,
              stepsOf(messages, withRunJs(tools, records.own), row.running === 0, versionId),
              messages
            )
            const replyTag = { id: "reply", name: "Reply", kind: "reply" as const, position: "reply" as const }
            for (const step of raw) outSteps.push({ ...step, stage: replyTag })
          }
        }

        // Keep the latest linked child rollout per background stageId (preserving first-seen order).
        const latestByStage = new Map<
          string,
          {
            readonly id: string
            readonly stageId: string
            readonly stageName: string
            readonly status: string
            readonly transcript: string | null
            readonly tools: string | null
          }
        >()
        for (const sc of sidecarRows) {
          let stageId = sc.agent_handle || "sidecar"
          let stageName = sc.agent_handle || "Sidecar"
          if (sc.sidecar_meta) {
            try {
              const meta = JSON.parse(sc.sidecar_meta) as { readonly stageId?: string; readonly stageName?: string }
              if (meta.stageId) stageId = meta.stageId
              if (meta.stageName) stageName = meta.stageName
            } catch {
              // Fall back to agent_handle.
            }
          }
          latestByStage.set(stageId, {
            id: sc.id,
            stageId,
            stageName,
            status: sc.status,
            transcript: sc.transcript,
            tools: sc.tools
          })
        }
        for (const sc of latestByStage.values()) {
          if (!sc.transcript) continue
          const scMessages = JSON.parse(sc.transcript) as ReadonlyArray<AgentMessage>
          const scRecords = yield* runRecords(sql, sc.id, scMessages)
          const scTools = withRunJs(sc.tools ? (JSON.parse(sc.tools) as ReadonlyArray<FrozenTool>) : [], scRecords.own)
          const scFinal = sc.status !== "running" && sc.status !== "pending" && sc.status !== "created"
          const scSteps = yield* withSubagents(sql, sc.id, stepsOf(scMessages, scTools, scFinal, versionId), scMessages)
          const stageTag = {
            id: sc.stageId,
            name: sc.stageName,
            kind: "stage" as const,
            position: "background" as const
          }
          for (const step of scSteps) outSteps.push({ ...step, stage: stageTag })
        }

        return outSteps
      }).pipe(query("RolloutSteps")),

    HistoryProjectionNeeded: ({ userId, chatId, forkId, leafSlotId, viewers }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ current_fork_id: string | null }>`
          SELECT current_fork_id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const fork = forkId ?? (yield* forkThrough(sql, chatId, leafSlotId, chat.current_fork_id))?.id ?? null
        const [position] = yield* sql`
          SELECT 1 FROM forks f JOIN slots s ON s.chat_id = f.chat_id
          WHERE f.id = ${fork} AND f.chat_id = ${chatId} AND f.deleted_at IS NULL AND s.id = ${leafSlotId}`
        if (!position) return yield* new NotFound({ entity: "history position", id: chatId })
        // Joins are few. Locate just their slots among structural runs and placed insertions;
        // no message windows, selected prose, swipe scan or writer operation.
        const joins = yield* sql<{ id: string; chain_id: string; depth: number; timelines: string }>`
          SELECT s.id, s.chain_id, s.depth, m.timelines FROM chat_merges m JOIN slots s ON s.id = m.slot_id
          WHERE m.chat_id = ${chatId} AND NOT ${slotDeletedIn(sql, fork, "s")}`
        if (joins.length === 0) return false
        const pieces = yield* pathPieces(sql, chatId, fork, leafSlotId)
        const onPath = joins.filter(
          (j) => positionOf(pieces, { id: j.id, chainId: j.chain_id, depth: j.depth }) !== null
        )
        if (onPath.length === 0 || (viewers.includes(STRETCH_VIEW) && !onPath.some((j) => j.timelines === "separate")))
          return false
        const known = yield* knowsSql(sql, viewers, fork, true, leafSlotId)
        // readKnowers exempts a selected join's own speaker from fork-away corrections too.
        const [row] = yield* sql`
          SELECT 1 FROM json_each(${JSON.stringify(onPath.map((j) => j.id))}) asked
          CROSS JOIN slots s ON s.id = asked.value
          CROSS JOIN version_records v ON v.id = ${shownIn(sql, fork, "s")}
          WHERE v.status NOT IN ('generating', 'failed')
            AND (${known} OR v.speaker_entity_id IN (SELECT value FROM json_each(${JSON.stringify(viewers)})))
            AND NOT ${contextExcludedIn(sql, fork, "s")}
            AND EXISTS (SELECT 1 FROM chat_merges m JOIN chat_merge_messages mm ON mm.merge_id = m.id
              WHERE m.slot_id = s.id AND mm.included = 'verbatim' AND
                (EXISTS (SELECT 1 FROM json_each(coalesce(mm.knowers_json,
                  (SELECT json_group_array(c.value ->> 'entity') FROM json_each(m.cast_json) c
                    WHERE c.value ->> 'from' <> 'destination'))) k
                  WHERE k.value IN (SELECT value FROM json_each(${JSON.stringify(viewers)})))
                OR ${viewers.includes(STRETCH_VIEW) ? sql`m.timelines <> 'separate'` : sql`0`}))
          LIMIT 1`
        return row !== undefined
      }).pipe(query("HistoryProjectionNeeded")),

    SearchChat: ({ userId, chatId, forkId, leafSlotId, tokens, before, limit, viewers, ordinaryOnly }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ readonly current_fork_id: string | null }>`
          SELECT current_fork_id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const fork = forkId ?? (yield* forkThrough(sql, chatId, leafSlotId, chat.current_fork_id))?.id ?? null
        if (fork === null) return yield* new NotFound({ entity: "fork", id: chatId })
        if (yield* rearranges(sql, chatId, fork)) return null
        // FTS indexes a join as one text: the tools read it row by row, each row as its viewer
        // knew it (spec/THREADS.md §11), so a merged chat is searched over its path.
        const [merged] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM chat_merges WHERE chat_id = ${chatId}`
        if (merged!.n > 0 && !ordinaryOnly) return null
        // Each token as the start of a word, quoted so FTS syntax in it is only text.
        const match = tokens.length ? tokens.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" AND ") : null
        type Row = {
          readonly position: number
          readonly speaker: string | null
          readonly writer: string
          readonly macro_mode: string
          readonly content: string
        }
        const shown = sql`(${before} IS NULL OR s.depth < ${before})
            AND ${ordinaryOnly ? sql`NOT EXISTS (SELECT 1 FROM chat_merges m WHERE m.slot_id = s.id)` : sql`1`}
            AND v.status NOT IN ('generating', 'failed') AND v.id = ${shownIn(sql, fork, "s")}
            AND NOT ${slotDeletedIn(sql, fork, "s")} AND NOT ${contextExcludedIn(sql, fork, "s")}
            AND ${viewers == null ? sql`1` : yield* knowsSql(sql, viewers, fork, false, leafSlotId)}`
        const onPath = sql`EXISTS (SELECT 1 FROM segments g WHERE g.chain_id = s.chain_id AND s.depth BETWEEN g.lo AND g.hi)`
        // Few matches in the whole chat (a rare word): start from them, each checked against the
        // path, with the path's template messages (matched once their names are filled in). Many
        // (a common word): walk the path newest first until the limit [P: 2,000].
        const [few] =
          match === null
            ? [{ n: Infinity }]
            : yield* sql<{ readonly n: number }>`
                SELECT count(*) AS n FROM (SELECT 1 FROM versions_fts WHERE versions_fts MATCH ${match} LIMIT ${FEW + 1})`
        const rows =
          match !== null && few!.n <= FEW
            ? yield* sql<Row>`
                ${pathSegments(sql, chatId, leafSlotId, null)},
                -- Materialized first, so the visibility checks run once per candidate only.
                candidates(seq) AS MATERIALIZED (
                  SELECT rowid FROM versions_fts WHERE versions_fts MATCH ${match}
                  UNION
                  SELECT v.seq FROM segments g
                  CROSS JOIN slots s ON s.chain_id = g.chain_id AND s.depth BETWEEN g.lo AND g.hi
                  CROSS JOIN versions v ON v.slot_id = s.id
                  WHERE v.macro_mode = 'template')
                SELECT s.depth AS position, v.speaker_entity_id AS speaker, v.writer, v.macro_mode, v.content
                FROM candidates h CROSS JOIN version_records v ON v.seq = h.seq CROSS JOIN slots s ON s.id = v.slot_id
                WHERE s.chat_id = ${chatId} AND ${onPath} AND ${shown}
                ORDER BY position DESC LIMIT ${limit}`
            : yield* sql<Row>`
                ${pathSegments(sql, chatId, leafSlotId, null)}
                SELECT s.depth AS position, v.speaker_entity_id AS speaker, v.writer, v.macro_mode, v.content
                FROM version_records v JOIN slots s ON s.id = v.slot_id
                WHERE s.chat_id = ${chatId}
                  AND ${match === null ? sql`1` : sql`(v.seq IN (SELECT rowid FROM versions_fts WHERE versions_fts MATCH ${match}) OR v.macro_mode = 'template')`}
                  AND ${onPath} AND ${shown}
                ORDER BY s.depth DESC LIMIT ${limit}`
        return rows.map((r) => ({
          position: r.position,
          speakerEntityId: r.speaker,
          writer: r.writer,
          macroMode: r.macro_mode,
          content: r.content
        }))
      }).pipe(query("SearchChat")),

    JoinRows: ({ userId, chatId, slotIds }) =>
      Effect.gen(function* () {
        const joins = yield* sql<{ id: string; slot_id: string; title: string; timelines: string }>`
          SELECT m.id, m.slot_id, m.title, m.timelines FROM json_each(${JSON.stringify(slotIds)}) asked
          CROSS JOIN chat_merges m ON m.slot_id = asked.value
          JOIN chats c ON c.id = m.chat_id
          WHERE m.chat_id = ${chatId} AND c.owner_user_id = ${userId}`
        if (joins.length === 0) return []
        const rows = yield* sql<{
          merge_id: string
          ordinal: number
          kind: "message" | "summary"
          speaker_name: string
          side: "user" | "assistant"
          speaker_entity_id: string | null
          content: string
          included: "verbatim" | "summarized" | "left_out"
          knowers: string
          source_join: number | null
          source_version_id: string | null
          source_from: number | null
          source_to: number | null
        }>`SELECT mm.merge_id, mm.ordinal, mm.kind, mm.speaker_name, mm.side, mm.speaker_entity_id, mm.content,
            mm.included, mm.source_version_id, mm.source_from, mm.source_to,
            CASE WHEN source_v.id IS NULL THEN NULL ELSE nested.slot_id IS NOT NULL END AS source_join,
            coalesce(mm.knowers_json, (SELECT json_group_array(c.value ->> 'entity') FROM json_each(m.cast_json) c
              WHERE c.value ->> 'from' <> 'destination')) AS knowers
          FROM json_each(${JSON.stringify(joins.map((j) => j.id))}) asked
          CROSS JOIN chat_merges m ON m.id = asked.value
          CROSS JOIN chat_merge_messages mm ON mm.merge_id = m.id
          LEFT JOIN versions source_v ON source_v.id = mm.source_version_id
          LEFT JOIN chat_merges nested ON nested.slot_id = source_v.slot_id
          ORDER BY mm.merge_id, mm.ordinal`
        return joins.map((join) => ({
          slotId: join.slot_id,
          title: join.title,
          timelines: join.timelines,
          rows: rows
            .filter((row) => row.merge_id === join.id)
            .map((row) => ({
              ordinal: row.ordinal,
              sourceVersionId: row.source_version_id,
              sourceJoin: row.source_join === null ? null : row.source_join === 1,
              kind: row.kind,
              name: row.speaker_name,
              side: row.side,
              speaker: row.speaker_entity_id,
              content: row.content,
              included: row.included,
              knowers: JSON.parse(row.knowers) as Array<string>,
              from: row.source_from,
              to: row.source_to
            }))
        }))
      }).pipe(query("JoinRows")),

    KnowersOf: ({ userId, chatId, forkId, leafSlotId, versionIds, viewers }) =>
      Effect.gen(function* () {
        // A fork of another chat is none of this one's: its corrections don't apply.
        const fork = forkId == null ? null : sql`(SELECT id FROM forks WHERE id = ${forkId} AND chat_id = ${chatId})`
        const ranges =
          leafSlotId !== undefined && viewers?.includes(STRETCH_VIEW)
            ? yield* threadStretches(sql, fork, leafSlotId, viewers)
            : undefined
        return yield* readKnowers(
          sql,
          chatId,
          sql`EXISTS (SELECT 1 FROM chats o WHERE o.id = ${chatId} AND o.owner_user_id = ${userId})`,
          versionIds,
          viewers,
          fork,
          ranges
        )
      }).pipe(query("KnowersOf")),

    LookupLore: ({ userId, rolloutId, query: text, entry, entries: requestedEntries, list, limit }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ readonly books: string | null }>`
          SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agentLore') AS books
          FROM rollouts r JOIN chats c ON c.id = r.chat_id JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const books = row.books
          ? (JSON.parse(row.books) as ReadonlyArray<{ readonly id: string; readonly revision: string }>)
          : []
        const words = (text ?? "")
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length > 0)
        const namedSet = new Set(
          [...(entry ? [entry] : []), ...(requestedEntries ?? [])]
            .map((s) => s.trim().toLowerCase())
            .filter((s) => s.length > 0)
        )
        const found: Array<{
          readonly rank: number
          readonly hit: { book: string; uid: number; title: string; keys: Array<string>; content: string }
        }> = []
        for (const book of books) {
          const [doc] = yield* sql<{ readonly doc: string | null }>`
            SELECT ${sql.literal(book.id.startsWith("card:") ? "json_extract(doc_json, '$.character_book')" : "doc_json")} AS doc
            FROM entity_revisions WHERE id = ${book.revision}`
          if (!doc?.doc) continue
          const lorebook = JSON.parse(doc.doc) as LorebookDoc
          for (const e of lorebook.entries) {
            if (!e.enabled) continue
            const keys = [...e.keys, ...e.secondary_keys]
            const lowerKeys = keys.map((k) => k.toLowerCase())
            const all = [e.comment, e.content, ...keys].join("\n").toLowerCase()
            const rank =
              namedSet.size > 0
                ? namedSet.has(e.comment.trim().toLowerCase()) || namedSet.has(String(e.uid))
                  ? 0
                  : -1
                : list === true && words.length === 0
                  ? 0
                  : words.length === 0 || !words.every((w) => all.includes(w))
                    ? -1
                    : words.every((w) => lowerKeys.some((k) => k.includes(w)))
                      ? 0
                      : 1
            if (rank < 0) continue
            found.push({
              rank,
              hit: { book: lorebook.name, uid: e.uid, title: e.comment, keys, content: e.content }
            })
          }
        }
        return {
          books: books.length,
          total: found.length,
          entries: found
            .sort((a, b) => a.rank - b.rank)
            .slice(0, limit)
            .map((f) => f.hit)
        }
      }).pipe(query("LookupLore")),

    WorkshopDefaults: ({ userId }) => workshopDefaultsOf(sql, userId).pipe(query("WorkshopDefaults")),
    ListRolloutEffects: ({ userId, chatId, before, limit }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{
          id: string
        }>`SELECT id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const rows = yield* sql<
          Parameters<typeof toRolloutEffect>[0]
        >`SELECT e.* FROM rollout_effects e JOIN rollouts r ON r.id = e.rollout_id
        WHERE r.chat_id = ${chatId} AND ${before ? sql`(e.created_at, e.rollout_id, e.tool_call_id, e.seq) < (${before.createdAt}, ${before.rolloutId}, ${before.toolCallId}, ${before.seq})` : sql`1`}
        ORDER BY e.created_at DESC, e.rollout_id DESC, e.tool_call_id DESC, e.seq DESC LIMIT ${Math.max(1, Math.min(200, limit ?? 50))}`
        // A subagent's change is listed with the reply that started it (spec/SUBAGENTS.md §8).
        const effects = yield* markSubagentEffects(sql, rows.map(toRolloutEffect))
        return yield* withNoteChats(sql, yield* withReversions(sql, effects))
      }).pipe(query("ListRolloutEffects")),
    RolloutToolReceipt: ({ userId, rolloutId, toolCallId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          result_json: string | null
          is_error: number | null
        }>`SELECT receipt.result_json, receipt.is_error
        FROM rollouts r JOIN chats c ON c.id = r.chat_id LEFT JOIN rollout_receipts receipt ON receipt.rollout_id = r.id AND receipt.tool_call_id = ${toolCallId}
        WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        return row.result_json === null
          ? null
          : { text: recoveredOperationText(JSON.parse(row.result_json) as string), isError: row.is_error === 1 }
      }).pipe(query("RolloutToolReceipt")),
    RolloutReceipt: ({ userId, rolloutId, toolCallId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ readonly result: string | null }>`
          SELECT receipt.result_json AS result FROM rollouts r JOIN chats c ON c.id = r.chat_id
          LEFT JOIN rollout_receipts receipt ON receipt.rollout_id = r.id AND receipt.tool_call_id = ${toolCallId}
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        return row.result === null ? null : (JSON.parse(row.result) as string)
      }).pipe(query("RolloutReceipt")),

    WorkshopSummaryContext: ({ userId, chatId, forkId, leafSlotId, rolloutId, transcript, stage }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{
          kind: string
        }>`SELECT kind FROM chats WHERE id=${chatId} AND owner_user_id=${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        if (!stage && !chatKinds.get(chat.kind)?.summaryTranscript) return null
        const sources = sqlSources(sql, {
          userId,
          chatId,
          next: true,
          leafSlotId,
          // "Same as current" is the model this stage answers with, not the chat's.
          ...(stage ? { modelOverride: stage.model } : {})
        })
        const base = yield* Effect.map(AssemblySources, (s) => s).pipe(Effect.provide(sources.layer))
        const folded = foldState((yield* base.events(leafSlotId)).map((e) => e.event))
        const state = stage ? stageLcmState(folded, stage.stageId) : folded
        const account = yield* base.lcmDefaults!()
        const thinkingDefaults = base.thinkingDefaults ? yield* base.thinkingDefaults() : null
        const thinkingMode =
          stage?.thinkingMode ?? resolveThinkingPreservation(!stage, state.thinkingSettings, thinkingDefaults).mode
        const settings = resolveLcm(state.lcm, account)
        const { model } = yield* resolveSummaryModel(base, state.modelBindings)
        // Story runs take the path and attempt pins frozen during assembly.
        const pathSlots = stage || leafSlotId === null ? [] : yield* activePathSlots(sql, chatId, leafSlotId)
        const pathInputs = pathSlots.flatMap((slot) =>
          slot.visibleVersionId !== null
            ? [{ slotId: slot.slotId, versionId: slot.visibleVersionId, amendCount: slot.amendCount }]
            : []
        )
        // A story stage's own calls aren't undone while it runs, and another agent's are private to it.
        const candidates = stage
          ? []
          : yield* sql<{
              rollout: string
              call: string
              target: string
              result: string | null
            }>`SELECT e.rollout_id AS rollout,e.tool_call_id AS call,e.target_id AS target,receipt.result_json AS result
          FROM rollout_effects e JOIN rollouts r ON r.id=e.rollout_id
          LEFT JOIN rollout_receipts receipt ON receipt.rollout_id=e.rollout_id AND receipt.tool_call_id=e.tool_call_id
          WHERE r.chat_id=${chatId} AND e.undone_at IS NOT NULL
          ORDER BY e.undone_at,e.rollout_id,e.tool_call_id,e.seq`
        // Only calls actually visible before this position (or retained in this run) may
        // contribute facts. A chat-wide effects scan alone leaks future/alternate branches.
        const visible = new Map<string, Map<string, string>>()
        const add = (run: string, messages: ReadonlyArray<AgentMessage>, version?: string) => {
          let calls = visible.get(run)
          if (!calls) visible.set(run, (calls = new Map()))
          for (const { step } of placedSteps(messages, [], false, version))
            if (step.kind === "tool" && step.result !== undefined) calls.set(step.id, step.result)
        }
        if (candidates.length) {
          const path = leafSlotId === null ? [] : yield* lcmPath(sql, userId, chatId, leafSlotId)
          const versions = path.flatMap((s) => (s.versionId ? [s.versionId] : []))
          const parsed = new Map<string, ReadonlyArray<AgentMessage>>()
          for (const row of yield* sql<{ version: string; rollout: string; transcript: string | null }>`
            SELECT v.id AS version,v.rollout_id AS rollout,p.transcript_json AS transcript
            FROM json_each(${JSON.stringify(versions)}) wanted CROSS JOIN versions v ON v.id=wanted.value
            JOIN rollout_payloads p ON p.rollout_id=v.rollout_id`) {
            if (!row.transcript) continue
            let messages = parsed.get(row.rollout)
            if (!messages) parsed.set(row.rollout, (messages = JSON.parse(row.transcript) as Array<AgentMessage>))
            add(row.rollout, messages, row.version)
          }
          if (rolloutId && transcript) {
            const [run] = yield* sql`SELECT id FROM rollouts WHERE id=${rolloutId} AND chat_id=${chatId}`
            if (!run) return yield* new NotFound({ entity: "rollout", id: rolloutId })
            add(rolloutId, JSON.parse(transcript) as Array<AgentMessage>)
          }
        }
        const receipts = visible.size
          ? yield* sql<{ rollout: string; call: string; result: string }>`
          SELECT rollout_id AS rollout,tool_call_id AS call,result_json AS result FROM rollout_receipts
          WHERE rollout_id IN (SELECT value FROM json_each(${JSON.stringify([...visible.keys()])}))`
          : []
        // The visible scripts' calls: their ids are unique, so being kept in the run is provenance.
        const outerOf = new Map<string, string>()
        for (const [run, calls] of visible)
          for (const child of yield* childCalls(sql, run, calls.keys())) outerOf.set(child.receipt, child.outer)
        // Equality alone is not provenance: independent runs commonly reuse ids and
        // return the same text (for example, two SetChatPin calls both return "Done").
        // Inherited effects must belong to the saved resume ancestry, never a future run.
        const ancestry = new Map<string, Set<string>>()
        if (visible.size)
          for (const row of yield* sql<{ kept: string; source: string }>`
            WITH RECURSIVE up(kept,source,depth) AS (
              SELECT value,value,0 FROM json_each(${JSON.stringify([...visible.keys()])})
              UNION
              SELECT up.kept,src.rollout_id,up.depth+1 FROM up
                JOIN versions v ON v.rollout_id=up.source AND v.origin='resumed' AND v.source_version_id IS NOT NULL
                JOIN versions src ON src.id=v.source_version_id
                JOIN rollouts r ON r.id=src.rollout_id AND r.chat_id=${chatId}
                WHERE up.depth<64
            ) SELECT DISTINCT kept,source FROM up`) {
            let sources = ancestry.get(row.kept)
            if (!sources) ancestry.set(row.kept, (sources = new Set()))
            sources.add(row.source)
          }
        const undone = candidates
          .filter((e) => {
            if (visible.get(e.rollout)?.has(e.call) || outerOf.has(e.call)) return true
            // A resumed run can retain a canonical effect through a copied receipt.
            return (
              e.result !== null &&
              receipts.some(
                (r) =>
                  ancestry.get(r.rollout)?.has(e.rollout) &&
                  r.call === e.call &&
                  r.result === e.result &&
                  visible.get(r.rollout)?.get(r.call) === recoveredOperationText(JSON.parse(r.result) as string)
              )
            )
          })
          .map((e) => ({ call: outerOf.get(e.call) ?? e.call, target: e.target, state: "undone" }))
        return model
          ? JSON.stringify({
              model,
              enabled: settings.enabled,
              withPreset: settings.withPreset,
              withNotes: settings.withNotes,
              providerCompaction: settings.providerCompaction,
              thinkingMode,
              pathInputs,
              target: settings.leafTarget,
              recentTarget: settings.recentTarget,
              recentMax: settings.recentMax,
              layerMax: settings.layerMax,
              tail: settings.tail,
              changes: JSON.stringify(undone)
            })
          : null
      }).pipe(inFork(sql, chatId, forkId, leafSlotId), query("WorkshopSummaryContext"), (effect) =>
        withAssemblyModules(assembler, effect)
      ),
    CountRolloutContext: ({ model, request, transcript, tools, continuation, text }) =>
      Effect.gen(function* () {
        const target = JSON.parse(model) as ModelInput
        const count = yield* prepareTextTokens(assembler.textCounters.list(), target)
        if (text !== undefined) return count(text)
        const definitions = JSON.parse(tools) as ReadonlyArray<FrozenTool>
        const assembled = JSON.parse(request) as AssembledRequest
        const history = JSON.parse(transcript) as Array<AgentMessage>
        const scopeKey = compactionScopeForModel(target)
        const nativeActive = activeNativeRunCompaction(history, scopeKey)
        const effectiveAssembled = nativeActive ? prefixWithoutHistory(assembled) : assembled
        const { imageTokens, messagesText, systemPrompt, declared } = rolloutBudget(
          target,
          effectiveAssembled,
          history,
          definitions,
          nativeActive ? scopeKey : undefined
        )
        const nativeCompactionTokens = nativeActive
          ? (nativeActive.compaction.tokenCount ?? Math.ceil(nativeActive.compaction.payloadJson.length / 4))
          : 0
        return (
          imageTokens +
          nativeCompactionTokens +
          count(messagesText) +
          count(systemPrompt) +
          count(JSON.stringify(declared)) +
          (continuation === undefined ? 0 : count(JSON.stringify({ role: "assistant", content: continuation })) + 3)
        )
      }).pipe(query("CountRolloutContext")),
    RolloutMaterial: ({ userId, versionId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          readonly rollout_id: string
          readonly status: string
          readonly version_status: string
          readonly resumed: number
          readonly mode: string | null
          readonly snapshot: string | null
          readonly snapshot_blob: Uint8Array | null
          readonly transcript: string | null
        }>`
          SELECT r.id AS rollout_id, r.status, v.status AS version_status, r.mode,
            EXISTS (SELECT 1 FROM versions child WHERE child.rollout_id = r.id AND child.origin = 'resumed') AS resumed,
            p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob, p.transcript_json AS transcript
          FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          JOIN rollouts r ON r.id = v.rollout_id LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND r.kind IN ('generation', 'workshop')
            AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
        const snapshotJson = row ? yield* hydratePayloadJson(sql, row.snapshot, row.snapshot_blob) : null
        if (!row || snapshotJson === null) return yield* new NotFound({ entity: "rollout", id: versionId })
        return {
          rolloutId: row.rollout_id,
          status: row.status,
          versionStatus: row.version_status,
          resumed: !!row.resumed,
          effectsReason: JSON.parse(snapshotJson).continuity
            ? yield* continuityEffectsReason(sql, userId, row.rollout_id)
            : null,
          mode: row.mode,
          snapshot: snapshotJson,
          transcript: row.transcript
        }
      }).pipe(query("RolloutMaterial")),
    SplitSwipeMaterial: ({ userId, versionId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          readonly chat_id: string
          readonly slot_id: string
          readonly rollout_id: string
          readonly connection_id: string | null
          readonly model_id: string | null
          readonly snapshot: string | null
          readonly snapshot_blob: Uint8Array | null
          readonly transcript: string | null
          readonly sent_context: string | null
          readonly sent_context_blob: Uint8Array | null
          readonly started_at: number | null
          readonly completed_at: number | null
        }>`
          SELECT s.chat_id, v.slot_id, r.id AS rollout_id, r.connection_id, r.model_id,
            p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob,
            p.transcript_json AS transcript,
            p.sent_context_json AS sent_context, p.sent_context_blob AS sent_context_blob,
            r.started_at, r.completed_at
          FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          JOIN rollouts r ON r.id = v.rollout_id LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND r.kind = 'generation'
            AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
        const [hydratedSnap, hydratedSent] = row
          ? yield* hydratePayloadPairs(sql, [
              { json: row.snapshot, blob: row.snapshot_blob },
              { json: row.sent_context, blob: row.sent_context_blob }
            ])
          : [null, null]
        if (!row || hydratedSnap == null) return yield* new NotFound({ entity: "split rollout", id: versionId })
        let prepDurationMs: number | null = null
        if (hydratedSent) {
          try {
            const sent = JSON.parse(hydratedSent) as WireContext
            let upstreamIds: Array<string> = []
            if (sent.stages && Object.keys(sent.stages).length > 0) {
              const order = sent.stageOrder ?? Object.keys(sent.stages)
              for (const sid of order) {
                const sw = sent.stages[sid]
                if (!sw) continue
                if (sw.stageKind === "reply") break
                if (sw.requestIds?.length) upstreamIds.push(...sw.requestIds)
              }
            } else if (sent.phases?.prep?.requestIds?.length) {
              upstreamIds = [...sent.phases.prep.requestIds]
            }
            if (upstreamIds.length > 0) {
              const [dur] = yield* sql<{ readonly ms: number | null }>`
                SELECT sum(max(0, ended_at - started_at)) AS ms FROM llm_requests
                WHERE id IN ${sql.in(upstreamIds)} AND owner_user_id = ${userId} AND ended_at IS NOT NULL`
              if (dur?.ms !== null && dur?.ms !== undefined) prepDurationMs = dur.ms
            }
          } catch {
            // Ignore malformed sent_context_json.
          }
        }
        const sidecarRows = yield* sql<{
          readonly id: string
          readonly agent_handle: string | null
          readonly status: string
          readonly recorded: number
          readonly transcript: string | null
          readonly sent_context: string | null
          readonly sent_context_blob: Uint8Array | null
          readonly sidecar_meta: string | null
          readonly java_script: string | null
        }>`
          SELECT r.id, r.agent_handle, r.status, p.transcript_json AS transcript,
            EXISTS (SELECT 1 FROM stage_rollouts sr WHERE sr.rollout_id = r.id AND sr.version_id = ${versionId}) AS recorded,
            p.sent_context_json AS sent_context, p.sent_context_blob AS sent_context_blob,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.sidecar') AS sidecar_meta,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.javaScript') AS java_script
          FROM rollouts r LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE r.spawned_by_rollout_id = ${row.rollout_id} AND r.role = 'sidecar'
          ORDER BY r.created_at ASC, r.id ASC`
        const sidecarSent = yield* hydratePayloadPairs(
          sql,
          sidecarRows.map((sc) => ({ json: sc.sent_context, blob: sc.sent_context_blob }))
        )
        // One a Resume may carry on gives its whole record, whose plan only its snapshot has.
        const plans = new Map<string, string>()
        for (const sc of sidecarRows) {
          if (sc.status === "completed" || sc.java_script === null) continue
          if ((JSON.parse(sc.java_script) as { readonly mode?: unknown }).mode === "off") continue
          const [payload] = yield* sql<{ readonly json: string | null; readonly blob: Uint8Array | null }>`
            SELECT context_snapshot_json AS json, context_snapshot_blob AS blob
            FROM rollout_payloads WHERE rollout_id = ${sc.id}`
          const saved = yield* hydratePayloadValue<{ readonly agent?: { readonly javaScript?: unknown } }>(
            sql,
            payload?.json,
            payload?.blob
          )
          if (saved?.agent?.javaScript) plans.set(sc.id, JSON.stringify(saved.agent.javaScript))
        }
        const listed = sidecarRows.map((sc, idx) => {
          let workflowKey: string | undefined
          let stageId = sc.agent_handle || "sidecar"
          let stageName = sc.agent_handle || "Sidecar"
          if (sc.sidecar_meta) {
            try {
              const meta = JSON.parse(sc.sidecar_meta) as {
                readonly stageId?: string
                readonly stageName?: string
                readonly workflowKey?: string
              }
              workflowKey = meta.workflowKey
              if (meta.stageId) stageId = meta.stageId
              if (meta.stageName) stageName = meta.stageName
            } catch {
              // ignore malformed snapshot
            }
          }
          return {
            rolloutId: sc.id,
            ...(workflowKey ? { workflowKey } : {}),
            // One resumed and stopped again before it started has no snapshot of its own yet.
            ...(sc.sidecar_meta === null ? {} : { javaScript: plans.get(sc.id) ?? sc.java_script }),
            stageId,
            stageName,
            status: sc.status,
            recorded: sc.recorded === 1,
            transcript: sc.transcript,
            sentContext: sidecarSent[idx] ?? null
          }
        })
        // A stage's result is its recorded run's, else its newest completed one's: a later attempt
        // that failed or was stopped replaces nothing.
        const chosen = new Map<string, string>()
        for (const recorded of [false, true])
          for (const sc of listed)
            if (sc.status === "completed" && sc.recorded === recorded) chosen.set(sc.stageId, sc.rolloutId)
        const sidecars = listed.map(({ recorded: _recorded, ...sc }) => ({
          ...sc,
          selected: chosen.get(sc.stageId) === sc.rolloutId
        }))
        return {
          chatId: row.chat_id as ChatId,
          slotId: row.slot_id as SlotId,
          rolloutId: row.rollout_id,
          connectionId: row.connection_id as ConnectionId | null,
          modelId: row.model_id as ModelId | null,
          snapshot: hydratedSnap,
          transcript: row.transcript,
          sentContext: hydratedSent ?? null,
          prepDurationMs,
          ...(sidecars.length > 0 ? { sidecars } : {})
        }
      }).pipe(query("SplitSwipeMaterial")),
    RolloutTranscript: ({ userId, versionId, phase, stageId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          readonly transcript: string | null
          readonly tools: string | null
          readonly turn_cap: number | null
          readonly rollout_id: string
          readonly model: string | null
          readonly names: string | null
          readonly status: string
          readonly outcome: ContractOutcome | null
          readonly sent: string | null
          readonly sent_blob: Uint8Array | null
        }>`
          SELECT p.transcript_json AS transcript, json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.tools') AS tools,
            r.status, r.contract_outcome AS outcome,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.turnCap') AS turn_cap, r.id AS rollout_id,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.model') AS model,
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.request.names') AS names,
            p.sent_context_json AS sent, p.sent_context_blob AS sent_blob
          FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          JOIN rollouts r ON r.id = v.rollout_id LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE v.id = ${versionId} AND c.owner_user_id = ${userId}
            AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "version", id: versionId })
        if (phase === "sidecar" || stageId !== undefined) {
          const scRows = yield* sql<{
            readonly id: string
            readonly agent_handle: string | null
            readonly transcript: string | null
            readonly tools: string | null
            readonly model: string | null
            readonly turn_cap: number | null
            readonly sidecar_meta: string | null
          }>`
            SELECT r.id, r.agent_handle, p.transcript_json AS transcript,
              json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.tools') AS tools,
              json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.inputs.model') AS model,
              json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.turnCap') AS turn_cap,
              json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.sidecar') AS sidecar_meta
            FROM rollouts r LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
            WHERE r.spawned_by_rollout_id = ${row.rollout_id} AND r.role = 'sidecar'
            ORDER BY r.created_at DESC, r.id DESC`
          const parsedSidecars = scRows.map((sc) => {
            const meta = sc.sidecar_meta
              ? (JSON.parse(sc.sidecar_meta) as { readonly stageId?: string; readonly stageName?: string })
              : null
            return {
              ...sc,
              stageId: meta?.stageId ?? sc.agent_handle ?? "sidecar",
              stageName: meta?.stageName ?? sc.agent_handle ?? "Sidecar"
            }
          })
          const matchedSidecar =
            stageId !== undefined ? parsedSidecars.find((sc) => sc.stageId === stageId) : parsedSidecars[0]
          if (matchedSidecar) {
            const scMessages = matchedSidecar.transcript
              ? (JSON.parse(matchedSidecar.transcript) as ReadonlyArray<AgentMessage>)
              : []
            const scTools = withRunJs(
              matchedSidecar.tools ? (JSON.parse(matchedSidecar.tools) as ReadonlyArray<FrozenTool>) : [],
              (yield* runRecords(sql, matchedSidecar.id, scMessages)).own
            )
            const scTurnCap = matchedSidecar.turn_cap ?? Number.MAX_SAFE_INTEGER
            const scCount = yield* prepareTextTokens(
              assembler.textCounters.list(),
              matchedSidecar.model ? (JSON.parse(matchedSidecar.model) as ModelInput) : null
            )
            return {
              tools: scTools.map((t) => ({
                name: t.name,
                label: t.label,
                description: t.description,
                parameters: t.parameters,
                ...(t.capability ? { capability: t.capability } : {}),
                ...(t.titleField ? { titleField: t.titleField } : {}),
                effect: t.effect,
                tokens: scCount(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })),
                ...(t.deferred ? { deferred: true } : {}),
                ...(t.mcp
                  ? {
                      mcp: {
                        connection: t.mcp.connection,
                        connectionName: t.mcp.connectionName,
                        host: t.mcp.host,
                        listedAt: t.mcp.listedAt ?? null
                      }
                    }
                  : {})
              })),
              entries: transcriptEntries(
                scMessages,
                scTools.length,
                scTurnCap,
                placedSteps(scMessages, scTools, true, versionId)
              ),
              cut: [],
              stageId: matchedSidecar.stageId,
              stageName: matchedSidecar.stageName,
              stageKind: "stage" as const
            }
          }
          if (phase === "sidecar") return { tools: [], entries: [], cut: [] }
        }
        const allTools = row.tools ? (JSON.parse(row.tools) as ReadonlyArray<FrozenTool>) : []
        const rawMessages = row.transcript ? (JSON.parse(row.transcript) as ReadonlyArray<AgentMessage>) : []
        const sentObj = yield* hydratePayloadValue<WireContext>(sql, row.sent, row.sent_blob)
        const sentStages = sentObj?.stages
        const sentStageOrder = sentObj?.stageOrder ?? (sentStages ? Object.keys(sentStages) : [])
        const segments = sliceTranscriptStages(rawMessages)
        const records = yield* runRecords(sql, row.rollout_id, rawMessages)
        /** The record these turns share, for the `run_js` they were sent: several stages' share none. */
        const recordOf = (turns: typeof segments): unknown => {
          const ids = new Set(turns.map((s) => s.stageId))
          return ids.size === 1 ? records.stage(turns[0]!.stageId) : undefined
        }
        let javaScript: unknown = segments.length === 0 ? records.own : recordOf(segments)

        let tools: ReadonlyArray<FrozenTool> = allTools
        let messages: ReadonlyArray<AgentMessage> = rawMessages
        let outStageId: string | undefined
        let outStageName: string | undefined
        let outStageKind: "reply" | "stage" | undefined

        const filterStageTools = (sw: StageWire | undefined, kind: "reply" | "stage"): ReadonlyArray<FrozenTool> => {
          const decls = sw?.toolDeclarations?.definitions
          if (decls) {
            const names = new Set(
              Object.values(decls).map((raw) => (JSON.parse(raw) as { readonly name: string }).name)
            )
            return allTools.filter((t) => names.has(t.name))
          }
          return kind === "reply" ? [] : allTools
        }

        if (stageId !== undefined) {
          const sw = sentStages?.[stageId]
          const seg = segments.find((s) => s.stageId === stageId)
          outStageId = stageId
          outStageName = sw?.stageName ?? seg?.stageName ?? stageId
          outStageKind = sw?.stageKind ?? seg?.kind ?? "stage"
          if (!seg) {
            return {
              tools: [],
              entries: [],
              cut: [],
              stageId: outStageId,
              stageName: outStageName,
              stageKind: outStageKind
            }
          }
          tools = filterStageTools(sw, outStageKind)
          javaScript = records.stage(stageId)
          messages = seg.messages
        } else if (sentStages && sentStageOrder.length > 0) {
          if (phase !== undefined) {
            const matchingIds = sentStageOrder.filter(
              (sid) => sentStages[sid]?.phase === phase || (phase === "write" && sentStages[sid]?.stageKind === "reply")
            )
            if (matchingIds.length === 1) {
              const sid = matchingIds[0]!
              const sw = sentStages[sid]!
              const seg = segments.find((s) => s.stageId === sid)
              outStageId = sid
              outStageName = sw.stageName
              outStageKind = sw.stageKind
              if (!seg) {
                return {
                  tools: [],
                  entries: [],
                  cut: [],
                  stageId: outStageId,
                  stageName: outStageName,
                  stageKind: outStageKind
                }
              }
              tools = filterStageTools(sw, sw.stageKind)
              javaScript = records.stage(sid)
              messages = seg.messages
            } else if (matchingIds.length > 1) {
              const firstSw = sentStages[matchingIds[0]!]!
              outStageId = firstSw.stageId
              outStageName = firstSw.stageName
              outStageKind = firstSw.stageKind
              const idSet = new Set(matchingIds)
              const shown = segments.filter((s) => idSet.has(s.stageId))
              javaScript = recordOf(shown)
              messages = shown.flatMap((s) => s.messages)
            } else {
              return { tools: [], entries: [], cut: [] }
            }
          } else if (sentStageOrder.length > 1) {
            const replyId = sentStageOrder.find((sid) => sentStages[sid]?.stageKind === "reply")
            if (replyId) {
              const sw = sentStages[replyId]!
              const seg = segments.find((s) => s.stageId === replyId)
              outStageId = replyId
              outStageName = sw.stageName
              outStageKind = "reply"
              if (!seg) {
                return {
                  tools: [],
                  entries: [],
                  cut: [],
                  stageId: outStageId,
                  stageName: outStageName,
                  stageKind: "reply" as const
                }
              }
              tools = filterStageTools(sw, "reply")
              javaScript = records.stage(replyId)
              messages = seg.messages
            }
          } else {
            const onlyId = sentStageOrder[0]!
            const sw = sentStages[onlyId]
            if (sw) {
              outStageId = sw.stageId
              outStageName = sw.stageName
              outStageKind = sw.stageKind
            }
            const seg = segments.find((s) => s.stageId === onlyId)
            if (seg) {
              javaScript = records.stage(onlyId)
              messages = seg.messages
            }
          }
        } else {
          // Legacy split-model phases fallback: Write is a plain single request with no agentic steps;
          // Prep and Post-sync each show only their own turns.
          const sentPhases = sentObj?.phases
          let hasSplitWrite = sentPhases?.write !== undefined
          if (!sentPhases && allTools.length > 0) {
            const modelCount = yield* sql<{ readonly n: number }>`
              SELECT count(DISTINCT model_key) AS n FROM llm_requests INDEXED BY llm_requests_rollout
              WHERE rollout_id = ${row.rollout_id} AND owner_user_id = ${userId}`
            if ((modelCount[0]?.n ?? 0) > 1) hasSplitWrite = true
          }
          const effectivePhase = hasSplitWrite ? (phase ?? "write") : phase
          const writeSplitAt = rawMessages.findIndex(
            (m) =>
              (m as { readonly role?: string; readonly phase?: string }).role === "rpSplitPhase" &&
              (m as { readonly phase?: string }).phase === "write"
          )
          const postSplitAt = rawMessages.findIndex(
            (m) =>
              (m as { readonly role?: string; readonly phase?: string }).role === "rpSplitPhase" &&
              (m as { readonly phase?: string }).phase === "post"
          )
          const hasPrepPhase = sentPhases?.prep !== undefined
          if (effectivePhase === "write" && writeSplitAt < 0 && hasPrepPhase) {
            return { tools: [], entries: [], cut: [] }
          }
          const firstSplitAt =
            writeSplitAt >= 0 && postSplitAt >= 0
              ? Math.min(writeSplitAt, postSplitAt)
              : writeSplitAt >= 0
                ? writeSplitAt
                : postSplitAt
          messages =
            effectivePhase === "post"
              ? postSplitAt >= 0
                ? rawMessages.slice(postSplitAt + 1)
                : []
              : effectivePhase === "write"
                ? writeSplitAt >= 0
                  ? postSplitAt > writeSplitAt
                    ? rawMessages.slice(writeSplitAt + 1, postSplitAt)
                    : rawMessages.slice(writeSplitAt + 1)
                  : postSplitAt >= 0
                    ? rawMessages.slice(0, postSplitAt)
                    : rawMessages
                : effectivePhase === "prep"
                  ? (firstSplitAt >= 0 ? rawMessages.slice(0, firstSplitAt) : rawMessages).filter(
                      (m) => (m as { readonly splitPhase?: string }).splitPhase !== "write"
                    )
                  : rawMessages
        }
        tools = withRunJs(tools, javaScript)
        const turnCap = row.turn_cap ?? Number.MAX_SAFE_INTEGER
        const branches = row.transcript
          ? yield* sql<{ readonly reason: string; readonly fork_index: number; readonly messages_json: string }>`
              SELECT reason, fork_index, messages_json FROM rollout_branches
              WHERE rollout_id = ${row.rollout_id} ORDER BY branch_no`
          : []
        // Each definition's size with the model's own tokenizer, where the app has one.
        const count = yield* prepareTextTokens(
          assembler.textCounters.list(),
          row.model ? (JSON.parse(row.model) as ModelInput) : null
        )
        const loadedBy = new Map(
          pairedLoads(messages, new Set(tools.filter((t) => t.deferred).map((t) => t.name))).flatMap((p) =>
            p.names.map((name) => [name, { loadedBy: p.toolCallId, loader: p.loader }] as const)
          )
        )
        // The ledger's rows for the run's server calls (spec/MCP.md §10), every attempt, from this
        // run and the runs it carried on, as McpCallsFor finds them.
        const mcpCalls = tools.some((t) => t.mcp)
          ? yield* sql<McpCallRow>`WITH RECURSIVE line(id, depth) AS (
                SELECT ${row.rollout_id}, 0
                UNION SELECT src.rollout_id, line.depth + 1 FROM line
                  JOIN versions v ON v.rollout_id = line.id AND v.origin = 'resumed' AND v.source_version_id IS NOT NULL
                  JOIN versions src ON src.id = v.source_version_id
                  WHERE src.rollout_id IS NOT NULL AND line.depth < 64
              )
              SELECT DISTINCT c.* FROM mcp_calls c JOIN line ON c.rollout_id = line.id
              WHERE c.owner_user_id = ${userId} AND c.method = 'tools/call'
              ORDER BY c.started_at, c.id`
          : []
        // The ledger names a stage's call with its stage, the steps by the provider's id alone.
        // Another stage's rows aren't about the steps shown. Older rows have no stage.
        const shown = new Set(
          segments.flatMap((s) => (messages === rawMessages || messages.includes(s.messages[0]!) ? [s.stageId] : []))
        )
        const shownCalls = mcpCalls.flatMap((c) => {
          const id = c.tool_call_id ?? ""
          const stage = segments.find((s) => id.startsWith(`${s.stageId}:`))?.stageId
          if (stage === undefined) return [{ ...c, id }]
          return shown.has(stage) ? [{ ...c, id: id.slice(stage.length + 1) }] : []
        })
        return {
          ...(outStageId !== undefined ? { stageId: outStageId } : {}),
          ...(outStageName !== undefined ? { stageName: outStageName } : {}),
          ...(outStageKind !== undefined ? { stageKind: outStageKind } : {}),
          ...(shownCalls.length
            ? {
                mcpCalls: shownCalls.map((c) => ({
                  toolCallId: c.id,
                  attempt: c.attempt,
                  status: c.status,
                  startedAt: c.started_at,
                  endedAt: c.ended_at,
                  receivedBytes: c.received_bytes
                }))
              }
            : {}),
          tools: tools.map((t) => ({
            name: t.name,
            label: t.label,
            description: t.description,
            parameters: t.parameters,
            ...(t.capability ? { capability: t.capability } : {}),
            ...(t.titleField ? { titleField: t.titleField } : {}),
            effect: t.effect,
            tokens: count(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })),
            ...(t.deferred ? { deferred: true } : {}),
            ...loadedBy.get(t.name),
            ...(t.mcp
              ? {
                  mcp: {
                    connection: t.mcp.connection,
                    connectionName: t.mcp.connectionName,
                    host: t.mcp.host,
                    listedAt: t.mcp.listedAt ?? null
                  }
                }
              : {})
          })),
          entries: transcriptEntries(messages, tools.length, turnCap, placedSteps(messages, tools, true, versionId)),
          cut: cutSpans(messages, branches, tools.length, turnCap),
          // The run's attempts at the send tool's contract (spec/REPLY-CONTRACT.md §3.6).
          ...(underSendContract(messages)
            ? {
                contract: recordedOutcome(
                  contractAttempts(
                    messages,
                    branches.map((b) => ({
                      reason: b.reason,
                      forkIndex: b.fork_index,
                      messages: JSON.parse(b.messages_json) as ReadonlyArray<AgentMessage>
                    })),
                    { names: contextNames(row.names), toolNames: tools.map((t) => t.name) }
                  ),
                  row
                )
              }
            : {})
        }
      }).pipe(query("RolloutTranscript")),
    // Every reply whose run ended (rollouts_contract), per model; a resumed reply counts once, as
    // the run that carried it on ended (StartResumedVersion clears the one it resumed).
    ModelBehaviour: ({ userId }) =>
      sql<{
        readonly connection_id: string
        readonly connection_name: string
        readonly model_id: string
        readonly model_key: string
        readonly replies: number
        readonly nudged: number
        readonly recovered: number
        readonly gave_up: number
        readonly exhausted: number
        readonly stopped: number
        readonly failed: number
        readonly capped: number
        readonly nudges: number
      }>`
        SELECT r.connection_id, k.name AS connection_name, r.model_id, m.model_key, count(*) AS replies,
          sum(r.contract_nudges > 0) AS nudged, sum(r.contract_outcome = 'recovered') AS recovered,
          sum(r.contract_outcome = 'gave_up') AS gave_up, sum(r.contract_outcome = 'exhausted') AS exhausted,
          sum(r.contract_outcome = 'stopped') AS stopped, sum(r.contract_outcome = 'failed') AS failed,
          sum(r.contract_outcome = 'capped') AS capped, coalesce(sum(r.contract_nudges), 0) AS nudges
        FROM rollouts r JOIN chats c ON c.id = r.chat_id JOIN models m ON m.id = r.model_id
          JOIN connections k ON k.id = r.connection_id
        WHERE r.contract_outcome IS NOT NULL AND c.owner_user_id = ${userId} AND k.owner_user_id = ${userId}
        GROUP BY r.model_id, r.connection_id ORDER BY replies DESC, m.model_key`.pipe(
        Effect.map((rows) =>
          rows.map((r) => ({
            connectionId: r.connection_id,
            connectionName: r.connection_name,
            modelId: r.model_id,
            modelKey: r.model_key,
            replies: r.replies,
            nudged: r.nudged,
            recovered: r.recovered,
            gaveUp: r.gave_up,
            exhausted: r.exhausted,
            stopped: r.stopped,
            failed: r.failed,
            capped: r.capped,
            nudges: r.nudges
          }))
        ),
        query("ModelBehaviour")
      ),
    ListActivity: ({ userId, chatId, before, limit }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ readonly id: string }>`
          SELECT id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const rows = yield* listActivity(sql, {
          userId,
          chatId,
          before: before ?? { startedAt: Number.MAX_SAFE_INTEGER, id: "", kind: "" },
          limit: limit + 1
        })
        const page = rows.slice(0, limit).map(activityRow)
        const last = page.at(-1)
        return {
          rows: page,
          before: rows.length > limit && last ? { startedAt: last.startedAt, id: last.id, kind: last.kind } : null
        }
      }).pipe(query("ListActivity")),

    ListStoryVisualAssets: ({ userId, chatId, forkId, leafSlotId, versionId, rolloutId }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ readonly id: string; readonly current_fork_id: string }>`
          SELECT id, current_fork_id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const effectiveFork = forkId ?? (chat.current_fork_id as never)
        const [forkRow] = yield* sql<{
          readonly id: string
          readonly tip_slot_id: string | null
          readonly split_chat: number
        }>`SELECT id, tip_slot_id, split_chat FROM forks WHERE id = ${effectiveFork} AND chat_id = ${chatId}`
        const targetLeaf = (leafSlotId ?? forkRow?.tip_slot_id ?? null) as SlotId | null
        const rawEvents = yield* stateEventRowsThrough(sql, chatId, targetLeaf, forkRow?.id ?? null)
        const versionEvents = versionId
          ? yield* sql<{
              readonly id: string
              readonly key: string
              readonly scope: string | null
              readonly value_json: string
            }>`
              SELECT e.id, e.key, e.scope, e.value_json
              FROM state_events e
              JOIN versions v ON v.id = e.version_id AND v.deleted_at IS NULL
              JOIN slots s ON s.id = v.slot_id AND s.chat_id = ${chatId}
              WHERE e.chat_id = ${chatId} AND e.version_id = ${versionId}
                AND ${forkRow ? eventApplies(sql, forkRow.id, "e") : sql`e.superseded_by_changeset IS NULL`}
              ORDER BY e.seq`
          : []
        const seenEventIds = new Set(rawEvents.map((e) => e.id))
        const mergedEvents = [...rawEvents, ...versionEvents.filter((e) => !seenEventIds.has(e.id))]
        const filtered = yield* withoutPurged(
          sql,
          mergedEvents.map((e) => ({
            scope: e.scope,
            data: { key: e.key, value: JSON.parse(e.value_json) }
          })) as Array<FoldableEvent>
        )
        const state = foldState(filtered)

        const galleryChatId = forkRow?.split_chat === 1 ? forkRow.id : chatId
        const [chatHolds, globalHolds] = yield* Effect.all([
          readBackgroundHolds(sql, userId, galleryChatId),
          readBackgroundHolds(sql, userId)
        ])
        const chatBackgrounds = chatHolds.map(({ mediaId, name, description, addedAt }) => ({
          mediaId,
          name,
          ...(description ? { description } : {}),
          addedAt
        }))
        const globalBackgrounds = globalHolds.map(({ mediaId, name, description, addedAt }) => ({
          mediaId,
          name,
          ...(description ? { description } : {}),
          addedAt
        }))

        const descByMedia = new Map<string, string>()
        for (const entry of [...chatBackgrounds, ...globalBackgrounds]) {
          if (entry.description && !descByMedia.has(entry.mediaId)) descByMedia.set(entry.mediaId, entry.description)
        }
        const bg = state.background
        const activeBackground =
          bg === null
            ? null
            : bg.mode === "image"
              ? {
                  mode: "image" as const,
                  mediaId: bg.mediaId,
                  name: bg.name,
                  ...(bg.description || descByMedia.get(bg.mediaId)
                    ? { description: bg.description ?? descByMedia.get(bg.mediaId)! }
                    : {})
                }
              : { mode: bg.mode }

        const storyAssets = (state.storyAssets ?? []).map((a) => ({
          id: a.id,
          mediaId: a.mediaId,
          name: a.name,
          kind: a.kind,
          description: a.description,
          ...(a.characterIds?.length ? { characterIds: [...a.characterIds] } : {}),
          ...(a.prompt ? { prompt: a.prompt } : {})
        }))

        const awaySet = new Set(state.away)
        const cardAssets: Array<{
          readonly characterId: string
          readonly characterName: string
          readonly present: boolean
          readonly sdPrompt?: { readonly positive: string; readonly negative: string }
          readonly assets: Array<{
            readonly mediaId: string
            readonly type: string
            readonly name: string
            readonly description?: string
          }>
        }> = []

        const nameByEntity = new Map<string, string>()
        for (const entityId of state.participants) {
          const library = yield* lib.cardLibraryRef(userId, entityId)
          if (library === null) continue
          const bound = state.cardBindings[entityId]
          const binding =
            bound && (bound.ref !== null || bound.revision !== null)
              ? { ref: bound.ref ?? undefined, revision: bound.revision ?? undefined }
              : undefined
          const used = yield* lib.cardInChat(userId, chatId, entityId, binding)
          const doc = (yield* lib.loadDoc(used?.revisionId ?? library.head_revision_id)) as unknown as CardDoc
          nameByEntity.set(entityId, doc.name)
          const assets: Array<{
            readonly mediaId: string
            readonly type: string
            readonly name: string
            readonly description?: string
          }> = []
          if (doc.avatar_media_id) {
            assets.push({ mediaId: doc.avatar_media_id, type: "icon", name: "main" })
          }
          for (const asset of doc.assets ?? []) {
            if (asset.type.toLowerCase() === "icon" && asset.name.toLowerCase() === "main") continue
            const mediaId = doc.asset_media_ids?.[asset.uri]
            if (!mediaId) continue
            assets.push({
              mediaId,
              type: asset.type,
              name: asset.name,
              ...(asset.description ? { description: asset.description } : {})
            })
          }
          const rawSd = (doc.extensions as { readonly sd_character_prompt?: unknown } | undefined)?.sd_character_prompt
          const sdObj = rawSd && typeof rawSd === "object" ? (rawSd as Record<string, unknown>) : null
          const sdPositive =
            typeof rawSd === "string" ? rawSd.trim() : typeof sdObj?.positive === "string" ? sdObj.positive.trim() : ""
          const sdNegative = typeof sdObj?.negative === "string" ? sdObj.negative.trim() : ""
          const present = !awaySet.has(entityId)
          cardAssets.push({
            characterId: entityId,
            characterName: doc.name,
            present,
            ...(sdPositive || sdNegative ? { sdPrompt: { positive: sdPositive, negative: sdNegative } } : {}),
            assets
          })
        }

        // Recent image attachments on the current branch path (including LLM-excluded illustrations)
        const recentAttachments: Array<{
          readonly mediaId: string
          readonly versionId: string
          readonly speakerName: string | null
          readonly altText: string | null
          readonly excluded: boolean
        }> = []
        const seenAtt = new Set<string>()
        if (forkRow) {
          const fork: string | null =
            forkId != null
              ? forkRow.id
              : targetLeaf
                ? ((yield* forkThrough(sql, chatId, targetLeaf, chat.current_fork_id))?.id ?? forkRow.id)
                : forkRow.id
          if (versionId) {
            const curRows = yield* sql<{
              media_id: string
              version_id: string
              speaker_entity_id: string | null
              alt_text: string | null
              excluded: number
            }>`
              SELECT va.media_id, v.id AS version_id, v.speaker_entity_id, va.alt_text,
                ${imageExcludedIn(sql, fork, `(${originalSql("v")})`, "va.media_id")} AS excluded
              FROM versions v
              JOIN slots s ON s.id = v.slot_id AND s.chat_id = ${chatId}
              JOIN version_attachments va ON va.version_id = v.id AND va.kind <> 'file'
              WHERE v.id = ${versionId} AND v.deleted_at IS NULL
              ORDER BY va.ordinal DESC
              LIMIT 12`
            for (const row of curRows) {
              const key = `${row.version_id}:${row.media_id}`
              if (seenAtt.has(key)) continue
              seenAtt.add(key)
              recentAttachments.push({
                mediaId: row.media_id,
                versionId: row.version_id,
                speakerName: row.speaker_entity_id ? (nameByEntity.get(row.speaker_entity_id) ?? null) : null,
                altText: row.alt_text,
                excluded: row.excluded === 1
              })
            }
          }
          if (targetLeaf && recentAttachments.length < 12) {
            const rows = yield* sql<{
              media_id: string
              version_id: string
              speaker_entity_id: string | null
              alt_text: string | null
              excluded: number
            }>`
              WITH RECURSIVE path(id, depth_n) AS (
                SELECT id, 1 FROM slots WHERE id = ${targetLeaf} AND chat_id = ${chatId}
                UNION ALL
                SELECT s.parent_slot_id, p.depth_n + 1 FROM slots s JOIN path p ON s.id = p.id
                WHERE s.parent_slot_id IS NOT NULL AND p.depth_n < 80
              )
              SELECT va.media_id, v.id AS version_id, v.speaker_entity_id, va.alt_text,
                ${imageExcludedIn(sql, fork, `(${originalSql("v")})`, "va.media_id")} AS excluded
              FROM path p
              JOIN slots s ON s.id = p.id
              JOIN versions v ON v.id = ${shownIn(sql, fork, "s")}
              JOIN version_attachments va ON va.version_id = v.id AND va.kind <> 'file'
              WHERE NOT ${slotDeletedIn(sql, fork, "s")}
              ORDER BY p.depth_n ASC, va.ordinal DESC
              LIMIT 12`
            for (const row of rows) {
              if (recentAttachments.length >= 12) break
              const key = `${row.version_id}:${row.media_id}`
              if (seenAtt.has(key)) continue
              seenAtt.add(key)
              recentAttachments.push({
                mediaId: row.media_id,
                versionId: row.version_id,
                speakerName: row.speaker_entity_id ? (nameByEntity.get(row.speaker_entity_id) ?? null) : null,
                altText: row.alt_text,
                excluded: row.excluded === 1
              })
            }
          }
        }

        const rolloutMediaRaw = rolloutId
          ? (yield* sql<{ media_id: string; mime: string; width: number | null; height: number | null }>`
                SELECT rm.media_id, m.mime, m.width, m.height
                FROM rollout_media rm JOIN media_assets m ON m.id = rm.media_id
                WHERE rm.owner_user_id = ${userId} AND rm.replay_only = 0
                  AND rm.rollout_id IN (
                    SELECT ${rolloutId}
                    UNION SELECT spawned_by_rollout_id FROM rollouts WHERE id = ${rolloutId} AND spawned_by_rollout_id IS NOT NULL
                    UNION SELECT id FROM rollouts WHERE spawned_by_rollout_id = ${rolloutId}
                    UNION SELECT sibling.id FROM rollouts cur
                      JOIN rollouts sibling ON sibling.spawned_by_rollout_id = cur.spawned_by_rollout_id
                      WHERE cur.id = ${rolloutId} AND cur.spawned_by_rollout_id IS NOT NULL
                  )
                /* A subagent's run may hold the same image as the run that started it. */
                GROUP BY rm.media_id ORDER BY max(rm.created_at) DESC LIMIT 20`).map((r) => ({
              mediaId: r.media_id,
              mime: r.mime,
              width: r.width,
              height: r.height
            }))
          : []

        // Batch-load stored generation prompts & settings for all returned mediaIds (scoped to owner).
        const allMediaIds = [
          ...new Set([
            ...(activeBackground?.mode === "image" ? [activeBackground.mediaId] : []),
            ...chatBackgrounds.map((b) => b.mediaId),
            ...globalBackgrounds.map((b) => b.mediaId),
            ...storyAssets.map((a) => a.mediaId),
            ...recentAttachments.map((a) => a.mediaId),
            ...rolloutMediaRaw.map((m) => m.mediaId)
          ])
        ]
        const genByMedia = new Map<string, ImageGenerationMeta>()
        if (allMediaIds.length > 0) {
          const genRows = yield* sql<{ media_id: string; generation_json: string }>`
            SELECT media_id, generation_json FROM media_generations
            WHERE owner_user_id = ${userId} AND media_id IN ${sql.in(allMediaIds)}`
          for (const g of genRows) {
            try {
              genByMedia.set(g.media_id, JSON.parse(g.generation_json) as ImageGenerationMeta)
            } catch {
              // ignore malformed JSON
            }
          }
        }
        const withGen = <T extends { readonly mediaId: string }>(item: T) => {
          const gen = genByMedia.get(item.mediaId)
          return gen ? { ...item, generation: gen } : item
        }

        return {
          activeBackground:
            activeBackground?.mode === "image" && genByMedia.has(activeBackground.mediaId)
              ? { ...activeBackground, generation: genByMedia.get(activeBackground.mediaId)! }
              : activeBackground,
          chatBackgrounds: chatBackgrounds.map(withGen),
          globalBackgrounds: globalBackgrounds.map(withGen),
          storyAssets: storyAssets.map(withGen),
          cardAssets,
          recentAttachments: recentAttachments.map(withGen),
          rolloutMedia: rolloutMediaRaw.map(withGen)
        }
      }).pipe(query("ListStoryVisualAssets")),

    GetMediaGeneration: ({ userId, mediaId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ generation_json: string }>`
          SELECT generation_json FROM media_generations
          WHERE owner_user_id = ${userId} AND media_id = ${mediaId}`
        if (!row) return null
        try {
          return JSON.parse(row.generation_json) as ImageGenerationMeta
        } catch {
          return null
        }
      }).pipe(query("GetMediaGeneration"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
