// A function's test as its boxes hold it, and the request they describe
// (shared/functionTestApi.ts). Nothing here runs anything.
import type { FunctionDefinition } from "@dreamspan/shared/functions.ts"
import {
  type FunctionTestRequest,
  type FunctionTestResult,
  MAX_TEST_DATA_BYTES,
  MAX_TOOL_NAME,
  type TestCall,
  testDataBytes,
  testDataHasProto,
  testDataTooDeep,
  type TestExcerpt,
  type TestTool
} from "@dreamspan/shared/functionTestApi.ts"
import type { Effect } from "effect"
import type { AppClient } from "../../rpc.ts"
import { type CreatedFunction, placeOf } from "./created.ts"
import type { FunctionTestProps } from "./testing.ts"

/** Sends one test to the server. */
export type RunFunctionTest = (
  client: AppClient["Service"],
  request: FunctionTestRequest
) => Effect.Effect<FunctionTestResult, unknown>

/** One result's boxes. Both kinds keep their text, so switching between them loses nothing. */
export interface ResultForm {
  readonly fails: boolean
  readonly text: string
  /** JSON, or empty for none. */
  readonly data: string
  readonly message: string
  readonly code: string
}
export interface ToolForm {
  readonly tool: string
  readonly repeatLast: boolean
  readonly results: ReadonlyArray<ResultForm>
}
export interface FixtureForm {
  readonly input: string
  readonly tools: ReadonlyArray<ToolForm>
}

export const NEW_RESULT: ResultForm = { fails: false, text: "", data: "", message: "", code: "" }
export const newTool = (tool: string): ToolForm => ({ tool, repeatLast: false, results: [NEW_RESULT] })
export const EMPTY_FIXTURES: FixtureForm = { input: "{}", tools: [] }

/** What a script's error has when the box is empty: the code any failed tool has. */
export const USUAL_CODE = "tool_error"

/** The name under `tools`, however it was typed. */
export const toolName = (text: string) => text.trim().replace(/^tools\./, "")

/** A name as code calls it. Code can look a tool up by any text, which needn't be a name. */
export const calledAs = (namespace: "tools" | "fn", name: string) =>
  /^[A-Za-z_$][\w$]*$/.test(name) ? `${namespace}.${name}` : `${namespace}[${JSON.stringify(name)}]`

/** Whether a tool's box can hold this name, so that it can be given a result. */
export const isToolName = (name: string) => name !== "" && toolName(name) === name

/** `list` with the item at `index` changed, or moved to `to`. */
export const replaced = <A>(list: ReadonlyArray<A>, index: number, item: A) =>
  list.map((one, at) => (at === index ? item : one))
export const moved = <A>(list: ReadonlyArray<A>, index: number, to: number) => {
  const rest = list.filter((_, at) => at !== index)
  return [...rest.slice(0, to), list[index]!, ...rest.slice(to)]
}

/** One more result for a tool, which is added when it isn't there. */
export const withResultFor = (tools: ReadonlyArray<ToolForm>, name: string): ReadonlyArray<ToolForm> => {
  const index = tools.findIndex(({ tool }) => toolName(tool) === name)
  const found = tools[index]
  return found === undefined
    ? [...tools, newTool(name)]
    : replaced(tools, index, { ...found, results: [...found.results, NEW_RESULT] })
}

type Fixtures = Pick<FunctionTestRequest, "input" | "tools">
type Json = FunctionTestRequest["input"][string]

/** Whether it holds a number JSON can't carry: `1e999` reads as infinity, and would be sent as null. */
const holdsInfinity = (value: Json): boolean =>
  typeof value === "number"
    ? !Number.isFinite(value)
    : typeof value === "object" && value !== null && Object.values(value).some(holdsInfinity)

/** `tooDeep`: of a tool's data by default. */
const readJson = (
  text: string,
  tooDeep: (value: Json) => boolean = testDataTooDeep
): { readonly value: Json } | { readonly problem: string } => {
  try {
    const value = JSON.parse(text) as Json
    if (tooDeep(value)) return { problem: "This is nested too deeply." }
    return holdsInfinity(value) ? { problem: "A number in this is too large." } : { value }
  } catch (error) {
    return { problem: `This isn’t valid JSON: ${error instanceof Error ? error.message : "it can’t be read"}.` }
  }
}

/** Where a problem belongs: `input`, `tool:<n>`, `data:<n>:<n>`, or `size` for all of it. */
export type FixtureProblems = ReadonlyMap<string, string>

export const readFixtures = (
  form: FixtureForm
): { readonly fixtures: Fixtures | null; readonly problems: FixtureProblems } => {
  const problems = new Map<string, string>()
  // The limit is on each argument.
  const input = readJson(form.input, (value) => Object.values(value ?? {}).some((one) => testDataTooDeep(one)))
  if ("problem" in input) problems.set("input", input.problem)
  else if (typeof input.value !== "object" || input.value === null || Array.isArray(input.value))
    problems.set("input", "The input is a JSON object, in { }.")
  const names = new Set<string>()
  const tools = form.tools.map((one, at): TestTool => {
    const tool = toolName(one.tool)
    if (tool === "") problems.set(`tool:${at}`, "Name the tool.")
    else if (tool.length > MAX_TOOL_NAME)
      problems.set(`tool:${at}`, `A tool’s name has at most ${MAX_TOOL_NAME} characters.`)
    else if (names.has(tool)) problems.set(`tool:${at}`, "This tool is here already.")
    names.add(tool)
    const results = one.results.map((result, index): TestTool["results"][number] => {
      if (result.fails) return { _tag: "Fails", code: result.code.trim() || USUAL_CODE, message: result.message }
      if (result.data.trim() === "") return { _tag: "Returns", text: result.text }
      const data = readJson(result.data)
      if ("value" in data && !testDataHasProto(data.value))
        return { _tag: "Returns", text: result.text, data: data.value }
      problems.set(`data:${at}:${index}`, "problem" in data ? data.problem : "A key in this can’t be “__proto__”.")
      return { _tag: "Returns", text: result.text }
    })
    return { tool, results, repeatLast: one.repeatLast }
  })
  if (problems.size > 0 || "problem" in input) return { fixtures: null, problems }
  const fixtures: Fixtures = { input: input.value as Fixtures["input"], tools }
  if (testDataBytes([fixtures.input, tools]) > MAX_TEST_DATA_BYTES)
    problems.set("size", `The input and results together are larger than ${MAX_TEST_DATA_BYTES / 1024} KiB.`)
  return { fixtures: problems.size > 0 ? null : fixtures, problems }
}

export const requestOf = (
  { revisionId, target, attachment, agent }: Omit<FunctionTestProps, "definition" | "unsaved">,
  definition: FunctionDefinition,
  fixtures: Fixtures
): FunctionTestRequest => ({
  definition,
  revisionId,
  target,
  ...(attachment === undefined ? {} : { attachment }),
  agent,
  ...fixtures
})

type Target = FunctionTestProps["target"]
const newKey = (target: Target) => `function-test:${placeOf(target)}:new`
const savedKey = (target: Target, name: string) =>
  `function-test:${placeOf(target)}:${target.kind === "library" ? target.functionId : `local:${name}`}`

/** Where the test of a function just created is, and where it belongs now. */
export const createdKeys = ({ target, name }: Pick<CreatedFunction, "target" | "name">) => ({
  from: newKey(target),
  to: savedKey(target, name)
})

/**
 * What a function's test is kept under, whatever revision is shown; null while its name isn't
 * known. `name`: its last valid name, which a chat's function keeps for good.
 */
export const fixtureKey = (props: Omit<FunctionTestProps, "definition" | "unsaved">, name: string | null) => {
  const { target, attachment, revisionId } = props
  if (attachment !== undefined) return `function-test:${placeOf(target)}:attached:${attachment.functionId}`
  if (target.kind === "library" ? target.functionId === null : revisionId === null) return newKey(target)
  return target.kind === "branch" && name === null ? null : savedKey(target, name ?? "")
}

/** Characters a value is laid out in at most: 64 KiB of deeply nested JSON would take megabytes. */
const MAX_LAID_OUT = 128 * 1024

/** JSON laid out for reading when all of it is here and that isn't much longer; else as it came. */
export const laidOut = ({ text, cut }: TestExcerpt) => {
  if (cut) return text
  // Counted before it's built, by the line each bracket and comma starts.
  let size = text.length
  let depth = 0
  let inText = false
  for (let at = 0; at < text.length && size <= MAX_LAID_OUT; at++) {
    const char = text[at]
    if (inText) {
      if (char === "\\") at++
      else if (char === '"') inText = false
    } else if (char === '"') inText = true
    else if (char === ":") size++
    else if (char === "," || char === "{" || char === "[") size += 1 + 2 * (char === "," ? depth : ++depth)
    else if (char === "}" || char === "]") size += 1 + 2 * --depth
  }
  if (size > MAX_LAID_OUT) return text
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/** How deep in other functions' calls each one was made. */
export const callDepths = (calls: ReadonlyArray<Pick<TestCall, "parent">>): ReadonlyArray<number> => {
  const depths: Array<number> = []
  for (const { parent } of calls) depths.push(parent === null ? 0 : (depths[parent] ?? -1) + 1)
  return depths
}
