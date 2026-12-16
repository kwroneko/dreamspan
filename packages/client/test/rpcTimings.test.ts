import { expect, it, vi } from "vitest"
import { clearPendingRequests, requestStarted, requestEnded, requestTimings } from "../src/rpcTimings.ts"

it("groups only known chat calls by age and drops pending entries on disconnect", () => {
  vi.useFakeTimers()
  try {
    requestStarted("private id", "SaveEditorDraft")
    requestStarted(1, "private extension")
    vi.advanceTimersByTime(4000)
    requestStarted(2, "SaveEditorDraft")
    expect(requestTimings()).toBe("Tab chat RPCs pending: SaveEditorDraft x2 4000ms")
    requestEnded("private id")
    expect(requestTimings()).toContain("pending: SaveEditorDraft 0ms")
    expect(requestTimings()).toContain("Recent slow RPCs: SaveEditorDraft 4000ms")
    clearPendingRequests()
    expect(requestTimings()).toContain("pending: none")
    expect(requestTimings()).not.toContain("private")
    vi.advanceTimersByTime(120000)
    expect(requestTimings()).toBe("Tab chat RPCs pending: none")
  } finally {
    clearPendingRequests()
    vi.useRealTimers()
  }
})
