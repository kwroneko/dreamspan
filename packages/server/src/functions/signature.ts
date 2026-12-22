// A stored function's signature as scripts read it: "fn.check({target:integer}) → {margin:number}".
// For lists, save results and the catalog; the schemas themselves are what a call is checked against.
import type { FrozenFunction } from "@dreamspan/shared/functions.ts"

export const MAX_SIGNATURE_CHARS = 400
const MAX_DEPTH = 3

type JsonObject = Readonly<Record<string, unknown>>
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** One line of at most `limit` characters, never cut inside a character. */
export const shorten = (text: string, limit: number) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length <= limit ? line : `${line.slice(0, limit - 1).toWellFormed()}…`
}

const typeText = (schema: unknown, depth = 0): string => {
  if (!isObject(schema)) return "any"
  if ("const" in schema) return JSON.stringify(schema["const"])
  if (Array.isArray(schema["enum"])) return schema["enum"].map((one) => JSON.stringify(one)).join("|")
  const choices = schema["anyOf"] ?? schema["oneOf"]
  if (Array.isArray(choices)) return choices.map((one) => typeText(one, depth)).join("|")
  const { type } = schema
  if (Array.isArray(type)) return type.map((one) => typeText({ ...schema, type: one }, depth)).join("|")
  if (type === "array") {
    const item = typeText(schema["items"], depth + 1)
    return item.includes("|") ? `(${item})[]` : `${item}[]`
  }
  if (type !== "object") return typeof type === "string" ? type : "any"
  const { properties } = schema
  if (!isObject(properties) || depth >= MAX_DEPTH) return "object"
  const required = new Set(Array.isArray(schema["required"]) ? schema["required"] : [])
  const fields = Object.entries(properties).map(([key, field]) => {
    const name = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)
    return `${name}${required.has(key) ? "" : "?"}:${typeText(field, depth + 1)}`
  })
  return `{${fields.join(", ")}}`
}

/** `name` as it is called, with its `fn.` where it has one. Types a schema doesn't spell out are "any". */
export const functionSignature = (name: string, schemas: Partial<Pick<FrozenFunction, "parameters" | "result">>) =>
  shorten(
    `${name}(${typeText(schemas.parameters)})${schemas.result ? ` → ${typeText(schemas.result)}` : ""}`,
    MAX_SIGNATURE_CHARS
  )
