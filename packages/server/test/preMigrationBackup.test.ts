import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Logger } from "effect"
import { Migrator, SqlClient, SqlError } from "effect/sql"
import * as Database from "../src/db/Database.ts"
import { databaseFile, writerConnection } from "../src/db/connection.ts"
import { migrate, migrationDefinitions, Migrations } from "../src/db/migrations.ts"
import {
  DEFAULT_RETAINED_BACKUPS,
  isTransientWindowsLock,
  maintainPreMigrationBackups,
  preMigrationBackup,
  retryWindowsLock
} from "../src/db/preMigrationBackup.ts"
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

const completedName = (from: string, to: string, timestamp: string, id: string) =>
  `pre-migration-${from}-to-${to}-${timestamp}-${id}.db`

it.live("sweeps orphaned staging directories and prunes old backups on up-to-date startup", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup-maintain")
    yield* start(dataDir)
    const backupDir = join(dataDir, "backups")
    mkdirSync(join(backupDir, ".pre-migration-stale1"), { recursive: true })
    writeFileSync(join(backupDir, ".pre-migration-stale1", "snapshot.db"), "partial")
    mkdirSync(join(backupDir, ".pre-migration-stale2"), { recursive: true })
    mkdirSync(join(backupDir, "manual-dir"), { recursive: true })
    writeFileSync(join(backupDir, "manual-dir", "keep.txt"), "keep")
    writeFileSync(join(backupDir, "manual-note.db"), "keep")

    const b1 = completedName("0036", "0041", "20261130T112851.778Z", "11111111-1111-4111-8111-111111111111")
    const b2 = completedName("0041", "0042", "20261203T111842.797Z", "22222222-2222-4222-8222-222222222222")
    const b3 = completedName("0042", "0043", "20261204T031612.624Z", "33333333-3333-4333-8333-333333333333")
    const b4 = completedName("0043", "0045", "20261210T201847.242Z", "44444444-4444-4444-8444-444444444444")
    for (const file of [b1, b2, b3, b4]) writeFileSync(join(backupDir, file), "synthetic backup")

    yield* start(dataDir)

    const entries = readdirSync(backupDir).sort()
    assert.strictEqual(DEFAULT_RETAINED_BACKUPS, 2)
    assert.deepStrictEqual(entries, [b3, b4, "manual-dir", "manual-note.db"].sort())
    assert.isTrue(existsSync(join(backupDir, "manual-dir", "keep.txt")))
  })
)

it.live("sweeps stale staging dirs before migrating and keeps the newly created backup even with clock skew", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup-retain")
    yield* Effect.scoped(seed(dataDir))
    const backupDir = join(dataDir, "backups")
    mkdirSync(join(backupDir, ".pre-migration-crashed"), { recursive: true })
    writeFileSync(join(backupDir, ".pre-migration-crashed", "snapshot.db"), "partial")
    writeFileSync(join(backupDir, "custom.db"), "user-file")

    const old1 = completedName("0028", "0029", "20261101T000000.000Z", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    const old2 = completedName("0029", "0030", "20261102T000000.000Z", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
    const future = completedName("0030", "0031", "20991231T235959.999Z", "cccccccc-cccc-4ccc-8ccc-cccccccccccc")
    for (const file of [old1, old2, future]) writeFileSync(join(backupDir, file), "synthetic backup")

    yield* start(dataDir)

    const entries = readdirSync(backupDir)
    assert.isFalse(existsSync(join(backupDir, ".pre-migration-crashed")))
    assert.isTrue(existsSync(join(backupDir, "custom.db")))
    assert.isFalse(existsSync(join(backupDir, old1)))
    assert.isFalse(existsSync(join(backupDir, old2)))
    assert.isTrue(existsSync(join(backupDir, future)))

    const created = entries.filter((name) =>
      name.startsWith(`pre-migration-0031-to-${String(targetMigration).padStart(4, "0")}-`)
    )
    assert.lengthOf(created, 1)
    assert.deepStrictEqual(inspect(join(backupDir, created[0]!)), preMigration)
  })
)

it.live("fails fast on low disk space without deleting the sole existing backup, and prunes under tight headroom", () =>
  Effect.gen(function* () {
    const dataDir = tempDir("migration-backup-space")
    yield* Effect.scoped(seed(dataDir))
    const backupDir = join(dataDir, "backups")
    mkdirSync(join(backupDir, ".pre-migration-orphan"), { recursive: true })
    const sole = completedName("0030", "0031", "20261201T000000.000Z", "dddddddd-dddd-4ddd-8ddd-dddddddddddd")
    writeFileSync(join(backupDir, sole), "sole existing backup")

    const connection = yield* Layer.build(writerConnection(databaseFile(dataDir)))
    yield* Effect.gen(function* () {
      const sqlite = yield* SqliteClient.SqliteClient

      // Case 1: Space is insufficient and only 1 existing backup remains -> sweep orphan, keep sole backup, fail fast.
      const lowSpace = yield* Effect.exit(
        preMigrationBackup(sqlite, "0031", "0050", { getFreeBytes: () => 1024 * 1024 })
      )
      if (!Exit.isFailure(lowSpace)) return assert.fail("expected preMigrationBackup to refuse when disk is full")
      const msg = Cause.pretty(lowSpace.cause)
      assert.include(msg, "Could not create the pre-migration database backup")
      assert.include(msg, "not enough free disk space")
      assert.include(msg, "1.0 MiB")
      assert.include(msg, "No migrations ran")
      assert.isFalse(existsSync(join(backupDir, ".pre-migration-orphan")))
      assert.deepStrictEqual(readdirSync(backupDir), [sole])

      // Case 2: Multiple older backups exist and free space starts low; deleting oldest frees enough space
      // for the new backup, then tight post-backup headroom prunes down to keeping only the newest 1.
      const older1 = completedName("0028", "0029", "20261128T000000.000Z", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")
      const older2 = completedName("0029", "0030", "20261129T000000.000Z", "ffffffff-ffff-4fff-8fff-ffffffffffff")
      writeFileSync(join(backupDir, older1), "older 1")
      writeFileSync(join(backupDir, older2), "older 2")

      const getFreeBytes = () => {
        const names = readdirSync(backupDir)
        const hasNew = names.some((n) => n.startsWith("pre-migration-0031-to-0050-"))
        // Before new backup: deleting older1 alone crosses the ~16 MiB threshold (5 + 20 = 25 MiB).
        if (!hasNew) return names.includes(older1) ? 5 * 1024 * 1024 : 25 * 1024 * 1024
        // After new backup: tight headroom until all older backups are pruned, leaving only the new one.
        return 10 * 1024 * 1024
      }

      yield* preMigrationBackup(sqlite, "0031", "0050", { getFreeBytes })
      const after = readdirSync(backupDir)
      assert.lengthOf(after, 1)
      assert.isTrue(after[0]!.startsWith("pre-migration-0031-to-0050-"))
      assert.deepStrictEqual(inspect(join(backupDir, after[0]!)), preMigration)

      // Case 3: Up-to-date maintenance under tight headroom also prunes down to 1 newest backup.
      writeFileSync(join(backupDir, older1), "extra older backup")
      yield* maintainPreMigrationBackups(sqlite, { getFreeBytes: () => 5 * 1024 * 1024 })
      assert.deepStrictEqual(readdirSync(backupDir), after)
    }).pipe(Effect.provide(connection))
  }).pipe(Effect.scoped)
)
