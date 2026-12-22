// @vitest-environment jsdom
// The function editor's Test section against a stand-in for the test RPC: what it sends, what it
// shows, and that nothing runs before Run test is pressed. Synthetic data only.
import type { FunctionDefinition, FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import {
  FunctionTestRefused,
  type FunctionTestRequest,
  type FunctionTestResult,
  MAX_TEST_DATA_BYTES,
  type TestCall
} from "@dreamspan/shared/functionTestApi.ts"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import { isUserDraftForm } from "@dreamspan/shared/drafts.ts"
import { Effect, Exit } from "effect"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { describeCause } from "../src/errors.ts"
import {
  callDepths,
  calledAs,
  EMPTY_FIXTURES,
  type FixtureForm,
  fixtureKey,
  laidOut,
  NEW_RESULT,
  newTool,
  readFixtures,
  withResultFor
} from "../src/features/functions/fixtures.ts"
import { type FunctionTestProps, functionTests } from "../src/features/functions/testing.ts"
import { SlotOutlet } from "../src/slots.tsx"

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
        const exit = await Effect.runPromiseExit(call(null))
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
const kept = vi.hoisted(() => ({ drafts: new Map<string, string>(), open: false }))
// The drafts themselves have their own tests: here a draft is a text kept until it ends.
vi.mock("../src/features/editor/durable.tsx", async () => {
  const react = await import("react")
  return {
    useDurableForm: (key: string, _field: string, saved: object) => {
      const [, bump] = react.useReducer((n: number) => n + 1, 0)
      const values = JSON.parse(kept.drafts.get(key) ?? JSON.stringify(saved))
      const end = () => (kept.drafts.delete(key), bump(), true)
      return {
        values,
        ready: true,
        edit: (change: object) => {
          kept.drafts.set(key, JSON.stringify({ ...values, ...change }))
          bump()
        },
        commit: async (save: () => Promise<boolean>) => (await save()) && end(),
        discard: async () => end(),
        refusedAction: null,
        draft: { error: null }
      }
    },
    useOpenPlace: () => {
      const [open, setOpen] = react.useState(kept.open)
      return [open, (next: boolean) => setOpen((kept.open = next))]
    }
  }
})
vi.mock("../src/features/editor/userDraft.tsx", () => ({ UserDraftUndo: () => null }))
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
const { registerFunctionFixtures } = await import("../src/features/functions/registerFixtures.tsx")
await import("../src/features/functions/FunctionFixtures.tsx")
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const chatId = "chat-1" as ChatId
const revision = (id: string) => id as FunctionRevisionId
const define = (body: string, name = "check"): FunctionDefinition => ({
  name,
  description: "",
  parameters: { type: "object" },
  body
})
const props = (change: Partial<FunctionTestProps> = {}): FunctionTestProps => ({
  definition: define("return (await tools.roll_dice({})).data.total"),
  revisionId: revision("r1"),
  unsaved: false,
  target: { kind: "branch", chatId, forkId: null },
  agent: null,
  ...change
})
const excerpt = (text: string) => ({ text, bytes: text.length, cut: false })
const toolCall = (change: Partial<Extract<TestCall, { _tag: "Tool" }>> = {}): TestCall => ({
  _tag: "Tool",
  name: "roll_dice",
  call: 1,
  parent: null,
  args: excerpt("{}"),
  status: "returned",
  result: excerpt('{"text":"17"}'),
  error: null,
  ...change
})
const gave = (change: Partial<FunctionTestResult> = {}): FunctionTestResult => ({
  outcome: { _tag: "Returned", value: excerpt('{"margin":3}') },
  calls: [],
  callCount: 0,
  logs: excerpt(""),
  durationMs: 12,
  ...change
})

let host: HTMLElement
let root: Root
let requests: Array<FunctionTestRequest>
let answer: Effect.Effect<FunctionTestResult, unknown>
let unregister: () => void

beforeEach(() => {
  kept.drafts.clear()
  kept.open = false
  requests = []
  answer = Effect.succeed(gave())
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
  unregister = registerFunctionFixtures((_, request) => Effect.suspend(() => (requests.push(request), answer)))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  unregister()
})

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))
const show = async (next: FunctionTestProps) => {
  await act(async () => root.render(createElement(SlotOutlet<FunctionTestProps>, { slot: functionTests, props: next })))
  await settle()
}
const openTest = async (next = props()) => {
  await show(next)
  await act(async () => {
    host.querySelector("details")!.open = true
  })
  await settle()
}
const text = () => host.textContent
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === name)
const press = async (name: string) => {
  const found = button(name)
  if (!found) throw new Error(`No button “${name}”\n${text()}`)
  await act(async () => found.click())
  await settle()
}
const boxes = (label: string) => [
  ...host.querySelectorAll<HTMLInputElement>(`[aria-label="${label}"]:is(input, textarea)`),
  ...[...host.querySelectorAll("label")]
    .filter((one) => one.textContent === label)
    .map((one) => document.getElementById(one.htmlFor) as HTMLInputElement)
]
const type = async (label: string, value: string, at = 0) => {
  const target = boxes(label)[at]!
  const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, value)
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

describe("the Test section", () => {
  it("runs nothing when it's shown, opened, typed in or left", async () => {
    await openTest()
    await type("Test input", '{"target":14}')
    await show(props({ definition: define("return 2"), unsaved: true }))
    act(() => root.render(null))
    expect(requests).toEqual([])
    expect([...kept.drafts.keys()]).toEqual(["function-test:chat-1::local:check"])
  })

  it("writes no draft until something is typed", async () => {
    await openTest()
    expect(kept.drafts.size).toBe(0)
  })

  it("runs the unsaved draft with the results in the order given", async () => {
    const draft = define("return tools.roll_dice({})")
    await openTest(props({ definition: draft, unsaved: true }))
    await type("Test input", '{"target":14}')
    await press("tools.roll_dice")
    await type("Data", '{"total":17}')
    await press("Add a result")
    await type("Text", "second", 1)
    await press("Move result 2 up")
    await press("Add a result")
    await act(async () =>
      [...host.querySelectorAll<HTMLElement>('[aria-label="Result 3"] button')]
        .find((one) => one.textContent === "Fails")!
        .click()
    )
    await type("Message", "No dice")
    await press("Run test")
    expect(requests).toEqual([
      {
        definition: draft,
        revisionId: "r1",
        target: { kind: "branch", chatId, forkId: null },
        agent: null,
        input: { target: 14 },
        tools: [
          {
            tool: "roll_dice",
            repeatLast: false,
            results: [
              { _tag: "Returns", text: "second" },
              { _tag: "Returns", text: "", data: { total: 17 } },
              { _tag: "Fails", code: "tool_error", message: "No dice" }
            ]
          }
        ]
      }
    ])
    expect(text()).toContain("Finished in 12 ms")
    expect(text()).toContain('"margin": 3')
  })

  it("tests an attachment under its alias", async () => {
    const attachment = { alias: "verify", functionId: "lib-1" as FunctionId }
    await openTest(props({ attachment, agent: "main" }))
    await press("Run test")
    expect(requests).toMatchObject([{ attachment, agent: "main" }])
  })

  it("marks what can't be sent, and doesn't send it", async () => {
    await openTest()
    await type("Test input", "[1]")
    await press("Add a tool")
    await type("Data", "{oops")
    expect(text()).not.toContain("Name the tool.")
    await press("Run test")
    expect(requests).toEqual([])
    expect(text()).toContain("The input is a JSON object, in { }.")
    expect(text()).toContain("Name the tool.")
    expect(text()).toContain("This isn’t valid JSON")
    await show(props({ definition: null }))
    expect(text()).toContain("Fix what’s wrong in the function’s boxes first.")
  })

  it("shows a missing result, and adds a place for it", async () => {
    answer = Effect.succeed(
      gave({
        outcome: { _tag: "MissingResult", tool: "roll_dice", call: 2 },
        calls: [toolCall(), toolCall({ call: 2, status: "missing", result: null })],
        callCount: 2
      })
    )
    await openTest()
    await press("tools.roll_dice")
    await press("Run test")
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("No result for call 2 of tools.roll_dice")
    expect(host.querySelector('[aria-label="Calls"]')!.textContent).toContain("No result")
    await act(async () => host.querySelector<HTMLElement>('[role="alert"] button')!.click())
    expect(boxes("Data")).toHaveLength(2)
    expect(text()).toContain("Changed since this run.")
  })

  it("shows the result it adds for a call past those shown, once", async () => {
    answer = Effect.succeed(gave({ outcome: { _tag: "MissingResult", tool: "roll_dice", call: 11 } }))
    kept.drafts.set(
      "function-test:chat-1::local:check",
      JSON.stringify({ input: "{}", tools: [{ ...newTool("roll_dice"), results: Array(10).fill(NEW_RESULT) }] })
    )
    await openTest()
    await press("Run test")
    const offer = () => host.querySelector<HTMLElement>('[role="alert"] button')
    await act(async () => offer()!.click())
    await settle()
    expect(host.querySelector('[aria-label="Result 11"]')!.contains(document.activeElement)).toBe(true)
    expect(offer()).toBeNull()
    expect(text()).toContain("That call has a result now")
    // Taken away again, it's offered again.
    await press("Remove result 11")
    expect(offer()).not.toBeNull()
    await act(async () => host.querySelector<HTMLElement>('[role="checkbox"]')!.click())
    expect(offer()).toBeNull()
  })

  it("says where the code fails, and lists calls in order under the function that made them", async () => {
    answer = Effect.succeed(
      gave({
        outcome: {
          _tag: "Failed",
          kind: "syntax",
          message: "Unexpected token",
          at: { function: "roll", line: 3, column: 5 }
        },
        logs: excerpt("rolling"),
        calls: [
          {
            _tag: "Function",
            name: "roll",
            revisionId: revision("r9"),
            parent: null,
            args: excerpt("{}"),
            status: "failed",
            result: null,
            error: "Unexpected token"
          },
          toolCall({ parent: 0 }),
          toolCall({ name: "note_read", status: "unfinished", result: null })
        ],
        callCount: 3
      })
    )
    await openTest()
    await press("Run test")
    expect(text()).toContain("The code can’t be readUnexpected tokenfn.roll, line 3, column 5")
    expect(text()).toContain("rolling")
    const calls = [...host.querySelectorAll<HTMLElement>("[data-call]")]
    expect(calls.map((one) => [one.dataset["call"], one.dataset["depth"]])).toEqual([
      ["roll", "0"],
      ["roll_dice", "1"],
      ["note_read", "0"]
    ])
    expect(calls[2]!.textContent).toContain("Not finished")
  })

  it("says that a schema can't be used, not that the input is wrong", async () => {
    answer = Effect.succeed(
      gave({ outcome: { _tag: "Failed", kind: "schema", message: "parameters has madeUp", at: null } })
    )
    await openTest()
    await press("Run test")
    expect(text()).toContain("The function’s schema can’t be usedparameters has madeUp")
    expect(text()).not.toContain("doesn’t match")
  })

  it("shows a name code made up as code has it, and offers no box that can't hold it", async () => {
    for (const [name, shown, offered] of [
      ["not a name", 'tools["not a name"]', true],
      ["", 'tools[""]', false],
      [" padded", 'tools[" padded"]', false]
    ] as const) {
      answer = Effect.succeed(
        gave({
          outcome: { _tag: "MissingResult", tool: name, call: 1 },
          calls: [toolCall({ name, status: "missing", result: null })],
          callCount: 1
        })
      )
      await openTest()
      await press("Run test")
      const alert = host.querySelector('[role="alert"]')!
      expect(alert.textContent).toContain(`No result for call 1 of ${shown}`)
      expect(alert.querySelector("button") !== null).toBe(offered)
      expect(host.querySelector('[aria-label="Calls"]')!.textContent).toContain(shown)
    }
    expect(calledAs("fn", "roll")).toBe("fn.roll")
  })

  it("offers a result for a name as long as a box can hold, not for the start of a longer one", async () => {
    const name = "x".repeat(200)
    // A tool called what's left of a longer name isn't that tool.
    const same = { input: "{}", tools: [{ ...newTool(name), repeatLast: true }] }
    for (const [cut, form, offered] of [
      [{}, EMPTY_FIXTURES, true],
      [{ cut: true }, EMPTY_FIXTURES, false],
      [{ cut: true }, same, false]
    ] as const) {
      kept.drafts.set("function-test:chat-1::local:check", JSON.stringify(form))
      answer = Effect.succeed(gave({ outcome: { _tag: "MissingResult", tool: name, call: 1, ...cut } }))
      await openTest()
      await press("Run test")
      const alert = host.querySelector('[role="alert"]')!
      expect(alert.querySelector("button") !== null).toBe(offered)
      expect(alert.textContent).not.toContain("has a result now")
    }
  })

  it("mounts a long trace and a long sequence in parts", async () => {
    answer = Effect.succeed(gave({ calls: Array.from({ length: 256 }, () => toolCall()), callCount: 9000 }))
    kept.drafts.set(
      "function-test:chat-1::local:check",
      JSON.stringify({ input: "{}", tools: [{ ...newTool("roll_dice"), results: Array(200).fill(NEW_RESULT) }] })
    )
    await openTest()
    expect(boxes("Data")).toHaveLength(10)
    await press("Run test")
    expect(requests[0]!.tools[0]!.results).toHaveLength(200)
    expect(host.querySelectorAll("[data-call]")).toHaveLength(50)
    expect(text()).toContain("9,000 calls")
    for (let i = 0; i < 5; i++) await press(`Show more (${206 - i * 50})`)
    expect(host.querySelectorAll("[data-call]")).toHaveLength(256)
    expect(text()).toContain("Only the first 256 calls are kept.")
  })

  it("stops a run when asked, and when it's left", async () => {
    let stopped = 0
    answer = Effect.onInterrupt(Effect.never, () => Effect.sync(() => void stopped++))
    await openTest()
    await press("Run test")
    await press("Stop")
    expect(stopped).toBe(1)
    expect(text()).not.toContain("wasn’t run")
    await press("Run test")
    act(() => root.render(null))
    await settle()
    expect(stopped).toBe(2)
    expect(requests).toHaveLength(2)
  })

  it("says when the server can't run it", async () => {
    answer = Effect.fail(new FunctionTestRefused({ reason: "busy", message: "too many scripts are running" }))
    await openTest()
    await press("Run test")
    expect(text()).toContain("The test wasn’t runToo many scripts are running.")
  })
})

describe("the boxes as a request", () => {
  const form = (change: Partial<FixtureForm>) => readFixtures({ ...EMPTY_FIXTURES, ...change })

  it("takes a tool by either spelling, once", () => {
    expect(form({ tools: [newTool(" tools.a ")] }).fixtures?.tools[0]?.tool).toBe("a")
    expect([...form({ tools: [newTool("a"), newTool("tools.a")] }).problems.keys()]).toEqual(["tool:1"])
  })
  it("refuses what's too large or too deep before it's sent", () => {
    const large = { ...newTool("a"), results: [{ ...NEW_RESULT, text: "x".repeat(MAX_TEST_DATA_BYTES) }] }
    expect([...form({ tools: [large] }).problems.keys()]).toEqual(["size"])
    expect([...form({ input: `{"a":${"[".repeat(70)}${"]".repeat(70)}}` }).problems.keys()]).toEqual(["input"])
  })
  it("takes data and arguments as deep as a tool's result and args can hold them", () => {
    const deep = (levels: number) => "[".repeat(levels) + "]".repeat(levels)
    const data = (levels: number) => ({ ...newTool("a"), results: [{ ...NEW_RESULT, data: deep(levels) }] })
    expect(form({ tools: [data(63)], input: `{"a":${deep(63)}}` }).fixtures).not.toBeNull()
    expect([...form({ tools: [data(64)], input: `{"a":${deep(64)}}` }).problems.keys()]).toEqual(["input", "data:0:0"])
  })
  it("refuses numbers JSON can't carry", () => {
    expect([...form({ input: '{"a":[1e999]}' }).problems]).toEqual([["input", "A number in this is too large."]])
    const data = { ...newTool("a"), results: [{ ...NEW_RESULT, data: "-1e999" }] }
    expect([...form({ tools: [data] }).problems.keys()]).toEqual(["data:0:0"])
    expect(form({ input: '{"a":1e308}' }).fixtures?.input).toEqual({ a: 1e308 })
  })
  it("refuses a key __proto__ in data, at any depth, and leaves the input to the test", () => {
    const data = (text: string) => ({ ...newTool("a"), results: [{ ...NEW_RESULT, data: text }] })
    for (const text of ['{"__proto__":{"a":1}}', '[{"a":[{"__proto__":null}]}]'])
      expect([...form({ tools: [data(text)] }).problems]).toEqual([["data:0:0", "A key in this can’t be “__proto__”."]])
    expect(form({ tools: [data('["__proto__"]')] }).fixtures).not.toBeNull()
    const input = '{"__proto__":{"a":1},"b":{"__proto__":2}}'
    expect(JSON.stringify(form({ input }).fixtures?.input)).toBe(input)
  })
  it("adds a result to a tool, or the tool", () => {
    expect(withResultFor([], "a")).toEqual([newTool("a")])
    expect(withResultFor([newTool("tools.a")], "a")[0]!.results).toHaveLength(2)
  })
  it("keeps each function's test apart, as a form", () => {
    const branch = { target: { kind: "branch", chatId, forkId: null }, agent: null, revisionId: revision("r") } as const
    const keys = [
      fixtureKey(branch, "check"),
      fixtureKey(branch, "new"),
      fixtureKey({ ...branch, revisionId: null }, "check"),
      fixtureKey({ ...branch, attachment: { alias: "check", functionId: "l1" as FunctionId } }, "check"),
      fixtureKey({ ...branch, target: { kind: "library", functionId: "l1" as FunctionId } }, "check"),
      fixtureKey({ ...branch, target: { kind: "library", functionId: null }, revisionId: null }, null)
    ]
    expect(new Set(keys).size).toBe(keys.length)
    expect(fixtureKey(branch, null)).toBeNull()
    for (const key of keys) expect(isUserDraftForm(key!, "Function test")).toBe(true)
  })
  it("counts how deep calls are, whatever the parents say", () => {
    expect(callDepths([{ parent: null }, { parent: 0 }, { parent: 1 }, { parent: 9 }])).toEqual([0, 1, 2, 0])
  })
})

describe("a value laid out", () => {
  it("is indented when that isn't much longer, with brackets in its texts left alone", () => {
    const value = { a: [1, { b: '[{,"\\' }], c: {} }
    expect(laidOut(excerpt(JSON.stringify(value)))).toBe(JSON.stringify(value, null, 2))
    const brackets = JSON.stringify([`"${"[".repeat(60_000)}`])
    expect(laidOut(excerpt(brackets))).toBe(JSON.stringify(JSON.parse(brackets), null, 2))
  })
  it("is as it came when it's cut, or would grow far past its size", () => {
    expect(laidOut({ text: '{"a":1}', bytes: 9000, cut: true })).toBe('{"a":1}')
    const row = Array(32_000).fill(0).join()
    const nested = `${"[".repeat(64)}${row}${"]".repeat(64)}`
    expect(nested.length).toBeLessThanOrEqual(64 * 1024)
    expect(laidOut(excerpt(nested))).toBe(nested)
    const deep = `${"[".repeat(32_000)}${"]".repeat(32_000)}`
    expect(laidOut(excerpt(deep))).toBe(deep)
  })
})
