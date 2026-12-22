// @vitest-environment jsdom
// Where stored functions are mounted (spec/JAVASCRIPT.md §9, Editor): beside a stage's Tool calls
// for the story that runs that workflow, beside a workshop's, and the library in settings, all only
// while the server shows the JavaScript settings. Over the real URL. Synthetic data only.
import type { NoteAgent } from "@dreamspan/shared/noteAudience.ts"
import { newWorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router"
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ChatSession } from "../src/features/chat/session.ts"
import { formatPlace, type FunctionsPlace } from "../src/features/functions/place.ts"
import { button, press, settle, shows, text } from "./support/page.ts"

const settings = vi.hoisted(() => ({ enabled: true }))
vi.mock("../src/features/pickers/javaScript.ts", async (original) => ({
  ...(await original<object>()),
  useJavaScriptSettings: () => ({ enabled: settings.enabled, account: null })
}))
vi.mock("../src/features/pickers/workflowSelection.ts", async (original) => ({
  ...(await original<object>()),
  useWorkflowSelection: () => ({ doc: null })
}))
// The setting itself has its own tests, and reads what the server holds.
vi.mock("../src/features/editor/StageJavaScript.tsx", () => ({ StageJavaScript: () => "Tool calls" }))
// So does the panel: here it says what it was opened with, and moves as it would.
vi.mock("../src/features/functions/FunctionsPanel.tsx", async () => {
  const react = await import("react")
  return {
    FunctionsPanel: (props: {
      session: ChatSession | null
      agent: NoteAgent | null
      place: FunctionsPlace
      onPlace: (place: FunctionsPlace) => void
    }) =>
      react.createElement(
        "button",
        {
          "data-panel": `${props.session?.chatId ?? "library"} ${props.agent?.id ?? "-"} ${formatPlace(props.place)}`,
          onClick: () => props.onPlace({ view: "chat", item: { source: "local", name: "check" } })
        },
        "Open check"
      )
  }
})

vi.stubGlobal("scrollTo", () => {})
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", Observer)
vi.stubGlobal("ResizeObserver", Observer)
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { WorkflowEditor } = await import("../src/features/editor/WorkflowEditor.tsx")
const { JavaScriptSetting } = await import("../src/features/chat/JavaScriptSetting.tsx")
const { FunctionLibrarySection, WorkshopFunctions } = await import("../src/features/functions/index.tsx")
const { registerFunctionTests } = await import("../src/features/functions/register.ts")
const { functionTests } = await import("../src/features/functions/testing.ts")
const { TooltipProvider } = await import("../src/ui/Tooltip.tsx")

const chat = (kind: string, cast: object = {}) => {
  const view = { chat: { kind }, cast, forkId: "fork-1" }
  return { chatId: "chat-1", id: "chat-1", subscribe: () => () => {}, snapshot: () => view } as unknown as ChatSession
}
const unread = {}
const loading = { ...chat("rp"), snapshot: () => unread } as unknown as ChatSession
const running = (ref: string) => chat("rp", { workflowBinding: { ref } })
const doc = newWorkflowDoc()
const prep = doc.stages.find((stage) => stage.kind === "stage")!
const reply = doc.stages.find((stage) => stage.kind === "reply")!
const editor = (session: ChatSession | null, refId = "wf") =>
  createElement(WorkflowEditor, { readOnly: true, layout: "column", doc, refId, session })

let host: HTMLElement
let root: Root
let router: ReturnType<typeof makeRouter>
const makeRouter = (page: ReactElement, opened: ReadonlyArray<string>) =>
  createRouter({
    routeTree: createRootRoute({ component: () => createElement(TooltipProvider, null, page) }),
    history: createMemoryHistory({
      initialEntries: [opened.length ? `/?${new URLSearchParams({ open: JSON.stringify(opened) })}` : "/"]
    })
  })
const load = async (page: ReactElement, opened: ReadonlyArray<string> = []) => {
  router = makeRouter(page, opened)
  await act(async () => root.render(createElement(RouterProvider, { key: Math.random(), router } as never)))
  await settle(20)
}
const opened = () => (router.latestLocation.search as { open?: ReadonlyArray<string> }).open ?? []
const panels = () => [...document.querySelectorAll<HTMLElement>("[data-panel]")].map((one) => one.dataset["panel"])
const expand = async (name: string) => {
  const row = [...document.querySelectorAll<HTMLElement>("article")].find((one) => one.ariaLabel === name)
  await act(async () => row!.querySelector<HTMLElement>("button[aria-expanded]")!.click())
  await settle()
}

beforeEach(() => {
  settings.enabled = true
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it("opens a stage's functions as that stage of this chat, and the Writer's as the Writer", async () => {
  await load(editor(running("wf")))
  expect(button("Functions")).toBeUndefined()
  await expand(prep.name)
  await press("Functions")
  await shows(() => panels().length > 0)
  expect(panels()).toEqual([`chat-1 wf/${prep.id} chat`])
  expect(text()).toContain(`Functions for ${prep.name}`)
  await press("Open check")
  expect(opened()).toEqual([`functions:wf/${prep.id}:chat/local/check`])

  await load(editor(running("wf")))
  await expand(reply.name)
  await press("Functions")
  await shows(() => panels().length > 0)
  expect(panels()).toEqual(["chat-1 main chat"])
  expect(text()).toContain("Functions for Writer")
})

it("comes back to the same function after a reload, though stages load folded", async () => {
  await load(editor(running("wf")), ["chat-settings:chat-1:access", `functions:wf/${prep.id}:chat/local/check`])
  await shows(() => panels().length > 0)
  expect(panels()).toEqual([`chat-1 wf/${prep.id} chat/local/check`])
  // Only that stage was unfolded, and what else was open stays.
  expect(document.querySelectorAll('article button[aria-expanded="true"]')).toHaveLength(1)
  await act(async () => document.querySelector<HTMLElement>('[role="dialog"] button[aria-label="Close"]')?.click())
  await shows(() => panels().length === 0)
  expect(opened()).toEqual(["chat-settings:chat-1:access"])
})

it("stays away where the stage is no agent of the open chat", async () => {
  const places: ReadonlyArray<readonly [string, ReactElement]> = [
    ["no chat", editor(null)],
    ["a workshop", editor(chat("workshop", { workflowBinding: { ref: "wf" } }))],
    ["a story on another workflow", editor(running("other"))],
    ["a story that chose none", editor(chat("rp"))],
    ["a story still loading", editor(loading)]
  ]
  for (const [where, page] of places) {
    await load(page)
    await expand(reply.name)
    expect(text(), where).toContain("Tool calls")
    expect(button("Functions"), where).toBeUndefined()
  }
  // One that chose none runs the built-in default.
  await load(editor(chat("rp"), "builtin:plain"))
  await expand(reply.name)
  expect(button("Functions")).toBeDefined()
})

it("stands beside a workshop's Tool calls, for the whole workshop", async () => {
  await load(createElement(JavaScriptSetting, { session: chat("workshop") }))
  await press("Functions")
  await shows(() => panels().length > 0)
  expect(panels()).toEqual(["chat-1 - chat"])
  // A story's stages have theirs in the workflow.
  await load(createElement(JavaScriptSetting, { session: running("wf") }))
  expect(text()).toContain("Follow account default")
  expect(button("Functions")).toBeUndefined()
})

it("opens the library alone from settings", async () => {
  await load(createElement(FunctionLibrarySection))
  await press("Function library")
  await shows(() => panels().length > 0)
  expect(panels()).toEqual(["library - library"])
})

it("shows nothing until the server turns the settings on", async () => {
  settings.enabled = false
  await load(editor(running("wf")), ["functions:main:chat"])
  expect(button("Functions")).toBeUndefined()
  await load(createElement(JavaScriptSetting, { session: chat("workshop") }))
  expect(button("Functions")).toBeUndefined()
  await load(createElement(WorkshopFunctions, { session: chat("workshop") }))
  expect(button("Functions")).toBeUndefined()
  await load(createElement(FunctionLibrarySection))
  expect(text()).not.toContain("Functions")
  expect(panels()).toEqual([])
})

it("offers the Test section once the app's API can run a test", () => {
  const ids = () => functionTests.snapshot().entries.map((entry) => entry.id)
  expect(registerFunctionTests(new Map())).toEqual([])
  expect(ids()).toEqual([])
  const registered = registerFunctionTests(new Map([["RunFunctionTest", {}]]))
  expect(ids()).toEqual(["functions.fixture"])
  registered.forEach((remove) => remove())
  expect(ids()).toEqual([])
})
