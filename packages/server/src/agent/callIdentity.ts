import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { ToolResultMessage } from "@earendil-works/pi-ai"

/** A receipt belongs to one rollout and call ID. Check the entire turn before dispatch. */
export const registerCalls = (seen: Set<string>, messages: ReadonlyArray<AgentMessage>) => {
  for (const message of messages) {
    if (message.role !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "toolCall") continue
      if (seen.has(part.id)) return false
      seen.add(part.id)
    }
  }
  return true
}

/** Takes an id for a call the app makes itself, from the same set the model's own ids are checked against. */
export const claimCall = (seen: Set<string>, id: string) => {
  if (seen.has(id)) return false
  seen.add(id)
  return true
}

export const DUPLICATE_CALL =
  "The model reused a tool call ID in this run. Regenerate the reply to avoid replaying the wrong action."

/** A send may split one assistant turn across several posted versions. */
export const firstTurnAfter = (messages: ReadonlyArray<AgentMessage>, after: number) => {
  if (messages[after]?.role !== "toolResult") return after + 1
  let start = after
  while (start > 0 && messages[start]?.role !== "assistant") start--
  return start
}

/** Legacy turns may have duplicate IDs, duplicate results or a result for another tool.
 * Omit ambiguous exchanges. Across turns, match only within the call's own turn. */
export const turnResults = (messages: ReadonlyArray<AgentMessage>, index: number) => {
  const turn = messages[index]
  const calls = new Map<string, string>()
  const ambiguous = new Set<string>()
  const results = new Map<string, { index: number; message: ToolResultMessage }>()
  if (turn?.role === "assistant") {
    for (const part of turn.content) {
      if (part.type !== "toolCall") continue
      if (calls.has(part.id)) ambiguous.add(part.id)
      calls.set(part.id, part.name)
    }
    for (let at = index + 1; at < messages.length; at++) {
      const message = messages[at]!
      if (message.role === "assistant" || message.role === "rpUser" || message.role === "user") break
      if (message.role !== "toolResult") continue
      const id = message.toolCallId
      if (results.has(id) || calls.get(id) !== message.toolName) ambiguous.add(id)
      if (!ambiguous.has(id)) results.set(id, { index: at, message })
    }
    for (const id of ambiguous) results.delete(id)
  }
  return { results, ambiguous }
}
