// Carrying a subagent on with its resumed reply (spec/SUBAGENTS.md §8): the stopped child's run
// goes on as a new child rollout of the resumed reply, for the same `agent` call, the way a
// resumed reply's rollout carries on from the stopped one (rolloutWrites.ts StartResumedVersion):
// the same handle, snapshot and model, the kept transcript, and the receipts of the calls kept,
// so a call it finished is answered from its receipt and never runs twice.
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { withSystem } from "../assembler/javaScriptPrompt.ts"
import { ownedModel } from "./generationSettings.ts"
import { NotFound, type WriteOps } from "./ops.ts"
import { cloneRolloutPayload, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { chainOf, replySubagents, resolveSubagent, spendOf } from "./subagents.ts"
import { cloneScripts } from "./scriptJournal.ts"
import { transaction } from "./tx.ts"

interface Source {
  readonly agent_handle: string
  readonly status: string
  readonly connection_id: string | null
  readonly model_id: string | null
}

/** Its model must still be one of the user's own, as `StartSubagent` checks for a new one. */
const ownModel = (sql: SqlClient.SqlClient, userId: UserId, source: Source) =>
  Effect.gen(function* () {
    if (
      source.connection_id === null ||
      source.model_id === null ||
      !(yield* ownedModel(sql, userId, source.connection_id, source.model_id))
    )
      return yield* new NotFound({ entity: "model", id: source.model_id ?? "" })
  })

export const makeSubagentResumeHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    ResumeSubagent: ({
      userId,
      parentRolloutId,
      callId,
      sourceRolloutId,
      rolloutId,
      transcript,
      steps,
      keptCalls,
      branch,
      versionId
    }) =>
      Effect.gen(function* () {
        const [parent] = yield* sql<{ readonly status: string; readonly chat_id: string }>`
          SELECT r.status, r.chat_id FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${parentRolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!parent) return yield* new NotFound({ entity: "rollout", id: parentRolloutId })
        const [existing] = yield* sql<{ id: string; agent_handle: string }>`
          SELECT id, agent_handle FROM rollouts
          WHERE spawned_by_rollout_id = ${parentRolloutId} AND spawned_by_call_id = ${callId}`
        if (existing) return { rolloutId: existing.id, handle: existing.agent_handle, existing: true }
        if (parent.status !== "running") return { refused: "not_running" as const }
        // Only this call's own subagent, started on the run this one carries on from.
        const chain = yield* chainOf(sql, parentRolloutId)
        const [source] = yield* sql<Source>`
          SELECT agent_handle, status, connection_id, model_id FROM rollouts r
          JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE r.id = ${sourceRolloutId} AND r.chat_id = ${parent.chat_id}
            AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.detached') IS NOT 1
            AND spawned_by_call_id = ${callId}
            AND spawned_by_rollout_id IN (SELECT value FROM json_each(${JSON.stringify(chain)}))`
        if (!source) return { refused: "not_found" as const }
        // One still running is carried on by nothing else (a message's continuation, say).
        if (source.status === "running" || source.status === "created") return { refused: "running" as const }
        yield* ownModel(sql, userId, source)
        const now = Date.now()
        yield* sql`INSERT INTO rollouts (id, chat_id, fork_id, kind, status, slot_id, leaf_slot_id, parent_rollout_id,
            role, mode, connection_id, model_id, request_class, step_count, created_at, started_at, updated_at,
            spawned_by_rollout_id, spawned_by_call_id, agent_handle)
          SELECT ${rolloutId}, chat_id, fork_id, kind, 'running', NULL, leaf_slot_id, id, role, mode, connection_id,
            model_id, request_class, ${steps}, ${now}, ${now}, ${now}, ${parentRolloutId}, ${callId}, agent_handle
          FROM rollouts WHERE id = ${sourceRolloutId}`
        yield* cloneRolloutPayload(sql, {
          sourceRolloutId,
          targetRolloutId: rolloutId,
          transcriptOverride: transcript,
          keepSentContext: false,
          ...(versionId === undefined
            ? {}
            : {
                mutateSnapshot: (snap) =>
                  snap.subagent !== null && typeof snap.subagent === "object" && !Array.isArray(snap.subagent)
                    ? { ...snap, subagent: { ...(snap.subagent as Record<string, unknown>), versionId } }
                    : snap
              })
        })
        for (const id of keptCalls)
          yield* sql`INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
            SELECT ${rolloutId}, tool_call_id, result_json, is_error, ${now} FROM rollout_receipts
            WHERE rollout_id = ${sourceRolloutId} AND tool_call_id = ${id}`
        const kept = new Set(keptCalls)
        yield* cloneScripts(sql, {
          sourceRolloutId,
          targetRolloutId: rolloutId,
          keep: (id) => kept.has(id),
          receipts: true
        })
        if (branch)
          yield* sql`INSERT INTO rollout_branches ${sql.insert({
            rollout_id: rolloutId,
            branch_no: 1,
            fork_index: (JSON.parse(transcript) as Array<unknown>).length,
            reason: "resume",
            messages_json: branch.messages,
            created_at: now
          })}`
        return { rolloutId, handle: source.agent_handle, existing: false }
      }).pipe(transaction(sql, "ResumeSubagent")),

    // A follow-up to a finished (or stopped) subagent (spec/SUBAGENTS.md §4): a new child rollout of
    // the run whose `message_agent` call sends it, carried on from that subagent (`parent_rollout_id`,
    // the built meaning) with the same handle, snapshot and model and the transcript given, so the
    // provider reads its earlier requests from cache and it remembers what it read. It counts toward
    // the run's subagents and their spend like a new one.
    ContinueSubagent: ({
      userId,
      parentRolloutId,
      callId,
      sourceRolloutId,
      rolloutId,
      transcript,
      steps,
      keptCalls,
      receiptStart,
      background,
      caps,
      target,
      perRun,
      runCost,
      javaScript,
      system,
      versionId
    }) =>
      Effect.gen(function* () {
        const [parent] = yield* sql<{
          readonly status: string
          readonly chat_id: string
          readonly fork_id: string | null
          readonly leaf_slot_id: string | null
          readonly spawned_by_rollout_id: string | null
        }>`
          SELECT r.status, r.chat_id, r.fork_id, r.leaf_slot_id, r.spawned_by_rollout_id FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${parentRolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!parent) return yield* new NotFound({ entity: "rollout", id: parentRolloutId })
        const [existing] = yield* sql<{ id: string; agent_handle: string }>`
          SELECT id, agent_handle FROM rollouts
          WHERE spawned_by_rollout_id = ${parentRolloutId} AND spawned_by_call_id = ${callId}`
        if (existing) return { rolloutId: existing.id, handle: existing.agent_handle, existing: true }
        if (parent.spawned_by_rollout_id !== null) return { refused: "not_found" as const }
        if (parent.status !== "running") return { refused: "not_running" as const }
        // A swipe, a new continuation or a changed selection between read and write
        // invalidates the earlier lookup. Never trust a caller-supplied source id alone.
        const [source] = yield* sql<Source>`
          SELECT agent_handle, status, connection_id, model_id FROM rollouts r
          JOIN rollout_payloads p ON p.rollout_id = r.id
          WHERE r.id = ${sourceRolloutId} AND r.chat_id = ${parent.chat_id}
            AND json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.detached') IS NOT 1
            AND role = 'subagent'`
        if (!source) return { refused: "not_found" as const }
        const selected = yield* resolveSubagent(sql, userId, parentRolloutId, target ?? source.agent_handle)
        if (!selected || selected === "ambiguous" || selected.id !== sourceRolloutId)
          return { refused: "not_found" as const }
        if (source.status === "running" || source.status === "created") return { refused: "running" as const }
        yield* ownModel(sql, userId, source)
        // Counted like a new one (§6.2: continuations count), per reply across its Stops and
        // Resumes; a child resumed with it doesn't count again.
        const reply = yield* replySubagents(sql, parentRolloutId)
        if (reply.filter((r) => !r.resumed).length >= (perRun ?? 16)) return { refused: "limit" as const }
        if (
          runCost !== undefined &&
          (yield* spendOf(
            sql,
            reply.map((r) => r.id)
          )).cost >= runCost
        )
          return { refused: "spent" as const }
        const now = Date.now()
        yield* sql`INSERT INTO rollouts (id, chat_id, fork_id, kind, status, slot_id, leaf_slot_id, parent_rollout_id,
            role, mode, connection_id, model_id, request_class, step_count, created_at, started_at, updated_at,
            spawned_by_rollout_id, spawned_by_call_id, agent_handle)
          SELECT ${rolloutId}, chat_id, ${parent.fork_id}, kind, 'running', NULL, ${parent.leaf_slot_id}, id, role, mode, connection_id,
            model_id, request_class, ${steps}, ${now}, ${now}, ${now}, ${parentRolloutId}, ${callId}, agent_handle
          FROM rollouts WHERE id = ${sourceRolloutId}`
        for (const id of keptCalls)
          yield* sql`INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
            SELECT ${rolloutId}, tool_call_id, result_json, is_error, ${now} FROM rollout_receipts
            WHERE rollout_id = ${sourceRolloutId} AND tool_call_id = ${id}`
        const kept = new Set(keptCalls)
        yield* cloneScripts(sql, {
          sourceRolloutId,
          targetRolloutId: rolloutId,
          keep: (id) => kept.has(id),
          receipts: true
        })
        // The new plan's functions have what these changed. A script that made a call never starts
        // again, so its first call tells it from what this run does, in every later copy too. One that
        // made none has changed nothing yet: started once more here, it is this run's own.
        const applied = (yield* sql<{ id: string }>`SELECT c.call_id AS id FROM script_runs s
          JOIN script_calls c ON c.script_id = s.id AND c.ordinal = 0
          WHERE s.rollout_id = ${rolloutId} ORDER BY s.id`).map((call) => call.id)
        const appliedScripts = applied.length > 0 ? { appliedScripts: applied } : {}
        yield* cloneRolloutPayload(sql, {
          sourceRolloutId,
          targetRolloutId: rolloutId,
          transcriptOverride: transcript,
          keepSentContext: false,
          mutateSnapshot: (snap) =>
            snap.subagent !== null && typeof snap.subagent === "object" && !Array.isArray(snap.subagent)
              ? {
                  ...snap,
                  ...(system === undefined
                    ? {}
                    : { request: withSystem(snap.request as { readonly messages: ReadonlyArray<object> }, system) }),
                  agent: {
                    ...(snap.agent as Record<string, unknown>),
                    turnCap: caps.requests,
                    // Undefined isn't stored: a follow-up that uses none keeps no record of its source's.
                    ...(javaScript === undefined
                      ? {}
                      : {
                          javaScript:
                            javaScript === null
                              ? undefined
                              : { ...(JSON.parse(javaScript) as Record<string, unknown>), ...appliedScripts }
                        })
                  },
                  inputs: { ...(snap.inputs as Record<string, unknown>), leafSlotId: parent.leaf_slot_id },
                  subagent: {
                    ...(snap.subagent as Record<string, unknown>),
                    caps,
                    continued: true,
                    receiptStart,
                    background: Boolean(background),
                    spawnedBy: parentRolloutId,
                    callId,
                    versionId: versionId ?? null
                  }
                }
              : snap
        })
        return { rolloutId, handle: source.agent_handle, existing: false, ...appliedScripts }
      }).pipe(transaction(sql, "ContinueSubagent"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
