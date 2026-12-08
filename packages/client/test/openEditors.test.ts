import { describe, expect, it } from "vitest"
import { flushOpenEditors, trackClosingFlush, trackOpenEditor } from "../src/features/editor/openEditors.ts"

describe("openEditors", () => {
  it("awaits in-flight unmount flushes during flushOpenEditors", async () => {
    let finished = false
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = () => {
        finished = true
        resolve()
      }
    })
    const untrack = trackOpenEditor({
      refId: "note-ref",
      flush: () => pending,
      refresh: () => Promise.resolve()
    })
    // Simulate useLeaveGuard unmount cleanup: untrack immediately while flush stays in flight.
    untrack()
    trackClosingFlush(pending)

    let flushed = false
    const waiting = flushOpenEditors().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(finished).toBe(false)
    expect(flushed).toBe(false)

    release()
    await waiting
    expect(finished).toBe(true)
    expect(flushed).toBe(true)
  })
})
