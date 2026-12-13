import type { PathEntry, SlotId } from "@dreamspan/shared/chat.ts"
import type { LcmJob, LcmState, LcmSummary } from "@dreamspan/shared/lcm.ts"
import { describe, expect, it } from "vitest"
import { boundaryIndex } from "../src/features/chat/summaryBoundary.ts"
import type { ChatView } from "../src/features/chat/session.ts"

const entry = (id: string, depth: number, position?: number) =>
  ({ slotId: id as SlotId, depth, ...(position === undefined ? {} : { position }) }) as PathEntry
const summary = { level: 1, from: 1, to: 1, status: "complete", fresh: true, origin: "generated" } as LcmSummary
const job = (status: LcmJob["status"]) => ({ id: `job-${status}`, level: 1, from: 1, to: 2, status }) as LcmJob
const view = (entries: ReadonlyArray<PathEntry>, lcm: Partial<LcmState>, older: SlotId | null = null) =>
  ({
    leafSlotId: "leaf" as SlotId,
    entries,
    older,
    newer: null,
    lcm: { enabled: true, leafSlotId: "leaf", layer: [], failed: [], jobs: [], ...lcm }
  }) as unknown as ChatView

describe("the summary boundary in the message list", () => {
  it("goes after the cursor by display position (spec/MESSAGE-INSERT.md §3.4)", () => {
    // m0, m1, X inserted below m1 (structural depth 2, position 2), m2 (depth 2, position 3).
    const entries = [entry("m0", 0, 0), entry("m1", 1, 1), entry("x", 2, 2), entry("m2", 2, 3)]
    // The cursor on X: by depth it would swallow m2 too.
    expect(boundaryIndex(view(entries, { layer: [summary], cursorDepth: 2, cursorPosition: 2 }))).toBe(3)
    // The cursor on m1, X raw after it.
    expect(boundaryIndex(view(entries, { layer: [summary], cursorDepth: 1, cursorPosition: 1 }))).toBe(2)
  })

  it("compares depths without positions, as before insertions", () => {
    const entries = [entry("m0", 0), entry("m1", 1), entry("m2", 2)]
    expect(boundaryIndex(view(entries, { layer: [summary], cursorDepth: 1 }))).toBe(2)
  })

  it("is omitted when nothing is summarized and no summary work is running, queued or failed", () => {
    const entries = [entry("m0", 0)]
    expect(boundaryIndex(view(entries, { cursorDepth: -1 }))).toBeNull()
    expect(boundaryIndex(view(entries, { cursorDepth: -1, cursorPosition: -1 }))).toBeNull()
  })

  it("still sits at the top when nothing is summarized yet but summary work is active or failed", () => {
    const entries = [entry("m0", 0), entry("m1", 1)]
    expect(boundaryIndex(view(entries, { cursorDepth: -1, jobs: [job("processing")] }))).toBe(0)
    expect(boundaryIndex(view(entries, { cursorDepth: -1, jobs: [job("pending")] }))).toBe(0)
    expect(boundaryIndex(view(entries, { cursorDepth: -1, jobs: [job("failed")] }))).toBe(0)
    expect(boundaryIndex(view(entries, { cursorDepth: -1, failed: [summary] }))).toBe(0)
    expect(boundaryIndex(view(entries, { cursorDepth: -1, jobs: [job("processing")] }, "prev" as SlotId))).toBeNull()
  })
})
