// Mikuswarm-style mid-rollout refusal fallback mechanics (spec/REFUSAL-RETRY.md §3.3;
// Mikuswarm REFUSAL-HANDLING.md §8.4, §9):
// - Never rewind past an already-delivered message (`rpPosted`) or an irreversible tool call.
// - Read-only (`effect === "read"`) tool calls after the fork point are redo-safe and discarded.
// - When the refused assistant message also carries irreversible sibling tool calls, keep that
//   assistant message in edited form (irreversible siblings + their tool results kept; refused
//   send call, its result, and refused text/thinking stripped) so the retry/fallback model
//   continues naturally from the sibling results.
// - Persist the discarded span as a custom `rpRefusalBranch` transcript message for inspection.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { ChildStep, RefusalBranchStep } from "@dreamspan/shared/agent.ts"
import { detachedLaunch } from "./messages.ts"
import { SEND_MESSAGE, stepsOf } from "./steps.ts"
import type { FrozenTool } from "./tools.ts"

/** Whether a tool call is irreversible for mid-rollout refusal fork points. */
export const isIrreversibleTool = (
  toolName: string,
  tools: ReadonlyArray<{ readonly id: string; readonly effect: string }>
): boolean => {
  if (toolName === SEND_MESSAGE) return true
  const tool = tools.find((t) => t.id === toolName)
  // Unknown tools (e.g. MCP or plugin tools) default to irreversible so we never double-execute.
  return tool === undefined || tool.effect !== "read"
}

/** Calls whose result says something irreversible was done inside them, whatever their own tool is. */
const irreversibleInside = (messages: ReadonlyArray<AgentMessage>): ReadonlySet<string> =>
  new Set(
    messages.flatMap((m) =>
      m.role === "toolResult" && (m.details as { irreversible?: unknown } | null | undefined)?.irreversible === true
        ? [m.toolCallId]
        : []
    )
  )

export interface ForkResult {
  readonly keep: Array<AgentMessage>
  readonly discarded: Array<AgentMessage>
}

/**
 * Compute the Mikuswarm fork point for a soft refusal / empty-body redo inside a rollout.
 * `historical`: index where the current rollout's live turns begin (never rewind earlier).
 * `refusedToolCallId`: when a `send_message` tool call was held and refused, its call id.
 */
export const findRefusalForkPoint = (
  messages: ReadonlyArray<AgentMessage>,
  historical: number,
  tools: ReadonlyArray<{ readonly id: string; readonly effect: string }>,
  refusedToolCallId?: string
): ForkResult => {
  const start = Math.max(0, historical)
  const inside = irreversibleInside(messages.slice(start))
  // Find the refused assistant message (either containing `refusedToolCallId`, or the last assistant turn).
  let refusedAssistantIndex = -1
  if (refusedToolCallId !== undefined) {
    for (let i = messages.length - 1; i >= start; i--) {
      const m = messages[i]!
      if (m.role === "assistant" && m.content.some((p) => p.type === "toolCall" && p.id === refusedToolCallId)) {
        refusedAssistantIndex = i
        break
      }
    }
  } else {
    for (let i = messages.length - 1; i >= start; i--) {
      if (messages[i]!.role === "assistant") {
        refusedAssistantIndex = i
        break
      }
    }
  }

  // Case 1: The refused assistant message has irreversible sibling tool calls (Mikuswarm §8.4, decision 23).
  if (refusedAssistantIndex >= start) {
    const msg = messages[refusedAssistantIndex] as AssistantMessage
    const toolCalls = msg.content.filter((p) => p.type === "toolCall")
    const siblingCalls = toolCalls.filter((p) => p.id !== refusedToolCallId)
    const hasIrreversibleSibling =
      siblingCalls.some((p) => inside.has(p.id) || isIrreversibleTool(p.name, tools)) ||
      messages
        .slice(refusedAssistantIndex + 1)
        .some(
          (m) =>
            m.role === "toolResult" &&
            detachedLaunch(m) &&
            siblingCalls.some((p) => p.id === m.toolCallId && p.name === "agent")
        )
    if (hasIrreversibleSibling) {
      const keptSiblingIds = new Set(siblingCalls.map((p) => p.id))
      // Keep the assistant message in edited form: only sibling tool calls, dropping refused call, text, and thinking.
      const editedAssistant: AssistantMessage = {
        ...msg,
        content: msg.content.filter((p) => p.type === "toolCall" && keptSiblingIds.has(p.id))
      }
      const keep: Array<AgentMessage> = [...messages.slice(0, refusedAssistantIndex), editedAssistant]
      const discarded: Array<AgentMessage> = [
        {
          ...msg,
          content: msg.content.filter((p) => !(p.type === "toolCall" && keptSiblingIds.has(p.id)))
        }
      ]
      for (let i = refusedAssistantIndex + 1; i < messages.length; i++) {
        const tail = messages[i]!
        if (tail.role === "toolResult" && keptSiblingIds.has(tail.toolCallId)) {
          keep.push(tail)
        } else {
          discarded.push(tail)
        }
      }
      return { keep, discarded }
    }
  }

  // Case 2: Rewind to the later of the last delivered message (`rpPosted`) and the last
  // assistant message before the refused turn that executed an irreversible tool call.
  const scanEnd = refusedAssistantIndex >= start ? refusedAssistantIndex : messages.length
  let forkIndex = start
  for (let i = scanEnd - 1; i >= start; i--) {
    const m = messages[i]!
    if (detachedLaunch(m)) {
      // Keep the entire batch, including sibling results after the launch. Provider call
      // IDs can repeat across turns, so never search for the launch by ID alone.
      forkIndex = i + 1
      while (forkIndex < scanEnd && messages[forkIndex]!.role !== "assistant") forkIndex++
      break
    }
    if (m.role === "rpPosted" || (m.role === "rpApp" && m.humanInput)) {
      forkIndex = i + 1
      break
    }
    if (m.role === "assistant") {
      const calls = m.content.filter((p) => p.type === "toolCall")
      if (calls.some((p) => inside.has(p.id) || isIrreversibleTool(p.name, tools))) {
        // Include all toolResult messages belonging to this assistant turn.
        const ids = new Set(calls.map((p) => p.id))
        let end = i + 1
        while (end < scanEnd) {
          const next = messages[end]!
          if (next.role === "toolResult" && ids.has(next.toolCallId)) {
            end++
          } else {
            break
          }
        }
        forkIndex = end
        break
      }
    }
  }

  return {
    keep: messages.slice(0, forkIndex),
    discarded: messages.slice(forkIndex)
  }
}

/** Project discarded rollout messages into compact child steps for inspection in Steps. */
export const projectDiscardedSteps = (
  discarded: ReadonlyArray<AgentMessage>,
  frozenTools: ReadonlyArray<FrozenTool>
): Array<ChildStep> =>
  stepsOf(discarded, frozenTools, true, undefined, true).flatMap((step): Array<ChildStep> => {
    if (step.kind === "thinking" || step.kind === "text") return [step]
    if (step.kind === "tool") {
      const { subagent: _sub, ...childTool } = step
      return [childTool]
    }
    return []
  })

/** Build a persisted `rpRefusalBranch` marker to keep in the transcript (never sent to the LLM). */
export const makeRefusalBranchMessage = (
  branch: Omit<RefusalBranchStep, "kind">
): AgentMessage & { readonly role: "rpRefusalBranch" } => ({
  role: "rpRefusalBranch",
  timestamp: Date.now(),
  branch: { kind: "refusal_branch", ...branch }
})
