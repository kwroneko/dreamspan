import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { Version, VersionStage } from "@dreamspan/shared/chat.ts"
import type { LiveSidecarState } from "../session.ts"

export interface DisplayStage {
  readonly id: string
  readonly name: string
  readonly kind: "reply" | "stage"
  readonly position: "upstream" | "reply" | "downstream" | "background"
  readonly status: "running" | "done" | "failed" | "stopped"
  readonly stepCount?: number
  readonly after: ReadonlyArray<string>
  readonly hasContext: boolean
  /** Live status line or failure text for running/failed background stages. */
  readonly liveLabel?: string
  /** Live streamed steps on a running/failed background stage. */
  readonly liveSteps?: ReadonlyArray<RolloutStep>
  /** True when only legacy phase metadata exists (no real workflow stageId). */
  readonly legacyPhase?: "prep" | "write" | "post" | "sidecar"
}

export interface StageBands {
  readonly preWrite: ReadonlyArray<DisplayStage>
  readonly postWrite: ReadonlyArray<DisplayStage>
  readonly background: ReadonlyArray<DisplayStage>
}

interface ExecutedFallback {
  readonly id: string
  readonly name: string
  readonly phase: "post" | "sidecar"
  readonly after?: ReadonlyArray<string>
  readonly stepCount?: number
}

/**
 * Merges live streaming stages, persisted `version.stages`, live async sidecar states, and
 * legacy fallbacks into a single ordered list of display stages without duplicate IDs.
 */
export function mergeDisplayStages(input: {
  readonly version: Pick<Version, "status" | "stages" | "splitPhases">
  readonly liveStages: ReadonlyArray<VersionStage> | null
  readonly liveSidecars: ReadonlyArray<LiveSidecarState>
  readonly executedFallback?: ReadonlyArray<ExecutedFallback>
}): StageBands {
  const { version, liveStages, liveSidecars, executedFallback = [] } = input
  const generating = version.status === "generating"
  const byId = new Map<string, DisplayStage>()

  const put = (stage: DisplayStage) => {
    const prev = byId.get(stage.id)
    byId.set(
      stage.id,
      prev
        ? {
            ...prev,
            ...stage,
            after: stage.after.length > 0 ? stage.after : prev.after,
            hasContext: stage.hasContext || prev.hasContext
          }
        : stage
    )
  }

  // 1. Base blocking + persisted background stages from live stream or persisted Version.stages.
  const baseSource = generating && liveStages && liveStages.length > 0 ? liveStages : (version.stages ?? [])
  for (const s of baseSource) {
    put({
      id: s.id,
      name: s.name,
      kind: s.kind,
      position: s.position,
      status: s.status,
      ...(s.stepCount !== undefined ? { stepCount: s.stepCount } : {}),
      after: s.after ?? [],
      hasContext: s.hasContext ?? true
    })
  }

  // 2. Fallback for older legacy compressed rows predating `sent_meta_json.stages`.
  if (baseSource.length === 0) {
    const blockingStatus: "running" | "done" | "failed" =
      version.status === "generating" ? "running" : version.status === "failed" ? "failed" : "done"
    if (version.splitPhases?.includes("prep")) {
      put({
        id: "prep",
        name: "Prep",
        kind: "stage",
        position: "upstream",
        status: blockingStatus,
        after: [],
        hasContext: true,
        legacyPhase: "prep"
      })
    }
    if (
      version.splitPhases?.includes("write") &&
      (version.splitPhases.includes("prep") || version.splitPhases.includes("post"))
    ) {
      put({
        id: "write",
        name: "Reply",
        kind: "reply",
        position: "reply",
        status: blockingStatus,
        after: version.splitPhases.includes("prep") ? ["prep"] : [],
        hasContext: true,
        legacyPhase: "write"
      })
    }
    const postFallbacks = executedFallback.filter((s) => s.phase === "post")
    if (postFallbacks.length > 0) {
      for (const pf of postFallbacks) {
        put({
          id: pf.id,
          name: pf.name,
          kind: "stage",
          position: "downstream",
          status: blockingStatus,
          after: [],
          hasContext: true
        })
      }
    } else if (version.splitPhases?.includes("post")) {
      put({
        id: "post",
        name: "Post-sync",
        kind: "stage",
        position: "downstream",
        status: blockingStatus,
        after: [],
        hasContext: true,
        legacyPhase: "post"
      })
    }
  }

  // 2b. Merge client-remembered completed background stages (bridges live `Sidecar(done)` until Reload arrives).
  for (const sf of executedFallback.filter((s) => s.phase === "sidecar")) {
    if (!byId.has(sf.id)) {
      put({
        id: sf.id,
        name: sf.name,
        kind: "stage",
        position: "background",
        status: "done",
        ...(sf.stepCount !== undefined ? { stepCount: sf.stepCount } : {}),
        after: sf.after ?? [],
        hasContext: true
      })
    }
  }

  // 3. Overlay live running/failed background stages (always freshest).
  for (const sc of liveSidecars) {
    const id = sc.stageId ?? "sidecar"
    const status: DisplayStage["status"] =
      sc.status === "running"
        ? "running"
        : sc.status === "failed"
          ? "failed"
          : sc.status === "stopped"
            ? "stopped"
            : "done"
    const liveStepCount = sc.steps
      ? sc.steps.filter((s) => s.kind === "tool" || s.kind === "refusal_branch" || s.asked === true).length
      : undefined
    put({
      id,
      name: sc.stageName ?? sc.stageId ?? "Sidecar",
      kind: "stage",
      position: "background",
      status,
      ...(liveStepCount !== undefined ? { stepCount: liveStepCount } : {}),
      after: sc.after ?? [],
      hasContext: status !== "running",
      ...(sc.label ? { liveLabel: sc.label } : {}),
      ...(sc.steps ? { liveSteps: sc.steps } : {})
    })
  }

  const all = [...byId.values()]
  return {
    preWrite: all.filter((s) => s.position === "upstream" || s.position === "reply"),
    postWrite: all.filter((s) => s.position === "downstream"),
    background: all.filter((s) => s.position === "background")
  }
}

/**
 * Groups stages within a band into topological execution waves using their `after` dependencies
 * restricted to stages present in the band. Waves with 2+ stages represent parallel execution.
 */
export function groupStagesIntoWaves<T extends { readonly id: string; readonly after: ReadonlyArray<string> }>(
  stages: ReadonlyArray<T>
): ReadonlyArray<ReadonlyArray<T>> {
  if (stages.length <= 1) return stages.length === 1 ? [[stages[0]!]] : []
  const ids = new Set(stages.map((s) => s.id))
  const pending = new Set(ids)
  const waves: Array<Array<T>> = []
  while (pending.size > 0) {
    const ready = stages.filter((s) => pending.has(s.id) && s.after.every((dep) => !ids.has(dep) || !pending.has(dep)))
    if (ready.length === 0) {
      waves.push(stages.filter((s) => pending.has(s.id)))
      break
    }
    waves.push(ready)
    for (const s of ready) pending.delete(s.id)
  }
  return waves
}

/** Partitions a flat list of `RolloutStep`s into per-stage buckets for a band. */
export function partitionStepsForBand(
  steps: ReadonlyArray<RolloutStep> | null,
  bandStages: ReadonlyArray<DisplayStage>,
  bandPositions: ReadonlySet<DisplayStage["position"]>
): {
  readonly byStage: ReadonlyMap<string, ReadonlyArray<RolloutStep>>
  readonly untagged: ReadonlyArray<RolloutStep>
  readonly total: number
} {
  const byStage = new Map<string, Array<RolloutStep>>()
  for (const s of bandStages) byStage.set(s.id, [])
  const untagged: Array<RolloutStep> = []
  if (steps) {
    for (const step of steps) {
      if (step.stage) {
        if (!bandPositions.has(step.stage.position)) continue
        let bucket = byStage.get(step.stage.id)
        if (!bucket) {
          bucket = []
          byStage.set(step.stage.id, bucket)
        }
        bucket.push(step)
      } else if (bandPositions.has("upstream") || bandPositions.has("reply")) {
        untagged.push(step)
      }
    }
  }
  // Live streamed steps on running/failed background stages override empty stored steps.
  for (const s of bandStages) {
    if (s.liveSteps && s.liveSteps.length > 0 && (byStage.get(s.id)?.length ?? 0) === 0) {
      byStage.set(s.id, [...s.liveSteps])
    }
  }
  let total = untagged.length
  for (const bucket of byStage.values()) total += bucket.length
  return { byStage, untagged, total }
}

export function activeWaveLabel(stages: ReadonlyArray<DisplayStage>, fallback: string): string {
  const running = stages.filter((s) => s.status === "running")
  if (running.length === 0) return fallback
  const names = running.map((s) => s.name)
  if (names.length === 1) return names[0]!
  return `${names.join(", ")} (parallel)`
}

export function finishedBandSummary(
  prefix: string,
  stages: ReadonlyArray<DisplayStage>,
  stepTotal: number,
  spoilerSafe: boolean
): string {
  const stageWord = stages.length === 1 ? stages[0]!.name : `${stages.length} stages`
  const stepsPart = stepTotal > 0 ? ` · ${stepTotal === 1 ? "1 step" : `${stepTotal} steps`}` : ""
  if (spoilerSafe) return `${prefix} · ${stages.length === 1 ? "1 stage" : `${stages.length} stages`} (hidden)`
  return `${prefix} · ${stageWord}${stepsPart}`
}

const countedStep = (step: RolloutStep) => step.kind === "tool" || step.kind === "refusal_branch" || step.asked === true

/** Counts tool/branch/asked steps belonging to a band from loaded/live steps or persisted stage counts. */
export function bandStepCount(
  stages: ReadonlyArray<DisplayStage>,
  stepsLoaded: boolean,
  partitioned: {
    readonly byStage: ReadonlyMap<string, ReadonlyArray<RolloutStep>>
    readonly untagged: ReadonlyArray<RolloutStep>
  },
  fallbackTotal = 0
): number {
  if (stepsLoaded) {
    let n = partitioned.untagged.filter(countedStep).length
    for (const bucket of partitioned.byStage.values()) n += bucket.filter(countedStep).length
    return n
  }
  if (stages.length > 0 && stages.every((s) => s.stepCount !== undefined)) {
    return stages.reduce((sum, s) => sum + (s.stepCount ?? 0), 0)
  }
  return fallbackTotal
}
