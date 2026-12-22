// Subagents' storage (spec/SUBAGENTS.md §11): starting a child rollout of a running run, and
// reading a reply's children through Resume ancestry. Workshop messages can also continue
// earlier children selected on the owning reply's branch.
// Owner-scoped like every rollout read; the migration 0003_subagents holds the link.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { ChildStep, SubagentRow, SubagentStatus } from "@dreamspan/shared/agent.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { SqlClient, type Statement } from "effect/sql"
import { withRunJs } from "../agent/javascript/frozenTools.ts"
import { forkStart } from "../agent/messages.ts"
import { callsFrom, stepsOf } from "../agent/steps.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { transcriptEntries } from "./transcriptEntries.ts"
import { ownedModel } from "./generationSettings.ts"
import {
  hydratePayloadPairs,
  hydratePayloadValue,
  insertRolloutPayload,
  sqlSnapshotMeta
} from "./rolloutPayloadCodec.ts"
import { capturedNames, recordedDefinitions, recordedJavaScript } from "../agent/javascript/recordedOffer.ts"
import { inspectorUsageOf, requestToolDisplay, rolloutUsage } from "./inspectorReads.ts"
import { WorkerAssembler } from "../assembler/assembler.ts"
import type { ModelInput } from "../assembler/types.ts"
import { prepareTextTokens } from "../assembler/textTokens.ts"
import { type CapturedRequestTools, toolText } from "../providers/requestTools.ts"
import { childCalls } from "./scriptJournal.ts"
import { retainedChildRuns } from "./subagentEffects.ts"
import { LIMIT_STOP } from "@dreamspan/shared/subagents.ts"
import { NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import { inFork } from "./forkState.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { query, transaction } from "./tx.ts"

/** At most this many subagents per parent run, continuations included (spec/SUBAGENTS.md §6.2). */
const SUBAGENTS_PER_RUN = 16

/** What a child's snapshot freezes beside its `agent` block (spec/SUBAGENTS.md §2.2). */
export interface SubagentSnapshot {
  readonly receiptStart?: number
  readonly type: string
  readonly typeLabel: string
  readonly typeExplanation?: string
  readonly task: string
  readonly name?: string
  readonly alias: string
  /** The model's name as the row shows it. */
  readonly model: string
  /** The reasoning level its requests asked for (§5.1); absent: none, the model's default. */
  readonly effort?: string
  readonly instructions: string
  /** The installed skills and the references it was given with its task, as its call named them. */
  readonly inherit_skills?: ReadonlyArray<string>
  readonly references?: ReadonlyArray<string>
  /** What it sees (spec/SUBAGENTS.md §2.3): its task alone, or its parent's conversation and then its task. */
  readonly context: "task" | "fork"
  /**
   * A fork's request as its parent's was sent: the parent's tool definitions on the wire and as
   * frozen, and its cache layout, so a resumed or continued fork sends the same prefix the same way.
   */
  readonly fork?: {
    readonly wireTools: ReadonlyArray<import("@earendil-works/pi-ai").Tool>
    readonly offered: ReadonlyArray<FrozenTool>
    /** Its parent's cache layout: where breakpoints go, and the prefix's verbatim recent part. */
    readonly checkpoints?: ReadonlyArray<number>
    readonly recentPrefix?: number
  }
  readonly spawnedBy: string
  readonly callId: string
  /** The parent's message that holds the call: where the child's chat state goes (§8). */
  readonly versionId?: string
  /** It ran in the background: the reply went on, and its report came later (§3.2). */
  readonly detached?: boolean
  readonly background?: boolean
  /** It carries a finished subagent on with the parent's message (`message_agent`, §4). */
  readonly continued?: boolean
  /**
   * Where it works on files (spec/SUBAGENTS.md §3.3): the folder it starts in (`start`), the
   * folder its file tools stay inside (`root`, a copy's), and the copy itself, made before it
   * started. What became of the copy is its run's `COPY_CALL` receipt.
   */
  readonly workspace?: SubagentWorkspaceRecord
  /** Its limits, as they applied (spec/SUBAGENTS.md §6.2); absent on SA1's children. */
  readonly caps?: {
    readonly requests: number
    readonly tokens: number
    readonly cost: number
    readonly minutes: number
  }
}

/** A subagent's working folder, as its snapshot keeps it (spec/SUBAGENTS.md §3.3). */
export interface SubagentWorkspaceRecord {
  readonly start: string
  readonly root?: string
  readonly copy?: SubagentCopyRecord
}

/** An isolated copy: where, of what, and how it was made. */
export interface SubagentCopyRecord {
  /** The copy, under /files/.subagents. */
  readonly path: string
  /** The folder it copies (the reply's working folder). */
  readonly from: string
  /** `git`: a worktree of the repository at `top` on `branch`, made at commit `base`. */
  readonly kind: "git" | "files"
  readonly top?: string
  readonly branch?: string
  readonly base?: string
  /** The file copy before the subagent started. */
  readonly fingerprint?: string
  /** When the subagent ended: true, it had changes and stays; false, it was removed. */
  readonly kept?: boolean
}

/**
 * The receipt a subagent's run records when it ends with a copy (its outcome, `{ kept }`), under
 * this call id of its own; a kept copy is a `subagent.copy` effect there too, listed in Changes.
 */
export const COPY_CALL = "subagent-copy"

/**
 * A plain parent_rollout_id can be a prefix from a different turn. Only an explicit
 * same-slot Resume or edit clone carries a reply's children. Edits keep the entire
 * trace, while a Resume can cut it, so record where retained-call evidence is needed.
 */
const replyVersions = (sql: SqlClient.SqlClient, roots: Statement.Fragment) => sql`
  WITH RECURSIVE lineage(selected, owner, version, run, resumed, depth) AS (
    SELECT v.id, v.rollout_id, v.id, v.rollout_id, v.origin = 'resumed', 0
    FROM versions v WHERE v.rollout_id IS NOT NULL AND ${roots}
    UNION ALL
    SELECT l.selected, l.owner, src.id, src.rollout_id, l.resumed OR src.origin = 'resumed', l.depth + 1
    FROM lineage l
    JOIN versions v ON v.id = l.version AND v.origin IN ('edited', 'resumed')
    JOIN versions src ON src.id = v.source_version_id AND src.slot_id = v.slot_id
    JOIN rollouts clone ON clone.id = l.run AND clone.parent_rollout_id = src.rollout_id
    WHERE l.depth < 64
  )`

export const chainOf = (sql: SqlClient.SqlClient, rolloutId: string) =>
  sql<{ id: string }>`${replyVersions(sql, sql`v.rollout_id = ${rolloutId}`)}
    SELECT run AS id FROM lineage WHERE depth > 0 AND run <> ${rolloutId}
    GROUP BY run ORDER BY min(depth)`.pipe(Effect.map((rows) => [rolloutId, ...rows.map((r) => r.id)]))

/**
 * The calls a run's transcript holds, for a causal lookup (§4): each with whether it has a result
 * and the subagent that result names (`details.subagent`, kept with the result).
 */
interface HeldCall {
  readonly id: string
  readonly result: boolean
  readonly subagent: string | null
}

const heldCalls = (messages: ReadonlyArray<AgentMessage>): ReadonlyArray<HeldCall> => {
  const results = new Map<string, string | null>()
  for (const m of messages)
    if (m.role === "toolResult") {
      const named = (m.details as { subagent?: { rolloutId?: unknown } } | null | undefined)?.subagent?.rolloutId
      results.set(m.toolCallId, typeof named === "string" ? named : null)
    }
  return messages.flatMap((m) =>
    m.role === "assistant"
      ? m.content.flatMap((p) =>
          p.type === "toolCall" ? [{ id: p.id, result: results.has(p.id), subagent: results.get(p.id) ?? null }] : []
        )
      : []
  )
}

/**
 * The children a run's conversation started (§4, §7): its own run's by a call it holds, and an
 * earlier run's only where the call it holds is that same call: still without a result (carried
 * on now), or with a result naming that subagent or a run of it. A new call that reuses an
 * earlier, cut call's id (some providers number calls) never finds the earlier call's subagent.
 */
const causal = (children: ReadonlyArray<ChildRecord>, rolloutId: string, calls: ReadonlyArray<HeldCall>) => {
  const held = new Map(calls.map((c) => [c.id, c]))
  const byId = new Map(children.map((c) => [c.id, c]))
  /** Whether `from`, following its carried-on links, reaches `to`. */
  const reaches = (from: string, to: string) => {
    for (let at = byId.get(from), n = 0; at && n <= children.length; at = byId.get(at.parent_rollout_id ?? ""), n++)
      if (at.id === to) return true
    return false
  }
  return children.filter((c) => {
    const call = held.get(c.spawned_by_call_id)
    if (!call) return false
    if (c.spawned_by_rollout_id === rolloutId || !call.result) return true
    return call.subagent !== null && (reaches(call.subagent, c.id) || reaches(c.id, call.subagent))
  })
}

/**
 * A reply's subagents so far (§6.2: the counts are per reply, not per run): those its run
 * started, and those of the runs it was resumed from (resumeLineage) whose calls it kept, so a
 * Stop and Resume never starts the count or the shared budget again, while a call cut by carrying
 * on from an earlier step takes its subagents with it. `resumed`: a run carrying one of them on
 * with the reply (§8), the same subagent, counted once but spending its own.
 */
export const replySubagents = (sql: SqlClient.SqlClient, rolloutId: string, transcript?: ReadonlyArray<AgentMessage>) =>
  Effect.gen(function* () {
    const runs = yield* chainOf(sql, rolloutId)
    const rows = yield* sql<SubagentLink & { resumed: number }>`
      SELECT r.id, r.spawned_by_rollout_id, r.spawned_by_call_id, r.parent_rollout_id, r.agent_handle AS handle,
        EXISTS (SELECT 1 FROM rollouts s WHERE s.id = r.parent_rollout_id
          AND s.spawned_by_call_id = r.spawned_by_call_id
          AND s.spawned_by_rollout_id IN (SELECT value FROM json_each(${JSON.stringify(runs)}))) AS resumed
      FROM rollouts r WHERE r.role = 'subagent' AND r.spawned_by_rollout_id IN (SELECT value FROM json_each(${JSON.stringify(runs)}))`
    if (runs.length <= 1 || rows.every((r) => r.spawned_by_rollout_id === rolloutId)) return rows
    if (transcript) return yield* retainedChildRuns(sql, runs, rows, transcript)
    const [own] = yield* sql<{ transcript: string | null }>`
      SELECT transcript_json AS transcript FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
    return yield* retainedChildRuns(sql, runs, rows, parse<ReadonlyArray<AgentMessage>>(own?.transcript ?? null, []))
  })

interface SubagentLink {
  readonly id: string
  readonly handle: string
  readonly parent_rollout_id: string | null
  readonly spawned_by_rollout_id: string
  readonly spawned_by_call_id: string
}

interface PriorLink extends SubagentLink {
  readonly selected: string
  readonly owner: string
  readonly check_calls: number
}

/** Use the same evidence in the reader and in the transaction that creates the continuation. */
const selectedSubagents = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, userId: UserId, rolloutId: string) {
  const [parent] = yield* sql<{
    chat_id: string
    fork_id: string | null
    slot_id: string | null
    kind: string
    spawned_by_rollout_id: string | null
  }>`SELECT r.chat_id, r.fork_id, r.slot_id, r.kind, r.spawned_by_rollout_id
    FROM rollouts r JOIN chats c ON c.id = r.chat_id
    WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
  if (!parent) return yield* new NotFound({ entity: "rollout", id: rolloutId })
  if (parent.spawned_by_rollout_id !== null) return []

  const current = yield* replySubagents(sql, rolloutId)
  let prior: ReadonlyArray<PriorLink> = []
  if (parent.kind === "workshop" && parent.slot_id !== null) {
    // Stop before this reply's slot, including on an earlier-message retry or Resume.
    const path = yield* activePathSlots(sql, parent.chat_id, parent.slot_id, "subagents").pipe(
      inFork(sql, parent.chat_id, parent.fork_id, parent.slot_id)
    )
    const versions = path.flatMap((s) => (s.slotId !== parent.slot_id && s.shownVersionId ? [s.shownVersionId] : []))
    const pins = sql`json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.versionId')`
    prior = yield* sql<PriorLink>`
      ${replyVersions(sql, sql`v.id IN (SELECT value FROM json_each(${JSON.stringify(versions)}))`)}
      SELECT l.selected, l.owner, l.resumed OR ${pins} IS NULL AS check_calls,
        r.id, r.agent_handle AS handle, r.spawned_by_rollout_id, r.parent_rollout_id, r.spawned_by_call_id
      FROM lineage l CROSS JOIN rollouts r ON r.spawned_by_rollout_id = l.run AND r.role = 'subagent'
      LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
      WHERE l.resumed OR ${pins} IS NULL OR ${pins} = l.version`
  }

  // Check compact links first. A long Workshop may have many resumed replies with
  // large transcripts, most of which never ran the requested subagent.
  const latestFor = Effect.fnUntraced(function* (handles: ReadonlySet<string>) {
    const visible = new Map<string, SubagentLink>()
    const check = new Map<string, Set<string>>()
    for (const row of prior) {
      if (!handles.has(row.handle)) continue
      if (row.check_calls) {
        const selected = check.get(row.owner) ?? new Set<string>()
        selected.add(row.selected)
        check.set(row.owner, selected)
      } else visible.set(row.id, row)
    }
    for (const [run, selected] of check) {
      const [payload] = yield* sql<{ transcript_json: string | null }>`
        SELECT transcript_json FROM rollout_payloads WHERE rollout_id = ${run}`
      if (!payload?.transcript_json) continue
      const transcript = JSON.parse(payload.transcript_json) as ReadonlyArray<AgentMessage>
      const ids = new Set([...selected].flatMap((v) => [...callsFrom(transcript, v, { final: true }).keys()]))
      for (const child of yield* childCalls(sql, run, ids)) ids.add(child.call)
      for (const child of yield* replySubagents(sql, run, transcript))
        if (handles.has(child.handle) && ids.has(child.spawned_by_call_id)) visible.set(child.id, child)
    }
    for (const child of current) if (handles.has(child.handle)) visible.set(child.id, child)

    // A continuation retains its predecessor's full history. Require that history to be
    // selected too, so hiding an earlier message cannot expose it via a later continuation.
    const extended = new Set([...visible.values()].map((c) => c.parent_rollout_id))
    return [...visible.values()].filter((child) => {
      if (extended.has(child.id)) return false
      let at = child
      for (let i = 0; at.parent_rollout_id !== null; i++) {
        const prev = visible.get(at.parent_rollout_id)
        if (!prev || prev.handle !== child.handle || i >= visible.size) return false
        at = prev
      }
      return true
    })
  })
  const latest = yield* latestFor(new Set([...current, ...prior].map((c) => c.handle)))
  if (!latest.length) return latest
  // Detached work belongs to its launching fork, even when a sibling inherited
  // the launch message. Also cover retained calls reached through Resume.
  const excluded = yield* sql<{ id: string }>`
    SELECT r.id FROM rollouts r JOIN rollout_payloads p ON p.rollout_id = r.id
    WHERE r.id IN (SELECT value FROM json_each(${JSON.stringify(latest.map((c) => c.id))}))
      AND r.fork_id IS NOT ${parent.fork_id}
      AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.detached') = 1`
  const hidden = new Set(excluded.map((r) => r.id))
  return latest.filter((c) => !hidden.has(c.id))
})

export const resolveSubagent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  rolloutId: string,
  target: string
) {
  const latest = yield* selectedSubagents(sql, userId, rolloutId)
  const wanted = target.trim().toLowerCase()
  const exact = latest.filter((child) => child.handle.toLowerCase() === wanted)
  if (exact.length) return exact.length === 1 ? exact[0]! : ("ambiguous" as const)
  if (!wanted || !latest.length) return null
  const rows = yield* sql<{ id: string; json: string | null; blob: Uint8Array | null }>`
    SELECT rollout_id AS id, context_snapshot_json AS json, context_snapshot_blob AS blob
    FROM rollout_payloads WHERE rollout_id IN (SELECT value FROM json_each(${JSON.stringify(latest.map((c) => c.id))}))`
  const snapshots = yield* hydratePayloadPairs(sql, rows)
  const named = rows.filter((_, i) => {
    const snapshot = JSON.parse(snapshots[i] ?? "{}") as { subagent?: { name?: string } }
    return snapshot.subagent?.name?.trim().toLowerCase() === wanted
  })
  if (named.length > 1) return "ambiguous" as const
  return named.length === 1 ? latest.find((child) => child.id === named[0]!.id)! : null
})

/** What these subagents' requests cost together; `finished`: only requests that have ended. */
export const spendOf = (sql: SqlClient.SqlClient, ids: ReadonlyArray<string>, finished = false) =>
  ids.length === 0
    ? Effect.succeed({ cost: 0, unpriced: 0 })
    : sql<{ cost: number | null; unpriced: number | null }>`
        SELECT sum(q.cost) AS cost, sum(CASE WHEN q.cost IS NULL THEN 1 ELSE 0 END) AS unpriced
        FROM llm_requests q WHERE q.rollout_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
          ${finished ? sql`AND q.status <> 'running'` : sql``}`.pipe(
        Effect.map(([row]) => ({ cost: row?.cost ?? 0, unpriced: row?.unpriced ?? 0 }))
      )

interface ChildRecord {
  readonly id: string
  readonly handle: string
  readonly status: string
  readonly spawned_by_rollout_id: string
  readonly spawned_by_call_id: string
  readonly parent_rollout_id: string | null
  readonly step_count: number
  readonly created_at: number
  readonly completed_at: number | null
  readonly error: string | null
  readonly snapshot: string | null
  readonly transcript: string | null
  readonly requests: number
  readonly cost: number | null
  readonly currency: string | null
  readonly unpriced: number
  readonly copy_outcome: string | null
}

/** A run chain's children, newest first; `calls` narrows them to those calls. */
const childrenOf = (
  sql: SqlClient.SqlClient,
  chain: ReadonlyArray<string>,
  calls?: ReadonlyArray<string>,
  childIds?: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const rows = yield* sql<
      Omit<ChildRecord, "snapshot"> & {
        readonly snapshot_json: string | null
        readonly snapshot_blob: Uint8Array | null
      }
    >`
      SELECT r.id, r.agent_handle AS handle, r.status, r.spawned_by_rollout_id, r.spawned_by_call_id,
        r.parent_rollout_id, r.step_count,
        r.created_at, r.completed_at, r.error,
        p.context_snapshot_json AS snapshot_json, p.context_snapshot_blob AS snapshot_blob,
        p.transcript_json AS transcript,
        (SELECT count(*) FROM llm_requests q WHERE q.rollout_id = r.id) AS requests,
        (SELECT sum(q.cost) FROM llm_requests q WHERE q.rollout_id = r.id) AS cost,
        (SELECT min(q.cost_currency) FROM llm_requests q WHERE q.rollout_id = r.id) AS currency,
        (SELECT count(*) FROM llm_requests q WHERE q.rollout_id = r.id AND q.cost IS NULL) AS unpriced,
        (SELECT t.result_json FROM rollout_receipts t WHERE t.rollout_id = r.id AND t.tool_call_id = ${COPY_CALL}) AS copy_outcome
      FROM rollouts r LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
      WHERE r.spawned_by_rollout_id IN (SELECT value FROM json_each(${JSON.stringify(chain)}))
        ${calls ? sql`AND r.spawned_by_call_id IN (SELECT value FROM json_each(${JSON.stringify(calls)}))` : sql``}
      ${childIds ? sql`AND r.id IN (SELECT value FROM json_each(${JSON.stringify(childIds)}))` : sql``}
      ORDER BY r.created_at DESC, r.id DESC`
    const snapshots = yield* hydratePayloadPairs(
      sql,
      rows.map((r) => ({ json: r.snapshot_json, blob: r.snapshot_blob }))
    )
    return rows.map((row, idx): ChildRecord => {
      const { snapshot_json: _j, snapshot_blob: _b, ...rest } = row
      return { ...rest, snapshot: snapshots[idx] ?? null }
    })
  })

const parse = <A>(json: string | null, fallback: A): A => {
  if (json === null) return fallback
  try {
    return JSON.parse(json) as A
  } catch {
    return fallback
  }
}

/** A rollout's status as a subagent's row says it; an interrupted one (a restart) was stopped. */
const statusOf = (status: string, steps: ReadonlyArray<ChildStep>, error: string | null): SubagentStatus =>
  status === "stopped" && error === LIMIT_STOP
    ? "limit"
    : status === "running" || status === "created"
      ? steps.some((s) => s.kind === "tool" && s.status === "waiting")
        ? "waiting"
        : "running"
      : status === "completed"
        ? "done"
        : status === "failed"
          ? "failed"
          : "stopped"

/** The last text a transcript's model turns hold: what a subagent had of its report. */
export const lastText = (messages: ReadonlyArray<AgentMessage>): string | null => {
  // A fork's own turns only: before its task is its parent's conversation (spec/SUBAGENTS.md §2.3).
  const start = forkStart(messages)
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i]!
    if (m.role !== "assistant") continue
    const text = m.content.flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text] : [])).join("")
    if (text) return text
  }
  return null
}

export const detachedReportText = (messages: ReadonlyArray<AgentMessage>, status: string, error: string | null) =>
  [status === "failed" && error ? `Error: ${error}` : null, lastText(messages)].filter(Boolean).join("\n\n")

/**
 * A child as its row shows it, from its rollout, snapshot, transcript and ledger rows. `earlier`:
 * the runs of the same call it was resumed from (§8), whose time and cost it adds to its own.
 */
const rowOf = (r: ChildRecord, earlier: ReadonlyArray<ChildRecord> = []): SubagentRow => {
  const snapshot = parse<{
    readonly subagent?: SubagentSnapshot
    readonly agent?: { readonly tools?: ReadonlyArray<FrozenTool>; readonly javaScript?: unknown }
  }>(r.snapshot, {})
  const messages = parse<ReadonlyArray<AgentMessage>>(r.transcript, [])
  const running = r.status === "running" || r.status === "created"
  const tools = withRunJs(snapshot.agent?.tools ?? [], snapshot.agent?.javaScript)
  const steps = stepsOf(messages, tools, !running).map((s) => {
    if (s.kind !== "tool" || !("subagent" in s)) return s as ChildStep
    const { subagent: _subagent, ...step } = s
    return step
  })
  const sub = snapshot.subagent
  const outcome = parse<string | null>(r.copy_outcome, null)
  const kept = outcome === null ? undefined : parse<{ readonly kept?: unknown }>(outcome, {}).kept
  // Its latest progress line (`report_progress`, §4), from its own steps.
  const progress = steps.findLast((s) => s.kind === "tool" && s.tool === PROGRESS)
  const line =
    progress?.kind === "tool" && typeof (progress.args as { text?: unknown } | undefined)?.text === "string"
      ? (progress.args as { text: string }).text.trim() || undefined
      : undefined
  return {
    rolloutId: r.id,
    handle: r.handle,
    type: sub?.type ?? "",
    typeLabel: sub?.typeLabel ?? "Subagent",
    ...(sub?.typeExplanation ? { typeExplanation: sub.typeExplanation } : {}),
    ...(sub?.name ? { name: sub.name } : {}),
    task: sub?.task ?? "",
    alias: sub?.alias ?? "same",
    model: sub?.model ?? "",
    ...(sub?.effort ? { effort: sub.effort } : {}),
    status: sub?.detached && r.status === "created" ? "queued" : statusOf(r.status, steps, r.error),
    steps,
    count: r.step_count,
    ms:
      r.completed_at === null
        ? null
        : [r, ...earlier].reduce((ms, c) => ms + Math.max(0, (c.completed_at ?? c.created_at) - c.created_at), 0),
    cost: running ? null : costOf([r, ...earlier]),
    ...(earlier.length > 0 ? { resumed: true } : {}),
    ...(line ? { progress: line } : {}),
    ...(sub?.detached
      ? { detached: true, ...(!running ? { report: detachedReportText(messages, r.status, r.error) } : {}) }
      : {}),
    ...(sub?.background ? { background: true } : {}),
    ...(sub?.continued ? { continued: true } : {}),
    ...(sub?.context === "fork" ? { forked: true } : {}),
    ...(sub?.workspace?.copy
      ? {
          copy: {
            path: sub.workspace.copy.path,
            from: sub.workspace.copy.from,
            ...(sub.workspace.copy.branch ? { branch: sub.workspace.copy.branch } : {}),
            ...(typeof kept === "boolean" ? { kept } : {})
          }
        }
      : sub?.workspace
        ? { folder: sub.workspace.start }
        : {})
  }
}

/** The subagent's own tool for a one-line status (spec/SUBAGENTS.md §4). */
export const PROGRESS = "report_progress"

/** What the runs' requests cost together, when every one was priced in one currency. */
const costOf = (runs: ReadonlyArray<ChildRecord>) => {
  const priced = runs.filter((c) => c.requests > 0)
  const currency = priced[0]?.currency ?? null
  if (priced.length === 0 || currency === null) return null
  if (priced.some((c) => c.unpriced > 0 || c.cost === null || c.currency !== currency)) return null
  return { amount: priced.reduce((sum, c) => sum + c.cost!, 0), currency }
}

/**
 * Each call's subagent as it stands, newest first by call: the run that answers it now, then the
 * runs it was resumed from (its `parent_rollout_id` links among the same call's children).
 */
const byCall = (children: ReadonlyArray<ChildRecord>) => {
  const calls = new Map<string, Array<ChildRecord>>()
  for (const child of children) {
    const runs = calls.get(child.spawned_by_call_id)
    if (runs) runs.push(child)
    else calls.set(child.spawned_by_call_id, [child])
  }
  return new Map([...calls].map(([call, runs]) => [call, resumedChain(runs)]))
}

/** The newest run and the runs it carries on from, newest first. */
const resumedChain = (runs: ReadonlyArray<ChildRecord>): ReadonlyArray<ChildRecord> => {
  const byId = new Map(runs.map((r) => [r.id, r]))
  const chain: Array<ChildRecord> = []
  for (let run = runs[0]; run && chain.length < runs.length; run = byId.get(run.parent_rollout_id ?? ""))
    chain.push(run)
  return chain
}

/** The run behind a version, if it's the user's. */
const versionRollout = (sql: SqlClient.SqlClient, userId: UserId, versionId: VersionId) =>
  sql<{ rollout_id: string | null }>`
    SELECT v.rollout_id FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
    WHERE v.id = ${versionId} AND c.owner_user_id = ${userId}
      AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`.pipe(
    Effect.flatMap(([row]) =>
      row?.rollout_id ? Effect.succeed(row.rollout_id) : Effect.fail(new NotFound({ entity: "version", id: versionId }))
    )
  )

/** A subagent of the version's run chain, by id. */
const childOfVersion = (sql: SqlClient.SqlClient, userId: UserId, versionId: VersionId, rolloutId: string) =>
  Effect.gen(function* () {
    const chain = yield* chainOf(sql, yield* versionRollout(sql, userId, versionId))
    const child = (yield* childrenOf(sql, chain)).find((c) => c.id === rolloutId)
    if (!child) return yield* new NotFound({ entity: "subagent", id: rolloutId })
    return child
  })

/** The runs of a child's call it was resumed from, newest first (§8). */
const earlierRuns = (sql: SqlClient.SqlClient, userId: UserId, versionId: VersionId, child: ChildRecord) =>
  Effect.gen(function* () {
    const chain = yield* chainOf(sql, yield* versionRollout(sql, userId, versionId))
    const runs = (yield* childrenOf(sql, chain, [child.spawned_by_call_id])).filter(
      (c) => c.created_at <= child.created_at
    )
    return resumedChain([child, ...runs.filter((c) => c.id !== child.id)]).slice(1)
  })

/**
 * A run's tool steps with the subagents their calls started (spec/SUBAGENTS.md §7):
 * for the stored steps, read in the same transaction as them.
 */
export const withSubagents = <S extends { readonly kind: string }>(
  sql: SqlClient.SqlClient,
  rolloutId: string,
  steps: ReadonlyArray<S>,
  messages: ReadonlyArray<AgentMessage>
) =>
  Effect.gen(function* () {
    // Any tool's call may have started one (`agent`, `message_agent`, the story helper, a plugin's).
    const calls = steps.flatMap((s) => (s.kind === "tool" ? [(s as unknown as { id: string }).id] : []))
    if (calls.length === 0) return steps
    const children = byCall(
      causal(yield* childrenOf(sql, yield* chainOf(sql, rolloutId), calls), rolloutId, heldCalls(messages))
    )
    return steps.map((s) => {
      const runs = s.kind === "tool" ? children.get((s as unknown as { id: string }).id) : undefined
      return runs ? { ...s, subagent: rowOf(runs[0]!, runs.slice(1)) } : s
    })
  })

export const makeSubagentReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const assembler = yield* WorkerAssembler
  return {
    SubagentStartRoom: ({ userId, parentRolloutId, perRun, runCost }) =>
      Effect.gen(function* () {
        const [parent] = yield* sql<{ readonly status: string; readonly spawned_by_rollout_id: string | null }>`
          SELECT r.status, r.spawned_by_rollout_id FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${parentRolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!parent) return yield* new NotFound({ entity: "rollout", id: parentRolloutId })
        return yield* startRefusal(sql, parent, parentRolloutId, perRun, runCost)
      }).pipe(query("SubagentStartRoom")),
    OrphanedSubagentCopies: ({ before }) =>
      Effect.gen(function* () {
        // Each copy's newest run: an earlier run's outcome was settled by the run carrying it on.
        const rows = yield* sql<{
          user_id: string
          rollout_id: string
          copy: string
          created_at: number
          outcome: number
        }>`
          WITH runs AS (
            SELECT c.owner_user_id AS user_id, r.id AS rollout_id, r.created_at,
              json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.workspace.copy') AS copy,
              json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.workspace.copy.path') AS path,
              EXISTS (SELECT 1 FROM rollout_receipts t WHERE t.rollout_id = r.id AND t.tool_call_id = ${COPY_CALL}) AS outcome
            FROM rollouts r JOIN chats c ON c.id = r.chat_id JOIN rollout_payloads p ON p.rollout_id = r.id
            WHERE r.spawned_by_rollout_id IS NOT NULL
              AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.workspace.copy.path') IS NOT NULL
          ),
          newest AS (
            SELECT *, row_number() OVER (PARTITION BY user_id, path ORDER BY created_at DESC, rollout_id DESC) AS n FROM runs
          )
          SELECT user_id, rollout_id, copy, created_at, outcome FROM newest WHERE n = 1`
        return rows
          .filter((r) => !r.outcome && r.created_at < before)
          .map((r) => ({ userId: r.user_id as UserId, rolloutId: r.rollout_id, copy: r.copy }))
      }).pipe(query("OrphanedSubagentCopies")),
    FindSubagent: ({ userId, rolloutId, toolCallId }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql<{ id: string }>`SELECT r.id FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const [child, ...earlier] = resumedChain(yield* childrenOf(sql, yield* chainOf(sql, rolloutId), [toolCallId]))
        if (!child) return null
        return {
          rolloutId: child.id,
          handle: child.handle,
          status: child.status,
          partial: lastText(parse<ReadonlyArray<AgentMessage>>(child.transcript, [])),
          row: rowOf(child, earlier),
          transcript: child.transcript,
          snapshot: child.snapshot,
          spawnedBy: child.spawned_by_rollout_id
        }
      }).pipe(query("FindSubagent")),

    ListSelectedSubagents: ({ userId, rolloutId, handle }) =>
      Effect.gen(function* () {
        const latest = (yield* selectedSubagents(sql, userId, rolloutId)).filter((c) => !handle || c.handle === handle)
        if (!latest.length) return []
        const children = yield* childrenOf(
          sql,
          latest.map((c) => c.spawned_by_rollout_id),
          undefined,
          latest.map((c) => c.id)
        )
        return children.map((child) => {
          const { steps: _steps, report: _report, ...row } = rowOf(child)
          return { ...row, task: row.task.slice(0, 240) }
        })
      }).pipe(query("ListSelectedSubagents")),

    FindSubagentByHandle: ({ userId, rolloutId, handle }) =>
      Effect.gen(function* () {
        const match = yield* resolveSubagent(sql, userId, rolloutId, handle)
        if (!match || match === "ambiguous") return match
        const [child] = yield* childrenOf(sql, [match.spawned_by_rollout_id], undefined, [match.id])
        // An earlier parent may still be waiting for a background report on a different
        // fork. Only this reply can deliver to its live mailbox.
        if (
          !child ||
          (child.spawned_by_rollout_id !== rolloutId && (child.status === "running" || child.status === "created"))
        )
          return null
        return {
          rolloutId: child.id,
          handle: child.handle,
          status: child.status,
          partial: lastText(parse<ReadonlyArray<AgentMessage>>(child.transcript, [])),
          row: rowOf(child),
          transcript: child.transcript,
          snapshot: child.snapshot,
          spawnedBy: child.spawned_by_rollout_id
        }
      }).pipe(query("FindSubagentByHandle")),

    SubagentStatus: ({ userId, versionId, rolloutId }) =>
      childOfVersion(sql, userId, versionId, rolloutId).pipe(
        Effect.map((child) => child.status),
        query("SubagentStatus")
      ),

    SubagentRun: ({ userId, versionId, rolloutId }) =>
      Effect.gen(function* () {
        const child = yield* childOfVersion(sql, userId, versionId, rolloutId)
        const snapshot = parse<{
          readonly subagent?: SubagentSnapshot
          readonly agent?: {
            readonly tools?: ReadonlyArray<FrozenTool>
            readonly turnCap?: number
            readonly javaScript?: unknown
          }
          readonly inputs?: { readonly model?: ModelInput }
        }>(child.snapshot, {})
        // What its requests offered, its own `run_js` included: it may have had nothing else to call.
        const tools = withRunJs(
          snapshot.subagent?.fork?.offered ?? snapshot.agent?.tools ?? [],
          snapshot.agent?.javaScript
        )
        const model = snapshot.inputs?.model ?? null
        const [sent] = yield* sql<{
          sent_context_json: string | null
          sent_context_blob: Uint8Array | null
        }>`
          SELECT sent_context_json, sent_context_blob
          FROM rollout_payloads WHERE rollout_id = ${child.id}`
        const sentObj = yield* hydratePayloadValue<{ readonly toolDeclarations?: CapturedRequestTools }>(
          sql,
          sent?.sent_context_json,
          sent?.sent_context_blob
        )
        const declarations = sentObj?.toolDeclarations
        const fork = snapshot.subagent?.fork?.offered
        const javaScript = recordedJavaScript(snapshot.agent?.javaScript, capturedNames(declarations), {
          own: (snapshot.agent?.tools ?? []).map((tool) => tool.name),
          ...(fork ? { fork: fork.map((tool) => tool.name) } : {})
        })
        const toolDeclarations = declarations
          ? yield* requestToolDisplay(
              declarations,
              [...tools, ...recordedDefinitions(snapshot.agent?.javaScript)],
              assembler,
              model
            )
          : undefined
        const count = tools.length > 0 ? yield* prepareTextTokens(assembler.textCounters.list(), model) : () => 0
        const messages = parse<ReadonlyArray<AgentMessage>>(child.transcript, [])
        const requests = yield* rolloutUsage(sql, userId, child.id)
        return {
          row: rowOf(child, yield* earlierRuns(sql, userId, versionId, child)),
          startedBy: { versionId, toolCallId: child.spawned_by_call_id },
          instructions: snapshot.subagent?.instructions ?? "",
          ...(toolDeclarations ? { toolDeclarations } : {}),
          ...(javaScript ? { javaScript } : {}),
          tools: tools.map((t) => ({
            name: t.name,
            label: t.label,
            description: t.description,
            parameters: t.parameters,
            tokens: count(toolText(t)),
            ...(t.deferred ? { deferred: true } : {}),
            ...(t.capability ? { capability: t.capability } : {}),
            ...(t.titleField ? { titleField: t.titleField } : {}),
            effect: t.effect
          })),
          // The task is the first message after the request; it shows apart, as the row's.
          // A fork's from its task on: before it is the reply's own conversation, shown with the reply.
          entries: transcriptEntries(
            messages.slice(forkStart(messages)),
            tools.length,
            snapshot.agent?.turnCap ?? Number.MAX_SAFE_INTEGER
          ),
          requests: requests.map(inspectorUsageOf),
          error: child.error
        }
      }).pipe(query("SubagentRun"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})

/**
 * Why the run can't start another subagent now (§6.2), or null: it's a subagent itself, it has
 * ended, it has started as many as it may (per reply, across its Stops and Resumes; a child
 * resumed with it, §8, is the same subagent), or its subagents have spent what they may.
 */
const startRefusal = (
  sql: SqlClient.SqlClient,
  parent: { readonly status: string; readonly spawned_by_rollout_id: string | null },
  parentRolloutId: string,
  perRun: number | undefined,
  runCost: number | undefined
) =>
  Effect.gen(function* () {
    if (parent.spawned_by_rollout_id !== null) return "nested" as const
    if (parent.status !== "running") return "not_running" as const
    const reply = yield* replySubagents(sql, parentRolloutId)
    if (reply.filter((r) => !r.resumed).length >= (perRun ?? SUBAGENTS_PER_RUN)) return "limit" as const
    if (
      runCost !== undefined &&
      (yield* spendOf(
        sql,
        reply.map((r) => r.id)
      )).cost >= runCost
    )
      return "spent" as const
    return null
  })

export const makeSubagentWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    AdmitDetachedSubagent: ({ userId, rolloutId }) =>
      Effect.gen(function* () {
        const now = Date.now()
        const rows = yield* sql`UPDATE rollouts SET status = 'running', started_at = ${now}, updated_at = ${now}
        WHERE id = ${rolloutId} AND status = 'created' AND spawned_by_rollout_id IS NOT NULL
          AND chat_id IN (SELECT id FROM chats WHERE owner_user_id = ${userId} AND deleted_at IS NULL)
        RETURNING id`
        return rows.length === 1
      }).pipe(transaction(sql, "AdmitDetachedSubagent")),
    StartSubagent: ({
      detached,
      userId,
      parentRolloutId,
      callId,
      rolloutId,
      type,
      connectionId,
      modelId,
      snapshot,
      perRun,
      runCost
    }) =>
      Effect.gen(function* () {
        const [parent] = yield* sql<{
          readonly chat_id: string
          readonly kind: string
          readonly status: string
          readonly fork_id: string | null
          readonly leaf_slot_id: string | null
          readonly spawned_by_rollout_id: string | null
        }>`SELECT r.chat_id, r.kind, r.status, r.fork_id, r.leaf_slot_id, r.spawned_by_rollout_id
          FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${parentRolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!parent) return yield* new NotFound({ entity: "rollout", id: parentRolloutId })
        // The same call starts one subagent, whatever asks twice.
        const [existing] = yield* sql<{ id: string; agent_handle: string }>`
          SELECT id, agent_handle FROM rollouts
          WHERE spawned_by_rollout_id = ${parentRolloutId} AND spawned_by_call_id = ${callId}`
        if (existing) return { rolloutId: existing.id, handle: existing.agent_handle, existing: true }
        if (parent.spawned_by_rollout_id !== null) return { refused: "nested" as const }
        if (parent.status !== "running") return { refused: "not_running" as const }
        if (!(yield* ownedModel(sql, userId, connectionId, modelId)))
          return yield* new NotFound({ entity: "model", id: modelId })
        const refused = yield* startRefusal(sql, parent, parentRolloutId, perRun, runCost)
        if (refused !== null) return { refused }
        // A fresh run can have no cached prefix. Reserve numbers across sibling forks and
        // swipes too, including gaps and duplicate legacy numbers. Type ids can contain "_".
        // Admission remains atomic across simultaneous calls and across replies.
        if (detached) {
          // Match the partial rollouts_live index, then drop interrupted jobs.
          const active = yield* sql<{ chat_id: string }>`
            SELECT r.chat_id FROM rollouts r JOIN chats c ON c.id = r.chat_id
            JOIN rollout_payloads p ON p.rollout_id = r.id
            WHERE r.status IN ('created','running','interrupted') AND r.status <> 'interrupted'
              AND r.spawned_by_rollout_id IS NOT NULL AND c.owner_user_id = ${userId}
              AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.detached') = 1 LIMIT 4`
          if (active.length >= 4 || active.filter((r) => r.chat_id === parent.chat_id).length >= 2)
            return { refused: "queue_full" as const }
        }
        const [same] = yield* sql<{ n: number }>`
          SELECT coalesce(max(cast(substr(agent_handle, ${type.length + 2}) AS INTEGER)), 0) AS n
          FROM rollouts WHERE chat_id = ${parent.chat_id} AND role = 'subagent'
            AND substr(agent_handle, 1, ${type.length + 1}) = ${`${type}-`}
            AND substr(agent_handle, ${type.length + 2}) NOT GLOB '*[^0-9]*'`
        const handle = `${type}-${same!.n + 1}`
        const now = Date.now()
        yield* sql`INSERT INTO rollouts ${sql.insert({
          id: rolloutId,
          chat_id: parent.chat_id,
          fork_id: parent.fork_id,
          kind: parent.kind,
          status: detached ? "created" : "running",
          slot_id: null,
          leaf_slot_id: parent.leaf_slot_id,
          role: "subagent",
          mode: "subagent",
          connection_id: connectionId,
          model_id: modelId,
          request_class: "interactive",
          created_at: now,
          started_at: detached ? null : now,
          updated_at: now,
          spawned_by_rollout_id: parentRolloutId,
          spawned_by_call_id: callId,
          agent_handle: handle
        })}`
        yield* insertRolloutPayload(sql, { rolloutId, snapshot })
        return { rolloutId, handle, existing: false }
      }).pipe(transaction(sql, "StartSubagent"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
