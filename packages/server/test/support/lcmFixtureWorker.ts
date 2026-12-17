import { DatabaseSync } from "node:sqlite"
import { parentPort } from "node:worker_threads"

interface Request {
  readonly id: number
  readonly dbPath: string
  readonly readOnly: boolean
  readonly statements: ReadonlyArray<{ sql: string; params?: ReadonlyArray<string | number | null> }>
}

parentPort!.on("message", ({ id, dbPath, statements, readOnly }: Request) => {
  const db = new DatabaseSync(dbPath, { readOnly })
  db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; ${readOnly ? "BEGIN" : "BEGIN IMMEDIATE"}`)
  try {
    const results = statements.map(({ sql, params = [] }) => db.prepare(sql).all(...params))
    db.exec("COMMIT")
    parentPort!.postMessage({ id, results })
  } catch (error) {
    db.exec("ROLLBACK")
    parentPort!.postMessage({ id, error: String(error) })
  } finally {
    db.close()
  }
})
