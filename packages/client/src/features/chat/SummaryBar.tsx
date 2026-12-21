// The Messages and Summaries bar over the chat's summarized part (owner, 2026-11-30): "one bar
// that sticks just below the chat header while the user scrolls through the summarized area,
// and stops at the end of that area, like a sticky section header". The rows are placed by the
// virtualizer and come and go as they scroll, so the bar isn't one of them: a layer as tall as
// the summarized rows holds it, and it sticks to the top of the list inside that layer, which
// is where it stops. It rests over the room the timeline keeps for it at the part's start
// (timelineParts.ts `lcm-tabs`), so nothing moves when it shows; what it covers while stuck is
// what scrolls under it, and a switch lands what it goes to just below it.
//
// A switch keeps the reader's place: from the messages, at the summary over the message being
// read; from the summaries, at the first message of the summary being read (switchAnchor.ts says
// which one that is). One outside the summarized part stays where it is on screen.
import type { PathEntry, SlotId } from "@dreamspan/shared/chat.ts"
import type { LcmState } from "@dreamspan/shared/lcm.ts"
import type { CSSProperties, RefObject } from "react"
import { SlotOutlet } from "../../slots.tsx"
import { positionOf } from "./position.ts"
import { timelineSwitchers } from "./presentation.tsx"
import type { ReadingPosition } from "./ChatPage.tsx"
import { type Beside, SUMMARY_BAR_CLASS, type SummaryStages } from "./SummaryTabs.tsx"
import type { TimelineRow } from "./timelineContributions.tsx"
import { switchAnchor } from "./switchAnchor.ts"

/** Where a list showing the messages or the summaries opens, for the reader's place in this one. */
export interface Arrival {
  /**
   * What it opens at, as a restored reading position does: a message, or a summary (with its
   * last message for the window), its top just below the bar or where it is on screen now.
   */
  readonly reading: ReadingPosition
  /** What flashes there (jumpFlash.ts); null: the reader's own place, nothing new to find. */
  readonly flash: { readonly summary: string } | { readonly slot: SlotId } | null
  /** Its message isn't in the loaded window: the window opens at it. */
  readonly open: boolean
}

/** The first and last rows of the summarized part in the timeline; null: none of it is loaded. */
export function summarizedRows(rows: ReadonlyArray<TimelineRow>, cursor: number | null) {
  const inPart = (row: TimelineRow) =>
    row.key === "lcm-tabs" ||
    row.body?.kind === "summary" ||
    // The lines between summaries' groups of messages (timeline.summary-groups).
    row.body?.kind === "summary-start" ||
    row.body?.kind === "summary-end" ||
    (row.entry !== undefined && cursor !== null && positionOf(row.entry) <= cursor)
  const first = rows.findIndex(inPart)
  if (first < 0) return null
  let last = first
  for (let i = rows.length - 1; i > first; i--)
    if (inPart(rows[i]!)) {
      last = i
      break
    }
  return { first, last }
}

/** A summary in sight in the list, not one inside another's expansion. */
const topLevel = (element: Element) => element.parentElement?.closest("[data-timeline-summary]") == null

/**
 * The item of `selector`'s (not inside a summary's expansion) the reader is reading
 * (`switchAnchor`): in the area between the bar's bottom and the list's bottom, the composer's top.
 */
const anchorIn = (list: HTMLElement, bar: HTMLElement | null, selector: string) => {
  const box = list.getBoundingClientRect()
  const barBox = bar?.getBoundingClientRect()
  const covered = barBox !== undefined && barBox.bottom > box.top && barBox.top < box.bottom
  const area = { top: covered ? Math.max(box.top, barBox.bottom) : box.top, bottom: box.bottom }
  const items = [...list.querySelectorAll<HTMLElement>(selector)].filter(topLevel)
  return items[
    switchAnchor(
      items.map((item) => item.getBoundingClientRect()),
      area
    )
  ]
}

/**
 * Where a list showing the summaries (`to`) or the messages should open for the message or
 * summary being read in this one (`anchorIn`), which shows the summaries when `shown`. The
 * other view: the summary over that message, or that summary's first message, at the top just
 * below the bar. The same view (the frame beside): that message or summary where it is now.
 * Anything outside the summarized part: where it is now. `key`: the reading position's own.
 */
export function placeFor(
  list: HTMLElement,
  bar: HTMLElement | null,
  {
    shown,
    to,
    entries,
    lcm,
    cursor,
    key
  }: {
    readonly shown: boolean
    readonly to: boolean
    readonly entries: ReadonlyArray<PathEntry>
    readonly lcm: Pick<LcmState, "layer"> | null
    readonly cursor: number | null
    readonly key: string
  }
): Arrival | null {
  const box = list.getBoundingClientRect()
  const room = bar?.offsetHeight ?? 0
  const top = anchorIn(list, bar, shown ? "article[data-slot], [data-timeline-summary]" : "article[data-slot]")
  if (!top) return null
  const now = top.getBoundingClientRect().top - box.top
  const summaryId = top.dataset["timelineSummary"]
  if (summaryId !== undefined) {
    const summary = lcm?.layer.find((s) => s.id === summaryId)
    if (!summary) return null
    if (to)
      return { reading: { key, slot: summary.lastSlotId, summary: summary.id, offset: now }, flash: null, open: false }
    return {
      // The group's "↓ Summarized in …" line over that message at the top, where there is one.
      reading: { key, slot: summary.firstSlotId, offset: room, line: true },
      flash: { slot: summary.firstSlotId },
      open: !entries.some((entry) => entry.slotId === summary.firstSlotId)
    }
  }
  const slot = top.dataset["slot"] as SlotId
  const entry = entries.find((e) => e.slotId === slot)
  const keep: Arrival = { reading: { key, slot, offset: now }, flash: null, open: false }
  if (shown || !to || entry === undefined || cursor === null || positionOf(entry) > cursor) return keep
  const at = positionOf(entry)
  // Summaries' ranges are one-based; positions start at 0.
  const summary = lcm?.layer.find((s) => at >= s.from - 1 && at < s.to)
  return summary
    ? {
        reading: { key, slot: summary.lastSlotId, summary: summary.id, offset: room },
        flash: { summary: summary.id },
        open: false
      }
    : keep
}

/**
 * Where a list showing the summaries opens when another agent's (`next`) take their place
 * (spec/PERSISTENT-AGENTS.md §5): what is being read stays where it is on screen, as the message
 * itself or as the summary that stands in for it there. The Messages view needs none of this:
 * its messages stay, and only the lines between them change.
 */
export function placeForStage(
  list: HTMLElement,
  bar: HTMLElement | null,
  {
    entries,
    lcm,
    next,
    key
  }: {
    readonly entries: ReadonlyArray<PathEntry>
    readonly lcm: Pick<LcmState, "layer"> | null
    readonly next: Pick<LcmState, "layer" | "enabled"> | null
    readonly key: string
  }
): Arrival | null {
  const top = anchorIn(list, bar, "article[data-slot], [data-timeline-summary]")
  if (!top) return null
  const offset = top.getBoundingClientRect().top - list.getBoundingClientRect().top
  const read = lcm?.layer.find((s) => s.id === top.dataset["timelineSummary"])
  const slot = read?.firstSlotId ?? (top.dataset["slot"] as SlotId | undefined)
  if (slot === undefined) return null
  const entry = entries.find((e) => e.slotId === slot)
  const at = read ? read.from - 1 : entry && positionOf(entry)
  const over = next?.enabled && at !== undefined ? next.layer.find((s) => at >= s.from - 1 && at < s.to) : undefined
  return over
    ? { reading: { key, slot: over.lastSlotId, summary: over.id, offset }, flash: null, open: false }
    : { reading: { key, slot, offset }, flash: null, open: entry === undefined }
}

/** The layer over the summarized rows (`top`, `height`) with the sticky bar in it. */
export function SummaryBar({
  area,
  inset,
  bar,
  onSwitch,
  beside,
  stages
}: {
  area: { readonly top: number; readonly height: number }
  /** The rows' own left and width (beside the coverage rail). */
  inset: CSSProperties
  bar: RefObject<HTMLDivElement | null>
  onSwitch: (summaries: boolean) => void
  beside: (summaries: boolean) => Beside | null
  stages?: SummaryStages | undefined
}) {
  return (
    <div
      data-summary-part=""
      data-layout-overlay="sticky: the Messages and Summaries tabs stay in sight over the summarized messages"
      data-layout-audit-ignore="overlay: a sticky section bar over the timeline, its own opaque band, not controls laid on a picture"
      className="pointer-events-none absolute left-0 z-10 w-full"
      style={{ top: area.top, height: area.height, ...inset }}
    >
      <div ref={bar} data-summary-bar="" className={`pointer-events-auto sticky top-0 ${SUMMARY_BAR_CLASS} bg-canvas`}>
        <SlotOutlet slot={timelineSwitchers} props={{ onSwitch, beside, stages }} />
      </div>
    </div>
  )
}
