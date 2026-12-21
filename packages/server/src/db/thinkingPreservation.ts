import { combinedNotes, noteAccessAt, type NoteSource } from "./lcmNotes.ts"
// Storage operations for Thinking Preservation, immutable per-turn reminders, provider-native
// compactions, and per-stage persistent workflow rollout chains (spec/THINKING-PRESERVATION.md).
// Runs inside the database writer/reader workers; never touches SQLite on the main thread.
import { audienceKey } from "./lcmAudience.ts"
import { lastShown, onForkPath } from "./forks.ts"
import { pickSwipe } from "./lcmFork.ts"
import { firstStagePosition } from "./stageAudience.ts"
import { effectiveOverride } from "./forkState.ts"
import { stageScope, summaryTip } from "./lcmStage.ts"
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
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { nativeRunCompactionMatchesPath } from "../agent/compaction.ts"
import { latestNativeRunCompaction } from "../agent/workshopHistory.ts"
import { createHash } from "node:crypto"
import { agentToken as persistentToken, stageToken } from "@dreamspan/shared/agentAudience.ts"
import { swipeGroupOf } from "./lcmFork.ts"
import { existingCopy } from "./lcmStage.ts"
import { readSummary } from "./lcmReads.ts"
import { stageInputStamp } from "./stageInputs.ts"
import { tokensOf } from "../assembler/st.ts"
import type { ContextSnapshot } from "../assembler/types.ts"
import { windowPieces } from "./displayPath.ts"
import { eventApplies, forkAt, inFork, shownIn, shownVersionDeletedIn, slotDeletedIn, viewAt } from "./forkState.ts"
import { lcmView, placesOf, positionIn } from "./lcmDisplay.ts"
import { selectSummaryLayer } from "./lcmLayer.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
import { hasVersionPayload } from "./libraryAttachments.ts"
import { agentToken, audienceIds, characterIds } from "./lcmAudience.ts"
import { NotFound, StorageError, type ReadOps, type WriteOps } from "./ops.ts"
import { pathSegments } from "./pathSegments.ts"
import { hydratePayloadValue, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { query, transaction } from "./tx.ts"
import type { Bin } from "./bin.ts"
import { makeGraphWrites } from "./graphWrites.ts"

const ownedChat = (sql: SqlClient.SqlClient, userId: UserId, chatId: string) =>
  sql<{
    id: string
  }>`SELECT id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`.pipe(
    Effect.flatMap(([row]) => (row ? Effect.succeed(row) : Effect.fail(new NotFound({ entity: "chat", id: chatId }))))
  )

export interface PathSlotInfo {
  readonly slotId: string
  readonly depth: number
  /** 0-based position on the fork's display path (equals `depth` without insertions). */
  readonly position: number
  /** Shown version when the slot is visible (not deleted, not context_excluded, valid payload); else null. */
  readonly visibleVersionId: string | null
  /** Shown version for any non-deleted slot (for timeline reminders and stage rollout chains). */
  readonly shownVersionId: string | null
  readonly amendCount: number
}

/**
 * Slots along the fork's display path up to `leafSlotId` in root→leaf order, honoring display-path
 * insertions (`lcmView` / `windowPieces`) and visibility (`slotDeletedIn`, `contextExcludedIn`,
 * `shownVersionDeletedIn`, payload presence) identically to `lcmPath.ts`.
 */
export const activePathSlots = (
  sql: SqlClient.SqlClient,
  chatId: string,
  leafSlotId: string | null,
  /** A finished turn can own work even when it contributed no text to the model's context. */
  shown: "timeline" | "subagents" = "timeline"
) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, leafSlotId)
    let leaf = leafSlotId
    if (leaf === null) {
      const [row] = fork
        ? yield* sql<{ tip_slot_id: string | null }>`SELECT tip_slot_id FROM forks WHERE id = ${fork}`
        : yield* sql<{
            tip_slot_id: string | null
          }>`SELECT active_leaf_slot_id AS tip_slot_id FROM chats WHERE id = ${chatId}`
      leaf = row?.tip_slot_id ?? null
    }
    if (leaf === null) return [] as ReadonlyArray<PathSlotInfo>
    const selected = shownIn(sql, fork, "s")
    const slotDeleted = slotDeletedIn(sql, fork, "s")
    const versionDeleted = shownVersionDeletedIn(sql, fork, "v")
    const excluded = contextExcludedIn(sql, fork)
    const { pieces } = yield* lcmView(sql, chatId, fork)
    const end = pieces === null ? null : positionIn(pieces, (yield* placesOf(sql, chatId, [leaf])).get(leaf))
    const selectCols = sql`
      p.id AS slot_id,
      s.depth,
      p.position,
      CASE WHEN NOT ${slotDeleted} AND ${excluded} = 0 AND NOT ${versionDeleted}
        AND v.status NOT IN ('generating', 'failed') AND ${hasVersionPayload(sql)}
        THEN v.id END AS visible_version_id,
      CASE WHEN NOT ${slotDeleted}
        ${shown === "subagents" ? sql`AND ${excluded} = 0 AND NOT ${versionDeleted} AND v.status <> 'generating'` : sql``}
        THEN v.id END AS shown_version_id,
      (SELECT count(*) FROM version_history h WHERE h.version_id = v.id) AS amend_count
      FROM path p
      JOIN slots s ON s.id = p.id
      LEFT JOIN versions v ON v.id = ${selected}
      ORDER BY p.position ASC`
    const rows =
      pieces !== null && end !== null
        ? yield* sql<{
            slot_id: string
            depth: number
            position: number
            visible_version_id: string | null
            shown_version_id: string | null
            amend_count: number
          }>`WITH w(chain_id, lo, hi, slot_id, start) AS (
              SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4
              FROM json_each(${windowPieces(pieces, 0, end)})
            ), path(id, position) AS (
              SELECT s.id, w.start + s.depth - w.lo
              FROM w CROSS JOIN slots s ON s.chain_id = w.chain_id AND s.depth BETWEEN w.lo AND w.hi
              WHERE w.slot_id IS NULL
              UNION ALL SELECT w.slot_id, w.start FROM w WHERE w.slot_id IS NOT NULL
            )
            SELECT ${selectCols}`
        : yield* sql<{
            slot_id: string
            depth: number
            position: number
            visible_version_id: string | null
            shown_version_id: string | null
            amend_count: number
          }>`${pathSegments(sql, chatId, leaf, null)},
            path(id, position) AS (
              SELECT s.id, s.depth
              FROM segments g
              CROSS JOIN slots s ON s.chain_id = g.chain_id AND s.depth BETWEEN g.lo AND g.hi
            )
            SELECT ${selectCols}`
    return rows.map((r) => ({
      slotId: r.slot_id,
      depth: r.depth,
      position: r.position,
      visibleVersionId: r.visible_version_id,
      shownVersionId: r.shown_version_id,
      amendCount: r.visible_version_id !== null ? r.amend_count : 0
    }))
  })

type Prior = ReadonlyArray<{ readonly id: string; readonly revision: string }>

/** Freeze the ordered visible prefix with the private inputs in the assembly transaction.
 * A version can be amended in place, or acquire another attempt or cue with no amendment. */
export const inlineStageStamp = (sql: SqlClient.SqlClient, token: string, path: readonly PathSlotInfo[]) =>
  Effect.gen(function* () {
    const visible = path.filter((p) => p.visibleVersionId !== null)
    const stage = yield* stageInputStamp(
      sql,
      token,
      visible.map((p) => p.visibleVersionId!)
    )
    return createHash("sha256")
      .update(JSON.stringify([stage, visible.map((p) => [p.slotId, p.visibleVersionId, p.amendCount])]))
      .digest("hex")
  })

// Only persistent stages use the envelope. Unwrap before exposing the provider's original
// thinking hash (including null). A pre-stamp stage artifact cannot prove its inputs.
const stageMetadata = "stage:v1:"
const stageHash = (hash: string | null | undefined, stamp: string, prior: Prior) =>
  stageMetadata + JSON.stringify({ stamp, prior, hash: hash ?? null })

const validPrior = (sql: SqlClient.SqlClient, chatId: string, token: string, prior: Prior) =>
  Effect.gen(function* () {
    if (!prior.length) return true
    const [chat] = yield* sql<{ owner_user_id: UserId }>`SELECT owner_user_id FROM chats WHERE id=${chatId}`
    if (!chat) return false
    for (const pin of prior) {
      let summary = yield* readSummary(sql, chat.owner_user_id, pin.id)
      // Shared history is inherited at a particular revision, independent of later story edits.
      const owner = persistentToken(summary.audience)
      if (!owner) {
        const group = yield* swipeGroupOf(sql, pin.id)
        const fork = yield* viewAt(sql, chatId, null)
        if (
          !group ||
          !fork ||
          (yield* existingCopy(
            sql,
            chat.owner_user_id,
            fork,
            group.root,
            audienceKey([...(summary.audience ?? []), token])
          ))
        )
          return false
      }
      if (!owner && summary.revisionId !== pin.revision)
        summary = yield* readSummary(sql, chat.owner_user_id, pin.id, pin.revision)
      if (
        !summary.fresh ||
        summary.chatId !== chatId ||
        (owner && owner !== token) ||
        summary.revisionId !== pin.revision ||
        summary.status === "superseded"
      )
        return false
    }
    return true
  }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(false)))

interface CompactionRow {
  readonly note_ids_json: string | null
  readonly prior?: Prior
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
  readonly trigger_kind: "on_demand" | "inline"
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
 * Validates that every recorded input of a `provider_compactions` row matches the active display
 * path's exact visible slots, selected versions, and amend counts (invalidating on edits, swipes,
 * exclusions/un-exclusions, deletions, or display-path insertions inside the covered span).
 */
export const validCompactionsOnPath = (
  sql: SqlClient.SqlClient,
  chatId: string,
  path: ReadonlyArray<PathSlotInfo>,
  options: {
    readonly stageId?: string
    readonly scopeKey?: string
    readonly activeOnly?: boolean
    readonly noteSource?: NoteSource
    readonly noteAgent?: string
  } = {}
) =>
  Effect.gen(function* () {
    if (path.length === 0) return [] as ReadonlyArray<CompactionRow>
    const bySlot = new Map<string, { readonly index: number; readonly info: PathSlotInfo }>()
    path.forEach((info, index) => bySlot.set(info.slotId, { index, info }))
    const fork = yield* viewAt(sql, chatId, path.at(-1)!.slotId)
    const rows = yield* sql<CompactionRow & { converted_here: number }>`
      SELECT c.*, EXISTS (
        SELECT 1 FROM summary_sources src WHERE src.compaction_id=c.id
          AND ${effectiveOverride(sql, "summary_swipe", fork, "src.root_id")} IS NOT NULL
      ) AS converted_here FROM provider_compactions c
      WHERE chat_id = ${chatId}
        AND (${options.stageId ?? null} IS NULL OR stage_id = ${options.stageId ?? ""})
        AND (${options.scopeKey ?? null} IS NULL OR scope_key = ${options.scopeKey ?? ""})
        AND (${options.activeOnly ? 1 : 0} = 0 OR status = 'active')
      ORDER BY created_at DESC, id DESC`
    if (!rows.length) return []
    const allowed = yield* noteAccessAt(
      sql,
      chatId,
      options.noteSource === undefined ? path.at(-1)!.slotId : options.noteSource,
      [options.stageId ?? ""],
      options.noteAgent
    )
    const valid: Array<CompactionRow> = []
    for (const row of rows) {
      if (!allowed(row.note_ids_json) || (row.converted_here && options.activeOnly)) continue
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
      const visibleSpan = path.slice(first.index, last.index + 1).filter((p) => p.visibleVersionId !== null)
      if (inputs.length === 0 || inputs.length !== visibleSpan.length) continue
      let ok = true
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i]!
        const expectedSlot = visibleSpan[i]
        if (
          !expectedSlot ||
          expectedSlot.slotId !== inp.slot_id ||
          expectedSlot.visibleVersionId !== inp.version_id ||
          expectedSlot.amendCount !== inp.amend_count
        ) {
          ok = false
          break
        }
      }
      if (!ok) continue
      if (persistentToken([row.stage_id])) {
        if (!row.covered_prefix_hash?.startsWith(stageMetadata)) continue
        const meta = JSON.parse(row.covered_prefix_hash.slice(stageMetadata.length)) as {
          stamp: string
          prior: Prior
          hash: string | null
        }
        // Every chained result covers the entire prefix, including its parent's private inputs.
        if (meta.stamp !== (yield* inlineStageStamp(sql, row.stage_id, path.slice(0, last.index + 1)))) continue
        if (!(yield* validPrior(sql, chatId, row.stage_id, meta.prior))) continue
        valid.push({
          ...row,
          status: row.converted_here ? "converted" : row.status,
          covered_prefix_hash: meta.hash,
          prior: meta.prior
        })
      } else valid.push(row.converted_here ? { ...row, status: "converted" } : row)
    }
    return valid
  })

export const findValidMidRunCompactionOnPath = (
  sql: SqlClient.SqlClient,
  path: ReadonlyArray<PathSlotInfo>,
  scopeKey: string,
  afterDepth: number,
  options?: { readonly sameScopeOnly?: boolean; readonly slotId?: string }
) =>
  Effect.gen(function* () {
    const candidates = path.filter(
      (p) =>
        p.position > afterDepth &&
        p.visibleVersionId !== null &&
        p.amendCount === 0 &&
        (options?.slotId === undefined || p.slotId === options.slotId)
    )
    if (candidates.length === 0) return null
    const versionIds = candidates.map((p) => p.visibleVersionId!)
    const rows = yield* sql<{ version_id: string; transcript_json: string }>`
      SELECT v.id AS version_id, p.transcript_json
      FROM json_each(${JSON.stringify(versionIds)}) wanted
      JOIN versions v ON v.id = wanted.value
      JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
      WHERE p.transcript_json IS NOT NULL
        AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agentAssembly.workshop') = 1
        AND instr(p.transcript_json, '"nativeCompaction"') > 0`
    if (rows.length === 0) return null
    const byVersion = new Map(rows.map((r) => [r.version_id, r.transcript_json]))
    for (let i = path.length - 1; i >= 0; i--) {
      const slot = path[i]!
      if (slot.position <= afterDepth || slot.visibleVersionId === null || slot.amendCount > 0) continue
      if (options?.slotId !== undefined && slot.slotId !== options.slotId) continue
      const transcriptJson = byVersion.get(slot.visibleVersionId)
      if (!transcriptJson) continue
      const raw = JSON.parse(transcriptJson) as Array<AgentMessage>
      // Only a Workshop can advance ordinary coverage, including predecessor and reminder reads.
      const found = latestNativeRunCompaction(raw, slot.visibleVersionId)
      if (!found || found.summary.story || found.compaction.stageBinding) continue
      const sameScope = found.compaction.scopeKey === scopeKey
      if (options?.sameScopeOnly && !sameScope) continue
      if (!sameScope && !found.summary.content.trim()) continue
      const visibleBefore = path
        .slice(0, i)
        .flatMap((p) =>
          p.visibleVersionId !== null
            ? [{ slotId: p.slotId, versionId: p.visibleVersionId, amendCount: p.amendCount }]
            : []
        )
      if (!nativeRunCompactionMatchesPath(found.compaction.coveredInputs, visibleBefore)) continue
      const prev = i > 0 ? path[i - 1]! : null
      return {
        slotIndex: i,
        slotId: slot.slotId,
        precedingSlotId: prev?.slotId ?? null,
        precedingPosition: prev?.position ?? -1,
        visibleBefore,
        summary: found.summary,
        compaction: found.compaction,
        sameScope
      }
    }
    return null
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
    const slice = path.slice(startIdx).filter((p) => p.shownVersionId !== null)
    if (slice.length === 0) return [] as ReadonlyArray<TurnReminder>
    const versionSet = new Set(slice.map((p) => p.shownVersionId!))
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
      .map((r): TurnReminder => ({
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
      }))
  })

type Writes = Parameters<typeof WriteOps.of>[0]

const writeReminders = (
  sql: SqlClient.SqlClient,
  { chatId, slotId, versionId, stageId, reminders }: Parameters<Writes["RecordTurnReminders"]>[0]
) =>
  Effect.gen(function* () {
    const now = Date.now()
    const inserted: Array<string> = []
    const UPSERT_KINDS = new Set<TurnReminderKind>(["stage_handoff", "direction", "turn_cue", "ephemeral_tail"])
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
  })

interface StagePin {
  readonly user_id: UserId
  readonly chat_id: ChatId
  readonly fork_id: string | null
  readonly slot_id: SlotId
  readonly version_id: VersionId
  readonly leaf_slot_id: SlotId | null
  readonly stage_id: string
  readonly rollout_id: string
  readonly sources_json: string | null
  readonly workflow_key: string
  readonly continuity: "persistent" | "per_turn"
}

/** Pin the selection in the originating fork, even when another fork becomes current. The tip
 * may advance while a background stage runs. Only its prefix through the input leaf matters. */
const stageSelection = (sql: SqlClient.SqlClient, pin: StagePin) =>
  Effect.gen(function* () {
    const { chat_id: chatId, slot_id: slotId, version_id: versionId, fork_id: fork, leaf_slot_id: leaf } = pin
    if (fork !== null) {
      const [branch] = yield* sql<{ id: string; tip_slot_id: string | null }>`
        SELECT id, tip_slot_id FROM forks WHERE id = ${fork} AND chat_id = ${chatId} AND deleted_at IS NULL`
      if (!branch || !(yield* onForkPath(sql, chatId, branch, slotId))) return null
    }
    const [target] = yield* sql<{ depth: number; shown: string; edits: number; selected: string | null }>`
      SELECT s.depth, ${shownIn(sql, fork, "s")} AS shown,
        (SELECT count(*) FROM version_history h WHERE h.version_id = v.id) AS edits, sr.rollout_id AS selected
      FROM versions v JOIN slots s ON s.id = v.slot_id
      LEFT JOIN stage_rollouts sr ON sr.version_id = v.id AND sr.stage_id = ${pin.stage_id}
      WHERE v.id = ${versionId} AND s.id = ${slotId} AND s.chat_id = ${chatId}
        AND NOT ${slotDeletedIn(sql, fork, "s")} AND NOT ${shownVersionDeletedIn(sql, fork, "v")}`
    if (!target) return null
    // Check the ids captured with the briefs both before assembly and when consuming the
    // claim. As in SplitSwipeMaterial, older turns may have no recorded selection.
    if (pin.sources_json !== null) {
      const [replaced] = yield* sql`
        SELECT 1 FROM json_each(${pin.sources_json}) src
        LEFT JOIN stage_rollouts sr ON sr.version_id = ${versionId} AND sr.stage_id = src.value ->> 'stageId'
        WHERE (src.value ->> 'rolloutId') IS NOT coalesce(sr.rollout_id, (
          SELECT r.id FROM rollouts r
          WHERE r.spawned_by_rollout_id = (SELECT rollout_id FROM versions WHERE id = ${versionId})
            AND r.role = 'sidecar' AND r.status = 'completed' AND r.agent_handle = src.value ->> 'stageId'
          ORDER BY r.created_at DESC, r.id DESC LIMIT 1
        )) LIMIT 1`
      if (replaced) return null
    }
    const [parent] =
      leaf === null
        ? []
        : yield* sql<{ id: VersionId; user_side: number; edits: number }>`
            SELECT v.id, (SELECT f.writer = 'human' AND f.origin <> 'greeting' FROM versions f
              WHERE f.slot_id = s.id AND f.fork_id IS NULL ORDER BY f.ordinal LIMIT 1) AS user_side,
              (SELECT count(*) FROM version_history h WHERE h.version_id = v.id) AS edits
            FROM slots s JOIN versions v ON v.id = ${shownIn(sql, fork, "s")}
            WHERE s.chat_id = ${chatId} AND s.id = ${leaf} AND NOT ${slotDeletedIn(sql, fork, "s")}`
    let previous: string | null = null
    let prefix: string | null = null
    if (leaf !== null && pin.continuity === "persistent") {
      const path = yield* activePathSlots(sql, chatId, leaf).pipe(inFork(sql, chatId, fork, leaf))
      prefix = yield* inlineStageStamp(sql, stageToken(pin.workflow_key, pin.stage_id), path)
      const [last] = yield* sql<{ rollout_id: string }>`
        SELECT sr.rollout_id FROM json_each(${JSON.stringify(path.map((p) => p.shownVersionId))}) j
        JOIN stage_rollouts sr ON sr.version_id = j.value AND sr.stage_id = ${pin.stage_id}
        WHERE sr.workflow_key = ${pin.workflow_key} AND sr.continuity = 'persistent'
        ORDER BY j.key DESC LIMIT 1`
      previous = last?.rollout_id ?? null
    }
    return {
      stamp: JSON.stringify([target, parent, previous, prefix]),
      depth: target.depth,
      previous,
      userVersion: parent?.user_side === 1 ? parent.id : null
    }
  })

const replyBound = new Set<TurnReminderKind>(["stage_handoff", "direction", "turn_cue", "ephemeral_tail"])

/** Called inside RecordStageRollout or FinishRollout. Consuming the claim, checking its inputs,
 * replacing the recipient's reminders and publishing the new lineage are one writer transaction. */
export const commitStageRun = (
  sql: SqlClient.SqlClient,
  { userId, versionId, rolloutId, stage }: Parameters<Writes["RecordStageRollout"]>[0],
  sidecar: boolean
) =>
  Effect.gen(function* () {
    const { stageId, historyStart, reminders } = stage
    const [pin] = yield* sql<StagePin & { stamp: string }>`
      DELETE FROM stage_attempts WHERE user_id = ${userId} AND version_id = ${versionId}
        AND stage_id = ${stageId} AND rollout_id = ${rolloutId} RETURNING *`
    if (!pin) return false
    const { chat_id: chatId, slot_id: slotId, leaf_slot_id: leaf } = pin
    yield* ownedChat(sql, userId, chatId)
    const [run] = yield* sql`
      SELECT 1 FROM versions v JOIN rollouts r ON r.id = ${rolloutId} AND r.chat_id = ${chatId}
      WHERE v.id = ${versionId} AND r.status = 'running' AND ${
        sidecar
          ? sql`r.role = 'sidecar' AND r.spawned_by_rollout_id = v.rollout_id AND r.agent_handle = ${stageId}`
          : sql`r.id = v.rollout_id`
      }`
    if (!run) return false
    const current = yield* stageSelection(sql, pin)
    if (!current || current.stamp !== pin.stamp) return false

    // A user turn's append-only lore/notes may serve multiple swipes. Only this recipient's
    // own reply rows belong exclusively to the replaced attempt, including an empty replacement.
    yield* sql`DELETE FROM turn_reminders WHERE chat_id = ${chatId} AND slot_id = ${slotId}
      AND version_id = ${versionId} AND stage_id = ${stageId}`
    const here = { userId, chatId, slotId, versionId, stageId }
    if (leaf !== null && current.userVersion !== null) {
      yield* writeReminders(sql, {
        ...here,
        slotId: leaf,
        versionId: current.userVersion,
        reminders: reminders.filter((r) => !replyBound.has(r.kind))
      })
      yield* writeReminders(sql, { ...here, reminders: reminders.filter((r) => replyBound.has(r.kind)) })
    } else {
      yield* writeReminders(sql, { ...here, reminders })
    }
    // Structural, as a rollout's own columns are (generationWrites.ts StartRollout).
    const [start] = historyStart?.slotId
      ? yield* sql<{
          depth: number
        }>`SELECT depth FROM slots WHERE id = ${historyStart.slotId} AND chat_id = ${chatId}`
      : []
    yield* sql`INSERT INTO stage_rollouts (
        chat_id, slot_id, version_id, stage_id, rollout_id, parent_stage_rollout_id, workflow_key, continuity,
        history_start_slot_id, history_start_depth, history_depth, history_state_json, created_at
      ) VALUES (
        ${chatId}, ${slotId}, ${versionId}, ${stageId}, ${rolloutId}, ${current.previous},
        ${pin.workflow_key}, ${pin.continuity},
        ${historyStart?.slotId ?? null}, ${historyStart ? (start?.depth ?? historyStart.depth) : null},
        ${historyStart ? current.depth : null}, ${historyStart?.state ?? null}, ${Date.now()}
      )
      ON CONFLICT(version_id, stage_id) DO UPDATE SET
        rollout_id = excluded.rollout_id,
        parent_stage_rollout_id = excluded.parent_stage_rollout_id,
        workflow_key = excluded.workflow_key,
        continuity = excluded.continuity,
        history_start_slot_id = excluded.history_start_slot_id,
        history_start_depth = excluded.history_start_depth,
        history_depth = excluded.history_depth,
        history_state_json = excluded.history_state_json,
        created_at = excluded.created_at`
    return true
  })

export const makeThinkingPreservationWriteHandlers = (bin: Bin) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const graph = makeGraphWrites(sql, bin.drafts)
    // Only live attempts may publish. Restart loses all claims, leaving committed runs intact.
    yield* sql`CREATE TEMP TABLE IF NOT EXISTS stage_attempts (
      user_id TEXT NOT NULL, chat_id TEXT NOT NULL, fork_id TEXT, slot_id TEXT NOT NULL,
      version_id TEXT NOT NULL, leaf_slot_id TEXT, stage_id TEXT NOT NULL, rollout_id TEXT NOT NULL,
      workflow_key TEXT NOT NULL, continuity TEXT NOT NULL, sources_json TEXT, stamp TEXT NOT NULL,
      PRIMARY KEY (version_id, stage_id)
    ) WITHOUT ROWID`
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
          const next: Record<string, unknown> = latest ? (JSON.parse(latest.value_json) as Record<string, unknown>) : {}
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

      RecordTurnReminders: (input) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, input.userId, input.chatId)
          return yield* writeReminders(sql, input)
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
          const refused = (message: string) =>
            new StorageError({ operation: "CompleteProviderCompactionJob", reason: "constraint", message })
          const [job] = yield* sql<{
            chat_id: string
            fork_id: string | null
            level: number
            claim_epoch: number
            rollout_id: string | null
            first_slot_id: string
            last_slot_id: string
            audience_json: string | null
          }>`
            SELECT j.chat_id, j.fork_id, j.level, j.claim_epoch, j.rollout_id, j.first_slot_id, j.last_slot_id, j.audience_json
            FROM summarization_jobs j JOIN chats c ON c.id = j.chat_id
            WHERE j.id = ${jobId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND j.status = 'processing'`
          if (!job) return yield* new NotFound({ entity: "summary job", id: jobId })
          // The story's own history, or one persistent stage's over the whole path: a character's view
          // leaves out messages a native compaction can't.
          const audience = job.audience_json === null ? undefined : audienceIds(job.audience_json)
          if (job.level !== 1 || characterIds(audience) !== undefined)
            return yield* refused("Provider compaction is only valid for level-1 jobs over a whole history")
          if (stageId !== (agentToken(audience) ?? ""))
            return yield* refused("Provider compaction must be saved for the history its job summarizes")
          const [rollout] = yield* sql`
            SELECT id FROM rollouts
            WHERE id = ${rolloutId} AND chat_id = ${job.chat_id} AND status = 'running' AND kind = 'summarize'`
          if (!rollout) return yield* new NotFound({ entity: "summary rollout", id: rolloutId })
          let frozen: ContextSnapshot["summaryJob"]
          if (job.rollout_id !== null) {
            const [payload] = yield* sql<{
              context_snapshot_json: string | null
              context_snapshot_blob: Uint8Array | null
            }>`SELECT context_snapshot_json, context_snapshot_blob FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
            const request = payload
              ? ((yield* hydratePayloadValue<ContextSnapshot>(
                  sql,
                  payload.context_snapshot_json,
                  payload.context_snapshot_blob
                )) ?? undefined)
              : undefined
            frozen = request?.summaryJob
            if (
              job.rollout_id !== rolloutId ||
              frozen?.id !== jobId ||
              JSON.stringify(frozen.inputs) !== JSON.stringify(inputs)
            )
              return yield* refused("Completion must use the inputs frozen for this job's active request")
          }
          // Validate display-path root coverage or strict adjacency to an active same-scope parent.
          // Never mutate the parent compaction's status so sibling forks and rollback remain intact.
          const path = yield* activePathSlots(sql, job.chat_id, job.last_slot_id).pipe(
            inFork(sql, job.chat_id, job.fork_id, job.last_slot_id)
          )
          const bySlot = new Map<string, number>()
          path.forEach((p, idx) => bySlot.set(p.slotId, idx))
          const jFirstIdx = bySlot.get(job.first_slot_id)
          const jLastIdx = bySlot.get(job.last_slot_id)
          if (jFirstIdx === undefined || jLastIdx === undefined || jLastIdx < jFirstIdx)
            return yield* refused("Compaction job range is not on the active display path")
          const token = persistentToken([stageId])
          let prior: Prior = frozen?.stagePrior ?? []
          if (token) {
            const range = path.slice(jFirstIdx, jLastIdx + 1)
            if (
              range.length !== inputs.length ||
              range.some(
                (slot, i) =>
                  slot.slotId !== inputs[i]!.slotId ||
                  slot.visibleVersionId !== inputs[i]!.versionId ||
                  slot.amendCount !== inputs[i]!.amendCount
              )
            )
              return yield* refused("The stage's message inputs changed during compaction")
            if (job.claim_epoch > 0 || job.rollout_id !== null) {
              const versions = range.flatMap((p) => (p.visibleVersionId ? [p.visibleVersionId] : []))
              if (frozen?.stageInputs !== (yield* stageInputStamp(sql, token, versions)))
                return yield* refused("The selected stage attempt changed during compaction")
              const current = yield* validPrior(sql, job.chat_id, token, prior).pipe(
                inFork(sql, job.chat_id, job.fork_id, job.last_slot_id)
              )
              if (!current) return yield* refused("The preceding agent summaries changed during compaction")
            }
          }
          const validInputs = inputs.filter(
            (i): i is { slotId: SlotId; versionId: VersionId; amendCount: number } => i.versionId !== null
          )
          if (validInputs.length === 0) return yield* refused("Compaction job has no visible message inputs")
          let effectiveFirstSlotId: string = job.first_slot_id
          let combinedInputs: ReadonlyArray<{
            readonly slotId: string
            readonly versionId: string
            readonly amendCount: number
          }> = validInputs
          if (parentCompactionId) {
            const validParents = yield* summaryPredecessors(sql, job.chat_id, path, stageId, scopeKey).pipe(
              inFork(sql, job.chat_id, job.fork_id, job.last_slot_id)
            )
            const parentRow = validParents.find((r) => r.id === parentCompactionId)
            if (!parentRow)
              return yield* refused("Parent provider compaction is not active and valid on this branch path")
            if (parentRow.prior) prior = [...parentRow.prior, ...prior]
            const pFirstIdx = bySlot.get(parentRow.first_slot_id)
            const pLastIdx = bySlot.get(parentRow.last_slot_id)
            if (pFirstIdx === undefined || pLastIdx === undefined || pLastIdx >= jFirstIdx)
              return yield* refused("Parent provider compaction does not precede this chunk")
            // Parent must start at root (no uncovered visible slot before it) and be adjacent to this chunk.
            const uncoveredBeforeParent = path.slice(0, pFirstIdx).some((p) => p.visibleVersionId !== null)
            const uncoveredGap = path.slice(pLastIdx + 1, jFirstIdx).some((p) => p.visibleVersionId !== null)
            if (uncoveredBeforeParent || uncoveredGap)
              return yield* refused("Chained provider compaction requires contiguous root coverage with no gap")
            const parentInputs = yield* sql<{
              slot_id: string
              version_id: string
              amend_count: number
            }>`
              SELECT slot_id, version_id, amend_count
              FROM provider_compaction_inputs
              WHERE compaction_id = ${parentCompactionId}
              ORDER BY ordinal ASC`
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
          } else {
            // Standalone native compaction must cover from the beginning of visible history,
            // unless `job.first_slot_id` carries a valid same-scope mid-run native compaction
            // that already folded all earlier visible slots on the path.
            const uncoveredBefore = path.slice(0, jFirstIdx).some((p) => p.visibleVersionId !== null)
            if (uncoveredBefore) {
              // A version's rollout holds every stage's work: what was compacted there may be another's.
              if (stageId !== "") return yield* refused("A stage's provider compaction must continue that stage's own")
              const midRun = yield* findValidMidRunCompactionOnPath(sql, path, scopeKey, -1, {
                sameScopeOnly: true,
                slotId: job.first_slot_id
              })
              if (!midRun || midRun.visibleBefore.length === 0)
                return yield* refused("Standalone provider compaction must cover from the start of history")
              effectiveFirstSlotId = midRun.visibleBefore[0]!.slotId
              const seen = new Set(midRun.visibleBefore.map((p) => p.slotId))
              combinedInputs = [...midRun.visibleBefore, ...validInputs.filter((v) => !seen.has(v.slotId))]
            }
          }
          const id = uuidv7()
          const now = Date.now()
          const notes = yield* combinedNotes(sql, frozen?.noteInputs ?? null, [], parentCompactionId)
          yield* sql`INSERT INTO provider_compactions ${sql.insert({
            id,
            chat_id: job.chat_id,
            note_ids_json: notes ? JSON.stringify(notes) : null,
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
            covered_prefix_hash: token
              ? stageHash(coveredPrefixHash, yield* inlineStageStamp(sql, token, path), prior)
              : (coveredPrefixHash ?? null),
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

      RecordInlineProviderCompaction: ({
        userId,
        chatId,
        forkId,
        beforeSlotId,
        noteSources,
        stagePrefix,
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
        stageId
      }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const path = yield* activePathSlots(sql, chatId, beforeSlotId)
          const notes = yield* combinedNotes(
            sql,
            noteSources?.notes ?? null,
            noteSources?.summaries ?? [],
            parentCompactionId ?? stagePrefix?.handoff ?? noteSources?.compaction
          )
          let hash = coveredPrefixHash ?? null
          const token = persistentToken([stageId])
          if (stagePrefix && !token) return null
          if (token) {
            if (!stagePrefix || stagePrefix.stamp !== (yield* inlineStageStamp(sql, token, path))) return null
            let prior = stagePrefix.prior
            if (!(yield* validPrior(sql, chatId, token, prior))) return null
            const parentId = parentCompactionId ?? stagePrefix.handoff
            if (parentId) {
              const parents = yield* validCompactionsOnPath(sql, chatId, path, {
                stageId,
                ...(parentCompactionId ? { scopeKey } : {}),
                activeOnly: true
              })
              const parent = parents.find((row) => row.id === parentId)
              if (!parent || (stagePrefix.handoff && !parent.content_text?.trim())) return null
              prior = [...(parent.prior ?? []), ...prior]
            }
            hash = stageHash(coveredPrefixHash, stagePrefix.stamp, prior)
          }
          const visible = path.filter(
            (p): p is PathSlotInfo & { readonly visibleVersionId: string } => p.visibleVersionId !== null
          )
          if (visible.length === 0) return null
          const id = uuidv7()
          const now = Date.now()
          yield* sql`INSERT INTO provider_compactions ${sql.insert({
            id,
            chat_id: chatId,
            scope_key: scopeKey,
            provider_kind: providerKind,
            model_id: modelId ?? null,
            first_slot_id: visible[0]!.slotId,
            last_slot_id: visible.at(-1)!.slotId,
            slot_count: visible.length,
            parent_compaction_id: parentCompactionId ?? null,
            format,
            content_text: contentText ?? null,
            payload_json: payloadJson,
            covered_prefix_hash: hash,
            note_ids_json: notes ? JSON.stringify(notes) : null,
            token_count: tokenCount ?? null,
            input_tokens: inputTokens ?? null,
            stage_id: stageId,
            status: "active",
            trigger_kind: "inline",
            created_at: now
          })}`
          for (const [ordinal, slot] of visible.entries()) {
            yield* sql`INSERT INTO provider_compaction_inputs ${sql.insert({
              compaction_id: id,
              ordinal,
              slot_id: slot.slotId,
              version_id: slot.visibleVersionId,
              amend_count: slot.amendCount
            })}`
          }
          const [row] = yield* sql<CompactionRow>`SELECT * FROM provider_compactions WHERE id = ${id}`
          return toCompactionView(row!)
        }).pipe(inFork(sql, chatId, forkId ?? null, beforeSlotId), transaction(sql, "RecordInlineProviderCompaction")),

      ConvertProviderCompaction: ({ userId, chatId, forkId, leafSlotId, compactionId, stageId }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const [fork] = yield* sql<{ id: string; tip_slot_id: string | null }>`
            SELECT id, tip_slot_id FROM forks WHERE id=${yield* viewAt(sql, chatId, null)}
              AND chat_id=${chatId} AND deleted_at IS NULL AND purged_at IS NULL`
          const leaf = leafSlotId ?? (fork && (yield* lastShown(sql, chatId, fork)))
          if (!fork || !leaf || !(yield* onForkPath(sql, chatId, fork, leaf)))
            return yield* new NotFound({ entity: "provider compaction", id: compactionId })
          const token = agentToken((yield* stageScope(sql, userId, chatId, leaf, stageId))?.identities)
          const [row] = yield* sql<CompactionRow>`
            SELECT * FROM provider_compactions WHERE id = ${compactionId} AND chat_id = ${chatId}`
          // Another history's, or one from before agents had identities, is not this one's to convert.
          if (!row || (stageId && token === undefined) || row.stage_id !== (token ?? ""))
            return yield* new NotFound({ entity: "provider compaction", id: compactionId })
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
          const path = yield* activePathSlots(sql, chatId, leaf)
          const validRows = yield* validCompactionsOnPath(sql, chatId, path, { stageId: token ?? "", activeOnly: true })
          if (!validRows.some((r) => r.id === compactionId))
            return yield* new StorageError({
              operation: "ConvertProviderCompaction",
              reason: "constraint",
              message: "This compaction no longer matches the current branch path and cannot be converted."
            })
          const firstIdx = path.findIndex((p) => p.slotId === row.first_slot_id)
          const lastIdx = path.findIndex((p) => p.slotId === row.last_slot_id)
          // Native records pin story versions only. They cannot prove which private exchanges
          // were summarized, so a conversion must stay entirely in the common prefix.
          const privateFrom = token === undefined ? null : yield* firstStagePosition(sql, chatId, leaf, token)
          if (privateFrom !== null && path[lastIdx]!.position >= privateFrom)
            return yield* new StorageError({
              operation: "ConvertProviderCompaction",
              reason: "constraint",
              message: "This compaction covers private exchanges without recorded agent inputs."
            })
          const displaySpan = path.slice(firstIdx, lastIdx + 1)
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
            slot_count: displaySpan.length,
            status: "complete",
            rollout_id: null,
            batch_id: null,
            created_at: now,
            images_json: null,
            // What an agent's compaction read is the agent's: its summary is never the chat's.
            audience_json: token === undefined ? null : audienceKey([token]),
            input_token_count: row.input_tokens ?? null,
            note_ids_json: row.note_ids_json,
            swipe_of: null,
            swipe_pinned: 1
          })}`
          for (const [ordinal, slot] of displaySpan.entries()) {
            yield* sql`INSERT INTO summary_inputs ${sql.insert({
              summary_id: summaryId,
              ordinal,
              slot_id: slot.slotId,
              version_id: slot.visibleVersionId,
              amend_count: slot.visibleVersionId !== null ? slot.amendCount : 0
            })}`
          }
          yield* sql`UPDATE summaries SET sealed = 1 WHERE id = ${summaryId}`
          yield* sql`INSERT INTO summary_sources(root_id, compaction_id) VALUES (${summaryId}, ${compactionId})`
          yield* pickSwipe(sql, chatId, { root: summaryId, first_slot_id: row.first_slot_id }, summaryId, revisionId)
          return { summaryId, revisionId }
        }).pipe(inFork(sql, chatId, forkId, leafSlotId ?? null), transaction(sql, "ConvertProviderCompaction")),

      PinStageRun: ({
        userId,
        chatId,
        forkId,
        slotId,
        versionId,
        leafSlotId,
        stageId,
        rolloutId,
        sources,
        workflowKey,
        continuity
      }) =>
        Effect.gen(function* () {
          yield* ownedChat(sql, userId, chatId)
          const pin = {
            user_id: userId,
            chat_id: chatId,
            fork_id: forkId ?? (yield* forkAt(sql, chatId, slotId)),
            slot_id: slotId,
            version_id: versionId,
            leaf_slot_id: leafSlotId,
            stage_id: stageId,
            rollout_id: rolloutId,
            sources_json: sources?.length ? JSON.stringify(sources) : null,
            workflow_key: workflowKey,
            continuity
          }
          const selection = yield* stageSelection(sql, pin)
          if (!selection) return false
          yield* sql`INSERT OR REPLACE INTO stage_attempts ${sql.insert({ ...pin, stamp: selection.stamp })}`
          return true
        }).pipe(transaction(sql, "PinStageRun")),

      ReleaseStageRun: ({ userId, rolloutId }) =>
        sql`DELETE FROM stage_attempts WHERE user_id = ${userId} AND rollout_id = ${rolloutId}`.pipe(
          Effect.asVoid,
          transaction(sql, "ReleaseStageRun")
        ),

      RecordStageRollout: (input) => commitStageRun(sql, input, false).pipe(transaction(sql, "RecordStageRollout"))
    } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
  })

/** Dispatch and completion both validate predecessors on the historical path with
 * current permissions in the job fork. */
const summaryPredecessors = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  chatId: string,
  path: ReadonlyArray<PathSlotInfo>,
  stageId: string,
  scopeKey?: string
) {
  return yield* validCompactionsOnPath(sql, chatId, path, {
    stageId,
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    activeOnly: true,
    noteSource: yield* summaryTip(sql, chatId)
  })
})

export const makeThinkingPreservationReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    ListTurnReminders: ({ userId, chatId, forkId, leafSlotId, stageId, afterSlotId, afterCompaction }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        let effectiveAfter: string | null = afterSlotId ?? null
        if (afterCompaction && path.length > 0) {
          const leaf = leafSlotId ?? path.at(-1)!.slotId
          let cutPos = -1
          if (effectiveAfter) {
            const idx = path.findIndex((p) => p.slotId === effectiveAfter)
            if (idx >= 0) cutPos = Math.max(cutPos, idx)
          }
          const layer = yield* selectSummaryLayer(sql, userId, chatId, leaf, false, undefined, false).pipe(
            Effect.orElseSucceed(() => ({ summaries: [], cursor: null, cursorDepth: -1 }))
          )
          if (layer.cursor) {
            const idx = path.findIndex((p) => p.slotId === layer.cursor)
            if (idx >= 0) cutPos = Math.max(cutPos, idx)
          }
          const compRows = yield* validCompactionsOnPath(sql, chatId, path, {
            stageId: stageId ?? "",
            activeOnly: true
          })
          for (const row of compRows) {
            const idx = path.findIndex((p) => p.slotId === row.last_slot_id)
            if (idx >= 0) cutPos = Math.max(cutPos, idx)
          }
          const midRun = yield* findValidMidRunCompactionOnPath(sql, path, "", cutPos)
          if (midRun && midRun.precedingPosition >= 0) {
            cutPos = Math.max(cutPos, midRun.precedingPosition)
          }
          if (cutPos >= 0 && cutPos < path.length) {
            effectiveAfter = path[cutPos]!.slotId
          }
        }
        return yield* readPathTurnReminders(sql, chatId, path, {
          ...(stageId !== undefined ? { stageId } : {}),
          ...(effectiveAfter !== null ? { afterSlotId: effectiveAfter } : {})
        })
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("ListTurnReminders")),

    ListProviderCompactions: ({ userId, chatId, forkId, leafSlotId, stageId }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        // One history's only: an agent's under its own member, never a bare stage id's.
        const scope = yield* stageScope(sql, userId, chatId, leafSlotId ?? null, stageId)
        const rows = yield* validCompactionsOnPath(sql, chatId, path, { stageId: agentToken(scope?.identities) ?? "" })
        return rows.map(toCompactionView)
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("ListProviderCompactions")),

    FindActiveProviderCompactions: ({ userId, chatId, forkId, leafSlotId, stageId, scopeKey }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        const rows = yield* summaryPredecessors(sql, chatId, path, stageId ?? "", scopeKey)
        return rows.map((row) => ({
          ...toCompactionView(row),
          payloadJson: row.payload_json,
          coveredPrefixHash: row.covered_prefix_hash
        }))
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("FindActiveProviderCompactions")),

    FindStageRolloutChain: ({ userId, chatId, forkId, leafSlotId, stageId, workflowKey, idsOnly }) =>
      Effect.gen(function* () {
        yield* ownedChat(sql, userId, chatId)
        const path = yield* activePathSlots(sql, chatId, leafSlotId ?? null)
        const live = path.filter((p) => p.shownVersionId !== null)
        if (live.length === 0) return []
        const bySlot = new Map(live.map((p, idx) => [p.slotId, { idx, versionId: p.shownVersionId! }]))
        const rows = yield* sql<{
          slot_id: string
          version_id: string
          rollout_id: string
          workflow_key: string | null
          continuity: "per_turn" | "persistent"
          parent_stage_rollout_id: string | null
          transcript_json: string | null
          created_at: number
        }>`
          SELECT sr.slot_id, sr.version_id, sr.rollout_id, sr.workflow_key, sr.continuity, sr.parent_stage_rollout_id,
            ${idsOnly ? sql`NULL` : sql`p.transcript_json`} AS transcript_json, sr.created_at
          FROM stage_rollouts sr
          LEFT JOIN rollout_payloads p ON p.rollout_id = sr.rollout_id
          WHERE sr.chat_id = ${chatId} AND sr.stage_id = ${stageId}
            AND ${workflowKey === undefined ? sql`1 = 1` : sql`sr.workflow_key = ${workflowKey} AND sr.continuity = 'persistent'`}
            AND sr.slot_id IN (SELECT value FROM json_each(${JSON.stringify(live.map((p) => p.slotId))}))`
        return rows
          .filter((r) => bySlot.get(r.slot_id)?.versionId === r.version_id)
          .sort((a, b) => (bySlot.get(a.slot_id)?.idx ?? 0) - (bySlot.get(b.slot_id)?.idx ?? 0))
          .map((r) => ({
            slotId: r.slot_id as SlotId,
            versionId: r.version_id as VersionId,
            rolloutId: r.rollout_id,
            workflowKey: r.workflow_key,
            continuity: r.continuity,
            parentStageRolloutId: r.parent_stage_rollout_id,
            transcriptJson: r.transcript_json,
            createdAt: r.created_at
          }))
      }).pipe(inFork(sql, chatId, forkId ?? null, leafSlotId ?? null), query("FindStageRolloutChain"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
