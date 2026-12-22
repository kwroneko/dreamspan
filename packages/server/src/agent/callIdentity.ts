import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { ToolResultMessage } from "@earendil-works/pi-ai"
import { SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import { anthropicId } from "../providers/toolLoading.ts"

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

/** The model a turn is from, or a request goes to, as pi-ai compares them. A saved turn has all three. */
export interface ServingModel {
  readonly api?: string | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
}
const sameModel = (a: ServingModel, b: ServingModel) =>
  a.api === b.api && a.provider === b.provider && a.model === b.model

/** The Responses providers whose replayed calls pi-ai shows by `call_id` alone (`OPENAI_TOOL_CALL_PROVIDERS`). */
const SPLIT_ID_PROVIDERS = new Set(["openai", "openai-codex", "opencode"])

/**
 * The id a request to `to` shows for a call `from` made. pi-ai keeps a Responses call as
 * `<call_id>|<item id>` and sends `call_id` alone, and it rewrites the ids of another model's
 * turns to what the wire allows (`transformMessages` and each API's `normalizeToolCallId`). Chat
 * Completions gets the app's own messages (`completionsMessage`), with every id whole. Older
 * Gemini models are shown no id, so for them this is only the name a notice uses.
 */
export const wireCallId = (id: string, from: ServingModel, to: ServingModel): string => {
  const same = sameModel(from, to)
  if (to.api === "openai-responses") {
    const callId = id.split("|")[0]!
    if (same) return callId
    return anthropicId(SPLIT_ID_PROVIDERS.has(to.provider ?? "") ? callId : id).replace(/_+$/, "")
  }
  if (!same && (to.api === "anthropic-messages" || to.api === "google-generative-ai")) return anthropicId(id)
  return id
}

/**
 * The transcript's calls a model may mean by `named`, in order: those with exactly that id, and
 * those a request showed under it. That is what the model of the call's own turn, of any turn
 * after it or `reader` (the next request's) was shown, since notices and earlier arguments keep
 * the names of their time. More than one can't be told apart, also when one has exactly that id,
 * and callers must refuse rather than pick. A script's own calls are only ever named exactly. Only
 * for ids a model gave: records keep and match the whole id.
 */
export const callsNamed = (
  messages: ReadonlyArray<AgentMessage>,
  named: string,
  reader?: ServingModel
): ReadonlyArray<string> => {
  if (named === "") return []
  const exact = named.startsWith(SCRIPT_CALL_PREFIX)
  const readers: Array<ServingModel> = reader ? [reader] : []
  const found = new Set<string>()
  for (const message of messages.toReversed()) {
    if (message.role !== "assistant") continue
    if (!readers.some((known) => sameModel(known, message))) readers.push(message)
    for (const part of message.content.toReversed()) {
      if (part.type !== "toolCall") continue
      if (part.id === named || (!exact && readers.some((to) => wireCallId(part.id, message, to) === named)))
        found.add(part.id)
    }
  }
  return [...found].reverse()
}

/**
 * The id to give `reader` (absent: the model of the last turn) for a call of the transcript: as its
 * request shows it, or whole where that isn't enough to find it.
 */
export const nameOfCall = (messages: ReadonlyArray<AgentMessage>, id: string, reader?: ServingModel) => {
  const from = messages.findLast(
    (m) => m.role === "assistant" && m.content.some((part) => part.type === "toolCall" && part.id === id)
  )
  const last = messages.findLast((m) => m.role === "assistant")
  const to = reader ?? (last?.role === "assistant" ? last : undefined)
  if (from?.role !== "assistant" || to === undefined) return id
  const shown = wireCallId(id, from, to)
  return callsNamed(messages, shown, reader).length === 1 ? shown : id
}

/**
 * A provider's call id, shown back to the model only when it is plain (they're source text). A
 * whole Responses id has its item id after a `|`, which can be long and in base64.
 */
export const plainCallId = (call: string) => /^[A-Za-z0-9_.:-]{1,128}(?:\|[A-Za-z0-9_.:+/=-]{1,512})?$/.test(call)

/** Why `named` can't be used, where it could mean several calls, with the whole ids that mean one; else null. */
export const sharedCallId = (messages: ReadonlyArray<AgentMessage>, named: string): string | null => {
  const calls = callsNamed(messages, named)
  if (calls.length < 2) return null
  const own = calls.filter((id) => plainCallId(id) && callsNamed(messages, id).length === 1)
  const which = plainCallId(named) ? `the id "${named}"` : "that id"
  const use = own.length > 0 ? ` Use the whole id: ${own.map((id) => `"${id}"`).join(" or ")}.` : ""
  const rest = own.length < calls.length ? ` ${own.length > 0 ? "Any other" : "They"} can't be told apart by id.` : ""
  return `More than one call here goes by ${which}.${use}${rest}`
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
