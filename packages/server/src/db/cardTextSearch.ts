// The library's search in card text besides names (SearchCardText; @dreamspan/shared/cardTextSearch.ts,
// ARCHITECTURE §5 "Characters"). `card_texts` holds each card's searchable parts at its head
// revision, kept by triggers (migrationCardTexts.ts); `card_texts_fts` indexes them by trigram,
// so three characters or more are looked up in the index, in the chosen columns only. Shorter
// words are matched by scanning the user's rows (LIKE, the same case folding for ASCII), which
// stays cheap: a few short columns per card, never a document. Every live card of the user's is
// looked in, archived ones too: the lists apply their own filter, archived rules included.
import {
  type CardTextHit,
  type CardTextPart,
  CARD_TEXT_PARTS,
  cardTextExcerpt,
  cardTextNeedle
} from "@dreamspan/shared/cardTextSearch.ts"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { hiddenBlindEntities } from "./blindChats.ts"
import { query } from "./tx.ts"

/** A query the trigram index can look up: three characters or more. */
const indexed = (needle: string) => [...needle].length >= 3

/** An FTS5 string: the needle as one phrase, its quotes doubled. */
const phrase = (needle: string) => `"${needle.replaceAll('"', '""')}"`

/** A LIKE pattern finding the needle anywhere, with `\` escaping its wildcards. */
const pattern = (needle: string) => `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/** The SQL and its parameters for the rows of `userId`'s live cards with the needle in `parts`. */
export const cardTextSearchSql = (userId: string, needle: string, parts: ReadonlyArray<CardTextPart>) => {
  const columns = parts.map((p) => `t.${p}`).join(", ")
  const live = `JOIN entities e ON e.id = t.entity_id AND e.deleted_at IS NULL AND e.purged_at IS NULL`
  return indexed(needle)
    ? {
        sql: `SELECT t.entity_id, ${columns} FROM card_texts_fts f JOIN card_texts t ON t.seq = f.rowid ${live}
          WHERE card_texts_fts MATCH ? AND t.owner_user_id = ?`,
        params: [`{${parts.join(" ")}} : ${phrase(needle)}`, userId]
      }
    : {
        sql: `SELECT t.entity_id, ${columns} FROM card_texts t ${live}
          WHERE t.owner_user_id = ? AND (${parts.map((p) => `t.${p} LIKE ? ESCAPE '\\'`).join(" OR ")})`,
        params: [userId, ...parts.map(() => pattern(needle))]
      }
}

/**
 * Each matching card's hit: its first part (in CARD_TEXT_PARTS order) with the needle, around
 * the first match. A row the index matched that the excerpt can't place (case folding beyond
 * what both agree on) is left out, so every hit shown has its match marked.
 */
export const searchCardText = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  text: string,
  parts: ReadonlyArray<CardTextPart>
) =>
  Effect.gen(function* () {
    const needle = cardTextNeedle(text)
    const chosen = CARD_TEXT_PARTS.filter((p) => parts.includes(p))
    if (needle === "" || chosen.length === 0) return []
    const { sql: statement, params } = cardTextSearchSql(userId, needle, chosen)
    const [rows, hidden] = yield* Effect.all([
      sql.unsafe<Record<string, string>>(statement, params),
      hiddenBlindEntities(sql, userId)
    ])
    const hits: Array<CardTextHit> = []
    for (const row of rows) {
      if (hidden.has(row.entity_id ?? "")) continue
      for (const part of chosen) {
        const excerpt = cardTextExcerpt(row[part] ?? "", needle)
        if (excerpt === null) continue
        hits.push({ entityId: row.entity_id as EntityId, part, excerpt })
        break
      }
    }
    return hits
  })

export const makeCardTextSearchHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    SearchCardText: ({
      userId,
      text,
      parts
    }: {
      readonly userId: UserId
      readonly text: string
      readonly parts: ReadonlyArray<CardTextPart>
    }) => searchCardText(sql, userId, text, parts).pipe(query("SearchCardText"))
  }
})
