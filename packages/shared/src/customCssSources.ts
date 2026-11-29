// What an account's custom CSS loads from other sites (owner, 2026-11-29: "It's the user's custom
// CSS"). The client puts its `@import`s on the page as `<link>` elements, since a constructed
// stylesheet drops them; the server lets the page's policy load from the sites the text names,
// and from no others, so a remote image in a message stays blocked by the policy as well.

/** One `@import` of the stylesheet: its address and the conditions it's loaded under. */
export interface CustomCssImport {
  readonly url: string
  /** The media query list, empty for all media. */
  readonly media: string
  /** A `supports(…)` condition, or null. */
  readonly supports: string | null
}

export interface CustomCssParts {
  /** The leading `@import` rules, in order (later ones are invalid CSS and ignored, as browsers do). */
  readonly imports: ReadonlyArray<CustomCssImport>
  /** The text without its `@import` rules, for a constructed stylesheet. */
  readonly rules: string
  /** Every `url(…)` address in the rules (not the imports'). */
  readonly urls: ReadonlyArray<string>
}

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f"
const isNameChar = (c: string | undefined) => c !== undefined && (/[A-Za-z0-9_-]/.test(c) || c === "\\" || c > "\x7f")
const HEX = /[0-9A-Fa-f]/

/** A CSS escape at `i` (the backslash): the character it stands for and where it ends. */
const readEscape = (css: string, i: number): { readonly value: string; readonly end: number } => {
  let j = i + 1
  let hex = ""
  while (hex.length < 6 && j < css.length && HEX.test(css[j]!)) hex += css[j++]
  if (hex === "") return { value: css[j] ?? "", end: Math.min(j + 1, css.length) }
  if (isSpace(css[j])) j++
  const code = Number.parseInt(hex, 16)
  const value = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code)
  return { value, end: j }
}

const skipComment = (css: string, i: number) => {
  const end = css.indexOf("*/", i + 2)
  return end === -1 ? css.length : end + 2
}

/** A quoted string at `i` (its quote): its value and where it ends. */
const readString = (css: string, i: number): { readonly value: string; readonly end: number } => {
  const quote = css[i]
  let value = ""
  let j = i + 1
  while (j < css.length) {
    const c = css[j]!
    if (c === quote) return { value, end: j + 1 }
    if (c === "\n") return { value, end: j }
    if (c === "\\") {
      if (css[j + 1] === "\n") {
        j += 2
        continue
      }
      const escape = readEscape(css, j)
      value += escape.value
      j = escape.end
      continue
    }
    value += c
    j++
  }
  return { value, end: css.length }
}

/** A `url(…)` from just after its parenthesis: the address and where the token ends. */
const readUrl = (css: string, i: number): { readonly value: string; readonly end: number } => {
  let j = i
  while (isSpace(css[j])) j++
  if (css[j] === '"' || css[j] === "'") {
    const string = readString(css, j)
    const close = css.indexOf(")", string.end)
    return { value: string.value, end: close === -1 ? css.length : close + 1 }
  }
  let value = ""
  while (j < css.length && css[j] !== ")") {
    if (css[j] === "\\") {
      const escape = readEscape(css, j)
      value += escape.value
      j = escape.end
    } else value += css[j++]
  }
  return { value: value.trim(), end: Math.min(j + 1, css.length) }
}

const startsUrl = (css: string, i: number) => css.slice(i, i + 4).toLowerCase() === "url(" && !isNameChar(css[i - 1])

/** Where a statement's prelude ends: its `;` (or the end), or its `{` if it has a block. */
const preludeEnd = (css: string, i: number): { readonly end: number; readonly block: boolean } => {
  let depth = 0
  let j = i
  while (j < css.length) {
    const c = css[j]!
    if (c === "/" && css[j + 1] === "*") j = skipComment(css, j)
    else if (c === '"' || c === "'") j = readString(css, j).end
    else if (startsUrl(css, j)) j = readUrl(css, j + 4).end
    else if (depth === 0 && c === ";") return { end: j, block: false }
    else if (depth === 0 && c === "{") return { end: j, block: true }
    else {
      if (c === "(") depth++
      else if (c === ")") depth = Math.max(0, depth - 1)
      j++
    }
  }
  return { end: css.length, block: false }
}

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ")

/** An `@import` prelude (after the keyword): its address and conditions, or null if it names none. */
const readImport = (prelude: string): CustomCssImport | null => {
  let j = 0
  for (;;) {
    while (isSpace(prelude[j])) j++
    if (prelude[j] === "/" && prelude[j + 1] === "*") j = skipComment(prelude, j)
    else break
  }
  let address: { readonly value: string; readonly end: number }
  if (prelude[j] === '"' || prelude[j] === "'") address = readString(prelude, j)
  else if (startsUrl(prelude, j)) address = readUrl(prelude, j + 4)
  else return null
  if (address.value === "") return null
  let rest = stripComments(prelude.slice(address.end)).trim()
  // Cascade layers aren't kept: the imported sheet loads unlayered, before the account's own rules.
  const layer = /^layer(?:\s*\([^)]*\))?(?=\s|$|supports\b)/i.exec(rest)
  if (layer) rest = rest.slice(layer[0].length).trim()
  let supports: string | null = null
  if (/^supports\s*\(/i.test(rest)) {
    const open = rest.indexOf("(")
    let depth = 0
    let k = open
    for (; k < rest.length; k++) {
      if (rest[k] === "(") depth++
      else if (rest[k] === ")" && --depth === 0) break
    }
    supports = rest.slice(open + 1, k).trim()
    rest = rest.slice(k + 1).trim()
  }
  return { url: address.value, media: rest.replace(/\s+/g, " "), supports }
}

/** Splits custom CSS into its leading `@import`s and its rules, and lists the addresses it names. */
export const parseCustomCss = (css: string): CustomCssParts => {
  const imports: Array<CustomCssImport> = []
  const urls: Array<string> = []
  const removed: Array<readonly [number, number]> = []
  // `@import` counts only before every other rule but `@charset` and `@layer` statements.
  let importsOpen = true
  let depth = 0
  let i = 0
  while (i < css.length) {
    const c = css[i]!
    if (c === "/" && css[i + 1] === "*") {
      i = skipComment(css, i)
    } else if (c === '"' || c === "'") {
      if (depth === 0) importsOpen = false
      i = readString(css, i).end
    } else if (startsUrl(css, i)) {
      if (depth === 0) importsOpen = false
      const url = readUrl(css, i + 4)
      if (url.value !== "") urls.push(url.value)
      i = url.end
    } else if (c === "{") {
      importsOpen = false
      depth++
      i++
    } else if (c === "}") {
      depth = Math.max(0, depth - 1)
      i++
    } else if (c === "\\") {
      if (depth === 0) importsOpen = false
      i = readEscape(css, i).end
    } else if (c === "@" && depth === 0) {
      const name = /^@([A-Za-z-]+)/.exec(css.slice(i, i + 32))?.[1]?.toLowerCase() ?? ""
      const start = i + 1 + name.length
      if (importsOpen && (name === "import" || name === "charset" || name === "layer")) {
        const prelude = preludeEnd(css, start)
        if (prelude.block) {
          // A block (`@layer x { … }`): a rule, after which no import counts.
          importsOpen = false
          i = prelude.end
          continue
        }
        const end = Math.min(prelude.end + 1, css.length)
        if (name === "import") {
          const rule = readImport(css.slice(start, prelude.end))
          if (rule) imports.push(rule)
          removed.push([i, end])
        }
        i = end
      } else {
        importsOpen = false
        i = start
      }
    } else {
      if (depth === 0 && !isSpace(c)) importsOpen = false
      i++
    }
  }
  let rules = ""
  let from = 0
  for (const [start, end] of removed) {
    rules += css.slice(from, start)
    from = end
  }
  rules += css.slice(from)
  return { imports, rules, urls }
}

/** At most this many sites per directive are added to the page's policy. */
export const CUSTOM_CSS_SITES_MAX = 32

/** An origin a CSP source expression can name: https, a host name or IPv4 address, and a port. */
const ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)*[a-z0-9-]+(?::\d{1,5})?$/

/** The https origin of an absolute or scheme-relative address, as a policy names it, or null. */
export const httpsOrigin = (address: string): string | null => {
  const trimmed = address.trim()
  const absolute = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed
  if (!/^https:\/\//i.test(absolute)) return null
  try {
    const origin = new URL(absolute).origin
    return ORIGIN.test(origin) ? origin : null
  } catch {
    return null
  }
}

const origins = (addresses: ReadonlyArray<string>) => {
  const found = new Set<string>()
  for (const address of addresses) {
    const origin = httpsOrigin(address)
    if (origin !== null) found.add(origin)
    if (found.size === CUSTOM_CSS_SITES_MAX) break
  }
  return [...found]
}

/** The sites a page's policy adds for an account's custom CSS. */
export interface CustomCssSites {
  /** Stylesheets: the imports' sites. */
  readonly style: ReadonlyArray<string>
  /** Images and fonts: every site the text names. */
  readonly media: ReadonlyArray<string>
  /** Whether fonts load from any https site: an imported stylesheet names its own (a web font's). */
  readonly anyFont: boolean
}

export const NO_CUSTOM_CSS_SITES: CustomCssSites = { style: [], media: [], anyFont: false }

export const customCssSites = (css: string): CustomCssSites => {
  if (!/url\(|@import/i.test(css)) return NO_CUSTOM_CSS_SITES
  const parts = parseCustomCss(css)
  const style = origins(parts.imports.map((rule) => rule.url))
  return {
    style,
    media: origins([...parts.imports.map((rule) => rule.url), ...parts.urls]),
    anyFont: style.length > 0
  }
}
