import { ownedModel } from "./generationSettings.ts"
// A resumed agent reply's writes (spec/AGENTIC.md §4.2): the new version and its rollout, with
// the stopped one's effects for the calls kept. The effects themselves: rolloutEffects.ts.
import { NotResumable } from "@dreamspan/shared/agent.ts"
import type { ChatId, ForkId, Version } from "@dreamspan/shared/chat.ts"
import { NotFound, StaleWrite } from "@dreamspan/shared/errors.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { effectRef } from "./rolloutEffects.ts"
import { cloneRolloutPayload, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import {
  nextSeq,
  insertFork,
  eventApplies,
  imageExcludedIn,
  imageTarget,
  originalSql,
  writeOverride
} from "./forkState.ts"
import { placeAsShown } from "./forkOrder.ts"
import type { ForkRow } from "./rows.ts"
import { cloneScripts, droppedScriptWork } from "./scriptJournal.ts"
import { carryStageRecords } from "./stageRecords.ts"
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
    const copyStateEvents = (input: {
      readonly sourceRolloutId: string
      readonly sourceVersionId: string
      readonly targetRolloutId: string
      readonly targetVersionId: string
      readonly chatId: ChatId
      readonly slotId: string
      readonly forkId: ForkId
      readonly now: number
      readonly keep: (originRef: string | null) => boolean
      readonly remapOriginRef?: (originRef: string | null) => string | null
    }) =>
      Effect.gen(function* () {
        const prefix = `${input.sourceRolloutId}:`
        const defaultRemap = (originRef: string | null): string | null =>
          originRef?.startsWith(prefix)
            ? `${input.targetRolloutId}:${originRef.slice(prefix.length)}`
            : originRef === input.sourceRolloutId
              ? input.targetRolloutId
              : originRef
        const events = yield* sql<{
          readonly key: string
          readonly scope: string | null
          readonly value_json: string
          readonly origin: string
          readonly origin_ref: string | null
          readonly slot_chain_id: string | null
          readonly slot_depth: number | null
          readonly seq: number
        }>`
          SELECT seq, key, scope, value_json, origin, origin_ref, slot_chain_id, slot_depth
          FROM state_events e WHERE e.version_id = ${input.sourceVersionId} AND ${eventApplies(sql, input.forkId, "e")} ORDER BY e.seq`
        const copied = events.filter((e) => input.keep(e.origin_ref))
        if (copied.length === 0) return
        for (const e of copied) {
          yield* sql`INSERT INTO state_events ${sql.insert({
            id: uuidv7(),
            chat_id: input.chatId,
            slot_id: input.slotId,
            version_id: input.targetVersionId,
            // Its place among the slot's other events, so a change the user made since still comes after it.
            seq: e.seq,
            fork_id: input.forkId,
            fork_seq: yield* nextSeq(sql, input.chatId),
            key: e.key,
            scope: e.scope,
            value_json: e.value_json,
            origin: e.origin,
            origin_ref: input.remapOriginRef ? input.remapOriginRef(e.origin_ref) : defaultRemap(e.origin_ref),
            slot_chain_id: e.slot_chain_id,
            slot_depth: e.slot_depth,
            created_at: input.now
          })}`
        }
      })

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
          }>`SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.contract') = 'several' AS several
            FROM rollout_payloads p WHERE p.rollout_id = ${source.rollout_id}`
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
          yield* cloneRolloutPayload(sql, {
            sourceRolloutId: source.rollout_id,
            targetRolloutId: rolloutId,
            ...(snapshot !== undefined ? { snapshotOverride: snapshot } : {}),
            transcriptOverride: transcript,
            keepSentContext: false
          })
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
          for (const id of keptCalls)
            yield* sql`INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
              SELECT ${rolloutId}, tool_call_id, result_json, is_error, ${now} FROM rollout_receipts
              WHERE rollout_id = ${source.rollout_id} AND tool_call_id = ${id}`
          const keptOuter = new Set(keptCalls)
          // A script goes with its outer call: its calls' changes and subagents are kept with it.
          const scripted = yield* cloneScripts(sql, {
            sourceRolloutId: source.rollout_id,
            targetRolloutId: rolloutId,
            keep: (id) => keptOuter.has(id),
            receipts: true
          })
          const kept = new Set(
            [...keptCalls, ...scripted.map((call) => call.receipt_id)].map((id) => effectRef(source.rollout_id, id))
          )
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
          const keptIds = new Set([...keptCalls, ...scripted.map((call) => call.call_id)])
          const childCall = (ref: string | null) => {
            if (ref === null) return undefined
            const at = ref.indexOf(":")
            return at < 0 ? undefined : spawned.get(ref.slice(0, at + 1))
          }
          yield* copyStateEvents({
            sourceRolloutId: source.rollout_id,
            sourceVersionId: versionId,
            targetRolloutId: rolloutId,
            targetVersionId: added.version.id,
            chatId: added.chatId,
            slotId: source.slot_id,
            forkId: added.forkId,
            now,
            keep: (originRef) => {
              const call = childCall(originRef)
              if (call !== undefined) return keptIds.has(call)
              return !originRef?.startsWith(prefix) || kept.has(originRef)
            }
          })
          // What the stopped run already recorded still holds.
          yield* carryStageRecords(sql, {
            sourceVersionId: versionId,
            targetVersionId: added.version.id,
            rolloutOf: (id) => (id === source.rollout_id ? rolloutId : undefined),
            keeps: () => true,
            now
          })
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
        dropOriginRefs,
        dropOriginPrefixes,
        dropStageIds,
        keepSidecarRolloutIds,
        preservePresence,
        resumed,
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
          if (resumed) {
            const [busy] = yield* sql`
              SELECT 1 FROM versions WHERE deleted_at IS NULL AND status = 'generating'
                AND (id = ${sourceVersionId} OR (source_version_id = ${sourceVersionId} AND origin = 'resumed'))`
            const attempts = resumed.attempts
            const children = attempts
              ? yield* sql<{ id: string; status: string }>`
                  SELECT id, status FROM rollouts WHERE spawned_by_rollout_id = ${source.rollout_id}
                    AND role = 'sidecar' ORDER BY created_at, id`
              : []
            if (
              busy ||
              (attempts &&
                (attempts.length !== children.length ||
                  children.some(
                    (child, i) => child.id !== attempts[i] || child.status === "running" || child.status === "created"
                  )))
            )
              return yield* new StaleWrite({
                entity: "version",
                id: sourceVersionId,
                expected: expectedRowVersion,
                actual: expectedRowVersion
              })
          }
          // A dropped script takes everything its calls did with it, images on the message included:
          // those of the dropped calls here, and all of the background stages not carried on.
          const keptSidecars = new Set(keepSidecarRolloutIds ?? [])
          const leftSidecars = (yield* sql<{ id: string }>`SELECT id FROM rollouts
            WHERE spawned_by_rollout_id = ${source.rollout_id} AND role = 'sidecar'`).filter(
            (child) => !keptSidecars.has(child.id)
          )
          const droppedScripts = yield* droppedScriptWork(sql, [
            { rolloutId: source.rollout_id, receiptIds: dropCallIds },
            ...leftSidecars.map((child) => ({ rolloutId: child.id }))
          ])
          const droppedMedia = new Set(droppedScripts.media)
          const added = yield* addSelectedVersion({
            userId,
            slotId: source.slot_id as never,
            forkId: forkId ?? null,
            version:
              droppedMedia.size === 0 || version.images === undefined
                ? version
                : { ...version, images: version.images.filter((image) => !droppedMedia.has(image.mediaId)) },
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
          yield* cloneRolloutPayload(sql, {
            sourceRolloutId: source.rollout_id,
            targetRolloutId: rolloutId,
            transcriptOverride: prepTranscript,
            sentContextOverride: keptSentContext,
            keepSentContext: false
          })
          yield* sql`INSERT INTO lore_activations (rollout_id, entries_json, message_offset)
            SELECT ${rolloutId}, entries_json, message_offset FROM lore_activations WHERE rollout_id = ${source.rollout_id}`
          if (preservePresence) {
            const [presence] = yield* sql<{
              presence_json: string | null
              chain_id: string
              depth: number
              seq: number
            }>`
              SELECT t.presence_json, s.chain_id, s.depth,
                coalesce((SELECT seq FROM versions original WHERE original.id=v.source_version_id AND v.fork_id IS NOT NULL),v.seq) AS seq
              FROM versions v JOIN version_texts t ON t.version_seq=v.seq JOIN slots s ON s.id=v.slot_id WHERE v.id=${sourceVersionId}`
            const effectivePresence = rangedPresence(
              parsePresence(presence!.presence_json),
              yield* readPresenceRanges(sql, added.forkId),
              presence!.chain_id,
              presence!.depth,
              presence!.seq
            )
            yield* sql`UPDATE version_records SET rollout_id = ${rolloutId},
                cast_json = (SELECT cast_json FROM version_records WHERE id = ${sourceVersionId}),
                presence_json = ${presenceJson(effectivePresence)}, updated_at = ${now}
              WHERE id = ${added.version.id}`
          } else {
            yield* sql`UPDATE version_records SET rollout_id = ${rolloutId}, updated_at = ${now}
              WHERE id = ${added.version.id}`
          }

          // Copy effective `image_exclude` overrides for surviving attachments so kept illustrations
          // remain excluded from future LLM context on the new swipe.
          const survivingExcluded = yield* sql<{ readonly media_id: string }>`
            SELECT DISTINCT va.media_id
            FROM version_attachments va
            JOIN versions src ON src.id = ${sourceVersionId}
            WHERE va.version_id = ${added.version.id} AND va.kind <> 'file'
              AND ${imageExcludedIn(sql, added.forkId, `(${originalSql("src")})`, "va.media_id")}`
          if (survivingExcluded.length > 0) {
            const [targetOrig] = yield* sql<{ readonly orig: string }>`
              SELECT ${sql.literal(originalSql("v"))} AS orig FROM versions v WHERE v.id = ${added.version.id}`
            const newOrigId = targetOrig?.orig ?? added.version.id
            for (const { media_id } of survivingExcluded) {
              yield* writeOverride(
                sql,
                { id: added.forkId, chatId: added.chatId },
                {
                  kind: "image_exclude",
                  targetId: imageTarget(newOrigId, media_id),
                  slotId: source.slot_id,
                  valueId: null,
                  flag: 1
                }
              )
            }
          }

          // Clone kept sibling sidecar child rollouts onto `rolloutId` (without duplicating `llm_requests`
          // so cost isn't double-counted), preserving Inspector, Transcript, handoffs & subsequent SplitSwipes.
          const sidecarRemap = new Map<string, string>()
          const keepScIds = [...new Set(keepSidecarRolloutIds ?? [])]
          if (keepScIds.length > 0) {
            const keptScRows = yield* sql<{ readonly id: string }>`
              SELECT id FROM rollouts
              WHERE spawned_by_rollout_id = ${source.rollout_id} AND role = 'sidecar'
                AND id IN ${sql.in(keepScIds)}
              ORDER BY created_at ASC, id ASC`
            for (const sc of keptScRows) {
              const checkpoint = resumed?.backgrounds?.find((b) => b.sourceId === sc.id)
              const clonedScId = checkpoint?.rolloutId ?? uuidv7()
              sidecarRemap.set(sc.id, clonedScId)
              yield* sql`INSERT INTO rollouts (
                  id, chat_id, kind, status, slot_id, leaf_slot_id, parent_rollout_id,
                  spawned_by_rollout_id, spawned_by_call_id, agent_handle,
                  role, connection_id, model_id, request_class, context_issues_json,
                  history_start_slot_id, history_start_depth, history_depth,
                  fork_id, step_count, mode, created_at, started_at, updated_at, completed_at
                )
                SELECT ${clonedScId}, chat_id, kind, status, ${source.slot_id}, leaf_slot_id, id,
                  ${rolloutId}, ${`sidecar:${clonedScId}`}, agent_handle,
                  role, connection_id, model_id, request_class, context_issues_json,
                  history_start_slot_id, history_start_depth, history_depth,
                  ${added.forkId}, step_count, mode, created_at, started_at, ${now}, completed_at
                FROM rollouts WHERE id = ${sc.id}`
              yield* cloneRolloutPayload(sql, {
                sourceRolloutId: sc.id,
                targetRolloutId: clonedScId,
                ...(checkpoint ? { transcriptOverride: checkpoint.transcript, deferSnapshot: true } : {}),
                mutateSnapshot: (snap) =>
                  snap.sidecar !== null && typeof snap.sidecar === "object" && !Array.isArray(snap.sidecar)
                    ? {
                        ...snap,
                        sidecar: { ...(snap.sidecar as Record<string, unknown>), versionId: added.version.id }
                      }
                    : snap
              })
              if (resumed)
                yield* sql`INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
                  SELECT ${clonedScId}, tool_call_id, result_json, is_error, ${now} FROM rollout_receipts
                  WHERE rollout_id = ${sc.id}`
              yield* cloneScripts(sql, {
                sourceRolloutId: sc.id,
                targetRolloutId: clonedScId,
                keep: () => true,
                receipts: resumed !== undefined
              })
              yield* sql`INSERT OR IGNORE INTO rollout_media (rollout_id, media_id, owner_user_id, created_at, replay_only)
                SELECT ${clonedScId}, media_id, owner_user_id, created_at, replay_only
                FROM rollout_media WHERE rollout_id = ${sc.id}`
            }
          }
          // The kept stages' run records and briefs: what this swipe drops or writes again leaves
          // its own behind, so an unselected attempt is never replayed as this version's.
          const droppedStageIds = new Set(dropStageIds ?? [])
          yield* carryStageRecords(sql, {
            sourceVersionId,
            targetVersionId: added.version.id,
            rolloutOf: (id) => (id === source.rollout_id ? rolloutId : sidecarRemap.get(id)),
            keeps: (id) => !droppedStageIds.has(id),
            now
          })

          // Copy active causal state events attached to the source version EXCEPT those produced by
          // dropped stages (blocking or background child rollouts). Never copy llm_requests rows!
          const dropped = new Set([
            ...dropCallIds.map((id) => effectRef(source.rollout_id, id)),
            ...droppedScripts.receipts.map((call) => effectRef(call.rolloutId, call.receiptId)),
            ...(dropOriginRefs ?? [])
          ])
          const prefixes = [...(dropOriginPrefixes ?? []), ...droppedScripts.subagents.map((id) => `${id}:`)]
          const sourcePrefix = `${source.rollout_id}:`
          yield* copyStateEvents({
            sourceRolloutId: source.rollout_id,
            sourceVersionId,
            targetRolloutId: rolloutId,
            targetVersionId: added.version.id,
            chatId: added.chatId,
            slotId: source.slot_id,
            forkId: added.forkId,
            now,
            keep: (originRef) => {
              if (!originRef) return true
              if (dropped.has(originRef)) return false
              for (const p of prefixes) {
                if (originRef.startsWith(p) || `${originRef}:` === p) return false
              }
              return true
            },
            remapOriginRef: (originRef) => {
              if (!originRef) return originRef
              if (originRef.startsWith(sourcePrefix)) return `${rolloutId}:${originRef.slice(sourcePrefix.length)}`
              if (originRef === source.rollout_id) return rolloutId
              for (const [oldSc, newSc] of sidecarRemap) {
                const scPrefix = `${oldSc}:`
                if (originRef.startsWith(scPrefix)) return `${newSc}:${originRef.slice(scPrefix.length)}`
                if (originRef === oldSc) return newSc
              }
              return originRef
            }
          })
          if (resumed) {
            for (const id of resumed.keptCalls)
              yield* sql`INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
                SELECT ${rolloutId}, tool_call_id, result_json, is_error, ${now} FROM rollout_receipts
                WHERE rollout_id = ${source.rollout_id} AND tool_call_id = ${id}`
          }
          // The kept stages' scripts, each whole; a dropped stage's stay with the version it leaves.
          const droppedCalls = new Set(dropCallIds)
          yield* cloneScripts(sql, {
            sourceRolloutId: source.rollout_id,
            targetRolloutId: rolloutId,
            keep: (id) => !droppedCalls.has(id),
            receipts: resumed !== undefined
          })
          if (resumed) {
            if (resumed.cut !== null)
              yield* sql`INSERT INTO rollout_branches ${sql.insert({
                rollout_id: rolloutId,
                branch_no: 1,
                fork_index: (JSON.parse(prepTranscript) as Array<unknown>).length,
                reason: resumed.reason ?? "resume",
                messages_json: resumed.cut,
                created_at: now
              })}`
            yield* sql`UPDATE rollouts SET contract_outcome = NULL, contract_nudges = NULL WHERE id = ${source.rollout_id}`
          }
          return { ...added, sidecarRolloutIds: Object.fromEntries(sidecarRemap) }
        }).pipe(transaction(sql, "PrepareSplitSwipe"))
    } satisfies Partial<Handlers>
  })
