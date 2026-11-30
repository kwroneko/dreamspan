// Where one summary's messages end and the next one's begin, in the Messages view (owner,
// 2026-11-30): two slim lines between level-1 groups, "↑ Summarized in Level 1 · Messages 1–48"
// under the last message of a group and "↓ Summarized in Level 1 · Messages 49–57" over the first
// of the next. Each opens its summary in the Summaries tab and flashes it there.
import type { LcmSummary } from "@dreamspan/shared/lcm.ts"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { flashItem } from "../../ui/reveal.ts"
import { railRows } from "./CoverageRail.tsx"
import { rangeText } from "./lcm.ts"

/** A level-1 summary's messages (one-based positions), and the summary in use over it when that's higher. */
export interface SummaryGroup {
  readonly id: string
  readonly from: number
  readonly to: number
  readonly into: { readonly level: number; readonly from: number; readonly to: number } | null
}

const NONE: ReadonlyArray<SummaryGroup> = []

/**
 * The level-1 summaries over the loaded messages, in path order, without overlaps: the layer's
 * own (known at once, so a summary that just finished shows its group as its messages are marked)
 * and those under a higher level from the window's coverage. Failed and superseded ones hold no
 * messages. Where two overlap (separate contexts), the one the layer uses or the character's own wins.
 */
export function summaryGroups(
  coverage: ReadonlyArray<LcmSummary>,
  layer: ReadonlyArray<LcmSummary>
): ReadonlyArray<SummaryGroup> {
  const inUse = new Set(layer.map((s) => s.id))
  const seen = new Set<string>()
  const level1 = [...layer, ...railRows(coverage, layer)].filter((s) => {
    if (s.level !== 1 || s.status === "failed" || s.status === "superseded" || seen.has(s.id)) return false
    seen.add(s.id)
    return true
  })
  if (level1.length === 0) return NONE
  const rank = (s: LcmSummary) => (inUse.has(s.id) ? 0 : (s.audience?.length ?? 0) > 0 ? 1 : 2)
  const chosen: Array<LcmSummary> = []
  for (const s of [...level1].sort((a, b) => rank(a) - rank(b) || a.from - b.from))
    if (!chosen.some((c) => c.from <= s.to && c.to >= s.from)) chosen.push(s)
  chosen.sort((a, b) => a.from - b.from)
  return chosen.map((s) => {
    const over = inUse.has(s.id) ? undefined : layer.find((l) => l.level > 1 && l.from <= s.from && l.to >= s.to)
    return {
      id: s.id,
      from: s.from,
      to: s.to,
      into: over ? { level: over.level, from: over.from, to: over.to } : null
    }
  })
}

/** How long a click waits for the summary to show in the Summaries tab (a condensed one is read first). */
const WAIT_MS = 3000

/** Flashes the summary's block in the Summaries tab once it's there, bringing it into view. */
function flashInPanel(id: string) {
  const until = performance.now() + WAIT_MS
  const look = () => {
    const row = document.querySelector<HTMLElement>(`li[data-summary="${CSS.escape(id)}"]`)
    if (row?.isConnected && row.getClientRects().length > 0) {
      row.scrollIntoView({ block: "nearest" })
      flashItem(row)
    } else if (performance.now() < until) requestAnimationFrame(look)
  }
  // After the tab has rendered with the summary chosen.
  requestAnimationFrame(look)
}

export function SummaryGroupHeader({
  group,
  edge,
  onOpen
}: {
  group: SummaryGroup
  /** "end": under the group's last message, naming the summary above; "start": over its first. */
  edge: "start" | "end"
  onOpen: (summaryId: string) => void
}) {
  const range = rangeText(group.from, group.to)
  const hint = `${edge === "end" ? "The messages above" : "The messages below"} ${
    edge === "end" ? "went" : "go"
  } into this level 1 summary.${
    group.into
      ? ` It is condensed into level ${group.into.level}, ${rangeText(group.into.from, group.into.to).toLowerCase()}.`
      : ""
  } Opens it in the Summaries tab.`
  return (
    <div data-summary-group={edge} data-summary-id={group.id} className="flex w-full items-center gap-3">
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
      <Tooltip label={hint}>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            onOpen(group.id)
            flashInPanel(group.id)
          }}
          className="flex min-w-0 items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-xs text-muted outline-none hover:bg-hover hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
        >
          <span aria-hidden="true">{edge === "end" ? "↑" : "↓"}</span>
          <span className="min-w-0 truncate">
            Summarized in Level 1 <span aria-hidden="true">·</span> {range}
          </span>
        </button>
      </Tooltip>
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
    </div>
  )
}
