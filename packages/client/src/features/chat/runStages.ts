import type { RunContext, SplitPhase } from "@dreamspan/shared/inspectorApi.ts"

const phaseLabels: Record<SplitPhase, string> = { prep: "Prep", write: "Write", post: "Post-sync", sidecar: "Sidecar" }

/** Historical runs may carry only phases. Keep their URLs usable alongside stage links. */
export function runStages(run: RunContext) {
  const entries = run.stages?.length ? run.stages : (run.phases ?? [])
  return entries.map((item) => ({
    key: item.stageId ?? item.phase,
    label: item.stageName ?? (item.phase ? phaseLabels[item.phase] : item.stageId),
    active:
      item.stageId && run.stageId ? item.stageId === run.stageId : item.phase !== undefined && item.phase === run.phase,
    search: item.stageId ? { stageId: item.stageId } : { phase: item.phase },
    requests: item.requests,
    model: item.model,
    connection: item.connection
  }))
}
