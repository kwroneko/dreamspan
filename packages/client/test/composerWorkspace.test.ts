import { expect, it, vi } from "vitest"
import type { ChatSession } from "../src/features/chat/session.ts"
import type { ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { composerWorkspace } from "../src/features/chat/composerWorkspace.ts"

it("keeps a remounted composer's draft queue and in-flight feedback with its session", async () => {
  const session = {} as ChatSession
  const before = composerWorkspace(session, "synthetic-user")
  const oldCallback = before.setError
  const request = before.run("Send", async () => {})
  const after = composerWorkspace(session, "synthetic-user")
  const listener = vi.fn()
  const close = after.subscribe(listener)
  const error = { tag: "BranchChanged", message: "branch changed", problems: [], reason: null }
  oldCallback(error)
  expect(after.draft).toBe(before.draft)
  expect(after.snapshot()).toEqual({ busy: true, error, slow: null })
  expect(listener).toHaveBeenCalledOnce()
  await request
  expect(after.snapshot().busy).toBe(false)
  expect(composerWorkspace({} as ChatSession, "synthetic-user").draft).not.toBe(before.draft)
  close()
})

it("reads once across remounts, and again for a moved tip, branch or new open generation", () => {
  let view = { loading: true, forkId: "fork-1" as ForkId, leafSlotId: "slot-1" as SlotId, opened: 0 }
  const takeBranchStart = vi.fn(() => false)
  const session = { snapshot: () => view, takeBranchStart } as unknown as ChatSession
  const workspace = composerWorkspace(session, "synthetic-user")
  const setFork = vi.spyOn(workspace.draft, "setFork").mockImplementation(() => {})
  workspace.syncFork()
  expect(setFork).not.toHaveBeenCalled()
  view = { ...view, loading: false, opened: 1 }
  workspace.syncFork()
  composerWorkspace(session, "synthetic-user").syncFork()
  expect(setFork).toHaveBeenCalledTimes(1)
  view = { ...view, leafSlotId: "slot-2" as SlotId }
  workspace.syncFork()
  view = { ...view, opened: 2 }
  workspace.syncFork()
  view = { ...view, forkId: "fork-2" as ForkId }
  takeBranchStart.mockReturnValueOnce(true)
  workspace.syncFork()
  expect(setFork).toHaveBeenCalledTimes(4)
  expect(setFork).toHaveBeenLastCalledWith("fork-2", true)
  expect(takeBranchStart).toHaveBeenCalledTimes(4)
})

it("keeps the slow report through quick retries and respects dismissal during a stall", async () => {
  vi.useFakeTimers()
  try {
    const workspace = composerWorkspace({} as ChatSession, "synthetic-user")
    let release!: () => void
    const request = workspace.run(
      "Send",
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    vi.advanceTimersByTime(4999)
    expect(workspace.snapshot().slow).toBeNull()
    vi.advanceTimersByTime(1)
    expect(workspace.snapshot().slow?.report()).toContain("pending")
    release()
    await request
    const saved = workspace.snapshot().slow?.report()
    expect(saved).toContain("finished")
    vi.advanceTimersByTime(1000)
    await workspace.run("Generate", async () => {})
    expect(workspace.snapshot().slow?.report()).toBe(saved)
    const next = workspace.run("Generate", async () => {
      vi.advanceTimersByTime(6000)
      workspace.dismissSlow()
    })
    await next
    expect(workspace.snapshot().slow).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
