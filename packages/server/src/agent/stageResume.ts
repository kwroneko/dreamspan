// Resuming a stopped reply of several stages (spec/PERSISTENT-AGENTS.md): each stage carries on
// from its own part of the turn's transcript. A finished one isn't run again. Pure, as resume.ts is.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { withoutRunRequests, withRunRequest } from "./compaction.ts"
import { planResume } from "./resume.ts"
import { NO_REPLY, SEND_MESSAGE, stepsOf } from "./steps.ts"
import type { FrozenTool } from "./tools.ts"
import {
  FINISH_STAGE,
  scopedToolCallIdsIn,
  sliceTranscriptStages,
  stageBoundaryMessage,
  toolCallIdsIn,
  type TranscriptStageSegment
} from "./workflowEngine.ts"

/** The stages as the stopped run's snapshot lists them. */
export interface ResumedStage {
  readonly id: string
  readonly kind: "reply" | "stage"
  readonly after?: ReadonlyArray<string> | undefined
  readonly blocking?: boolean | undefined
  readonly continuity?: "persistent" | "per_turn" | undefined
}

/** A matching slug alone cannot authorize replay from a different workflow or predecessor. */
export interface SavedPlan {
  readonly key?: string | undefined
  readonly ref?: string | undefined
  readonly stages?: ReadonlyArray<ResumedStage> | undefined
}
export function compatiblePlan(saved:SavedPlan|undefined,key:string,ref:string,doc:import("@dreamspan/shared/docs/workflow.ts").WorkflowDoc) {
  if(!saved?.stages?.length || saved.key!==key || (saved.ref && saved.ref!==ref)) return false
  const enabled=doc.stages.filter(s=>s.enabled)
  return enabled.length===saved.stages.length && saved.stages.every(old=>{
    const current=enabled.find(stage=>stage.id===old.id)
    return current?.kind===old.kind && (old.blocking===undefined || old.blocking===current.blocking)
      && (old.continuity===undefined || old.continuity===(current.continuity??"per_turn"))
      && JSON.stringify([...(old.after??[])].sort())===JSON.stringify([...current.after].sort())
  })
}

export interface StagedResumePlan {
  /** The finished stages' parts, in order. */
  readonly kept: ReadonlyArray<TranscriptStageSegment>
  /** What each stage that hadn't finished had done, less its failed tail. */
  readonly unfinished: Readonly<Record<string, ReadonlyArray<AgentMessage>>>
  /** The reply was written; only stages after it are left. */
  readonly replied: boolean
  /** The discarded tails as they were stored. */
  readonly cut: ReadonlyArray<AgentMessage>
  /** Tool calls carried on, as receipts name them: their results aren't made again. */
  readonly keptCalls: ReadonlyArray<string>
  /** Tool calls left behind, as effects name them. */
  readonly cutCalls: ReadonlyArray<string>
}

/** Whether a stage's part ends as a finished one's does: by its ending call, or in plain text. */
const finished = (messages: ReadonlyArray<AgentMessage>): boolean => {
  const last = messages.findLast((m) => m.role === "assistant" || m.role === "toolResult")
  if (last?.role === "toolResult") {
    const turn = messages.findLastIndex((m) => m.role === "assistant")
    return messages
      .slice(turn + 1)
      .some((m) => m.role === "toolResult" && !m.isError && [FINISH_STAGE, SEND_MESSAGE, NO_REPLY].includes(m.toolName))
  }
  return (
    last?.role === "assistant" &&
    last.stopReason !== "error" &&
    last.stopReason !== "aborted" &&
    !last.content.some((p) => p.type === "toolCall") &&
    messages.at(-1) === last
  )
}

export const planStagedResume = (input: {
  readonly transcript: string | null
  readonly stages: ReadonlyArray<ResumedStage>
  /** The reply's text as the stopped version holds it. */
  readonly content: string
  /** The stages that had sent a request. */
  readonly sent: ReadonlyArray<string>
}): StagedResumePlan => {
  const segments = input.transcript
    ? sliceTranscriptStages(JSON.parse(input.transcript) as ReadonlyArray<AgentMessage>)
    : []
  const reply = input.stages.find((s) => s.kind === "reply")?.id
  const after = new Map(input.stages.map((s) => [s.id, s.after ?? []]))
  const followsReply = (id: string, seen = new Set<string>()): boolean =>
    (after.get(id) ?? []).some((dep) => {
      if (dep === reply) return true
      if (seen.has(dep)) return false
      seen.add(dep)
      return followsReply(dep, seen)
    })
  const written = segments.find((s) => s.kind === "reply")
  // A plain reply leaves no part of its own: a stage after it having started says it was written.
  const replied =
    input.content.trim() !== "" &&
    ((written !== undefined && finished(written.messages)) ||
      [...segments.map((s) => s.stageId), ...input.sent].some((id) => followsReply(id)))

  const kept: Array<TranscriptStageSegment> = []
  const unfinished: Record<string, ReadonlyArray<AgentMessage>> = {}
  const cut: Array<AgentMessage> = []
  const keptCalls = new Set<string>()
  const cutCalls = new Set<string>()
  for (const segment of segments) {
    const done = segment.kind === "reply" ? replied : finished(segment.messages)
    let messages = segment.messages
    if (done) kept.push(segment)
    else {
      const run = withRunRequest({ role: "rpRequest", timestamp: 0 }, segment.messages)
      const plan = planResume(JSON.stringify(run), { prefill: false })
      messages = withoutRunRequests(plan.transcript)
      if (messages.length > 0) unfinished[segment.stageId] = messages
      cut.push(...plan.cut)
    }
    // Written under the stage's own ids; an older run's under the bare ones.
    const own = new Set(toolCallIdsIn(messages))
    for (const id of [...own, ...scopedToolCallIdsIn(segment.stageId, messages)]) keptCalls.add(id)
    for (const id of toolCallIdsIn(segment.messages)) if (!own.has(id)) cutCalls.add(id).add(`${segment.stageId}:${id}`)
  }
  for (const id of keptCalls) cutCalls.delete(id)
  return { kept, unfinished, replied, cut, keptCalls: [...keptCalls], cutCalls: [...cutCalls] }
}

/** Stage parts as one transcript again. */
export const joinStages = (segments: ReadonlyArray<TranscriptStageSegment>): Array<AgentMessage> =>
  segments.flatMap((s) => [
    stageBoundaryMessage({ stageId: s.stageId, stageName: s.stageName, kind: s.kind }),
    ...s.messages
  ])

/** The kept stages' steps, each marked with its stage. */
export const keptStageSteps = (
  segments: ReadonlyArray<TranscriptStageSegment>,
  tools: ReadonlyArray<FrozenTool>
): Array<RolloutStep> => {
  const replyAt = segments.findIndex((s) => s.kind === "reply")
  return segments.flatMap((segment, at) => {
    const position =
      segment.kind === "reply"
        ? ("reply" as const)
        : replyAt >= 0 && at > replyAt
          ? ("downstream" as const)
          : ("upstream" as const)
    const stage = { id: segment.stageId, name: segment.stageName, kind: segment.kind, position }
    return stepsOf(joinStages([segment]), tools, true).map((step) => ({ ...step, stage }))
  })
}
