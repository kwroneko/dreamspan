import type { TimelineInputV1, TimelineRowV1, TimelineTransformV1 } from "../../../../plugin-api/src/display.ts"

const boundary = (rows: ReadonlyArray<TimelineRowV1>, input: TimelineInputV1, index: number) => {
  const entry = input.entries[index]
  const depth = entry && (entry.position ?? entry.depth)
  if (depth === undefined) return rows.length
  const at = rows.findIndex((row) => row.from <= row.to && row.to >= depth)
  return at < 0 ? rows.length : at
}
export const mergeTimeline = {
  api: 1,
  id: "timeline.merges",
  order: 5,
  source: import.meta.url,
  transform: ({ rows }) =>
    rows.some((row) => row.entry?.version?.origin === "merge")
      ? rows.map((row) =>
          row.entry?.version?.origin === "merge"
            ? { ...row, estimate: 64, body: { kind: "merge", ref: row.entry.slotId } }
            : row
        )
      : rows
} satisfies TimelineTransformV1
export const historyTimeline = {
  api: 1,
  id: "timeline.history-budget",
  order: 10,
  source: import.meta.url,
  transform: (input) => {
    const hidden = input.hiddenDivider ?? -1
    if ((input.historyDivider < 0 && hidden < 0) || !input.hasBudget || input.assemblyError) return input.rows
    const rows = [...input.rows]
    // Each line at its own place: the hidden one first, so a size line below it keeps its index.
    if (hidden >= 0)
      rows.splice(boundary(rows, input, hidden), 0, {
        key: "hidden-boundary",
        estimate: 48,
        from: Infinity,
        to: -1,
        body: { kind: "hidden-history" }
      })
    if (input.historyDivider >= 0)
      rows.splice(boundary(rows, input, input.historyDivider), 0, {
        key: "history-boundary",
        estimate: 64,
        from: Infinity,
        to: -1,
        body: { kind: "history" }
      })
    return rows
  }
} satisfies TimelineTransformV1
export const lcmTimeline = {
  api: 1,
  id: "timeline.lcm",
  order: 20,
  source: import.meta.url,
  transform: (input) => {
    const { entries, lcm, summaries, divider, historyDivider } = input
    // Where the summarized part of the chat starts, room for the Messages and Summaries tabs
    // (owner, 2026-11-30): the bar rests here and sticks below the chat's header while the
    // summarized part scrolls under it (ChatPage.tsx `SummaryBar`). With summaries shown it's
    // always their start; with the messages, when the first message loaded is summarized.
    const first = entries[0]
    const start =
      !!lcm?.layer.length &&
      first !== undefined &&
      (summaries
        ? lcm.layer[0]!.from <= (entries.at(-1)!.position ?? entries.at(-1)!.depth) + 1
        : (first.position ?? first.depth) <= lcm.cursor)
    const top: ReadonlyArray<TimelineRowV1> = start
      ? [{ key: "lcm-tabs", estimate: 36, from: Infinity, to: -1, body: { kind: "lcm-tabs" } }]
      : []
    if ((divider < 0 || !lcm) && (!summaries || !lcm?.layer.length)) return start ? [...top, ...input.rows] : input.rows
    const original = [...input.rows]
    if (divider >= 0 && lcm) {
      let at = boundary(original, input, divider)
      if (divider === historyDivider && original[at - 1]?.key === "history-boundary") at--
      original.splice(at, 0, {
        key: "lcm-boundary",
        estimate: 44,
        from: lcm.cursor + 1,
        to: -1,
        body: { kind: "lcm-boundary" }
      })
    }
    const layer = summaries
      ? (lcm?.layer ?? []).filter(
          (s) => s.from <= (entries.at(-1) ? (entries.at(-1)!.position ?? entries.at(-1)!.depth) : -1) + 1
        )
      : []
    const result: TimelineRowV1[] = []
    let next = 0
    const append = () => {
      const summary = layer[next++]!
      result.push({
        key: summary.id,
        estimate: 64,
        from: summary.from - 1,
        to: summary.to - 1,
        lastSlotId: summary.lastSlotId,
        body: { kind: "summary", ref: summary.id }
      })
    }
    for (const row of original) {
      while (next < layer.length && layer[next]!.from - 1 <= row.from) append()
      if (
        !row.entry ||
        !layer.some(
          (s) =>
            (row.entry!.position ?? row.entry!.depth) >= s.from - 1 && (row.entry!.position ?? row.entry!.depth) < s.to
        )
      )
        result.push(row)
    }
    while (next < layer.length) append()
    return [...top, ...result]
  }
} satisfies TimelineTransformV1
// Between level-1 summaries' messages in the Messages view (owner, 2026-11-30): a line under a
// group's last message naming the summary above, and one over the next group's first naming the
// summary below. Only where a group really ends or starts: a window that begins or ends inside a
// group shows no line at that edge. Each goes right beside its message, so other lines (the
// summary divider) stay between the two.
export const summaryGroupsTimeline = {
  api: 1,
  id: "timeline.summary-groups",
  order: 25,
  source: import.meta.url,
  transform: (input) => {
    const groups = input.lcm?.groups
    if (input.summaries || !groups?.length) return input.rows
    let g = 0
    /** The group a message at this zero-based position belongs to, -1: none; positions only increase. */
    const groupAt = (position: number) => {
      while (g < groups.length && groups[g]!.to - 1 < position) g++
      return g < groups.length && groups[g]!.from - 1 <= position ? g : -1
    }
    const line = (at: number, edge: "start" | "end"): TimelineRowV1 => ({
      key: `summary-${edge}-${groups[at]!.id}`,
      estimate: 28,
      from: Infinity,
      to: -1,
      body: { kind: `summary-${edge}`, ref: groups[at]!.id }
    })
    const result: TimelineRowV1[] = []
    /** Where a line under the previous message goes, its group and its position. */
    let afterPrevious = -1
    let previous = -1
    let previousPosition = -1
    for (const row of input.rows) {
      if (!row.entry) {
        result.push(row)
        continue
      }
      const position = row.entry.position ?? row.entry.depth
      const group = groupAt(position)
      if (group !== previous || afterPrevious < 0) {
        if (afterPrevious >= 0 && previous >= 0) result.splice(afterPrevious, 0, line(previous, "end"))
        if (group >= 0 && (afterPrevious >= 0 || position === groups[group]!.from - 1))
          result.push(line(group, "start"))
      }
      result.push(row)
      afterPrevious = result.length
      previous = group
      previousPosition = position
    }
    if (previous >= 0 && previousPosition === groups[previous]!.to - 1)
      result.splice(afterPrevious, 0, line(previous, "end"))
    return result
  }
} satisfies TimelineTransformV1
export const threadsTimeline = {
  api: 1,
  id: "timeline.threads",
  order: 30,
  source: import.meta.url,
  transform: ({ rows, threads }) => {
    let result = rows
    for (const set of threads) {
      const at = result.findIndex((row) => row.entry?.slotId === set.slotId)
      if (at < 0) continue
      result = [
        ...result.slice(0, at + 1),
        {
          key: `threads-${set.splitId}`,
          estimate: 48,
          from: Infinity,
          to: -1,
          body: { kind: "threads", ref: set.splitId }
        },
        ...result.slice(at + 1)
      ]
    }
    return result
  }
} satisfies TimelineTransformV1
