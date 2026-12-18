import { proxyMediaUrl } from "./media.ts"
import { PENDING_MEDIA } from "./mediaQueue.ts"
import { savedMedia } from "./savedMedia.ts"
// The inline-HTML pipeline around rehype-raw (spec/HTML-MESSAGES.md §3.2), as rehype plugins for
// StMarkdown: mark Markdown's own elements, parse the raw HTML, prepare it, sanitize it with the
// registered schema, then finish what the five fixes need on the parsed elements only. Media
// from elsewhere is taken out, and a marker element tells the renderer to say so.
import rehypeRaw from "rehype-raw"
import rehypeSanitize from "rehype-sanitize"
import type { PositionedNode } from "../sourcePositions.ts"
import { sliceText } from "../sourcePositions.ts"
import { cleanPresentation, cleanStyle, renameClass, renameId } from "./css.ts"
import { effectiveClassifier, effectiveDocumentRenderer, effectiveSchema, htmlPartsRevision } from "./parts.ts"

interface Node extends PositionedNode {
  children?: Node[]
  data?: PositionedNode["data"] & { html?: boolean }
}

/**
 * The trusted attribute on Markdown's own elements, random per page load, so markup in a
 * message can't claim it. It's a hast property (`data-rp…` as an attribute) because
 * rehype-raw rebuilds every element from its attributes, and `data` doesn't survive it.
 */
const MARK = `dataRp${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => String.fromCharCode(97 + (byte % 26))).join("")}`

/** The element that tells the renderer media was left out (HtmlParts.tsx). */
export const MEDIA_MARKER = "rp-media-blocked"
/** The element a document block becomes (HtmlParts.tsx renders it with the frame renderer). */
export const FRAME_ELEMENT = "rp-frame"

const elements = (node: Node) => (node.children ?? []).filter((child) => child.type === "element")
const textOf = (node: Node): string =>
  node.type === "text" ? (node.value ?? "") : (node.children ?? []).map(textOf).join("")

/** Step 1, before rehype-raw: Markdown's elements get the mark. */
export function htmlMark() {
  return (tree: Node) => {
    const visit = (node: Node) => {
      if (node.type === "element") node.properties = { ...node.properties, [MARK]: "" }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree)
  }
}

type RawParse = ReturnType<typeof rehypeRaw>

/**
 * Step 1b, rehype-raw: the raw HTML parsed into the tree. A document its conversion can't take
 * (parse5 gives an SVG or MathML `<template>` no template contents, and the conversion reads
 * them) keeps its markup as text, as with HTML formatting off, instead of failing the message's
 * render and the chat view around it.
 */
export function htmlRaw() {
  const parse = rehypeRaw()
  return (tree: Parameters<RawParse>[0], file: Parameters<RawParse>[1]) => {
    try {
      return parse(tree, file)
    } catch {
      const visit = (node: Node) => {
        for (const child of node.children ?? [])
          if ((child.type as string) === "raw") child.type = "text"
          else visit(child)
      }
      visit(tree as unknown as Node)
      return tree
    }
  }
}

/**
 * Step 2, after rehype-raw: `<style>` goes (StMarkdown takes the CSS from the text, as ST does),
 * forms become `div`s (fix 2), and line breaks inside tags the schema doesn't know become `<br>`
 * before the tag goes and its text stays, as ST does (`<Status>` on its lines).
 */
export function htmlPrepare(_options: { parts: number }) {
  return (tree: Node, file: { value: unknown }) => {
    const source = String(file.value)
    const schema = effectiveSchema()?.schema(MARK)
    const known = new Set(schema?.tagNames ?? [])
    const stripped = new Set(schema?.strip ?? [])
    // The HTML parser can leave a position without its ends; the copy mapping needs both.
    const positions = (node: Node) => {
      const position = node.position as Partial<NonNullable<Node["position"]>> | undefined
      if (position && (position.start?.offset === undefined || position.end?.offset === undefined)) delete node.position
      for (const child of node.children ?? []) positions(child)
    }
    positions(tree)
    const visit = (node: Node) => {
      if (!node.children) return
      const children: Node[] = []
      for (const child of node.children) {
        if (child.type !== "element" || MARK in (child.properties ?? {})) {
          children.push(child)
          visit(child)
          continue
        }
        const name = child.tagName!.toLowerCase()
        if (name === "style") continue
        if (name === "form") child.tagName = "div"
        else if (!known.has(child.tagName!) && !stripped.has(name)) breakLines(child, source)
        children.push(child)
        visit(child)
      }
      node.children = children
    }
    visit(tree)
  }
}
function breakLines(node: Node, source: string) {
  const children = node.children ?? []
  node.children = children.flatMap((child, index): Node[] => {
    const value = child.value ?? ""
    if (child.type !== "text" || !value.includes("\n")) return [child]
    const parts: Node[] = []
    // Markdown's own line break is a `<br>` and then the newline: that newline is already a break.
    const after = children[index - 1]?.tagName === "br" && value.startsWith("\n")
    if (after) parts.push(sliceText(child, 0, 1, source) as Node)
    let from = after ? 1 : 0
    for (let at = value.indexOf("\n", from); at >= 0; at = value.indexOf("\n", from)) {
      if (at > from) parts.push(sliceText(child, from, at, source) as Node)
      const newline = sliceText(child, at, at + 1, source)
      parts.push({
        type: "element",
        tagName: "br",
        properties: {},
        children: [],
        ...(newline.position ? { position: newline.position } : {})
      })
      from = at + 1
    }
    if (from < value.length) parts.push(sliceText(child, from, value.length, source) as Node)
    return parts
  })
}

/** Step 3: the registered schema (schema.ts), one sanitizer per registry revision. */
let sanitizer: { revision: number; transform: (tree: Node) => Node } | null = null
export function htmlSanitize(_options: { parts: number }) {
  return (tree: Node) => {
    const revision = htmlPartsRevision()
    if (sanitizer?.revision !== revision) {
      const schema = effectiveSchema()?.schema(MARK)
      sanitizer = { revision, transform: rehypeSanitize(schema) as unknown as (tree: Node) => Node }
    }
    return sanitizer.transform(tree)
  }
}

/** DOMPurify's checks on attribute values (`_isValidAttribute`), for every attribute it doesn't trust by name. */
const URI_SAFE = new Set([
  "alt",
  "className",
  "htmlFor",
  "id",
  "label",
  "name",
  "pattern",
  "placeholder",
  "role",
  "summary",
  "title",
  "value",
  "style",
  "xmlns"
])
const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i
// DOMPurify's ATTR_WHITESPACE
const ATTR_WHITESPACE = /[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g

/**
 * An address as the browser's URL parser reads it: without the controls and spaces at its ends
 * and the tabs and line breaks inside, so `" #root"` and `"#ro\not"` are fragments too.
 */
export const urlAddress = (value: string) =>
  value.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
const DATA_URI_TAGS = new Set(["audio", "video", "img", "source", "image", "track"])

/** Attributes that name other elements by id, which follow the ids' prefix (fix 3). */
const ID_LISTS = [
  "htmlFor",
  "list",
  "headers",
  "ariaActiveDescendant",
  "ariaControls",
  "ariaDescribedBy",
  "ariaDetails",
  "ariaErrorMessage",
  "ariaFlowTo",
  "ariaLabelledBy",
  "ariaOwns"
]
/** SVG presentation attributes the browser reads as CSS values that can name a resource by url(). */
const PRESENTATION_URLS = [
  "fill",
  "stroke",
  "filter",
  "clipPath",
  "mask",
  "markerStart",
  "markerMid",
  "markerEnd",
  "cursor"
]
const REMOTE = /^\s*(?:https?:)?\/\//i
const MEDIA = new Set(["audio", "video", "source", "track"])

/**
 * Step 4, after sanitizing: Markdown's elements lose their mark, and a code block the classifier
 * calls a document becomes a frame; parsed elements get the custom- class prefix, the ids' prefix
 * and links to them, DOMPurify's value checks, and lose whatever would load from elsewhere.
 */
/** `saved` is the saved-media revision (savedMedia.ts): it re-keys the processor cache when a lookup answers. */
export function htmlFinish(options: { parts: number; block?: number; mediaScope?: string | null; saved?: number }) {
  return (tree: Node) => {
    const classifier = effectiveClassifier()
    const frames = classifier && effectiveDocumentRenderer() ? classifier : undefined
    let blocked = false
    let documents = 0
    const visit = (node: Node) => {
      if (!node.children) return
      const children: Node[] = []
      for (const child of node.children) {
        if (child.type !== "element") {
          children.push(child)
          continue
        }
        const properties = child.properties ?? {}
        if (MARK in properties) {
          delete properties[MARK]
          const code = child.tagName === "pre" ? elements(child).find((inner) => inner.tagName === "code") : undefined
          if (code && frames) {
            const text = textOf(code)
            const classes = (code.properties?.className as string[] | undefined) ?? []
            const language = classes.find((name) => name.startsWith("language-"))?.slice(9) ?? ""
            if (frames.isDocument(text, language)) {
              children.push({
                type: "element",
                tagName: FRAME_ELEMENT,
                properties: {
                  source: text,
                  index: documents++,
                  ...(options.block === undefined ? {} : { block: options.block })
                },
                children: [],
                ...(child.position ? { position: child.position } : {})
              })
              continue
            }
          }
        } else {
          const name = child.tagName!.toLowerCase()
          // Audio plays with consent, or when every file it names is saved (savedMedia.ts). Video
          // plays only from saved files: the proxy never serves video, so consent alone doesn't
          // show it. Its poster is an image and follows the image rules.
          const player = name === "audio" || name === "source" || name === "video"
          const sources = player
            ? [child, ...elements(child).filter((inner) => inner.tagName?.toLowerCase() === "source")]
                .map((inner) => String(inner.properties?.src ?? ""))
                .filter(Boolean)
            : []
          const saved = player && sources.every((src) => savedMedia.answer(src).kind !== "missing")
          const shown = name === "video" ? saved && sources.length > 0 : options.mediaScope || saved
          if (MEDIA.has(name) && !(player && shown)) {
            blocked ||= ["src", "srcSet", "poster"].some((key) => REMOTE.test(String(properties[key] ?? "")))
            blocked ||= elements(child).some((inner) => REMOTE.test(String(inner.properties?.src ?? "")))
            continue
          }
          blocked = finishParsed(child, name, options.mediaScope) || blocked
        }
        // Markdown images use the same consent and route as parsed HTML images.
        if (child.tagName === "img" && child.data?.html !== true) {
          const src = String(properties.src ?? "")
          if (REMOTE.test(src)) {
            const proxy = proxyMediaUrl(src, options.mediaScope)
            if (proxy) properties.src = proxy
            else blocked = true
          }
        }
        children.push(child)
        visit(child)
      }
      node.children = children
    }
    visit(tree)
    if (blocked) tree.children = [...(tree.children ?? []), { type: "element", tagName: MEDIA_MARKER, children: [] }]
  }
}

/** One parsed element's attributes; true when something from another site was taken out. */
function finishParsed(node: Node, name: string, mediaScope?: string | null): boolean {
  const properties = node.properties ?? {}
  let blocked = false
  node.data = { ...node.data, html: true }
  for (const [key, value] of Object.entries(properties)) {
    if (URI_SAFE.has(key) || /^(?:data|aria)[A-Z]/.test(key) || typeof value === "boolean" || typeof value === "number")
      continue
    const text = (Array.isArray(value) ? value.join(" ") : String(value)).replace(ATTR_WHITESPACE, "")
    const dataUri =
      ["src", "xLinkHref", "href", "srcSet"].includes(key) && text.startsWith("data:") && DATA_URI_TAGS.has(name)
    if (!ALLOWED_URI.test(text) && !dataUri) delete properties[key]
  }
  if (Array.isArray(properties.className))
    properties.className = properties.className.map((c) => renameClass(String(c)))
  for (const key of ["id", "name"])
    if (typeof properties[key] === "string" && properties[key] !== "") properties[key] = renameId(properties[key])
  for (const key of ID_LISTS) {
    const value = properties[key]
    if (Array.isArray(value)) properties[key] = value.map((id) => renameId(String(id)))
    else if (typeof value === "string" && value !== "") properties[key] = value.split(/\s+/).map(renameId).join(" ")
  }
  delete properties.form
  for (const key of ["href", "xLinkHref", "useMap"]) {
    const value = properties[key]
    const address = typeof value === "string" ? urlAddress(value) : ""
    if (address.startsWith("#") && address.length > 1) properties[key] = `#${renameId(address.slice(1))}`
  }
  // The browser reads these as CSS: the stylesheet's value policy, url() only to the message's own
  // elements. A value the policy refuses goes.
  for (const key of PRESENTATION_URLS) {
    const value = properties[key]
    if (value === undefined) continue
    const cleaned = typeof value === "string" ? cleanPresentation(value) : null
    if (cleaned === null) delete properties[key]
    else properties[key] = cleaned
  }
  if (typeof properties.style === "string") {
    const cleaned = cleanStyle(properties.style, mediaScope)
    blocked ||= cleaned.blocked
    // An object, not text: the renderer hands it to React as it is, and React sets each
    // property on its own, so nothing reads the style's text again.
    if (cleaned.style) properties.style = cleaned.style as unknown as string
    else delete properties.style
  }
  // Images: `data:` loads (it makes no request); harden captions the rest as blocked.
  if (name === "img") {
    const original = String(properties.src ?? "")
    const proxy = proxyMediaUrl(original, mediaScope)
    if (proxy) properties.src = proxy
    else blocked ||= REMOTE.test(original)
    const set = properties.srcSet
    const entries = Array.isArray(set) ? set.map(String) : typeof set === "string" ? set.split(",") : []
    if (entries.some((entry) => !entry.trim().startsWith("data:"))) {
      const rewritten = entries.map((entry) => {
        const match = /^(\S+)(\s+(?:\d+w|[\d.]+x))?$/.exec(entry.trim())
        const proxy = match ? proxyMediaUrl(match[1]!, mediaScope) : null
        return proxy ? `${proxy}${match?.[2] ?? ""}` : null
      })
      // A placeholder (a saved-media lookup not answered yet) is a data URI, whose comma a
      // srcset can't hold: the image waits as a placeholder until every candidate is known.
      if (rewritten.some((entry) => entry?.startsWith(PENDING_MEDIA))) {
        delete properties.srcSet
        properties.src = PENDING_MEDIA
      } else if (rewritten.length && rewritten.every((entry) => entry !== null)) {
        properties.srcSet = rewritten.join(", ")
        if (!properties.src) properties.src = rewritten[0]!.split(/\s/)[0]
      } else {
        blocked ||= entries.some((entry) => REMOTE.test(entry))
        delete properties.srcSet
      }
    }
  }

  if (name === "audio" || name === "source" || name === "video") {
    if (properties.src !== undefined) {
      const proxy = proxyMediaUrl(String(properties.src), mediaScope)
      if (proxy) properties.src = proxy
      else delete properties.src
    }
    delete properties.srcSet
    if (name !== "source") {
      delete properties.autoPlay
      properties.controls = true
      properties.preload = name === "video" ? "metadata" : "none"
    }
    if (name === "video" && typeof properties.poster === "string" && !properties.poster.startsWith("data:")) {
      const proxy = proxyMediaUrl(properties.poster, mediaScope)
      if (proxy) properties.poster = proxy
      else {
        blocked ||= REMOTE.test(properties.poster)
        delete properties.poster
      }
    }
  }
  if (name === "image" || name === "feimage") {
    for (const key of ["href", "xLinkHref"]) {
      const value = String(properties[key] ?? "")
      if (value && !value.startsWith("#") && !value.startsWith("data:")) {
        const proxy = proxyMediaUrl(value, mediaScope)
        if (proxy) properties[key] = proxy
        else {
          blocked ||= REMOTE.test(value)
          delete properties[key]
        }
      }
    }
  }
  if (name === "input" && typeof properties.src === "string" && !properties.src.startsWith("data:")) {
    const proxy = proxyMediaUrl(properties.src, mediaScope)
    if (proxy) properties.src = proxy
    else {
      blocked ||= REMOTE.test(properties.src)
      delete properties.src
    }
  }
  if (typeof properties.background === "string") {
    const proxy = proxyMediaUrl(properties.background, mediaScope)
    if (proxy) properties.background = proxy
    else {
      blocked ||= REMOTE.test(properties.background)
      delete properties.background
    }
  }
  return blocked
}
