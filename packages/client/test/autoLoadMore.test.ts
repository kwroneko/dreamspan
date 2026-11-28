// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { AutoLoadMore } from "../src/ui/AutoLoadMore.tsx"

class Observer {
  static instances: Array<Observer> = []
  readonly observe = vi.fn()
  readonly disconnect = vi.fn()
  private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void
  readonly options: IntersectionObserverInit
  constructor(callback: Observer["callback"], options: IntersectionObserverInit) {
    this.callback = callback
    this.options = options
    Observer.instances.push(this)
  }
  report(isIntersecting: boolean) {
    this.callback([{ isIntersecting }])
  }
}

let host: HTMLElement
let root: ReturnType<typeof createRoot>
const render = (props: Parameters<typeof AutoLoadMore>[0]) => act(() => root.render(createElement(AutoLoadMore, props)))

beforeEach(() => {
  Observer.instances = []
  vi.stubGlobal("IntersectionObserver", Observer)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  host.style.overflowY = "auto"
  Object.defineProperty(host, "scrollHeight", { value: 800 })
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it("prefetches in the nearest scrollport and accepts only one trigger per page", () => {
  const onLoad = vi.fn()
  render({ hasMore: true, page: 1, onLoad })
  const observer = Observer.instances[0]!
  expect(observer.options).toEqual({ root: host, rootMargin: "0px 0px 600px 0px" })
  expect(observer.observe).toHaveBeenCalledWith(host.querySelector("[data-auto-load-more]"))
  act(() => observer.report(false))
  expect(onLoad).not.toHaveBeenCalled()
  act(() => {
    observer.report(true)
    observer.report(true)
  })
  expect(observer.disconnect).toHaveBeenCalled()
  expect(onLoad).toHaveBeenCalledTimes(1)
  render({ hasMore: true, page: 1, onLoad, pending: true })
  expect(Observer.instances).toHaveLength(1)
  expect(host.textContent).toContain("Loading items")
})

it("skips an overflow container that grows with its contents", () => {
  act(() =>
    root.render(
      createElement(
        "div",
        { style: { overflowY: "auto" } },
        createElement(AutoLoadMore, { hasMore: true, page: 1, onLoad: vi.fn() })
      )
    )
  )
  expect(Observer.instances[0]!.options.root).toBe(host)
})

it("rechecks the edge after a committed page and stops at the end", () => {
  const onLoad = vi.fn()
  render({ hasMore: true, page: 1, onLoad })
  act(() => Observer.instances[0]!.report(true))
  render({ hasMore: true, page: 2, onLoad })
  act(() => {
    Observer.instances[0]!.report(true)
    Observer.instances[1]!.report(true)
  })
  expect(onLoad).toHaveBeenCalledTimes(2)
  render({ hasMore: false, page: 3, onLoad })
  expect(Observer.instances).toHaveLength(2)
  expect(host.querySelector("[data-auto-load-more]")).toBeNull()
})

it("pauses on failure, retries explicitly, and resumes prefetching after success", () => {
  const onLoad = vi.fn()
  const onRetry = vi.fn()
  render({ hasMore: true, page: 1, onLoad })
  const observer = Observer.instances[0]!
  act(() => observer.report(true))
  render({ hasMore: true, page: 1, onLoad, failed: true, onRetry })
  act(() => observer.report(true))
  expect(onLoad).toHaveBeenCalledTimes(1)
  const retry = host.querySelector("button")!
  expect(retry.textContent).toBe("Retry")
  act(() => retry.click())
  expect(onRetry).toHaveBeenCalledOnce()
  render({ hasMore: true, page: 2, onLoad })
  act(() => Observer.instances[1]!.report(true))
  expect(onLoad).toHaveBeenCalledTimes(2)
})
