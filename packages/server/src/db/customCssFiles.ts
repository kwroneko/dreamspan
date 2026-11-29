// The app's copies of what an account's custom CSS loads from the web (DESIGN §7.4 [D], owner
// 2026-11-29; api/customCssCopies.ts downloads them between transactions, never inside one).
// `custom_css_files` holds one row per account and address, the stored file or why it wasn't
// copied; `display.customCssCopies` the copies the page applies. The files are the media store's
// (content-addressed, `media_assets`), held by these rows until no row names them.
import { CustomCssCopies } from "@dreamspan/shared/chatApi.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { readDisplayPrefs } from "./displayPrefs.ts"
import { discardUnheldMedia, mediaPath } from "./media.ts"
import type { CustomCssFileRow, ReadOps, WriteOps } from "./ops.ts"
import { CUSTOM_CSS_COPIES, putUserSetting } from "./settings.ts"
import { query, transaction } from "./tx.ts"

const decodeCopies = Schema.decodeUnknownOption(CustomCssCopies)

export const makeCustomCssReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    GetCustomCssCopies: ({ userId }) =>
      Effect.gen(function* () {
        const [stored] = yield* sql<{ value_json: string }>`SELECT value_json FROM settings
          WHERE scope = 'user' AND scope_id = ${userId} AND key = ${CUSTOM_CSS_COPIES}`
        const decoded = stored ? decodeCopies(JSON.parse(stored.value_json)) : undefined
        const rows = yield* sql<{
          url: string
          sha256: string | null
          mime: string | null
          byte_size: number | null
          failure: string | null
          fetched_at: number
        }>`SELECT f.url, a.sha256, a.mime, a.byte_size, f.failure, f.fetched_at
          FROM custom_css_files f LEFT JOIN media_assets a ON a.id = f.media_id
          WHERE f.user_id = ${userId}`
        const files: Array<CustomCssFileRow> = rows.map((row) => ({
          url: row.url,
          file: row.sha256 === null ? null : { sha256: row.sha256, mime: row.mime ?? "", byteSize: row.byte_size ?? 0 },
          failure: row.sha256 === null ? (row.failure ?? "It wasn't copied.") : null,
          fetchedAt: row.fetched_at
        }))
        return { copies: decoded?._tag === "Some" ? decoded.value : null, files }
      }).pipe(query("GetCustomCssCopies")),
    GetCustomCssFile: ({ userId, sha256 }) =>
      sql<{ path: string; mime: string; byte_size: number }>`SELECT a.path, a.mime, a.byte_size
        FROM custom_css_files f JOIN media_assets a ON a.id = f.media_id
        WHERE f.user_id = ${userId} AND a.sha256 = ${sha256} LIMIT 1`.pipe(
        Effect.map(([row]) => (row ? { path: row.path, mime: row.mime, byteSize: row.byte_size } : null)),
        query("GetCustomCssFile")
      )
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})

export const makeCustomCssWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    RecordCustomCssCopies: ({ userId, source, files, copies, at }) =>
      Effect.gen(function* () {
        // Another save came first: its own copying records its text.
        if ((yield* readDisplayPrefs(sql, userId)).customCss !== source) return false
        const before = yield* sql<{ media_id: string | null }>`DELETE FROM custom_css_files
          WHERE user_id = ${userId} RETURNING media_id`
        const kept = new Set<string>()
        for (const row of files) {
          let mediaId: string | null = null
          if (row.file) {
            yield* sql`INSERT INTO media_assets ${sql.insert({
              id: uuidv7(),
              sha256: row.file.sha256,
              mime: row.file.mime,
              width: null,
              height: null,
              byte_size: row.file.byteSize,
              path: mediaPath(row.file.sha256),
              created_at: at
            })} ON CONFLICT (sha256) DO NOTHING`
            const [asset] = yield* sql<{ id: string }>`SELECT id FROM media_assets WHERE sha256 = ${row.file.sha256}`
            mediaId = asset!.id
            kept.add(mediaId)
          }
          yield* sql`INSERT INTO custom_css_files ${sql.insert({
            user_id: userId,
            url: row.url,
            media_id: mediaId,
            failure: mediaId === null ? (row.failure ?? "It wasn't copied.").slice(0, 500) : null,
            fetched_at: row.fetchedAt
          })}`
        }
        // A copy no address names any more goes, unless something else holds its bytes; the
        // media sweep then removes the file.
        for (const mediaId of new Set(before.flatMap((row) => (row.media_id === null ? [] : [row.media_id]))))
          if (!kept.has(mediaId)) yield* discardUnheldMedia(sql, mediaId)
        yield* putUserSetting(sql, userId, CUSTOM_CSS_COPIES, copies)
        return true
      }).pipe(transaction(sql, "RecordCustomCssCopies"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
