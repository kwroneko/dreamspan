// What the next reply on a branch is told about its tools (spec/JAVASCRIPT.md §§3–4), for the context
// chip (`CacheWarmth`) and the request behind it (`NextRequest`): both ask here, so they agree. The
// mode is resolved as the planner will. What only freezing a run finds out, the text of Only's
// guidance and whether the tools can have scripts at all, is taken from the branch's last run: a guess
// that the main process replaces with its plan where they differ (chat/nextOffer.ts).
import type { SqlClient } from "effect/sql"
import { Effect } from "effect"
import {
  type JavaScriptMode,
  resolveStageJavaScript,
  resolveWorkshopJavaScript
} from "@dreamspan/shared/javaScriptMode.ts"
import { type JavaScriptAssembly, type JavaScriptPrompt, javaScriptAssembly } from "../assembler/javaScriptPrompt.ts"
import type { RunJavaScript } from "../agent/javaScript.ts"
import type { ContextSnapshot } from "../assembler/types.ts"
import { displayEndOf } from "./displayPath.ts"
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

/** How the next reply's prompt is told it calls tools. */
export interface ToldRun {
  /** It's a tool run, so it sends no prefill. */
  readonly toolRun: boolean
  readonly javaScript: JavaScriptAssembly | null
}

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
): Effect.Effect<
  {
    readonly told: ToldRun
    /** Only is asked for: its guidance is known for certain only from a plan. */
    readonly only: boolean
  },
  Effect.Error<ReturnType<typeof activePathSlots>>
> =>
  Effect.gen(function* () {
    const path = yield* activePathSlots(sql, at.chatId, at.leafSlotId)
    const state = yield* readFoldedState(
      sql,
      at.chatId,
      path.map((p) => p.slotId),
      at.forkId,
      STATE_KEYS
    )
    const hasTools = at.reply?.replyHasTools === true || (!state.workflowBinding && state.agentEnabled === true)
    const toolRun = at.workshop || hasTools
    // Nothing chosen can run without it: a default stays off, and a choice of its own is refused.
    if (!at.available) return { told: { toolRun, javaScript: null }, only: false }
    const inputs = { available: true, chat: state, account: at.account }
    const resolved = at.workshop
      ? resolveWorkshopJavaScript(inputs)
      : resolveStageJavaScript({
          ...inputs,
          stage: at.reply?.replyJavaScript === undefined ? {} : { javaScript: at.reply.replyJavaScript },
          hasTools
        })
    if (resolved._tag === "Unavailable" || resolved.mode === "off")
      return { told: { toolRun, javaScript: null }, only: false }
    const { mode } = resolved
    const only = mode === "only"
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
    if (withheldBy(snapshot, at.reply?.replyStageId) === mode) return { told: { toolRun, javaScript: null }, only }
    const told = toldBy(snapshot, at.reply?.replyStageId)
    return { told: { toolRun: true, javaScript: only && told?.mode === mode ? told : { mode } }, only }
  })

/** What the assembler is given of it. */
export const toldAssembly = ({ toolRun, javaScript }: ToldRun): JavaScriptPrompt & { readonly toolRun?: true } => ({
  ...(toolRun ? { toolRun } : {}),
  ...(javaScript ? { javaScript } : {})
})

/** The leaf as the next reply sees it: at the fork's tip, the last message shown there (displayPath.ts). */
export const shownLeaf = (sql: SqlClient.SqlClient, chatId: string, leafSlotId: string | null, forkId: string | null) =>
  Effect.gen(function* () {
    const [fork] =
      forkId === null
        ? []
        : yield* sql<{ id: string; tip_slot_id: string | null }>`SELECT id, tip_slot_id FROM forks WHERE id = ${forkId}`
    if (!fork || (leafSlotId !== null && leafSlotId !== fork.tip_slot_id)) return leafSlotId
    return yield* displayEndOf(sql, chatId, fork)
  })
