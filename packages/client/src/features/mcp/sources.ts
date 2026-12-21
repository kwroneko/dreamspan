// Only call arguments establish which address was requested. All links found in the result,
// including apparent resource metadata and browser headings, are unverified.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { decodeToolData } from "@dreamspan/shared/toolData.ts"

export interface StepSource {
  readonly origin: "argument" | "result"
  readonly url: string
  readonly host: string
  /** The page's title as the server gave it, else the address without its scheme. */
  readonly title: string
}

type ToolStep = Extract<RolloutStep, { kind: "tool" }>

const MAX_SOURCES = 10
/** Titles and addresses come first in a result; a longer one's tail isn't searched. */
const SCAN_CHARS = 256 * 1024
const MAX_URL = 2048
const MAX_TITLE = 100

/** A web address safe to link: http(s), with no name or password in it. */
const linkable = (value: unknown): URL | null => {
  if (typeof value !== "string" || value.length > MAX_URL || !/^https?:\/\//i.test(value)) return null
  try {
    const url = new URL(value)
    return url.username === "" && url.password === "" ? url : null
  } catch {
    return null
  }
}

/** A server's words on one line, without the characters that hide or reorder text. */
const plain = (text: unknown) => {
  if (typeof text !== "string") return ""
  const line = text
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
  const chars = Array.from(line)
  return chars.length > MAX_TITLE ? `${chars.slice(0, MAX_TITLE - 1).join("")}…` : line
}

const record = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// Bound the scan before decoding. A truncated envelope still has a useful beginning.
const resultText = (raw: string) => {
  const text = raw.slice(0, SCAN_CHARS)
  const open = "<tool_data>\n"
  const start = text.indexOf(open)
  if (start < 0) return text
  const end = text.indexOf("\n</tool_data>", start + open.length)
  return decodeToolData(text.slice(start + open.length, end < 0 ? undefined : end))
}

// Consume each prefix once. In particular, never backtrack through whitespace or emphasis
// looking for a label in a long, untrusted line.
const labelled = (line: string) => {
  const trimmed = line.trim()
  const colon = trimmed.indexOf(":")
  if (colon < 0 || colon > 64) return null
  const label = trimmed.slice(0, colon).replace(/^(?:[-*]|\d+[.)])/, "").trimStart().replace(/^\*+|\*+$/g, "")
  if (!/^(title|url|link|source)$/i.test(label)) return null
  return { label: label.toLowerCase(), value: trimmed.slice(colon + 1).replace(/^\*+/, "").trimStart() }
}

export const stepSources = (step: ToolStep): ReadonlyArray<StepSource> => {
  if (step.effectClass !== "mcp" || step.status !== "done" || !step.result) return []
  const found = new Map<string, StepSource>()
  let origin: StepSource["origin"] = "argument"
  const add = (value: unknown, title?: unknown) => {
    const url = linkable(value)
    if (!url) return
    const known = found.get(url.href)
    const name = plain(title)
    if (known ? !name || known.title !== plain(untitled(url)) : found.size >= MAX_SOURCES) return
    found.set(url.href, { origin, url: url.href, host: url.host, title: name || plain(untitled(url)) })
  }
  const args = record(step.args)
  for (const key of ["url", "uri", "urls"]) for (const value of [args?.[key]].flat()) add(value)
  if (found.size > 0) return [...found.values()]
  origin = "result"
  const text = resultText(step.result)
  // Playwright MCP's own heading, in a result it laid out. Only the first: the page's text follows.
  const page =
    text.startsWith("### ") && /^### Page\r?\n- Page URL: (\S+)(?:\r?\n- Page Title: ([^\r\n]*))?/m.exec(text)
  if (page) add(page[1], page[2])
  // Linked and embedded resources, one JSON line each (server agent/tools/mcp.ts `resultOf`).
  for (const line of text.split("\n")) {
    if (!line.startsWith('{"uri":')) continue
    const resource = record(parsed(line))
    add(resource?.uri, resource?.title ?? resource?.name)
  }
  // A page or resource names its own source; its other links are only what it links to.
  if (found.size > 0) return [...found.values()]

  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || found.size >= MAX_SOURCES) return
    if (Array.isArray(value)) return value.forEach((item) => walk(item, depth + 1))
    const fields = record(value)
    if (!fields) return
    add(fields.url ?? fields.link ?? fields.href, fields.title ?? fields.name)
    for (const nested of Object.values(fields)) walk(nested, depth + 1)
  }
  const json = parsed(text)
  if (json !== undefined) walk(json, 0)
  else {
    let title = ""
    for (const line of text.split("\n")) {
      const named = labelled(line)
      if (named?.label === "title") title = named.value
      else if (named) {
        add(named.value.replace(/^<|>$/g, ""), title)
        title = ""
      }
      for (const link of line.matchAll(/\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]{1,2048})\)/gi)) add(link[2], link[1])
    }
  }
  return [...found.values()]
}

const untitled = (url: URL) => `${url.host}${url.pathname === "/" ? "" : url.pathname}${url.search}`
