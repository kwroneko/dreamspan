import { budgetTokens } from "@dreamspan/shared/imageTokens.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import type { RecordedAssistant } from "../providers/thinkingBinding.ts"
import {
  activeRunSummaries,
  readableRunSummary,
  visibleToolResult,
  type NativeRunCompaction,
  type RunSummary
} from "./compaction.ts"
import { firstTurnAfter, turnResults } from "./callIdentity.ts"
import { isNudge } from "./messages.ts"
import { messageBounds, NO_REPLY, SEND_MESSAGE } from "./steps.ts"

export type WorkshopMessage = RecordedAssistant | ToolResultMessage | (UserMessage & { readonly tasks?: true })

/** Latest active mid-run native compaction recorded inside `versionId`'s rollout slice, if any. */
export const latestNativeRunCompaction = (
  transcript: ReadonlyArray<AgentMessage>,
  versionId: string
): { readonly summary: RunSummary; readonly compaction: NativeRunCompaction } | null => {
  const { after, through } = messageBounds(transcript, versionId, true)
  const summaries = activeRunSummaries(transcript).filter((s) => s.from > after && s.through <= through + 1)
  for (let i = summaries.length - 1; i >= 0; i--) {
    const s = summaries[i]!
    if (s.nativeCompaction) return { summary: s, compaction: s.nativeCompaction }
  }
  return null
}

/** An earlier reply's trace carries no load points, so none of its summarized scripts is kept. */
const NO_LOADS: ReadonlySet<string> = new Set()

/** A selected reply's own trace, including legacy versions posted by a multi-message run. */
export const workshopHistory = (
  transcript: ReadonlyArray<AgentMessage>,
  versionId: string,
  options?: { readonly nativeScopeKey?: string | null; readonly ignoreNativeCompaction?: boolean }
): ReadonlyArray<WorkshopMessage> => {
  const { after, through } = messageBounds(transcript, versionId, true)
  const summaries = activeRunSummaries(transcript).filter((s) => s.from > after && s.through <= through + 1)
  const summaryAt = new Map(summaries.map((s) => [s.from, s]))
  const output: Array<WorkshopMessage> = []
  const appendSummary = (summary: RunSummary) => {
    for (const part of readableRunSummary(transcript, summary, NO_LOADS)) {
      if (part.role === "toolResult") {
        const { details: _details, ...message } = part
        output.push(message)
      } else if (part.role === "assistant" || part.role === "user") output.push(part)
    }
  }
  for (let i = firstTurnAfter(transcript, after); i <= through && i < transcript.length; i++) {
    const compacted = summaryAt.get(i)
    if (compacted) {
      if (compacted.nativeCompaction) {
        if (options?.ignoreNativeCompaction) {
          // Invalidated mid-run compaction: replay raw steps verbatim.
        } else if (options?.nativeScopeKey && compacted.nativeCompaction.scopeKey === options.nativeScopeKey) {
          // Same-scope native compaction is injected at messages[0] / input[leadingSystem..].
          i = compacted.through - 1
          continue
        } else if (compacted.content.trim().length > 0) {
          appendSummary(compacted)
          i = compacted.through - 1
          continue
        }
        // Opaque foreign compaction (e.g. OpenAI encrypted on another model): fall through to raw steps.
      } else {
        appendSummary(compacted)
        i = compacted.through - 1
        continue
      }
    }
    const turn = transcript[i]!
    if (turn.role === "rpApp" && i > after && (turn.report || turn.humanInput || turn.tasks)) {
      output.push({ role: "user", content: turn.content, timestamp: 0, ...(turn.tasks ? { tasks: true } : {}) })
      continue
    }
    if (turn.role !== "assistant" || isNudge(transcript[i + 1])) continue
    const { results, ambiguous } = turnResults(transcript, i)
    let position = i
    const calls = new Set<string>()
    const content = turn.content.flatMap((part): AssistantMessage["content"] => {
      if (part.type === "thinking" && turn.api !== "openai-completions" && !part.thinkingSignature) return []
      if (part.type !== "toolCall") return i > after ? [part] : []
      if (ambiguous.has(part.id)) return []
      const match = results.get(part.id)
      const at = match?.index ?? position
      if (part.name === SEND_MESSAGE && match) position = match.index + 0.5
      if (at <= after || at > through) return []
      const result = match?.message
      if (part.name === SEND_MESSAGE || part.name === NO_REPLY) {
        if (part.name === SEND_MESSAGE && result && !result.isError && typeof part.arguments.message === "string")
          return [{ type: "text", text: part.arguments.message }]
        return []
      }
      calls.add(part.id)
      return [part]
    })
    if (content.length === 0) continue
    const recorded = turn as RecordedAssistant
    output.push({
      role: "assistant",
      api: turn.api,
      provider: turn.provider,
      model: turn.model,
      usage: turn.usage,
      content,
      // pi-ai skips failed turns, which can still contain a text step or tool call worth replaying.
      stopReason: calls.size ? "toolUse" : "stop",
      timestamp: 0,
      ...(turn.providerThinkingLevel === undefined ? {} : { providerThinkingLevel: turn.providerThinkingLevel }),
      ...(recorded.thinkingRecord === undefined ? {} : { thinkingRecord: recorded.thinkingRecord })
    })
    for (const { message: result } of results.values()) {
      if (!calls.has(result.toolCallId)) continue
      const { details: _details, ...message } = visibleToolResult(result)
      output.push({ ...message, timestamp: 0 })
    }
    for (const part of content) {
      if (part.type !== "toolCall" || results.has(part.id)) continue
      output.push({
        role: "toolResult",
        toolCallId: part.id,
        toolName: part.name,
        content: [{ type: "text", text: "This tool call had no recorded result." }],
        isError: true,
        timestamp: 0
      })
    }
  }
  return output
}

/** Text-only summary models need the call and result together, without signatures or binary payloads. */
export const stageTranscriptText = (message: WorkshopMessage): string =>
  JSON.stringify({
    role: message.role,
    ...(message.role === "toolResult"
      ? { tool: message.toolName, call: message.toolCallId, error: message.isError }
      : {}),
    content:
      typeof message.content === "string"
        ? message.content
        : message.content.flatMap((part): unknown[] =>
            part.type === "text"
              ? [part.text]
              : part.type === "toolCall"
                ? [{ tool: part.name, call: part.id, arguments: part.arguments }]
                : part.type === "image"
                  ? ["[image]"]
                  : []
          )
  })

export const workshopMessageText = (message: WorkshopMessage): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")

/** Include the call arguments in the budget even on assistant turns with no prose. */
export const workshopMessageCost = (
  message: WorkshopMessage,
  count: (text: string) => number,
  imageCost = budgetTokens(undefined)
): number =>
  3 +
  (typeof message.content === "string"
    ? count(message.content)
    : message.content.reduce(
        (tokens, part) =>
          tokens +
          (part.type === "text"
            ? count(part.text)
            : part.type === "toolCall"
              ? count(part.name + JSON.stringify(part.arguments))
              : part.type === "thinking"
                ? count(part.thinking)
                : imageCost),
        0
      ))
