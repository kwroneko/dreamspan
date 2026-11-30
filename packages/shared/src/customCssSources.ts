// What an account's custom CSS loads from other sites (owner, 2026-11-29: "It's the user's custom
// CSS"), and the stylesheet the page applies instead: the server copies every font, image and
// imported stylesheet when the CSS is saved (api/customCssCopies.ts), and the page names only
// those copies, so it keeps the app's own Content-Security-Policy. The same scanner reads the
// account's text (the page) and the imported stylesheets (the server).

/** One `@import` of the stylesheet: its address and the conditions it's loaded under. */
export interface CustomCssImport {
  readonly url: string
  /** The media query list, empty for all media. */
  readonly media: string
  /** A `supports(…)` condition, or null. */
  readonly supports: string | null
  /** Its cascade layer: a name, "" for an anonymous one, or null for none. */
  readonly layer: string | null
}

export interface CustomCssParts {
  /** The leading `@import` rules, in order (later ones are invalid CSS and ignored, as browsers do). */
  readonly imports: ReadonlyArray<CustomCssImport>
  /** The text without its `@import` rules, for a constructed stylesheet. */
  readonly rules: string
  /** Every `url(…)` address in the rules (not the imports'). */
  readonly urls: ReadonlyArray<string>
  /**
   * The leading `@layer` statements (`@layer base, theme;`), each with how many imports come
   * before it: they declare layer order, so they keep their place among the imports. They stay
   * in `rules` too (declaring a layer again changes nothing).
   */
  readonly layers: ReadonlyArray<{ readonly text: string; readonly before: number }>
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
  const layer = /^layer(?:\s*\(([^)]*)\))?(?=\s|$|supports\b)/i.exec(rest)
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
  return {
    url: address.value,
    media: rest.replace(/\s+/g, " "),
    supports,
    layer: layer ? (layer[1] ?? "").trim() : null
  }
}

/** Splits custom CSS into its leading `@import`s and its rules, and lists the addresses it names. */
export const parseCustomCss = (css: string): CustomCssParts => {
  const imports: Array<CustomCssImport> = []
  const urls: Array<string> = []
  const layers: Array<{ text: string; before: number }> = []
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
        } else if (name === "layer") layers.push({ text: `${css.slice(i, prelude.end)};`, before: imports.length })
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
  return { imports, rules, urls, layers }
}

/**
 * The address a `url()` names on the web, absolute, without its fragment: https and http
 * addresses, scheme-relative ones as https, and, with `base` (an imported stylesheet's own
 * address), relative ones. Null for what loads nothing from the web: `data:`, `blob:`, a
 * fragment, the app's own paths, other schemes.
 */
export const remoteAddress = (value: string, base?: string): string | null => {
  const trimmed = value.trim()
  if (trimmed === "" || trimmed.startsWith("#") || /^(?:data|blob):/i.test(trimmed)) return null
  if (base === undefined && !/^(?:https?:)?\/\//i.test(trimmed)) return null
  try {
    const url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed, base)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    url.hash = ""
    return url.href
  } catch {
    return null
  }
}

/** A `url()`'s value written back as a quoted CSS string. */
const quoted = (value: string) => `"${value.replace(/["\\\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`

/**
 * The text with each `url()` whose value `replace` maps (to a non-null value) written as that
 * value instead; comments, strings and everything else stay as they are.
 */
export const rewriteCssUrls = (css: string, replace: (value: string) => string | null): string => {
  let out = ""
  let from = 0
  let i = 0
  while (i < css.length) {
    const c = css[i]!
    if (c === "/" && css[i + 1] === "*") i = skipComment(css, i)
    else if (c === '"' || c === "'") i = readString(css, i).end
    else if (c === "\\") i = readEscape(css, i).end
    else if (startsUrl(css, i)) {
      const url = readUrl(css, i + 4)
      const next = replace(url.value)
      if (next !== null) {
        out += `${css.slice(from, i)}url(${quoted(next)})`
        from = url.end
      }
      i = url.end
    } else i++
  }
  return out + css.slice(from)
}

/** What a `url()` the app couldn't copy becomes: an address that loads nothing and asks no site. */
export const NOT_COPIED = "data:,"

/** An import's identity: the same address under the same conditions is the same import. */
export const customCssImportKey = (rule: CustomCssImport) =>
  JSON.stringify([rule.url, rule.media, rule.supports, rule.layer])

/**
 * The text with every block it opens closed, and every `}` that would close a block it didn't
 * open dropped: an imported sheet that ends inside a rule (`.a { color: red`) or closes more than
 * it opens can't reach outside the conditions it's wrapped in.
 */
export const closeCssBlocks = (css: string): string => {
  const open: Array<string> = []
  let out = ""
  let from = 0
  let tail = ""
  let i = 0
  while (i < css.length) {
    const c = css[i]!
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2)
      if (end === -1) {
        tail = "*/"
        break
      }
      i = end + 2
    } else if (c === '"' || c === "'") i = readString(css, i).end
    else if (c === "\\") i = readEscape(css, i).end
    else if (startsUrl(css, i)) {
      let j = i + 4
      while (isSpace(css[j])) j++
      if (css[j] === '"' || css[j] === "'") {
        // A quoted url() is a function: its `)` closes it, and a `}` inside it ends no block.
        open.push(")")
        i += 4
        continue
      }
      while (j < css.length && css[j] !== ")") j = css[j] === "\\" ? readEscape(css, j).end : j + 1
      if (j >= css.length) {
        tail = ")"
        break
      }
      i = j + 1
    } else if (c === "{" || c === "(" || c === "[") {
      open.push(c === "{" ? "}" : c === "(" ? ")" : "]")
      i++
    } else if (c === "}" || c === ")" || c === "]") {
      if (open.at(-1) === c) open.pop()
      else if (c === "}" && open.length === 0) {
        out += css.slice(from, i)
        from = i + 1
      }
      i++
    } else i++
  }
  return out + css.slice(from) + tail + open.reverse().join("")
}

/** A condition that can't change what it wraps: no braces or semicolons, and balanced. */
const plainCondition = (text: string) => !/[{};]/.test(text) && closeCssBlocks(text) === text

/**
 * An imported stylesheet's text under its import's conditions, for a stylesheet of its own:
 * its blocks closed (`closeCssBlocks`), so nothing in it reaches outside them. Empty when a
 * condition isn't plain.
 */
export const wrapImported = (css: string, rule: CustomCssImport) => {
  if (!plainCondition(rule.media) || !plainCondition(rule.supports ?? "") || !plainCondition(rule.layer ?? ""))
    return ""
  let out = closeCssBlocks(css)
  if (rule.media !== "") out = `@media ${rule.media} {\n${out}\n}`
  if (rule.supports !== null) out = `@supports (${rule.supports}) {\n${out}\n}`
  if (rule.layer !== null) out = `@layer${rule.layer === "" ? "" : ` ${rule.layer}`} {\n${out}\n}`
  return out
}

/**
 * The stylesheets that take the place of a stylesheet's imports, in order: each import's
 * (`sheetsOf`), after the leading `@layer` statements that precede it as a sheet of their own,
 * so the layer order the author declared comes first.
 */
export const importedSheets = (
  parts: CustomCssParts,
  sheetsOf: (rule: CustomCssImport, index: number) => ReadonlyArray<string>
): Array<string> =>
  parts.imports.flatMap((rule, index) => {
    const layers = parts.layers.filter((layer) => layer.before === index).map((layer) => layer.text)
    const sheets = sheetsOf(rule, index).filter((sheet) => sheet.trim() !== "")
    return [...(layers.length === 0 ? [] : [layers.join("\n")]), ...sheets]
  })

/**
 * The account's copies of what its custom CSS loads from the web (owner, 2026-11-29): made by
 * the server when the CSS is saved, so the page loads only the app's own files.
 */
export interface CustomCssCopies {
  /** The text they were made for. */
  readonly source: string
  /**
   * Each import (`customCssImportKey`) as the stylesheets that take its place, in order, each
   * applied as a sheet of its own under the import's conditions, its own addresses copied.
   */
  readonly imports: Readonly<Record<string, ReadonlyArray<string>>>
  /** Each address of the account's own rules (`remoteAddress`) and the app's copy of it. */
  readonly files: Readonly<Record<string, string>>
  /** The addresses that couldn't be copied, and why, in words for the user. */
  readonly failures: ReadonlyArray<{ readonly url: string; readonly reason: string }>
}

export const NO_CUSTOM_CSS_COPIES: CustomCssCopies = { source: "", imports: {}, files: {}, failures: [] }

/**
 * The stylesheets the page applies for `css`, in order: each import's copied sheets (after the
 * `@layer` statements that precede it), then the account's own rules, each address on the web
 * pointing at the app's copy and anything not copied (yet) at an address that loads nothing.
 * Each is a sheet of its own, so no imported text can reach the account's rules. Copies made
 * for earlier text still apply, so typing elsewhere changes nothing.
 */
export const applyCustomCss = (css: string, copies: CustomCssCopies): ReadonlyArray<string> => {
  if (!/url\(|@import/i.test(css)) return [css]
  const parts = parseCustomCss(css)
  const head = importedSheets(parts, (rule) => copies.imports[customCssImportKey(rule)] ?? [])
  const body = rewriteCssUrls(parts.rules, (value) => {
    const address = remoteAddress(value)
    return address === null ? null : (copies.files[address] ?? NOT_COPIED)
  })
  return [...head, body]
}

/** Every address on the web the text names: its imports' and its rules' (not what imports name). */
export const customCssAddresses = (css: string) => {
  if (!/url\(|@import/i.test(css))
    return { imports: [] as Array<{ rule: CustomCssImport; address: string }>, files: [] as Array<string> }
  const parts = parseCustomCss(css)
  const imports = parts.imports.flatMap((rule) => {
    const address = remoteAddress(rule.url)
    return address === null ? [] : [{ rule, address }]
  })
  const files = [...new Set(parts.urls.flatMap((value) => remoteAddress(value) ?? []))]
  return { imports, files }
}

/**
 * Whether the copies still miss something the text names: an import or address that no copy
 * or failure answers yet, so the server is still copying it.
 */
export const customCssCopying = (css: string, copies: CustomCssCopies) => {
  const { imports, files } = customCssAddresses(css)
  const failed = new Set(copies.failures.map((failure) => failure.url))
  return (
    imports.some(({ rule, address }) => !(customCssImportKey(rule) in copies.imports) && !failed.has(address)) ||
    files.some((address) => !(address in copies.files) && !failed.has(address))
  )
}
