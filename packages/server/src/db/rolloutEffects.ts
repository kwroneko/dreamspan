import {
  backgroundHeldBy,
  backgroundKey,
  MAX_LOCAL_BACKGROUNDS,
  promoteBackgroundMedia,
  readBackgroundHolds
} from "./backgroundMedia.ts"
import { nextReceiptTime, pendingOperationReceipt, recoveredOperationText } from "./operationReceipts.ts"
import { insertRolloutPayload, sqlSnapshotMeta, updateRolloutSnapshot } from "./rolloutPayloadCodec.ts"
// A rollout's chat-state effects (spec/AGENTIC.md §4.3): a tool call's notes and state events,
// attached to the version being generated so they hold only while it's shown (a swipe reverses
// them), written with the call's receipt in one transaction. A call already receipted writes
// nothing again and answers with what it answered the first time: a resume re-runs it harmlessly.
import type { ChatId, EntityId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { parsePresence, presenceOf } from "@dreamspan/shared/knowledge.ts"
import { NOTE_SCHEMA_VERSION } from "@dreamspan/shared/docs/note.ts"
import type { Doc } from "@dreamspan/shared/library.ts"
import { type FoldableEvent, foldState, type StoredStateEventData } from "@dreamspan/shared/state.ts"

type EventData = typeof StoredStateEventData.Type
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { LibrarySteps } from "./editorWrites.ts"
import { shownElsewhere } from "./forks.ts"
import { imageTarget, writeOverride } from "./forkState.ts"
import { makeGraphWrites } from "./graphWrites.ts"
import { discardUnheldMedia, mediaHeldBy, mediaPath, rolloutMediaHeldBy } from "./media.ts"
import { checkAgentWrites } from "./noteAudiences.ts"
import { NotFound, StorageError, type WriteOps } from "./ops.ts"
import { presenceJson } from "./participation.ts"
import { putUserSetting } from "./settings.ts"
import { stateEventsThrough, tasksStillMatch } from "./stateRead.ts"
import { withoutPurged } from "./stateRefs.ts"
import { transaction } from "./tx.ts"

const DEFAULT_ROLLOUT_MEDIA_TTL_MS = 24 * 60 * 60 * 1000
const COPIED_FRESH_VERSION_COLS = new Set([
  "seq",
  "id",
  "ordinal",
  "origin",
  "source_version_id",
  "fork_id",
  "authoring_fork_id",
  "created_at",
  "updated_at",
  "rollout_id",
  "changeset_id",
  "usage_json",
  "recorded_generation_json",
  "deleted_at",
  "bin_item_id",
  "purged_at"
])

/** A tool call's effects are told apart by their origin ref: `<rollout>:<tool call>`. */
export const effectRef = (rolloutId: string, toolCallId: string) => `${rolloutId}:${toolCallId}`

/** Where a rollout's state changes go: the version it is writing, and the run's own standing. */
export const rolloutTarget = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, userId: string, rolloutId: string) {
  const [rollout] = yield* sql<{
    readonly chat_id: string
    readonly chat_kind: string
    readonly fork_id: string | null
    readonly version_id: string
    readonly slot_id: string
    readonly status: string
    readonly role: string
  }>`
    SELECT r.chat_id, c.kind AS chat_kind, r.fork_id, v.id AS version_id, v.slot_id, r.status, r.role
    FROM rollouts r JOIN chats c ON c.id = r.chat_id
    -- A subagent's state is its reply's (spec/SUBAGENTS.md §8): attached to the message that
    -- holds the call that started it, which a reply that posts several messages knows
    -- from the child's snapshot; else its newest.
    JOIN versions v ON v.rollout_id = coalesce(r.spawned_by_rollout_id, r.id)
    LEFT JOIN rollout_payloads p ON p.rollout_id = r.id AND r.spawned_by_rollout_id IS NOT NULL
    WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND v.deleted_at IS NULL
    ORDER BY (v.id IS coalesce(
      json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.versionId'),
      json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.sidecar.versionId')
    )) DESC,
      (v.status = 'generating') DESC, v.created_at DESC, v.id DESC LIMIT 1`
  if (!rollout) return yield* new NotFound({ entity: "rollout", id: rolloutId })
  return rollout
})

export const makeRolloutEffectHandlers = (steps: LibrarySteps) => {
  const { sql, drafts } = steps
  const graph = makeGraphWrites(sql, drafts)
  return {
    // Fallback for registered non-read tools whose work is not a single storage write.
    // Atomic built-ins already wrote their receipt and the first result wins here too.
    RecordRolloutEffects: ({ userId, rolloutId, toolCallId, result, isError, effects, completeOperation }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql<{ id: string }>`SELECT r.id FROM rollouts r JOIN chats c ON c.id = r.chat_id
        WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const [prior] = yield* sql<{
          result_json: string
        }>`SELECT result_json FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (prior) {
          const text: unknown = JSON.parse(prior.result_json)
          if (completeOperation && pendingOperationReceipt(text)) {
            yield* sql`UPDATE rollout_receipts SET result_json = ${JSON.stringify(result)}, is_error = ${isError ? 1 : 0}
              WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
            return result
          }
          return typeof text === "string" ? text : recoveredOperationText(text)
        }
        const at = yield* nextReceiptTime(sql, rolloutId)
        yield* sql`INSERT OR IGNORE INTO rollout_receipts ${sql.insert({ rollout_id: rolloutId, tool_call_id: toolCallId, result_json: JSON.stringify(result), is_error: isError ? 1 : 0, created_at: at })}`
        for (const [seq, effect] of (effects ?? []).entries()) {
          yield* sql`INSERT INTO rollout_effects ${sql.insert({
            rollout_id: rolloutId,
            tool_call_id: toolCallId,
            seq,
            kind: effect.kind,
            target_kind: effect.targetKind,
            target_id: effect.targetId,
            title: effect.title,
            undo_json: effect.undo === null ? null : JSON.stringify(effect.undo),
            created_at: at
          })}`
        }
        const [row] = yield* sql<{
          result_json: string
        }>`SELECT result_json FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        return JSON.parse(row!.result_json) as string
      }).pipe(transaction(sql, "RecordRolloutEffects")),
    ApplyRolloutEffect: ({ userId, rolloutId, toolCallId, events, notes, result, expectedTasks, noteAgent }) =>
      Effect.gen(function* () {
        const rollout = yield* rolloutTarget(sql, userId, rolloutId)
        const [receipt] = yield* sql<{ readonly result_json: string }>`
          SELECT result_json FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (receipt) return { result: JSON.parse(receipt.result_json) as string, replayed: true }
        if (rollout.status !== "running" && rollout.status !== "created")
          return yield* new NotFound({ entity: "running rollout", id: rolloutId })
        const ref = effectRef(rolloutId, toolCallId)
        if (
          expectedTasks !== undefined &&
          !(yield* tasksStillMatch(
            sql,
            rollout.chat_id as ChatId,
            rollout.slot_id as SlotId,
            rollout.fork_id,
            expectedTasks
          ))
        )
          return yield* new StorageError({
            reason: "constraint",
            operation: "WorkshopTasks",
            message: "The task list changed. Read it again before editing."
          })
        // Who receives a note is the user's to say (spec/NOTE-AUDIENCES.md §4).
        if (events.some((event) => event.key === "note.audience"))
          return yield* new StorageError({
            reason: "constraint",
            operation: "NoteAudience",
            message: "Only the user chooses who receives a note."
          })
        yield* checkAgentWrites(
          sql,
          { chatId: rollout.chat_id, slotId: rollout.slot_id, forkId: rollout.fork_id },
          noteAgent,
          [
            ...(notes ?? []).flatMap((write) =>
              "revise" in write ? [{ note: write.revise.note as string, switched: false }] : []
            ),
            ...events.flatMap((event) =>
              event.key === "note.activate" || event.key === "note.deactivate"
                ? [{ note: event.value.note as string, switched: true }]
                : event.key === "note.binding"
                  ? [{ note: event.value.note as string, switched: false }]
                  : []
            )
          ]
        )
        const written: Array<EventData> = []
        for (const write of notes ?? []) {
          if ("create" in write) {
            const doc: Doc = { ...write.create, owner: { chat: rollout.chat_id } }
            yield* steps.checkReferences(userId, doc)
            const note = yield* steps.createUpstream({
              userId,
              kind: "note",
              label: String(doc["title"] ?? "").slice(0, 200) || "Note",
              subtitle: "",
              doc: steps.encode(doc),
              schemaVersion: NOTE_SCHEMA_VERSION,
              origin: "generation",
              originRef: ref,
              sourcePath: null,
              sourceHash: null
            })
            written.push({ key: "note.activate", value: { note: note.entity_id as EntityId } })
          } else {
            const { note, parent, doc } = write.revise
            // The note must be the user's, and the parent one of its revisions.
            const [row] = yield* sql<{ readonly schema_version: number }>`
              SELECT r.schema_version FROM entity_revisions r JOIN entities e ON e.id = r.entity_id
              WHERE r.id = ${parent} AND e.id = ${note} AND e.kind = 'note'
                AND e.owner_user_id = ${userId} AND e.deleted_at IS NULL`
            if (!row) return yield* new NotFound({ entity: "note", id: note })
            yield* steps.checkReferences(userId, doc)
            const revision = yield* steps.insertRevision({
              entityId: note,
              schemaVersion: row.schema_version,
              doc: steps.encode(doc),
              parents: [parent],
              origin: "generation",
              originRef: ref,
              message: "Changed by the agent"
            })
            written.push({ key: "note.binding", value: { note, revision: revision as never } })
          }
        }
        for (const data of [...written, ...events]) {
          if (data.key === "chat.background" && data.value.mode === "image") {
            const { mediaId, name, description } = data.value
            const global = yield* readBackgroundHolds(sql, userId)
            const [split] = yield* sql<{
              id: string
            }>`SELECT id FROM forks WHERE id = ${rollout.fork_id} AND split_chat = 1`
            const targetChat = split?.id ?? rollout.chat_id
            const local = yield* readBackgroundHolds(sql, userId, targetChat)
            const inGlobal = global.some((entry) => entry.mediaId === mediaId)
            const inLocal = local.some((entry) => entry.mediaId === mediaId)
            if (!inGlobal && !inLocal) {
              // Allow newly generated / rollout-held / owned inline images and register into the chat-local gallery.
              const [owned] = yield* sql<{ id: string }>`
                SELECT m.id FROM media_assets m
                WHERE m.id = ${mediaId}
                  AND m.mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
                  AND (${mediaHeldBy(sql, "m.id", userId)} OR ${rolloutMediaHeldBy(sql, "m.id", userId)})`
              if (!owned) return yield* new NotFound({ entity: "background", id: mediaId })
              if (local.length >= MAX_LOCAL_BACKGROUNDS) {
                return yield* new NotFound({ entity: "background gallery room", id: mediaId })
              }
              const createdRef = yield* sql<{ media_id: string }>`
                INSERT INTO media_refs ${sql.insert({ media_id: mediaId, owner_user_id: userId })}
                ON CONFLICT DO NOTHING RETURNING media_id`
              yield* putUserSetting(sql, userId, backgroundKey(targetChat), [
                {
                  mediaId,
                  name,
                  ...(description?.trim() ? { description: description.trim() } : {}),
                  addedAt: Date.now(),
                  galleryOnly: createdRef.length > 0
                },
                ...local
              ])
            } else if (inLocal && description?.trim()) {
              const updated = local.map((entry) =>
                entry.mediaId === mediaId && !entry.description ? { ...entry, description: description.trim() } : entry
              )
              yield* putUserSetting(sql, userId, backgroundKey(targetChat), updated)
            }
          }
          if (data.key === "chat.asset") {
            const { mediaId } = data.value
            const [owned] = yield* sql<{ id: string }>`
              SELECT m.id FROM media_assets m
              WHERE m.id = ${mediaId}
                AND m.mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
                AND (${mediaHeldBy(sql, "m.id", userId)} OR ${rolloutMediaHeldBy(sql, "m.id", userId)} OR ${backgroundHeldBy(sql, "m.id", userId)})`
            if (!owned) return yield* new NotFound({ entity: "media", id: mediaId })
            yield* sql`INSERT INTO media_refs ${sql.insert({ media_id: mediaId, owner_user_id: userId })} ON CONFLICT DO NOTHING`
            yield* promoteBackgroundMedia(sql, userId, mediaId)
          }
          yield* graph.insertStateEvent(
            userId,
            rollout.chat_id,
            rollout.slot_id,
            rollout.version_id,
            null,
            data,
            rollout.fork_id,
            { origin: "rollout", ref }
          )
        }
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: toolCallId,
          result_json: JSON.stringify(result),
          created_at: Date.now()
        })}`
        return { result, replayed: false }
      }).pipe(transaction(sql, "ApplyRolloutEffect")),
    DeclareRolloutPresence: ({ userId, rolloutId, toolCallId, present }) =>
      Effect.gen(function* () {
        const [rollout] = yield* sql<{
          readonly chat_id: string
          readonly fork_id: string | null
          readonly leaf_slot_id: string | null
          readonly version_id: string
          readonly slot_id: string
          readonly status: string
          readonly speaker: string | null
          readonly cast_json: string | null
          readonly presence_json: string | null
        }>`
          SELECT r.chat_id, r.fork_id, r.leaf_slot_id, v.id AS version_id, v.slot_id, r.status,
            v.speaker_entity_id AS speaker, v.cast_json, v.presence_json
          FROM rollouts r JOIN chats c ON c.id = r.chat_id JOIN version_records v ON v.rollout_id = r.id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND v.deleted_at IS NULL
          ORDER BY (v.status = 'generating') DESC, v.created_at DESC, v.id DESC LIMIT 1`
        if (!rollout) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const [receipt] = yield* sql<{ readonly result_json: string }>`
          SELECT result_json FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (receipt) return { left: [], back: [], replayed: true }
        if (rollout.status !== "running" && rollout.status !== "created")
          return yield* new NotFound({ entity: "running rollout", id: rolloutId })
        // The cast the message was assembled with: nobody else can be said to be there.
        const cast = rollout.cast_json === null ? [] : (JSON.parse(rollout.cast_json) as ReadonlyArray<string>)
        const stranger = present.find((id) => !cast.includes(id))
        if (stranger !== undefined) return yield* new NotFound({ entity: "cast member", id: stranger })
        // The state the message was assembled from (its parent), in its fork.
        const state = foldState(
          yield* withoutPurged(
            sql,
            (yield* stateEventsThrough(
              sql,
              rollout.chat_id as ChatId,
              rollout.leaf_slot_id as SlotId | null,
              rollout.fork_id
            )).map((e) => ({
              scope: e.scope,
              data: { key: e.key, value: JSON.parse(e.value_json) }
            })) as Array<FoldableEvent>
          )
        )
        // Where this run's earlier calls left each character (`set_presence` before the send):
        // what the next message would start from if nothing were said here.
        const own = yield* sql<{ readonly value_json: string }>`
          SELECT value_json FROM state_events
          WHERE version_id = ${rollout.version_id} AND key = 'away.set' AND superseded_by_changeset IS NULL
          ORDER BY seq`
        const standing = new Set<string>(state.away)
        for (const row of own) {
          const value = JSON.parse(row.value_json) as { readonly entity: string; readonly away: boolean }
          if (value.away) standing.add(value.entity)
          else standing.delete(value.entity)
        }
        const recorded = parsePresence(rollout.presence_json)
        const wasAway = new Set<string>(recorded?.away ?? [])
        const said = new Set<string>(present)
        // Said: the characters the model speaks for. A narrator is never in or out of the scene,
        // a card the user plays stays as the message recorded it, and the speaker is there for
        // its own message.
        const narrator = (id: string) => state.roles[id] === "narrator"
        const awayNow = (id: string) =>
          narrator(id) || id === rollout.speaker
            ? false
            : state.playedByMe.includes(id)
              ? wasAway.has(id)
              : !said.has(id)
        const next = presenceOf({ away: cast.filter(awayNow), roles: state.roles }, cast)
        if (presenceJson(next) !== presenceJson(recorded))
          yield* sql`UPDATE version_records SET presence_json = ${presenceJson(next)} WHERE id = ${rollout.version_id}`
        const ref = effectRef(rolloutId, toolCallId)
        const left: Array<EntityId> = []
        const back: Array<EntityId> = []
        for (const id of cast) {
          if (narrator(id) || (state.playedByMe.includes(id) && id !== rollout.speaker)) continue
          const after = awayNow(id)
          if (standing.has(id) === after) continue
          ;(after ? left : back).push(id as EntityId)
          yield* graph.insertStateEvent(
            userId,
            rollout.chat_id,
            rollout.slot_id,
            rollout.version_id,
            null,
            { key: "away.set", value: { entity: id as EntityId, away: after } },
            rollout.fork_id,
            { origin: "rollout", ref }
          )
        }
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: toolCallId,
          result_json: JSON.stringify("Sent."),
          created_at: Date.now()
        })}`
        return { left, back, replayed: false }
      }).pipe(transaction(sql, "DeclareRolloutPresence")),

    RecordRolloutMedia: ({ userId, rolloutId, sha256, mime, byteSize, width, height, generation, replayOnly }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql<{ id: string }>`
          SELECT r.id FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const now = Date.now()
        yield* sql`INSERT INTO media_assets ${sql.insert({
          id: uuidv7(),
          sha256,
          mime,
          width,
          height,
          byte_size: byteSize,
          path: mediaPath(sha256),
          created_at: now
        })} ON CONFLICT (sha256) DO NOTHING`
        if (mime !== "application/octet-stream") {
          yield* sql`UPDATE media_assets SET mime = ${mime}, width = ${width}, height = ${height}
            WHERE sha256 = ${sha256} AND mime = 'application/octet-stream'`
        }
        const [row] = yield* sql<{ id: string }>`SELECT id FROM media_assets WHERE sha256 = ${sha256}`
        const mediaId = row!.id
        yield* sql`INSERT INTO rollout_media ${sql.insert({
          rollout_id: rolloutId,
          media_id: mediaId,
          owner_user_id: userId,
          created_at: now,
          replay_only: replayOnly ? 1 : 0
        })} ON CONFLICT (rollout_id, media_id) DO UPDATE SET replay_only = 0, created_at = excluded.created_at
          WHERE rollout_media.replay_only = 1 AND excluded.replay_only = 0`
        if (generation) {
          yield* sql`INSERT INTO media_generations ${sql.insert({
            owner_user_id: userId,
            media_id: mediaId,
            generation_json: JSON.stringify(generation),
            created_at: now
          })} ON CONFLICT (owner_user_id, media_id) DO UPDATE SET generation_json = excluded.generation_json, created_at = excluded.created_at`
        }
        return { mediaId }
      }).pipe(transaction(sql, "RecordRolloutMedia")),

    PruneRolloutMedia: ({ olderThanMs }) =>
      Effect.gen(function* () {
        const cutoff = Date.now() - (olderThanMs ?? DEFAULT_ROLLOUT_MEDIA_TTL_MS)
        const gone = yield* sql<{ media_id: string }>`
          DELETE FROM rollout_media
          WHERE created_at <= ${cutoff}
            AND EXISTS (
              SELECT 1 FROM rollouts r
              WHERE r.id = rollout_media.rollout_id
                AND r.status NOT IN ('created', 'running')
            )
          RETURNING media_id`
        const mediaIds = [...new Set(gone.map((r) => r.media_id))]
        for (const mediaId of mediaIds) {
          yield* discardUnheldMedia(sql, mediaId)
        }
        return gone.length
      }).pipe(transaction(sql, "PruneRolloutMedia")),

    AttachRolloutImage: ({ userId, rolloutId, toolCallId, mediaId, altText, excludeFromContext, result }) =>
      Effect.gen(function* () {
        const [rollout] = yield* sql<{
          readonly chat_id: string
          readonly fork_id: string | null
          readonly version_id: string
          readonly slot_id: string
          readonly original_version_id: string
          readonly status: string
        }>`
          SELECT r.chat_id, r.fork_id, v.id AS version_id, v.slot_id,
            coalesce(CASE WHEN v.fork_id IS NOT NULL THEN v.source_version_id END, v.id) AS original_version_id,
            r.status
          FROM rollouts r JOIN chats c ON c.id = r.chat_id
          JOIN versions v ON v.rollout_id = coalesce(r.spawned_by_rollout_id, r.id)
          LEFT JOIN rollout_payloads p ON p.rollout_id = r.id AND r.spawned_by_rollout_id IS NOT NULL
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND v.deleted_at IS NULL
          ORDER BY (v.id IS coalesce(
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.subagent.versionId'),
            json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.sidecar.versionId')
          )) DESC,
            (v.status = 'generating') DESC, v.created_at DESC, v.id DESC LIMIT 1`
        if (!rollout) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const [receipt] = yield* sql<{ readonly result_json: string }>`
          SELECT result_json FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (receipt) {
          return {
            result: JSON.parse(receipt.result_json) as string,
            replayed: true,
            versionId: rollout.version_id as VersionId
          }
        }
        if (rollout.status !== "running" && rollout.status !== "created")
          return yield* new NotFound({ entity: "running rollout", id: rolloutId })
        const [media] = yield* sql<{ id: string }>`
          SELECT m.id FROM media_assets m
          WHERE m.id = ${mediaId}
            AND m.mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
            AND (${mediaHeldBy(sql, "m.id", userId)} OR ${rolloutMediaHeldBy(sql, "m.id", userId)} OR ${backgroundHeldBy(sql, "m.id", userId)})`
        if (!media) return yield* new NotFound({ entity: "media", id: mediaId })

        yield* sql`INSERT INTO media_refs ${sql.insert({ media_id: mediaId, owner_user_id: userId })} ON CONFLICT DO NOTHING`
        yield* promoteBackgroundMedia(sql, userId, mediaId)

        const forkId =
          rollout.fork_id ??
          (yield* sql<{
            current_fork_id: string
          }>`SELECT current_fork_id FROM chats WHERE id = ${rollout.chat_id}`)[0]?.current_fork_id ??
          null

        let targetVersionId = rollout.version_id
        if (
          forkId &&
          (yield* shownElsewhere(
            sql,
            rollout.chat_id,
            forkId,
            rollout.slot_id,
            rollout.original_version_id,
            rollout.version_id
          ))
        ) {
          // Fork-copy the shared version so attaching an image on this fork does not leak into sibling forks.
          const at = Date.now()
          const copy = uuidv7()
          const columns = (yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('version_records')`)
            .map((c) => c.name)
            .filter((name) => !COPIED_FRESH_VERSION_COLS.has(name))
          yield* sql.unsafe(
            `INSERT INTO version_records (id, ordinal, origin, source_version_id, fork_id, authoring_fork_id, created_at, updated_at,
               ${columns.join(", ")})
             SELECT ?, (SELECT max(ordinal) + 1 FROM versions WHERE slot_id = v.slot_id), 'edited', ?, ?, ?, ?, ?,
               ${columns.map((c) => `v.${c}`).join(", ")}
             FROM version_records v WHERE v.id = ?`,
            [copy, rollout.original_version_id, forkId, forkId, at, at, rollout.version_id]
          )
          yield* sql`INSERT INTO version_attachments (version_id, ordinal, media_id, kind, alt_text, name, path)
            SELECT ${copy}, ordinal, media_id, kind, alt_text, name, path FROM version_attachments WHERE version_id = ${rollout.version_id}`
          yield* writeOverride(
            sql,
            { id: forkId, chatId: rollout.chat_id },
            {
              kind: "replace",
              targetId: rollout.original_version_id,
              slotId: rollout.slot_id,
              valueId: copy,
              flag: null
            }
          )
          targetVersionId = copy
        }

        const [existing] = yield* sql<{ ordinal: number }>`
          SELECT ordinal FROM version_attachments WHERE version_id = ${targetVersionId} AND media_id = ${mediaId} LIMIT 1`
        if (!existing) {
          const [maxRow] = yield* sql<{ next: number }>`
            SELECT coalesce(max(ordinal), -1) + 1 AS next FROM version_attachments WHERE version_id = ${targetVersionId}`
          yield* sql`INSERT INTO version_attachments (version_id, ordinal, media_id, kind, alt_text, name, path)
            VALUES (${targetVersionId}, ${maxRow!.next}, ${mediaId}, 'image', ${altText ?? null}, NULL, NULL)`
        }
        if (excludeFromContext !== false && forkId) {
          yield* writeOverride(
            sql,
            { id: forkId, chatId: rollout.chat_id },
            {
              kind: "image_exclude",
              targetId: imageTarget(rollout.original_version_id, mediaId),
              slotId: rollout.slot_id,
              valueId: null,
              flag: 1
            }
          )
        }
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: toolCallId,
          result_json: JSON.stringify(result),
          created_at: Date.now()
        })}`
        return { result, replayed: false, versionId: targetVersionId as VersionId }
      }).pipe(transaction(sql, "AttachRolloutImage")),

    StartSidecarRollout: ({
      resume,
      userId,
      parentRolloutId,
      rolloutId,
      connectionId,
      modelId,
      snapshot,
      mode,
      forkId,
      versionId,
      stageId
    }) =>
      Effect.gen(function* () {
        const [ownedModel] = yield* sql<{ id: string }>`
          SELECT m.id FROM models m JOIN connections c ON c.id = m.connection_id
          WHERE m.id = ${modelId} AND c.id = ${connectionId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!ownedModel) return yield* new NotFound({ entity: "model", id: modelId })
        const [parent] = yield* sql<{
          readonly chat_id: string
          readonly kind: string
          readonly slot_id: string | null
          readonly leaf_slot_id: string | null
          readonly fork_id: string | null
          readonly version_id: string
        }>`
          SELECT r.chat_id, r.kind, r.slot_id, r.leaf_slot_id, r.fork_id, v.id AS version_id
          FROM rollouts r JOIN chats c ON c.id = r.chat_id
          JOIN versions v ON v.rollout_id = r.id
          WHERE r.id = ${parentRolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND v.deleted_at IS NULL
            AND (${versionId ?? null} IS NULL OR v.id = ${versionId ?? null})
          ORDER BY v.created_at DESC, v.id DESC LIMIT 1`
        if (!parent) return yield* new NotFound({ entity: "rollout", id: parentRolloutId })
        let effectiveFork = parent.fork_id
        if (forkId !== undefined) {
          if (forkId !== null) {
            const [forkRow] = yield* sql<{ id: string }>`
              SELECT id FROM forks WHERE id = ${forkId} AND chat_id = ${parent.chat_id} AND deleted_at IS NULL`
            if (!forkRow) return yield* new NotFound({ entity: "fork", id: forkId })
          }
          effectiveFork = forkId
        }
        const now = Date.now()
        const handle = stageId?.trim() || "sidecar"
        if (resume) {
          const [claimed] = yield* sql`UPDATE rollouts SET status = 'running', error = NULL,
              connection_id = ${connectionId}, model_id = ${modelId}, started_at = ${now}, updated_at = ${now},
              completed_at = NULL
            WHERE id = ${rolloutId} AND spawned_by_rollout_id = ${parentRolloutId} AND role = 'sidecar'
              AND agent_handle = ${handle} AND parent_rollout_id IS NOT NULL
              AND status IN ('failed', 'stopped', 'interrupted') RETURNING id`
          if (!claimed) return yield* new NotFound({ entity: "background checkpoint", id: rolloutId })
          yield* updateRolloutSnapshot(sql, rolloutId, snapshot)
          return { rolloutId, versionId: parent.version_id as VersionId }
        }
        yield* sql`INSERT INTO rollouts (
          id, chat_id, kind, status, slot_id, leaf_slot_id, parent_rollout_id,
          spawned_by_rollout_id, spawned_by_call_id, agent_handle,
          role, connection_id, model_id, request_class, context_issues_json,
          history_start_slot_id, history_start_depth, history_depth,
          fork_id, step_count, mode, created_at, started_at, updated_at
        ) VALUES (
          ${rolloutId}, ${parent.chat_id}, ${parent.kind}, 'running', ${parent.slot_id}, ${parent.leaf_slot_id}, NULL,
          ${parentRolloutId}, ${`sidecar:${rolloutId}`}, ${handle},
          'sidecar', ${connectionId}, ${modelId}, 'background', '[]',
          NULL, NULL, NULL,
          ${effectiveFork}, 0, ${mode}, ${now}, ${now}, ${now}
        )`
        yield* insertRolloutPayload(sql, { rolloutId, snapshot, transcript: "[]" })
        return { rolloutId, versionId: parent.version_id as VersionId }
      }).pipe(transaction(sql, "StartSidecarRollout"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
}
