// Short TypeScript-like types from JSON Schemas, for the JavaScript catalog (spec/JAVASCRIPT.md §4).
// A schema can come from a server: names are quoted unless they're plain identifiers, references
// may be cyclic, and a text longer than asked for is given up as soon as it's too long rather than
// built and measured. `…` always marks something left out; `describe` has the whole schema.

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

type Json = Readonly<Record<string, unknown>>
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value)

/** At most `max` characters, reading no further into the text than that. */
const clip = (text: string, max: number) => {
  if (text.length <= max) return text
  // A character takes at most two units.
  const chars = Array.from(text.slice(0, 2 * max + 2))
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`
}

const NAME_CHARS = 64
const keyText = (key: string) => {
  const shown = clip(key, NAME_CHARS)
  return IDENTIFIER.test(shown === key ? key : shown.slice(0, -1)) ? shown : JSON.stringify(shown)
}

/** `tools.name`, or `tools["name"]` where the name isn't an identifier. */
export const memberText = (namespace: string, name: string) =>
  IDENTIFIER.test(name) ? `${namespace}.${name}` : `${namespace}[${JSON.stringify(name)}]`

/** A JSON value as a script would write it, whole: for the examples written here, not a schema's values. */
export const literalText = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(literalText).join(",")}]`
    : record(value)
      ? `{${Object.entries(value)
          .map(([key, entry]) => `${keyText(key)}:${literalText(entry)}`)
          .join(",")}}`
      : JSON.stringify(value)

/** Schemas, names and literal values looked at in one pass. */
const MAX_WORK = 1_000
/** Names read from one object; more than any text here has room for. */
const MAX_NAMES = 1_000
const MAX_NESTING = 24
const MAX_CHOICES = 6
const MAX_LITERAL = 60
const MAX_REFERENCE = 1_000

/** A type, and what joins its parts when that's outside any brackets. */
interface Shown {
  readonly text: string
  readonly joined?: "|" | "&"
}
const OMITTED: Shown = { text: "…" }
const SCALARS: ReadonlyArray<unknown> = ["string", "number", "integer", "boolean", "null"]
/** Types that say nothing beside another part of the same schema, the least telling first. */
const EMPTY: ReadonlyArray<string> = ["any", "object", "{}"]

/** What makes a schema more than a list of required names. */
const SHAPE = [
  "$ref",
  "const",
  "enum",
  "allOf",
  "anyOf",
  "oneOf",
  "if",
  "properties",
  "patternProperties",
  "additionalProperties",
  "unevaluatedProperties",
  "dependentSchemas",
  "dependencies",
  "items",
  "prefixItems"
]

const objectOrUntyped = (schema: Json) => schema.type === undefined || schema.type === "object"

/** `{required: […]}` and nothing else about the shape: a condition on properties declared elsewhere. */
const onlyRequires = (schema: unknown): schema is Json =>
  record(schema) &&
  Array.isArray(schema.required) &&
  objectOrUntyped(schema) &&
  SHAPE.every((key) => schema[key] === undefined)

/** Conditional parts, which can add properties: never spelled out here. */
const conditional = (schema: Json) =>
  (schema.if !== undefined && (schema.then !== undefined || schema.else !== undefined)) ||
  record(schema.dependentSchemas) ||
  record(schema.dependencies)

/** The schema of undeclared properties, where it says something: not when absent or false. */
const restOf = (schema: Json) => {
  const rest = schema.additionalProperties ?? schema.unevaluatedProperties
  return rest === true || record(rest) ? rest : undefined
}

/**
 * Renders the schemas under one root into at most `max` characters. Each object's names, each
 * `required` list and each reference is read once, however often the schema refers to it.
 */
const formatter = (root: unknown, max: number) => {
  const names = new Map<Json, ReadonlyArray<string>>()
  const namesOf = (value: unknown): ReadonlyArray<string> => {
    if (!record(value)) return []
    let found = names.get(value)
    if (!found) {
      const read: Array<string> = []
      for (const key in value) {
        if (read.length > MAX_NAMES) break
        if (Object.hasOwn(value, key)) read.push(key)
      }
      names.set(value, (found = read))
    }
    return found
  }

  const requirements = new Map<Json, ReadonlySet<string>>()
  /** Its own required names and those `allOf` only adds. */
  const requiredOf = (schema: Json): ReadonlySet<string> => {
    let found = requirements.get(schema)
    if (!found) {
      const read = new Set<string>()
      for (const part of [
        schema,
        ...(Array.isArray(schema.allOf) ? schema.allOf.slice(0, MAX_WORK).filter(onlyRequires) : [])
      ])
        if (Array.isArray(part.required)) for (const key of part.required) if (typeof key === "string") read.add(key)
      requirements.set(schema, (found = read))
    }
    return found
  }

  const references = new Map<string, unknown>()
  /** `#/$defs/x` within the same schema; anything else is unknown here. */
  const resolve = (ref: string): unknown => {
    if (ref === "#") return root
    if (!ref.startsWith("#/") || ref.length > MAX_REFERENCE) return undefined
    if (references.has(ref)) return references.get(ref)
    let at: unknown = root
    for (const part of ref.slice(2).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~")
      at = at !== null && typeof at === "object" && Object.hasOwn(at, key) ? (at as Json)[key] : undefined
    }
    references.set(ref, at)
    return at
  }

  let work = 0
  const spend = () => ++work <= MAX_WORK
  /** Null for a text that's already too long: whatever holds it is too. */
  const fit = (text: string, joined?: Shown["joined"]): Shown | null =>
    text.length > max ? null : joined ? { text, joined } : { text }
  const tight = ({ text, joined }: Shown) => (joined ? `(${text})` : text)

  /** A value from a schema in at most `room` characters, quotes and brackets always closed. */
  const literal = (value: unknown, room: number): string => {
    if (!spend()) return "…"
    if (typeof value === "string") {
      for (let chars = room - 2; chars > 0; chars = Math.floor(chars / 2)) {
        const text = JSON.stringify(clip(value, chars))
        if (text.length <= room) return text
      }
      return "…"
    }
    const list = Array.isArray(value)
    if (!list && !record(value))
      return value === null || typeof value === "number" || typeof value === "boolean" ? JSON.stringify(value) : "…"
    const keys = list ? [] : namesOf(value)
    const count = list ? value.length : keys.length
    let text = ""
    for (let i = 0; i < count; i++) {
      const name = list ? "" : `${keyText(keys[i]!)}:`
      const left = room - 2 - text.length - (text ? 1 : 0) - name.length - (i < count - 1 ? 2 : 0)
      const part = left > 0 ? literal(list ? value[i] : value[keys[i]!], left) : ""
      const fits = part !== "" && part.length <= left
      text += `${text ? "," : ""}${fits ? `${name}${part}` : "…"}`
      if (!fits) break
    }
    return list ? `[${text}]` : `{${text}}`
  }

  /** Ends a list there's no more room or work for. */
  const omit = (parts: Array<Shown>) => {
    if (!parts.some(({ text }) => text === OMITTED.text)) parts.push(OMITTED)
  }

  const union = (values: ReadonlyArray<unknown>, show: (value: unknown) => Shown | null): Shown | null => {
    if (!values.length) return { text: "never" }
    const parts: Array<Shown> = []
    for (const value of values) {
      const part = work < MAX_WORK ? show(value) : OMITTED
      const seen = part !== null && parts.some(({ text }) => text === part.text)
      if (work >= MAX_WORK || (!seen && parts.length >= MAX_CHOICES)) {
        omit(parts)
        break
      }
      if (seen) continue
      if (!part) return null
      parts.push(part)
    }
    if (parts.length === 1) return parts[0]!
    return fit(parts.map((part) => (part.joined === "&" ? tight(part) : part.text)).join("|"), "|")
  }

  /** With property types down to `left` levels of objects, and only their names below. */
  const one = (schema: unknown, left: number, nesting: number, beside = false, outer?: unknown): Shown | null => {
    if (!spend() || nesting > MAX_NESTING) return OMITTED
    if (schema === true) return { text: "any" }
    if (schema === false) return { text: "never" }
    if (!record(schema)) return OMITTED
    if (schema.const !== undefined) return { text: literal(schema.const, MAX_LITERAL) }
    if (Array.isArray(schema.enum)) return union(schema.enum, (value) => ({ text: literal(value, MAX_LITERAL) }))

    const lists = [schema.anyOf, schema.oneOf].filter(
      (list): list is ReadonlyArray<unknown> => Array.isArray(list) && list.length > 0
    )
    const all: ReadonlyArray<unknown> = Array.isArray(schema.allOf) ? schema.allOf : []
    const combined = beside || lists.length > 0 || all.length > 0 || typeof schema.$ref === "string"
    const type =
      schema.type ??
      (schema.properties || schema.patternProperties || restOf(schema) || requiredOf(schema).size
        ? "object"
        : schema.items || schema.prefixItems
          ? "array"
          : outer)
    const own = (kind: unknown): Shown | null =>
      kind === "object"
        ? object(schema, left, nesting, combined)
        : kind === "array"
          ? array(schema, left, nesting)
          : { text: SCALARS.includes(kind) ? String(kind) : "any" }
    let base = Array.isArray(type) ? union(type, own) : own(type)
    if (!base) return null

    const parts: Array<Shown> = []
    /** False for a part that doesn't fit, so nothing holding it does. */
    const add = (part: Shown | null) => {
      if (!part) return false
      if (EMPTY.includes(part.text)) {
        if (base && EMPTY.includes(base.text) && EMPTY.indexOf(part.text) > EMPTY.indexOf(base.text)) base = part
      } else if (!parts.some(({ text }) => text === part.text)) parts.push(part)
      return true
    }
    const member = (part: unknown) => one(part, left, nesting + 1, true, type)
    if (typeof schema.$ref === "string" && !add(one(resolve(schema.$ref), left, nesting + 1, beside, type))) return null
    for (const part of all) {
      if (work >= MAX_WORK) {
        omit(parts)
        break
      }
      // Its names are already among the object's own.
      if (onlyRequires(part)) spend()
      else if (!add(member(part))) return null
    }
    for (const list of lists) if (!add(union(list, member))) return null
    if (conditional(schema)) omit(parts)
    if (!parts.length) return base

    // A bare type says nothing more once a part gives the shape or the values.
    const shaped = parts.some(({ text }) => text !== OMITTED.text)
    if (!EMPTY.includes(base.text) && !(shaped && SCALARS.includes(base.text))) {
      const { text } = base
      if (!parts.some((part) => part.text === text)) parts.unshift(base)
    }
    if (parts.length === 1) return parts[0]!
    return fit(parts.map(tight).join(" & "), "&")
  }

  const array = (schema: Json, left: number, nesting: number): Shown | null => {
    if (!Array.isArray(schema.prefixItems)) {
      const item = schema.items === undefined ? { text: "any" } : one(schema.items, left, nesting + 1)
      return item && fit(`${tight(item)}[]`)
    }
    let text = ""
    for (const value of schema.prefixItems) {
      const item = one(value, left, nesting + 1)
      if (!item || text.length > max) return null
      text += `${text ? "," : ""}${item.text}`
      if (work >= MAX_WORK) {
        if (item !== OMITTED) text += ",…"
        break
      }
    }
    return fit(`[${text}]`)
  }

  /**
   * `beside`: other parts of the schema describe the same object, so a name that's required here
   * but declared elsewhere is shown without a type.
   */
  const object = (schema: Json, left: number, nesting: number, beside: boolean): Shown | null => {
    const declared = record(schema.properties) ? schema.properties : {}
    const required = requiredOf(schema)
    const rest = restOf(schema)
    const patterns = namesOf(schema.patternProperties)
    let text = ""
    /** False when it doesn't fit. */
    const add = (part: string) => {
      text += `${text ? (left > 0 ? ", " : ",") : ""}${part}`
      return text.length + 2 <= max
    }
    const property = (key: string, optional: boolean, value: unknown) => {
      const name = `${keyText(key)}${optional ? "?" : ""}`
      if (left <= 0 || value === undefined) return add(name)
      const shown = one(value, left - 1, nesting + 1)
      return shown !== null && add(`${name}:${shown.text}`)
    }
    const all = namesOf(declared)
    for (const key of all) {
      if (!spend()) return add("…") ? { text: `{${text}}` } : null
      if (!property(key, !required.has(key), declared[key])) return null
    }
    if (all.length > MAX_NAMES && !add("…")) return null
    const closed = schema.additionalProperties === false && patterns.length === 0
    for (const key of required) {
      if (!spend()) return add("…") ? { text: `{${text}}` } : null
      if (Object.hasOwn(declared, key)) continue
      if (!property(key, false, beside ? undefined : (rest ?? !closed))) return null
    }
    if (patterns.length || rest !== undefined) {
      const values = patterns.map((key) => (schema.patternProperties as Json)[key])
      const shown =
        left <= 0 && text
          ? null
          : union(rest === undefined ? values : [...values, rest], (value) => one(value, left - 1, nesting + 1))
      if (!shown && (left > 0 || !text)) return null
      if (!add(shown ? `[key]:${shown.text}` : "[key]")) return null
    }
    if (text) return { text: `{${text}}` }
    // `{}` takes nothing; "object" may hold anything.
    const none = schema.additionalProperties === false || record(schema.properties)
    return { text: none && !(Number(schema.minProperties) > 0) ? "{}" : "object" }
  }

  /** The names that matter most, cut to fit: required ones first. */
  const main = (schema: unknown): string => {
    const kept = new Set<string>()
    let length = 4
    let known = false
    const collect = (value: unknown, wanted: boolean, nesting: number): boolean => {
      if (!spend() || nesting > MAX_NESTING || !record(value)) return true
      if (typeof value.$ref === "string" && !collect(resolve(value.$ref), wanted, nesting + 1)) return false
      const required = requiredOf(value)
      if (value.type === "object" || record(value.properties)) known = true
      for (const key of wanted ? required : namesOf(value.properties)) {
        if (!spend()) return false
        const text = `${keyText(key)}${wanted ? "" : "?"}`
        if (kept.has(keyText(key)) || kept.has(text)) continue
        if (length + text.length + 2 > max) return false
        kept.add(text)
        length += text.length + 2
      }
      if (Array.isArray(value.allOf))
        for (const part of value.allOf) if (work >= MAX_WORK || !collect(part, wanted, nesting + 1)) return false
      return true
    }
    for (const wanted of [true, false]) {
      work = 0
      if (!collect(schema, wanted, 0)) break
    }
    return kept.size ? `{${[...kept].join(", ")}, …}` : known ? "{…}" : "…"
  }

  return {
    render: (schema: unknown, detail: number) => {
      work = 0
      return one(schema, detail, 0)
    },
    main
  }
}

/** `schema` as a type of at most `max` characters: less detail first, then only its main names. */
export const typeText = (schema: unknown, max: number, root: unknown = schema): string => {
  const { render, main } = formatter(root, max)
  for (const detail of [3, 2, 1, 0]) {
    const shown = render(schema, detail)
    if (shown && shown.text.length <= max) return shown.text
  }
  return main(schema)
}

/** A call's argument list: nothing only for a tool that takes no arguments. */
export const argumentsText = (parameters: unknown, max: number): string => {
  const type = typeText(parameters, max)
  return type === "{}" ? "" : type === "object" || type === "any" ? "{[key]:any}" : type
}

/** An object that is its declared properties and nothing else. */
const plainObject = (schema: unknown): schema is Json & { readonly properties: Json } =>
  record(schema) &&
  record(schema.properties) &&
  objectOrUntyped(schema) &&
  restOf(schema) === undefined &&
  SHAPE.every(
    (key) => ["properties", "additionalProperties", "unevaluatedProperties"].includes(key) || schema[key] === undefined
  )

/**
 * What a call returns in `data`, from its output schema: `data.total:number`, `data.{a:…, b:…}`,
 * or `data:number[]`. `brief` keeps the named fields only, where the schema has them.
 */
export const dataText = (output: unknown, max: number, brief?: ReadonlyArray<string>): string => {
  if (!plainObject(output)) return `data:${typeText(output, max)}`
  const { properties } = output
  const required: ReadonlyArray<unknown> = Array.isArray(output.required) ? output.required : []
  const wanted = brief?.filter((key) => Object.hasOwn(properties, key)) ?? []
  const shown = wanted.length
    ? {
        type: "object",
        properties: Object.fromEntries(wanted.map((key) => [key, properties[key]])),
        required: wanted.filter((key) => required.includes(key))
      }
    : output
  const keys: Array<string> = []
  for (const key in shown.properties) if (keys.push(key) > 1) break
  const [only] = keys
  if (only === undefined && !required.length) return `data:${typeText(output, max)}`
  const others = shown === output && (required.length > 1 || (required.length === 1 && required[0] !== only))
  if (keys.length === 1 && !others && only!.length <= NAME_CHARS && IDENTIFIER.test(only!))
    return `data.${only}${required.includes(only) ? "" : "?"}:${typeText(properties[only!], max, output)}`
  return `data.${typeText(shown, max, output)}`
}
