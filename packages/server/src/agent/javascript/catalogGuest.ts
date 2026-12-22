// The guest side of the JavaScript catalog (spec/JAVASCRIPT.md §4 "Discovery without executing
// anything"): `catalog.groups`, `help`, `search` and `describe`. Synchronous text lookups over
// documentation the host already wrote: no tool calls, loading or execution.
//
// `createCatalog` runs inside the guest: catalog.ts sends its source text. It must therefore be
// self-contained (no imports, nothing from this module's scope) and use plain ECMAScript only.

export interface GuestGroup {
  readonly id: string
  readonly label: string
  readonly purpose: string
}

export interface GuestEntry {
  /** As it's called: `tools.roll_dice`, `lib.geometry.line`, `fn.check`. */
  readonly name: string
  /** The names it may be asked for by, without its namespace. */
  readonly bare: ReadonlyArray<string>
  /** Its group's id. */
  readonly group: string
  readonly aliases: ReadonlyArray<string>
  /** One line: what it's for. */
  readonly purpose: string
  /** `help`: signature, purpose and example. */
  readonly help: string
  /** `describe`: everything known about it. */
  readonly detail: string
  /** Changes with anything above. */
  readonly digest: string
}

/** Groups and entries in the order they're listed in. */
export interface GuestCatalogData {
  readonly groups: ReadonlyArray<GuestGroup>
  readonly entries: ReadonlyArray<GuestEntry>
}

export interface GuestCatalog {
  readonly groups: (options?: unknown) => string
  readonly help: (query?: unknown, options?: unknown) => string
  readonly search: (query?: unknown, options?: unknown) => string
  readonly describe: (name?: unknown, options?: unknown) => string
}

/** `load` is called once, by the first lookup: most scripts never look anything up. */
export const createCatalog = (load: () => GuestCatalogData): GuestCatalog => {
  const HELP_CHARS = 4_000
  const LIST_CHARS = 4_000
  const DETAIL_CHARS = 8_000
  const QUERY_CHARS = 200
  const ALTERNATIVES = 6
  const NAMESPACES = ["tools", "fn", "lib"]
  const STOP_WORDS = new Set(
    "a an and any are can do does find for from get how i in into is it my of on or that the this through to use using what with".split(
      " "
    )
  )

  let loaded: GuestCatalogData | undefined
  const data = () => (loaded ??= load())

  const text = (method: string, value: unknown) => {
    if (value === undefined) return ""
    if (typeof value !== "string") throw new TypeError(`catalog.${method}: pass the words to look up as a string.`)
    // Trimmed after the cut too: the query in a cursor's call must come back the same.
    return value.trim().slice(0, QUERY_CHARS).trimEnd()
  }

  /**
   * Ties a cursor to its lookup and to what that found: one from another lookup, or from before a
   * function was saved or removed, can't silently skip or repeat entries.
   */
  const tag = (key: string) => {
    let hash = 5381
    for (let i = 0; i < key.length; i++) hash = ((hash * 33) ^ key.charCodeAt(i)) >>> 0
    return hash.toString(36)
  }

  const start = (key: string, method: string, options: unknown, length: number) => {
    if (options === undefined) return 0
    const cursor =
      options !== null && typeof options === "object" ? (options as { readonly cursor?: unknown }).cursor : options
    if (cursor === undefined) return 0
    const match = typeof cursor === "string" ? /^(\d{1,9})-([a-z0-9]+)$/.exec(cursor) : null
    const offset = match ? Number(match[1]) : -1
    if (!match || match[2] !== tag(key) || offset < 1 || offset >= length)
      throw new RangeError(
        `catalog.${method}: that cursor isn't from this lookup, or what it lists has changed. Start again without a cursor.`
      )
    return offset
  }

  const next = (key: string, method: string, query: string, offset: number, shown: string) => {
    const first = method === "groups" ? "" : `${JSON.stringify(query)}, `
    return `More (${shown}): catalog.${method}(${first}{cursor:"${offset}-${tag(key)}"})`
  }

  /** As many whole items as fit from the cursor on, at least one, then the call for the rest. */
  const page = (
    method: string,
    query: string,
    options: unknown,
    items: ReadonlyArray<string>,
    /** What the items are: their entries' digests, or the items themselves. */
    content: ReadonlyArray<string>,
    between: string,
    max: number,
    head = ""
  ) => {
    const key = [method, query, ...content].join("\n")
    const from = start(key, method, options, items.length)
    let to = from
    let length = head.length
    while (to < items.length && (to === from || length + items[to]!.length + between.length <= max)) {
      length += items[to]!.length + between.length
      to++
    }
    const body = items.slice(from, to).join(between)
    const more = to < items.length ? [next(key, method, query, to, `${from + 1}–${to} of ${items.length}`)] : []
    return [...(head ? [head] : []), body, ...more].join(between)
  }

  /** Lower-case words: camelCase and punctuation separate them, and a plural matches its singular. */
  const words = (value: string) =>
    value
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))

  /** 1 for the word itself, a half for one that starts with the other, in the field's best word. */
  const hit = (word: string, field: ReadonlyArray<string>) => {
    let best = 0
    for (const candidate of field) {
      if (candidate === word) return 1
      if (word.length >= 4 && candidate.length >= 4 && (candidate.startsWith(word) || word.startsWith(candidate)))
        best = 0.5
    }
    return best
  }

  let indexed: ReadonlyArray<ReadonlyArray<ReadonlyArray<string>>> | undefined
  /** Matching entries, best first; ties keep the catalog's order. */
  const ranked = (query: string): ReadonlyArray<GuestEntry> => {
    const { groups, entries } = data()
    const labels = new Map(groups.map((group) => [group.id, group.label]))
    const fields = (indexed ??= entries.map((entry) => [
      words(entry.name),
      words(entry.aliases.join(" ")),
      words(labels.get(entry.group) ?? ""),
      words(entry.help)
    ]))
    const weights = [6, 5, 2, 1]
    const all = [...new Set(words(query))]
    const useful = all.filter((word) => !STOP_WORDS.has(word))
    const asked = useful.length ? useful : all
    const scored = entries.map((entry, i) => ({
      entry,
      score: asked.reduce(
        (sum, word) => sum + weights.reduce((best, weight, f) => Math.max(best, weight * hit(word, fields[i]![f]!)), 0),
        0
      )
    }))
    const best = scored.reduce((max, { score }) => Math.max(max, score), 0)
    return scored
      .filter(({ score }) => score > 0 && score >= best * 0.4)
      .sort((a, b) => b.score - a.score)
      .map(({ entry }) => entry)
  }

  /** `tools.x`, `await fn.x()` and `tools["x"]` as they'd be pasted from code. */
  const asName = (query: string) =>
    query
      .replace(/^await\s+/, "")
      .replace(/\(.*$/s, "")
      .replace(/\[(["'])(.*)\1\]$/s, ".$2")
      .trim()

  /** The entry of that full name, or every one with that bare name. */
  const named = (query: string): { readonly full: boolean; readonly found: ReadonlyArray<GuestEntry> } => {
    const { entries } = data()
    const name = asName(query)
    if (!name) return { full: false, found: [] }
    for (const same of [
      (value: string) => value === name,
      (value: string) => value.toLowerCase() === name.toLowerCase()
    ]) {
      const full = entries.filter((entry) => same(asName(entry.name)))
      if (full.length) return { full: true, found: full }
      const bare = entries.filter((entry) => entry.bare.some(same))
      if (bare.length) return { full: false, found: bare }
    }
    return { full: false, found: [] }
  }

  const groupRows = () => {
    const { groups, entries } = data()
    const counts = new Map<string, number>()
    for (const { group } of entries) counts.set(group, (counts.get(group) ?? 0) + 1)
    return groups.map(({ id, label, purpose }) => `${label} (${counts.get(id) ?? 0}): ${purpose}`)
  }

  const HOW = 'catalog.help("group, name or words") shows how to call them.'

  const groups = (options?: unknown) => {
    const rows = groupRows()
    return rows.length ? page("groups", "", options, rows, rows, "\n", LIST_CHARS, HOW) : "Nothing is available here."
  }

  const nothing = (query: string) => {
    const rows = groupRows()
    if (!rows.length) return "Nothing is available here."
    return page("groups", "", undefined, rows, rows, "\n", LIST_CHARS, `No match for ${JSON.stringify(query)}. Groups:`)
  }

  const help = (query?: unknown, options?: unknown) => {
    const asked = text("help", query)
    if (!asked) return groups(options)
    const { groups: all, entries } = data()
    const exact = named(asked)
    const lower = asked.toLowerCase()
    const inGroup = exact.full
      ? []
      : NAMESPACES.includes(lower)
        ? entries.filter((entry) => entry.name.startsWith(lower))
        : all
            .filter(({ id, label }) => id.toLowerCase() === lower || label.toLowerCase() === lower)
            .flatMap(({ id }) => entries.filter((entry) => entry.group === id))
    const main = [...new Set([...exact.found, ...inGroup])]
    const related = exact.full || inGroup.length ? [] : ranked(asked).filter((entry) => !main.includes(entry))
    const shown = main.length ? main : related
    if (!shown.length) return nothing(asked)
    const also = main.length ? related.slice(0, ALTERNATIVES).map((entry) => entry.name) : []
    const body = page(
      "help",
      asked,
      options,
      shown.map((entry) => entry.help),
      shown.map((entry) => entry.digest),
      "\n\n",
      HELP_CHARS
    )
    return also.length ? `${body}\n\nAlso matching: ${also.join(", ")}` : body
  }

  const search = (query?: unknown, options?: unknown) => {
    const asked = text("search", query)
    if (!asked) return groups(options)
    const exact = named(asked).found
    const found = [...new Set([...exact, ...ranked(asked)])]
    if (!found.length) return nothing(asked)
    const rows = found.map((entry) => `${entry.name}: ${entry.purpose}`)
    const content = found.map((entry) => entry.digest)
    return page("search", asked, options, rows, content, "\n", LIST_CHARS)
  }

  const describe = (name?: unknown, options?: unknown) => {
    const asked = text("describe", name)
    const { found } = named(asked)
    if (found.length !== 1) {
      const near = (found.length ? found : ranked(asked)).slice(0, ALTERNATIVES).map((entry) => entry.name)
      const say = found.length ? "Several match" : "No such name"
      return near.length ? `${say}: ${JSON.stringify(asked)}. Try one of: ${near.join(", ")}` : nothing(asked)
    }
    const entry = found[0]!
    const key = ["describe", entry.name, entry.digest].join("\n")
    const from = start(key, "describe", options, entry.detail.length)
    let to = Math.min(entry.detail.length, from + DETAIL_CHARS)
    // Never between the halves of a surrogate pair.
    if (to < entry.detail.length && /[\uD800-\uDBFF]/.test(entry.detail[to - 1]!)) to--
    const body = entry.detail.slice(from, to)
    return to < entry.detail.length
      ? `${body}\n${next(key, "describe", entry.name, to, `${from + 1}–${to} of ${entry.detail.length} characters`)}`
      : body
  }

  return Object.freeze({ groups, help, search, describe })
}
