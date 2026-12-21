// What a workflow stage's run leaves for the turns after it (spec/PERSISTENT-AGENTS.md): its
// record, which says how it ran and under which workflow, and the briefs it was given.
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { PlannedStage } from "@dreamspan/shared/workflowResolution.ts"
import { buildIncomingHandoffs, type CompletedStageResult } from "../agent/workflowEngine.ts"
import type { ContextSnapshot } from "../assembler/types.ts"
import type { Writer } from "../db/Database.ts"

/** The workflow a persona's own turn or a Continue runs, whatever the chat is bound to. */
export const PLAIN_WORKFLOW_KEY = "builtin:plain"

export interface StageBrief {
  readonly kind: "stage_handoff"
  readonly dedupeKey: string
  readonly title: string
  readonly content: string
}

/** Capture the same attempts used for readiness and handoffs before launch can yield.
 * Blocking stages (including the Writer) only change on a new version. */
export const backgroundSources = (target: PlannedStage, results: ReadonlyMap<string, CompletedStageResult>) => {
  const sources = new Set([...target.effectiveAfter, ...target.inboundHandoffs.map((h) => h.from)])
  return [...sources].flatMap((stageId) => {
    const rolloutId = results.get(stageId)?.sidecarRolloutId
    return rolloutId ? [{ stageId, rolloutId }] : []
  })
}

/** The briefs `target` got from the stages before it, one per stage that wrote one. */
export const stageBriefs = (
  target: PlannedStage,
  results: ReadonlyMap<string, CompletedStageResult>
): Array<StageBrief> =>
  [...results.values()].flatMap((result) => {
    const content = buildIncomingHandoffs(target, new Map([[result.stageId, result]]))
    return content.trim()
      ? [
          {
            kind: "stage_handoff" as const,
            dedupeKey: `handoff:${result.stageId}->${target.stage.id}`,
            title: `Brief from ${result.stageName}`,
            content
          }
        ]
      : []
  })

/** Where a stage's assembled history started, as its record keeps it. */
const historyStartOf = (snapshot: Pick<ContextSnapshot, "historyStart">) => {
  const start = snapshot.historyStart
  return start
    ? {
        slotId: (start.slotId ?? null) as SlotId | null,
        depth: start.depth,
        ...(start.state === undefined ? {} : { state: JSON.stringify(start.state) })
      }
    : null
}

/** Publish exactly the reminders this recipient assembled, even when the new set is empty. */
export const stageResultRecord = (
  stageId: string,
  snapshot: ContextSnapshot,
  briefs: ReadonlyArray<StageBrief> = [],
  ownHistoryStart = true
): Parameters<Writer["Service"]["RecordStageRollout"]>[0]["stage"] => ({
  stageId,
  historyStart: ownHistoryStart ? historyStartOf(snapshot) : null,
  reminders: [...briefs, ...(snapshot.pendingPersistReminders ?? [])]
})
