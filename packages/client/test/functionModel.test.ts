// The Functions panel's logic without its views: the open function in the URL, the editor's boxes
// to a definition and back, what a name can reach, and a long list read a page at a time.
import type { BranchFunction, FunctionDefinition, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { FunctionRefused } from "@dreamspan/shared/functions.ts"
import { isUserDraftForm } from "@dreamspan/shared/drafts.ts"
import { Cause } from "effect"
import { describe, expect, it, vi } from "vitest"
import type { ActionResult } from "../src/actions.tsx"
import { describeCause } from "../src/errors.ts"
import { definitionText, formChanged, formOf, readForm } from "../src/features/functions/definition.ts"
import {
  FunctionPages,
  groupSection,
  type ListAsk,
  type ListPage,
  listRows,
  openSections,
  searchSection
} from "../src/features/functions/pages.ts"
import { type FunctionsPlace, formatPlace, parsePlace } from "../src/features/functions/place.ts"
import { aliasState, reachOf } from "../src/features/functions/reach.ts"

const revision = "revision-1" as FunctionRevisionId
const definition: FunctionDefinition = {
  name: "tally",
  description: "Adds numbers.",
  group: "Dice",
  parameters: { type: "object", properties: { values: { type: "array" } } },
  result: { type: "number" },
  requires: { tools: ["note_read"], functions: ["round"] },
  body: "return args.values.length"
}

it("keeps every place through the URL, and opens the list for anything else", () => {
  const places: ReadonlyArray<FunctionsPlace> = [
    { view: "chat", item: null },
    { view: "chat", item: { source: "new" } },
    { view: "chat", item: { source: "local", name: "tally" } },
    { view: "chat", item: { source: "attached", name: "tally", agent: null } },
    { view: "chat", item: { source: "attached", name: "tally", agent: "main" } },
    { view: "chat", item: { source: "attached", name: "tally", agent: "builtin:workflow/director/planner" } },
    { view: "library", item: null },
    { view: "library", item: { source: "new" } },
    { view: "library", item: { source: "library", functionId: "f-1" as never } }
  ]
  for (const place of places) expect(parsePlace(formatPlace(place))).toEqual(place)
  for (const text of ["", "elsewhere/x", "chat/local", "chat/attached/"])
    expect(parsePlace(text)).toEqual({ view: "chat", item: null })
})

describe("the editor's boxes", () => {
  it("hold a definition and give the same one back", () => {
    const form = formOf(definition, revision)
    expect(readForm(form)).toEqual({ definition, problems: {} })
    expect(formChanged({ ...form, base: null }, form)).toBe(false)
    expect(formChanged({ ...form, body: "return 1" }, form)).toBe(true)
  })

  it("leave out what's optional and empty", () => {
    const { definition: read } = readForm({ ...formOf(null, null), name: "roll", body: "return 4" })
    expect(read).toEqual({
      name: "roll",
      description: "",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      body: "return 4"
    })
  })

  it("say what's wrong beside each box", () => {
    const { definition: read, problems } = readForm({
      ...formOf(definition, revision),
      name: "return",
      parameters: '{"type":"array"}',
      result: "{oops",
      functions: "round, not-a-name",
      body: " "
    })
    expect(read).toBeNull()
    expect(Object.keys(problems).sort()).toEqual(["body", "functions", "name", "parameters", "result"])
    expect(problems.parameters).toContain('"object"')
    expect(problems.result).toContain("valid JSON")
    expect(problems.functions).toContain("not-a-name")
  })

  it("refuse code over the limit, counted in bytes", () => {
    const form = { ...formOf(definition, revision), body: "é".repeat(127 * 1024) }
    expect(readForm({ ...form, body: form.body + "é" }).problems).toEqual({})
    expect(readForm({ ...form, body: "é".repeat(132 * 1024) }).problems.body).toContain("256 KiB")
  })

  it("compare revisions by everything they hold", () => {
    const text = definitionText(definition)
    for (const part of ["tally", "Dice", "Adds numbers.", "note_read", "round", "return args.values.length"])
      expect(text).toContain(part)
  })
})

const row = (change: Partial<BranchFunction>): BranchFunction =>
  ({ name: "tally", source: "local", status: "active", agent: null, blocked: null, ...change }) as BranchFunction

describe("reach", () => {
  const stage = "wf/planner"
  it("says whether an agent can call a name", () => {
    expect(reachOf([], stage)).toEqual({ state: "missing" })
    expect(reachOf([row({})], stage)).toEqual({ state: "ready" })
    expect(reachOf([row({ source: "attached", agent: stage })], stage)).toEqual({ state: "ready" })
    expect(reachOf([row({ source: "attached", agent: "main" })], stage)).toEqual({
      state: "elsewhere",
      agents: ["main"]
    })
    // What every agent calls must be there for every agent.
    expect(reachOf([row({ source: "attached", agent: "main" })], null).state).toBe("elsewhere")
    expect(reachOf([row({ status: "archived" })], stage)).toEqual({ state: "archived" })
    expect(reachOf([row({ status: "removed" })], stage)).toEqual({ state: "missing" })
    expect(reachOf([row({ blocked: "deleted" })], stage)).toEqual({ state: "blocked" })
  })

  it("says what attaching under a name meets", () => {
    const attached = (agent: string | null, functionId = "f-1") =>
      row({ source: "attached", agent, functionId: functionId as never, revisionId: revision })
    expect(aliasState([], null, "f-1")).toEqual({ state: "free" })
    expect(aliasState([row({ status: "removed" })], null, "f-1")).toEqual({ state: "free" })
    expect(aliasState([row({ status: "archived" })], null, "f-1")).toEqual({ state: "taken", by: "local" })
    expect(aliasState([attached(null)], null, "f-1")).toEqual({ state: "attached", revision })
    expect(aliasState([attached(null, "f-2")], null, "f-1")).toEqual({ state: "taken", by: "attached" })
    expect(aliasState([attached("main")], stage, "f-1")).toEqual({ state: "free" })
    expect(aliasState([attached("main")], null, "f-1")).toEqual({ state: "taken", by: "attached" })
    expect(aliasState([attached(null)], stage, "f-1")).toEqual({ state: "taken", by: "attached" })
  })
})

describe("a long list", () => {
  interface Item {
    readonly name: string
    readonly group: string | null
  }
  const failure = { tag: "ServerError", message: "Down.", problems: [], reason: null }
  /** 900 functions in three groups, answered the way the server pages them. */
  const setup = (items: Array<Item>) => {
    const asks: Array<ListAsk> = []
    let down = false
    const read = async (ask: ListAsk): Promise<ActionResult<ListPage<Item>>> => {
      asks.push(ask)
      if (down) return { ok: false, error: failure }
      const matching = items.filter(
        (item) => (ask.group === undefined || item.group === ask.group) && item.name.includes(ask.query ?? "")
      )
      const offset = ask.offset ?? 0
      const page = matching.slice(offset, offset + (ask.limit ?? 50))
      const counts = new Map<string | null, number>()
      for (const { group } of items) counts.set(group, (counts.get(group) ?? 0) + 1)
      const next = offset + page.length
      return {
        ok: true,
        value: {
          items: page,
          total: items.length,
          groups: [...counts].map(([group, count]) => ({ group, count })),
          nextOffset: next < matching.length ? next : null
        }
      }
    }
    const pages = new FunctionPages<Item>(read, (item) => item.name)
    return { pages, asks, setDown: (next: boolean) => (down = next) }
  }
  const many = Array.from({ length: 900 }, (_, i) => ({ name: `fn${i}`, group: ["Dice", "Maps", null][i % 3]! }))
  const idle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const key = (item: Item) => item.name

  it("starts with its groups folded and reads a group's page when it's opened", async () => {
    const { pages, asks } = setup(many)
    await pages.refresh()
    const none = new Map<string, boolean>()
    expect(openSections(pages.snapshot(), "", none)).toEqual([])
    expect(listRows(pages.snapshot(), "", none, key).map((one) => one.kind)).toEqual(["group", "group", "group"])
    expect(asks).toEqual([{ limit: 1 }])
    const maps = groupSection("Maps")
    pages.show(maps)
    await idle()
    const open = new Map([[maps.key, true]])
    const rows = listRows(pages.snapshot(), "", open, key)
    expect(rows.filter((one) => one.kind === "item")).toHaveLength(50)
    expect(rows.at(-2)?.kind).toBe("more")
    await pages.more(maps)
    expect(listRows(pages.snapshot(), "", open, key).filter((one) => one.kind === "item")).toHaveLength(100)
  })

  it("reads as much again after a change, with no row leaving meanwhile", async () => {
    const items = [...many]
    const { pages } = setup(items)
    await pages.refresh()
    const dice = groupSection("Dice")
    pages.show(dice)
    await idle()
    await pages.more(dice)
    const shown = () => pages.snapshot().sections.get(dice.key)!.items.map(key)
    const seen = vi.fn(() => expect(shown().length).toBeGreaterThanOrEqual(100))
    pages.subscribe(seen)
    items.unshift({ name: "newest", group: "Dice" })
    await pages.refresh()
    expect(seen).toHaveBeenCalled()
    expect(shown()[0]).toBe("newest")
    expect(shown()).toHaveLength(100)
  })

  it("keeps what it has when a read fails, and recovers", async () => {
    const { pages, setDown } = setup(many)
    await pages.refresh()
    const maps = groupSection("Maps")
    pages.show(maps)
    await idle()
    setDown(true)
    await pages.refresh()
    expect(pages.snapshot().error).toEqual(failure)
    expect(pages.snapshot().sections.get(maps.key)).toMatchObject({ error: failure })
    expect(pages.snapshot().sections.get(maps.key)!.items).toHaveLength(50)
    setDown(false)
    await pages.refresh()
    expect(pages.snapshot().error).toBeNull()
    expect(pages.snapshot().sections.get(maps.key)!.error).toBeNull()
  })

  it("keeps one search at a time, ungrouped", async () => {
    const { pages } = setup(many)
    await pages.refresh()
    pages.show(searchSection("fn1"))
    pages.show(searchSection("fn12"))
    await idle()
    expect([...pages.snapshot().sections.keys()]).toEqual([searchSection("fn12").key])
    const rows = listRows(pages.snapshot(), "fn12", new Map(), key)
    expect(rows.every((one) => one.kind === "item")).toBe(true)
    expect(rows).toHaveLength(11)
  })
})

it("words a refusal for the user, not for an agent", () => {
  const describe = (reason: FunctionRefused["reason"], message: string) =>
    describeCause(Cause.fail(new FunctionRefused({ reason, message })))
  expect(describe("stale", "Read it again")).toMatchObject({ tag: "FunctionRefused", reason: "stale" })
  expect(describe("stale", "Read it again").message).toContain("changed since you opened it")
  expect(describe("exists", "Give its revision").message).not.toContain("revision")
  expect(describe("limit", "This branch is full.").message).toBe("This branch is full.")
})

it("keeps the editor's boxes as one draft", () => {
  expect(isUserDraftForm("function:library:new", "Function")).toBe(true)
  expect(isUserDraftForm("function-copy:library:x", "Name")).toBe(false)
  expect(isUserDraftForm("chat:x", "Function")).toBe(false)
})
