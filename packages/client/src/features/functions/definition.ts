// A stored function as the editor's text boxes hold it, and back. Nothing here runs or compiles a
// body: a schema is read as JSON, and the server checks the rest when it's saved.
import {
  FunctionDefinition,
  isFunctionName,
  MAX_FUNCTION_SOURCE_BYTES,
  type FunctionRevisionId
} from "@dreamspan/shared/functions.ts"
import { Cause, Exit, Schema } from "effect"

/** The boxes as typed. `base`: the revision the typing started from, which Save must still replace. */
export interface FunctionForm {
  readonly base: string | null
  readonly name: string
  readonly group: string
  readonly description: string
  readonly parameters: string
  readonly body: string
  readonly result: string
  readonly tools: string
  readonly functions: string
  /** What changed, kept with a library revision. */
  readonly message: string
}
export type FunctionField = Exclude<keyof FunctionForm, "base">
export type FormProblems = Partial<Record<FunctionField, string>>

const NO_INPUT = { type: "object", properties: {}, required: [], additionalProperties: false }
const json = (value: unknown) => JSON.stringify(value, null, 2)

export const formOf = (definition: FunctionDefinition | null, base: FunctionRevisionId | null): FunctionForm => ({
  base,
  name: definition?.name ?? "",
  group: definition?.group ?? "",
  description: definition?.description ?? "",
  parameters: json(definition?.parameters ?? NO_INPUT),
  body: definition?.body ?? "",
  result: definition?.result === undefined ? "" : json(definition.result),
  tools: definition?.requires?.tools.join(", ") ?? "",
  functions: definition?.requires?.functions.join(", ") ?? "",
  message: ""
})

/** Whether the function itself differs, whatever revision each started from. */
export const formChanged = (form: FunctionForm, saved: FunctionForm) =>
  (Object.keys(saved) as Array<keyof FunctionForm>).some((key) => key !== "base" && form[key] !== saved[key])

export const NAME_PROBLEM =
  "Start with a letter, then use letters, digits or _, up to 64. JavaScript’s own words can’t be used."

const decode = Schema.decodeUnknownExit(FunctionDefinition)
const words = (text: string) => [...new Set(text.split(/[\s,]+/).filter((word) => word !== ""))]
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`

/** A schema box: its value, or what's wrong with it. The shared schema words the rules it breaks. */
const readSchema = (part: "parameters" | "result", text: string) => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { problem: `This isn’t valid JSON: ${error instanceof Error ? error.message : "it can’t be read"}.` }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { problem: "A schema is a JSON object, in { }." }
  const checked = decode({ name: "check", description: "", parameters: NO_INPUT, body: "0", [part]: value })
  return Exit.isSuccess(checked)
    ? { value: value as Record<string, unknown> }
    : { problem: sentence((Cause.squash(checked.cause) as Error).message.split("\n")[0]!) }
}

/** The definition the boxes describe, or each box's problem. */
export const readForm = (
  form: FunctionForm
): { readonly definition: FunctionDefinition | null; readonly problems: FormProblems } => {
  const problems: { -readonly [K in FunctionField]?: string } = {}
  if (!isFunctionName(form.name)) problems.name = NAME_PROBLEM
  const group = form.group.trim()
  if (group.length > 60) problems.group = "A group’s name has at most 60 characters."
  if (form.description.length > 1000) problems.description = "A description has at most 1,000 characters."
  const parameters = readSchema("parameters", form.parameters)
  if (parameters.problem) problems.parameters = parameters.problem
  const result = form.result.trim() === "" ? null : readSchema("result", form.result)
  if (result?.problem) problems.result = result.problem
  const tools = words(form.tools)
  if (tools.length > 64) problems.tools = "At most 64 tools."
  else if (tools.some((name) => name.length > 200)) problems.tools = "A tool’s name has at most 200 characters."
  const functions = words(form.functions)
  const misnamed = functions.filter((name) => !isFunctionName(name))
  if (misnamed.length > 0) problems.functions = `Not a function’s name: ${misnamed.join(", ")}.`
  else if (functions.length > 64) problems.functions = "At most 64 functions."
  if (form.body.trim() === "") problems.body = "Write what the function does."
  else if (new TextEncoder().encode(form.body).length > MAX_FUNCTION_SOURCE_BYTES)
    problems.body = `The code is larger than ${MAX_FUNCTION_SOURCE_BYTES / 1024} KiB.`
  if (Object.keys(problems).length > 0) return { definition: null, problems }
  const definition = decode({
    name: form.name,
    description: form.description,
    ...(group === "" ? {} : { group }),
    parameters: parameters.value,
    ...(result === null ? {} : { result: result.value }),
    ...(tools.length + functions.length === 0 ? {} : { requires: { tools, functions } }),
    body: form.body
  })
  return Exit.isSuccess(definition)
    ? { definition: definition.value, problems }
    : { definition: null, problems: { body: (Cause.squash(definition.cause) as Error).message } }
}

/** All of a definition as text, for comparing two revisions. */
export const definitionText = (definition: FunctionDefinition): string => {
  const { name, group, description, parameters, result, requires, body } = definition
  return [
    `Name: ${name}`,
    `Group: ${group ?? "none"}`,
    `Description: ${description || "none"}`,
    `Input: ${json(parameters)}`,
    `Result: ${result === undefined ? "not checked" : json(result)}`,
    `Tools it needs: ${requires?.tools.join(", ") || "none listed"}`,
    `Functions it needs: ${requires?.functions.join(", ") || "none listed"}`,
    "",
    body
  ].join("\n")
}
