// What a workflow stage's run leaves for the turns after it (spec/PERSISTENT-AGENTS.md): its
// record, which says how it ran and under which workflow, and the briefs it was given.
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { PlannedStage } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { buildIncomingHandoffs, type CompletedStageResult } from "../agent/workflowEngine.ts"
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
export const historyStartOf = (snapshot: Pick<ContextSnapshot, "historyStart">) => {
  const start = snapshot.historyStart
  return start
    ? {
        slotId: (start.slotId ?? null) as SlotId | null,
        depth: start.depth,
        ...(start.state === undefined ? {} : { state: JSON.stringify(start.state) })
      }
    : null
}

/**
 * Records a stage's run under its version, linked to the stage's run before it. Per-turn runs are
 * recorded too, as such, so making the stage persistent later never sends them back.
 */
export const recordStageRun = (
  reader: Pick<Reader["Service"], "FindStageRolloutChain">,
  writer: Pick<Writer["Service"], "RecordStageRollout">,
  run: {
    readonly userId: UserId
    readonly chatId: ChatId
    readonly forkId: ForkId | null
    readonly slotId: SlotId
    readonly versionId: VersionId
    /** The message the reply answers. */
    readonly leafSlotId: SlotId | null
    /** The raw stage id; `""` for the Writer. */
    readonly stageId: string
    readonly rolloutId: string
    readonly workflowKey: string
    readonly continuity: "per_turn" | "persistent"
    readonly historyStart: ReturnType<typeof historyStartOf>
  }
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { userId, chatId, forkId, slotId, versionId, leafSlotId, ...record } = run
    const before =
      record.continuity === "persistent" && leafSlotId !== null
        ? yield* reader
            .FindStageRolloutChain({
              userId,
              chatId,
              ...(forkId === null ? {} : { forkId }),
              leafSlotId,
              stageId: record.stageId,
              workflowKey: record.workflowKey,
              idsOnly: true
            })
            .pipe(Effect.orElseSucceed(() => []))
        : []
    yield* writer.RecordStageRollout({
      userId,
      chatId,
      slotId,
      versionId,
      ...record,
      parentStageRolloutId: before.at(-1)?.rolloutId ?? null
    })
  }).pipe(
    // Unrecorded, the run just isn't sent back later.
    Effect.catch((error) => Effect.logWarning(`Recording stage "${run.stageId}" failed`, error))
  )
