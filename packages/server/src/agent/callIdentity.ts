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

/**
 * A call's id as its model knows it. On Responses pi-ai keeps `<call_id>|<item id>` and the wire
 * shows `call_id` alone. Any other API's id is shown as it is, even one with a `|` in it.
 */
const shownId = (api: string | undefined, id: string) =>
  api === "openai-responses" && id.includes("|") ? id.slice(0, id.indexOf("|")) : id

/**
 * The transcript's calls a model means by `named`: the call with exactly that id, else each
 * Responses call the wire shows under it. More than one can't be told apart, and callers must
 * refuse rather than pick. Only for ids a model gave: records keep and match the whole id.
 */
export const callsNamed = (messages: ReadonlyArray<AgentMessage>, named: string): ReadonlyArray<string> => {
  const shown = new Set<string>()
  for (const message of messages) {
    if (message.role !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "toolCall") continue
      if (part.id === named) return [named]
      if (shownId(message.api, part.id) === named) shown.add(part.id)
    }
  }
  return [...shown]
}

/** The id to give a model for a call of the transcript: as the wire shows it, or whole where that isn't enough to find it. */
export const nameOfCall = (messages: ReadonlyArray<AgentMessage>, id: string) => {
  const turn = messages.findLast(
    (m) => m.role === "assistant" && m.content.some((part) => part.type === "toolCall" && part.id === id)
  )
  const shown = turn?.role === "assistant" ? shownId(turn.api, id) : id
  const found = callsNamed(messages, shown)
  return found.length === 1 && found[0] === id ? shown : id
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
