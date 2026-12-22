import { commitPendingChat } from "./pendingChats.ts"
import { makeExternalMediaWriteHandlers } from "./externalMedia.ts"
import { makeSavedMediaWriteHandlers } from "./savedMedia.ts"
import { makeCustomCssWriteHandlers } from "./customCssFiles.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { putUserSetting, writeSetting } from "./settings.ts"
import { nextSeq, eventApplies } from "./forkState.ts"
// Generation's writes: rollouts and the user's defaults (ARCHITECTURE §15).
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { forkThrough } from "./forks.ts"
import {
  countTranscriptStageSteps,
  hydratePayloadValue,
  insertRolloutPayload,
  updateSentContextValue
} from "./rolloutPayloadCodec.ts"
import {
  DEFAULT_JUDGE,
  JUDGE_ENDINGS,
  DEFAULT_LCM,
  DEFAULT_JAVASCRIPT,
  DEFAULT_THINKING,
  DEFAULT_MODEL,
  DEFAULT_SPLIT_MODE,
  DEFAULT_PREP_MODEL,
  DEFAULT_PREP_POST_SYNC,
  DEFAULT_POST_SYNC_MODEL,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_SIDECAR_MODEL,
  DEFAULT_SIDECAR_TIMING,
  DEFAULT_PERSONA,
  DEFAULT_PRESET,
  DEFAULT_WORKFLOW,
  GLOBAL_REGEX,
  isValidWorkflowRef,
  ownedModel,
  ownedPreset,
  ownedPersona,
  readDefaults
} from "./generationSettings.ts"
import { makeDisplayPrefsWriteHandlers } from "./displayPrefs.ts"
import { makeSourcePrefsWriteHandlers } from "./sourcePrefs.ts"
import { makeTokenCountingWriteHandlers } from "./tokenCounting.ts"
import type { WriteOps } from "./ops.ts"
import { LcmSettingsInvalid } from "@dreamspan/shared/lcm.ts"
import { orderProblem } from "./lcmEnableWrites.ts"
import { reconcileEveryRun } from "./scriptJournal.ts"
import { transaction } from "./tx.ts"
import { commitStageRun } from "./thinkingPreservation.ts"
import { authorizeAutoRequest, refuseBrokenTurn } from "./autoGuard.ts"

export const makeGenerationWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const ownedRollout = (userId: UserId, rolloutId: string) =>
    sql<{ role: string }>`SELECT r.role FROM rollouts r JOIN chats c ON c.id = r.chat_id
      WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId}`.pipe(
      Effect.flatMap(([row]) =>
        row ? Effect.succeed(row.role) : Effect.fail(new NotFound({ entity: "rollout", id: rolloutId }))
      )
    )

  /** `var.set` events of a version, after its slot's others, recorded by a rollout. */
  const setVariables = (
    chatId: string,
    slotId: string,
    versionId: string,
    variables: ReadonlyArray<{ readonly name: string; readonly value: string | number | null }>,
    rolloutId: string,
    now: number
  ) =>
    Effect.gen(function* () {
      if (variables.length === 0) return
      const [next] = yield* sql<{ n: number }>`
        SELECT coalesce(max(seq), -1) + 1 AS n FROM state_events WHERE chat_id = ${chatId} AND slot_id = ${slotId}`
      const [rollout] = yield* sql<{ fork_id: string | null }>`SELECT fork_id FROM rollouts WHERE id = ${rolloutId}`
      const forkSeq = yield* nextSeq(sql, chatId)
      yield* Effect.forEach(
        variables,
        ({ name, value }, i) =>
          sql`INSERT INTO state_events ${sql.insert({
            id: uuidv7(),
            chat_id: chatId,
            slot_id: slotId,
            version_id: versionId,
            seq: next!.n + i,
            fork_id: rollout!.fork_id,
            fork_seq: rollout!.fork_id ? forkSeq : null,
            key: "var.set",
            scope: null,
            value_json: JSON.stringify({ name, value }),
            origin: "rollout",
            origin_ref: rolloutId,
            created_at: now
          })}`,
        { discard: true }
      )
    })

  const putSetting = (userId: UserId, key: string, value: unknown) => putUserSetting(sql, userId, key, value)

  const connectionLock = (userId: UserId, model: { connection: string } | null) =>
    Effect.gen(function* () {
      if (!model) return null
      const previous = yield* readDefaults(sql, userId)
      if (previous.model?.connection === model.connection) return null
      const [row] = yield* sql<{
        preset_override_ref_id: string | null
      }>`SELECT preset_override_ref_id FROM connections WHERE id = ${model.connection} AND owner_user_id = ${userId}`
      const ref = row?.preset_override_ref_id
      return ref && (yield* ownedPreset(sql, userId, ref)) ? ref : null
    })

  const handlers = {
    ...(yield* makeDisplayPrefsWriteHandlers),
    ...(yield* makeExternalMediaWriteHandlers),
    ...(yield* makeSavedMediaWriteHandlers),
    ...(yield* makeCustomCssWriteHandlers),
    ...(yield* makeSourcePrefsWriteHandlers),
    ...(yield* makeTokenCountingWriteHandlers),
    AuthorizeAutoRequest: ({ userId, token, configuration }) =>
      authorizeAutoRequest(sql, userId, token, configuration).pipe(transaction(sql, "AuthorizeAutoRequest")),

    StartRollout: ({
      userId,
      chatId,
      slotId,
      versionId,
      rolloutId,
      leafSlotId,
      forkId,
      connectionId,
      modelId,
      snapshot,
      mode,
      issues,
      variables,
      frozenMessages,
      parentRolloutId,
      transcript
    }) => {
      const parsed = JSON.parse(snapshot) as {
        readonly loreTiming?: unknown
        readonly inputs?: {
          readonly type?: unknown
          readonly cards?: ReadonlyArray<{ readonly entity?: unknown }>
          readonly presence?: unknown
          readonly preset?: { readonly ref?: unknown }
        }
        readonly historyStart?: unknown
      }
      const loreTiming =
        parsed?.loreTiming !== undefined && parsed.loreTiming !== null ? JSON.stringify(parsed.loreTiming) : "[]"
      const messageOffset = parsed?.inputs?.type === "continue" ? 1 : 0
      const castEntities = Array.isArray(parsed?.inputs?.cards)
        ? JSON.stringify(
            parsed.inputs.cards.map((card) =>
              card !== null && typeof card === "object" && "entity" in card ? (card.entity ?? null) : null
            )
          )
        : "[]"
      const presence =
        parsed?.inputs?.presence !== undefined && parsed.inputs.presence !== null
          ? JSON.stringify(parsed.inputs.presence)
          : null
      const presetRef = typeof parsed?.inputs?.preset?.ref === "string" ? parsed.inputs.preset.ref : null
      const historyStart =
        parsed?.historyStart !== null && typeof parsed?.historyStart === "object" && !Array.isArray(parsed.historyStart)
          ? (parsed.historyStart as { readonly slotId?: unknown; readonly depth?: unknown })
          : null
      const historyStartSlotId = typeof historyStart?.slotId === "string" ? historyStart.slotId : null
      const historyStartDepth = typeof historyStart?.depth === "number" ? historyStart.depth : null
      const hasHistoryStart = historyStart !== null ? 1 : 0
      return Effect.gen(function* () {
        const [version] = yield* sql<{ status: string; writer: string }>`
          SELECT v.status, v.writer FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          WHERE v.id = ${versionId} AND s.id = ${slotId} AND c.id = ${chatId} AND c.owner_user_id = ${userId}`
        if (!version || version.status !== "generating" || version.writer !== "model") {
          return yield* new NotFound({ entity: "generating version", id: versionId })
        }
        if (!(yield* ownedModel(sql, userId, connectionId, modelId))) {
          return yield* new NotFound({ entity: "model", id: modelId })
        }
        // An Auto turn whose chat or configuration changed after it was admitted: its context was
        // read since, so no request record is made and nothing is sent.
        yield* refuseBrokenTurn(sql, versionId)
        const now = Date.now()
        // A request is a turn: a pending chat is committed before anything records one (its
        // generating version committed it already; this keeps the ledger off pending chats).
        yield* commitPendingChat(sql, chatId, now)
        // The fork it writes in: the one named, else the current one when its path holds the
        // leaf, as a send's does.
        const [chat] = yield* sql<{
          current_fork_id: string | null
          kind: string
        }>`SELECT kind, current_fork_id FROM chats WHERE id = ${chatId}`
        const [named] =
          forkId == null
            ? []
            : yield* sql<{ id: string }>`SELECT id FROM forks WHERE id = ${forkId} AND chat_id = ${chatId}`
        if (forkId != null && named === undefined) return yield* new NotFound({ entity: "fork", id: forkId })
        const fork =
          named ??
          (leafSlotId === null ? null : yield* forkThrough(sql, chatId, leafSlotId, chat?.current_fork_id ?? null))
        const profile = chatKinds.get(chat!.kind)
        if (!profile) return yield* new NotFound({ entity: "chat kind", id: chat!.kind })
        yield* sql`INSERT INTO rollouts ${sql.insert({
          id: rolloutId,
          chat_id: chatId,
          fork_id: fork?.id ?? chat?.current_fork_id ?? null,
          kind: profile.rolloutKind,
          status: "running",
          slot_id: slotId,
          leaf_slot_id: leafSlotId,
          role: "narrator",
          ...(parentRolloutId ? { parent_rollout_id: parentRolloutId } : {}),
          mode: mode ?? null,
          connection_id: connectionId,
          model_id: modelId,
          request_class: "interactive",
          context_issues_json: JSON.stringify(issues),
          created_at: now,
          started_at: now,
          updated_at: now
        })}`
        yield* insertRolloutPayload(sql, {
          rolloutId,
          snapshot,
          ...(transcript ? { transcript } : {})
        })
        yield* sql`INSERT INTO lore_activations (rollout_id, entries_json, message_offset)
          VALUES (${rolloutId}, ${loreTiming}, ${messageOffset})`
        // Pin the cast actually assembled, including an earlier-message swipe and a cast
        // change racing the placeholder's creation. Later undo cannot rewrite this evidence.
        // Who of it was away or narrated, as assembled (spec/CHARACTER-CONTEXT.md §9.1).
        yield* sql`UPDATE version_records SET cast_json = ${castEntities}, presence_json = ${presence}
          WHERE id = ${versionId}`
        // The preset it's written with was last used now (the preset picker's Last used): the ref
        // the snapshot names.
        if (presetRef)
          yield* sql`UPDATE entity_refs SET last_used_at = ${now}
            WHERE id = ${presetRef} AND entity_id IN (SELECT id FROM entities WHERE owner_user_id = ${userId})`
        if (hasHistoryStart)
          yield* sql`UPDATE rollouts SET
            history_start_slot_id = ${historyStartSlotId},
            -- Structural, as the candidate walk reads it (historyStart.ts): in a fork with
            -- insertions the snapshot's depth is the start's display position.
            history_start_depth = coalesce((SELECT depth FROM slots
              WHERE id = ${historyStartSlotId} AND chat_id = ${chatId}),
              ${historyStartDepth}),
            history_depth = (SELECT depth FROM slots WHERE id = ${slotId})
            WHERE id = ${rolloutId}`
        yield* sql`UPDATE versions SET rollout_id = ${rolloutId}, connection_id = ${connectionId},
          model_id = ${modelId}, updated_at = ${now} WHERE id = ${versionId}`
        yield* setVariables(chatId, slotId, versionId, variables, rolloutId, now)
        // A template message keeps what it first drew (frozen_macros, when it had none), and
        // its writes are recorded at its position once: a version with them recorded has them.
        yield* Effect.forEach(
          frozenMessages,
          ({ versionId: id, frozen, variables: writes }) =>
            Effect.gen(function* () {
              const [template] = yield* sql<{ slot_id: string; written: number }>`
                SELECT v.slot_id, EXISTS (SELECT 1 FROM state_events w WHERE w.version_id = v.id
                  AND w.key = 'var.set' AND w.origin = 'rollout' AND ${eventApplies(sql, fork?.id ?? chat?.current_fork_id ?? null, "w")}) AS written
                FROM versions v JOIN slots s ON s.id = v.slot_id
                WHERE v.id = ${id} AND v.macro_mode = 'template' AND s.chat_id = ${chatId}`
              if (!template) return
              yield* sql`UPDATE version_records SET frozen_macros = ${JSON.stringify(frozen)}
                WHERE id = ${id} AND frozen_macros IS NULL`
              if (template.written === 0) yield* setVariables(chatId, template.slot_id, id, writes, rolloutId, now)
            }),
          { discard: true }
        )
      }).pipe(transaction(sql, "StartRollout"))
    },

    RecordSentContext: ({ userId, rolloutId, wire, issues, phase, stage, requestId }) =>
      Effect.gen(function* () {
        yield* ownedRollout(userId, rolloutId)
        const mergeTools = (
          prev: Record<string, unknown> | undefined,
          next: Record<string, unknown> | undefined
        ): Record<string, unknown> | undefined => {
          if (!next) return prev
          if (!prev) return next
          return {
            ...prev,
            ...next,
            attempts: {
              ...((prev.attempts as Record<string, unknown> | undefined) ?? {}),
              ...((next.attempts as Record<string, unknown> | undefined) ?? {})
            },
            definitions: {
              ...((prev.definitions as Record<string, unknown> | undefined) ?? {}),
              ...((next.definitions as Record<string, unknown> | undefined) ?? {})
            }
          }
        }
        const isObj = (v: unknown): v is Record<string, unknown> =>
          v !== null && typeof v === "object" && !Array.isArray(v)
        const jsonMergePatch = (target: unknown, patch: unknown): unknown => {
          if (!isObj(patch)) return patch
          const base = isObj(target) ? { ...target } : {}
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete base[k]
            else if (k === "__proto__") {
              Object.defineProperty(base, k, {
                value: jsonMergePatch(Object.getOwnPropertyDescriptor(base, k)?.value, v),
                enumerable: true,
                writable: true,
                configurable: true
              })
            } else base[k] = jsonMergePatch(base[k], v)
          }
          return base
        }
        const effectivePhase = stage?.phase ?? phase
        if (wire !== undefined) {
          const [existingRow] = yield* sql<{
            sent_context_json: string | null
            sent_context_blob: Uint8Array | null
          }>`SELECT sent_context_json, sent_context_blob FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
          const existingObj =
            (yield* hydratePayloadValue<Record<string, unknown>>(
              sql,
              existingRow?.sent_context_json,
              existingRow?.sent_context_blob
            )) ?? {}
          const incoming = JSON.parse(wire) as Record<string, unknown>
          if (stage !== undefined || effectivePhase !== undefined) {
            const existing = existingObj
            const existingPhases = isObj(existing.phases)
              ? { ...(existing.phases as Record<string, Record<string, unknown>>) }
              : {}
            const existingStages = isObj(existing.stages)
              ? { ...(existing.stages as Record<string, Record<string, unknown>>) }
              : {}
            const existingOrder = Array.isArray(existing.stageOrder) ? [...(existing.stageOrder as Array<string>)] : []

            let nextStageEntry: Record<string, unknown> | undefined
            if (stage !== undefined) {
              const prevStage = existingStages[stage.stageId]
              const mergedStageTools = mergeTools(
                prevStage?.toolDeclarations as Record<string, unknown> | undefined,
                incoming.toolDeclarations as Record<string, unknown> | undefined
              )
              const prevStageIds = Array.isArray(prevStage?.requestIds) ? (prevStage.requestIds as Array<string>) : []
              const nextStageIds =
                requestId && !prevStageIds.includes(requestId) ? [...prevStageIds, requestId] : prevStageIds
              nextStageEntry = {
                ...incoming,
                stageId: stage.stageId,
                stageName: stage.stageName,
                stageKind: stage.stageKind,
                ...(stage.phase ? { phase: stage.phase } : {}),
                ...(stage.after !== undefined
                  ? { after: [...stage.after] }
                  : Array.isArray(prevStage?.after)
                    ? { after: prevStage.after }
                    : {}),
                ...(mergedStageTools ? { toolDeclarations: mergedStageTools } : {}),
                ...(nextStageIds.length > 0 ? { requestIds: nextStageIds } : {})
              }
              existingStages[stage.stageId] = nextStageEntry
              if (!existingOrder.includes(stage.stageId)) existingOrder.push(stage.stageId)
            }

            let nextPhaseEntry: Record<string, unknown> | undefined
            if (effectivePhase !== undefined) {
              const prevPhase = existingPhases[effectivePhase]
              const mergedPhaseTools = mergeTools(
                prevPhase?.toolDeclarations as Record<string, unknown> | undefined,
                incoming.toolDeclarations as Record<string, unknown> | undefined
              )
              const prevIds = Array.isArray(prevPhase?.requestIds) ? (prevPhase.requestIds as Array<string>) : []
              const nextIds = requestId && !prevIds.includes(requestId) ? [...prevIds, requestId] : prevIds
              nextPhaseEntry = {
                ...incoming,
                ...(mergedPhaseTools ? { toolDeclarations: mergedPhaseTools } : {}),
                ...(nextIds.length > 0 ? { requestIds: nextIds } : {})
              }
              existingPhases[effectivePhase] = nextPhaseEntry
            }

            const hasStages = Object.keys(existingStages).length > 0
            const hasPhases = Object.keys(existingPhases).length > 0
            const envelope: Record<string, unknown> = {
              ...(hasPhases ? { phases: existingPhases } : {}),
              ...(hasStages ? { stages: existingStages, stageOrder: existingOrder } : {}),
              // How a rerun's stages call their tools (FreezeStageJavaScript): saved before they send anything.
              ...(isObj(existing.javaScript) ? { javaScript: existing.javaScript } : {})
            }

            // Top-level sent_context holds Reply/Write's exact wire (preserving historyCheckpointSent & CacheWarmth
            // without polluting with upstream/downstream tools). Upstream sits at top-level only before Reply runs.
            const isReply = stage?.stageKind === "reply" || effectivePhase === "write"
            const hasReplyAlready =
              existingPhases.write !== undefined || Object.values(existingStages).some((s) => s.stageKind === "reply")
            let nextRoot: Record<string, unknown>
            if (isReply) {
              const { toolDeclarations: _dropTools, ...cleanReply } = incoming
              const replyTools = nextStageEntry?.toolDeclarations ?? nextPhaseEntry?.toolDeclarations
              nextRoot = {
                ...cleanReply,
                ...(replyTools ? { toolDeclarations: replyTools } : {}),
                ...envelope
              }
            } else if (!hasReplyAlready && !existing.messages) {
              nextRoot = { ...(nextStageEntry ?? nextPhaseEntry ?? incoming), ...envelope }
            } else {
              nextRoot = { ...existing, ...envelope }
            }
            yield* updateSentContextValue(sql, rolloutId, nextRoot)
          } else {
            const nextWire = isObj(incoming.toolDeclarations)
              ? {
                  ...incoming,
                  toolDeclarations: jsonMergePatch(
                    isObj(existingObj.toolDeclarations) ? existingObj.toolDeclarations : {},
                    incoming.toolDeclarations
                  )
                }
              : incoming
            yield* updateSentContextValue(sql, rolloutId, nextWire)
          }
        }
        // The provider layer's notes join the reply's, once each (thinkingBinding.ts).
        const noteList = issues ?? []
        for (const issue of noteList) {
          const json = JSON.stringify(issue)
          yield* sql`UPDATE rollouts
            SET context_issues_json = json_insert(coalesce(context_issues_json, '[]'), '$[#]', json(${json}))
            WHERE id = ${rolloutId} AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(context_issues_json, '[]')) i
              WHERE i.value ->> 'kind' = ${issue.kind} AND i.value ->> 'message' = ${issue.message})`
        }
        // Notes from after the response join the sent context's too, which the inspector shows.
        if (wire === undefined && noteList.length > 0) {
          const [sentRow] = yield* sql<{
            sent_context_json: string | null
            sent_context_blob: Uint8Array | null
          }>`SELECT sent_context_json, sent_context_blob FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
          const sentObj = yield* hydratePayloadValue<Record<string, unknown>>(
            sql,
            sentRow?.sent_context_json,
            sentRow?.sent_context_blob
          )
          if (sentObj && isObj(sentObj)) {
            let changed = false
            const appendIssues = (container: unknown) => {
              if (!isObj(container) || !isObj(container.display) || !Array.isArray(container.display.issues)) return
              container.display.issues.push(...noteList)
              changed = true
            }
            appendIssues(sentObj)
            if (effectivePhase !== undefined && isObj(sentObj.phases)) {
              appendIssues(sentObj.phases[effectivePhase])
            }
            if (stage !== undefined && isObj(sentObj.stages)) {
              appendIssues(sentObj.stages[stage.stageId])
            }
            if (changed) yield* updateSentContextValue(sql, rolloutId, sentObj)
          }
        }
      }).pipe(transaction(sql, "RecordSentContext")),

    SaveRolloutTranscript: ({ userId, rolloutId, transcript, steps, contract, detachedEvents, deliveredInputs }) =>
      Effect.gen(function* () {
        yield* ownedRollout(userId, rolloutId)
        yield* sql`UPDATE rollout_payloads SET transcript_json = ${transcript}
          ${detachedEvents === undefined ? sql`` : sql`, sent_meta_json = json_set(sent_meta_json, '$.detachedEvents', ${detachedEvents ? 1 : 0})`}
          WHERE rollout_id = ${rolloutId}`
        if (deliveredInputs?.length)
          yield* sql`UPDATE workshop_inputs SET delivered_at = ${Date.now()}
            WHERE chat_id = (SELECT chat_id FROM rollouts WHERE id = ${rolloutId})
              AND id IN (SELECT value FROM json_each(${JSON.stringify(deliveredInputs)})) AND delivered_at IS NULL`
        const stageCounts = countTranscriptStageSteps(transcript)
        if (stageCounts !== null) {
          yield* sql`UPDATE rollout_payloads
            SET sent_meta_json = json_set(sent_meta_json, '$.stageStepCounts', json(${JSON.stringify(stageCounts)}))
            WHERE rollout_id = ${rolloutId} AND sent_meta_json IS NOT NULL`
        }
        yield* sql`UPDATE rollouts SET step_count = ${steps}, updated_at = ${Date.now()} WHERE id = ${rolloutId}`
        if (contract)
          yield* sql`UPDATE rollouts SET contract_outcome = ${contract.outcome}, contract_nudges = ${contract.nudges}
            WHERE id = ${rolloutId}`
      }).pipe(transaction(sql, "SaveRolloutTranscript")),

    FreezeStageJavaScript: ({ userId, rolloutId, stages }) =>
      Effect.gen(function* () {
        yield* ownedRollout(userId, rolloutId)
        const [row] = yield* sql<{ readonly json: string | null; readonly blob: Uint8Array | null }>`
          SELECT sent_context_json AS json, sent_context_blob AS blob
          FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
        const sent = yield* hydratePayloadValue<{ readonly javaScript?: Record<string, unknown> }>(
          sql,
          row?.json,
          row?.blob
        )
        const javaScript = { ...sent?.javaScript, ...(JSON.parse(stages) as Record<string, unknown>) }
        yield* updateSentContextValue(sql, rolloutId, { ...sent, javaScript })
      }).pipe(transaction(sql, "FreezeStageJavaScript")),

    FinishRollout: ({ userId, rolloutId, versionId, status, error, stage }) =>
      Effect.gen(function* () {
        const role = yield* ownedRollout(userId, rolloutId)
        const selected =
          role !== "sidecar" ||
          status !== "completed" ||
          (stage !== undefined &&
            versionId !== null &&
            (yield* commitStageRun(sql, { userId, rolloutId, versionId, stage }, true)))
        // A rejected result is neither a completed fallback nor a recoverable stop. Keep the
        // distinction on the child itself so it survives restarts and split swipe copies.
        const outcome = selected ? status : "discarded"
        const [usage] = yield* sql<{
          requests: number
          input: number | null
          output: number | null
          cache_read: number | null
          cache_write: number | null
          cost: number | null
          currency: string | null
        }>`
          SELECT count(*) AS requests, sum(input_uncached) AS input, sum(output) AS output,
            sum(cache_read) AS cache_read, sum(cache_write) AS cache_write, sum(cost) AS cost,
            min(cost_currency) AS currency
          FROM llm_requests WHERE rollout_id = ${rolloutId}`
        const now = Date.now()
        yield* sql`UPDATE rollouts SET status = ${outcome}, error = ${error}, llm_requests = ${usage!.requests},
          usage_input_tokens = ${usage!.input}, usage_output_tokens = ${usage!.output},
          usage_cache_read_tokens = ${usage!.cache_read}, usage_cache_write_tokens = ${usage!.cache_write},
          usage_cost = ${usage!.cost}, completed_at = ${now}, updated_at = ${now}
          WHERE id = ${rolloutId} AND (status = 'running' OR (status = 'created' AND spawned_by_rollout_id IS NOT NULL))`
        if (versionId === null) return selected
        // Resolve the root rollout so child rollouts (including after_write & manual sidecars)
        // roll up into the version's total usage/cost alongside the parent rollout and siblings.
        const [rolloutRow] = yield* sql<{ root_id: string }>`
          SELECT coalesce(spawned_by_rollout_id, id) AS root_id FROM rollouts WHERE id = ${rolloutId}`
        const rootRolloutId = rolloutRow?.root_id ?? rolloutId
        const [total] = yield* sql<{
          requests: number
          input: number | null
          output: number | null
          cache_read: number | null
          cache_write: number | null
          cost: number | null
          currency: string | null
        }>`
          SELECT count(*) AS requests, sum(input_uncached) AS input, sum(output) AS output,
            sum(cache_read) AS cache_read, sum(cache_write) AS cache_write, sum(cost) AS cost,
            min(cost_currency) AS currency
          FROM llm_requests WHERE rollout_id = ${rootRolloutId} OR rollout_id IN
            (SELECT id FROM rollouts WHERE spawned_by_rollout_id = ${rootRolloutId})`
        const [existingUsage] = yield* sql<{ usage_json: string | null }>`
          SELECT usage_json FROM version_records WHERE id = ${versionId}`
        let priorRetries: unknown
        if (existingUsage?.usage_json) {
          try {
            priorRetries = (JSON.parse(existingUsage.usage_json) as { refusalRetries?: unknown }).refusalRetries
          } catch {
            priorRetries = undefined
          }
        }
        yield* sql`UPDATE version_records SET usage_json = ${JSON.stringify({
          requests: total!.requests,
          inputUncached: total!.input,
          output: total!.output,
          cacheRead: total!.cache_read,
          cacheWrite: total!.cache_write,
          cost: total!.cost,
          currency: total!.currency,
          ...(priorRetries !== undefined ? { refusalRetries: priorRetries } : {})
        })} WHERE id = ${versionId} AND rollout_id = ${rootRolloutId}`
        return selected
      }).pipe(transaction(sql, "FinishRollout")),

    RecordRefusalRetries: ({ userId, versionId, retries }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql<{ usage_json: string | null }>`
          SELECT v.usage_json FROM version_records v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND v.deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "version", id: versionId })
        let base: Record<string, unknown> = {}
        if (owned.usage_json) {
          try {
            const parsed = JSON.parse(owned.usage_json) as unknown
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>
          } catch {
            base = {}
          }
        }
        yield* sql`UPDATE version_records SET usage_json = ${JSON.stringify({
          ...base,
          refusalRetries: retries
        })} WHERE id = ${versionId}`
      }).pipe(transaction(sql, "RecordRefusalRetries")),

    InterruptRollouts: () =>
      Effect.gen(function* () {
        const rows = yield* sql`UPDATE rollouts SET status = 'interrupted', updated_at = ${Date.now()}
          WHERE status IN ('created', 'running') AND kind IN ('generation', 'workshop', 'decision') RETURNING id`
        // What their scripts did is settled now, while the MCP ledger and receipts say it best.
        return { interrupted: rows.length, unsettledScripts: yield* reconcileEveryRun(sql) }
      }).pipe(transaction(sql, "InterruptRollouts")),

    SetGenerationDefaults: ({ userId, defaults }) =>
      Effect.gen(function* () {
        const { model, preset } = defaults
        if (
          defaults.persona !== undefined &&
          defaults.persona !== null &&
          !(yield* ownedPersona(sql, userId, defaults.persona))
        )
          return yield* new NotFound({ entity: "persona", id: defaults.persona })
        if (model !== null && !(yield* ownedModel(sql, userId, model.connection, model.model))) {
          return yield* new NotFound({ entity: "model", id: model.model })
        }
        if (preset !== null && !(yield* ownedPreset(sql, userId, preset))) {
          return yield* new NotFound({ entity: "ref", id: preset })
        }
        if (
          defaults.workflow !== undefined &&
          defaults.workflow !== null &&
          !(yield* isValidWorkflowRef(sql, userId, defaults.workflow))
        ) {
          return yield* new NotFound({ entity: "workflow", id: defaults.workflow })
        }
        if (defaults.lcm?.preset && !(yield* ownedPreset(sql, userId, defaults.lcm.preset)))
          return yield* new NotFound({ entity: "ref", id: defaults.lcm.preset })
        for (const choice of [
          defaults.judge,
          defaults.lcm?.fallback,
          defaults.lcm?.summarizer,
          defaults.prepModel && defaults.prepModel !== "summary" ? defaults.prepModel : null,
          defaults.postSyncModel && typeof defaults.postSyncModel === "object" ? defaults.postSyncModel : null,
          defaults.imageModel ?? null,
          defaults.sidecarModel && typeof defaults.sidecarModel === "object" ? defaults.sidecarModel : null
        ])
          if (choice && !(yield* ownedModel(sql, userId, choice.connection, choice.model)))
            return yield* new NotFound({ entity: "model", id: choice.model })
        const locked = yield* connectionLock(userId, model)
        if (defaults.persona !== undefined) yield* putSetting(userId, DEFAULT_PERSONA, defaults.persona)
        yield* putSetting(userId, DEFAULT_MODEL, model)
        if (defaults.splitMode !== undefined) yield* putSetting(userId, DEFAULT_SPLIT_MODE, defaults.splitMode)
        if (defaults.prepModel !== undefined) yield* putSetting(userId, DEFAULT_PREP_MODEL, defaults.prepModel)
        if (defaults.prepPostSync !== undefined)
          yield* putSetting(userId, DEFAULT_PREP_POST_SYNC, defaults.prepPostSync)
        if (defaults.postSyncModel !== undefined)
          yield* putSetting(userId, DEFAULT_POST_SYNC_MODEL, defaults.postSyncModel)
        if (defaults.imageModel !== undefined) yield* putSetting(userId, DEFAULT_IMAGE_MODEL, defaults.imageModel)
        if (defaults.sidecarModel !== undefined) yield* putSetting(userId, DEFAULT_SIDECAR_MODEL, defaults.sidecarModel)
        if (defaults.sidecarTiming !== undefined)
          yield* putSetting(userId, DEFAULT_SIDECAR_TIMING, defaults.sidecarTiming)
        yield* putSetting(userId, DEFAULT_PRESET, locked ?? preset)
        if (defaults.workflow !== undefined) yield* putSetting(userId, DEFAULT_WORKFLOW, defaults.workflow)
        if (defaults.lcm !== undefined) yield* putSetting(userId, DEFAULT_LCM, defaults.lcm)
        if (defaults.thinkingDefaults !== undefined)
          yield* putSetting(userId, DEFAULT_THINKING, defaults.thinkingDefaults)
        if (defaults.javaScript !== undefined) yield* putSetting(userId, DEFAULT_JAVASCRIPT, defaults.javaScript)
        if (defaults.judge !== undefined) yield* putSetting(userId, DEFAULT_JUDGE, defaults.judge)
        if (defaults.judgeEndings !== undefined) yield* putSetting(userId, JUDGE_ENDINGS, defaults.judgeEndings)
        return yield* readDefaults(sql, userId)
      }).pipe(transaction(sql, "SetGenerationDefaults")),

    /** The global regex scripts replaced, if the caller read the revision stored (ST's "Global scripts"). */
    SetGlobalRegex: ({ userId, scripts, expectedRevision }) =>
      Effect.gen(function* () {
        const revision = yield* writeSetting(sql, "user", userId, GLOBAL_REGEX, scripts, expectedRevision)
        return { scripts, revision }
      }).pipe(transaction(sql, "SetGlobalRegex")),

    // One transaction from the read of the stored summary defaults to the write, so another
    // tab's change to a setting not named here stays.
    ChangeGenerationDefaults: ({ userId, change }) =>
      Effect.gen(function* () {
        if (
          change.persona !== undefined &&
          change.persona !== null &&
          !(yield* ownedPersona(sql, userId, change.persona))
        )
          return yield* new NotFound({ entity: "persona", id: change.persona })
        if (change.persona !== undefined) yield* putSetting(userId, DEFAULT_PERSONA, change.persona)
        if (change.model && !(yield* ownedModel(sql, userId, change.model.connection, change.model.model)))
          return yield* new NotFound({ entity: "model", id: change.model.model })
        if (change.preset && !(yield* ownedPreset(sql, userId, change.preset)))
          return yield* new NotFound({ entity: "ref", id: change.preset })
        if (
          change.workflow !== undefined &&
          change.workflow !== null &&
          !(yield* isValidWorkflowRef(sql, userId, change.workflow))
        )
          return yield* new NotFound({ entity: "workflow", id: change.workflow })
        if (change.lcm?.preset && !(yield* ownedPreset(sql, userId, change.lcm.preset)))
          return yield* new NotFound({ entity: "ref", id: change.lcm.preset })
        for (const choice of [
          change.judge,
          change.fallback,
          change.summarizer,
          change.prepModel && change.prepModel !== "summary" ? change.prepModel : null,
          change.postSyncModel && typeof change.postSyncModel === "object" ? change.postSyncModel : null,
          change.imageModel ?? null,
          change.sidecarModel && typeof change.sidecarModel === "object" ? change.sidecarModel : null
        ])
          if (choice && !(yield* ownedModel(sql, userId, choice.connection, choice.model)))
            return yield* new NotFound({ entity: "model", id: choice.model })
        const locked = yield* connectionLock(userId, change.model ?? null)
        if (locked && change.preset === undefined) yield* putSetting(userId, DEFAULT_PRESET, locked)
        if (change.model !== undefined) yield* putSetting(userId, DEFAULT_MODEL, change.model)
        if (change.splitMode !== undefined) yield* putSetting(userId, DEFAULT_SPLIT_MODE, change.splitMode)
        if (change.prepModel !== undefined) yield* putSetting(userId, DEFAULT_PREP_MODEL, change.prepModel)
        if (change.prepPostSync !== undefined) yield* putSetting(userId, DEFAULT_PREP_POST_SYNC, change.prepPostSync)
        if (change.postSyncModel !== undefined) yield* putSetting(userId, DEFAULT_POST_SYNC_MODEL, change.postSyncModel)
        if (change.imageModel !== undefined) yield* putSetting(userId, DEFAULT_IMAGE_MODEL, change.imageModel)
        if (change.sidecarModel !== undefined) yield* putSetting(userId, DEFAULT_SIDECAR_MODEL, change.sidecarModel)
        if (change.sidecarTiming !== undefined) yield* putSetting(userId, DEFAULT_SIDECAR_TIMING, change.sidecarTiming)
        if (change.preset !== undefined) yield* putSetting(userId, DEFAULT_PRESET, change.preset)
        if (change.workflow !== undefined) yield* putSetting(userId, DEFAULT_WORKFLOW, change.workflow)
        if (change.judge !== undefined) yield* putSetting(userId, DEFAULT_JUDGE, change.judge)
        if (change.judgeEndings !== undefined) yield* putSetting(userId, JUDGE_ENDINGS, change.judgeEndings)
        if (change.thinkingDefaults !== undefined) yield* putSetting(userId, DEFAULT_THINKING, change.thinkingDefaults)
        if (change.javaScript !== undefined) yield* putSetting(userId, DEFAULT_JAVASCRIPT, change.javaScript)
        if (
          change.tail !== undefined ||
          change.fallback !== undefined ||
          change.summarizer !== undefined ||
          change.lcm !== undefined
        ) {
          const [row] = yield* sql<{ value_json: string }>`
            SELECT value_json FROM settings WHERE scope = 'user' AND scope_id = ${userId} AND key = ${DEFAULT_LCM}`
          const stored = row ? (JSON.parse(row.value_json) as Record<string, unknown>) : {}
          const lcm: Record<string, unknown> = { ...stored }
          if (change.tail !== undefined) {
            if (change.tail) lcm.tail = change.tail
            else delete lcm.tail
          }
          if (change.fallback !== undefined) {
            if (change.fallback) lcm.fallback = change.fallback
            else delete lcm.fallback
          }
          if (change.summarizer !== undefined) {
            if (change.summarizer) lcm.summarizer = change.summarizer
            else delete lcm.summarizer
          }
          for (const [key, value] of Object.entries(change.lcm ?? {})) {
            if (value === undefined) continue
            if (value === null) delete lcm[key]
            else lcm[key] = value
          }
          // `when` replaces its old name, which is read only while `when` is absent.
          if (change.lcm?.when !== undefined) delete lcm.spendAhead
          const problem = orderProblem(lcm)
          if (problem) return yield* new LcmSettingsInvalid({ message: problem })
          yield* putSetting(userId, DEFAULT_LCM, lcm)
        }
        return yield* readDefaults(sql, userId)
      }).pipe(transaction(sql, "ChangeGenerationDefaults"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
  return handlers
})
