// Resuming a stopped reply of several stages (spec/PERSISTENT-AGENTS.md): each stage carries on
// from its own part of the turn's transcript. A finished one isn't run again. Pure, as resume.ts is.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { withoutRunRequests, withRunRequest } from "./compaction.ts"
import { registerCalls, DUPLICATE_CALL } from "./callIdentity.ts"
import {
  danglingCalls,
  planResume,
  planStepResume,
  type ResumePlan,
  type StepEdit,
  StepNotResumable
} from "./resume.ts"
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
  readonly blocking?: boolean
  readonly after?: ReadonlyArray<string> | undefined
}

/** Check the workflow and the stage graph before reconstructing manual handoffs. */
export interface SavedPlan {
  readonly key?: string | undefined
  readonly ref?: string | undefined
  readonly stages?: ReadonlyArray<ResumedStage> | undefined
}
export function compatiblePlan(saved: SavedPlan | undefined, key: string, ref: string, doc: WorkflowDoc) {
  return (
    !!saved?.stages?.length &&
    saved.key === key &&
    (!saved.ref || saved.ref === ref) &&
    matchesStageGraph(saved.stages, doc)
  )
}

/** Compare the saved graph before preparing a swipe and again before dispatch. Names may change. */
export const stageGraph = (doc: WorkflowDoc) =>
  doc.stages
    .filter((s) => s.enabled)
    .map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      blocking: s.blocking,
      after: s.after,
      continuity: s.continuity ?? "per_turn",
      handoffs: s.handoffs
    }))

export const matchesStageGraph = (saved: ReadonlyArray<ResumedStage>, doc: WorkflowDoc): boolean => {
  const current = stageGraph(doc)
  return (
    saved.length === current.length &&
    saved.every((stage, i) => {
      const now = current[i]!
      return (
        stage.id === now.id &&
        stage.kind === now.kind &&
        stage.blocking === now.blocking &&
        JSON.stringify(stage.after) === JSON.stringify(now.after) &&
        (!("continuity" in stage) || stage.continuity === now.continuity) &&
        (!("handoffs" in stage) || JSON.stringify(stage.handoffs) === JSON.stringify(now.handoffs))
      )
    })
  )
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
export const stageFinished = (messages: ReadonlyArray<AgentMessage>): boolean => {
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

/** Standalone backgrounds already include their kickoff. Keep summary indexes in that coordinate system. */
export const backgroundCheckpoint = (
  json: string | null,
  stageId?: string
): ReadonlyArray<AgentMessage> | StepNotResumable => {
  try {
    let messages = JSON.parse(json ?? "null") as Array<AgentMessage>
    // The session strips the kickoff and indexes summaries relative to the stage's own messages.
    if (Array.isArray(messages) && (messages[0]?.role as string) === "rpStage") {
      const parts = sliceTranscriptStages(messages)
      if (parts.length !== 1 || parts[0]?.stageId !== stageId)
        return new StepNotResumable("The background stage does not match the saved attempt.")
      messages = withRunRequest({ role: "rpRequest", contract: "sidecar", timestamp: 0 }, parts[0]!.messages)
    }
    // Pi can persist a leading system message. Preserve it so compaction spans retain their indices.
    if (
      !Array.isArray(messages) ||
      (messages.length && messages.find((m) => m.role !== "system")?.role !== "rpRequest")
    )
      return new StepNotResumable("The background stage has no reliable starting point.")
    if (!registerCalls(new Set(), messages)) return new StepNotResumable(DUPLICATE_CALL)
    if (!messages.length || stageFinished(messages)) return messages
    return planResume(JSON.stringify(messages), { prefill: false }).transcript
  } catch {
    return new StepNotResumable("The saved background stage could not be read.")
  }
}

interface StageCut {
  readonly stageId: string
  readonly plan: ResumePlan
}

/** RolloutSteps projects each blocking segment separately, then appends background steps.
 * Only cut the last active stage, where no later stage depends on the discarded work. */
export const stagedStep = (input: {
  readonly transcript: string | null
  /** A stage's tools, its own `run_js` included. */
  readonly tools: (stageId: string) => ReadonlyArray<FrozenTool>
  readonly stageId?: string | undefined
  readonly step: number
  readonly edit: StepEdit | undefined
  readonly versionId: string
  readonly newCallId: string
  readonly signed: boolean
}): StageCut | StepNotResumable => {
  const segments = sliceTranscriptStages(JSON.parse(input.transcript ?? "[]") as Array<AgentMessage>)
  let local = input.step
  for (const segment of segments) {
    if (input.stageId !== undefined && segment.stageId !== input.stageId) continue
    const displayed = input.stageId === undefined ? joinStages([segment]) : segment.messages
    const tools = input.tools(segment.stageId)
    const steps = stepsOf(displayed, tools, true, input.versionId)
    if (local >= steps.length) {
      local -= steps.length
      continue
    }
    if (steps[local]?.kind === "refusal_branch") return new StepNotResumable("Choose a step on the active attempt.")
    if (segment !== segments.at(-1))
      return new StepNotResumable("A later stage has already run. Run this stage again to replace its work.")
    const run = withRunRequest({ role: "rpRequest", timestamp: 0 }, segment.messages)
    // Keep the boundary for exactly the same step indexing (including stray text).
    const marked = input.stageId === undefined ? [displayed[0]!, ...run] : run
    const plan = planStepResume(
      JSON.stringify(marked),
      tools,
      local,
      input.edit,
      input.newCallId,
      input.versionId,
      0,
      input.signed
    )
    if (plan instanceof StepNotResumable) return plan
    const transcript = input.stageId === undefined ? plan.transcript.slice(1) : plan.transcript
    const endings = [FINISH_STAGE, SEND_MESSAGE, NO_REPLY]
    if (
      transcript.some(
        (m) => m.role === "assistant" && m.content.some((p) => p.type === "toolCall" && endings.includes(p.name))
      )
    )
      return new StepNotResumable("Choose a step before the call that ended this stage.")
    if (
      danglingCalls(transcript).length ||
      segment.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.some((p) => p.type === "toolCall" && !endings.includes(p.name) && !plan.keptCalls.includes(p.id))
      )
    )
      return new StepNotResumable("That cut could repeat a tool call. Choose a step after its result.")
    return { stageId: segment.stageId, plan: { ...plan, transcript } }
  }
  return new StepNotResumable("Choose a step in the last blocking stage.")
}

export const planStagedResume = (input: {
  readonly transcript: string | null
  readonly stages: ReadonlyArray<ResumedStage>
  /** The reply's text as the stopped version holds it. */
  readonly content: string
  /** The stages that had sent a request. */
  readonly sent: ReadonlyArray<string>
  readonly completed?: boolean
  readonly chosen?: StageCut | undefined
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
    input.chosen?.stageId !== reply &&
    (input.completed === true ||
      (written !== undefined && stageFinished(written.messages)) ||
      [...segments.map((s) => s.stageId), ...input.sent].some((id) => followsReply(id)))

  const kept: Array<TranscriptStageSegment> = []
  const unfinished: Record<string, ReadonlyArray<AgentMessage>> = {}
  const cut: Array<AgentMessage> = []
  const keptCalls = new Set<string>()
  const cutCalls = new Set<string>()
  for (const segment of segments) {
    const choice = input.chosen?.stageId === segment.stageId ? input.chosen.plan : undefined
    const done = segment.kind === "reply" ? replied : stageFinished(segment.messages)
    let messages = segment.messages
    if (done && !choice) kept.push(segment)
    else {
      const run = withRunRequest({ role: "rpRequest", timestamp: 0 }, segment.messages)
      const plan = choice ?? planResume(JSON.stringify(run), { prefill: false })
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

/** The kept stages' steps, each marked with its stage and named by that stage's tools. */
export const keptStageSteps = (
  segments: ReadonlyArray<TranscriptStageSegment>,
  tools: (stageId: string) => ReadonlyArray<FrozenTool>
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
    return stepsOf(joinStages([segment]), tools(segment.stageId), true).map((step) => ({ ...step, stage }))
  })
}
