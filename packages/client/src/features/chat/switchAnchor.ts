// Which item a switch between Messages and Summaries keys on, and the frame beside opens at
// (owner, 2026-11-30): "topmost visible" picked the item whose bottom barely peeked in under the
// bar, so a switch aligned to the previous summary or message rather than the one being read.
//
// The area read is between the sticky bar's bottom and the list's bottom (the composer's top).
// An item whose top lies in its upper half is being read: the first such is the anchor. With
// none starting there (the reader is partway through a long one), the anchor is the item that
// crosses the line a third of the way down. An item whose top is above the area counts only that
// way, so a sliver at the top never wins. Group lines aren't items (a line belongs to the group
// below it): callers pass messages and summaries only.

export interface Span {
  readonly top: number
  readonly bottom: number
}

/** Pixels a top may sit above the area's top and still count as at it (layout rounding). */
const AT_EDGE = 0.5

/** The index of the anchor among `items` (in order, as laid out) in `area`; -1: none in it. */
export function switchAnchor(items: ReadonlyArray<Span>, area: Span): number {
  const height = area.bottom - area.top
  if (height <= 0) return -1
  const half = area.top + height / 2
  const starting = items.findIndex((item) => item.top >= area.top - AT_EDGE && item.top < half)
  if (starting >= 0) return starting
  const third = area.top + height / 3
  const crossing = items.findIndex((item) => item.top <= third && item.bottom > third)
  if (crossing >= 0) return crossing
  // Nothing there at all (the list ends above the line): the first that starts lower down.
  return items.findIndex((item) => item.top >= area.top - AT_EDGE && item.top < area.bottom)
}
