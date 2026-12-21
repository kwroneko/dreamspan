// Where an MCP call's result came from (spec/WORKSHOP-PARITY.md F4), read from the step the app
// already has: the address the call was given, the page a browser server says it is on, linked and
// embedded resources, else the addresses a search result lists. Nothing is fetched, and the words
// are the server's: a source is a link to follow, never proof the reply is right.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { cleanToolResultDisplay } from "../chat/agent/toolDisplay.ts"

export interface StepSource {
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

export const stepSources = (step: ToolStep): ReadonlyArray<StepSource> => {
  if (step.effectClass !== "mcp" || step.status !== "done" || !step.result) return []
  const found = new Map<string, StepSource>()
  const add = (value: unknown, title?: unknown) => {
    const url = linkable(value)
    if (!url) return
    const known = found.get(url.href)
    const name = plain(title)
    if (known ? !name || known.title !== plain(untitled(url)) : found.size >= MAX_SOURCES) return
    found.set(url.href, { url: url.href, host: url.host, title: name || plain(untitled(url)) })
  }
  const text = cleanToolResultDisplay(step.result).text.slice(0, SCAN_CHARS)
  const args = record(step.args)
  for (const key of ["url", "uri", "urls"]) for (const value of [args?.[key]].flat()) add(value)
  const asked = found.size > 0
  // Playwright MCP's own heading, in a result it laid out. Only the first: the page's text follows.
  const page =
    text.startsWith("### ") && /^### Page\r?\n- Page URL: (\S+)(?:\r?\n- Page Title: ([^\r\n]*))?/m.exec(text)
  if (page) add(page[1], page[2])
  // Linked and embedded resources, one JSON line each (server agent/tools/mcp.ts `resultOf`). Not
  // for a call given an address: there such a line may be the page's own text, posing as a source.
  for (const line of asked ? [] : text.split("\n")) {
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
      const named = /^\s*(?:[-*]|\d+[.)])?\s*\**(title|url|link|source)\**:\**\s*(.+?)\s*$/i.exec(line)
      if (named?.[1]!.toLowerCase() === "title") title = named[2]!
      else if (named) {
        add(named[2]!.replace(/^<|>$/g, ""), title)
        title = ""
      }
      for (const link of line.matchAll(/\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]{1,2048})\)/gi)) add(link[2], link[1])
    }
  }
  return [...found.values()]
}

const untitled = (url: URL) => `${url.host}${url.pathname === "/" ? "" : url.pathname}${url.search}`
