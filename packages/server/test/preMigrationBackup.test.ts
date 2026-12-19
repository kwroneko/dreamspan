import { spawn } from "node:child_process"
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { assert, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Logger } from "effect"
import { Migrator, SqlClient, SqlError } from "effect/sql"
import * as Database from "../src/db/Database.ts"
import { databaseFile, writerConnection } from "../src/db/connection.ts"
import { migrate, migrationDefinitions, Migrations } from "../src/db/migrations.ts"
import { isTransientWindowsLock, retryWindowsLock } from "../src/db/preMigrationBackup.ts"
import { DatabaseStartupError, describeWriterStop, SnapshotVerificationError } from "../src/db/startupError.ts"
import { serverLogs } from "../src/serverLogs.ts"
import { testWorkers } from "./support/bundles.ts"
import { tempDir } from "./support/tempDir.ts"

const migrationNumber = (key: string) => Number(key.split("_", 1)[0])
const targetMigration = Math.max(...Object.keys(migrationDefinitions).map(migrationNumber))

const start = (dataDir: string) =>
  Effect.scoped(
    Layer.build(Database.layer({ dataDir, readers: 1, allowNetworkFs: false, ...testWorkers })).pipe(Effect.asVoid)
  )

const seed = (dataDir: string, breakMigration = false) =>
  Effect.gen(function* () {
    const connection = yield* Layer.build(writerConnection(databaseFile(dataDir)))
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`PRAGMA wal_autocheckpoint = 0`
      yield* migrate(
        Object.fromEntries(Object.entries(migrationDefinitions).filter(([key]) => migrationNumber(key) <= 31))
      )
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at)
        VALUES ('u', 'synthetic', 'Synthetic User', 'user', 0)`
      // Migration 0033 will fail after migration 0032 has already run in the same transaction.
      if (breakMigration) yield* sql`CREATE TABLE attachment_publications (fixture INTEGER)`
    }).pipe(Effect.provide(connection))
  })

const inspect = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return {
      integrity: db.prepare("PRAGMA integrity_check").get()?.integrity_check,
      latest: db.prepare("SELECT max(migration_id) AS id FROM effect_sql_migrations").get()?.id,
      staged: db.prepare("SELECT name FROM pragma_table_info('composer_images') WHERE name = 'staged'").get()?.name,
      users: db
        .prepare("SELECT display_name FROM users")
        .all()
        .map((row) => row.display_name)
    }
  } finally {
    db.close()
  }
}

const preMigration = { integrity: "ok", latest: 31, staged: undefined, users: ["Synthetic User"] }

const assertBackup = (dataDir: string) => {
  const dir = join(dataDir, "backups")
  const entries = existsSync(dir) ? readdirSync(dir) : []
  assert.lengthOf(entries, 1)
  assert.isTrue(entries[0]!.startsWith(`pre-migration-0031-to-${String(targetMigration).padStart(4, "0")}-`))
  assert.match(entries[0]!, /-\d{8}T\d{6}\.\d{3}Z-[a-f0-9-]+\.db$/)
  const file = join(dir, entries[0]!)
  assert.strictEqual(statSync(file).mode & 0o777, 0o600)
  assert.deepStrictEqual(inspect(file), preMigration)
  assert.deepStrictEqual(readdirSync(dir), entries)
}

it.live("starts a fresh database without a backup", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup")
    yield* start(dataDir)
    assert.isFalse(existsSync(join(dataDir, "backups")))
  })
)

it.live("restarts an up-to-date database without a backup", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup")
    yield* start(dataDir)
    yield* start(dataDir)
    assert.isFalse(existsSync(join(dataDir, "backups")))
  })
)

it.live("backs up the old schema and WAL data before migrating, keeping an independent copy", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup")
    yield* seed(dataDir)
    assert.isAbove(statSync(databaseFile(dataDir) + "-wal").size, 0)
    yield* start(dataDir)
    assertBackup(dataDir)
    assert.deepStrictEqual(inspect(databaseFile(dataDir)), {
      ...preMigration,
      latest: targetMigration,
      staged: "staged"
    })
    yield* start(dataDir)
    assertBackup(dataDir)
  }).pipe(Effect.scoped)
)

it.live("retains the backup and rolls back the live database when a migration fails", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup")
    yield* Effect.scoped(seed(dataDir, true))
    assert.deepStrictEqual(inspect(databaseFile(dataDir)), preMigration)
    const result = yield* Effect.exit(start(dataDir))
    assert.isTrue(Exit.isFailure(result), JSON.stringify(inspect(databaseFile(dataDir))))
    assertBackup(dataDir)
    assert.deepStrictEqual(inspect(databaseFile(dataDir)), preMigration)
  })
)

it.live("refuses startup before running any migration if a file blocks the backup directory", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup")
    yield* Effect.scoped(seed(dataDir))
    writeFileSync(join(dataDir, "backups"), "synthetic obstruction")
    assert.deepStrictEqual(inspect(databaseFile(dataDir)), preMigration)
    const result = yield* Effect.exit(start(dataDir))
    assert.isTrue(Exit.isFailure(result), JSON.stringify(inspect(databaseFile(dataDir))))
    // The worker logs the migration-layer error before it exits. The caller sees a worker exit.
    const message = yield* Effect.scoped(
      Layer.build(Migrations).pipe(Effect.provide(writerConnection(databaseFile(dataDir))))
    ).pipe(Effect.matchCause({ onFailure: Cause.pretty, onSuccess: () => "" }))
    assert.include(message, "Could not create the pre-migration database backup")
    assert.include(message, "No migrations ran")
    assert.deepStrictEqual(inspect(databaseFile(dataDir)), preMigration)
  })
)

it.live("surfaces safe writer startup diagnostics through serverLogs without leaking arbitrary defect messages", () =>
  Effect.gen(function* () {
    const secret = "sk-synthetic-writer-secret-99881"
    const lines: Array<string> = []
    const collector = Logger.make((entry) => lines.push(Logger.formatJson.log(entry)))
    const logStop = (cause: Cause.Cause<unknown>) =>
      Effect.logError(describeWriterStop(cause), cause).pipe(
        Effect.provide(serverLogs),
        Effect.provide(Logger.layer([collector]))
      )

    // Server-authored startup refusals and migration errors surface verbatim with safe OS/SQLite codes.
    yield* logStop(
      Cause.die(
        new DatabaseStartupError(
          "Could not create the pre-migration database backup in /tmp/backups (0049 to 0050): EPERM on rename. No migrations ran."
        )
      )
    )
    yield* logStop(
      Cause.die(
        new Migrator.MigrationError({
          kind: "Failed",
          message: 'Migration "0050_performance_indexes" failed',
          cause: new SqlError.SqlError({
            reason: new SqlError.UnknownError({
              operation: "execute",
              message: "Failed to execute statement",
              cause: Object.assign(new Error("no such column: bad_col"), {
                code: "ERR_SQLITE_ERROR",
                errcode: 1,
                errstr: "SQL logic error"
              })
            })
          })
        })
      )
    )
    // Snapshot verification errors surface their server-authored message.
    yield* logStop(
      Cause.die(
        new DatabaseStartupError(
          `Could not create the pre-migration database backup: ${new SnapshotVerificationError("The snapshot failed SQLite's integrity check (2 issues).").message}`
        )
      )
    )
    // Unknown defects MUST NEVER leak arbitrary error messages (secrets / user content).
    yield* logStop(Cause.die(new Error(`unexpected ${secret}`)))
    yield* logStop(Cause.die(Object.assign(new TypeError(`bad value ${secret}`), { code: "EBUSY", syscall: "rename" })))

    assert.include(lines[0]!, "Could not create the pre-migration database backup")
    assert.include(lines[0]!, "EPERM on rename")
    assert.include(lines[1]!, 'Migration \\"0050_performance_indexes\\" failed')
    assert.include(lines[1]!, "no such column: bad_col")
    assert.include(lines[2]!, "integrity check (2 issues)")
    assert.include(lines[3]!, "Database writer stopped (Error)")
    assert.notInclude(lines[3]!, secret)
    assert.include(lines[4]!, "Database writer stopped (TypeError: EBUSY on rename)")
    assert.notInclude(lines[4]!, secret)
  })
)

it.live("retries transient Windows lock errors and stops immediately on permanent errors", () =>
  Effect.gen(function* () {
    assert.isTrue(isTransientWindowsLock(Object.assign(new Error("locked"), { code: "EPERM" })))
    assert.isTrue(isTransientWindowsLock(Object.assign(new Error("busy"), { code: "EBUSY" })))
    assert.isTrue(isTransientWindowsLock(Object.assign(new Error("denied"), { code: "EACCES" })))
    assert.isTrue(isTransientWindowsLock(Object.assign(new Error("sqlite busy"), { errcode: 5 })))
    assert.isFalse(isTransientWindowsLock(Object.assign(new Error("disk full"), { code: "ENOSPC" })))
    assert.isFalse(isTransientWindowsLock(new SnapshotVerificationError("corrupt")))

    let attempts = 0
    const recovered = yield* retryWindowsLock(
      Effect.suspend(() => {
        attempts++
        return attempts < 3
          ? Effect.fail(Object.assign(new Error("transient"), { code: attempts === 1 ? "EBUSY" : "EPERM" }))
          : Effect.succeed("ok")
      }),
      { enabled: true, times: 5, baseDelayMs: 5 }
    )
    assert.strictEqual(recovered, "ok")
    assert.strictEqual(attempts, 3)

    let permanentAttempts = 0
    const failed = yield* Effect.exit(
      retryWindowsLock(
        Effect.suspend(() => {
          permanentAttempts++
          return Effect.fail(Object.assign(new Error("no space"), { code: "ENOSPC" }))
        }),
        { enabled: true, times: 5, baseDelayMs: 5 }
      )
    )
    assert.isTrue(Exit.isFailure(failed))
    assert.strictEqual(permanentAttempts, 1)
  })
)

it.live(
  "logs the pre-migration backup refusal message from the real writer worker process",
  () =>
    Effect.gen(function* () {
      const dataDir = tempDir("migration-backup-log")
      yield* Effect.scoped(seed(dataDir))
      writeFileSync(join(dataDir, "backups"), "synthetic obstruction")
      const logs = yield* Effect.promise(
        () =>
          new Promise<string>((resolveOutput) => {
            const child = spawn(process.execPath, ["src/main.ts"], {
              cwd: new URL("..", import.meta.url),
              env: {
                ...process.env,
                DATA_DIR: dataDir,
                HOST: "127.0.0.1",
                PORT: "0",
                DB_READERS: "1",
                DB_WORKERS: "source",
                FAKE_CARD_SOURCE: "off"
              },
              stdio: ["ignore", "pipe", "pipe"]
            })
            let combined = ""
            for (const stream of [child.stdout, child.stderr]) {
              stream.setEncoding("utf8")
              stream.on("data", (chunk: string) => {
                combined += chunk
              })
            }
            child.once("close", () => resolveOutput(combined))
          })
      )
      assert.include(logs, "Could not create the pre-migration database backup")
      assert.include(logs, "EEXIST on mkdir")
      assert.include(logs, "No migrations ran")
    }),
  30_000
)
