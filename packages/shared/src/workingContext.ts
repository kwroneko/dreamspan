// Pure formatting and token-size helpers for branch-causal working context pins
// (spec/AGENTIC-RP.md §4), shared between server tools, the assembler worker, and the client UI.
import type { WorkingPin } from "./state.ts"

export const approxPinTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4))

const escapeAttr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

const pinAgeLabel = (pinnedAtDepth: number | undefined, currentDepth: number | undefined): string => {
  if (pinnedAtDepth === undefined || currentDepth === undefined) return "active"
  const turns = Math.max(0, currentDepth - pinnedAtDepth)
  if (turns === 0) return "this turn"
  return turns === 1 ? "1 turn ago" : `${turns} turns ago`
}

/** Renders active working pins as the tail `<working_context>` block (spec/AGENTIC-RP.md §4.3). */
export const formatWorkingContext = (
  pins: ReadonlyArray<WorkingPin>,
  budget: number,
  currentDepth: number | undefined,
  countText: (text: string) => number = approxPinTokens
): string => {
  if (pins.length === 0) return ""
  const sized = pins.map((pin) => ({ pin, tokens: countText(pin.content) }))
  const total = sized.reduce((sum, item) => sum + item.tokens, 0)
  const blocks = sized.map(({ pin, tokens }) => {
    const attrs = [
      `id="${escapeAttr(pin.id)}"`,
      `title="${escapeAttr(pin.title)}"`,
      `tokens="${tokens}"`,
      `age="${pinAgeLabel(pin.pinnedAtDepth, currentDepth)}"`,
      ...(pin.source ? [`source="${escapeAttr(pin.source)}"`] : [])
    ].join(" ")
    return `<pin ${attrs}>\n${pin.content}\n</pin>`
  })
  return [
    `<working_context tokens="${total}" budget="${budget}">`,
    "Pinned working references for the current scene. Keep only what is actively needed; unpin or replace stale items when the scene moves on.",
    "",
    ...blocks,
    "</working_context>"
  ].join("\n")
}
