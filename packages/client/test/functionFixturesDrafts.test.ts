// @vitest-environment jsdom
// A new function's test following it once it's created, over the real draft store with calls that
// can be held or fail: nothing written is lost, and the next new function starts without it.
// Synthetic data only.
import type { Session } from "@dreamspan/shared/api.ts"
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import type { UserDraftSave } from "@dreamspan/shared/editorApi.ts"
import type { FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { Effect, Exit } from "effect"
import { act, createElement, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { describeCause } from "../src/errors.ts"
import type { Copy } from "../src/features/editor/backup.ts"
import type { FunctionsContext } from "../src/features/functions/data.ts"
import type { FixtureForm } from "../src/features/functions/fixtures.ts"
import type { FunctionTestProps } from "../src/features/functions/testing.ts"
import { AUTHOR, DraftServer } from "./support/draftServer.ts"
import { box, press, settle, shows, text, type } from "./support/page.ts"

const server = vi.hoisted(() => ({
  call: null as unknown as (tag: string, payload: never) => Effect.Effect<unknown, unknown>
}))
const copies = vi.hoisted(() => new Map<string, Copy>())
const place = vi.hoisted(() => ({ open: true }))
vi.mock("../src/actions.tsx", async (original) => {
  const react = await import("react")
  return {
    ...(await original<object>()),
    useAction: () => {
      const [error, setError] = react.useState<unknown>(null)
      const run = async (call: (client: unknown) => Effect.Effect<unknown, unknown>) => {
        const exit = await Effect.runPromiseExit(call(server.call))
        if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
        const described = describeCause(exit.cause)
        setError(described)
        return { ok: false, error: described }
      }
      return { run, pending: false, error, clearError: () => setError(null) }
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
vi.mock("../src/features/editor/durable.tsx", async (original) => {
  const react = await import("react")
  return { ...(await original<object>()), useOpenPlace: () => react.useState(place.open) }
})
vi.mock("../src/ui/CodeEditor.tsx", async () => {
  const react = await import("react")
  return {
    CodeEditor: (props: { label: string; value: string; readOnly: boolean; onChange: (value: string) => void }) =>
      react.createElement("textarea", {
        "aria-label": props.label,
        value: props.value,
        readOnly: props.readOnly,
        onChange: (event: { currentTarget: HTMLTextAreaElement }) => props.onChange(event.currentTarget.value)
      })
  }
})
const { SessionContext } = await import("../src/session.ts")
const { FunctionFixtures } = await import("../src/features/functions/FunctionFixtures.tsx")
const { FunctionDetail } = await import("../src/features/functions/FunctionDetail.tsx")
const { useFunctionCreated } = await import("../src/features/functions/created.ts")
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.stubGlobal("fetch", async () => new Response())

const FIELD = "Function test"
const branch = { kind: "branch", chatId: "c1" as ChatId, forkId: "f1" as ForkId } as const
const NEW = "function-test:c1:f1:new"
const CHECK = "function-test:c1:f1:local:check"
const definition = { name: "check", description: "", parameters: { type: "object" }, body: "return 1" }
const written = (input: string): FixtureForm => ({ input, tools: [] })
const props = (change: Partial<FunctionTestProps> = {}): FunctionTestProps => ({
  definition,
  revisionId: "r1" as FunctionRevisionId,
  unsaved: false,
  target: branch,
  agent: null,
  ...change
})
const asNew = props({ revisionId: null, unsaved: true })

let drafts: DraftServer
let calls: Array<string>
/** What a call does before it's answered, by `tag key`: wait, or fail. */
let before: Map<string, Effect.Effect<void, unknown>>
let created: ReturnType<typeof useFunctionCreated>
let host: HTMLElement
let root: Root

/** A draft another page left. */
const seed = (targetId: string, form: FixtureForm) =>
  drafts.answer("SaveUserDraft", {
    targetId,
    field: FIELD,
    content: JSON.stringify(form),
    expectedRowVersion: null
  } as typeof UserDraftSave.Type)
const kept = (targetId: string) => {
  const content = drafts.text(targetId, FIELD)
  return content === null ? null : (JSON.parse(content) as FixtureForm).input
}
const hold = (call: string) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  before.set(
    call,
    Effect.promise(() => gate)
  )
  return async () => {
    before.delete(call)
    await act(async () => release())
    await settle()
  }
}
const inApp = (...children: ReadonlyArray<React.ReactNode>) =>
  createElement(SessionContext.Provider, { value: { user: { id: AUTHOR } } as Session }, ...children)
const Creator = () => {
  const tell = useFunctionCreated()
  useEffect(() => {
    created = tell
  })
  return null
}
const show = async (next: FunctionTestProps | null) => {
  await act(async () =>
    root.render(
      inApp(
        createElement(Creator, { key: "creator" }),
        next && createElement(FunctionFixtures, { key: next.revisionId, ...next, runTest: () => Effect.never })
      )
    )
  )
  await settle()
}
const input = () => document.querySelector<HTMLTextAreaElement>('[aria-label="Test input"]')

beforeEach(async () => {
  drafts = new DraftServer()
  calls = []
  before = new Map()
  copies.clear()
  place.open = true
  server.call = (tag, payload) => {
    const call = `${tag} ${(payload as { targetId?: string }).targetId}`
    return Effect.suspend(() => {
      calls.push(call)
      return Effect.andThen(
        before.get(call) ?? Effect.void,
        Effect.sync(() => drafts.answer(tag, payload) ?? null)
      )
    })
  }
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
  await show(null)
})
afterEach(async () => {
  // Every test of these ends with nothing left to move.
  await settle()
  expect(sessionStorage.getItem("dreamspan.createdFunctions")).toBeNull()
  act(() => root.unmount())
  host.remove()
})

it("moves a new function's test to it, whatever was kept under its name", async () => {
  seed(CHECK, written('{"old":1}'))
  await show(asNew)
  await shows(() => input()?.readOnly === false)
  await type("Test input", '{"a":1}')
  act(() => created(branch, "check"))
  await show(props())
  await shows(() => input()?.value === '{"a":1}')
  expect(kept(CHECK)).toBe('{"a":1}')
  expect(kept(NEW)).toBeNull()
  // The removed function's is in the bin.
  expect(drafts.recovered.map((one) => (JSON.parse(one) as FixtureForm).input)).toEqual(['{"old":1}'])
  // What's typed next is the function's.
  await type("Test input", '{"a":2}')
  await shows(() => kept(CHECK) === '{"a":2}')
  expect(drafts.recovered).toHaveLength(1)
})

it("offers no box until what was written is there", async () => {
  seed(NEW, written('{"a":1}'))
  seed(CHECK, written('{"old":1}'))
  const release = hold(`GetUserDraft ${NEW}`)
  act(() => created(branch, "check"))
  await show(props())
  await settle(20)
  expect(input()).toBeNull()
  expect(kept(CHECK)).toBe('{"old":1}')
  await release()
  await shows(() => input()?.value === '{"a":1}')
  expect(input()!.readOnly).toBe(false)
  expect(kept(NEW)).toBeNull()
})

it("moves it though Test is closed and the code changes before it's looked at", async () => {
  seed(NEW, written('{"a":1}'))
  place.open = false
  act(() => created(branch, "check"))
  await show(props({ definition: { ...definition, body: "return 2" }, unsaved: true }))
  await shows(() => kept(CHECK) === '{"a":1}' && kept(NEW) === null)
  place.open = true
  await show(asNew)
  await shows(() => input()?.value === "{}")
})

it("moves it before the next new function's boxes open, when the first was never looked at", async () => {
  seed(NEW, written('{"a":1}'))
  act(() => created(branch, "check"))
  // The first still has it: nothing was written for this one.
  act(() => created(branch, "other"))
  const release = hold(`SaveUserDraft ${CHECK}`)
  await show(asNew)
  await settle(20)
  expect(input()).toBeNull()
  await release()
  await shows(() => input()?.value === "{}")
  expect(kept(CHECK)).toBe('{"a":1}')
  expect(kept("function-test:c1:f1:local:other")).toBeNull()
})

it("finishes a move it was left in, once, before the function's boxes open", async () => {
  seed(NEW, written('{"a":1}'))
  act(() => created(branch, "check"))
  const release = hold(`EndUserDraft ${NEW}`)
  await show(asNew)
  await shows(() => calls.includes(`EndUserDraft ${NEW}`))
  await show(null)
  await show(props())
  await settle(20)
  expect(input()).toBeNull()
  await release()
  await shows(() => input()?.value === '{"a":1}')
  expect(calls.filter((call) => call === `EndUserDraft ${NEW}`)).toHaveLength(1)
  expect(drafts.recovered).toEqual([])
})

it("keeps both when the server can't be reached, and moves it when asked again", async () => {
  seed(NEW, written('{"a":1}'))
  seed(CHECK, written('{"old":1}'))
  before.set(`SaveUserDraft ${CHECK}`, Effect.fail({ _tag: "Offline", message: "No connection" }))
  act(() => created(branch, "check"))
  await show(props())
  await shows(() => text().includes("A test couldn’t be moved"))
  expect(input()).toBeNull()
  expect(kept(NEW)).toBe('{"a":1}')
  expect(kept(CHECK)).toBe('{"old":1}')
  before.clear()
  await press("Try again")
  await shows(() => input()?.value === '{"a":1}')
  expect(kept(NEW)).toBeNull()
  expect(drafts.recovered.map((one) => (JSON.parse(one) as FixtureForm).input)).toEqual(['{"old":1}'])
})

it("leaves a function's test alone when nothing was written for the new one", async () => {
  seed(CHECK, written('{"old":1}'))
  act(() => created(branch, "check"))
  await show(props())
  await shows(() => input()?.value === '{"old":1}')
  expect(calls.filter((call) => !call.startsWith("Get"))).toEqual([])
})

it("follows a library function by its id", async () => {
  seed("function-test:library:new", written('{"a":1}'))
  const target = { kind: "library", functionId: "l1" as FunctionId } as const
  act(() => created(target, "check"))
  await show(props({ target }))
  await shows(() => input()?.value === '{"a":1}')
  expect(kept("function-test:library:l1")).toBe('{"a":1}')
  expect(kept("function-test:library:new")).toBeNull()
})

it("is told by the editor of a new function", async () => {
  seed(NEW, written('{"a":1}'))
  const answer = server.call
  server.call = (tag, payload) =>
    tag === "ChangeBranchFunction" ? Effect.succeed({ revisionId: "r1" }) : answer(tag, payload)
  const run = async (call: (client: never) => Effect.Effect<unknown, unknown>) => ({
    ok: true,
    value: await Effect.runPromise(call(server.call as never))
  })
  const ctx = {
    run,
    branch: { at: { chatId: branch.chatId, forkId: branch.forkId }, workshop: false, agents: [] },
    agent: null,
    version: 0,
    changed: () => {}
  } as unknown as FunctionsContext
  const open = vi.fn()
  await act(async () =>
    root.render(inApp(createElement(FunctionDetail, { ctx, open, view: "chat", item: { source: "new" } })))
  )
  await shows(() => !box("Name").readOnly)
  await type("Name", "check")
  await type("Code", "return 1")
  await press("Create")
  await shows(() => open.mock.calls.length === 1)
  await show(props())
  await shows(() => input()?.value === '{"a":1}')
})
