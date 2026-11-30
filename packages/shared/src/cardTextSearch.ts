// Searching the text of the user's cards, beside their names (DESIGN §2.1 [D], owner 2026-11-30;
// ARCHITECTURE §5 "Characters"). The library's search matches names by default; "In:" beside it
// adds other parts of a card. Names are matched in the browser, from the shell's card list; the
// other parts by the reader worker's full-text index (server db/cardTextSearch.ts). Both find
// the words typed as one piece of text anywhere in a part, ignoring case.
import { Schema } from "effect"
import { EntityId } from "./chat.ts"

/** The parts besides the names, in the order "In:" lists them; the index has a column for each. */
export const CARD_TEXT_PARTS = ["description", "personality", "scenario", "first_mes", "creator_notes", "tags"] as const
export const CardTextPart = Schema.Literals(CARD_TEXT_PARTS)
export type CardTextPart = typeof CardTextPart.Type

/** Every part "In:" offers: the names (display name, version and in-chat name) first. */
export const CARD_SEARCH_PARTS = ["name", ...CARD_TEXT_PARTS] as const
export type CardSearchPart = (typeof CARD_SEARCH_PARTS)[number]
/** What a search looks in when nothing was chosen: the names, as before "In:" existed. */
export const DEFAULT_CARD_SEARCH_PARTS: ReadonlyArray<CardSearchPart> = ["name"]

export const CARD_SEARCH_PART_LABELS: Record<CardSearchPart, string> = {
  name: "Name",
  description: "Description",
  personality: "Personality",
  scenario: "Scenario",
  first_mes: "First message",
  creator_notes: "Creator notes",
  tags: "Tags"
}

/** Words of a search at most, as the box keeps them. */
export const CARD_TEXT_QUERY_MAX = 200
export const CardTextQuery = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(CARD_TEXT_QUERY_MAX))

/** One line of a tile: the text around the match, and where the match is in it. */
export const CardTextExcerpt = Schema.Struct({
  text: Schema.String,
  at: Schema.Int,
  length: Schema.Int,
  /** Text was left out before it. */
  before: Schema.Boolean
})
export type CardTextExcerpt = typeof CardTextExcerpt.Type

/** A card whose text has the words: the first part (in CARD_TEXT_PARTS order) that does, around its first match. */
export const CardTextHit = Schema.Struct({
  entityId: EntityId,
  part: CardTextPart,
  excerpt: CardTextExcerpt
})
export type CardTextHit = typeof CardTextHit.Type

/** The needle as matched: trimmed, whitespace runs as single spaces. */
export const cardTextNeedle = (text: string) => text.trim().replace(/\s+/g, " ")

/** Characters an excerpt keeps before its match at most, starting at a word. */
const LEAD = 12
/** Characters an excerpt holds at most; a tile shows what fits of it on one line. */
const EXCERPT_LENGTH = 160

/**
 * Where `needle` first stands in `text` (whitespace runs read as one space), ignoring case, and
 * the line around it: a few words before, the rest cut at EXCERPT_LENGTH. Null when it doesn't.
 */
export const cardTextExcerpt = (text: string, needle: string): CardTextExcerpt | null => {
  const flat = text.replace(/\s+/g, " ")
  const wanted = cardTextNeedle(needle)
  if (wanted === "") return null
  const lower = flat.toLowerCase()
  // Lower case keeps every UTF-16 offset only when it keeps the length; otherwise look char by char.
  const at =
    lower.length === flat.length ? lower.indexOf(wanted.toLowerCase()) : indexIgnoringCase(flat, wanted.toLowerCase())
  if (at < 0) return null
  const length = matchLength(flat, at, wanted)
  // A word or two before the match, so a narrow tile still shows the match itself.
  let start = Math.max(0, at - LEAD)
  if (start > 0) {
    const space = flat.indexOf(" ", start - 1)
    if (space >= 0 && space < at) start = space + 1
  }
  if (start > 0 && /[\uDC00-\uDFFF]/.test(flat[start]!)) start++
  let end = Math.min(flat.length, start + EXCERPT_LENGTH)
  if (end < flat.length && /[\uDC00-\uDFFF]/.test(flat[end]!)) end++
  return { text: flat.slice(start, end), at: at - start, length: Math.min(length, end - at), before: start > 0 }
}

const indexIgnoringCase = (text: string, lowerNeedle: string) => {
  for (let i = 0; i < text.length; i++) {
    if (
      text
        .slice(i, i + lowerNeedle.length * 2)
        .toLowerCase()
        .startsWith(lowerNeedle)
    )
      return i
  }
  return -1
}

/** How many UTF-16 units of `text` from `at` the needle covers, as lower case may change lengths. */
const matchLength = (text: string, at: number, needle: string) => {
  const target = needle.toLowerCase()
  for (let n = needle.length; n <= needle.length * 2 && at + n <= text.length; n++) {
    if (text.slice(at, at + n).toLowerCase() === target) return n
  }
  return needle.length
}

/** "Names", "Name + Description", "3 of 7 parts", "All text": what "In:" shows for a choice. */
export const cardSearchPartsSummary = (parts: ReadonlyArray<CardSearchPart>) =>
  parts.length === CARD_SEARCH_PARTS.length
    ? "All text"
    : parts.length === 1 && parts[0] === "name"
      ? "Names"
      : parts.length <= 2
        ? parts.map((p) => CARD_SEARCH_PART_LABELS[p]).join(" + ")
        : `${parts.length} of ${CARD_SEARCH_PARTS.length} parts`

/**
 * A choice as the URL keeps it: absent for the names alone, "all" for every part, else the
 * parts joined by commas in their order. Reading accepts any order and ignores unknown parts.
 */
export const writeCardSearchParts = (parts: ReadonlyArray<CardSearchPart>): string | undefined =>
  parts.length === 1 && parts[0] === "name"
    ? undefined
    : parts.length === CARD_SEARCH_PARTS.length
      ? "all"
      : CARD_SEARCH_PARTS.filter((p) => parts.includes(p)).join(",")

export const readCardSearchParts = (raw: unknown): ReadonlyArray<CardSearchPart> => {
  if (raw === "all") return CARD_SEARCH_PARTS
  if (typeof raw !== "string") return DEFAULT_CARD_SEARCH_PARTS
  const named = new Set(raw.split(","))
  const parts = CARD_SEARCH_PARTS.filter((p) => named.has(p))
  return parts.length > 0 ? parts : DEFAULT_CARD_SEARCH_PARTS
}
