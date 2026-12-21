// @vitest-environment jsdom
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { AUTO_OPEN, useAutoOpen } from "../src/features/chat/autoOpen.ts"

function Disclosure({ enabled }: { enabled: boolean }) {
  const [chosen, setChosen] = useState<boolean>()
  const automatic = useAutoOpen(true, true, enabled)
  return createElement("button", { onClick: () => setChosen(true) }, String(chosen ?? automatic))
}

it("clears automatic openness when disabled during streaming and preserves a manual choice", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.useFakeTimers()
  const host = document.createElement("div")
  const root = createRoot(host)
  const render = (enabled: boolean) => act(() => root.render(createElement(Disclosure, { enabled })))
  const waitToOpen = () => act(() => void vi.advanceTimersByTime(AUTO_OPEN.afterMs))
  try {
    render(true)
    waitToOpen()
    expect(host.textContent).toBe("true")
    render(false)
    expect(host.textContent).toBe("false")

    render(true)
    expect(host.textContent).toBe("false")
    act(() => host.querySelector("button")!.click())
    waitToOpen()
    render(false)
    expect(host.textContent).toBe("true")
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it("counts the wait for a late summary even when it arrives with the body, then keeps it readable", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.useFakeTimers()
  const host = document.createElement("div")
  const root = createRoot(host)
  function Summary({ streaming, ready }: { streaming: boolean; ready: boolean }) {
    const open = useAutoOpen(streaming, !ready, true, undefined, ready)
    return createElement("span", null, String(open))
  }
  const render = (streaming: boolean, ready: boolean) =>
    act(() => root.render(createElement(Summary, { streaming, ready })))
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
  try {
    render(true, false)
    wait(AUTO_OPEN.afterMs + 1000)
    expect(host.textContent).toBe("false")
    render(true, true)
    expect(host.textContent).toBe("true")
    render(false, true)
    wait(AUTO_OPEN.minOpenMs - 1)
    expect(host.textContent).toBe("true")
    wait(1)
    expect(host.textContent).toBe("false")
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
