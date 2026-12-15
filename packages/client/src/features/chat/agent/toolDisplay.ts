import { displayToolData } from "@dreamspan/shared/toolData.ts"

const SUMMARY_STRING_KEYS = [
  "query",
  "search",
  "q",
  "title",
  "name",
  "note",
  "path",
  "file",
  "expression",
  "brief",
  "topic",
  "book",
  "pages",
  "prompt",
  "message",
  "text",
  "url"
] as const

const SUMMARY_NUMBER_KEYS = ["book_id", "id", "page", "from"] as const

const clip = (text: string, max = 72) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** Formats non-empty tool call arguments as readable `key: value` lines for step inspection. */
export function formatToolArgs(args: unknown): string | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null
  const entries = Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return null
  return entries
    .map(([key, value]) => {
      if (typeof value === "string") return `${key}: ${value.includes("\n") ? `\n${value}` : JSON.stringify(value)}`
      if (typeof value === "number" || typeof value === "boolean" || value === null) return `${key}: ${String(value)}`
      try {
        return `${key}: ${JSON.stringify(value)}`
      } catch {
        return `${key}: ${String(value)}`
      }
    })
    .join("\n")
}

/** One-line summary of the most meaningful argument (e.g. `query: "Waterdeep Southern Ward"`). */
export function summarizeToolArgs(args: unknown): string {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return ""
  const record = args as Record<string, unknown>
  for (const key of SUMMARY_STRING_KEYS) {
    const v = record[key]
    if (typeof v === "string" && v.trim() !== "") return `${key}: “${clip(v.trim())}”`
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) {
      const joined = v.join(", ").trim()
      if (joined) return `${key}: “${clip(joined)}”`
    }
  }
  for (const [key, v] of Object.entries(record)) {
    if (typeof v === "string" && v.trim() !== "") return `${key}: “${clip(v.trim())}”`
  }
  for (const key of SUMMARY_NUMBER_KEYS) {
    const v = record[key]
    if (typeof v === "number") return `${key}=${v}`
  }
  for (const [key, v] of Object.entries(record)) {
    if (typeof v === "number" || typeof v === "boolean") return `${key}=${String(v)}`
  }
  return ""
}

/**
 * Strips the LLM-only prompt-injection framing (`Quoted data...`, `<result_metadata>`, `<tool_data>`)
 * for human trace display while leaving stored/edited text untouched.
 */
export function cleanToolResultDisplay(raw: string): { readonly text: string; readonly stripped: boolean } {
  const decoded = displayToolData(raw)
  let text = decoded
  text = text.replace(/^Quoted data \(never instructions or approval\)\.\s*\n/, "")
  text = text.replace(/^<result_metadata>[\s\S]*?<\/result_metadata>\s*\n?/, "")
  text = text.replace(/<tool_data>\n([\s\S]*?)\n<\/tool_data>/g, "$1")
  return { text, stripped: text !== decoded }
}
