// The agent's lorebook lookup (spec/AGENTIC.md §4.5): the entries of the lorebooks this reply's
// context was assembled with, by title, batch of titles, keyword search, or compact title index.
// Output is budgeted so broad searches return excerpts instead of flooding the rollout transcript.
import { Type } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { parallelRead, type RolloutTool } from "../tools.ts"
import { safely } from "./history.ts"

/** Query results exceeding this char cap switch to compact title + excerpt lines so rollouts stay lean. */
export const LORE_QUERY_CAP_CHARS = 8_000
/** Total cap for explicit full-entry reads (`entry` / `entries`). */
const LORE_ENTRY_CAP_CHARS = 16_000

const approxTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4))

const formatFull = (e: {
  readonly title: string
  readonly uid: number
  readonly book: string
  readonly keys: ReadonlyArray<string>
  readonly content: string
}) =>
  `“${e.title || `Entry ${e.uid}`}” (${e.book || "Lorebook"}${e.keys.length ? `; keys: ${e.keys.join(", ")}` : ""}):\n${e.content}`

const excerptFor = (content: string, words: ReadonlyArray<string>, size = 200): string => {
  const flat = content.replace(/\s+/g, " ").trim()
  if (flat.length <= size) return flat
  const lower = flat.toLowerCase()
  const hit = words.map((w) => lower.indexOf(w)).find((i) => i >= 0) ?? 0
  const start = Math.max(0, Math.min(hit - Math.floor(size / 3), flat.length - size))
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + size)}${start + size < flat.length ? "…" : ""}`
}

const formatIndexLine = (
  e: {
    readonly title: string
    readonly uid: number
    readonly book: string
    readonly keys: ReadonlyArray<string>
    readonly content: string
  },
  words?: ReadonlyArray<string>
) => {
  const head = `“${e.title || `Entry ${e.uid}`}” (${e.book || "Lorebook"}${e.keys.length ? `; keys: ${e.keys.slice(0, 6).join(", ")}` : ""}; ~${approxTokens(e.content)} tok)`
  return words ? `${head}: ${excerptFor(e.content, words)}` : head
}

export const lookupLore: RolloutTool<{
  readonly query?: string
  readonly entry?: string
  readonly entries?: ReadonlyArray<string>
  readonly list?: boolean
  readonly limit?: number
}> = {
  source: import.meta.url,
  id: "lookup_lore",
  label: "Looked up the lore",
  explanation: "Look up lorebook entries",
  effect: "read",
  [parallelRead]: true,
  description:
    "Search lorebooks by `query`, list titles (`list: true`), or read full text via `entry` / `entries`. Broad searches return compact excerpts when large.",
  parameters: Type.Object({
    query: Type.Optional(Type.String({ description: "Words that must all appear (case-insensitive)." })),
    entry: Type.Optional(Type.String({ description: "Single entry title or uid to read in full." })),
    entries: Type.Optional(
      Type.Array(Type.String(), { description: "Batch of entry titles/uids to read in one call (max 10)." })
    ),
    list: Type.Optional(Type.Boolean({ description: "List entry titles, keys, and sizes without bodies." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Max hits (5 search, 30 list)." }))
  }),
  summarize: ({ query, entry, entries, list }) =>
    entry ?? (entries?.length ? entries.join(", ") : (query ?? (list ? "titles" : ""))),
  execute: (context, { query, entry, entries: requestedEntries, list, limit }) =>
    safely(
      "lookup_lore",
      Effect.gen(function* () {
        const cleanQuery = query?.trim() || null
        const cleanEntry = entry?.trim() || null
        const cleanBatch = (requestedEntries ?? [])
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .slice(0, 10)
        const isExplicitRead = cleanEntry !== null || cleanBatch.length > 0
        if (!cleanQuery && !isExplicitRead && list !== true)
          return { text: "Pass `query`, `entry`, `entries`, or `list: true`.", isError: true }

        const effectiveLimit =
          list === true && !isExplicitRead && !cleanQuery
            ? Math.min(limit ?? 30, 50)
            : isExplicitRead
              ? Math.max(cleanBatch.length + (cleanEntry ? 1 : 0), 10)
              : Math.min(limit ?? 5, 10)

        const { books, total, entries } = yield* context.reader.LookupLore({
          userId: context.userId,
          rolloutId: context.rolloutId,
          query: isExplicitRead ? null : cleanQuery,
          entry: cleanEntry,
          ...(cleanBatch.length > 0 ? { entries: cleanBatch } : {}),
          ...(list === true ? { list: true } : {}),
          limit: effectiveLimit
        })
        if (books === 0) return { text: "This story has no lorebooks." }
        if (entries.length === 0) {
          const what = cleanEntry ?? (cleanBatch.length ? cleanBatch.join(", ") : (cleanQuery ?? "any"))
          return { text: `No lorebook entry matches “${what}”.` }
        }

        // Compact title index mode (`list: true` without explicit entry fetch).
        if (list === true && !isExplicitRead) {
          const lines = entries.map((e) => formatIndexLine(e))
          const tail =
            total > entries.length
              ? `\n[Showing ${entries.length} of ${total} entries; pass \`query\` to filter or \`entries: [...]\` to read specific titles.]`
              : "\n[Pass `entries: [...]` to read specific titles in full.]"
          return { text: `${lines.join("\n")}${tail}` }
        }

        // Explicit full-entry read (`entry` or `entries`), capped at LORE_ENTRY_CAP_CHARS.
        if (isExplicitRead) {
          const out: Array<string> = []
          let used = 0
          const omitted: Array<string> = []
          for (const e of entries) {
            const formatted = formatFull(e)
            if (out.length === 0 && formatted.length > LORE_ENTRY_CAP_CHARS) {
              out.push(
                `${formatted.slice(0, LORE_ENTRY_CAP_CHARS)}\n[Truncated at ${LORE_ENTRY_CAP_CHARS} chars; full entry is ~${approxTokens(e.content)} tok.]`
              )
              used = LORE_ENTRY_CAP_CHARS
              continue
            }
            if (used + formatted.length > LORE_ENTRY_CAP_CHARS) {
              omitted.push(e.title || `Entry ${e.uid}`)
              continue
            }
            out.push(formatted)
            used += formatted.length
          }
          const suffix =
            omitted.length > 0
              ? `\n\n[Omitted ${omitted.length} entry/entries due to ${LORE_ENTRY_CAP_CHARS}-char cap: ${omitted.join(", ")}. Fetch separately if needed.]`
              : ""
          return { text: `${out.join("\n\n")}${suffix}` }
        }

        // Keyword search (`query`): return full entries when total fits in LORE_QUERY_CAP_CHARS;
        // otherwise return compact excerpts so a broad search never floods the rollout transcript.
        const full = entries.map(formatFull).join("\n\n")
        if (full.length <= LORE_QUERY_CAP_CHARS) return { text: full }

        const words = (cleanQuery ?? "")
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length > 0)
        const lines = entries.map((e) => formatIndexLine(e, words))
        const totalToks = entries.reduce((sum, e) => sum + approxTokens(e.content), 0)
        return {
          text:
            `${lines.join("\n")}\n` +
            `[Showing excerpts for ${entries.length}${total > entries.length ? ` of ${total}` : ""} matches (~${totalToks} tok full). Call lookup_lore with \`entries: ["Title", ...]\` for only the entries you need.]`
        }
      })
    )
}
