// Count the same projection as dispatch, without reading media in the database worker.
import { budgetTokens } from "@dreamspan/shared/imageTokens.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { ImageContent, Message, Tool } from "@earendil-works/pi-ai"
import type { AssembledRequest, ModelInput, RequestImage } from "../assembler/types.ts"
import { rolloutPrefix } from "../assembler/wire.ts"
import { CALL_TOOL, dispatcherMessages } from "./dispatcher.ts"
import { liveSuffix } from "./messages.ts"
import type { FrozenTool } from "./tools.ts"
import { forTarget, rolloutRequest } from "./wire.ts"

export const rolloutBudget = (
  target: ModelInput,
  request: AssembledRequest,
  history: ReadonlyArray<AgentMessage>,
  definitions: ReadonlyArray<FrozenTool>,
  nativeScopeKey?: string
) => {
  // Use block identity so no bytes, URLs or labels from a tool can impersonate an attachment.
  const costs = new WeakMap<ImageContent, number>()
  const placeholder = (image: RequestImage): ImageContent => {
    const block: ImageContent = { type: "image", data: "", mimeType: "image/png" }
    // A previous target's last-N decision does not apply to this request.
    const { sent: _sent, ...estimate } = image.estimate ?? { tokens: null, basis: "unknown" as const }
    costs.set(block, budgetTokens(estimate))
    return block
  }
  const base = rolloutPrefix(request, target)
  const prefill = request.prefill && target.prefill !== "tool_schema" ? 1 : 0
  const offset = request.messages.length + prefill - base.context.messages.length
  const messages = base.context.messages.map((message, index): Message => {
    const source = request.messages[index + offset]
    if (message.role !== "user" || !source?.images?.length || source.workshopMessage) return message
    const text =
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content.filter((part) => part.type === "text")
    return { ...message, content: [...text, ...source.images.map(placeholder)] }
  })
  const turns = history.map((turn): AgentMessage =>
    turn.role === "rpUser" && turn.message.images?.length
      ? {
          role: "user",
          timestamp: turn.timestamp,
          content: [{ type: "text", text: turn.message.content }, ...turn.message.images.map(placeholder)]
        }
      : turn
  )
  const suffix = liveSuffix(turns, nativeScopeKey ? { nativeScopeKey } : undefined)
  const dispatch = definitions.some((t) => t.name === CALL_TOOL)
  const declared = dispatch ? definitions.filter((t) => !t.deferred) : definitions
  const wire = rolloutRequest(
    { ...base, context: { ...base.context, messages } },
    target.api,
    forTarget(
      dispatch
        ? dispatcherMessages(
            suffix,
            definitions
              .filter((t) => t.deferred)
              .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters as Tool["parameters"] }))
          )
        : suffix,
      target
    ),
    declared as ReadonlyArray<Tool>,
    { ...target, replayReasoning: true, reasoningTarget: target }
  )
  let imageTokens = 0
  const chat =
    target.api === "openai-completions" ? (wire.payload.messages as Array<Record<string, unknown>>) : undefined
  const text = wire.context.messages.map((message, index) => {
    const content = message.content
    // Only direct content blocks in user messages and results can be images. Tool arguments,
    // including nested objects named "image" or "image_url", are always ordinary text.
    if ((message.role === "user" || message.role === "toolResult") && Array.isArray(content))
      for (const part of content)
        if (part.type === "image") imageTokens += costs.get(part) ?? budgetTokens(undefined)
    if (chat) {
      const item = chat[index]!
      return message.role === "user" && Array.isArray(item.content)
        ? { ...item, content: item.content.map((part) => (part.type === "image_url" ? { type: "image_url" } : part)) }
        : item
    }
    return {
      role: message.role,
      content:
        (message.role === "user" || message.role === "toolResult") && Array.isArray(content)
          ? content.map((part) => (part.type === "image" ? { type: "image" } : part))
          : content,
      ...(message.role === "toolResult" ? { toolCallId: message.toolCallId, isError: message.isError } : {})
    }
  })
  return { imageTokens, messagesText: JSON.stringify(text), systemPrompt: wire.context.systemPrompt ?? "", declared }
}
