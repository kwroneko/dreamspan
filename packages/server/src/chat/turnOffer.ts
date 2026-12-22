// What a turn's stages are offered before anything is assembled or sent: the tools each may use and
// how a reply ends. The generator and the preview of the next request (nextOffer.ts) both decide it
// here, so they can't disagree. Pure: reads are the caller's.
import type { WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import type { McpConnection } from "@dreamspan/shared/mcp.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import type { PlannedStage, ResolvedWorkflowSlots } from "@dreamspan/shared/workflowResolution.ts"
import { outsideEffect } from "../agent/effects.ts"
import type { OutputContract } from "../agent/modes.ts"
import {
  type BoundImageModel,
  type FrozenTool,
  noReplyDefinition,
  type RolloutTool,
  sendMessageDefinition,
  sendMessageWithPresence,
  severalMessageDefinition
} from "../agent/tools.ts"
import { enabledStoryServers, mcpOfferTools, type McpWorkshopEntry, readResultTool } from "../agent/tools/mcp.ts"
import { resolveStageTools } from "../agent/workflowEngine.ts"
import { type ExecutionRegistry, toolForKind } from "../execution.ts"
import type { McpConnectionsShape } from "../mcp/McpConnections.ts"

type ModelPick = { readonly connection: ConnectionId; readonly model: ModelId }

/** What `ReadStoryWorkflow` is asked for a chat with this state. */
export const storyWorkflowOf = (userId: UserId, state: ChatState) => {
  const mainPresetBinding = state.presetBindings[""]
  const mainModelBinding = state.modelBindings[""]
  return {
    userId,
    ...(state.workflowBinding
      ? {
          workflowBinding: {
            ref: state.workflowBinding.ref,
            ...(state.workflowBinding.revision ? { revision: state.workflowBinding.revision as RevisionId } : {})
          }
        }
      : {}),
    ...(state.slotModelBindings ? { slotModelBindings: state.slotModelBindings } : {}),
    ...(state.slotPresetBindings
      ? {
          slotPresetBindings: Object.fromEntries(
            Object.entries(state.slotPresetBindings).map(([k, v]) => [
              k,
              { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
            ])
          )
        }
      : {}),
    ...(state.slotToolBindings ? { slotToolBindings: state.slotToolBindings } : {}),
    mainModelBinding: mainModelBinding ?? null,
    mainPresetBinding:
      mainPresetBinding !== undefined
        ? {
            ref: mainPresetBinding.ref ?? null,
            ...(mainPresetBinding.revision ? { revision: mainPresetBinding.revision as RevisionId } : {}),
            locked: true
          }
        : null
  }
}

/** Resolves each stage's tools for one turn. `legacy`: a chat with its own agent settings and no workflow. */
export const stageToolResolver =
  (turn: {
    readonly execution: ExecutionRegistry["Service"]
    readonly mcp: McpConnectionsShape | undefined
    readonly allMcpConnections: ReadonlyArray<McpConnection>
    readonly chatKind: string
    readonly state: ChatState
    readonly resolvedSlots: ResolvedWorkflowSlots
    readonly imageModelKeys: Readonly<Record<string, string>>
    readonly mainModelChoice: ModelPick | null
    readonly legacy: boolean
  }) =>
  (plannedStage: PlannedStage, stageModelChoice: ModelPick | null) => {
    const { execution, mcp, allMcpConnections, chatKind, state, resolvedSlots, imageModelKeys, mainModelChoice } = turn
    if (turn.legacy && plannedStage.stage.kind === "reply") {
      const legacyMcpChoices = state.agentMcp ?? {}
      const mcpServers = mcp
        ? enabledStoryServers(allMcpConnections, legacyMcpChoices).filter(
            (e) => e.connection.transport !== "stdio" || mcp.localPrograms
          )
        : []
      const base = resolveStageTools({
        plannedStage,
        resolvedSlots,
        imageModelKeys,
        execution,
        chatKind,
        hasReferenceFolder: state.storyReferenceFolder !== undefined,
        mcp: undefined,
        allMcpConnections: [],
        stageModelChoice,
        mainModelChoice,
        allowLegacyImageFallback: true
      })
      const mcpTools = mcp && mcpServers.length > 0 ? mcpOfferTools(mcp, mcpServers) : []
      return {
        ...base,
        availableImageModels: undefined as ReadonlyArray<BoundImageModel> | undefined,
        tools: [
          ...base.tools,
          ...mcpTools,
          ...(mcpTools.length > 0 ? [readResultTool as unknown as RolloutTool<never>] : [])
        ],
        mcpServers,
        mcpChoices: legacyMcpChoices,
        // Legacy branch `ask_helper` reads `state.subagentModels` via SubagentModelsAt (no picksOverride).
        subagentModelPicks: undefined
      }
    }
    const resolved = resolveStageTools({
      plannedStage,
      resolvedSlots,
      imageModelKeys,
      execution,
      chatKind,
      hasReferenceFolder: state.storyReferenceFolder !== undefined,
      ...(mcp ? { mcp } : {}),
      allMcpConnections,
      stageModelChoice,
      mainModelChoice
    })
    return {
      ...resolved,
      availableImageModels: resolved.availableImageModels as ReadonlyArray<BoundImageModel> | undefined
    }
  }

/** The definitions a reply ends with, after its own tools. */
export const replyEndings = (ends: {
  readonly contract: OutputContract
  readonly sendPresence?: "optional" | "required" | undefined
  readonly noReply?: boolean | undefined
}): ReadonlyArray<FrozenTool> =>
  ends.contract === "final_text"
    ? []
    : [
        ends.contract === "several"
          ? severalMessageDefinition
          : ends.sendPresence
            ? sendMessageWithPresence(ends.sendPresence)
            : sendMessageDefinition,
        ...(ends.noReply && ends.contract === "send_message" ? [noReplyDefinition] : [])
      ]

/** How a Reply stage gives its reply. `hasTools`: it's a tool run. `passed`: it already passed here once. */
export const replyTerms = (input: {
  readonly stage: Pick<WorkflowStage, "outputContract">
  readonly state: Pick<ChatState, "sendPresence">
  readonly hasTools: boolean
  readonly passed: boolean
}) => {
  const { stage, state, hasTools, passed } = input
  const raw: OutputContract = stage.outputContract ?? "send_message"
  const sendPresence =
    state.sendPresence === "required" ? ("required" as const) : raw === "final_text" ? undefined : state.sendPresence
  const contract: OutputContract = !hasTools ? "final_text" : sendPresence === "required" ? "send_message" : raw
  const noReply = hasTools && contract === "send_message" && !passed
  return { contract, sendPresence, noReply, endings: replyEndings({ contract, sendPresence, noReply }) }
}

/** Why a reply that says who's in the scene can't be made in this chat, or undefined when it can. */
export const presenceRefusal = (
  state: Pick<ChatState, "contextPerSpeaker">,
  ends: { readonly contract: OutputContract; readonly sendPresence?: "optional" | "required" | undefined }
): string | undefined =>
  ends.sendPresence && ends.contract !== "final_text" && (state.contextPerSpeaker ?? "shared") === "shared"
    ? "Replies that say who's in the scene need Separate contexts. Choose Separate contexts, or set Who's in the scene to Replies don't say."
    : undefined

export const WORKFLOW_GONE = "The workflow bound to this chat is gone or invalid. Choose another."
export const plannerGone = (planner: string) => `The reply planner “${planner}” is unavailable.`

/** The tools of a run that no workflow stage describes, before the chat's grants and `offeredFor`. */
export const unstagedTools = (input: {
  readonly execution: ExecutionRegistry["Service"]
  readonly chatKind: string
  readonly allowsOutside: boolean
  readonly planned: ReadonlyArray<string>
  readonly mcp: McpConnectionsShape | undefined
  readonly mcpServers: ReadonlyArray<McpWorkshopEntry>
}): ReadonlyArray<RolloutTool<never>> => {
  const { execution, chatKind, allowsOutside, planned, mcp, mcpServers } = input
  return [
    ...planned.flatMap((id) => {
      const tool = toolForKind(execution, chatKind, id)
      return tool && (allowsOutside || !outsideEffect(tool.effect)) ? [tool] : []
    }),
    ...(mcp && mcpServers.length ? mcpOfferTools(mcp, mcpServers) : []),
    ...(mcp && mcpServers.length && !allowsOutside ? [readResultTool as unknown as RolloutTool<never>] : [])
  ]
}
