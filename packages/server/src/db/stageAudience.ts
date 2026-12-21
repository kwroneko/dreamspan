import { noteAgentId } from "@dreamspan/shared/noteAudience.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { agentToken, stageToken, tokenStage } from "@dreamspan/shared/agentAudience.ts"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { foldState, type ChatState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import { stageLcmState } from "@dreamspan/shared/stageLcm.ts"
import type { AgentAssembly } from "../assembler/types.ts"
import { NotFound } from "./ops.ts"
import { readDefaults } from "./generationSettings.ts"
import { viewAt } from "./forkState.ts"
import type { LayerView } from "./lcmLayer.ts"
import { stateEventsThrough } from "./stateRead.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { resolveStateWorkflow } from "./workflowReads.ts"
import { recordedWorkflow } from "./stageInputs.ts"
import { originalSql } from "./forkState.ts"

export const stageStateAt = (sql: SqlClient.SqlClient, chatId: string, leaf: string | null) =>
  Effect.gen(function* () {
    const rows = yield* stateEventsThrough(
      sql,
      chatId as ChatId,
      leaf as SlotId | null,
      yield* viewAt(sql, chatId, leaf)
    )
    return foldState(
      rows.map((e) => ({ scope: e.scope, data: { key: e.key, value: JSON.parse(e.value_json) } })) as FoldableEvent[]
    )
  })

export const stageContexts = (sql: SqlClient.SqlClient, userId: UserId, state: ChatState) =>
  Effect.gen(function* () {
    if (!state.workflowBinding) return []
    const workflow = yield* resolveStateWorkflow(sql, userId, state)
    if (!workflow) return []
    const { doc, resolvedSlots, workflowRef } = workflow
    const plan = planWorkflowStages(doc)
    const defaults = (yield* readDefaults(sql, userId)).lcm
    return doc.stages
      .filter((s) => s.enabled)
      .map((stage) => {
        const stageId = stage.kind === "reply" ? "" : stage.id
        const token = stageToken(workflowRef, stageId)
        const model = resolvedSlots.models[stage.modelSlot]?.models[0]
        const current = stageLcmState(state, stageId, { model, defaults })
        const preset = resolvedSlots.presets[stage.presetSlot]?.preset
        const bg = plan.backgroundStages.find((p) => p.stage.id === stage.id)
        const agent: AgentAssembly = {
          stageId: stage.id,
          stageName: stage.name,
          stageKind: stage.kind,
          stagePosition:
            stage.kind === "reply"
              ? "reply"
              : bg
                ? bg.startsBeforeReply
                  ? "background_pre"
                  : "background_post"
                : plan.upstreamWaves.some((w) => w.some((s) => s.stage.id === stage.id))
                  ? "upstream"
                  : "downstream",
          stageContinuity: stage.continuity ?? "per_turn",
          ...(stage.thinkingPreservation && stage.thinkingPreservation !== "inherit"
            ? { stageThinkingMode: stage.thinkingPreservation, stageThinkingLastN: stage.thinkingLastN ?? 1 }
            : {}),
          speakerCardOnly: state.cardsRotation === true,
          instructions: stage.instructions
        }
        return {
          agent,
          workflowKey: workflow.workflowKey,
          noteAgent: noteAgentId(workflowRef, stage),
          stageId,
          token,
          stage,
          preset,
          model,
          state: model ? { ...current, modelBindings: { ...current.modelBindings, "": model } } : current
        }
      })
  })

export const stageView = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leaf: string | null,
  stageId: string,
  view?: LayerView
) =>
  Effect.gen(function* () {
    if (agentToken(view?.identities)) return yield* new NotFound({ entity: "viewer", id: "reserved" })
    const state = yield* stageStateAt(sql, chatId, leaf)
    const ctx = (yield* stageContexts(sql, userId, state)).find((c) => c.stageId === stageId)
    if (ctx?.stage.continuity !== "persistent") return view
    return { ...view, identities: [...(view?.identities ?? []), ctx.token] }
  })

/** The common summary prefix stops before the first retained private input on this display path. */
export const firstStagePosition = (sql: SqlClient.SqlClient, chatId: string, leaf: string, token: string) =>
  Effect.gen(function* () {
    const path = yield* activePathSlots(sql, chatId, leaf)
    const ids = path.flatMap((row) => (row.visibleVersionId ? [row.visibleVersionId] : []))
    if (!ids.length) return null
    const stageId = tokenStage(token)
    const workflow = recordedWorkflow(sql, token)
    const [row] = yield* sql<{ id: string }>`SELECT v.id FROM json_each(${JSON.stringify(ids)}) AS chosen
      CROSS JOIN versions v ON v.id=chosen.value
      WHERE EXISTS (SELECT 1 FROM turn_reminders t WHERE t.chat_id=${chatId} AND t.slot_id=v.slot_id AND t.version_id=v.id AND t.stage_id=${stageId}
        AND NOT EXISTS(SELECT 1 FROM stage_rollouts other WHERE other.version_id=v.id AND other.stage_id=${stageId}))
      OR EXISTS (SELECT 1 FROM stage_rollouts r WHERE r.version_id IN (v.id,${sql.literal(originalSql("v"))}) AND r.stage_id=${stageId}
        AND r.continuity='persistent' AND (r.workflow_key IS NULL OR r.workflow_key=${workflow}))
      ORDER BY chosen.key LIMIT 1`
    return row ? (path.find((p) => p.visibleVersionId === row.id)?.position ?? null) : null
  })
