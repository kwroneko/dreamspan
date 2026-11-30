// The lines between level-1 summaries' messages in the Messages view (SummaryGroupHeader.tsx,
// timelineParts.ts summaryGroupsTimeline). Synthetic rows only.
import { expect, it } from "vitest"
import type { LcmSummary } from "@dreamspan/shared/lcm.ts"
import type { TimelineInputV1, TimelineRowV1 } from "../../plugin-api/src/display.ts"
import { summaryGroupsTimeline } from "../src/features/chat/timelineParts.ts"
import { summaryGroups } from "../src/features/chat/SummaryGroupHeader.tsx"

const message = (position: number): TimelineRowV1 => ({
  key: `slot-${position}`,
  estimate: 160,
  from: position,
  to: position,
  entry: { slotId: `slot-${position}`, depth: position, position, version: null }
})
const divider: TimelineRowV1 = { key: "lcm-boundary", estimate: 44, from: 0, to: -1, body: { kind: "lcm-boundary" } }

const run = (
  rows: ReadonlyArray<TimelineRowV1>,
  groups: NonNullable<TimelineInputV1["lcm"]>["groups"],
  summaries = false
) =>
  (
    summaryGroupsTimeline.transform({
      rows,
      entries: [],
      hasBudget: false,
      assemblyError: false,
      historyDivider: -1,
      divider: -1,
      summaries,
      lcm: { cursor: 0, layer: [], ...(groups ? { groups } : {}) },
      threads: []
    }) as ReadonlyArray<TimelineRowV1>
  ).map((row) => row.key)

const two = [
  { id: "a", from: 1, to: 3 },
  { id: "b", from: 4, to: 5 }
]

it("puts a line under each group's last message and over the next one's first", () => {
  const rows = [0, 1, 2, 3, 4].map(message)
  expect(run([...rows.slice(0, 5), divider, message(5)], two)).toEqual([
    "summary-start-a",
    "slot-0",
    "slot-1",
    "slot-2",
    "summary-end-a",
    "summary-start-b",
    "slot-3",
    "slot-4",
    "summary-end-b",
    "lcm-boundary",
    "slot-5"
  ])
})

it("shows no line at a window edge inside a group", () => {
  expect(run([1, 2, 3].map(message), two)).toEqual(["slot-1", "slot-2", "summary-end-a", "summary-start-b", "slot-3"])
})

it("shows nothing in the Summaries view or without groups", () => {
  const rows = [0, 1, 2].map(message)
  expect(run(rows, two, true)).toEqual(["slot-0", "slot-1", "slot-2"])
  expect(run(rows, undefined)).toEqual(["slot-0", "slot-1", "slot-2"])
})

const summary = (id: string, level: number, from: number, to: number, extra: Partial<LcmSummary> = {}) =>
  ({ id, level, from, to, status: "complete", children: [], ...extra }) as unknown as LcmSummary

it("groups the level-1 summaries, naming the higher level that condenses one", () => {
  const top = summary("top", 2, 1, 20)
  const layer = [top, summary("c", 1, 21, 30)]
  const coverage = [
    top,
    summary("a", 1, 1, 10),
    summary("b", 1, 11, 20),
    summary("bad", 1, 31, 40, { status: "failed" }),
    summary("old", 1, 11, 20, { status: "superseded" })
  ]
  expect(summaryGroups(coverage, layer)).toEqual([
    { id: "a", from: 1, to: 10, into: { level: 2, from: 1, to: 20 } },
    { id: "b", from: 11, to: 20, into: { level: 2, from: 1, to: 20 } },
    { id: "c", from: 21, to: 30, into: null }
  ])
})

it("uses the layer's level 1 summaries before coverage has loaded", () => {
  expect(summaryGroups([], [summary("a", 1, 1, 10)]).map((g) => g.id)).toEqual(["a"])
  expect(summaryGroups([], [summary("top", 2, 1, 10)])).toEqual([])
})
