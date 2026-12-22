// @vitest-environment jsdom
// The Functions panel over the real draft store and the real URL, with calls that take their time:
// what a second press, typing, closing, or picking something else does while a save is under way,
// and what becomes of typing over a function that goes away. Synthetic data only.
import type { FunctionDefinition } from "@dreamspan/shared/functions.ts"
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router"
import { Effect, Exit } from "effect"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Session } from "@dreamspan/shared/api.ts"
import { describeCause } from "../src/errors.ts"
import type { ChatSession } from "../src/features/chat/session.ts"
import type { Copy } from "../src/features/editor/backup.ts"
import { AUTHOR, DraftServer } from "./support/draftServer.ts"
import { define, FakeServer } from "./support/functionServer.ts"
import { box, button, press, settle, shows, text, type } from "./support/page.ts"

const server = vi.hoisted(() => ({
  call: null as unknown as (tag: string, payload: never) => Effect.Effect<unknown, unknown>
}))
const copies = vi.hoisted(() => new Map<string, Copy>())
vi.mock("../src/actions.tsx", async (original) => {
  const react = await import("react")
  return {
    ...(await original<object>()),
    useAction: () => {
      const [pending, setPending] = react.useState(false)
      const [error, setError] = react.useState<unknown>(null)
      const run = async (call: (client: unknown) => Effect.Effect<unknown, unknown>) => {
        setPending(true)
        setError(null)
        const exit = await Effect.runPromiseExit(call(server.call))
        setPending(false)
        if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
        const described = describeCause(exit.cause)
        setError(described)
        return { ok: false, error: described }
      }
      return { run, pending, error, clearError: () => setError(null) }
    }
  }
})
vi.mock("../src/features/editor/backup.ts", async (original) => ({
  ...(await original<object>()),
  keepCopy: async (copy: Copy, previous?: Copy | null) => {
    copies.set(copy.key, copy)
    if (previous) copies.delete(previous.key)
  },
  dropCopy: async (copy: Copy) => void copies.delete(copy.key),
  copiesOf: async (userId: string, refId: string) =>
    [...copies.values()].filter((copy) => copy.userId === userId && copy.refId === refId)
}))
vi.mock("../src/ui/CodeEditor.tsx", async () => {
  const react = await import("react")
  return {
    CodeEditor: ({
      label,
      value,
      readOnly,
      contentAttributes,
      onChange
    }: {
      label: string
      value: string
      readOnly: boolean
      contentAttributes?: Record<string, string>
      onChange: (value: string) => void
    }) =>
      react.createElement("textarea", {
        ...contentAttributes,
        "aria-label": label,
        value,
        readOnly,
        onChange: (event: { currentTarget: HTMLTextAreaElement }) => onChange(event.currentTarget.value)
      })
  }
})
vi.mock("../src/features/pickers/workflowSelection.ts", () => ({
  useWorkflowSelection: () => ({
    ref: "wf",
    workshop: false,
    doc: { stages: [{ id: "planner", name: "Planner", kind: "stage", enabled: true }] }
  })
}))

const { FunctionsButton } = await import("../src/features/functions/index.tsx")
const { SessionContext } = await import("../src/session.ts")

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", Observer)
vi.stubGlobal("ResizeObserver", Observer)
vi.stubGlobal("fetch", async () => new Response())
vi.stubGlobal("scrollTo", () => {})
Element.prototype.scrollIntoView = () => {}

const view = { chat: {}, forkId: "fork-1" }
let heard: Array<(event: unknown) => void> = []
const session = {
  chatId: "chat-1",
  subscribe: () => () => {},
  snapshot: () => view,
  subscribeActivity: (listener: (event: unknown) => void) => {
    heard.push(listener)
    return () => {
      heard = heard.filter((other) => other !== listener)
    }
  }
} as unknown as ChatSession

let db: FakeServer
let drafts: DraftServer
let host: HTMLElement
let root: Root
let router: ReturnType<typeof makeRouter>
/** Everything the page has said, as it changed: a notice that came and went is in it. */
let said: Array<string>
let watch: MutationObserver

const makeRouter = (opened: ReadonlyArray<string>) => {
  const route = createRootRoute({ component: () => createElement(FunctionsButton, { session }) })
  const search = new URLSearchParams({ open: JSON.stringify(opened) })
  return createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: [`/?${search}`] }) })
}
const opened = () => (router.latestLocation.search as { open?: ReadonlyArray<string> }).open ?? []
const at = (place: string) => `functions:chat:${place}`
const open = async (place: string, others: ReadonlyArray<string> = []) => {
  router = makeRouter([...others, at(place)])
  act(() =>
    root.render(
      createElement(
        SessionContext,
        { value: { user: { id: AUTHOR } } as unknown as Session },
        createElement(RouterProvider, { router } as never)
      )
    )
  )
  await shows(() => document.querySelector("[data-functions-panel]") && !text().includes("Loading"))
}
const go = async (list: ReadonlyArray<string>) => {
  await act(async () => void (await router.navigate({ to: ".", search: { open: list } } as never)))
  await settle()
}
const changed = () => act(() => heard.forEach((listener) => listener({ _tag: "State" })))
const code = () => box("Code").value
const LOCAL = "function:chat-1:fork-1:"

beforeEach(() => {
  db = new FakeServer()
  drafts = new DraftServer()
  // The drafts' calls are held as the functions' are.
  const answer = db.answer
  db.answer = (tag, payload) => {
    const draft = drafts.answer(tag, payload)
    return draft === undefined ? answer(tag, payload) : draft
  }
  server.call = db.call
  copies.clear()
  heard = []
  said = []
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  watch = new MutationObserver(() => said.push(text()))
  watch.observe(document.body, { childList: true, subtree: true, characterData: true })
})
afterEach(() => {
  watch.disconnect()
  act(() => root.unmount())
  host.remove()
})

// --- One press, one write -----------------------------------------------------------------------

/** Presses twice while the draft is still being kept, before anything is asked of the functions. */
const twice = async (name: string, within: ParentNode = document) => {
  const release = db.hold("SaveUserDraft")
  const target = button(name, within)!
  await act(async () => {
    target.click()
    target.click()
  })
  await settle(20)
  await act(async () => target.click())
  expect(db.changes).toEqual([])
  expect(target.getAttribute("aria-busy")).toBe("true")
  release()
  await shows(() => db.changes.length > 0)
  await settle(50)
  expect(db.changes).toHaveLength(1)
}

it("saves once however often Save is pressed while the draft is being kept", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Save"))
  await type("Code", "return 2")
  await settle(20)
  await twice("Save")
  expect(text()).not.toContain("changed while you were editing")
  expect(drafts.text(`${LOCAL}tally`)).toBeNull()
})

it("creates once", async () => {
  await open("chat/new")
  await shows(() => button("Create"))
  await type("Name", "tally")
  await type("Code", "return 1")
  await settle(20)
  await twice("Create")
  await shows(() => opened()[0] === at("chat/local/tally"))
})

it("duplicates once", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Duplicate"))
  await press("Duplicate")
  await settle(20)
  await twice("Create the copy")
  await shows(() => opened()[0] === at("chat/local/tallyCopy"))
})

it("publishes once", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Publish to library"))
  await press("Publish to library")
  await shows(() => button("Publish")?.disabled === false)
  await twice("Publish")
  expect(db.library.size).toBe(1)
})

it("attaches once", async () => {
  const functionId = db.addLibrary(define("weather"))
  await open(`library/${functionId}`)
  await shows(() => button("Attach to this story"))
  await press("Attach to this story")
  await shows(() => button("Attach")?.disabled === false)
  await twice("Attach")
  await shows(() => opened()[0] === at("chat/attached/weather/"))
})

it("saves the kept changes once as a new function, and ends their draft", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Save"))
  await type("Code", "return mine")
  await settle(20)
  db.local.get("tally")!.status = "archived"
  changed()
  await shows(() => button("Save as new"))
  await press("Save as new")
  expect(box("Name of the new function").value).toBe("tallyCopy")
  await settle(20)
  await twice("Create")
  await shows(() => opened()[0] === at("chat/local/tallyCopy"))
  expect(db.changes).toMatchObject([{ _tag: "Save", definition: { name: "tallyCopy", body: "return mine" } }])
  await shows(() => drafts.text(`${LOCAL}tally`) === null)
})

// --- What was typed outlasts the function -------------------------------------------------------

const typeOver = async (place: string) => {
  await open(place)
  await shows(() => button("Save"))
  await type("Code", "return mine")
  await settle(20)
}
const kept = () => document.querySelector<HTMLElement>("[data-kept-draft]")

it("asks before archiving over unsaved changes, and has them again out of the archive", async () => {
  db.saveLocal(define("tally"))
  await typeOver("chat/local/tally")
  await press("Archive")
  await shows(() => document.querySelector('[role="alertdialog"]'))
  expect(db.changes).toEqual([])
  await press("Archive", document.querySelector('[role="alertdialog"]')!)
  await shows(() => kept())
  expect(text()).toContain("Take it out of the archive to go on with them")
  await press("Take out of the archive")
  await shows(() => button("Save"))
  expect(code()).toBe("return mine")
  expect(kept()).toBeNull()
})

it("keeps changes to a function removed elsewhere, until they're discarded", async () => {
  db.saveLocal(define("tally"))
  await typeOver("chat/local/tally")
  db.local.get("tally")!.status = "removed"
  changed()
  await shows(() => kept())
  await press("Discard", kept()!)
  await shows(() => !kept())
  expect(drafts.recovered.join()).toContain("return mine")
})

it("keeps changes to a function another swipe doesn't have", async () => {
  db.saveLocal(define("tally"))
  await typeOver("chat/local/tally")
  const here = db.local.get("tally")!
  db.local.delete("tally")
  changed()
  await shows(() => text().includes("This branch has no function “tally”"))
  expect(code()).toBe("return mine")
  // It can still be put right before it's saved.
  await type("Code", "")
  await press("Save as new")
  await shows(() => document.activeElement === box("Code"))
  expect(box("Code").getAttribute("aria-invalid")).toBe("true")
  expect(box("Code").getAttribute("aria-describedby")).toBeTruthy()
  await type("Code", "return ours")
  db.local.set("tally", here)
  changed()
  await shows(() => button("Save"))
  expect(code()).toBe("return ours")
})

it("keeps changes to a library function deleted here, and one erased", async () => {
  const functionId = db.addLibrary(define("weather"))
  await typeOver(`library/${functionId}`)
  await press("Delete")
  const dialog = () => document.querySelector('[role="alertdialog"]')!
  await shows(() => dialog()?.textContent?.includes("Your unsaved changes aren’t saved with it"))
  await press("Delete", dialog())
  await shows(() => kept())
  await press("Erase for good")
  await shows(() => dialog()?.textContent?.includes("You have unsaved changes to it"))
  await press("Erase for good", dialog())
  await shows(() => text().includes("This function isn’t in your library"))
  expect(opened()).toEqual([at(`library/${functionId}`)])
  expect(code()).toBe("return mine")
  await press("Save as new")
  expect(box("Name of the new function").value).toBe("weather")
  await press("Create")
  await shows(() => db.library.size === 1)
  await shows(() => opened()[0] === at(`library/${[...db.library.keys()][0]}`))
})

// --- A late answer moves nobody -----------------------------------------------------------------

it("stays closed when a new function is made after the panel was closed", async () => {
  await open("chat/new", ["elsewhere"])
  await shows(() => button("Create"))
  await type("Name", "tally")
  await type("Code", "return 1")
  await settle(20)
  const release = db.hold("ChangeBranchFunction")
  await press("Create")
  await go(["elsewhere"])
  release()
  await shows(() => db.local.has("tally"))
  await settle(50)
  expect(opened()).toEqual(["elsewhere"])
  await shows(() => drafts.text("function:new:chat-1:fork-1") === null)
})

it("leaves another function open, and what else was opened meanwhile", async () => {
  db.saveLocal(define("tally"))
  db.saveLocal(define("other"))
  await open("chat/local/tally")
  await shows(() => button("Duplicate"))
  await press("Duplicate")
  await settle(20)
  let release = db.hold("ChangeBranchFunction")
  await press("Create the copy")
  await go([at("chat/local/other")])
  release()
  await shows(() => db.local.has("tallyCopy"))
  await settle(50)
  expect(opened()).toEqual([at("chat/local/other")])

  await press("Duplicate")
  await settle(20)
  release = db.hold("ChangeBranchFunction")
  await press("Create the copy")
  await go([at("chat/local/other"), "opened-meanwhile"])
  release()
  await shows(() => opened()[0] === at("chat/local/otherCopy"))
  expect(opened()).toEqual([at("chat/local/otherCopy"), "opened-meanwhile"])
})

// --- Typing while it saves ----------------------------------------------------------------------

const CONFLICT = "This function changed while you were editing"

it("moves what's typed during a save onto the revision it made", async () => {
  const functionId = db.addLibrary(define("weather"))
  await open(`library/${functionId}`)
  await shows(() => button("Save"))
  await type("Input", '{"type":"object"}')
  await type("What changed", "Simpler input")
  await settle(20)
  const release = db.hold("ChangeLibraryFunction")
  await press("Save")
  await settle(20)
  await type("Code", "return later")
  release()
  await shows(() => button("Save")?.getAttribute("aria-busy") !== "true")
  await settle(50)
  expect(code()).toBe("return later")
  expect(box("What changed").value).toBe("")
  expect(box("Input").value).toBe('{\n  "type": "object"\n}')
  expect(said.filter((one) => one.includes(CONFLICT))).toEqual([])
  const made = db.library.get(functionId)!.revisionId
  await shows(() => drafts.text(`function:library:${functionId}`)?.includes("return later"))
  expect(JSON.parse(drafts.text(`function:library:${functionId}`)!)).toMatchObject({ base: made })
  await press("Save")
  await shows(() => db.changes.length === 2)
  expect(db.changes[1]).toMatchObject({ expectedRevision: made, definition: { body: "return later" } })
})

it("moves what's typed while the saved draft is ending, too", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Save"))
  await type("Code", "return 2")
  await settle(20)
  const release = db.hold("EndUserDraft")
  await press("Save")
  await shows(() => db.calls.some(({ tag }) => tag === "EndUserDraft"))
  await type("Code", "return 3")
  release()
  await shows(() => button("Save")?.getAttribute("aria-busy") !== "true")
  await settle(50)
  expect(code()).toBe("return 3")
  expect(said.filter((one) => one.includes(CONFLICT))).toEqual([])
  await press("Save")
  await shows(() => db.changes.length === 2)
  expect(db.changes[1]).toMatchObject({ definition: { body: "return 3" } })
  await shows(() => drafts.text(`${LOCAL}tally`) === null)
})

it("saves a schema laid out another way without calling it a conflict", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Save"))
  await type("Input", '{"type":"object","properties":{}}')
  expect(button("Save")!.getAttribute("aria-disabled")).toBe("true")
  await type("Input", '{"type":"object","properties":{"n":{}}}')
  await settle(20)
  await press("Save")
  await shows(() => box("Input").value.includes("\n"))
  await settle(50)
  expect(said.filter((one) => one.includes(CONFLICT))).toEqual([])
})

it("shows what was saved when it can't be read again, and goes on from it", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Save"))
  await type("Code", "return 2")
  await settle(20)
  db.failing.add("GetBranchFunction")
  await press("Save")
  await shows(() => text().includes("What’s shown may be out of date"))
  await settle(50)
  expect(code()).toBe("return 2")
  await type("Code", "return 3")
  expect(text()).not.toContain(CONFLICT)
  await settle(20)
  await press("Save")
  await shows(() => db.changes.length === 2)
  expect(db.changes[1]).toMatchObject({ definition: { body: "return 3" } })
})

it("still says so when somebody else saved during it", async () => {
  db.saveLocal(define("tally"))
  await open("chat/local/tally")
  await shows(() => button("Save"))
  await type("Code", "return 2")
  await settle(20)
  // Saved, and then an agent's revision, before either is read again.
  const release = db.hold("GetBranchFunction")
  await press("Save")
  await shows(() => db.changes.length === 1)
  await type("Code", "return 3")
  const theirs: FunctionDefinition = define("tally", { body: "return theirs" })
  const revisionId = db.saveLocal(theirs, "agent")
  changed()
  await settle(300)
  release()
  await shows(() => text().includes(CONFLICT))
  expect(code()).toBe("return 3")
  expect(button("Save")!.getAttribute("aria-disabled")).toBe("true")
  await press("Keep mine")
  await settle(20)
  await press("Save")
  await shows(() => db.changes.length === 2)
  expect(db.changes[1]).toMatchObject({ expectedRevision: revisionId, definition: { body: "return 3" } })
})
