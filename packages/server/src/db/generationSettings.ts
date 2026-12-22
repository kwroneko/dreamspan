import { readSetting } from "./settings.ts"
// The user's generation defaults in `settings`; one naming something gone reads as none.
import type { EntityId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { GenerationDefaults } from "@dreamspan/shared/generation.ts"
import { ThinkingPreservationDefaults } from "@dreamspan/shared/thinkingPreservation.ts"
import { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { newChatLcm } from "@dreamspan/shared/lcmSettings.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import type { GlobalRegex } from "@dreamspan/shared/regexScripts.ts"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"

export const DEFAULT_PERSONA = "chat.persona"
export const DEFAULT_MODEL = "generation.model"
export const DEFAULT_WORKFLOW = "workflow.default"
export const WORKFLOW_SLOT_BINDINGS = "workflow.slot_bindings"
export const DEFAULT_SPLIT_MODE = "generation.split_mode"
export const DEFAULT_PREP_MODEL = "generation.prep_model"
export const DEFAULT_PREP_POST_SYNC = "generation.prep_post_sync"
export const DEFAULT_POST_SYNC_MODEL = "generation.post_sync_model"
export const DEFAULT_IMAGE_MODEL = "generation.image_model"
export const DEFAULT_SIDECAR_MODEL = "generation.sidecar_model"
export const DEFAULT_SIDECAR_TIMING = "generation.sidecar_timing"
export const DEFAULT_PRESET = "generation.preset"
export const DEFAULT_JUDGE = "generation.judge"
/** Whether the judge reads a reply that was never sent (spec/REPLY-CONTRACT.md §3.6). */
export const JUDGE_ENDINGS = "generation.judge_endings"
export const DEFAULT_LCM = "generation.lcm"
export const DEFAULT_THINKING = "generation.thinking"
export const DEFAULT_JAVASCRIPT = "generation.javascript"
/** The account's global regex scripts and their revision (`GlobalRegex`). */
export const GLOBAL_REGEX = "regex.global"

/** A live connection of the user's and a model of it. */
export const ownedModel = (sql: SqlClient.SqlClient, userId: UserId, connection: string, model: string) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM models m JOIN connections c ON c.id = m.connection_id
    WHERE m.id = ${model} AND c.id = ${connection} AND c.owner_user_id = ${userId}
      AND c.deleted_at IS NULL AND c.purged_at IS NULL`.pipe(Effect.map(([row]) => row?.n === 1))

/** A live preset ref of the user's. */
export const ownedPreset = (sql: SqlClient.SqlClient, userId: UserId, ref: string) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM entity_refs r JOIN entities e ON e.id = r.entity_id
    WHERE r.id = ${ref} AND e.owner_user_id = ${userId} AND e.kind = 'preset' AND e.deleted_at IS NULL`.pipe(
    Effect.map(([row]) => row?.n === 1)
  )

/** A live workflow ref of the user's. */
export const ownedWorkflowRef = (sql: SqlClient.SqlClient, userId: UserId, ref: string) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM entity_refs r JOIN entities e ON e.id = r.entity_id
    WHERE r.id = ${ref} AND e.owner_user_id = ${userId} AND e.kind = 'workflow' AND e.deleted_at IS NULL`.pipe(
    Effect.map(([row]) => row?.n === 1)
  )

/** Validates a workflow ref: either a registered `builtin:<id>` workflow or an owned live workflow ref. */
export const isValidWorkflowRef = (sql: SqlClient.SqlClient, userId: UserId, ref: string) =>
  isBuiltinRef(ref) ? Effect.succeed(getBuiltinWorkflow(ref) !== undefined) : ownedWorkflowRef(sql, userId, ref)

/** A live, unarchived card in this account's persona folder. */
export const ownedPersona = (sql: SqlClient.SqlClient, userId: UserId, entityId: string) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM entities e JOIN entity_tags t ON t.entity_id = e.id AND t.tag = 'persona'
    WHERE e.id = ${entityId} AND e.owner_user_id = ${userId} AND e.kind = 'card'
      AND e.deleted_at IS NULL AND e.archived_at IS NULL AND e.purged_at IS NULL`.pipe(
    Effect.map(([row]) => row?.n === 1)
  )

const setting = (sql: SqlClient.SqlClient, userId: UserId, key: string) =>
  sql<{
    value_json: string
  }>`SELECT value_json FROM settings WHERE scope = 'user' AND scope_id = ${userId} AND key = ${key}`.pipe(
    Effect.map(([row]) => (row ? (JSON.parse(row.value_json) as unknown) : null))
  )

const isJavaScriptMode = Schema.is(JavaScriptMode)

export const readDefaults = (sql: SqlClient.SqlClient, userId: UserId) =>
  Effect.gen(function* () {
    const model = (yield* setting(sql, userId, DEFAULT_MODEL)) as { connection?: unknown; model?: unknown } | null
    const preset = yield* setting(sql, userId, DEFAULT_PRESET)
    const persona = yield* setting(sql, userId, DEFAULT_PERSONA)
    const personaOk = typeof persona === "string" && (yield* ownedPersona(sql, userId, persona))
    const modelOk =
      typeof model?.connection === "string" &&
      typeof model.model === "string" &&
      (yield* ownedModel(sql, userId, model.connection, model.model))
    const presetOk = typeof preset === "string" && (yield* ownedPreset(sql, userId, preset))
    const stored = (yield* setting(sql, userId, DEFAULT_LCM)) as GenerationDefaults["lcm"] | null
    // Keep the configured summary destination visible so it can be replaced or cleared.
    // Summary resolution skips unavailable choices; replies and the failure fallback retain their behavior.
    const usable = (choice: { connection?: unknown; model?: unknown } | null | undefined) =>
      typeof choice?.connection === "string" && typeof choice.model === "string"
        ? ownedModel(sql, userId, choice.connection, choice.model)
        : Effect.succeed(false)
    const { fallback, summarizer, ...rest } = stored ?? {}
    const lcm = stored
      ? {
          ...rest,
          ...(summarizer ? { summarizer } : {}),
          ...((yield* usable(fallback)) ? { fallback } : {})
        }
      : null
    const judge = (yield* setting(sql, userId, DEFAULT_JUDGE)) as { connection?: unknown; model?: unknown } | null
    const splitModeRaw = yield* setting(sql, userId, DEFAULT_SPLIT_MODE)
    const splitMode =
      splitModeRaw === "single" ||
      splitModeRaw === "agent_writer" ||
      splitModeRaw === "research_writer" ||
      splitModeRaw === "research_agent"
        ? splitModeRaw
        : null
    const prepRaw = yield* setting(sql, userId, DEFAULT_PREP_MODEL)
    const prepModel =
      prepRaw === "summary"
        ? ("summary" as const)
        : (yield* usable(prepRaw as { connection?: unknown; model?: unknown } | null))
          ? {
              connection: (prepRaw as { connection: string }).connection as ConnectionId,
              model: (prepRaw as { model: string }).model as ModelId
            }
          : null
    const prepPostSync = (yield* setting(sql, userId, DEFAULT_PREP_POST_SYNC)) === true
    const postRaw = yield* setting(sql, userId, DEFAULT_POST_SYNC_MODEL)
    const postSyncModel =
      postRaw === "off" || postRaw === "prep" || postRaw === "write" || postRaw === "summary"
        ? postRaw
        : (yield* usable(postRaw as { connection?: unknown; model?: unknown } | null))
          ? {
              connection: (postRaw as { connection: string }).connection as ConnectionId,
              model: (postRaw as { model: string }).model as ModelId
            }
          : null
    const imageRaw = (yield* setting(sql, userId, DEFAULT_IMAGE_MODEL)) as {
      connection?: unknown
      model?: unknown
    } | null
    const imageModel = (yield* usable(imageRaw))
      ? { connection: imageRaw!.connection as ConnectionId, model: imageRaw!.model as ModelId }
      : null
    const sidecarRaw = yield* setting(sql, userId, DEFAULT_SIDECAR_MODEL)
    const sidecarModel =
      sidecarRaw === "off" || sidecarRaw === "prep" || sidecarRaw === "write" || sidecarRaw === "summary"
        ? sidecarRaw
        : (yield* usable(sidecarRaw as { connection?: unknown; model?: unknown } | null))
          ? {
              connection: (sidecarRaw as { connection: string }).connection as ConnectionId,
              model: (sidecarRaw as { model: string }).model as ModelId
            }
          : null
    const sidecarTimingRaw = yield* setting(sql, userId, DEFAULT_SIDECAR_TIMING)
    const sidecarTiming =
      sidecarTimingRaw === "during_write" || sidecarTimingRaw === "after_write" ? sidecarTimingRaw : null
    const workflowRaw = yield* setting(sql, userId, DEFAULT_WORKFLOW)
    const workflow =
      typeof workflowRaw === "string" && (yield* isValidWorkflowRef(sql, userId, workflowRaw)) ? workflowRaw : null
    const thinkingRaw = yield* setting(sql, userId, DEFAULT_THINKING)
    const thinkingDefaults =
      thinkingRaw && typeof thinkingRaw === "object" ? (thinkingRaw as typeof ThinkingPreservationDefaults.Type) : null
    const javaScript = yield* setting(sql, userId, DEFAULT_JAVASCRIPT)
    return new GenerationDefaults({
      persona: personaOk ? (persona as EntityId) : null,
      model: modelOk ? { connection: model!.connection as ConnectionId, model: model!.model as ModelId } : null,
      ...(splitMode ? { splitMode } : {}),
      ...(prepModel ? { prepModel } : {}),
      ...(prepPostSync ? { prepPostSync: true } : {}),
      ...(postSyncModel ? { postSyncModel } : {}),
      ...(imageModel ? { imageModel } : {}),
      ...(sidecarModel ? { sidecarModel } : {}),
      ...(sidecarTiming ? { sidecarTiming } : {}),
      ...(lcm ? { lcm } : {}),
      ...((yield* usable(judge))
        ? { judge: { connection: judge!.connection as ConnectionId, model: judge!.model as ModelId } }
        : {}),
      ...((yield* setting(sql, userId, JUDGE_ENDINGS)) === true ? { judgeEndings: true } : {}),
      preset: presetOk ? (preset as RefId) : null,
      ...(workflow !== null ? { workflow } : {}),
      ...(thinkingDefaults ? { thinkingDefaults } : {}),
      ...(isJavaScriptMode(javaScript) ? { javaScript } : {})
    })
  })

/**
 * The `lcm.settings` a new chat stores: a full copy of the account default as it resolves now
 * (DESIGN §8), so changing the default later leaves the chat as it was; the instruction isn't
 * copied, so the chat follows the account's (`newChatLcm`). An imported chat
 * starts off whatever the default says.
 */
export const newChatLcmSettings = (sql: SqlClient.SqlClient, userId: UserId, enabled?: boolean) =>
  Effect.map(setting(sql, userId, DEFAULT_LCM), (stored) =>
    newChatLcm(stored as GenerationDefaults["lcm"] | null, enabled)
  )

/** The revision belongs to the common settings row, never the JSON payload. */
export const readGlobalRegex = (sql: SqlClient.SqlClient, userId: UserId) =>
  Effect.map(readSetting(sql, "user", userId, GLOBAL_REGEX), ({ value, revision }): GlobalRegex => ({
    scripts: (value ?? []) as GlobalRegex["scripts"],
    revision
  }))

/** Why settings with a target at or above its maximum can't be stored, or null. */
export const orderProblem = (s: Record<string, unknown>) => {
  const over = (target: string, max: string) =>
    typeof s[target] === "number" && typeof s[max] === "number" && (s[target] as number) >= (s[max] as number)
  return over("recentTarget", "recentMax")
    ? `The recent messages' target (${(s.recentTarget as number).toLocaleString("en-US")}) must be below their maximum (${(s.recentMax as number).toLocaleString("en-US")}).`
    : over("layerTarget", "layerMax")
      ? `The summary block's target (${(s.layerTarget as number).toLocaleString("en-US")}) must be below its maximum (${(s.layerMax as number).toLocaleString("en-US")}).`
      : null
}
