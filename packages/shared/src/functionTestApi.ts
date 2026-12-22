// Testing a stored function against fixtures (spec/JAVASCRIPT.md §9, Editor): what the function
// editor sends, and what comes back. The only RPC that runs a function for the user. It writes
// nothing and reaches no real tool: `tools.x` answers from the request's own results, in order.
//
// ARCHITECTURE.md, "Fixture tests of stored functions", has what the server does with it.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChatId, ForkId } from "./chatPosition.ts"
import { NotFound, ServerError } from "./errors.ts"
import { FunctionDefinition, FunctionId, FunctionName, FunctionRevisionId } from "./functions.ts"
import { NoteAgentId } from "./noteAudience.ts"

export const MAX_TEST_TOOLS = 64
/** Results of all tools together: as many as the calls one script may make. */
export const MAX_TEST_RESULTS = 256
/** The input and every result, as JSON in UTF-8 bytes. */
export const MAX_TEST_DATA_BYTES = 256 * 1024
/** One level less than a script can be given: `data` comes inside the tool's result, `input`'s values inside `args`. */
const MAX_TEST_DATA_DEPTH = 63
/** The name of a tool, or of a function as it's called. */
export const MAX_TOOL_NAME = 200
/** Calls a trace lists, from the first. */
export const MAX_TEST_CALLS = 256
/** One call's arguments or result, as shown. */
export const MAX_CALL_TEXT = 2 * 1024
export const MAX_VALUE_TEXT = 64 * 1024
export const MAX_LOG_TEXT = 8 * 1024
export const MAX_MESSAGE = 2000

const utf8 = new TextEncoder()
export const testDataBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length

/** Whether a tool's `data`, or one of the input's values, is nested deeper than a test can give it. */
export const testDataTooDeep = (value: unknown, left = MAX_TEST_DATA_DEPTH): boolean =>
  typeof value === "object" &&
  value !== null &&
  (left === 0 || Object.values(value).some((child) => testDataTooDeep(child, left - 1)))

/**
 * Whether a tool's `data` has a key `__proto__`, which the runtime refuses in all data. Not asked of
 * the input: there the test reports it, like any argument the function can't be given. For data
 * that isn't too deep.
 */
export const testDataHasProto = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.entries(value).some(([key, child]) => key === "__proto__" || testDataHasProto(child))

const ShallowJson = Schema.Json.check(
  Schema.makeFilter((value) => !testDataTooDeep(value), {
    expected: `JSON nested at most ${MAX_TEST_DATA_DEPTH} levels`
  })
)

const ResultData = ShallowJson.check(
  Schema.makeFilter((value) => testDataTooDeep(value) || !testDataHasProto(value), {
    expected: 'JSON without a key "__proto__"'
  })
)

/** One answer of a tool: what `await tools.x()` resolves to, without its call id, or rejects with. */
const TestResult = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("Returns"), text: Schema.String, data: Schema.optionalKey(ResultData) }),
  Schema.Struct({
    _tag: Schema.tag("Fails"),
    code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    message: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE))
  })
])

/** A tool's answers: the first call gets the first one, and so on. */
const TestTool = Schema.Struct({
  /** The exact name under `tools`. */
  tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TOOL_NAME)),
  results: Schema.Array(TestResult).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TEST_RESULTS)),
  /** Calls after the last result get it again. Without it they have none, which ends the test. */
  repeatLast: Schema.Boolean
})
export type TestTool = typeof TestTool.Type

const TestTools = Schema.Array(TestTool).check(
  Schema.isMaxLength(MAX_TEST_TOOLS),
  Schema.makeFilter((tools: ReadonlyArray<TestTool>) => new Set(tools.map(({ tool }) => tool)).size === tools.length, {
    expected: "each tool once"
  }),
  Schema.makeFilter(
    (tools: ReadonlyArray<TestTool>) => tools.reduce((sum, { results }) => sum + results.length, 0) <= MAX_TEST_RESULTS,
    { expected: `at most ${MAX_TEST_RESULTS} results` }
  )
)

/** An attached library function: the name it's called by here, and which one it is. */
const TestAttachment = Schema.Struct({ alias: FunctionName, functionId: FunctionId })

const FunctionTestRequest = Schema.Struct({
  /** What to run: the editor's boxes as they are, saved or not. */
  definition: FunctionDefinition,
  /**
   * The function's saved revision the editor shows now, which says whose place it takes; null for a
   * new function. Not what an unsaved `definition` was started from, which may be an earlier one.
   */
  revisionId: Schema.NullOr(FunctionRevisionId),
  /** Where `fn` finds the other functions: a branch's own and attached ones, or the user's library. */
  target: Schema.Union([
    Schema.Struct({ kind: Schema.tag("branch"), chatId: ChatId, forkId: Schema.NullOr(ForkId) }),
    Schema.Struct({ kind: Schema.tag("library"), functionId: Schema.NullOr(FunctionId) })
  ]),
  /** Set for an attachment: it takes `fn.<alias>`'s place, not that of `definition.name`. */
  attachment: Schema.optionalKey(TestAttachment),
  /** Whose attachments count besides everyone's; null: only everyone's. */
  agent: Schema.NullOr(NoteAgentId),
  /** `args`. Checked against the input schema by the test, which reports it as a failure. */
  input: Schema.Record(Schema.String, ShallowJson),
  tools: TestTools
}).check(
  Schema.makeFilter(({ input, tools }) => testDataBytes([input, tools]) <= MAX_TEST_DATA_BYTES, {
    expected: `at most ${MAX_TEST_DATA_BYTES} bytes of input and results`
  })
)
export type FunctionTestRequest = typeof FunctionTestRequest.Type

/** The start of a longer text. `bytes`: the whole text's size in UTF-8. */
const excerpt = (max: number) =>
  Schema.Struct({ text: Schema.String.check(Schema.isMaxLength(max)), bytes: Schema.Natural, cut: Schema.Boolean })
export type TestExcerpt = ReturnType<typeof excerpt>["Type"]

const Message = Schema.String.check(Schema.isMaxLength(MAX_MESSAGE))
/** What a script called may be no name at all: a longer one is cut. */
const CalledName = Schema.String.check(Schema.isMaxLength(MAX_TOOL_NAME))
const callFields = {
  /** The function call it was made in, by its place in the trace, always earlier; null: the tested function. */
  parent: Schema.NullOr(Schema.Natural),
  name: CalledName,
  /** As JSON. */
  args: excerpt(MAX_CALL_TEXT),
  /**
   * `missing`: a tool with no result left for this call. `unfinished`: the test ended first.
   */
  status: Schema.Literals(["returned", "failed", "missing", "unfinished"]),
  /** What it gave, as JSON; null unless it returned, and for a function that returned nothing. */
  result: Schema.NullOr(excerpt(MAX_CALL_TEXT)),
  error: Schema.NullOr(Message)
}
const TestCall = Schema.Union([
  /** `call`: which call of this tool it was, from 1. */
  Schema.Struct({ _tag: Schema.tag("Tool"), call: Schema.Natural, ...callFields }),
  /** `revisionId`: the exact saved revision that ran. */
  Schema.Struct({ _tag: Schema.tag("Function"), revisionId: Schema.NullOr(FunctionRevisionId), ...callFields })
])
export type TestCall = typeof TestCall.Type

/** Where in a body: `function` as it's called, null for the tested one. Lines and columns from 1. */
const TestPlace = Schema.Struct({
  function: Schema.NullOr(CalledName),
  line: Schema.Natural,
  column: Schema.NullOr(Schema.Natural)
})

const TestOutcome = Schema.Union([
  /** `value` as JSON; null when it returned nothing. */
  Schema.Struct({ _tag: Schema.tag("Returned"), value: Schema.NullOr(excerpt(MAX_VALUE_TEXT)) }),
  Schema.Struct({
    _tag: Schema.tag("Failed"),
    /**
     * `syntax`: a body doesn't parse, and nothing ran. `schema`: its input or result schema is one
     * the runtime can't check, and nothing ran. `input`: the input doesn't match its schema, and
     * nothing ran. `result`: what it returned doesn't match its schema, or isn't JSON.
     * `limit`: time, memory, calls or size. `error`: anything it threw or left unfinished.
     */
    kind: Schema.Literals(["syntax", "schema", "input", "result", "limit", "error"]),
    message: Message,
    at: Schema.NullOr(TestPlace)
  }),
  /**
   * Its `call`th call of `tool` had no result. This ends the test, even if the code catches errors.
   * `cut`: `tool` is only the start of a name too long for a fixture.
   */
  Schema.Struct({
    _tag: Schema.tag("MissingResult"),
    tool: CalledName,
    call: Schema.Natural,
    cut: Schema.optionalKey(Schema.Literal(true))
  })
])

export const FunctionTestResult = Schema.Struct({
  outcome: TestOutcome,
  /** In the order the calls were made; the first ones when there were more than it lists. */
  calls: Schema.Array(TestCall).check(Schema.isMaxLength(MAX_TEST_CALLS)),
  callCount: Schema.Natural,
  /** What it wrote with `console.log`, a line each; empty when nothing. */
  logs: excerpt(MAX_LOG_TEXT),
  durationMs: Schema.Natural
})
export type FunctionTestResult = typeof FunctionTestResult.Type

/** The test wasn't run: this server can't run JavaScript, or has no room for it now. */
export class FunctionTestRefused extends Schema.TaggedError<FunctionTestRefused>()("FunctionTestRefused", {
  reason: Schema.Literals(["unavailable", "busy"]),
  message: Schema.String
}) {}

export class FunctionTestApi extends RpcGroup.make(
  /**
   * Runs a definition once against its fixtures. Interrupting the request stops it. A function that
   * fails is a result; an error means nothing was tested. For the user only, never offered to agents.
   */
  Rpc.make("RunFunctionTest", {
    payload: FunctionTestRequest,
    success: FunctionTestResult,
    /** `NotFound`: the chat, branch, revision or library function isn't there. */
    error: Schema.Union([NotFound, FunctionTestRefused, ServerError])
  })
) {}
