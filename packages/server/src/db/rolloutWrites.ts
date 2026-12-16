import { ownedModel } from "./generationSettings.ts"
// A resumed agent reply's writes (spec/AGENTIC.md §4.2): the new version and its rollout, with
// the stopped one's effects for the calls kept. The effects themselves: rolloutEffects.ts.
import { NotResumable } from "@dreamspan/shared/agent.ts"
import type { ChatId, ForkId, Version } from "@dreamspan/shared/chat.ts"
import { NotFound, type StaleWrite } from "@dreamspan/shared/errors.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { effectRef } from "./rolloutEffects.ts"
import { nextSeq, insertFork, eventApplies } from "./forkState.ts"
import { placeAsShown } from "./forkOrder.ts"
import type { ForkRow } from "./rows.ts"
import type { StorageError, WriteOps } from "./ops.ts"
import { transaction } from "./tx.ts"
import { parsePresence } from "@dreamspan/shared/knowledge.ts"
import { presenceJson } from "./participation.ts"
import { readPresenceRanges, rangedPresence } from "./presenceRanges.ts"

type Handlers = Parameters<typeof WriteOps.of>[0]

/** The version write a resume makes first (writes.ts), in the same transaction. */
type AddSelectedVersion = (
  payload: Parameters<Handlers["AddSelectedVersion"]>[0]
) => Effect.Effect<
  { readonly chatId: ChatId; readonly forkId: ForkId; readonly version: Version },
  NotFound | StaleWrite | StorageError | SqlError.SqlError
>

export const makeRolloutWriteHandlers = (addSelectedVersion: AddSelectedVersion) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return {
      StartResumedVersion: ({
        userId,
        versionId,
        forkId,
        expectedRowVersion,
        rolloutId,
        version,
        transcript,
        steps,
        keptCalls,
        branch,
        model,
        snapshot
      }) =>
        Effect.gen(function* () {
          if (model && !(yield* ownedModel(sql, userId, model.connection, model.model)))
            return yield* new NotFound({ entity: "model", id: model.model })
          const [source] = yield* sql<{
            readonly rollout_id: string
            readonly slot_id: string
            readonly status: string
            readonly connection_id: string | null
            readonly model_id: string | null
          }>`
            SELECT r.id AS rollout_id, v.slot_id, v.status, r.connection_id, r.model_id
            FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
            JOIN rollouts r ON r.id = v.rollout_id
            WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND r.kind IN ('generation', 'workshop')
              AND r.mode IS NOT NULL AND v.deleted_at IS NULL AND c.deleted_at IS NULL`
          if (!source) return yield* new NotFound({ entity: "agent reply", id: versionId })
          if (source.status === "generating")
            return yield* new NotResumable({ versionId, message: "It's still being written." })
          const [resuming] = yield* sql`
            SELECT 1 FROM versions WHERE source_version_id = ${versionId} AND origin = 'resumed'
              AND status = 'generating' AND deleted_at IS NULL`
          if (resuming) return yield* new NotResumable({ versionId, message: "It's already being resumed." })
          const [payload] = yield* sql<{
            several: number
          }>`SELECT json_extract(context_snapshot_json, '$.agent.contract') = 'several' AS several
            FROM rollout_payloads WHERE rollout_id = ${source.rollout_id}`
          let targetFork = forkId ?? null
          if (payload?.several) {
            const [current] = yield* sql<ForkRow>`SELECT f.* FROM forks f JOIN chats c ON c.id = f.chat_id
              WHERE f.id = coalesce(${targetFork}, c.current_fork_id) AND c.id = (SELECT chat_id FROM slots WHERE id = ${source.slot_id})`
            if (current && current.tip_slot_id !== source.slot_id) {
              const branch = yield* insertFork(sql, {
                chatId: current.chat_id,
                parent: current,
                baseSlotId: source.slot_id,
                tipSlotId: source.slot_id,
                at: Date.now()
              })
              yield* placeAsShown(sql, current.chat_id, current, source.slot_id, branch)
              targetFork = branch.id as ForkId
              yield* sql`UPDATE chats SET current_fork_id = ${targetFork} WHERE id = ${current.chat_id}`
            }
          }
          const added = yield* addSelectedVersion({
            userId,
            slotId: source.slot_id as never,
            forkId: targetFork,
            version,
            expectedRowVersion,
            ...(model
              ? { model }
              : source.connection_id && source.model_id
                ? { model: { connection: source.connection_id as never, model: source.model_id as never } }
                : {})
          })
          const now = Date.now()
          // The same run, carried on: its model, mode, cast and frozen context are the source's.
          yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, slot_id, leaf_slot_id, parent_rollout_id,
              role, connection_id, model_id, request_class, context_issues_json, history_start_slot_id,
              history_start_depth, history_depth, fork_id, step_count, mode, created_at, started_at, updated_at)
            SELECT ${rolloutId}, chat_id, kind, 'running', ${source.slot_id}, leaf_slot_id, id, role, coalesce(${model?.connection ?? null}, connection_id), coalesce(${model?.model ?? null}, model_id),
              request_class, context_issues_json, history_start_slot_id, history_start_depth, history_depth,
              ${added.forkId}, ${steps}, mode, ${now}, ${now}, ${now}
            FROM rollouts WHERE id = ${source.rollout_id}`
          // The reply goes on in the new run: its contract record is the new run's once it ends.
          yield* sql`UPDATE rollouts SET contract_outcome = NULL, contract_nudges = NULL WHERE id = ${source.rollout_id}`
          yield* sql`INSERT INTO rollout_payloads (rollout_id, context_snapshot_json, transcript_json)
            SELECT ${rolloutId}, coalesce(${snapshot ?? null}, context_snapshot_json), ${transcript}
            FROM rollout_payloads WHERE rollout_id = ${source.rollout_id}`
          yield* sql`INSERT INTO lore_activations (rollout_id, entries_json, message_offset)
            SELECT ${rolloutId}, entries_json, message_offset FROM lore_activations WHERE rollout_id = ${source.rollout_id}`
          // A continued version carries the source as this branch knows it. Raw presence is
          // shared evidence; a retrospective correction may exist only in this fork.
          const [presence] = yield* sql<{ presence_json: string | null; chain_id: string; depth: number; seq: number }>`
            SELECT t.presence_json, s.chain_id, s.depth,
              coalesce((SELECT seq FROM versions original WHERE original.id=v.source_version_id AND v.fork_id IS NOT NULL),v.seq) AS seq
            FROM versions v JOIN version_texts t ON t.version_seq=v.seq JOIN slots s ON s.id=v.slot_id WHERE v.id=${versionId}`
          const effectivePresence = rangedPresence(
            parsePresence(presence!.presence_json),
            yield* readPresenceRanges(sql, added.forkId),
            presence!.chain_id,
            presence!.depth,
            presence!.seq
          )
          yield* sql`UPDATE version_records SET rollout_id = ${rolloutId},
              cast_json = (SELECT cast_json FROM version_records WHERE id = ${versionId}),
              presence_json = ${presenceJson(effectivePresence)}, updated_at = ${now}
            WHERE id = ${added.version.id}`
          // The stopped version's own events (its variables), and the effects of the tool calls
          // kept, so they apply while the new version is shown; the cut calls' stay behind.
          const prefix = `${source.rollout_id}:`
          const kept = new Set(keptCalls.map((id) => effectRef(source.rollout_id, id)))
          const events = yield* sql<{
            readonly key: string
            readonly scope: string | null
            readonly value_json: string
            readonly origin: string
            readonly origin_ref: string | null
            readonly slot_chain_id: string | null
            readonly slot_depth: number | null
          }>`
            SELECT key, scope, value_json, origin, origin_ref, slot_chain_id, slot_depth
            FROM state_events e WHERE e.version_id = ${versionId} AND ${eventApplies(sql, added.forkId, "e")} ORDER BY e.seq`
          // A subagent's events (`<child>:<call>`, spec/SUBAGENTS.md §8) go with its `agent` call.
          const spawned = new Map(
            (yield* sql<{ id: string; call: string }>`SELECT r.id, r.spawned_by_call_id AS call FROM rollouts r
              WHERE r.spawned_by_rollout_id IN (
                WITH RECURSIVE chain(id, depth) AS (
                  SELECT ${source.rollout_id}, 0
                  UNION ALL SELECT p.parent_rollout_id, chain.depth + 1 FROM rollouts p JOIN chain ON p.id = chain.id
                  WHERE p.parent_rollout_id IS NOT NULL AND chain.depth < 100000)
                SELECT id FROM chain)`).map((r) => [`${r.id}:`, r.call])
          )
          const keptIds = new Set(keptCalls)
          const childCall = (ref: string | null) => {
            if (ref === null) return undefined
            const at = ref.indexOf(":")
            return at < 0 ? undefined : spawned.get(ref.slice(0, at + 1))
          }
          const copied = events.filter((e) => {
            const call = childCall(e.origin_ref)
            if (call !== undefined) return keptIds.has(call)
            return !e.origin_ref?.startsWith(prefix) || kept.has(e.origin_ref)
          })
          if (copied.length > 0) {
            const [next] = yield* sql<{ n: number }>`
              SELECT coalesce(max(seq), -1) + 1 AS n FROM state_events
              WHERE chat_id = ${added.chatId} AND slot_id = ${source.slot_id}`
            for (const [i, e] of copied.entries()) {
              yield* sql`INSERT INTO state_events ${sql.insert({
                id: uuidv7(),
                chat_id: added.chatId,
                slot_id: source.slot_id,
                version_id: added.version.id,
                seq: next!.n + i,
                fork_id: added.forkId,
                fork_seq: yield* nextSeq(sql, added.chatId),
                key: e.key,
                scope: e.scope,
                value_json: e.value_json,
                origin: e.origin,
                origin_ref: e.origin_ref?.startsWith(prefix)
                  ? `${rolloutId}:${e.origin_ref.slice(prefix.length)}`
                  : e.origin_ref === source.rollout_id
                    ? rolloutId
                    : e.origin_ref,
                slot_chain_id: e.slot_chain_id,
                slot_depth: e.slot_depth,
                created_at: now
              })}`
            }
          }
          for (const id of keptCalls)
            yield* sql`INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
              SELECT ${rolloutId}, tool_call_id, result_json, is_error, ${now} FROM rollout_receipts
              WHERE rollout_id = ${source.rollout_id} AND tool_call_id = ${id}`
          // Library/setup changes have one canonical undo record on their originating run.
          // Only receipts travel: replay never creates another change or another undo target.
          if (branch)
            yield* sql`INSERT INTO rollout_branches ${sql.insert({
              rollout_id: rolloutId,
              branch_no: 1,
              fork_index: (JSON.parse(transcript) as Array<unknown>).length,
              reason: branch.reason,
              messages_json: branch.messages,
              created_at: now
            })}`
          return added
        }).pipe(transaction(sql, "StartResumedVersion")),

      PrepareSplitSwipe: ({
        userId,
        sourceVersionId,
        forkId,
        expectedRowVersion,
        rolloutId,
        completed,
        version,
        model,
        prepTranscript,
        prepSteps,
        keptSentContext,
        dropCallIds,
        completedDurationMs
      }) =>
        Effect.gen(function* () {
          if (model && !(yield* ownedModel(sql, userId, model.connection, model.model)))
            return yield* new NotFound({ entity: "model", id: model.model })
          const [source] = yield* sql<{
            readonly rollout_id: string
            readonly slot_id: string
            readonly connection_id: string | null
            readonly model_id: string | null
          }>`
            SELECT r.id AS rollout_id, v.slot_id, r.connection_id, r.model_id
            FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
            JOIN rollouts r ON r.id = v.rollout_id
            WHERE v.id = ${sourceVersionId} AND c.owner_user_id = ${userId} AND r.kind = 'generation'
              AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
          if (!source) return yield* new NotFound({ entity: "split rollout", id: sourceVersionId })
          const added = yield* addSelectedVersion({
            userId,
            slotId: source.slot_id as never,
            forkId: forkId ?? null,
            version,
            expectedRowVersion,
            skipSourceStateCopy: true,
            ...(version.writer !== "model"
              ? {}
              : model
                ? { model }
                : source.connection_id && source.model_id
                  ? { model: { connection: source.connection_id as never, model: source.model_id as never } }
                  : {})
          })
          const now = Date.now()
          const status = completed ? "completed" : "running"
          const dur = completedDurationMs ?? null
          yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, slot_id, leaf_slot_id, parent_rollout_id,
              role, connection_id, model_id, request_class, context_issues_json, history_start_slot_id,
              history_start_depth, history_depth, fork_id, step_count, mode, created_at, started_at, updated_at, completed_at)
            SELECT ${rolloutId}, chat_id, kind, ${status}, ${source.slot_id}, leaf_slot_id, id, role,
              coalesce(${model?.connection ?? null}, connection_id), coalesce(${model?.model ?? null}, model_id),
              request_class, context_issues_json, history_start_slot_id, history_start_depth, history_depth,
              ${added.forkId}, ${prepSteps}, mode,
              ${completed ? sql`created_at` : now},
              ${completed ? sql`started_at` : now},
              ${now},
              ${completed ? (dur === null ? sql`completed_at` : sql`started_at + ${dur}`) : null}
            FROM rollouts WHERE id = ${source.rollout_id}`
          yield* sql`INSERT INTO rollout_payloads (rollout_id, context_snapshot_json, transcript_json, sent_context_json)
            SELECT ${rolloutId}, context_snapshot_json, ${prepTranscript}, ${keptSentContext}
            FROM rollout_payloads WHERE rollout_id = ${source.rollout_id}`
          yield* sql`INSERT INTO lore_activations (rollout_id, entries_json, message_offset)
            SELECT ${rolloutId}, entries_json, message_offset FROM lore_activations WHERE rollout_id = ${source.rollout_id}`
          yield* sql`UPDATE version_records SET rollout_id = ${rolloutId}, updated_at = ${now}
            WHERE id = ${added.version.id}`
          // Copy active causal state events attached to the source version EXCEPT those produced by
          // dropped Phase 3 Post-sync tool calls. Never copy llm_requests rows!
          const prefix = `${source.rollout_id}:`
          const dropped = new Set(dropCallIds.map((id) => effectRef(source.rollout_id, id)))
          const events = yield* sql<{
            readonly key: string
            readonly scope: string | null
            readonly value_json: string
            readonly origin: string
            readonly origin_ref: string | null
            readonly slot_chain_id: string | null
            readonly slot_depth: number | null
          }>`
            SELECT key, scope, value_json, origin, origin_ref, slot_chain_id, slot_depth
            FROM state_events e WHERE e.version_id = ${sourceVersionId} AND ${eventApplies(sql, added.forkId, "e")} ORDER BY e.seq`
          const copied = events.filter((e) => !e.origin_ref || !dropped.has(e.origin_ref))
          if (copied.length > 0) {
            const [next] = yield* sql<{ n: number }>`
              SELECT coalesce(max(seq), -1) + 1 AS n FROM state_events
              WHERE chat_id = ${added.chatId} AND slot_id = ${source.slot_id}`
            for (const [i, e] of copied.entries()) {
              yield* sql`INSERT INTO state_events ${sql.insert({
                id: uuidv7(),
                chat_id: added.chatId,
                slot_id: source.slot_id,
                version_id: added.version.id,
                seq: next!.n + i,
                fork_id: added.forkId,
                fork_seq: yield* nextSeq(sql, added.chatId),
                key: e.key,
                scope: e.scope,
                value_json: e.value_json,
                origin: e.origin,
                origin_ref: e.origin_ref?.startsWith(prefix)
                  ? `${rolloutId}:${e.origin_ref.slice(prefix.length)}`
                  : e.origin_ref === source.rollout_id
                    ? rolloutId
                    : e.origin_ref,
                slot_chain_id: e.slot_chain_id,
                slot_depth: e.slot_depth,
                created_at: now
              })}`
            }
          }
          return added
        }).pipe(transaction(sql, "PrepareSplitSwipe"))
    } satisfies Partial<Handlers>
  })
