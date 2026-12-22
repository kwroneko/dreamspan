// Short TypeScript-like types from JSON Schemas, for the JavaScript catalog (spec/JAVASCRIPT.md §4).
// A schema can come from a server: names are quoted unless they're plain identifiers, references
// may be cyclic, and the work and the length are bounded.

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

type Json = Readonly<Record<string, unknown>>
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value)

const clip = (text: string, max: number) => {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`
}

const keyText = (key: string) => (IDENTIFIER.test(key) ? clip(key, 64) : JSON.stringify(clip(key, 64)))

/** `tools.name`, or `tools["name"]` where the name isn't an identifier. */
export const memberText = (namespace: string, name: string) =>
  IDENTIFIER.test(name) ? `${namespace}.${name}` : `${namespace}[${JSON.stringify(name)}]`

/** A JSON value as a script would write it. */
export const literalText = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(literalText).join(",")}]`
    : record(value)
      ? `{${Object.entries(value)
          .map(([key, entry]) => `${keyText(key)}:${literalText(entry)}`)
          .join(",")}}`
      : JSON.stringify(value)

/** Whether a type has a `|` or `&` outside brackets and quotes, so an array of it needs parentheses. */
const compound = (type: string) => {
  let bare = type.replace(/"(?:[^"\\]|\\.)*"/g, "")
  for (let before = ""; before !== bare;) {
    before = bare
    bare = bare.replace(/[[{(][^[\]{}()]*[\]})]/g, "")
  }
  return /[|&]/.test(bare)
}

const MAX_NODES = 400
const MAX_NESTING = 24
const MAX_CHOICES = 6

/** `#/$defs/x` within the same schema; anything else is unknown here. */
const resolve = (root: unknown, ref: string): unknown => {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let at: unknown = root
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~")
    if (at === null || typeof at !== "object" || !Object.hasOwn(at, key)) return undefined
    at = (at as Json)[key]
  }
  return at
}

const propertiesOf = (schema: Json) => {
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  return record(schema.properties)
    ? Object.entries(schema.properties).map(([key, value]) => ({ key, value, required: required.has(key) }))
    : []
}

/** Rendered with property types down to `detail` levels of objects, and only their names below. */
const render = (root: unknown, schema: unknown, detail: number): string => {
  let nodes = 0
  const union = (parts: ReadonlyArray<string>) => {
    const unique = [...new Set(parts)]
    return unique.length > MAX_CHOICES ? [...unique.slice(0, MAX_CHOICES), "…"].join("|") : unique.join("|")
  }
  const one = (value: unknown, left: number, nesting: number): string => {
    if (++nodes > MAX_NODES || nesting > MAX_NESTING) return "…"
    if (!record(value)) return value === false ? "never" : "any"
    const next = (child: unknown) => one(child, left, nesting + 1)
    if (typeof value.$ref === "string") return next(resolve(root, value.$ref))
    if ("const" in value) return clip(literalText(value.const), 60)
    if (Array.isArray(value.enum)) return union(value.enum.map((entry) => clip(literalText(entry), 60)))
    for (const key of ["anyOf", "oneOf"] as const) {
      const choices = value[key]
      // An object that only adds conditions (`anyOf: [{required: …}]`) is still that object.
      if (Array.isArray(choices) && choices.length && !record(value.properties)) return union(choices.map(next))
    }
    if (Array.isArray(value.allOf) && value.allOf.length && !record(value.properties))
      return [...new Set(value.allOf.map(next))].join(" & ")
    if (Array.isArray(value.type)) return union(value.type.map((type) => next({ ...value, type })))
    const type =
      typeof value.type === "string"
        ? value.type
        : value.properties || value.additionalProperties
          ? "object"
          : value.items || value.prefixItems
            ? "array"
            : "any"
    if (type === "array") {
      if (Array.isArray(value.prefixItems)) return `[${value.prefixItems.map(next).join(",")}]`
      const item = value.items === undefined ? "any" : next(value.items)
      return compound(item) ? `(${item})[]` : `${item}[]`
    }
    if (type !== "object") return ["string", "number", "integer", "boolean", "null"].includes(type) ? type : "any"
    const properties = propertiesOf(value)
    if (properties.length === 0)
      return record(value.additionalProperties)
        ? `{[key]:${one(value.additionalProperties, left - 1, nesting + 1)}}`
        : "object"
    const names = (entry: (typeof properties)[number]) => `${keyText(entry.key)}${entry.required ? "" : "?"}`
    if (left <= 0) return `{${properties.map(names).join(",")}}`
    return `{${properties.map((entry) => `${names(entry)}:${one(entry.value, left - 1, nesting + 1)}`).join(", ")}}`
  }
  return one(schema, detail, 0)
}

/** The names that matter most, cut to fit: required ones first. */
const namesOnly = (schema: unknown, max: number): string => {
  if (!record(schema)) return "…"
  const kept: Array<string> = []
  let length = 4
  for (const entry of propertiesOf(schema).toSorted((a, b) => Number(b.required) - Number(a.required))) {
    const text = `${keyText(entry.key)}${entry.required ? "" : "?"}`
    if (length + text.length + 2 > max) break
    kept.push(text)
    length += text.length + 2
  }
  return kept.length ? `{${kept.join(", ")}, …}` : "{…}"
}

/** `schema` as a type of at most `max` characters: less detail first, then only its main names. */
export const typeText = (schema: unknown, max: number, root: unknown = schema): string => {
  for (const detail of [3, 2, 1, 0]) {
    const text = render(root, schema, detail)
    if (text.length <= max) return text
  }
  return namesOnly(schema, max)
}

/** A call's argument list: nothing for a tool that takes no arguments. */
export const argumentsText = (parameters: unknown, max: number): string => {
  const type = typeText(parameters, max)
  return type === "object" || type === "any" ? "" : type
}

/**
 * What a call returns in `data`, from its output schema: `data.total:number`, `data.{a:…, b:…}`,
 * or `data:number[]`. `brief` keeps the named fields only, where the schema has them.
 */
export const dataText = (output: unknown, max: number, brief?: ReadonlyArray<string>): string => {
  const properties = record(output) ? propertiesOf(output) : []
  if (properties.length === 0) return `data:${typeText(output, max)}`
  const shown = brief ? properties.filter((entry) => brief.includes(entry.key)) : properties
  const [only] = shown
  if (shown.length === 1 && only && IDENTIFIER.test(only.key))
    return `data.${only.key}${only.required ? "" : "?"}:${typeText(only.value, max, output)}`
  const picked = shown.length
    ? {
        type: "object",
        properties: Object.fromEntries(shown.map((entry) => [entry.key, entry.value])),
        required: shown.flatMap((entry) => (entry.required ? [entry.key] : []))
      }
    : output
  return `data.${typeText(picked, max, output)}`
}
