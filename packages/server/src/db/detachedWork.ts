// Detached work has no queue to replay. The child rollout is the job, and a report in
// the selected conversation is its delivery receipt, even after the turn is summarized.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { LIMIT_STOP } from "@dreamspan/shared/subagents.ts"
import { TOOL_RESULT_CHARS } from "../agent/toolData.ts"
import type { ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { detachedLaunch } from "../agent/messages.ts"
import { messageBounds } from "../agent/steps.ts"
import { inFork } from "./forkState.ts"
import type { ReadOps } from "./ops.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { detachedReportText } from "./subagents.ts"
import { query } from "./tx.ts"

interface ScriptLaunch {
  readonly version: string
  /** The model's call the script was. */
  readonly outer: string
  readonly child: string
}

/**
 * The jobs that scripts kept in `versions` started: no transcript has those calls, their runs'
 * journals do. A call whose answer was lost is `unknown` there. Its job is the proof that it started.
 */
const scriptLaunches = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  versions: ReadonlyArray<string>,
  jobs: ReadonlyArray<{ readonly id: string; readonly call: string }>
) {
  const byCall = new Map(
    jobs.flatMap((job) => (job.call.startsWith(SCRIPT_CALL_PREFIX) ? [[job.call, job.id] as const] : []))
  )
  if (byCall.size === 0) return []
  const rows = yield* sql<{ version: string; outer: string; call: string }>`SELECT v.id AS version,
      s.outer_call_id AS outer, c.call_id AS call
    FROM versions v JOIN script_runs s ON s.rollout_id = v.rollout_id JOIN script_calls c ON c.script_id = s.id
    WHERE v.id IN (SELECT value FROM json_each(${JSON.stringify(versions)})) AND c.status IN ('completed', 'unknown')
      AND c.call_id IN (SELECT value FROM json_each(${JSON.stringify([...byCall.keys()])}))`
  return rows.map(({ version, outer, call }): ScriptLaunch => ({ version, outer, child: byCall.get(call)! }))
})

const launchedIn = (messages: ReadonlyArray<AgentMessage>, launches: ReadonlyArray<ScriptLaunch>) => {
  if (launches.length === 0) return []
  const calls = new Set(
    messages.flatMap((m) =>
      m.role === "assistant" ? m.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) : []
    )
  )
  return launches.flatMap((launch) => (calls.has(launch.outer) ? [launch.child] : []))
}

export const makeDetachedReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    DetachedPosition: ({ userId, rolloutId, versionId, childId, verifiedVersion }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          chat_id: string
          fork_id: ForkId
          tip: SlotId
          slot_id: string
          status: string
          parent: string
          call: string
        }>`
          SELECT child.spawned_by_call_id AS call, c.id AS chat_id, f.id AS fork_id, f.tip_slot_id AS tip, v.slot_id, v.status, r.status AS parent
          FROM rollouts r JOIN chats c ON c.id = r.chat_id
          JOIN users u ON u.id = c.owner_user_id AND u.disabled_at IS NULL
          JOIN forks f ON f.id = r.fork_id AND f.chat_id = c.id
          JOIN versions v ON v.rollout_id = r.id AND v.id = ${versionId}
          JOIN rollouts child ON child.spawned_by_rollout_id = r.id AND child.id = ${childId}
          JOIN connections conn ON conn.id = child.connection_id AND conn.owner_user_id = c.owner_user_id
          JOIN models m ON m.connection_id = conn.id AND m.id = child.model_id
          WHERE conn.deleted_at IS NULL AND conn.purged_at IS NULL AND r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.kind = 'workshop'
            AND c.deleted_at IS NULL AND f.deleted_at IS NULL AND f.tip_slot_id IS NOT NULL
            AND r.status IN ('running','completed') AND v.status IN ('generating','complete') AND v.deleted_at IS NULL`
        if (!row) return null
        const path = yield* activePathSlots(sql, row.chat_id, row.tip).pipe(
          inFork(sql, row.chat_id, row.fork_id, row.tip)
        )
        const slot = path.find((p) => p.slotId === row.slot_id)
        const position = { forkId: row.fork_id, leafSlotId: row.tip }
        const shown = row.status === "generating" ? slot?.shownVersionId : slot?.visibleVersionId
        if (!shown) return null
        if (row.parent === "running" && row.status === "generating")
          return shown === versionId ? { ...position, verifiedVersion: null } : null
        // Text edits preserve the launch. Swiping to another generation does not.
        // Completed transcripts have immutable tool results, so verify once per selection.
        if (shown !== verifiedVersion) {
          const [selected] = yield* sql<{ id: string; transcript_json: string }>`
            WITH RECURSIVE edits(id) AS (
              SELECT ${shown} UNION
              SELECT v.source_version_id FROM edits e JOIN versions v ON v.id = e.id
              WHERE v.slot_id = ${row.slot_id} AND v.origin = 'edited' AND v.source_version_id IS NOT NULL
            )
            SELECT v.id, p.transcript_json FROM versions v JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
            WHERE v.id = ${shown} AND EXISTS (SELECT 1 FROM edits WHERE id = ${versionId})`
          if (!selected) return null
          const messages = JSON.parse(selected.transcript_json) as AgentMessage[]
          const { after, through } = messageBounds(messages, shown, true)
          const own = messages.slice(after + 1, through + 1)
          if (!own.some((m) => detachedLaunch(m) === childId)) {
            const scripted = yield* scriptLaunches(sql, [selected.id], [{ id: childId, call: row.call }])
            if (!launchedIn(own, scripted).includes(childId)) return null
          }
        }
        return { ...position, verifiedVersion: shown }
      }).pipe(query("DetachedPosition")),

    DetachedReports: ({ userId, rolloutId }) =>
      Effect.gen(function* () {
        const [run] = yield* sql<{ chat_id: string; fork_id: ForkId; leaf_slot_id: SlotId }>`
          SELECT r.chat_id, r.fork_id, r.leaf_slot_id FROM rollouts r
          JOIN chats c ON c.id = r.chat_id JOIN forks f ON f.id = r.fork_id AND f.chat_id = c.id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.kind = 'workshop'
            AND c.deleted_at IS NULL AND f.deleted_at IS NULL AND r.spawned_by_rollout_id IS NULL`
        if (!run?.leaf_slot_id) return []
        // A fork inherits a finished job only if the first split from its origin
        // happened after completion. A later split cannot revive an earlier omission.
        const jobs = yield* sql<{
          id: string
          handle: string
          status: string
          error: string | null
          slot_id: string
          call: string
          ended: number
        }>`
          WITH RECURSIVE lineage(id, cutoff) AS (
            SELECT ${run.fork_id}, NULL
            UNION ALL
            SELECT f.parent_fork_id, f.created_at FROM forks f JOIN lineage l ON l.id = f.id
            WHERE f.parent_fork_id IS NOT NULL AND f.chat_id = ${run.chat_id}
          )
          SELECT r.id, r.agent_handle AS handle, r.status, r.error, parent.slot_id,
            r.spawned_by_call_id AS call, coalesce(r.completed_at, r.updated_at) AS ended
          FROM rollouts r JOIN lineage l ON l.id = r.fork_id JOIN rollout_payloads p ON p.rollout_id = r.id
          JOIN rollouts parent ON parent.id = r.spawned_by_rollout_id
          WHERE r.chat_id = ${run.chat_id} AND r.status NOT IN ('running','created')
            AND (l.cutoff IS NULL OR coalesce(r.completed_at, r.updated_at) < l.cutoff)
            AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.detached') = 1
          ORDER BY ended, r.id`
        if (!jobs.length) return []
        const path = yield* activePathSlots(sql, run.chat_id, run.leaf_slot_id).pipe(
          inFork(sql, run.chat_id, run.fork_id, run.leaf_slot_id)
        )
        const launchSlots = new Set(jobs.map((j) => j.slot_id))
        if (!path.some((p) => p.visibleVersionId && launchSlots.has(p.slotId))) return []
        const versions = path.flatMap((p) => (p.visibleVersionId ? [p.visibleVersionId] : []))
        const visible = new Set<string>()
        const scripted = yield* scriptLaunches(sql, versions, jobs)
        const receipts = new Map<string, Map<number, number | null>>()
        // Check the selected transcript, including an edited copy or retained
        // Resume. A different swipe has no launch. Skip unrelated earlier turns
        // and use the final flush hint to avoid scanning large ordinary transcripts.
        for (const row of yield* sql<{ id: string; transcript_json: string }>`
          SELECT v.id, p.transcript_json FROM json_each(${JSON.stringify(versions)}) ids
          JOIN versions v ON v.id = ids.value JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
          WHERE (v.slot_id IN (SELECT value FROM json_each(${JSON.stringify([...launchSlots])}))
            OR v.created_at >= ${jobs[0]!.ended})
            AND (coalesce(json_extract(p.sent_meta_json, '$.detachedEvents'),
              instr(p.transcript_json, '"detached":true') OR instr(p.transcript_json, '"detachedReport":'))
              OR v.id IN (SELECT value FROM json_each(${JSON.stringify(scripted.map((l) => l.version))})))`) {
          const messages = JSON.parse(row.transcript_json) as AgentMessage[]
          const { after, through } = messageBounds(messages, row.id, true)
          const own = messages.slice(after + 1, through + 1)
          const here = scripted.filter((launch) => launch.version === row.id)
          for (const child of launchedIn(own, here)) visible.add(child)
          for (const m of own) {
            if (m.role === "rpApp" && m.detachedReport) {
              let pages = receipts.get(m.detachedReport)
              if (!pages) receipts.set(m.detachedReport, (pages = new Map()))
              pages.set(m.detachedOffset ?? 0, m.detachedNext ?? null)
            }
            const child = detachedLaunch(m)
            if (child) visible.add(child)
          }
        }
        const pending = jobs.flatMap((job) => {
          if (!visible.has(job.id)) return []
          const pages = receipts.get(job.id)
          let offset = 0
          while (pages?.has(offset)) {
            const next = pages.get(offset)
            if (next === null) return []
            if (next === undefined || next <= offset) break
            offset = next
          }
          return [{ job, offset }]
        })
        return yield* Effect.forEach(pending.slice(0, 4), ({ job, offset }) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ transcript_json: string | null }>`
            SELECT transcript_json FROM rollout_payloads WHERE rollout_id = ${job.id}`
            const messages = JSON.parse(row?.transcript_json ?? "[]") as AgentMessage[]
            const text = detachedReportText(messages, job.status, job.error)
            return {
              id: job.id,
              handle: job.handle,
              status: job.error === LIMIT_STOP ? "limit" : job.status,
              pending: pending.length,
              offset,
              text: text.slice(offset, offset + TOOL_RESULT_CHARS + 1)
            }
          })
        )
      }).pipe(query("DetachedReports"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
