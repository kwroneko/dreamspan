import { DatabaseSync } from "node:sqlite"
import { databaseFile } from "../../src/db/connection.ts"
import { decodePayloadFromDbSync } from "../../src/db/rolloutPayloadCodec.ts"

type HydratedRolloutPayload = {
  readonly rollout_id: string
  readonly context_snapshot_json: string | null
  readonly transcript_json: string | null
  readonly sent_context_json: string | null
  readonly snapshot_meta_json: string | null
  readonly sent_meta_json: string | null
}

/**
 * Runs a read-only SQL query against `dataDir`'s database and hydrates any selected
 * `context_snapshot_blob` / `sent_context_blob` columns into `context_snapshot_json` /
 * `sent_context_json` strings (omitting the raw binary blobs).
 */
export const queryRolloutPayloads = <T = Record<string, unknown>>(
  dataDir: string,
  sql: string,
  params: ReadonlyArray<string | number | null> = []
): Array<T> => {
  const db = new DatabaseSync(databaseFile(dataDir), { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN")
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
    const hydrated = rows.map((row) => {
      const out: Record<string, unknown> = { ...row }
      if ("context_snapshot_blob" in row) {
        out.context_snapshot_json = decodePayloadFromDbSync(
          db,
          row.context_snapshot_json as string | null | undefined,
          row.context_snapshot_blob as Uint8Array | null | undefined
        )
        delete out.context_snapshot_blob
      }
      if ("sent_context_blob" in row) {
        out.sent_context_json = decodePayloadFromDbSync(
          db,
          row.sent_context_json as string | null | undefined,
          row.sent_context_blob as Uint8Array | null | undefined
        )
        delete out.sent_context_blob
      }
      return out as T
    })
    db.exec("COMMIT")
    return hydrated
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // Ignore if SQLite already ended the transaction.
    }
    throw error
  } finally {
    db.close()
  }
}

/** Reads every row in `rollout_payloads` with snapshot and sent-context blobs hydrated to JSON strings. */
export const readRolloutPayloads = (dataDir: string): Array<HydratedRolloutPayload> =>
  queryRolloutPayloads<HydratedRolloutPayload>(dataDir, "SELECT * FROM rollout_payloads ORDER BY rowid ASC")

/** Reads the hydrated `context_snapshot_json` string for a version's rollout, or `null` if absent. */
export const readVersionSnapshot = (dataDir: string, versionId: string): string | null => {
  const [row] = queryRolloutPayloads<{ context_snapshot_json: string | null }>(
    dataDir,
    `SELECT p.context_snapshot_json, p.context_snapshot_blob
     FROM versions v JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
     WHERE v.id = ?`,
    [versionId]
  )
  return row?.context_snapshot_json ?? null
}

/** Runs a write transaction against `dataDir`'s database for tests mutating stored rollout payloads. */
export const mutateRolloutPayloadDb = (dataDir: string, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(databaseFile(dataDir))
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE")
    run(db)
    db.exec("COMMIT")
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // Ignore if SQLite already ended the transaction.
    }
    throw error
  } finally {
    db.close()
  }
}
