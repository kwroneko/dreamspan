// What the next reply on a branch is told about JavaScript (spec/JAVASCRIPT.md §§3–4), for the context
// chip (`CacheWarmth`) and the request behind it (`NextRequest`): both ask here, so they agree. The
// mode is resolved as the planner will. What only freezing a run finds out, the text of Only's
// guidance and whether the tools can have scripts at all, is taken from the branch's last run.
import type { SqlClient } from "effect/sql"
import { Effect } from "effect"
import {
  type JavaScriptMode,
  resolveStageJavaScript,
  resolveWorkshopJavaScript
} from "@dreamspan/shared/javaScriptMode.ts"
import { type JavaScriptPrompt, javaScriptAssembly } from "../assembler/javaScriptPrompt.ts"
import type { RunJavaScript } from "../agent/javaScript.ts"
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
  readonly agent?: { readonly javaScript?: RunJavaScript }
  readonly workflow?: { readonly javaScript?: Readonly<Record<string, RunJavaScript | null>> }
}

/** The mode a run would have had but for its tools (`RunJavaScript.withheld`): it was sent as Off. */
const withheldBy = (snapshot: ToldSnapshot | null, replyStageId: string | undefined) =>
  (snapshot?.agent?.javaScript ?? (replyStageId === undefined ? null : snapshot?.workflow?.javaScript?.[replyStageId]))
    ?.withheld

/** What a sent request said about JavaScript: a live summary's repeats the run it continues. */
const toldBy = (snapshot: ToldSnapshot | null, replyStageId: string | undefined) =>
  snapshot?.javaScriptAssembly ??
  snapshot?.agentAssembly?.javaScript ??
  (replyStageId === undefined
    ? undefined
    : javaScriptAssembly(snapshot?.workflow?.javaScript?.[replyStageId] ?? undefined).javaScript)

/** The chat's last request, any branch's. */
export interface LastRequest {
  readonly rolloutId: string
  readonly leafSlotId: string | null
  readonly startedAt: number
  readonly snapshot: ToldSnapshot | null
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
    }>`SELECT r.id, r.started_at, p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob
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
    const snapshot =
      summary?.snapshot ??
      (reply === undefined
        ? null
        : reply.id === at.last?.rolloutId
          ? at.last.snapshot
          : yield* hydratePayloadValue<ToldSnapshot>(sql, reply.snapshot, reply.snapshot_blob).pipe(
              Effect.orElseSucceed(() => null)
            ))
    if (withheldBy(snapshot, at.reply?.replyStageId) === mode) return {}
    const told = toldBy(snapshot, at.reply?.replyStageId)
    return { javaScript: mode === "only" && told?.mode === mode ? told : { mode } }
  })
