// The timeline's history lines (ARCHITECTURE §12 "Context membership"): an imported ST chat
// hidden up to its summary, with nothing cut for size, says the messages above are hidden and
// names the summary sent in their place, with no size claim and no context-size action (owner,
// 2026-11-23); a size cut below a hidden run gets each line at its own place. Synthetic views.
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { droppedReason, historyLines } from "../src/features/chat/historyLines.ts"
import { registerPresentation } from "../src/features/chat/registerPresentation.tsx"
import { messageRows, timelineTransforms } from "../src/features/chat/timelineContributions.tsx"
import type { ChatView } from "../src/features/chat/session.ts"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})

let disposers: Array<() => void>
beforeEach(() => {
  disposers = registerPresentation()
})
afterEach(() => {
  for (const dispose of disposers.reverse()) dispose()
})

const budget = {
  maximum: 1_000_000,
  target: 800_000,
  responseReserve: 4096,
  nonHistoryTokens: 27_880,
  countedInput: 60_085,
  presetName: "Default (built-in)",
  builtinPreset: true,
  origins: {
    context: "upstream" as const,
    reserve: "default" as const,
    target: "default" as const,
    model: { connectionId: "connection-1", modelId: "model-1" }
  }
}

/** A window of the 900-message chat from `from` to its end, the first `hidden` hidden. */
const view = (
  from: number,
  hidden: number,
  start: { depth: number; cutThrough?: number | null; hiddenBefore?: number | null },
  summaryNotes?: ReadonlyArray<string>
) =>
  ({
    entries: Array.from({ length: 900 - from }, (_, k) => ({
      slotId: `slot-${from + k}`,
      depth: from + k,
      contextExcluded: from + k < hidden
    })),
    older: from > 0 ? `slot-${from - 1}` : null,
    newer: null,
    history: {
      budget,
      historyStart: { slotId: `slot-${start.depth}`, ...start },
      summarizedThrough: null,
      ...(summaryNotes ? { summaryNotes } : {})
    }
  }) as unknown as ChatView

const rendered = (v: ChatView) => {
  const lines = historyLines(v, null)
  const rows = timelineTransforms.list().reduce(
    (rows, entry) =>
      entry.transform(rows, {
        view: v,
        lcm: null,
        summaries: false,
        divider: -1,
        historyDivider: lines.size,
        hiddenDivider: lines.hidden
      }),
    messageRows(v.entries)
  )
  const html = (key: string) => {
    const row = rows.find((r) => r.key === key)
    return row ? renderToStaticMarkup(createElement(() => row.render({} as never))) : null
  }
  return { rows, lines, hidden: html("hidden-boundary"), size: html("history-boundary") }
}

it("an imported chat hidden up to #831, nothing cut for size: the hidden line, naming the summary", () => {
  const v = view(800, 831, { depth: 831, cutThrough: null, hiddenBefore: 831 }, ["Summary (from ST)"])
  const { rows, lines, hidden, size } = rendered(v)
  expect(lines).toEqual({ size: -1, hidden: 31 })
  expect(hidden).toContain("Messages above this are hidden. Summary (from ST) is sent in their place.")
  expect(hidden).not.toContain("context")
  expect(hidden).not.toContain("<button")
  expect(size).toBeNull()
  // Right below #831, the last hidden message.
  const at = rows.findIndex((r) => r.key === "hidden-boundary")
  expect(rows[at - 1]!.entry?.slotId).toBe("slot-830")
  expect(rows[at + 1]!.entry?.slotId).toBe("slot-831")
})

it("without a summary sent, it says only that they're hidden", () => {
  const { hidden, size } = rendered(view(800, 831, { depth: 831, cutThrough: null, hiddenBefore: 831 }))
  expect(hidden).toContain("Messages above this are hidden, so they aren’t sent.")
  expect(size).toBeNull()
})

it("a size cut below the hidden run: each line at its own place", () => {
  // Hidden to #831, #832 to #850 cut for size, sent from #851.
  const v = view(800, 831, { depth: 850, cutThrough: 849, hiddenBefore: 831 }, ["Summary (from ST)"])
  const { rows, hidden, size } = rendered(v)
  expect(size).toContain("Messages above this aren’t sent to the model: the model’s context budget allows")
  expect(size).toContain("Change the context size")
  expect(hidden).toContain("Summary (from ST) is sent in their place.")
  const hiddenAt = rows.findIndex((r) => r.key === "hidden-boundary")
  const sizeAt = rows.findIndex((r) => r.key === "history-boundary")
  expect(rows[hiddenAt + 1]!.entry?.slotId).toBe("slot-831")
  expect(rows[sizeAt - 1]!.entry?.slotId).toBe("slot-849")
  expect(rows[sizeAt + 1]!.entry?.slotId).toBe("slot-850")
})

it("a size cut with hidden messages between it and the start puts the size line under the cut", () => {
  // Sent from #860; #840 to #849 cut; #850 to #859 hidden; the run above #840 unknown.
  const v = {
    ...view(800, 0, { depth: 860, cutThrough: 849, hiddenBefore: null }),
    entries: Array.from({ length: 100 }, (_, k) => ({
      slotId: `slot-${800 + k}`,
      depth: 800 + k,
      contextExcluded: 800 + k >= 850 && 800 + k < 860
    }))
  } as unknown as ChatView
  const { rows, hidden } = rendered(v)
  expect(hidden).toBeNull()
  const sizeAt = rows.findIndex((r) => r.key === "history-boundary")
  expect(rows[sizeAt + 1]!.entry?.slotId).toBe("slot-850")
})

it("a context read without the gap keeps the size line at the start", () => {
  const { lines } = rendered(view(800, 0, { depth: 820 }))
  expect(lines).toEqual({ size: 20, hidden: -1 })
})

// Summaries on (owner, 2026-11-29): the messages after the summarized part and before the start
// wait to be summarized, cut by the recent-messages limit, not by a budget they're far below.
it("with summaries on, the reason and the size line name the recent-messages limit, not the budget", () => {
  const base = view(800, 0, { depth: 857, cutThrough: 856, hiddenBefore: null })
  const v = {
    ...base,
    history: { ...base.history, summarizedThrough: 820, recentLimit: { target: 12_000, maximum: 20_000 } }
  } as unknown as ChatView
  const reason = droppedReason(v.history, false)
  expect(reason).toBe(
    "Not sent to the model yet: it's waiting to be summarized. The history sent starts at #858, to fit the limit on recent messages kept as written (at most 20,000 tokens; when it's full, older messages leave until it's down to 12,000)."
  )
  expect(reason).not.toContain("1,000,000")
  const { size } = rendered(v)
  expect(size).toContain("Messages above this aren’t sent to the model yet: they’re waiting to be summarized.")
  expect(size).toContain("up to 20,000 tokens")
  expect(size).not.toContain("context budget")
  expect(size).not.toContain("<button")
})

it("with summaries off, the reason keeps the context budget's wording", () => {
  const v = view(800, 0, { depth: 857, cutThrough: 856, hiddenBefore: null })
  expect(droppedReason(v.history, true)).toBe(
    "Not sent to the model: the history sent starts at #858, to fit the model’s context budget (at most 995,904 tokens of the 1,000,000 window, after 4,096 reserved for the reply; when it's full, older messages leave until it's down to 800,000). Summaries are off, so nothing stands in for it."
  )
  const settingCapped = {
    ...v,
    history: {
      ...v.history,
      budget: { ...budget, maximum: 80_000, target: 64_000, responseReserve: 0 }
    }
  } as unknown as ChatView
  expect(droppedReason(settingCapped.history, true)).toBe(
    "Not sent to the model: the history sent starts at #858, to fit the model’s context budget (at most 80,000 tokens; when it's full, older messages leave until it's down to 64,000). Summaries are off, so nothing stands in for it."
  )
})
