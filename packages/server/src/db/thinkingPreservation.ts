// Storage operations for Thinking Preservation, immutable per-turn reminders, provider-native
// compactions, and per-stage persistent workflow rollout chains (spec/THINKING-PRESERVATION.md).
// Runs inside the database writer/reader workers; never touches SQLite on the main thread.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { ChatId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type {
  ProviderCompactionFormat,
  ProviderCompactionStatus,
  ProviderCompactionView,
  TurnReminder,
  TurnReminderKind
} from "@dreamspan/shared/thinkingPreservation.ts"
import { tokensOf } from "../assembler/st.ts"
import { eventApplies, forkAt, inFork, shownIn, slotDeletedIn, viewAt } from "./forkState.ts"
import { NotFound, StorageError, type ReadOps, type WriteOps } from "./ops.ts"
import { pathSegments } from "./pathSegments.ts"
import { query, transaction } from "./tx.ts"
import type { Bin } from "./bin.ts"
import { makeGraphWrites } from "./graphWrites.ts"

const ownedChat = (sql: SqlClient.SqlClient, userId: UserId, chatId: string) =>
  sql<{ id: string }>`SELECT id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`.pipe(
    Effect.flatMap(([row]) => (row ? Effect.succeed(row) : Effect.fail(new NotFound({ entity: "chat", id: chatId }))))
  )

interface PathSlotInfo {
  readonly slotId: string
  readonly depth: number
  readonly versionId: string
  readonly amendCount: number
}

/** Active non-deleted slots along the branch path up to `leafSlotId`, in root→leaf order. */
export const activePathSlots = (
  sql: SqlClient.SqlClient,
  chatId: string,
  leafSlotId: string | null
) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, leafSlotId)
    let leaf = leafSlotId
    if (leaf === null) {
      const [row] = fork
        ? yield* sql<{ tip_slot_id: string | null }>`SELECT tip_slot_id FROM forks WHERE id = ${fork}`
        : yield* sql<{ tip_slot_id: string | null }>`SELECT active_leaf_slot_id AS tip_slot_id FROM chats WHERE id = ${chatId}`
      leaf = row?.tip_slot_id ?? null
    }
    if (leaf === null) return [] as ReadonlyArray<PathSlotInfo>
    const selected = shownIn(sql, fork, "s")
    const rows = yield* sql<{
      slot_id: string
      depth: number
      version_id: string
      amend_count: number
    }>`
      ${pathSegments(sql, chatId, leaf, null)}
      SELECT s.id AS slot_id, s.depth, v.id AS version_id,
        (SELECT count(*) FROM version_history h WHERE h.version_id = v.id) AS amend_count
      FROM segments g
      CROSS JOIN slots s ON s.chain_id = g.chain_id AND s.depth BETWEEN g.lo AND g.hi
      JOIN versions v ON v.id = ${selected}
      WHERE NOT ${slotDeletedIn(sql, fork, "s")}
      ORDER BY s.depth ASC`
    return rows.map((r) => ({
      slotId: r.slot_id,
      depth: r.depth,
      versionId: r.version_id,
      amendCount: r.amend_count
    }))
  })

interface CompactionRow {
  readonly id: string
  readonly chat_id: string
  readonly scope_key: string
  readonly provider_kind: string
  readonly model_id: string | null
  readonly first_slot_id: string
  readonly last_slot_id: string
  readonly slot_count: number
  readonly parent_compaction_id: string | null
  readonly format: ProviderCompactionFormat
  readonly content_text: string | null
  readonly payload_json: string
  readonly covered_prefix_hash: string | null
  readonly token_count: number | null
  readonly input_tokens: number | null
  readonly stage_id: string
  readonly status: ProviderCompactionStatus
  readonly created_at: number
}

const toCompactionView = (row: CompactionRow): ProviderCompactionView => ({
  id: row.id,
  chatId: row.chat_id as ChatId,
  scopeKey: row.scope_key,
  providerKind: row.provider_kind,
  modelId: row.model_id,
  firstSlotId: row.first_slot_id as SlotId,
  lastSlotId: row.last_slot_id as SlotId,
  slotCount: row.slot_count,
  parentCompactionId: row.parent_compaction_id,
  format: row.format,
  contentText: row.content_text,
  tokenCount: row.token_count,
  inputTokens: row.input_tokens,
  stageId: row.stage_id,
  status: row.status,
  createdAt: row.created_at
})

/**
 * Validates that every recorded input of a `provider_compactions` row matches the active branch
 * path's exact slot order, selected version, and amend count (mirroring `lcmLayer.ts`).
 */
export const validCompactionsOnPath = (
  sql: SqlClient.SqlClient,
  chatId: string,
  path: ReadonlyArray<PathSlotInfo>,
  options: { readonly stageId?: string; readonly scopeKey?: string; readonly activeOnly?: boolean } = {}
) =>
  Effect.gen(function* () {
    if (path.length === 0) return [] as ReadonlyArray<CompactionRow>
    const bySlot = new Map<string, { readonly index: number; readonly info: PathSlotInfo }>()
    path.forEach((info, index) => bySlot.set(info.slotId, { index, info }))
    const rows = yield* sql<CompactionRow>`
      SELECT * FROM provider_compactions
      WHERE chat_id = ${chatId}
        AND (${options.stageId ?? null} IS NULL OR stage_id = ${options.stageId ?? ""})
        AND (${options.scopeKey ?? null} IS NULL OR scope_key = ${options.scopeKey ?? ""})
        AND (${options.activeOnly ? 1 : 0} = 0 OR status = 'active')
      ORDER BY created_at DESC, id DESC`
    const valid: Array<CompactionRow> = []
    for (const row of rows) {
      const first = bySlot.get(row.first_slot_id)
      const last = bySlot.get(row.last_slot_id)
      if (!first || !last || last.index < first.index) continue
      const inputs = yield* sql<{
        ordinal: number
        slot_id: string
        version_id: string
        amend_count: number
      }>`
        SELECT ordinal, slot_id, version_id, amend_count
        FROM provider_compaction_inputs
        WHERE compaction_id = ${row.id}
        ORDER BY ordinal ASC`
      const expectedSpan = last.index - first.index + 1
      if (inputs.length === 0 || inputs.length !== expectedSpan) continue
      let ok = true
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i]!
        const expectedSlot = path[first.index + i]
        if (
          !expectedSlot ||
          expectedSlot.slotId !== inp.slot_id ||
          expectedSlot.versionId !== inp.version_id ||
          expectedSlot.amendCount !== inp.amend_count
        ) {
          ok = false
          break
        }
      }
      if (ok) valid.push(row)
    }
    return valid
  })

/** Read turn reminders attached to active slots/versions along `path` (optionally after `afterSlotId`). */
export const readPathTurnReminders = (
  sql: SqlClient.SqlClient,
  chatId: string,
  path: ReadonlyArray<PathSlotInfo>,
  options: { readonly stageId?: string; readonly afterSlotId?: string | null } = {}
) =>
  Effect.gen(function* () {
    if (path.length === 0) return [] as ReadonlyArray<TurnReminder>
    let startIdx = 0
    if (options.afterSlotId) {
      const at = path.findIndex((p) => p.slotId === options.afterSlotId)
      if (at >= 0) startIdx = at + 1
    }
    const slice = path.slice(startIdx)
    if (slice.length === 0) return [] as ReadonlyArray<TurnReminder>
    const versionSet = new Set(slice.map((p) => p.versionId))
    const order = new Map(slice.map((p, idx) => [p.slotId, idx]))
    const rows = yield* sql<{
      id: string
      chat_id: string
      slot_id: string
      version_id: string
      stage_id: string
      kind: TurnReminderKind
      dedupe_key: string | null
      title: string | null
      content: string
      meta_json: string | null
      created_at: number
    }>`
      SELECT * FROM turn_reminders
      WHERE chat_id = ${chatId}
        AND (${options.stageId ?? null} IS NULL OR stage_id = ${options.stageId ?? ""})
        AND slot_id IN ${sql.in(slice.map((p) => p.slotId))}
      ORDER BY created_at ASC, id ASC`
    return rows
      .filter((r) => versionSet.has(r.version_id))
      .sort((a, b) => {
        const oa = order.get(a.slot_id) ?? 0
        const ob = order.get(b.slot_id) ?? 0
        return oa !== ob ? oa - ob : a.created_at - b.created_at
      })
      .map(
        (r): TurnReminder => ({
          id: r.id,
          chatId: r.chat_id as ChatId,
          slotId: r.slot_id as SlotId,
          versionId: r.version_id as VersionId,
          stageId: r.stage_id,
          kind: r.kind,
          dedupeKey: r.dedupe_key,
          title: r.title,
          content: r.content,
          metaJson: r.meta_json,
          createdAt: r.created_at
        })
      )
  })

export const makeThinkingPreservationWriteHandlers = (bin: Bin) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const graph = makeGraphWrites(sql, bin.drafts)
    return {
      ChangeThinkingSettings: ({ userId, chatId, forkId, change }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const activeFork = forkId ?? (yield* forkAt(sql, chatId, null))
          const [latest] = yield* sql<{ value_json: string }>`
            SELECT value_json FROM state_events e
            WHERE chat_id = ${chatId} AND slot_id IS NULL AND scope IS NULL AND key = 'thinking.settings'
              AND ${eventApplies(sql, activeFork, "e")}
            ORDER BY seq DESC LIMIT 1`
          const next: Record<string, unknown> = latest
            ? (JSON.parse(latest.value_json) as Record<string, unknown>)
            : {}
          for (const [key, value] of Object.entries(change)) {
            if (value === undefined) continue
            if (value === null) delete next[key]
            else next[key] = value
          }
          yield* graph.insertStateEvent(
            userId,
            chatId,
            null,
            null,
            null,
            { key: "thinking.settings", value: next as never },
            forkId ?? null
          )
        }).pipe(transaction(sql, "ChangeThinkingSettings")),

      RecordTurnReminders: ({ userId, chatId, slotId, versionId, stageId, reminders }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const now = Date.now()
          const inserted: Array<string> = []
          const UPSERT_KINDS = new Set<TurnReminderKind>(["stage_handoff", "direction", "turn_cue"])
          for (const item of reminders) {
            if (item.dedupeKey != null) {
              const [existing] = yield* sql<{ id: string }>`
                SELECT id FROM turn_reminders
                WHERE chat_id = ${chatId} AND slot_id = ${slotId} AND version_id = ${versionId}
                  AND stage_id = ${stageId} AND kind = ${item.kind} AND dedupe_key = ${item.dedupeKey}
                LIMIT 1`
              if (existing) {
                if (UPSERT_KINDS.has(item.kind)) {
                  yield* sql`
                    UPDATE turn_reminders
                    SET title = ${item.title ?? null}, content = ${item.content}, meta_json = ${item.metaJson ?? null}
                    WHERE id = ${existing.id}`
                }
                continue
              }
            }
            const id = uuidv7()
            yield* sql`INSERT INTO turn_reminders ${sql.insert({
              id,
              chat_id: chatId,
              slot_id: slotId,
              version_id: versionId,
              stage_id: stageId,
              kind: item.kind,
              dedupe_key: item.dedupeKey ?? null,
              title: item.title ?? null,
              content: item.content,
              meta_json: item.metaJson ?? null,
              created_at: now
            })}`
            inserted.push(id)
          }
          return inserted
        }).pipe(transaction(sql, "RecordTurnReminders")),

      SaveProviderCompaction: ({
        userId,
        chatId,
        scopeKey,
        providerKind,
        modelId,
        firstSlotId,
        lastSlotId,
        slotCount,
        parentCompactionId,
        format,
        contentText,
        payloadJson,
        coveredPrefixHash,
        tokenCount,
        inputTokens,
        stageId,
        inputs
      }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const id = uuidv7()
          const now = Date.now()
          yield* sql`INSERT INTO provider_compactions ${sql.insert({
            id,
            chat_id: chatId,
            scope_key: scopeKey,
            provider_kind: providerKind,
            model_id: modelId ?? null,
            first_slot_id: firstSlotId,
            last_slot_id: lastSlotId,
            slot_count: slotCount,
            parent_compaction_id: parentCompactionId ?? null,
            format,
            content_text: contentText ?? null,
            payload_json: payloadJson,
            covered_prefix_hash: coveredPrefixHash ?? null,
            token_count: tokenCount ?? null,
            input_tokens: inputTokens ?? null,
            stage_id: stageId,
            status: "active",
            created_at: now
          })}`
          for (const [ordinal, input] of inputs.entries()) {
            yield* sql`INSERT INTO provider_compaction_inputs ${sql.insert({
              compaction_id: id,
              ordinal,
              slot_id: input.slotId,
              version_id: input.versionId,
              amend_count: input.amendCount
            })}`
          }
          const [row] = yield* sql<CompactionRow>`SELECT * FROM provider_compactions WHERE id = ${id}`
          return toCompactionView(row!)
        }).pipe(transaction(sql, "SaveProviderCompaction")),

      CompleteProviderCompactionJob: ({
        userId,
        jobId,
        rolloutId,
        scopeKey,
        providerKind,
        modelId,
        parentCompactionId,
        format,
        contentText,
        payloadJson,
        coveredPrefixHash,
        tokenCount,
        inputTokens,
        stageId,
        inputs
      }) =>
        Effect.gen(function* () {
          const [job] = yield* sql<{
            chat_id: string
            first_slot_id: string
            last_slot_id: string
          }>`
            SELECT j.chat_id, j.first_slot_id, j.last_slot_id
            FROM summarization_jobs j JOIN chats c ON c.id = j.chat_id
            WHERE j.id = ${jobId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND j.status = 'processing'`
          if (!job) return yield* new NotFound({ entity: "summary job", id: jobId })
          const id = uuidv7()
          const now = Date.now()
          const validInputs = inputs.filter((i): i is { slotId: SlotId; versionId: VersionId; amendCount: number } =>
            i.versionId !== null
          )
          let effectiveFirstSlotId: string = job.first_slot_id
          let combinedInputs: ReadonlyArray<{ readonly slotId: string; readonly versionId: string; readonly amendCount: number }> =
            validInputs
          if (parentCompactionId) {
            const [parentRow] = yield* sql<CompactionRow>`
              SELECT * FROM provider_compactions WHERE id = ${parentCompactionId} AND chat_id = ${job.chat_id}`
            if (parentRow) {
              const parentInputs = yield* sql<{
                slot_id: string
                version_id: string
                amend_count: number
              }>`
                SELECT slot_id, version_id, amend_count
                FROM provider_compaction_inputs
                WHERE compaction_id = ${parentCompactionId}
                ORDER BY ordinal ASC`
              if (parentInputs.length > 0) {
                effectiveFirstSlotId = parentRow.first_slot_id
                const seen = new Set(parentInputs.map((p) => p.slot_id))
                combinedInputs = [
                  ...parentInputs.map((p) => ({
                    slotId: p.slot_id,
                    versionId: p.version_id,
                    amendCount: p.amend_count
                  })),
                  ...validInputs.filter((v) => !seen.has(v.slotId))
                ]
              }
              yield* sql`UPDATE provider_compactions SET status = 'superseded' WHERE id = ${parentCompactionId}`
            }
          }
          yield* sql`INSERT INTO provider_compactions ${sql.insert({
            id,
            chat_id: job.chat_id,
            scope_key: scopeKey,
            provider_kind: providerKind,
            model_id: modelId ?? null,
            first_slot_id: effectiveFirstSlotId,
            last_slot_id: job.last_slot_id,
            slot_count: Math.max(1, combinedInputs.length),
            parent_compaction_id: parentCompactionId ?? null,
            format,
            content_text: contentText ?? null,
            payload_json: payloadJson,
            covered_prefix_hash: coveredPrefixHash ?? null,
            token_count: tokenCount ?? null,
            input_tokens: inputTokens ?? null,
            stage_id: stageId,
            status: "active",
            created_at: now
          })}`
          for (const [ordinal, input] of combinedInputs.entries()) {
            yield* sql`INSERT INTO provider_compaction_inputs ${sql.insert({
              compaction_id: id,
              ordinal,
              slot_id: input.slotId,
              version_id: input.versionId,
              amend_count: input.amendCount
            })}`
          }
          yield* sql`UPDATE rollouts SET status = 'completed', updated_at = ${now}, completed_at = ${now} WHERE id = ${rolloutId}`
          yield* sql`UPDATE summarization_jobs SET status = 'complete', updated_at = ${now} WHERE id = ${jobId}`
          const [row] = yield* sql<CompactionRow>`SELECT * FROM provider_compactions WHERE id = ${id}`
          return toCompactionView(row!)
        }).pipe(transaction(sql, "CompleteProviderCompactionJob")),

      ConvertProviderCompaction: ({ userId, chatId, compactionId }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const [row] = yield* sql<CompactionRow>`
            SELECT * FROM provider_compactions WHERE id = ${compactionId} AND chat_id = ${chatId}`
          if (!row) return yield* new NotFound({ entity: "provider compaction", id: compactionId })
          if (row.status !== "active")
            return yield* new StorageError({
              operation: "ConvertProviderCompaction",
              reason: "constraint",
              message: `This compaction is already ${row.status} and cannot be converted again.`
            })
          if (!row.content_text?.trim())
            return yield* new StorageError({
              operation: "ConvertProviderCompaction",
              reason: "constraint",
              message: "Opaque encrypted compactions have no readable summary text to convert."
            })
          const inputs = yield* sql<{
            ordinal: number
            slot_id: string
            version_id: string
            amend_count: number
          }>`
            SELECT ordinal, slot_id, version_id, amend_count
            FROM provider_compaction_inputs
            WHERE compaction_id = ${compactionId}
            ORDER BY ordinal ASC`
          const [chainCount] = yield* sql<{ n: number }>`
            WITH RECURSIVE chain(id, parent_slot_id, n) AS (
              SELECT id, parent_slot_id, 1 FROM slots WHERE id = ${row.last_slot_id} AND chat_id = ${chatId}
              UNION ALL
              SELECT s.id, s.parent_slot_id, c.n + 1 FROM slots s JOIN chain c ON s.id = c.parent_slot_id
              WHERE c.id <> ${row.first_slot_id} AND s.chat_id = ${chatId} AND c.n < 10000
            )
            SELECT n FROM chain WHERE id = ${row.first_slot_id} LIMIT 1`
          const summarySlotCount = chainCount?.n ?? Math.max(1, row.slot_count)
          const summaryId = uuidv7()
          const revisionId = uuidv7()
          const now = Date.now()
          const content = row.content_text
          yield* sql`INSERT INTO summary_revisions ${sql.insert({
            id: revisionId,
            summary_id: summaryId,
            rollout_id: null,
            content,
            token_count: row.token_count ?? tokensOf({ content }),
            origin: "user",
            created_at: now
          })}`
          yield* sql`INSERT INTO summaries ${sql.insert({
            id: summaryId,
            chat_id: chatId,
            level: 1,
            selected_revision_id: revisionId,
            first_slot_id: row.first_slot_id,
            last_slot_id: row.last_slot_id,
            slot_count: summarySlotCount,
            status: "complete",
            rollout_id: null,
            batch_id: null,
            created_at: now,
            images_json: null,
            audience_json: null,
            input_token_count: row.input_tokens ?? null,
            swipe_of: null,
            swipe_pinned: 0
          })}`
          for (const input of inputs) {
            yield* sql`INSERT INTO summary_inputs ${sql.insert({
              summary_id: summaryId,
              ordinal: input.ordinal,
              slot_id: input.slot_id,
              version_id: input.version_id,
              amend_count: input.amend_count
            })}`
          }
          yield* sql`UPDATE summaries SET sealed = 1 WHERE id = ${summaryId}`
          yield* sql`UPDATE provider_compactions SET status = 'converted' WHERE id = ${compactionId}`
          return { summaryId, revisionId }
        }).pipe(transaction(sql, "ConvertProviderCompaction")),

      RecordStageRollout: ({ userId, chatId, slotId, versionId, stageId, rolloutId, parentStageRolloutId }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          yield* sql`INSERT INTO stage_rollouts (
              chat_id, slot_id, version_id, stage_id, rollout_id, parent_stage_rollout_id, created_at
            ) VALUES (
              ${chatId}, ${slotId}, ${versionId}, ${stageId}, ${rolloutId}, ${parentStageRolloutId ?? null}, ${Date.now()}
            )
            ON CONFLICT(version_id, stage_id) DO UPDATE SET
              rollout_id = excluded.rollout_id,
              parent_stage_rollout_id = excluded.parent_stage_rollout_id,
              created_at = excluded.created_at`
        }).pipe(transaction(sql, "RecordStageRollout"))
    } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
  })

export const makeThinkingPreservationReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    ListTurnReminders: ({ userId, chatId, forkId, leafSlotId, stageId, afterSlotId }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        return yield* readPathTurnReminders(sql, chatId, path, {
          ...(stageId !== undefined ? { stageId } : {}),
          ...(afterSlotId !== undefined ? { afterSlotId } : {})
        })
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("ListTurnReminders")),

    ListProviderCompactions: ({ userId, chatId, forkId, leafSlotId, stageId }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        const rows = yield* validCompactionsOnPath(sql, chatId, path, {
          ...(stageId !== undefined ? { stageId } : {})
        })
        return rows.map(toCompactionView)
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("ListProviderCompactions")),

    FindActiveProviderCompactions: ({ userId, chatId, forkId, leafSlotId, stageId, scopeKey }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        const rows = yield* validCompactionsOnPath(sql, chatId, path, {
          stageId: stageId ?? "",
          ...(scopeKey !== undefined ? { scopeKey } : {}),
          activeOnly: true
        })
        return rows.map((row) => ({
          ...toCompactionView(row),
          payloadJson: row.payload_json,
          coveredPrefixHash: row.covered_prefix_hash
        }))
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("FindActiveProviderCompactions")),

    FindStageRolloutChain: ({ userId, chatId, forkId, leafSlotId, stageId }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        if (path.length === 0) return []
        const bySlot = new Map(path.map((p, idx) => [p.slotId, { idx, versionId: p.versionId }]))
        const rows = yield* sql<{
          slot_id: string
          version_id: string
          rollout_id: string
          parent_stage_rollout_id: string | null
          transcript_json: string | null
          created_at: number
        }>`
          SELECT sr.slot_id, sr.version_id, sr.rollout_id, sr.parent_stage_rollout_id,
            p.transcript_json, sr.created_at
          FROM stage_rollouts sr
          LEFT JOIN rollout_payloads p ON p.rollout_id = sr.rollout_id
          WHERE sr.chat_id = ${chatId} AND sr.stage_id = ${stageId}
            AND sr.slot_id IN ${sql.in(path.map((p) => p.slotId))}`
        return rows
          .filter((r) => bySlot.get(r.slot_id)?.versionId === r.version_id)
          .sort((a, b) => (bySlot.get(a.slot_id)?.idx ?? 0) - (bySlot.get(b.slot_id)?.idx ?? 0))
          .map((r) => ({
            slotId: r.slot_id as SlotId,
            versionId: r.version_id as VersionId,
            rolloutId: r.rollout_id,
            parentStageRolloutId: r.parent_stage_rollout_id,
            transcriptJson: r.transcript_json,
            createdAt: r.created_at
          }))
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("FindStageRolloutChain"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
