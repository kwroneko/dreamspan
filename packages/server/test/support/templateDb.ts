import { rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { writerConnection } from "../../src/db/connection.ts"
import { migrate, migrationDefinitions } from "../../src/db/migrations.ts"

/** Builds a clean pre-migrated empty SQLite database at `dbPath`, checkpointed with no WAL files. */
export const buildTemplateDb = async (dbPath: string) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const sqlite = yield* SqliteClient.SqliteClient
      yield* migrate(migrationDefinitions, sqlite)
      yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
    }).pipe(Effect.provide(writerConnection(dbPath)))
  )
  for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2]
  if (!target) throw new Error("usage: templateDb.ts <output-db-path>")
  await buildTemplateDb(target)
}
