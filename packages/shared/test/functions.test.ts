// Stored functions' pure rules (src/functions.ts): names, bounds, search, a run's table, calls.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  advanceFunctionTable,
  type FrozenFunction,
  functionCallProblem,
  FunctionDefinition,
  type FunctionId,
  type FunctionRevisionId,
  functionUses,
  isFunctionName,
  MAX_FUNCTION_DEPTH,
  MAX_FUNCTION_SOURCE_BYTES,
  searchFunctions,
  unresolvedUses
} from "../src/functions.ts"
import { foldState, type StateEventData } from "../src/state.ts"

const definition = (fields: Partial<FunctionDefinition> = {}): FunctionDefinition => ({
  name: "check",
  description: "Roll d20 against a target.",
  parameters: { type: "object", properties: { target: { type: "integer" } }, required: ["target"] },
  body: "return args.target",
  ...fields
})
const fits = Schema.is(FunctionDefinition)
const frozen = (name: string, source: FrozenFunction["source"] = "local", revision = "r1"): FrozenFunction => ({
  name,
  source,
  functionId: `f-${name}` as FunctionId,
  revisionId: revision as FunctionRevisionId,
  description: "",
  group: null,
  parameters: { type: "object" },
  result: null,
  uses: { tools: [], functions: [] }
})

describe("a definition", () => {
  it("takes plain names, and no reserved, prototype or thenable one", () => {
    for (const name of ["check", "rollCheck2", "roll_check", "Check"]) expect(isFunctionName(name)).toBe(true)
    for (const name of ["", "2d6", "a-b", "a.b", "_x", "$x", "then", "constructor", "toString", "await", "tools", "fn"])
      expect(isFunctionName(name), name).toBe(false)
    expect(isFunctionName("__proto__")).toBe(false)
    expect(isFunctionName("a".repeat(65))).toBe(false)
  })

  it("bounds the source by its bytes and the schemas by size, depth and references", () => {
    expect(fits(definition())).toBe(true)
    expect(fits(definition({ body: "x".repeat(MAX_FUNCTION_SOURCE_BYTES) }))).toBe(true)
    expect(fits(definition({ body: "é".repeat(MAX_FUNCTION_SOURCE_BYTES / 2 + 1) }))).toBe(false)
    expect(fits(definition({ body: "" }))).toBe(false)
    expect(fits(definition({ parameters: { type: "array" } }))).toBe(false)
    expect(fits(definition({ parameters: { type: "object", description: "x".repeat(9000) } }))).toBe(false)
    expect(fits(definition({ parameters: { type: "object", properties: { a: { $ref: "https://x.test" } } } }))).toBe(
      false
    )
    expect(fits(definition({ parameters: { type: "object", properties: { a: { $ref: "#/$defs/a" } } } }))).toBe(true)
    let deep: Record<string, unknown> = { type: "object" }
    for (let i = 0; i < 20; i++) deep = { type: "object", properties: deep }
    expect(fits(definition({ parameters: deep }))).toBe(false)
    expect(fits(definition({ parameters: JSON.parse('{"type":"object","__proto__":{}}') }))).toBe(false)
  })

  it("lists what it declares and what its source spells", () => {
    const uses = functionUses(
      definition({
        requires: { tools: ["declared"], functions: [] },
        body: `const a = await tools.roll_dice({}); await tools["mcp.x"]({}); return fn.margin({ a }) + fn.margin({ a })`
      })
    )
    expect(uses).toEqual({ tools: ["declared", "roll_dice", "mcp.x"], functions: ["margin"] })
    expect(unresolvedUses(uses, { functions: new Set(), tools: new Set(["roll_dice"]) })).toEqual([
      "fn.margin",
      "tools.declared",
      "tools.mcp.x"
    ])
  })
})

describe("the branch's functions in state", () => {
  const ids = { function: "f1" as FunctionId, revision: "r1" as FunctionRevisionId }
  const fold = (...events: ReadonlyArray<StateEventData>) => foldState(events.map((data) => ({ scope: null, data })))

  it("binds, archives and removes a name, keeping its last revision", () => {
    const bind: StateEventData = { key: "function.bind", value: { name: "check", ...ids } }
    expect(fold().functions).toBeUndefined()
    expect(fold(bind).functions).toEqual({ check: { ...ids, status: "active" } })
    const archived = fold(bind, { key: "function.archive", value: { name: "check", archived: true } })
    expect(archived.functions?.["check"]?.status).toBe("archived")
    expect(fold(bind, { key: "function.remove", value: { name: "check" } }).functions).toEqual({
      check: { ...ids, status: "removed" }
    })
    // Taking away a name the position never had changes nothing.
    expect(fold({ key: "function.remove", value: { name: "check" } }).functions).toBeUndefined()
  })

  it("keeps an alias for each agent, and moves a pin in place", () => {
    const attach = (agent: string | null, revision = "r1"): StateEventData => ({
      key: "function.attach",
      value: { alias: "check", function: ids.function, revision: revision as FunctionRevisionId, agent }
    })
    const state = fold(attach("main"), attach("wf/scout"), attach("main", "r2"))
    expect(state.functionAttachments?.map((one) => [one.agent, one.revision])).toEqual([
      ["main", "r2"],
      ["wf/scout", "r1"]
    ])
    const gone = fold(attach(null), { key: "function.detach", value: { alias: "check", agent: null } })
    expect(gone.functionAttachments).toBeUndefined()
  })
})

describe("a run's table", () => {
  it("takes the run's own changes, and never replaces an attachment", () => {
    const table = [frozen("a"), frozen("lib", "attached")]
    const saved = advanceFunctionTable(table, { name: "b", binding: frozen("b") })
    expect(saved.map((one) => one.name)).toEqual(["a", "b", "lib"])
    expect(advanceFunctionTable(saved, { name: "a", binding: null }).map((one) => one.name)).toEqual(["b", "lib"])
    const revised = advanceFunctionTable(saved, { name: "a", binding: frozen("a", "local", "r2") })
    expect(revised.find((one) => one.name === "a")?.revisionId).toBe("r2")
    expect(advanceFunctionTable(table, { name: "lib", binding: frozen("lib") })).toEqual(table)
  })

  it("refuses a cycle by the function, whatever it's called, and calls too deep", () => {
    expect(functionCallProblem([], frozen("a"))).toBeUndefined()
    expect(functionCallProblem([frozen("a"), frozen("b")], frozen("c"))).toBeUndefined()
    expect(functionCallProblem([frozen("a"), frozen("b")], { ...frozen("a"), name: "alias" })).toContain("themselves")
    const stack = Array.from({ length: MAX_FUNCTION_DEPTH }, (_, i) => frozen(`f${i}`))
    expect(functionCallProblem(stack.slice(1), frozen("last"))).toBeUndefined()
    expect(functionCallProblem(stack, frozen("last"))).toContain("deep")
  })
})

it("searches hundreds of functions in bounded pages, an exact name first", () => {
  const all = Array.from({ length: 300 }, (_, i) => ({
    name: `roll${i}`,
    group: i % 3 === 0 ? "combat" : null,
    description: i === 7 ? "the lantern one" : ""
  }))
  const first = searchFunctions(all, {})
  expect([first.items.length, first.total, first.nextOffset]).toEqual([50, 300, 50])
  expect(first.groups).toEqual([
    { group: "combat", count: 100 },
    { group: null, count: 200 }
  ])
  expect(searchFunctions(all, { query: "roll1" }).items[0]!.name).toBe("roll1")
  expect(searchFunctions(all, { query: "LANTERN" }).items.map((one) => one.name)).toEqual(["roll7"])
  expect(searchFunctions(all, { group: "combat", offset: 90 })).toMatchObject({ total: 100, nextOffset: null })
})
