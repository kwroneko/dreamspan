// What the next reply on a branch is told about JavaScript (spec/JAVASCRIPT.md §§3–4), for the context
// chip (`CacheWarmth`) and the request behind it (`NextRequest`): both ask here, so they agree. The
// mode is resolved as the planner will. What only freezing a run finds out, the text of Only's
// guidance and whether the tools can have scripts at all, is taken from the branch's last run.
// A turn of several stages keeps that in its sent context (`turnStageJavaScript`).
import type { SqlClient, SqlError } from "effect/sql"
import { Effect } from "effect"
import {
  type JavaScriptMode,
  resolveStageJavaScript,
  resolveWorkshopJavaScript
} from "@dreamspan/shared/javaScriptMode.ts"
import { type JavaScriptPrompt, javaScriptAssembly } from "../assembler/javaScriptPrompt.ts"
import { type RunJavaScript, savedStageJavaScript, type StageJavaScript } from "../agent/javaScript.ts"
import type { ContextSnapshot } from "../assembler/types.ts"
import { originalSql } from "./forkState.ts"
import { hydratePayloadValue } from "./rolloutPayloadCodec.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { readFoldedState, type WorkflowThinkingInfo } from "./workflowReads.ts"

const STATE_KEYS = [
  "agent.javascript",
  "agent.javascript_default",
  "agent.enabled",
  "workflow.binding",
  "workflow.unbind"
]

/** A run's snapshot, as far as it says what the run was told: one of a turn of stages keeps each stage's record. */
export type ToldSnapshot = Pick<ContextSnapshot, "agentAssembly" | "javaScriptAssembly"> & {
  readonly agent?: { readonly javaScript?: RunJavaScript; readonly stageId?: string }
  readonly workflow?: { readonly javaScript?: StageJavaScript }
}

/** A run's sent context as stored, as far as it holds its stages' records. */
export interface SentRecords {
  readonly javaScript?: unknown
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/**
 * The record a run's Reply was sent with. A turn of several stages has only their modes in its
 * snapshot. The plans they started with, and all of a rerun's, are in its sent context
 * (`savedStageJavaScript`), so give that as stored: it may hold nothing else. It's read for such a
 * turn alone. Undefined: none was recorded, or the stage was never planned.
 */
export const sentReplyJavaScript = <E>(
  snapshot: ToldSnapshot | null,
  sent: Effect.Effect<SentRecords | null, E>,
  replyStageId: string | undefined
): Effect.Effect<RunJavaScript | undefined> =>
  Effect.gen(function* () {
    const workflow = snapshot?.workflow
    if (!isObject(workflow)) return snapshot?.agent?.javaScript
    const later = (yield* sent.pipe(Effect.orElseSucceed(() => null)))?.javaScript
    const stages = savedStageJavaScript(workflow.javaScript, isObject(later) ? { javaScript: later } : null)
    if (stages === undefined) return snapshot?.agent?.javaScript
    const own = replyStageId !== undefined && Object.hasOwn(stages, replyStageId) ? stages[replyStageId] : undefined
    return isObject(own) ? (own as unknown as RunJavaScript) : undefined
  })

/** The chat's last request, any branch's. */
export interface LastRequest {
  readonly rolloutId: string
  readonly leafSlotId: string | null
  readonly startedAt: number
  readonly snapshot: ToldSnapshot | null
  /** Its sent context as stored, decoded only where it's needed. */
  readonly sent: Effect.Effect<SentRecords | null, SqlError.SqlError>
}

export const nextJavaScript = (
  sql: SqlClient.SqlClient,
  at: {
    readonly chatId: string
    readonly leafSlotId: string | null
    readonly forkId: string | null
    readonly workshop: boolean
    /** Whether scripts can run on this server now; the worker can't tell. */
    readonly available: boolean
    readonly account: JavaScriptMode | null | undefined
    readonly reply: WorkflowThinkingInfo | undefined
    readonly last: LastRequest | null
  }
): Effect.Effect<JavaScriptPrompt, Effect.Error<ReturnType<typeof activePathSlots>>> =>
  Effect.gen(function* () {
    // Nothing chosen can run without it: a default stays off, and a choice of its own is refused.
    if (!at.available) return {}
    const path = yield* activePathSlots(sql, at.chatId, at.leafSlotId)
    const state = yield* readFoldedState(
      sql,
      at.chatId,
      path.map((p) => p.slotId),
      at.forkId,
      STATE_KEYS
    )
    const inputs = { available: true, chat: state, account: at.account }
    const resolved = at.workshop
      ? resolveWorkshopJavaScript(inputs)
      : resolveStageJavaScript({
          ...inputs,
          stage: at.reply?.replyJavaScript === undefined ? {} : { javaScript: at.reply.replyJavaScript },
          hasTools: at.reply?.replyHasTools === true || (!state.workflowBinding && state.agentEnabled === true)
        })
    if (resolved._tag === "Unavailable" || resolved.mode === "off") return {}
    const { mode } = resolved
    const versions = path.flatMap((p) => (p.shownVersionId === null ? [] : [p.shownVersionId]))
    const [reply] = yield* sql<{
      id: string
      started_at: number | null
      snapshot: string | null
      snapshot_blob: Uint8Array | null
      sent: string | null
      sent_blob: Uint8Array | null
    }>`SELECT r.id, r.started_at, p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob,
        p.sent_context_json AS sent, p.sent_context_blob AS sent_blob
      FROM json_each(${JSON.stringify(versions)}) j JOIN versions v ON v.id = j.value
      JOIN versions o ON o.id = ${sql.literal(originalSql("v"))}
      JOIN rollouts r ON r.id = COALESCE(v.rollout_id, o.rollout_id) AND r.kind IN ('generation', 'workshop')
      JOIN rollout_payloads p ON p.rollout_id = r.id
      ORDER BY j.key DESC LIMIT 1`
    // A summary has no message of its own: it's this branch's when it covers messages of its path.
    const summary =
      at.last !== null &&
      at.last.snapshot?.javaScriptAssembly !== undefined &&
      at.last.leafSlotId !== null &&
      path.some((p) => p.slotId === at.last!.leafSlotId) &&
      at.last.startedAt >= (reply?.started_at ?? 0)
        ? at.last
        : null
    const last = summary ?? (reply !== undefined && reply.id === at.last?.rolloutId ? at.last : null)
    const snapshot =
      last !== null
        ? last.snapshot
        : reply === undefined
          ? null
          : yield* hydratePayloadValue<ToldSnapshot>(sql, reply.snapshot, reply.snapshot_blob).pipe(
              Effect.orElseSucceed(() => null)
            )
    const record = yield* sentReplyJavaScript(
      snapshot,
      last?.sent ?? hydratePayloadValue<SentRecords>(sql, reply?.sent, reply?.sent_blob),
      at.reply?.replyStageId
    )
    // The mode it would have had but for its tools: it was sent as Off.
    if (record?.withheld === mode) return {}
    // A live summary's says what the run it continues was told.
    const told =
      snapshot?.javaScriptAssembly ?? snapshot?.agentAssembly?.javaScript ?? javaScriptAssembly(record).javaScript
    return { javaScript: mode === "only" && told?.mode === mode ? told : { mode } }
  })
