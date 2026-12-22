// The fixture-test contract (src/functionTestApi.ts): what a request and an answer may hold.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { FunctionDefinition } from "../src/functions.ts"
import {
  FunctionTestApi,
  type FunctionTestRequest,
  FunctionTestRefused,
  FunctionTestResult,
  MAX_TEST_DATA_BYTES,
  MAX_TEST_RESULTS,
  MAX_TEST_TOOLS,
  MAX_TOOL_NAME,
  testDataHasProto,
  testDataTooDeep,
  type TestTool
} from "../src/functionTestApi.ts"

const rpc = FunctionTestApi.requests.get("RunFunctionTest")!
const definition: FunctionDefinition = {
  name: "check",
  description: "",
  parameters: { type: "object" },
  body: "return (await tools.roll_dice({})).data.total"
}
const request = (fields: object = {}) => ({
  definition,
  revisionId: null,
  target: { kind: "library", functionId: null },
  agent: null,
  input: { target: 14 },
  tools: [tool("roll_dice")],
  ...fields
})
const tool = (name: string, count = 1): TestTool => ({
  tool: name,
  results: Array.from({ length: count }, (_, i) => ({ _tag: "Returns", text: `${i}`, data: { total: i } })),
  repeatLast: false
})
const fits = (fields?: object) => Schema.is(rpc.payloadSchema)(request(fields))

describe("a request", () => {
  it("survives the wire with its results in order, for a draft, an attachment and a branch", () => {
    const sent = request({
      revisionId: "r1",
      target: { kind: "branch", chatId: "c1", forkId: "f1" },
      attachment: { alias: "verify", functionId: "lib1" },
      tools: [
        {
          tool: "mcp.odd-name",
          repeatLast: true,
          results: [
            { _tag: "Returns", text: "first" },
            { _tag: "Fails", code: "tool_error", message: "second" },
            { _tag: "Returns", text: "", data: null }
          ]
        }
      ]
    }) as unknown as FunctionTestRequest
    const codec = Schema.toCodecJson(Schema.Struct({ payload: rpc.payloadSchema })) as unknown as Schema.Codec<unknown>
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(codec)({ payload: sent })))
    expect(Schema.decodeUnknownSync(codec)(wire)).toEqual({ payload: sent })
  })

  it("bounds the tools, the results and their size, and takes each tool once", () => {
    expect(fits()).toBe(true)
    expect(fits({ tools: [] })).toBe(true)
    expect(fits({ tools: [tool("a"), tool("a")] })).toBe(false)
    expect(fits({ tools: [tool("a", 0)] })).toBe(false)
    expect(fits({ tools: [tool("a", MAX_TEST_RESULTS)] })).toBe(true)
    expect(fits({ tools: [tool("a", MAX_TEST_RESULTS), tool("b")] })).toBe(false)
    expect(fits({ tools: Array.from({ length: MAX_TEST_TOOLS + 1 }, (_, i) => tool(`t${i}`)) })).toBe(false)
    expect(fits({ input: { text: "é".repeat(MAX_TEST_DATA_BYTES / 2) } })).toBe(false)
  })

  it("takes only an object of plain, shallow JSON as input", () => {
    expect(fits({ input: [1] })).toBe(false)
    expect(fits({ input: { at: () => 1 } })).toBe(false)
    expect(fits({ input: { at: Infinity } })).toBe(false)
    let deep: unknown = 1
    // One less than the 64 a script can be given: each is inside another object there.
    for (let i = 0; i < 63; i++) deep = [deep]
    expect(testDataTooDeep(deep)).toBe(false)
    expect(testDataTooDeep([deep])).toBe(true)
    const result = (data: unknown) => [{ ...tool("a"), results: [{ _tag: "Returns", text: "", data }] }]
    expect(fits({ input: { deep }, tools: result(deep) })).toBe(true)
    expect(fits({ input: { deep: [deep] } })).toBe(false)
    expect(fits({ tools: result([deep]) })).toBe(false)
  })

  it("refuses a key __proto__ in a tool's data, at any depth, but not in the input", () => {
    const result = (data: unknown) => [{ ...tool("a"), results: [{ _tag: "Returns", text: "", data }] }]
    for (const text of ['{"__proto__":1}', '{"__proto__":null}', '[{"a":{"b":[{"__proto__":{"c":1}}]}}]']) {
      const data = JSON.parse(text) as unknown
      expect(testDataHasProto(data), text).toBe(true)
      expect(fits({ tools: result(data) }), text).toBe(false)
      // What the function was given is for the test to report.
      expect(fits({ input: { data } }), text).toBe(true)
    }
    expect(fits({ input: JSON.parse('{"__proto__":{"a":1}}') as unknown })).toBe(true)
    // Only a key, and only that one.
    for (const data of ["__proto__", ["__proto__"], { a: "__proto__", constructor: 1, prototype: {}, proto: null }])
      expect(fits({ tools: result(data) })).toBe(true)
  })
})

describe("an answer", () => {
  const answer = (fields: object = {}) => ({
    outcome: { _tag: "MissingResult", tool: "roll_dice", call: 2 },
    calls: [
      { _tag: "Function", name: "roll", parent: null, revisionId: "r2", ...call("unfinished") },
      { _tag: "Tool", name: "roll_dice", parent: 0, call: 2, ...call("missing") }
    ],
    callCount: 2,
    logs: { text: "", bytes: 0, cut: false },
    durationMs: 3,
    ...fields
  })
  const call = (status: string) => ({ args: { text: "{}", bytes: 2, cut: false }, status, result: null, error: null })

  it("holds a missing result and the calls around it", () => {
    expect(Schema.is(FunctionTestResult)(answer())).toBe(true)
  })
  it("says when a missing result's tool has a longer name than it shows", () => {
    const missing = { _tag: "MissingResult", tool: "x".repeat(MAX_TOOL_NAME), call: 1 }
    expect(Schema.is(FunctionTestResult)(answer({ outcome: { ...missing, cut: true } }))).toBe(true)
    expect(Schema.is(FunctionTestResult)(answer({ outcome: { ...missing, cut: false } }))).toBe(false)
  })
  it("tells a schema that can't be used from data that doesn't match one", () => {
    const failed = (kind: string) => answer({ outcome: { _tag: "Failed", kind, message: "", at: null } })
    for (const kind of ["schema", "input", "result"]) expect(Schema.is(FunctionTestResult)(failed(kind))).toBe(true)
    expect(Schema.is(FunctionTestResult)(failed("other"))).toBe(false)
  })
  it("is bounded: calls, and the text of each", () => {
    const one = answer().calls[1]!
    expect(Schema.is(FunctionTestResult)(answer({ calls: Array(256).fill(one), callCount: 9000 }))).toBe(true)
    expect(Schema.is(FunctionTestResult)(answer({ calls: Array(257).fill(one) }))).toBe(false)
    const long = { ...one, args: { text: "x".repeat(2049), bytes: 2049, cut: false } }
    expect(Schema.is(FunctionTestResult)(answer({ calls: [long] }))).toBe(false)
  })
  it("is bounded in the names it gives, which a script can make up", () => {
    const named = (name: string) => [
      { _tag: "MissingResult", tool: name, call: 1 },
      { _tag: "Failed", kind: "error", message: "", at: { function: name, line: 1, column: null } }
    ]
    for (const outcome of named("x".repeat(MAX_TOOL_NAME)))
      expect(Schema.is(FunctionTestResult)(answer({ outcome }))).toBe(true)
    for (const outcome of named("x".repeat(MAX_TOOL_NAME + 1)))
      expect(Schema.is(FunctionTestResult)(answer({ outcome }))).toBe(false)
  })
  it("has an error of its own for a server that can't run it", () => {
    expect(Schema.is(rpc.errorSchema)(new FunctionTestRefused({ reason: "busy", message: "Later" }))).toBe(true)
  })
})
