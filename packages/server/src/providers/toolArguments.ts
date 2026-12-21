// Keep the provider's original tool JSON: pi-ai's parsed arguments are repaired
// for streaming previews and cannot prove that a completed response was valid.
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

export const captureToolArguments = () => {
  const argumentsById: Record<string, string> = {}
  const chatIds = new Map<number, string>()
  let duplicateChatCall = false
  const responseIds = new Map<number, string>()
  const anthropicIds = new Map<number, string>()
  const anthropicDeltas = new Set<number>()
  const item = (value: unknown, index?: number) => {
    const call = record(value)
    if (call?.type !== "function_call" || typeof call.call_id !== "string") return
    // pi-ai preserves both Responses identifiers in its normalized ToolCall.id.
    const id = `${call.call_id}|${call.id}`
    if (index !== undefined) responseIds.set(index, id)
    if (typeof call.arguments === "string") argumentsById[id] = call.arguments
  }
  return {
    argumentsById,
    // pi-ai may merge Chat Completions calls by ID even when their stream
    // indexes differ. Repeated deltas at a single index are still one call.
    get duplicateCallIds() {
      return (
        duplicateChatCall || [chatIds, responseIds, anthropicIds].some((ids) => ids.size !== new Set(ids.values()).size)
      )
    },
    observe: (value: unknown) => {
      const event = record(value)
      if (!event) return
      if (typeof event.index === "number") {
        const block = record(event.content_block)
        if (event.type === "content_block_start" && block?.type === "tool_use" && typeof block.id === "string") {
          anthropicIds.set(event.index, block.id)
          argumentsById[block.id] = JSON.stringify(block.input ?? {})
          anthropicDeltas.delete(event.index)
        }
        const delta = record(event.delta)
        const id = anthropicIds.get(event.index)
        if (
          event.type === "content_block_delta" &&
          delta?.type === "input_json_delta" &&
          typeof delta.partial_json === "string" &&
          id !== undefined
        ) {
          argumentsById[id] = (anthropicDeltas.has(event.index) ? (argumentsById[id] ?? "") : "") + delta.partial_json
          anthropicDeltas.add(event.index)
        }
      }
      if (Array.isArray(event.choices)) {
        const calls = record(record(event.choices[0])?.delta)?.tool_calls
        if (Array.isArray(calls)) {
          const named = new Set<string>()
          for (const value of calls) {
            const call = record(value)
            // Some compatible servers omit indexes. Two declarations in one
            // packet still cannot share an ID, even if the adapter merges them.
            if (typeof call?.id === "string" && record(call.function)?.name) {
              if (named.has(call.id)) duplicateChatCall = true
              named.add(call.id)
            }
            if (typeof call?.index !== "number") continue
            if (typeof call.id === "string") chatIds.set(call.index, call.id)
            const id = chatIds.get(call.index)
            const delta = record(call.function)?.arguments
            if (id !== undefined && typeof delta === "string") argumentsById[id] = (argumentsById[id] ?? "") + delta
          }
        }
      }
      if (event.type === "response.output_item.added" || event.type === "response.output_item.done")
        item(event.item, typeof event.output_index === "number" ? event.output_index : undefined)
      if (typeof event.output_index === "number") {
        const id = responseIds.get(event.output_index)
        if (id !== undefined) {
          if (event.type === "response.function_call_arguments.delta" && typeof event.delta === "string")
            argumentsById[id] = (argumentsById[id] ?? "") + event.delta
          if (event.type === "response.function_call_arguments.done" && typeof event.arguments === "string")
            argumentsById[id] = event.arguments
        }
      }
      const output = record(event.response)?.output
      if (Array.isArray(output)) for (const call of output) item(call)
    }
  }
}
