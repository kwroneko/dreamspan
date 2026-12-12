// Include the preset's prefill at the start of the saved reply (ST's "Start reply with"):
// registered before `reply-sections` so a prefilled opening tag (`<think>`) parses naturally
// from the stream, and runs after `emptyAfterPrefill` so an empty model response still fails.
import type { ReplyParser } from "./replySections.ts"

/**
 * Joins the untrimmed expanded prefill (`expanded`) with the model's first text chunk (`chunk`),
 * avoiding duplicate whitespace when trailing spaces/newlines were trimmed for the wire (`wire`)
 * and the model emitted matching leading whitespace of its own.
 */
export const joinPrefill = (expanded: string, wire: string, chunk: string): string => {
  const trimmed = expanded.slice(wire.length)
  if (!trimmed) return expanded + chunk
  let overlap = Math.min(trimmed.length, chunk.length)
  while (overlap > 0 && !chunk.startsWith(trimmed.slice(trimmed.length - overlap))) overlap--
  return expanded.slice(0, expanded.length - overlap) + chunk
}

export const prefillPrefixParser: ReplyParser = {
  id: "prefill-prefix",
  create: ({ request, generation }) => {
    if (request.initial) return null
    const prefix = generation.request.replyPrefix
    const wire = generation.request.prefill
    if (!prefix || !wire) return null
    let first = true
    return {
      push: (chunk) => {
        if (!first || typeof chunk !== "string" || chunk === "") return [chunk]
        first = false
        return [joinPrefill(prefix, wire, chunk)]
      },
      end: () => []
    }
  }
}
