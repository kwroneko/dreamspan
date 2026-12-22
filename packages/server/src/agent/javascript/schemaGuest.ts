// JSON Schema checks for saved functions' arguments and results (spec/JAVASCRIPT.md §9). They run
// inside the guest, never on the server: a pattern or a schema that takes forever costs the script
// its own time. Nothing is converted, and a keyword that couldn't be checked is refused.
//
// The helper installs `makeSchemas` by its source text (`toString()`), so it names nothing outside
// itself, and it keeps the built-ins it uses, since a script can replace them.

type JsonObject = Readonly<Record<string, unknown>>

export interface Schemas {
  /** What makes the schema unusable, or undefined. Without this, `check` may throw. */
  readonly problem: (schema: unknown, name: string) => string | undefined
  /** What's wrong with plain JSON data, or undefined. */
  readonly check: (schema: unknown, value: unknown, name: string) => string | undefined
}

export const makeSchemas = (): Schemas => {
  const { stringify } = JSON
  const { isArray } = Array
  const { isInteger, isFinite } = Number
  const { abs, round } = Math
  const { create, keys: keysOf } = Object
  const { apply } = Reflect
  const { hasOwnProperty } = Object.prototype
  const { exec } = RegExp.prototype
  const { charCodeAt, slice } = String.prototype
  const RegExpOf = RegExp
  const decode = decodeURIComponent

  /** `$ref`s followed without going deeper into the value: more is a circle. */
  const MAX_REFS = 100

  const has = (object: object, key: string): boolean => apply(hasOwnProperty, object, [key])
  const get = (object: object, key: string): unknown =>
    has(object, key) ? (object as Record<string, unknown>)[key] : undefined
  const isObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && !isArray(value)
  const cut = (text: string, length: number): string =>
    text.length > length ? `${apply(slice, text, [0, length])}…` : text
  const within = (at: string, key: string | number) =>
    `${at}[${typeof key === "number" ? key : stringify(cut(key, 80))}]`

  /** What each keyword's own value must be. Those not here are refused. */
  const KEYWORDS = create(null) as Record<string, string>
  const know = (kind: string, names: ReadonlyArray<string>) => {
    for (let i = 0; i < names.length; i++) KEYWORDS[names[i]!] = kind
  }
  know("schema", ["items", "additionalProperties", "contains", "propertyNames", "not", "if", "then", "else"])
  know("schemas", ["allOf", "anyOf", "oneOf", "prefixItems"])
  know("named", ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"])
  know("count", ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"])
  know("count", ["minContains", "maxContains"])
  know("number", ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"])
  know("names", ["required"])
  know("own", ["type", "enum", "const", "pattern", "uniqueItems", "dependentRequired", "$ref"])
  know("note", ["title", "description", "default", "examples", "format", "deprecated", "readOnly", "writeOnly"])
  know("note", ["$schema", "$id", "$comment"])
  const TYPES = create(null) as Record<string, string>
  TYPES.null = "null"
  TYPES.boolean = "true or false"
  TYPES.integer = "an integer"
  TYPES.number = "a number"
  TYPES.string = "a string"
  TYPES.array = "an array"
  TYPES.object = "an object"

  const patterns = create(null) as Record<string, RegExp>
  const matches = (pattern: string, text: string): boolean =>
    apply(exec, (patterns[pattern] ??= new RegExpOf(pattern, "u")), [text]) !== null

  /** Where a `#/…` reference leads from the schema it's in. */
  const resolve = (root: unknown, ref: string): unknown => {
    let at = root
    let key = ""
    const step = () => {
      const name = decode(key)
      key = ""
      at = isArray(at) ? at[+name] : isObject(at) ? get(at, name) : undefined
    }
    for (let i = 2; i < ref.length; i++) {
      const char = ref[i]!
      if (char === "/") step()
      else if (char === "~") key += ref[++i] === "1" ? "/" : "~"
      else key += char
    }
    if (ref.length > 1) step()
    return at
  }
  const isSchema = (value: unknown) => typeof value === "boolean" || isObject(value)

  const nameList = (value: unknown): value is ReadonlyArray<string> => {
    if (!isArray(value)) return false
    for (let i = 0; i < value.length; i++) if (typeof value[i] !== "string") return false
    return true
  }

  const problem = (root: unknown, name: string): string | undefined => {
    const visit = (schema: unknown, at: string): string | undefined => {
      if (typeof schema === "boolean") return undefined
      if (!isObject(schema)) return `${at} isn't a schema`
      const keys = keysOf(schema)
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!
        const value = schema[key]
        const place = within(at, key)
        let bad: string | undefined
        switch (KEYWORDS[key]) {
          case "note":
            break
          case "schema":
            bad = visit(value, place)
            break
          case "schemas":
            if (!isArray(value) || value.length === 0) return `${place} must be a list of schemas`
            for (let j = 0; j < value.length && !bad; j++) bad = visit(value[j], within(place, j))
            break
          case "named": {
            if (!isObject(value)) return `${place} must be an object of schemas`
            const names = keysOf(value)
            for (let j = 0; j < names.length && !bad; j++) {
              if (key === "patternProperties") bad = badPattern(names[j]!, place)
              bad ??= visit(value[names[j]!], within(place, names[j]!))
            }
            break
          }
          case "count":
            if (!isInteger(value) || (value as number) < 0) return `${place} must be a whole number from 0`
            break
          case "number":
            if (!isFinite(value) || (key === "multipleOf" && (value as number) <= 0))
              return `${place} must be a ${key === "multipleOf" ? "number above 0" : "number"}`
            break
          case "names":
            if (!nameList(value)) return `${place} must be a list of names`
            break
          case "own":
            bad = badOwn(key, value, place)
            break
          default:
            if (key[0] === "x" && key[1] === "-") break
            return `${place} isn't a keyword that can be checked here`
        }
        if (bad) return bad
      }
      return undefined
    }
    const badPattern = (pattern: string, place: string) => {
      try {
        matches(pattern, "")
        return undefined
      } catch {
        return `${place} has an invalid pattern: ${stringify(cut(pattern, 80))}`
      }
    }
    const badOwn = (key: string, value: unknown, place: string): string | undefined => {
      switch (key) {
        case "type": {
          const types = isArray(value) ? value : [value]
          for (let i = 0; i < types.length; i++)
            if (typeof types[i] !== "string" || TYPES[types[i]] === undefined)
              return `${place} must be null, boolean, integer, number, string, array or object, or a list of them`
          return types.length === 0 ? `${place} must name a type` : undefined
        }
        case "enum":
          return isArray(value) && value.length > 0 ? undefined : `${place} must be a list of values`
        case "uniqueItems":
          return typeof value === "boolean" ? undefined : `${place} must be true or false`
        case "pattern":
          return typeof value === "string" ? badPattern(value, place) : `${place} must be a string`
        case "dependentRequired": {
          const names = isObject(value) ? keysOf(value) : []
          for (let i = 0; i < names.length; i++)
            if (!nameList((value as JsonObject)[names[i]!]))
              return `${within(place, names[i]!)} must be a list of names`
          return isObject(value) ? undefined : `${place} must be an object`
        }
        case "$ref": {
          if (typeof value !== "string" || (value !== "#" && !(value[0] === "#" && value[1] === "/")))
            return `${place} must lead to a place in the same schema, like "#/$defs/name"`
          try {
            if (isSchema(resolve(root, value))) return undefined
          } catch {
            // Told the same way.
          }
          return `${place} leads nowhere: ${stringify(cut(value, 80))}`
        }
        default:
          return undefined
      }
    }
    return visit(root, name)
  }

  const typeOf = (value: unknown) => (value === null ? "null" : isArray(value) ? "array" : typeof value)
  const isType = (value: unknown, type: string) => (type === "integer" ? isInteger(value) : typeOf(value) === type)

  const same = (a: unknown, b: unknown): boolean => {
    if (a === b) return true
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
    if (isArray(a) !== isArray(b)) return false
    if (isArray(a) && isArray(b)) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false
      return true
    }
    const keys = keysOf(a)
    if (keys.length !== keysOf(b).length) return false
    for (let i = 0; i < keys.length; i++)
      if (!has(b, keys[i]!) || !same(get(a, keys[i]!), get(b, keys[i]!))) return false
    return true
  }

  /** In characters, as JSON Schema counts them: a surrogate pair is one. */
  const lengthOf = (text: string) => {
    let length = text.length
    for (let i = 1; i < text.length; i++)
      if (
        (apply(charCodeAt, text, [i]) & 0xfc00) === 0xdc00 &&
        (apply(charCodeAt, text, [i - 1]) & 0xfc00) === 0xd800
      ) {
        length--
        i++
      }
    return length
  }

  const check = (root: unknown, whole: unknown, name: string): string | undefined => {
    /** Set by a schema that never comes to an answer: then no choice between forms means anything. */
    let endless: string | undefined
    const typeProblem = (type: unknown, value: unknown, at: string) => {
      const types = (isArray(type) ? type : [type]) as ReadonlyArray<string>
      let wanted = ""
      for (let i = 0; i < types.length; i++) {
        if (isType(value, types[i]!)) return undefined
        wanted += (i === 0 ? "" : " or ") + TYPES[types[i]!]
      }
      return `${at} must be ${wanted}`
    }
    /** `size` against a pair of limits: "must have at least 2 items". */
    const sizeProblem = (schema: JsonObject, size: number, what: string, unit: string, at: string) => {
      const least = get(schema, `min${what}`) as number | undefined
      const most = get(schema, `max${what}`) as number | undefined
      if (least !== undefined && size < least) return `${at} must have at least ${least} ${unit}`
      if (most !== undefined && size > most) return `${at} must have at most ${most} ${unit}`
      return undefined
    }
    const numberProblem = (schema: JsonObject, value: number, at: string) => {
      const limit = (key: string) => get(schema, key) as number | undefined
      const least = limit("minimum")
      const most = limit("maximum")
      const above = limit("exclusiveMinimum")
      const below = limit("exclusiveMaximum")
      if (least !== undefined && value < least) return `${at} must be at least ${least}`
      if (most !== undefined && value > most) return `${at} must be at most ${most}`
      if (above !== undefined && value <= above) return `${at} must be more than ${above}`
      if (below !== undefined && value >= below) return `${at} must be less than ${below}`
      const step = limit("multipleOf")
      if (step === undefined) return undefined
      const times = value / step
      // 0.3 is a multiple of 0.1, though not as binary fractions.
      const fits = isInteger(value) && isInteger(step) ? value % step === 0 : abs(times - round(times)) < 1e-8
      return fits ? undefined : `${at} must be a multiple of ${step}`
    }
    const arrayProblem = (schema: JsonObject, value: ReadonlyArray<unknown>, at: string) => {
      const size = sizeProblem(schema, value.length, "Items", "items", at)
      if (size) return size
      const first = (get(schema, "prefixItems") ?? []) as ReadonlyArray<unknown>
      const rest = get(schema, "items")
      for (let i = 0; i < value.length; i++) {
        const one = i < first.length ? first[i] : rest
        const bad = one === undefined ? undefined : visit(one, value[i], within(at, i), 0)
        if (bad) return bad
      }
      if (get(schema, "uniqueItems") === true)
        for (let i = 1; i < value.length; i++)
          for (let j = 0; j < i; j++) if (same(value[i], value[j])) return `${within(at, i)} repeats ${within(at, j)}`
      const wanted = get(schema, "contains")
      if (wanted === undefined) return undefined
      let found = 0
      for (let i = 0; i < value.length; i++) if (!visit(wanted, value[i], at, 0)) found++
      const least = (get(schema, "minContains") ?? 1) as number
      const most = get(schema, "maxContains") as number | undefined
      return found < least || (most !== undefined && found > most)
        ? `${at} has ${found} matching items, not ${found < least ? `at least ${least}` : `at most ${most}`}`
        : undefined
    }
    const objectProblem = (schema: JsonObject, value: JsonObject, at: string, refs: number) => {
      const keys = keysOf(value)
      const missing = (names: ReadonlyArray<string>) => {
        for (let i = 0; i < names.length; i++) if (!has(value, names[i]!)) return `${within(at, names[i]!)} is required`
        return undefined
      }
      const bad =
        missing((get(schema, "required") ?? []) as ReadonlyArray<string>) ??
        sizeProblem(schema, keys.length, "Properties", "properties", at)
      if (bad) return bad
      const properties = (get(schema, "properties") ?? {}) as JsonObject
      const byPattern = (get(schema, "patternProperties") ?? {}) as JsonObject
      const patternList = keysOf(byPattern)
      const others = get(schema, "additionalProperties")
      const names = get(schema, "propertyNames")
      const alsoNames = get(schema, "dependentRequired") as JsonObject | undefined
      const alsoSchemas = get(schema, "dependentSchemas") as JsonObject | undefined
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!
        const place = within(at, key)
        let known = has(properties, key)
        let wrong = known ? visit(properties[key], value[key], place, 0) : undefined
        for (let j = 0; j < patternList.length && !wrong; j++)
          if (matches(patternList[j]!, key)) {
            known = true
            wrong = visit(byPattern[patternList[j]!], value[key], place, 0)
          }
        if (!known && !wrong && others !== undefined) wrong = visit(others, value[key], place, 0)
        if (!wrong && names !== undefined) wrong = visit(names, key, `The name of ${place}`, 0)
        if (!wrong && alsoNames && has(alsoNames, key)) wrong = missing(alsoNames[key] as ReadonlyArray<string>)
        if (!wrong && alsoSchemas && has(alsoSchemas, key)) wrong = visit(alsoSchemas[key], value, at, refs)
        if (wrong) return wrong
      }
      return undefined
    }
    /** The keywords that apply other schemas to the same value. */
    const combinedProblem = (schema: JsonObject, value: unknown, at: string, refs: number) => {
      const all = (get(schema, "allOf") ?? []) as ReadonlyArray<unknown>
      for (let i = 0; i < all.length; i++) {
        const bad = visit(all[i], value, at, refs)
        if (bad) return bad
      }
      const kinds = ["anyOf", "oneOf"]
      for (let k = 0; k < kinds.length; k++) {
        const choices = get(schema, kinds[k]!) as ReadonlyArray<unknown> | undefined
        if (!choices) continue
        let fitting = 0
        let why = ""
        for (let i = 0; i < choices.length && !(k === 0 && fitting > 0); i++) {
          const bad = visit(choices[i], value, at, refs)
          if (!bad) fitting++
          else if (why.length < 500) why += (why ? "; or " : "") + cut(bad, 300)
        }
        if (fitting === 0) return endless ?? `${at} fits none of its forms: ${why}`
        if (k === 1 && fitting > 1) return `${at} fits ${fitting} of its forms, not one`
      }
      const not = get(schema, "not")
      if (not !== undefined && !visit(not, value, at, refs)) return `${at} has a value that isn't allowed`
      const condition = get(schema, "if")
      if (condition === undefined) return undefined
      const then = get(schema, visit(condition, value, at, refs) ? "else" : "then")
      return then === undefined ? undefined : visit(then, value, at, refs)
    }
    const visit = (schema: unknown, value: unknown, at: string, refs: number): string | undefined => {
      if (endless) return endless
      if (schema === true) return undefined
      if (schema === false) return `${at} isn't allowed`
      const own = schema as JsonObject
      const ref = get(own, "$ref") as string | undefined
      if (ref !== undefined) {
        if (refs >= MAX_REFS) return (endless = `${at} can't be checked: its schema refers to itself without end`)
        const bad = visit(resolve(root, ref), value, at, refs + 1)
        if (bad) return bad
      }
      const type = get(own, "type")
      let bad = type === undefined ? undefined : typeProblem(type, value, at)
      if (bad) return bad
      if (has(own, "const") && !same(own.const, value)) return `${at} must be ${cut(stringify(own.const), 200)}`
      const allowed = get(own, "enum") as ReadonlyArray<unknown> | undefined
      if (allowed) {
        let found = false
        for (let i = 0; i < allowed.length && !found; i++) found = same(allowed[i], value)
        if (!found) return `${at} must be one of ${cut(stringify(allowed), 200)}`
      }
      if (typeof value === "string") {
        if (has(own, "minLength") || has(own, "maxLength"))
          bad = sizeProblem(own, lengthOf(value), "Length", "characters", at)
        const pattern = get(own, "pattern") as string | undefined
        if (!bad && pattern !== undefined && !matches(pattern, value))
          bad = `${at} must match the pattern ${cut(stringify(pattern), 200)}`
      } else if (typeof value === "number") bad = numberProblem(own, value, at)
      else if (isArray(value)) bad = arrayProblem(own, value, at)
      else if (isObject(value)) bad = objectProblem(own, value, at, refs)
      return bad ?? combinedProblem(own, value, at, refs)
    }
    const bad = visit(root, whole, name, 0)
    return endless ?? bad
  }

  return { problem, check }
}
