// @vitest-environment jsdom
// The Functions panel against a small in-memory server with the real one's rules for revisions and
// names: finding, editing and conflicts, attaching to every agent or one stage, updates, publishing,
// archive, removal and restore, and its empty and failed states. Synthetic data only.
import type {
  BranchFunction,
  BranchFunctionChange,
  FunctionDefinition,
  LibraryFunction,
  LibraryFunctionChange
} from "@dreamspan/shared/functions.ts"
import { FunctionRefused, functionUses } from "@dreamspan/shared/functions.ts"
import { NotFound, ServerError } from "@dreamspan/shared/errors.ts"
import type { NoteAgent } from "@dreamspan/shared/noteAudience.ts"
import { Effect, Exit } from "effect"
import { act, createElement, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { describeCause } from "../src/errors.ts"
import { type FunctionTestProps, functionTests } from "../src/features/functions/testing.ts"
import { type FunctionsPlace, formatPlace } from "../src/features/functions/place.ts"
import type { ChatSession } from "../src/features/chat/session.ts"

const server = vi.hoisted(() => ({
  call: null as unknown as (tag: string, payload: never) => Effect.Effect<unknown, unknown>
}))
const selection = vi.hoisted(() => ({ current: { ref: "wf", doc: null as unknown, workshop: false } }))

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
// The drafts themselves have their own tests: here a draft is a text kept until it's saved.
vi.mock("../src/features/editor/durable.tsx", async () => {
  const react = await import("react")
  const drafts = new Map<string, string>()
  const useText = (key: string, field: string, saved: string) => {
    const [, bump] = react.useReducer((n: number) => n + 1, 0)
    const id = `${key}/${field}`
    const end = () => {
      drafts.delete(id)
      bump()
    }
    return {
      text: drafts.get(id) ?? saved,
      ready: true,
      setText: (text: string) => {
        drafts.set(id, text)
        bump()
      },
      commit: async (save: () => Promise<boolean>) => {
        const ok = await save()
        if (ok) end()
        return ok
      },
      discard: async () => (end(), true),
      draft: { error: null }
    }
  }
  return {
    clearDrafts: () => drafts.clear(),
    useDurableText: useText,
    useDurableForm: (key: string, field: string, saved: object) => {
      const text = useText(key, field, JSON.stringify(saved))
      const values = JSON.parse(text.text)
      return {
        ...text,
        values,
        edit: (change: object) => text.setText(JSON.stringify({ ...values, ...change })),
        refusedAction: null
      }
    },
    useOpenChoice: () => react.useState<string | null>(null)
  }
})
vi.mock("../src/features/editor/userDraft.tsx", () => ({ UserDraftUndo: () => null }))
vi.mock("../src/ui/CodeEditor.tsx", async () => {
  const react = await import("react")
  return {
    CodeEditor: ({
      label,
      value,
      readOnly,
      onChange
    }: {
      label: string
      value: string
      readOnly: boolean
      onChange: (value: string) => void
    }) =>
      react.createElement("textarea", {
        "aria-label": label,
        value,
        readOnly,
        onChange: (event: { currentTarget: HTMLTextAreaElement }) => onChange(event.currentTarget.value)
      })
  }
})
vi.mock("../src/ui/RevisionDiffView.tsx", async () => {
  const react = await import("react")
  return {
    default: ({ before, after }: { before: string; after: string }) =>
      react.createElement("pre", { "aria-label": "Diff" }, `${before}\n---\n${after}`)
  }
})
vi.mock("../src/features/pickers/workflowSelection.ts", () => ({ useWorkflowSelection: () => selection.current }))

const { FunctionsPanel } = await import("../src/features/functions/FunctionsPanel.tsx")
const { FunctionLibrarySection, FunctionsButton, stageAgent } = await import("../src/features/functions/index.tsx")
const { clearDrafts } = (await import("../src/features/editor/durable.tsx")) as unknown as { clearDrafts: () => void }

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", Observer)
vi.stubGlobal("ResizeObserver", Observer)
Element.prototype.scrollIntoView = () => {}

// --- The server -------------------------------------------------------------------------------

interface Revision {
  readonly id: string
  readonly functionId: string
  readonly definition: FunctionDefinition
  readonly origin: "user" | "agent"
  readonly message: string | null
}
interface Local {
  functionId: string
  revisionId: string
  status: "active" | "archived" | "removed"
}
interface Attached {
  alias: string
  agent: string | null
  functionId: string
  revisionId: string
}
interface Entry {
  revisionId: string
  archived: boolean
  deleted: boolean
}

const define = (name: string, change: Partial<FunctionDefinition> = {}): FunctionDefinition => ({
  name,
  description: `Does ${name}.`,
  parameters: { type: "object", properties: {} },
  body: "return 1",
  ...change
})

/** What a call asks for: each uses its own part. */
interface Ask {
  readonly status: string
  readonly query?: string
  readonly group?: string | null
  readonly offset?: number
  readonly limit?: number
  readonly name: string
  readonly functionId: string
  readonly revisionId?: string
}

class FakeServer {
  revisions: Array<Revision> = []
  local = new Map<string, Local>()
  attached: Array<Attached> = []
  library = new Map<string, Entry>()
  /** Every change asked for, in order. */
  changes: Array<BranchFunctionChange | LibraryFunctionChange> = []
  failing = new Set<string>()
  private next = 1

  revise(functionId: string, definition: FunctionDefinition, origin: "user" | "agent" = "user", message?: string) {
    const id = `r${this.next++}`
    this.revisions.push({ id, functionId, definition, origin, message: message ?? null })
    return id
  }
  saveLocal(definition: FunctionDefinition, origin: "user" | "agent" = "user") {
    const functionId = this.local.get(definition.name)?.functionId ?? `local-${definition.name}`
    const revisionId = this.revise(functionId, definition, origin)
    this.local.set(definition.name, { functionId, revisionId, status: "active" })
    return revisionId
  }
  addLibrary(definition: FunctionDefinition) {
    const functionId = `lib-${this.next++}`
    this.library.set(functionId, {
      revisionId: this.revise(functionId, definition),
      archived: false,
      deleted: false
    })
    return functionId
  }
  private revision(id: string) {
    return this.revisions.find((one) => one.id === id)!
  }
  private frozen(name: string, revisionId: string) {
    const { definition, functionId } = this.revision(revisionId)
    return {
      name,
      functionId,
      revisionId,
      description: definition.description,
      group: definition.group ?? null,
      parameters: definition.parameters,
      result: definition.result ?? null,
      uses: functionUses(definition),
      sourceBytes: definition.body.length,
      createdAt: 1
    }
  }
  private branchRows(): Array<BranchFunction> {
    const local = [...this.local].map(([name, one]) => ({
      ...this.frozen(name, one.revisionId),
      source: "local",
      status: one.status,
      agent: null,
      blocked: this.attached.some((other) => other.alias === name) ? "shadowed" : null,
      updateAvailable: false
    }))
    const attached = this.attached.map((one) => ({
      ...this.frozen(one.alias, one.revisionId),
      source: "attached",
      status: "active",
      agent: one.agent,
      blocked: this.library.get(one.functionId)!.deleted ? "deleted" : null,
      updateAvailable: this.library.get(one.functionId)!.revisionId !== one.revisionId
    }))
    const rows = [...local, ...attached]
    const names = new Set(rows.filter((one) => one.status === "active" && one.blocked === null).map((one) => one.name))
    return rows.map((one) => ({
      ...one,
      unresolved: one.uses.functions.filter((name) => !names.has(name)).map((name) => `fn.${name}`)
    })) as unknown as Array<BranchFunction>
  }
  private libraryRow(functionId: string): LibraryFunction {
    const entry = this.library.get(functionId)!
    return {
      ...this.frozen(this.revision(entry.revisionId).definition.name, entry.revisionId),
      archivedAt: entry.archived ? 1 : null,
      deletedAt: entry.deleted ? 1 : null,
      updatedAt: 1
    } as unknown as LibraryFunction
  }
  private view(id: string, current: string) {
    const { definition, functionId, origin, message } = this.revision(id)
    return {
      revision: {
        revisionId: id,
        functionId,
        parentRevisionId: null,
        copiedFromRevisionId: null,
        name: definition.name,
        description: definition.description,
        origin,
        message,
        sourceBytes: 1,
        createdAt: 1,
        current: id === current
      },
      definition
    }
  }
  private history(functionId: string, current: string) {
    const items = this.revisions
      .filter((one) => one.functionId === functionId)
      .reverse()
      .map((one) => this.view(one.id, current).revision)
    return { items, nextOffset: null }
  }
  private page<T extends { name: string; group: string | null }>(rows: Array<T>, ask: Ask) {
    const groups = new Map<string | null, number>()
    for (const { group } of rows) groups.set(group, (groups.get(group) ?? 0) + 1)
    const query = ask.query?.toLowerCase() ?? ""
    const found = rows.filter(
      (one) => one.name.toLowerCase().includes(query) && (ask.group === undefined || one.group === ask.group)
    )
    const offset = ask.offset ?? 0
    const items = found.slice(offset, offset + (ask.limit ?? 50))
    return {
      items,
      total: rows.length,
      groups: [...groups].map(([group, count]) => ({ group, count })),
      nextOffset: offset + items.length < found.length ? offset + items.length : null
    }
  }

  private refuse(reason: FunctionRefused["reason"]): never {
    throw new FunctionRefused({ reason, message: `refused: ${reason}` })
  }
  private expect(expected: unknown, current: string | null) {
    if (expected !== current) this.refuse(expected === null ? "exists" : current === null ? "missing" : "stale")
  }
  private changeBranch(change: BranchFunctionChange) {
    const name =
      change._tag === "Save"
        ? change.definition.name
        : change._tag === "Attach" || change._tag === "Detach"
          ? change.alias
          : change.name
    const here = this.local.get(name)
    const current = here && here.status !== "removed" ? here.revisionId : null
    const pinned = (agent: string | null) => this.attached.find((one) => one.alias === name && one.agent === agent)
    switch (change._tag) {
      case "Save":
        if (this.attached.some((one) => one.alias === name)) this.refuse("name_conflict")
        this.expect(change.expectedRevision, current)
        this.saveLocal(change.definition)
        break
      case "Remove":
        this.expect(change.expectedRevision, current)
        here!.status = "removed"
        break
      case "Archive":
        this.expect(change.expectedRevision, current)
        here!.status = change.archived ? "archived" : "active"
        break
      case "Restore":
        this.expect(change.expectedRevision, current)
        this.local.set(name, { ...here!, revisionId: change.revisionId, status: "active" })
        break
      case "Attach": {
        const { agent, functionId, revisionId } = change
        const pin = pinned(agent)
        this.expect(change.expectedRevision, pin?.revisionId ?? null)
        if (current !== null) this.refuse("name_conflict")
        this.attached = [...this.attached.filter((one) => one !== pin), { alias: name, agent, functionId, revisionId }]
        break
      }
      case "Detach": {
        const pin = pinned(change.agent)
        this.expect(change.expectedRevision, pin?.revisionId ?? null)
        this.attached = this.attached.filter((one) => one !== pin)
      }
    }
    return {}
  }
  private changeLibrary(change: LibraryFunctionChange) {
    const entryAt = (id: string, expected?: string) => {
      const entry = this.library.get(id)!
      if (expected !== undefined) this.expect(expected, entry.revisionId)
      return entry
    }
    switch (change._tag) {
      case "Create":
        return this.libraryRow(this.addLibrary(change.definition))
      case "Duplicate":
        return this.libraryRow(this.addLibrary({ ...this.revision(change.revisionId).definition, name: change.name }))
      case "Publish": {
        const definition = { ...this.revision(change.revisionId).definition, name: change.as }
        if (!change.into) return this.libraryRow(this.addLibrary(definition))
        const { functionId, expectedRevision } = change.into
        entryAt(functionId, expectedRevision).revisionId = this.revise(functionId, definition)
        return this.libraryRow(functionId)
      }
      case "Purge":
        this.library.delete(change.functionId)
        this.attached = this.attached.filter((one) => one.functionId !== change.functionId)
        return null
      case "Revise": {
        const entry = entryAt(change.functionId, change.expectedRevision)
        entry.revisionId = this.revise(change.functionId, change.definition, "user", change.message)
        break
      }
      case "SetArchived":
        entryAt(change.functionId, change.expectedRevision).archived = change.archived
        break
      case "RestoreRevision":
        entryAt(change.functionId, change.expectedRevision).revisionId = change.revisionId
        break
      case "Delete":
        entryAt(change.functionId, change.expectedRevision).deleted = true
        break
      case "Undelete":
        entryAt(change.functionId).deleted = false
    }
    return this.libraryRow(change.functionId)
  }

  private answer(tag: string, payload: unknown): unknown {
    const ask = payload as Ask
    switch (tag) {
      case "ListBranchFunctions":
        return this.page(
          this.branchRows().filter((one) => one.status === ask.status),
          ask
        )
      case "ListLibraryFunctions":
        return this.page(
          [...this.library.keys()]
            .map((id) => this.libraryRow(id))
            .filter(
              (one) =>
                (one.deletedAt !== null ? "deleted" : one.archivedAt !== null ? "archived" : "active") === ask.status
            ),
          ask
        )
      case "GetBranchFunction":
        return this.view(ask.revisionId ?? this.local.get(ask.name)!.revisionId, "")
      case "ListBranchFunctionHistory": {
        const one = this.local.get(ask.name)!
        return this.history(one.functionId, one.revisionId)
      }
      case "GetLibraryFunction": {
        const entry = this.library.get(ask.functionId)
        if (!entry) throw new NotFound({ entity: "function", id: ask.functionId })
        return {
          function: this.libraryRow(ask.functionId),
          source: this.view(ask.revisionId ?? entry.revisionId, entry.revisionId)
        }
      }
      case "ListLibraryFunctionHistory":
        return this.history(ask.functionId, this.library.get(ask.functionId)!.revisionId)
      case "ChangeBranchFunction": {
        const { change } = payload as { change: BranchFunctionChange }
        this.changes.push(change)
        return this.changeBranch(change)
      }
      case "ChangeLibraryFunction": {
        const { change } = payload as { change: LibraryFunctionChange }
        this.changes.push(change)
        return this.changeLibrary(change)
      }
      default:
        throw new Error(`Not a function call: ${tag}`)
    }
  }
  readonly call = (tag: string, payload: never) =>
    Effect.suspend(() => {
      if (this.failing.has(tag)) return Effect.fail(new ServerError({ message: "down" } as never))
      try {
        return Effect.succeed(this.answer(tag, payload))
      } catch (error) {
        return Effect.fail(error)
      }
    })
}

// --- The page ---------------------------------------------------------------------------------

const PLANNER = "wf/planner"
const story = {
  ref: "wf",
  workshop: false,
  doc: {
    stages: [
      { id: "planner", name: "Planner", kind: "stage" },
      { id: "writer", name: "Reply", kind: "reply" }
    ]
  }
}
let heard: Array<(event: unknown) => void> = []
const view = { chat: {}, forkId: "fork-1" }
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
let host: HTMLElement
let root: Root
let place: string
beforeEach(() => {
  db = new FakeServer()
  server.call = db.call
  selection.current = story
  clearDrafts()
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  heard = []
})

/** Lets reads, their renders and the settle delays (250–300 ms) finish. */
const settle = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
const text = () => document.body.textContent ?? ""
/** Until it shows: a deadline, not a delay. */
const shows = async (check: () => unknown, what = String(check)) => {
  for (let i = 0; i < 150; i++) {
    if (check()) return
    await settle(10)
  }
  throw new Error(`Never came: ${what}\n${text()}`)
}

const moved = (next: FunctionsPlace) => void (place = formatPlace(next))
const Host = ({
  start,
  onMove,
  agent,
  chat
}: {
  start: FunctionsPlace
  onMove: typeof moved
  agent: NoteAgent | null
  chat: ChatSession | null
}) => {
  const [at, setAt] = useState(start)
  return createElement(FunctionsPanel, {
    session: chat,
    agent,
    place: at,
    onPlace: (next: FunctionsPlace) => {
      onMove(next)
      setAt(next)
    }
  })
}
const open = async (
  start: FunctionsPlace = { view: "chat", item: null },
  { agent = null, chat = session }: { agent?: NoteAgent | null; chat?: ChatSession | null } = {}
) => {
  place = formatPlace(start)
  act(() => root.render(createElement(Host, { key: Math.random(), start, onMove: moved, agent, chat })))
  await shows(() => host.querySelector("[data-functions-panel]") && !text().includes("Loading"))
}
const local = (name: string): FunctionsPlace => ({ view: "chat", item: { source: "local", name } })
const attachment = (name: string, agent: string | null = null): FunctionsPlace => ({
  view: "chat",
  item: { source: "attached", name, agent }
})
const inLibrary = (functionId: string): FunctionsPlace => ({
  view: "library",
  item: { source: "library", functionId: functionId as never }
})

const rows = () => [...host.querySelectorAll<HTMLElement>("[data-function]")].map((one) => one.dataset["function"])
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent?.trim() === name)
const press = async (name: string, within?: ParentNode) => {
  const target = button(name, within)
  if (!target) throw new Error(`No button “${name}”\n${text()}`)
  await act(async () => target.click())
  await settle()
}
const box = (label: string) => {
  const direct = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]:is(input, textarea)`)
  const named = [...document.querySelectorAll("label")].find((one) => one.textContent?.trim() === label)
  const found = direct ?? (named && (document.getElementById(named.htmlFor) as HTMLInputElement | null))
  if (!found) throw new Error(`No box “${label}”`)
  return found
}
const type = async (label: string, value: string) => {
  const target = box(label)
  const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, value)
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

// --- Finding ----------------------------------------------------------------------------------

it("groups a chat's functions, says where each comes from and what's wrong, and searches them", async () => {
  db.saveLocal(define("rollDice", { group: "Dice" }))
  db.saveLocal(define("mapRoute", { group: "Maps", body: "return fn.distance(args)" }))
  const lib = db.addLibrary(define("weather", { group: "Maps" }))
  db.attached.push({ alias: "weather", agent: PLANNER, functionId: lib, revisionId: db.library.get(lib)!.revisionId })
  db.library.get(lib)!.revisionId = db.revise(lib, define("weather", { group: "Maps", body: "return 2" }))
  await open()
  await shows(() => rows().length === 3)
  expect(text()).toContain("Dice")
  expect(text()).toContain("Maps")
  expect(host.querySelector('[data-function="weather"]')!.textContent).toMatch(/Library.*Planner.*Update available/)
  expect(host.querySelector('[data-function="mapRoute"]')!.textContent).toContain("Not available: fn.distance")

  await type("Search functions", "roll")
  await shows(() => rows().join() === "rollDice")
  await type("Search functions", "nothing like it")
  await shows(() => text().includes("No functions match “nothing like it”"))
  await type("Search functions", "")
  await shows(() => rows().length === 3)
  await act(async () => host.querySelector<HTMLElement>('[data-function="rollDice"]')!.click())
  expect(place).toBe("chat/local/rollDice")
})

it("folds the groups of hundreds of functions and mounts none of their rows", async () => {
  for (let i = 0; i < 400; i++) db.saveLocal(define(`helper${i}`, { group: `Group ${i % 4}` }))
  await open()
  await shows(() => host.querySelectorAll('[aria-label="Functions here"] button').length === 4)
  expect(rows()).toEqual([])
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Functions here"] button')!.click())
  await shows(() => host.querySelector('[aria-expanded="true"]'))
})

it("says what's empty, and offers another try when the list can't be read", async () => {
  await open()
  await shows(() => text().includes("No functions yet"))
  await press("Library")
  await shows(() => text().includes("Your library has no functions"))
  expect(place).toBe("library")
  db.failing.add("ListLibraryFunctions")
  await open({ view: "library", item: null })
  await shows(() => text().includes("The functions couldn’t be read"))
  db.failing.clear()
  await press("Try again")
  await shows(() => text().includes("Your library has no functions"))
})

it("reads again when the chat's branch changes", async () => {
  await open()
  await shows(() => text().includes("No functions yet"))
  db.saveLocal(define("fresh"), "agent")
  act(() => heard.forEach((listener) => listener({ _tag: "State" })))
  await shows(() => rows().join() === "fresh")
})

// --- Editing ----------------------------------------------------------------------------------

it("writes a new function and opens it", async () => {
  await open({ view: "chat", item: { source: "new" } })
  await type("Name", "tally")
  await press("Create")
  expect(text()).toContain("Write what the function does.")
  expect(db.changes).toEqual([])
  await type("Code", "return args")
  await press("Create")
  await shows(() => place === "chat/local/tally")
  expect(db.changes[0]).toMatchObject({ _tag: "Save", expectedRevision: null })
  await shows(() => text().includes("Saved by you"))
})

it("saves over the revision it read, and says who saved it", async () => {
  const first = db.saveLocal(define("tally"), "agent")
  await open(local("tally"))
  await shows(() => text().includes("Saved by an agent"))
  expect(box("Name").readOnly).toBe(true)
  await type("Code", "return 2")
  await press("Save")
  await shows(() => text().includes("Saved by you"))
  expect(db.changes).toMatchObject([{ _tag: "Save", definition: { body: "return 2" }, expectedRevision: first }])
  expect(box("Code").value).toBe("return 2")
})

it("keeps what's typed when another revision was saved, until the user picks one", async () => {
  db.saveLocal(define("tally"))
  await open(local("tally"))
  await shows(() => document.querySelector('[aria-label="Code"]'))
  await type("Code", "return mine")
  const theirs = db.saveLocal(define("tally", { body: "return theirs" }), "agent")
  await press("Save")
  await shows(() => text().includes("This function changed while you were editing"))
  expect(db.local.get("tally")!.revisionId).toBe(theirs)
  expect(box("Code").value).toBe("return mine")
  await press("Compare")
  await shows(() => /return theirs[^]*---[^]*return mine/.test(text()))
  await press("Keep mine")
  await press("Save")
  await shows(() => db.changes.length === 2)
  expect(db.changes[1]).toMatchObject({ definition: { body: "return mine" }, expectedRevision: theirs })

  await type("Code", "return again")
  db.saveLocal(define("tally", { body: "return last" }), "agent")
  await press("Save")
  await shows(() => button("Use the saved one"))
  await press("Use the saved one")
  expect(box("Code").value).toBe("return last")
})

it("warns of calls that can't be made, before saving", async () => {
  db.saveLocal(define("put", { body: "return fn.gone(1)" }))
  await open(local("put"))
  await shows(() => text().includes("fn.gone isn’t here."))
  await type("Code", "return fn.put(tools.note_read)")
  await shows(() => text().includes("functions can’t call themselves"))
  expect(text()).toContain("tools.note_read")
})

it("gives the fixture slot the definition as it's typed", async () => {
  const seen: Array<FunctionTestProps> = []
  const off = functionTests.register({
    id: "test.fixture",
    order: 1,
    component: (props: FunctionTestProps) => {
      seen.push(props)
      return createElement("button", { type: "submit" }, "Run")
    }
  })
  const revisionId = db.saveLocal(define("tally"))
  await open(local("tally"), { agent: { id: PLANNER, name: "Planner" } })
  await shows(() => button("Run"))
  expect(seen.at(-1)).toMatchObject({
    definition: { name: "tally", body: "return 1" },
    revisionId,
    unsaved: false,
    target: { kind: "branch", chatId: "chat-1", forkId: "fork-1" },
    agent: PLANNER
  })
  await type("Code", "return 3")
  expect(seen.at(-1)).toMatchObject({ definition: { body: "return 3" }, unsaved: true })
  // Its own button isn't the editor's Save.
  await press("Run")
  expect(db.changes).toEqual([])
  await type("Code", "")
  expect(seen.at(-1)!.definition).toBeNull()
  act(() => off())
})

// --- A chat's functions -----------------------------------------------------------------------

it("archives, removes and restores", async () => {
  const revisionId = db.saveLocal(define("tally"))
  await open(local("tally"))
  await shows(() => button("Archive"))
  await press("Archive")
  await shows(() => button("Take out of the archive"))
  expect(box("Code").readOnly).toBe(true)
  await press("Take out of the archive")
  await shows(() => button("Archive"))
  await press("Remove")
  await shows(() => button("Restore"))
  await press("Restore")
  await shows(() => button("Remove"))
  expect(db.changes).toMatchObject([
    { _tag: "Archive", archived: true, expectedRevision: revisionId },
    { _tag: "Archive", archived: false, expectedRevision: revisionId },
    { _tag: "Remove", expectedRevision: revisionId },
    { _tag: "Restore", revisionId, expectedRevision: null }
  ])
})

it("duplicates under a free name, and says when the name is taken", async () => {
  db.saveLocal(define("tally"))
  db.saveLocal(define("other"))
  await open(local("tally"))
  await shows(() => button("Duplicate"))
  await press("Duplicate")
  expect(box("Name of the copy").value).toBe("tallyCopy")
  await type("Name of the copy", "other")
  await press("Create the copy")
  await shows(() => text().includes("A function with this name exists already."))
  await type("Name of the copy", "tally2")
  await press("Create the copy")
  await shows(() => place === "chat/local/tally2")
})

it("publishes to the library: a new function, then a revision of the one with its name", async () => {
  db.saveLocal(define("tally"))
  await open(local("tally"))
  await shows(() => button("Publish to library"))
  await press("Publish to library")
  await shows(() => button("Publish")?.disabled === false)
  await press("Publish")
  await shows(() => place.startsWith("library/"))
  const functionId = place.slice("library/".length)

  db.saveLocal(define("tally", { body: "return 2" }))
  await open(local("tally"))
  await shows(() => button("Publish to library"))
  await press("Publish to library")
  await shows(() => button("Add as a new revision")?.disabled === false)
  const expectedRevision = db.library.get(functionId)!.revisionId
  await press("Add as a new revision")
  await shows(() => db.changes.length === 2)
  expect(db.changes[1]).toMatchObject({ _tag: "Publish", as: "tally", into: { functionId, expectedRevision } })
  expect(db.library.size).toBe(1)
})

it("restores an earlier revision from the history", async () => {
  const first = db.saveLocal(define("tally"))
  const second = db.saveLocal(define("tally", { body: "return 2" }))
  await open(local("tally"))
  await shows(() => text().includes("History"))
  await act(async () => {
    const history = [...document.querySelectorAll("details")].find((one) => one.textContent?.includes("History"))!
    history.open = true
    history.dispatchEvent(new Event("toggle"))
  })
  await shows(() => document.querySelector(`[data-revision="${first}"]`))
  const entry = document.querySelector(`[data-revision="${first}"]`)!
  await press("Compare", entry)
  await shows(() => button("Restore this revision"))
  await press("Restore this revision")
  await shows(() => box("Code").value === "return 1")
  expect(db.changes).toMatchObject([{ _tag: "Restore", revisionId: first, expectedRevision: second }])
})

// --- The library and attachments --------------------------------------------------------------

it("attaches the revision shown to the stage it was opened for", async () => {
  const functionId = db.addLibrary(define("weather", { body: "return fn.season()" }))
  const { revisionId } = db.library.get(functionId)!
  await open(inLibrary(functionId), { agent: { id: PLANNER, name: "Planner" } })
  await shows(() => button("Attach to this story"))
  await press("Attach to this story")
  await shows(() => button("Attach")?.disabled === false)
  // What it calls is checked in the chat it's going to, before it's there.
  await shows(() => text().includes("fn.season isn’t here."))
  await press("Attach")
  await shows(() => place === `chat/attached/weather/${PLANNER}`)
  expect(db.changes).toEqual([
    { _tag: "Attach", alias: "weather", functionId, revisionId, agent: PLANNER, expectedRevision: null }
  ])
  await shows(() => text().includes("Attached for Planner."))
})

it("attaches for the whole workshop, and not under a taken name", async () => {
  selection.current = { ...story, workshop: true }
  db.saveLocal(define("weather"))
  const functionId = db.addLibrary(define("weather"))
  await open(inLibrary(functionId))
  await shows(() => button("Attach to this workshop"))
  await press("Attach to this workshop")
  await shows(() => text().includes("“weather” is taken here"))
  expect(button("Attach")!.disabled).toBe(true)
  await type("Name here", "forecast")
  await shows(() => button("Attach")?.disabled === false)
  await press("Attach")
  await shows(() => place === "chat/attached/forecast/")
  expect(db.changes).toMatchObject([{ alias: "forecast", agent: null }])
})

it("shows an update before taking it, and moves only then", async () => {
  const functionId = db.addLibrary(define("weather"))
  const pinned = db.library.get(functionId)!.revisionId
  db.attached.push({ alias: "weather", agent: null, functionId, revisionId: pinned })
  const newest = db.revise(functionId, define("weather", { body: "return fn.season()" }))
  db.library.get(functionId)!.revisionId = newest
  await open(attachment("weather"))
  await shows(() => button("Review update"))
  expect(box("Code").readOnly).toBe(true)
  await press("Review update")
  await shows(() => button("Update to this revision"))
  await shows(() => text().includes("fn.season isn’t here."))
  expect(db.attached[0]!.revisionId).toBe(pinned)
  await press("Update to this revision")
  await shows(() => !button("Review update"))
  expect(db.changes).toMatchObject([{ _tag: "Attach", revisionId: newest, expectedRevision: pinned, agent: null }])
})

it("tells apart one name attached for two stages, and marks one whose stage is gone", async () => {
  const pin = (agent: string, body: string) => {
    const functionId = db.addLibrary(define(`weather${db.library.size}`, { body }))
    db.attached.push({ alias: "weather", agent, functionId, revisionId: db.library.get(functionId)!.revisionId })
  }
  pin(PLANNER, "return 'planner'")
  pin("main", "return 'writer'")
  pin("wf/former", "return 'former'")
  await open(attachment("weather", "main"))
  await shows(() => box("Code").value === "return 'writer'")
  await shows(() => rows().length === 3)
  const marked = [...host.querySelectorAll('[data-function="weather"]')].map((one) =>
    one.textContent!.includes("Its agent isn’t in this chat’s workflow")
  )
  expect(marked).toEqual([false, false, true])
  await open(attachment("weather", PLANNER))
  await shows(() => box("Code").value === "return 'planner'")
})

it("says why a deleted original's attachment is blocked, and detaches it", async () => {
  const functionId = db.addLibrary(define("weather"))
  db.attached.push({ alias: "weather", agent: "wf/former", functionId, revisionId: "r2" })
  db.library.get(functionId)!.deleted = true
  await open(attachment("weather", "wf/former"))
  await shows(() => text().includes("Its library original was deleted."))
  expect(text()).toContain("Its agent isn’t in this chat’s workflow")
  await press("Detach")
  await shows(() => text().includes("Nothing is attached as “weather” any more"))
})

it("revises with a message, and leaves what a chat pinned", async () => {
  const functionId = db.addLibrary(define("weather"))
  const { revisionId } = db.library.get(functionId)!
  db.attached.push({ alias: "weather", agent: null, functionId, revisionId })
  await open(inLibrary(functionId))
  await shows(() => document.querySelector('[aria-label="Code"]'))
  await type("Code", "return 5")
  await type("What changed", "Better guesses")
  await press("Save")
  await shows(() => db.library.get(functionId)!.revisionId !== revisionId)
  expect(db.changes).toMatchObject([{ _tag: "Revise", message: "Better guesses", expectedRevision: revisionId }])
  expect(db.attached[0]!.revisionId).toBe(revisionId)
})

it("deletes, puts back and erases, asking first", async () => {
  const functionId = db.addLibrary(define("weather"))
  await open(inLibrary(functionId))
  await shows(() => button("Delete"))
  await press("Delete")
  await shows(() => document.querySelector('[role="alertdialog"]'))
  expect(text()).toContain("stops working in every story and workshop that attached it")
  expect(db.changes).toEqual([])
  await press("Delete", document.querySelector('[role="alertdialog"]')!)
  await shows(() => button("Put back"))
  await press("Put back")
  await shows(() => button("Archive"))
  db.library.get(functionId)!.deleted = true
  await open(inLibrary(functionId))
  await shows(() => button("Erase for good"))
  await press("Erase for good")
  await shows(() => document.querySelector('[role="alertdialog"]'))
  await press("Erase for good", document.querySelector('[role="alertdialog"]')!)
  await shows(() => place === "library")
  expect(db.library.size).toBe(0)
})

// --- Where no chat is open, and the buttons ---------------------------------------------------

it("shows the library alone without a chat, with nothing to attach to", async () => {
  const functionId = db.addLibrary(define("weather", { body: "return fn.season()" }))
  await open(inLibrary(functionId), { chat: null })
  await shows(() => button("Duplicate"))
  expect(document.querySelector('[role="tablist"]')).toBeNull()
  expect(text()).not.toContain("Attach to")
  expect(text()).not.toContain("isn’t here")
  expect(text()).toContain("fn.season")
})

it("opens the panel from its button, and the library from a settings card", async () => {
  db.saveLocal(define("tally"))
  const agent = stageAgent("wf", { id: "planner", name: "Planner", kind: "stage" })
  expect(agent).toEqual({ id: PLANNER, name: "Planner" })
  expect(stageAgent("wf", { id: "writer", name: "Reply", kind: "reply" })).toEqual({ id: "main", name: "Writer" })
  act(() => root.render(createElement(FunctionsButton, { session, agent })))
  await press("Functions")
  await shows(() => document.querySelector('[data-function="tally"]'))
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Functions for Planner")
  act(() => root.unmount())
  root = createRoot(host)
  act(() => root.render(createElement(FunctionLibrarySection)))
  await press("Function library")
  await shows(() => text().includes("Your library has no functions"))
})
