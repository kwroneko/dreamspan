// Runs a function once against a test's fixtures (spec/JAVASCRIPT.md §9, Editor): the production
// runtime (agent/javascript/runtime.ts) with a tool host that can only answer from the request. It
// has no way to a real tool, and nothing here writes. Loading other functions is the caller's.
import type { FrozenFunction, FunctionDefinition } from "@dreamspan/shared/functions.ts"
import {
  type FunctionTestResult,
  MAX_CALL_TEXT,
  MAX_LOG_TEXT,
  MAX_MESSAGE,
  MAX_TEST_CALLS,
  MAX_TOOL_NAME,
  MAX_VALUE_TEXT,
  type TestCall,
  type TestExcerpt,
  type TestTool
} from "@dreamspan/shared/functionTestApi.ts"
import { javaScriptCatalog } from "../agent/javascript/catalog.ts"
import type { JavaScriptTrace } from "../agent/javascript/functions.ts"
import { type JavaScriptConfig, resolveLimits } from "../agent/javascript/limits.ts"
import { startOf, type TracedFailure, type TracedText } from "../agent/javascript/protocol.ts"
import { JavaScriptCallError, runJavaScript, runtimeFailure } from "../agent/javascript/runtime.ts"

export interface FunctionTest {
  /** `AppConfig.javaScript`. */
  readonly config: JavaScriptConfig
  readonly definition: FunctionDefinition
  /** The name it's called by, in whose place it runs, and the function it's a revision of. */
  readonly name: string
  readonly functionId: string
  /** The other functions in reach. An entry called `name` gives way to the tested one. */
  readonly table: ReadonlyArray<FrozenFunction>
  /** The source of one of them, or a rejection when it's no longer in reach. */
  readonly load: (fn: FrozenFunction, signal: AbortSignal) => Promise<string>
  readonly input: Readonly<Record<string, unknown>>
  readonly tools: ReadonlyArray<TestTool>
  readonly signal: AbortSignal
}

export type FunctionTestRun =
  | { readonly _tag: "Tested"; readonly result: FunctionTestResult }
  /** Nothing was tested. `stopped`: `signal` ended it. */
  | {
      readonly _tag: "NotRun"
      readonly reason: "stopped" | "busy" | "unavailable" | "crashed"
      readonly message: string
    }

/**
 * A test's own: a value of any size a function may return, shown in part, more of the console than
 * is shown, the input as a script's source, and a shorter wait for a turn, as somebody is looking on.
 */
const LIMITS = { returnBytes: 16 * 2 ** 20, logBytes: 64 * 1024, sourceBytes: 2 ** 20, queueMs: 20_000 }

const shown = ({ text, bytes }: TracedText): TestExcerpt => ({ text, bytes, cut: Buffer.byteLength(text) < bytes })
const excerpt = (text: string, length: number): TestExcerpt => shown(startOf(text, length))
const message = (text: string) => startOf(text, MAX_MESSAGE).text

/** Of each kind of call in a union, since it maps a type parameter. */
type Mutable<A> = { -readonly [Key in keyof A]: A[Key] }
type Draft = Mutable<TestCall> & {
  /** Set for a function that failed or a tool call that was dropped, with what its caller was told, uncut. */
  failure?: { readonly told: string; readonly traced: TracedFailure }
  readonly caller: number | null
}

/** `lib` as every script has it, and the catalog of what this test has. */
const bootstrapOf = (
  { definition, name }: FunctionTest,
  others: ReadonlyMap<string, FrozenFunction>,
  fixtures: ReadonlyMap<string, TestTool>
) =>
  javaScriptCatalog({
    tools: [],
    testTools: [...fixtures.keys()],
    functions: [
      { ...definition, name },
      ...[...others.values()].map(({ name: other, description, group, parameters, result, revisionId, uses }) => ({
        name: other,
        description,
        parameters,
        revision: revisionId,
        ...(group !== null && { group }),
        ...(result !== null && { result }),
        // Any name can be called here, so none is missing: only those with results are worth saying.
        tools: uses.tools.filter((tool) => fixtures.has(tool))
      }))
    ]
  }).bootstrap

/** Never rejects. */
export const testFunction = async (test: FunctionTest): Promise<FunctionTestRun> => {
  const { definition, name, functionId, input } = test
  const others = new Map(test.table.filter((fn) => fn.name !== name).map((fn) => [fn.name, fn]))
  const fixtures = new Map(test.tools.map((tool) => [tool.tool, tool]))
  const { calls: mostCalls } = resolveLimits(test.config)

  /** Every call by its id, in the order they were made. The tested function's own use isn't one. */
  const calls = new Map<number, Draft>()
  /** Tool calls the runtime hasn't handed over or dropped yet: it hands them over in the order they were made. */
  const waiting: Array<Draft> = []
  const made = new Map<string, number>()
  let toolCalls = 0
  let root: { readonly id: number; readonly at: number } | undefined
  let ended: number | undefined
  let rootFailure: TracedFailure | undefined
  /**
   * The first call without a result, which ends the test: no later call is listed. Those before it
   * may still be on their way then, and what they come to until it's answered or dropped counts.
   */
  let missing: { readonly tool: string; readonly call: number; readonly cut?: true } | undefined
  const stop = new AbortController()

  const trace: JavaScriptTrace = {
    length: MAX_CALL_TEXT,
    made: ({ kind, id, caller, name: called, args }) => {
      if (missing) return
      if (root === undefined) return void (root = { id, at: performance.now() })
      const fields = {
        // Code can call a tool by any string.
        name: startOf(called, MAX_TOOL_NAME).text,
        caller: caller === root.id ? null : caller,
        parent: null,
        args: shown(args),
        status: "unfinished" as const,
        result: null,
        error: null
      }
      if (kind === "function")
        return void calls.set(id, { _tag: "Function", revisionId: others.get(called)?.revisionId ?? null, ...fields })
      const call = (made.get(called) ?? 0) + 1
      made.set(called, call)
      const draft: Draft = { _tag: "Tool", call, ...fields }
      calls.set(id, draft)
      waiting.push(draft)
      const fixture = fixtures.get(called)
      // Past the most calls a script may make, that's what ends it.
      if (++toolCalls > mostCalls || (fixture && (call <= fixture.results.length || fixture.repeatLast))) return
      draft.status = "missing"
      missing = { tool: fields.name, call, ...(called.length > MAX_TOOL_NAME && { cut: true }) }
    },
    ended: (id, outcome) => {
      if (id === root?.id) {
        ended = performance.now()
        rootFailure = outcome.ok ? undefined : outcome.failure
        return
      }
      const draft = calls.get(id)
      if (!draft) return
      if (draft._tag === "Tool") {
        // Dropped, as the code that made it was over: `answer` never hears of it, and its result is nobody's.
        waiting.splice(waiting.indexOf(draft), 1)
        // The test is over all the same, though nothing else would end it now.
        if (draft.status === "missing") return stop.abort()
      }
      if (outcome.ok)
        Object.assign(draft, { status: "returned", result: outcome.result ? shown(outcome.result) : null })
      else
        Object.assign(draft, {
          status: "failed",
          error: message(outcome.message),
          failure: { told: outcome.message, traced: outcome.failure }
        })
    }
  }

  const answer = async (): Promise<unknown> => {
    const draft = waiting.shift() as Draft & { readonly _tag: "Tool"; readonly call: number }
    if (draft.status === "missing")
      throw new JavaScriptCallError("missing_result", "The test has no result for this call", { fatal: true })
    const { results } = fixtures.get(draft.name)!
    const fixture = results[Math.min(draft.call, results.length) - 1]!
    const fail = (code: string, text: string) => {
      Object.assign(draft, { status: "failed", error: message(text) })
      return new JavaScriptCallError(code, text, { callId })
    }
    const callId = `test-${[...draft.name].slice(0, 100).join("")}-${draft.call}`
    if (fixture._tag === "Fails") throw fail(fixture.code, fixture.message)
    const { text, data } = fixture
    const result = { callId, text, ...(data === undefined ? {} : { data }) }
    Object.assign(draft, { status: "returned", result: excerpt(JSON.stringify(result), MAX_CALL_TEXT) })
    return result
  }

  let frames = 0
  const ran = await runJavaScript({
    config: test.config,
    // The input is data in a string: a "__proto__" in it stays a key.
    code: `return await fn.${name}(JSON.parse(${JSON.stringify(JSON.stringify(input))}))`,
    bootstrap: bootstrapOf(test, others, fixtures),
    names: [...fixtures.keys()],
    // So that a tool without results is a missing one however the code finds and calls it.
    anyTool: MAX_TOOL_NAME,
    signal: AbortSignal.any([test.signal, stop.signal]),
    limits: LIMITS,
    trace,
    call: answer,
    functions: {
      table: [
        {
          name,
          functionId,
          revisionId: "tested",
          parameters: definition.parameters,
          result: definition.result ?? null
        },
        ...others.values()
      ],
      load: async (fn, signal) => ({
        function: fn,
        body: fn.name === name ? definition.body : await test.load(others.get(fn.name)!, signal)
      }),
      begin: async () => ({ frame: ++frames }),
      end: async () => undefined
    }
  })
  const over = performance.now()

  const why = ran.error === undefined || missing || rootFailure ? undefined : runtimeFailure(ran.error)
  // One that broke down while the function ran is shown with the calls that led to it.
  if (why === "stopped" || why === "busy" || why === "unavailable" || (why === "crashed" && !root))
    return { _tag: "NotRun", reason: why, message: ran.error! }

  const drafts = [...calls]
  const places = new Map(drafts.map(([id], index) => [id, index]))
  const outcome = (): FunctionTestResult["outcome"] => {
    if (missing) return { _tag: "MissingResult", ...missing }
    if (rootFailure) return failed(rootFailure, drafts)
    if (ran.error !== undefined)
      return {
        _tag: "Failed",
        // Before it began, the runtime can only have refused the input as data.
        kind: why === "limit" ? "limit" : root ? "error" : "input",
        // Its words are for a script, and the place one in the line of code above.
        message: message(ran.error.replace(/^The script\b/, "The test").replace(/ \(line 1, column \d+\)$/, "")),
        at: null
      }
    return {
      _tag: "Returned",
      value: ran.value === undefined ? null : excerpt(JSON.stringify(ran.value), MAX_VALUE_TEXT)
    }
  }
  return {
    _tag: "Tested",
    result: {
      outcome: outcome(),
      calls: drafts.slice(0, MAX_TEST_CALLS).map(([, { caller, failure: _, ...call }]) => ({
        ...call,
        parent: caller === null ? null : (places.get(caller) ?? null)
      })) as ReadonlyArray<TestCall>,
      callCount: drafts.length,
      logs: excerpt(ran.logs.join("\n"), MAX_LOG_TEXT),
      durationMs: root ? Math.round((ended ?? over) - root.at) : 0
    }
  }
}

const KINDS = {
  syntax: "syntax",
  schema: "schema",
  arguments: "input",
  result: "result",
  size: "limit",
  memory: "limit",
  thrown: "error",
  unfinished: "error",
  refused: "error"
} as const

/** The tested function's own failure, placed where it began: in it, or in a function it called. */
const failed = (
  failure: TracedFailure,
  drafts: ReadonlyArray<readonly [number, Draft]>
): FunctionTestResult["outcome"] => {
  let at: { readonly function: string | null; readonly line: number; readonly column: number | null } | null = null
  let origin = failure
  let within: string | null = null
  let caller: number | null = null
  for (;;) {
    const { line, column } = origin
    if (line !== undefined) at = { function: within, line, column: column ?? null }
    if (!origin.passed) break
    // The code can only pass on an error of a call it made, by the words it was told.
    const { cause } = origin
    const found = drafts.findLast(
      ([, draft]) => draft.caller === caller && draft.failure && cause.startsWith(draft.failure.told.slice(0, 2000))
    )
    if (!found) break
    caller = found[0]
    within = found[1].name
    origin = found[1].failure!.traced
  }
  const { why, cause } = failure
  const kind = origin.why === "memory" || (origin !== failure && origin.why === "size") ? "limit" : KINDS[why]
  return { _tag: "Failed", kind, message: message(cause), at }
}
