// What a workflow stage's run leaves for the turns after it (spec/PERSISTENT-AGENTS.md): its
// record, which says how it ran and under which workflow, and the briefs it was given.
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { RUN_JS, SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import type { PlannedStage } from "@dreamspan/shared/workflowResolution.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import { buildIncomingHandoffs, type CompletedStageResult, handoffParts } from "../agent/workflowEngine.ts"
import type { ContextSnapshot } from "../assembler/types.ts"
import type { Reader, Writer } from "../db/Database.ts"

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

const scriptIdsIn = (messages: ReadonlyArray<AgentMessage>) =>
  new Set(
    messages.flatMap((m) =>
      m.role === "assistant"
        ? m.content.flatMap((part) => (part.type === "toolCall" && part.name === RUN_JS ? [part.id] : []))
        : []
    )
  )

/**
 * The finished stages `target` starts from, as they stand now, with what their scripts leave for
 * its handoffs. Read by the stage that needs them, just before it starts: a failed read stops that
 * stage, which so never works from a brief that left out rolls or changes, and the stages before it
 * stay finished, so trying again repeats nothing they did. Reads nothing for a stage whose handoff
 * has no use for it. `rolloutId` is the reply's run; a background stage's records are in its own.
 */
export const withStageScripts = Effect.fnUntraced(function* (
  run: { readonly reader: Reader["Service"]; readonly userId: UserId; readonly rolloutId: string },
  target: PlannedStage,
  completed: ReadonlyMap<string, CompletedStageResult>
) {
  const results = new Map(completed)
  for (const inbound of target.inboundHandoffs) {
    const result = results.get(inbound.from)
    if (!result) continue
    const outer = scriptIdsIn(result.messages)
    const { summary, callIds } = handoffParts(target, inbound, result)
    const chosen = callIds.filter((id) => outer.has(id) || id.startsWith(SCRIPT_CALL_PREFIX))
    if (outer.size === 0 || (!summary && chosen.length === 0)) continue
    const scripts = yield* run.reader.ScriptHandoffs({
      userId: run.userId,
      rolloutId: result.sidecarRolloutId ?? run.rolloutId,
      scope: result.sidecarRolloutId === undefined ? result.stageId : null,
      outerCallIds: [...outer],
      summary,
      callIds: chosen
    })
    results.set(inbound.from, { ...result, scripts })
  }
  return results as ReadonlyMap<string, CompletedStageResult>
})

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
