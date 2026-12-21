// Detached work has no queue to replay. The child rollout is the job, and a report in
// the selected conversation is its delivery receipt, even after the turn is summarized.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { LIMIT_STOP } from "@dreamspan/shared/subagents.ts"
import { TOOL_RESULT_CHARS } from "../agent/toolData.ts"
import type { ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { messageBounds } from "../agent/steps.ts"
import { inFork } from "./forkState.ts"
import type { ReadOps } from "./ops.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { query } from "./tx.ts"

export const makeDetachedReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    DetachedPosition: ({ userId, rolloutId, versionId }) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ chat_id: string; fork_id: ForkId; tip: SlotId; status: string }>`
          SELECT c.id AS chat_id, f.id AS fork_id, f.tip_slot_id AS tip, v.status
          FROM rollouts r JOIN chats c ON c.id = r.chat_id
          JOIN forks f ON f.id = r.fork_id AND f.chat_id = c.id
          JOIN versions v ON v.rollout_id = r.id AND v.id = ${versionId}
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.kind = 'workshop'
            AND c.deleted_at IS NULL AND f.deleted_at IS NULL AND f.tip_slot_id IS NOT NULL
            AND r.status IN ('running','completed') AND v.status IN ('generating','complete') AND v.deleted_at IS NULL`
        if (!row) return null
        const path = yield* activePathSlots(sql, row.chat_id, row.tip).pipe(
          inFork(sql, row.chat_id, row.fork_id, row.tip)
        )
        return path.some(
          (p) =>
            p.shownVersionId === versionId &&
            !p.amendCount &&
            (row.status === "generating" || p.visibleVersionId === versionId)
        )
          ? { forkId: row.fork_id, leafSlotId: row.tip }
          : null
      }).pipe(query("DetachedPosition")),

    DetachedReports: ({ userId, rolloutId }) =>
      Effect.gen(function* () {
        const [run] = yield* sql<{ chat_id: string; fork_id: ForkId; leaf_slot_id: SlotId }>`
          SELECT r.chat_id, r.fork_id, r.leaf_slot_id FROM rollouts r
          JOIN chats c ON c.id = r.chat_id JOIN forks f ON f.id = r.fork_id AND f.chat_id = c.id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.kind = 'workshop'
            AND c.deleted_at IS NULL AND f.deleted_at IS NULL AND r.spawned_by_rollout_id IS NULL`
        if (!run?.leaf_slot_id) return []
        const jobs = yield* sql<{ id: string; handle: string; status: string; error: string | null }>`
          SELECT r.id, r.agent_handle AS handle, r.status, r.error
          FROM rollouts r JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE r.chat_id = ${run.chat_id} AND r.fork_id = ${run.fork_id}
            AND r.spawned_by_rollout_id IS NOT NULL AND r.status NOT IN ('running','created')
            AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.detached') = 1
          ORDER BY r.completed_at, r.id`
        if (!jobs.length) return []
        const path = yield* activePathSlots(sql, run.chat_id, run.leaf_slot_id).pipe(
          inFork(sql, run.chat_id, run.fork_id, run.leaf_slot_id)
        )
        const versions = path.flatMap((p) => (p.visibleVersionId && !p.amendCount ? [p.visibleVersionId] : []))
        const visible = new Set<string>()
        const delivered = new Set<string>()
        // Only app-owned fields count. A quoted handle, provider call id or model-generated
        // text cannot claim a job. Resume keeps exactly the results it carried forward.
        for (const row of yield* sql<{ id: string; transcript_json: string }>`
          SELECT v.id, p.transcript_json FROM json_each(${JSON.stringify(versions)}) ids
          JOIN versions v ON v.id = ids.value JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
          WHERE instr(p.transcript_json, '"detached":true') OR instr(p.transcript_json, '"detachedReport":')`) {
          const messages = JSON.parse(row.transcript_json) as AgentMessage[]
          const { after, through } = messageBounds(messages, row.id, true)
          for (const m of messages.slice(after + 1, through + 1)) {
            if (m.role === "rpApp" && m.detachedReport) delivered.add(m.detachedReport)
            if (m.role !== "toolResult" || m.toolName !== "agent" || m.isError) continue
            const child = (m.details as { subagent?: { detached?: boolean; rolloutId: string } } | null)?.subagent
            if (child?.detached) visible.add(child.rolloutId)
          }
        }
        const pending = jobs.filter((j) => visible.has(j.id) && !delivered.has(j.id)).slice(0, 4)
        return yield* Effect.forEach(pending, (job) =>
          Effect.gen(function* () {
            const [row] = yield* sql<{ transcript_json: string | null }>`
            SELECT transcript_json FROM rollout_payloads WHERE rollout_id = ${job.id}`
            const messages = JSON.parse(row?.transcript_json ?? "[]") as AgentMessage[]
            const last = messages.findLast((m) => m.role === "assistant")
            const text = last?.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("") ?? ""
            return {
              id: job.id,
              handle: job.handle,
              status: job.error === LIMIT_STOP ? "limit" : job.status,
              text: text.slice(0, TOOL_RESULT_CHARS + 1)
            }
          })
        )
      }).pipe(query("DetachedReports"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
