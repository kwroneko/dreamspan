// The current baseline schema, fresh defaults and refusal of incompatible migration ledgers.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SqliteMigrator } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Cause, Context, Effect, Exit, Layer, Logger } from "effect"
import { SqlClient } from "effect/sql"
import { composerLibrary } from "../src/db/composerLibrary.ts"
import { writerConnection } from "../src/db/connection.ts"
import { DatabaseStartup, migrate, migrationDefinitions, Migrations, migrations } from "../src/db/migrations.ts"
import { FORK_SUMMARY_FORMAT, summaryValidSql } from "../src/db/summaryValidity.ts"
import { tempDir } from "./support/tempDir.ts"

interface Entry {
  readonly type: string
  readonly name: string
  readonly tbl_name: string
  readonly sql: string
}

/** Recorded current sqlite_master, including deliberate baseline edits; no seed rows. */
const chain = (
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/preSquashSchema.json"), "utf8")) as {
    schema: ReadonlyArray<Entry>
  }
).schema

/** Every message down an error's cause chain. */
const messages = (error: unknown): string => {
  const out: Array<string> = []
  for (let e: unknown = error; e instanceof Error; e = e.cause) out.push(e.message)
  return out.join(" / ")
}

const layer = () => writerConnection(join(tempDir("mig"), "db.sqlite"))

/** Fake migrations for the tests below, numbered after the newest real one, so new real ones never collide. */
const newestReal = Math.max(...Object.keys(migrationDefinitions).map((key) => Number(key.slice(0, 4))))
const fakeKey = (name: string, offset = 1) => `${String(newestReal + offset).padStart(4, "0")}_${name}`
/** The real migrations after 0005, which the tests below leave pending on a database at 0005. */
const after5 = Object.keys(migrationDefinitions)
  .filter((key) => Number(key.slice(0, 4)) > 5)
  .sort()

const upTo = (id: number) =>
  Object.fromEntries(Object.entries(migrationDefinitions).filter(([key]) => Number(key.slice(0, 4)) <= id))

/** Pins of chats that aren't there, made with foreign keys off as an outside tool would. */
const orphanPins = (chats: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT OR IGNORE INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
    yield* sql.unsafe("PRAGMA foreign_keys = OFF")
    for (const chat of chats) yield* sql`INSERT INTO chat_pins (user_id, chat_id) VALUES ('u', ${chat})`
    yield* sql.unsafe("PRAGMA foreign_keys = ON")
  })

const newestRecorded = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return (yield* sql<{ id: number }>`SELECT max(migration_id) AS id FROM effect_sql_migrations`)[0]!.id
})

const pragmaValue = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [row] = yield* sql.unsafe(`PRAGMA ${name}`)
    return Object.values(row!)[0]
  })

describe("0001_baseline", () => {
  it.effect("bumps existing connections for provider setting writes, never for reads or unchanged values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* Effect.scoped(Layer.build(Migrations))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO connections (id, owner_user_id, name, provider, kind, api, created_at, updated_at)
        VALUES ('c', 'u', 'Synthetic', 'anthropic-bedrock', 'anthropic-bedrock', 'anthropic-messages', 0, 0)`
      const revision = () =>
        sql<{ cache_revision: number }>`SELECT cache_revision FROM connections WHERE id = 'c'`.pipe(
          Effect.map(([row]) => row!.cache_revision)
        )
      const start = yield* revision()
      // Each provider setting can change the transport or the reusable prefix.
      for (const [index, changes] of [
        { auth: "aws-sigv4" },
        { region: "eu-west-3" },
        { cacheBreakpoints: "explicit" },
        { lookback: true },
        { maxMarkers: 3 },
        { minTokens: 1024 },
        { promptCacheKey: true }
      ].entries()) {
        const encoded = JSON.stringify(changes)
        yield* sql`UPDATE connections SET provider_settings_json = ${encoded} WHERE id = 'c'`
        assert.strictEqual(yield* revision(), start + index + 1)
        yield* sql`UPDATE connections SET provider_settings_json = ${encoded} WHERE id = 'c'`
        yield* sql`SELECT * FROM connections WHERE id = 'c'`
        assert.strictEqual(yield* revision(), start + index + 1)
      }
      yield* sql`UPDATE connections SET name = 'Renamed', row_version = row_version + 1 WHERE id = 'c'`
      assert.strictEqual(yield* revision(), start + 7)
    }).pipe(Effect.provide(layer()))
  )
  it.effect("matches the recorded baseline schema and seeds nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord({ "0001_baseline": migrations["0001_baseline"] }) })
      const master = yield* sql<Entry>`SELECT type, name, tbl_name, sql FROM sqlite_master
        WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name <> 'effect_sql_migrations'`
      const made = master
        .map(({ type, name, tbl_name, sql }) => ({ type, name, tbl_name, sql: sql.replace(/\s+/g, " ") }))
        .sort((a, b) => (a.type + a.name).localeCompare(b.type + b.name))
      assert.deepStrictEqual(made, chain)

      const tables = master.filter(
        (entry) => entry.type === "table" && !/_(data|idx|docsize|config|content)$/.test(entry.name)
      )
      for (const table of tables) {
        const [row] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM ${sql(table.name)}`
        assert.strictEqual(row!.n, 0, table.name)
      }
    }).pipe(Effect.provide(layer()))
  )
  it.effect("checks value lists with triggers, on insert and on update", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord({ "0001_baseline": migrations["0001_baseline"] }) })
      const bad = yield* Effect.flip(
        sql`INSERT INTO jobs (id, kind, status, payload_json, created_at, updated_at) VALUES ('j', 'k', 'odd', '{}', 0, 0)`
      )
      assert.match(messages(bad), /jobs\.status must be one of pending, processing, complete, failed/)
      yield* sql`INSERT INTO jobs (id, kind, payload_json, created_at, updated_at) VALUES ('j', 'k', '{}', 0, 0)`
      const update = yield* Effect.flip(sql`UPDATE jobs SET request_class = 'odd' WHERE id = 'j'`)
      assert.match(messages(update), /jobs\.request_class must be one of/)
      yield* sql`UPDATE jobs SET status = 'complete' WHERE id = 'j'`
    }).pipe(Effect.provide(layer()))
  )
})

describe("0002_files", () => {
  it.effect("upgrades a baseline database, keeping its rows, and guards the new tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord({ "0001_baseline": migrations["0001_baseline"] }) })
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at)
        VALUES ('u', 'u', 'Owner', 'user', 0), ('v', 'v', 'Other', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 0)`
      yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, content, updated_at)
        VALUES ('d', 'u', 'composer', 'c', 'Synthetic draft', 0)`
      yield* sql`INSERT INTO media_assets (id, sha256, mime, byte_size, path, created_at)
        VALUES ('m', 'aa', 'image/png', 3, 'aa.png', 0)`
      yield* sql`INSERT INTO composer_images (id, draft_id, media_id, alt_text, status)
        VALUES ('i', 'd', 'm', 'A lighthouse', 'active')`
      yield* Effect.scoped(Layer.build(Migrations))
      const ledger = yield* sql<{ name: string }>`SELECT name FROM effect_sql_migrations ORDER BY migration_id`
      assert.deepStrictEqual(
        ledger.map((r) => r.name),
        [
          "baseline",
          "files",
          "subagents",
          "workshop_branches",
          "preview_macro",
          "persona_locks",
          "contract_records",
          "attachment_paths",
          "share_invitations",
          "share_birth",
          "guidance_target",
          "reasoning_stats",
          "native_reasoning",
          "composer_save_session",
          "composer_commits",
          "workshop_starts",
          "library_attachments",
          "pending_chats",
          "queue_library_revisions",
          "retained_library_attachments",
          "composer_library",
          "recovered_label_owner",
          "card_files",
          "workshop_import_media_quota",
          "change_reversals",
          "bin_reply_edits",
          "library_classes",
          "composer_library_carries",
          "composer_library_handovers",
          "composer_library_carry_cutover",
          "swept_composer_library",
          "staged_attachments",
          "attachment_recovery",
          "st_stock_summary",
          "path_authors",
          "unheld_reruns",
          "stop_reasons",
          "custom_css_files",
          "summary_input_tokens",
          "summary_swipes",
          "summary_replace_cleared",
          "card_texts",
          "price_feed_null_price",
          "discount_router_guard",
          "connection_disabled",
          "credential_last_selected",
          "rollout_media",
          "rollout_media_trigger",
          "media_generations",
          "performance_indexes",
          "rollout_payload_compression",
          "thinking_preservation",
          "unified_routers_and_ephemeral_tail",
          "workshop_inputs",
          "summary_sources",
          "stage_provenance",
          "lcm_note_inputs",
          "run_boundaries",
          "in_run_summary_stage",
          "script_journal",
          "stored_functions",
          "script_details",
          "script_images",
          "script_image_sources",
          "story_boards"
        ]
      )
      // The existing row is kept, an image by default.
      assert.deepStrictEqual(yield* sql`SELECT id, alt_text, kind, name FROM composer_images`, [
        { id: "i", alt_text: "A lighthouse", kind: "image", name: null }
      ])
      assert.includeMembers(
        (yield* sql`PRAGMA table_info(version_attachments)`).map((r) => r.name),
        ["name", "path"]
      )
      yield* sql`INSERT INTO file_versions (id, owner_user_id, path, media_id, byte_size, origin, created_at)
        VALUES ('f', 'u', 'notes/plan.md', 'm', 3, 'agent', 0)`
      // Versions never change; a call is named whole or not at all; nothing is shared with its owner.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sql`UPDATE file_versions SET path = 'x' WHERE id = 'f'`)))
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`INSERT INTO file_versions (id, owner_user_id, path, byte_size, origin, rollout_id, created_at)
            VALUES ('g', 'u', 'a', 0, 'agent', 'r', 0)`)
        )
      )
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`INSERT INTO file_shares (id, owner_user_id, path, grantee_user_id, mode, created_at)
            VALUES ('s', 'u', 'notes', 'u', 'view', 0)`)
        )
      )
      yield* sql`INSERT INTO file_shares (id, owner_user_id, path, grantee_user_id, mode, created_at)
        VALUES ('s', 'u', 'notes', 'v', 'view', 0)`
      const shares = yield* sql<{ n: number }>`SELECT count(*) AS n FROM file_shares`
      assert.strictEqual(shares[0]!.n, 1)
    }).pipe(Effect.provide(layer()))
  )
})

describe("0004_workshop_branches", () => {
  it.effect("pairs every branch of a workshop with its story's current branch and drops the queued position", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* SqliteMigrator.run({
        loader: SqliteMigrator.fromRecord({
          "0001_baseline": migrations["0001_baseline"],
          "0002_files": migrations["0002_files"]
        })
      })
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      // A chat's first fork is made with it, under the chat's id.
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at)
        VALUES ('s', 'u', 'rp', 'active', 0), ('w', 'u', 'workshop', 'active', 0), ('lone', 'u', 'workshop', 'active', 0)`
      yield* sql`INSERT INTO forks (id, chat_id, parent_fork_id, created_at) VALUES ('wf2', 'w', 'w', 1)`
      yield* sql`INSERT INTO state_events (id, chat_id, seq, key, value_json, origin, created_at)
        VALUES ('a', 'w', 0, 'workshop.attached', '{"chat":"s"}', 'user', 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(
        yield* sql`SELECT fork_id, json_extract(value_json, '$.fork') AS story FROM state_events
          WHERE key = 'workshop.paired' ORDER BY fork_id`,
        [
          { fork_id: "w", story: "s" },
          { fork_id: "wf2", story: "s" }
        ]
      )
      assert.notInclude(
        (yield* sql`PRAGMA table_info(queued_messages)`).map((r) => r.name),
        "story_at_json"
      )
      assert.deepStrictEqual(
        (yield* sql<{ state_seq: number }>`SELECT state_seq FROM chats WHERE id = 'w'`).map((r) => r.state_seq),
        [2]
      )
    }).pipe(Effect.provide(layer()))
  )
})

describe("0018_pending_chats", () => {
  it.effect("files the old new-chat pages' first messages to recovered texts, keeping a card source page's", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(17))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, field, content, updated_at) VALUES
        ('card', 'u', 'user_field', 'pending-chat:e1', 'First message', 'Hello, lighthouse keeper.', 5),
        ('group', 'u', 'user_field', 'pending-group-chat:e1,e2:Crew', 'First message', 'Hello, crew.', 6),
        ('blank', 'u', 'user_field', 'pending-chat:e2', 'First message', '  ', 7),
        ('source', 'u', 'user_field', 'pending-chat:src:s1:r1', 'First message', 'Hello, stranger.', 8)`
      yield* migrate(migrationDefinitions)
      assert.deepStrictEqual(
        yield* sql`SELECT source_id, source_label, content, created_at FROM recovered_texts ORDER BY created_at`,
        [
          {
            source_id: "pending-chat:e1",
            source_label: "New chat",
            content: "Hello, lighthouse keeper.",
            created_at: 5
          },
          {
            source_id: "pending-group-chat:e1,e2:Crew",
            source_label: "New chat",
            content: "Hello, crew.",
            created_at: 6
          }
        ]
      )
      assert.deepStrictEqual(
        (yield* sql<{ id: string }>`SELECT id FROM drafts ORDER BY id`).map((row) => row.id),
        ["source"]
      )
    }).pipe(Effect.provide(layer()))
  )
})

describe("0022_recovered_label_owner", () => {
  it.effect("names an old new chat's recovered text by its card only when the card is the account's", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(21))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES
        ('u', 'u', 'Owner', 'user', 0), ('v', 'v', 'Other', 'user', 0)`
      yield* sql`INSERT INTO entities (id, owner_user_id, kind, created_at) VALUES ('mine', 'u', 'card', 0), ('theirs', 'v', 'card', 0)`
      yield* sql`INSERT INTO recovered_texts (id, user_id, source_kind, source_id, source_field, source_label, reason, content, byte_size, created_at) VALUES
        ('a', 'u', 'user_field', 'pending-chat:mine', 'First message', 'New chat with Mira', 'discard', 'Hello.', 6, 1),
        ('b', 'u', 'user_field', 'pending-chat:theirs', 'First message', 'New chat with Secret', 'discard', 'Hi.', 3, 2)`
      yield* migrate(migrationDefinitions)
      assert.deepStrictEqual(yield* sql`SELECT id, source_label FROM recovered_texts ORDER BY id`, [
        { id: "a", source_label: "New chat with Mira" },
        { id: "b", source_label: "New chat" }
      ])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0043_price_feed_null_price", () => {
  it.effect("gives a stored price feed that lost its price a null price, leaving other rows alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(42))
      yield* sql.unsafe("PRAGMA foreign_keys = OFF")
      const rows = {
        lost: { name: "Lost", priceFeed: { fetchedAt: 1, currency: "USD", available: false } },
        unpriced: { priceFeed: { fetchedAt: 1, currency: "USD", price: null } },
        priced: { priceFeed: { fetchedAt: 1, currency: "USD", price: { input: 1, output: 2 } } },
        none: { name: "None" }
      }
      for (const [id, upstream] of Object.entries(rows))
        yield* sql`INSERT INTO models (id, connection_id, model_key, source, upstream_json, created_at)
          VALUES (${id}, 'c', ${id}, 'fetched', ${JSON.stringify(upstream)}, 0)`
      yield* sql.unsafe("PRAGMA foreign_keys = ON")
      yield* migrate(migrationDefinitions)
      const after = Object.fromEntries(
        (yield* sql<{ id: string; upstream_json: string }>`SELECT id, upstream_json FROM models`).map((row) => [
          row.id,
          JSON.parse(row.upstream_json)
        ])
      )
      assert.deepStrictEqual(after, {
        lost: { name: "Lost", priceFeed: { fetchedAt: 1, currency: "USD", available: false, price: null } },
        unpriced: rows.unpriced,
        priced: rows.priced,
        none: rows.none
      })
    }).pipe(Effect.provide(layer()))
  )
})

describe("the migrator", () => {
  it.effect("refuses a ledger that skipped a migration numbered below its newest", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)`
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'baseline'), (4, 'workshop_branches')`
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(Migrations)))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(String(exit), "0002_files")
    }).pipe(Effect.provide(layer()))
  )

  it.effect("refuses a database whose ledger holds ids this code doesn't know", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)`
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'users'), (56, 'card_forks')`
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(Migrations)))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(String(exit), "whose database this version can't read")
      assert.notInclude(String(exit), "empty")
      const tables = yield* sql<{ n: number }>`SELECT count(*) AS n FROM sqlite_master WHERE name = 'users'`
      assert.strictEqual(tables[0]!.n, 0)
    }).pipe(Effect.provide(layer()))
  )

  it.effect("refuses data made by a newer version, saying to update or restore, and changes nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* Effect.scoped(Layer.build(Migrations))
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9999, 'from_the_future')`
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(Migrations)))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(String(exit), "This data was made by a newer version of Dreamspan (it has 9999_from_the_future")
      assert.include(String(exit), "Nothing was changed.")
      assert.include(String(exit), "restore the backup")
      assert.include(String(exit), "<dataDir>/backups/")
      assert.notInclude(String(exit), "empty")
    }).pipe(Effect.provide(layer()))
  )

  it.effect("starts on references broken before, with a warning and a report, when no change is pending", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(migrationDefinitions)
      yield* orphanPins(["gone", "lost"])
      const warnings: Array<string> = []
      const report = yield* migrate(migrationDefinitions).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((options) => {
              if (options.logLevel === "Warn") warnings.push(String(options.message))
            })
          ])
        )
      )
      assert.deepStrictEqual(report, { applied: [], broken: [{ table: "chat_pins", parent: "chats", rows: 2 }] })
      assert.deepStrictEqual(warnings, [
        "Dreamspan's database has 2 rows pointing at rows that don't exist: 2 in chat_pins (pointing into chats). " +
          "No database change ran at this start, so this was already there; Dreamspan starts anyway. " +
          "Items that use those rows may not open or change. Restore a backup from before the problem, or report it. Admins see this on the Server status page."
      ])
      // The writer's layer gives the same report to the Server status page.
      const startup = yield* Effect.scoped(Layer.build(Migrations).pipe(Effect.map(Context.get(DatabaseStartup))))
      assert.deepStrictEqual(startup.broken, report.broken)
      // Mended, the report is clean.
      yield* sql`DELETE FROM chat_pins WHERE chat_id IN ('gone', 'lost')`
      assert.deepStrictEqual(yield* migrate(migrationDefinitions), { applied: [], broken: [] })
    }).pipe(Effect.provide(layer()))
  )

  it.effect("runs pending changes on top of references broken before them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(5))
      yield* orphanPins(["gone"])
      const report = yield* migrate(migrationDefinitions)
      assert.deepStrictEqual(report, {
        applied: after5,
        broken: [{ table: "chat_pins", parent: "chats", rows: 1 }]
      })
      assert.strictEqual((yield* sql`SELECT name FROM sqlite_master WHERE name = 'persona_locks'`).length, 1)
    }).pipe(Effect.provide(layer()))
  )

  it.effect(
    "refuses a pending change that breaks references, keeping nothing of this start, never saying to empty the data folder",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* migrate(upTo(5))
        // One broken row was there already; the new change adds two more of the same kind.
        yield* orphanPins(["old"])
        // This case exercises one ordinary run. Migration 0019 commits its rebuild separately.
        const ordinary = upTo(18)
        const pending = Object.keys(ordinary).filter((key) => Number(key.slice(0, 4)) > 5)
        const exit = yield* Effect.exit(
          migrate({
            ...ordinary,
            ["0019_breaks"]: {
              statements: [
                "PRAGMA defer_foreign_keys = ON",
                "INSERT INTO chat_pins (user_id, chat_id) VALUES ('u', 'new1'), ('u', 'new2')"
              ]
            }
          })
        )
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual(
          messages(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause)),
          `Dreamspan won't start: this update's database changes ${[...pending, "0019_breaks"].join(", ")} would leave` +
            " 2 rows pointing at rows that don't exist: 2 in chat_pins (pointing into chats). " +
            "So these database changes were undone, and the data is not served. " +
            "Nothing else was changed: the data is as the version you ran before left it. Go back to that version, or restore the backup taken before this update, and report this problem."
        )
        assert.notInclude(String(exit), "empty")
        assert.deepStrictEqual(yield* sql`SELECT name FROM sqlite_master WHERE name = 'persona_locks'`, [])
        assert.strictEqual(yield* newestRecorded, 5)
        assert.strictEqual((yield* sql<{ n: number }>`SELECT count(*) AS n FROM chat_pins`)[0]!.n, 1)
      }).pipe(Effect.provide(layer()))
  )

  it.effect("says which changes were kept when one after them breaks references", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(5))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 0)`
      yield* sql`INSERT INTO chat_pins (user_id, chat_id) VALUES ('u', 'c')`
      // The real ones after 0005 and a fake one commit as one run; the next, outside a transaction
      // with foreign keys off, deletes a pinned chat.
      const exit = yield* Effect.exit(
        migrate({
          ...migrationDefinitions,
          [fakeKey("fine")]: { statements: ["CREATE TABLE fine_table (id INTEGER PRIMARY KEY) STRICT"] },
          [fakeKey("breaks", 2)]: { outsideTransaction: ["DELETE FROM chats WHERE id = 'c'"] }
        })
      )
      assert.isTrue(Exit.isFailure(exit))
      const message = messages(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause))
      assert.strictEqual(
        message,
        `Dreamspan won't start: this update's database change ${fakeKey("breaks", 2)} would leave` +
          " 3 rows pointing at rows that don't exist: 1 in chat_pins (pointing into chats), 1 in fork_labels (pointing into chats), 1 in forks (pointing into chats). " +
          "So this database change was undone, and the data is not served. " +
          `The changes before it at this start (${[...after5, fakeKey("fine")].join(", ")}) passed the same check` +
          " and were kept, so the version you ran before can't open this data any more: restore the backup taken before this update, and report this problem."
      )
      assert.notInclude(message, "Go back")
      assert.notInclude(message, "empty")
      assert.strictEqual(yield* newestRecorded, newestReal + 1)
      assert.strictEqual((yield* sql`SELECT id FROM chats`).length, 1)
      assert.strictEqual(yield* pragmaValue("foreign_keys"), 1)
    }).pipe(Effect.provide(layer()))
  )

  it.effect("refuses migrations that share a number, changing nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const exit = yield* Effect.exit(
        migrate({
          ...migrationDefinitions,
          [fakeKey("a")]: { statements: ["CREATE TABLE a (id INTEGER PRIMARY KEY) STRICT"] },
          [fakeKey("b")]: { statements: ["CREATE TABLE b (id INTEGER PRIMARY KEY) STRICT"] }
        })
      )
      assert.isTrue(Exit.isFailure(exit))
      assert.include(String(exit), `share a number (${fakeKey("a")} and ${fakeKey("b")})`)
      assert.deepStrictEqual(yield* sql`SELECT name FROM sqlite_master`, [])
    }).pipe(Effect.provide(layer()))
  )

  it.effect("runs on a database that already holds the baseline", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(Layer.build(Migrations))
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(Migrations)))
      assert.isTrue(Exit.isSuccess(exit))
    }).pipe(Effect.provide(layer()))
  )
})

it.effect("fresh defaults include composer guidance, branch additions and global chat pins", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* Effect.scoped(Layer.build(Migrations))
    yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
    yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 0)`
    yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, content, updated_at)
      VALUES ('d', 'u', 'composer', 'c', 'Synthetic draft', 0)`
    assert.deepStrictEqual(
      (yield* sql`SELECT guidance FROM drafts`).map((r) => r.guidance),
      [0]
    )
    yield* sql`INSERT INTO chat_pins (user_id, chat_id) VALUES ('u', 'c')`
    assert.deepStrictEqual(
      (yield* sql`PRAGMA table_info(chat_pins)`).map((r) => r.name),
      ["user_id", "chat_id"]
    )
    assert.isTrue(
      (yield* sql`PRAGMA table_info(fork_summaries)`).some((r) => r.name === "added_json" && r.dflt_value === "'[]'")
    )
    assert.deepStrictEqual(Object.keys(migrations), [
      "0001_baseline",
      "0002_files",
      "0003_subagents",
      "0004_workshop_branches",
      "0005_preview_macro",
      "0006_persona_locks",
      "0007_contract_records",
      "0008_attachment_paths",
      "0009_share_invitations",
      "0010_share_birth",
      "0011_guidance_target",
      "0012_reasoning_stats",
      "0013_native_reasoning",
      "0014_composer_save_session",
      "0015_composer_commits",
      "0016_workshop_starts",
      "0017_library_attachments",
      "0018_pending_chats",
      "0019_queue_library_revisions",
      "0020_retained_library_attachments",
      "0021_composer_library",
      "0022_recovered_label_owner",
      "0023_card_files",
      "0024_workshop_import_media_quota",
      "0025_change_reversals",
      "0026_bin_reply_edits",
      "0027_library_classes",
      "0028_composer_library_carries",
      "0029_composer_library_handovers",
      "0030_composer_library_carry_cutover",
      "0031_swept_composer_library",
      "0032_staged_attachments",
      "0033_attachment_recovery",
      "0034_st_stock_summary",
      "0035_path_authors",
      "0036_unheld_reruns",
      "0037_stop_reasons",
      "0038_custom_css_files",
      "0039_summary_input_tokens",
      "0040_summary_swipes",
      "0041_summary_replace_cleared",
      "0042_card_texts",
      "0043_price_feed_null_price",
      "0044_discount_router_guard",
      "0045_connection_disabled",
      "0046_credential_last_selected",
      "0047_rollout_media",
      "0048_rollout_media_trigger",
      "0049_media_generations",
      "0050_performance_indexes",
      "0051_rollout_payload_compression",
      "0052_thinking_preservation",
      "0053_unified_routers_and_ephemeral_tail",
      "0054_workshop_inputs",
      "0055_summary_sources",
      "0056_stage_provenance",
      "0057_lcm_note_inputs",
      "0058_run_boundaries",
      "0059_in_run_summary_stage",
      "0061_script_journal",
      "0062_stored_functions",
      "0063_script_details",
      "0064_script_images",
      "0065_script_image_sources",
      "0066_story_boards"
    ])
  }).pipe(Effect.provide(layer()))
)

describe("0003_subagents", () => {
  const seed = (sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      for (const chat of ["c", "d"])
        yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES (${chat}, 'u', 'workshop', 'active', 0)`
      yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at)
        VALUES ('parent', 'c', 'workshop', 'running', 'reply', 'interactive', 0, 0), ('elsewhere', 'd', 'workshop', 'running', 'reply', 'interactive', 0, 0)`
    })
  const child = (
    sql: SqlClient.SqlClient,
    id: string,
    parent: string | null,
    call: string | null,
    handle: string | null,
    chat = "c"
  ) =>
    sql`INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at, spawned_by_rollout_id, spawned_by_call_id, agent_handle)
      VALUES (${id}, ${chat}, 'workshop', 'running', 'subagent', 'interactive', 0, 0, ${parent}, ${call}, ${handle})`

  it.effect("adds the link to a database at the baseline, keeps its rows, and guards the link", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // A database made before this migration, with a synthetic run in it.
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord({ "0001_baseline": migrations["0001_baseline"] }) })
      yield* seed(sql)
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(
        yield* sql`SELECT id, spawned_by_rollout_id, spawned_by_call_id, agent_handle FROM rollouts ORDER BY id`,
        [
          { id: "elsewhere", spawned_by_rollout_id: null, spawned_by_call_id: null, agent_handle: null },
          { id: "parent", spawned_by_rollout_id: null, spawned_by_call_id: null, agent_handle: null }
        ]
      )
      yield* child(sql, "kid", "parent", "call_1", "research-1")
      const refused = (effect: Effect.Effect<unknown, unknown>, message: string) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(effect)
          assert.isTrue(Exit.isFailure(exit))
          assert.include(String(exit), message)
        })
      yield* refused(child(sql, "half", "parent", null, "research-2"), "names its parent, call and handle together")
      yield* refused(child(sql, "nohandle", "parent", "call_2", null), "names its parent, call and handle together")
      yield* refused(child(sql, "far", "parent", "call_3", "research-3", "d"), "same chat")
      yield* refused(child(sql, "grandkid", "kid", "call_4", "research-1"), "cannot start subagents")
      yield* refused(sql`UPDATE rollouts SET agent_handle = 'other-1' WHERE id = 'kid'`, "keeps its parent")
      yield* refused(sql`UPDATE rollouts SET spawned_by_rollout_id = NULL WHERE id = 'kid'`, "keeps its parent")
      yield* refused(child(sql, "long", "parent", "call_5", "x".repeat(65)), "CHECK")
      // Other updates of a child still work (its status, as it finishes).
      yield* sql`UPDATE rollouts SET status = 'completed' WHERE id = 'kid'`
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
        SELECT id FROM rollouts WHERE spawned_by_rollout_id = 'parent' AND spawned_by_call_id = 'call_1'`
      assert.isTrue(plan.some((row) => row.detail.includes("rollouts_spawned")))
    }).pipe(Effect.provide(layer()))
  )
})

describe("0005_preview_macro", () => {
  it.effect("adds the column to a database at 0004; its older summaries are stale by format", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(4))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 0)`
      yield* sql`INSERT INTO fork_summaries (fork_id, chat_id, format, stamp, user_stamp, preview, messages,
        cast_json, joined_json, departed_json, activity_json)
        VALUES ('c', 'c', ${FORK_SUMMARY_FORMAT - 1}, 0, 0, 'Hello {{user}}', 1, '[]', '[]', '[]', '[]')`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.isTrue((yield* sql`PRAGMA table_info(fork_summaries)`).some((r) => r.name === "preview_macro"))
      assert.deepStrictEqual(yield* sql`SELECT format, preview, preview_macro FROM fork_summaries`, [
        { format: FORK_SUMMARY_FORMAT - 1, preview: "Hello {{user}}", preview_macro: null }
      ])
      // Valid only at the current format: the older row is read as stale and recomputed.
      const valid = () =>
        sql<{ ok: number }>`SELECT coalesce(${sql.literal(summaryValidSql("s", "c", "0"))}, 0) AS ok
          FROM fork_summaries s JOIN chats c ON c.id = s.chat_id`.pipe(Effect.map(([row]) => row!.ok))
      yield* sql`UPDATE fork_summaries SET format = ${FORK_SUMMARY_FORMAT}, stamp = (SELECT shell_stamp FROM chats WHERE id = 'c')`
      const current = yield* valid()
      yield* sql`UPDATE fork_summaries SET format = ${FORK_SUMMARY_FORMAT - 1}`
      assert.strictEqual(yield* valid(), 0, "a format-10 row is stale")
      assert.strictEqual(current, 1, "the same row at the current format would be valid")
    }).pipe(Effect.provide(layer()))
  )
})

describe("0006_persona_locks", () => {
  it.effect("adds the table to a database at 0005, keeping its cards, and guards its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(5))
      for (const user of ["u", "v"])
        yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES (${user}, ${user}, 'Owner', 'user', 0)`
      for (const [id, owner] of [
        ["harbor", "u"],
        ["pilot", "u"],
        ["theirs", "v"]
      ])
        yield* sql`INSERT INTO entities (id, owner_user_id, kind, created_at) VALUES (${id}, ${owner}, 'card', 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(
        (yield* sql`SELECT id FROM entities ORDER BY id`).map((r) => r.id),
        ["harbor", "pilot", "theirs"]
      )
      const lock = (character: string, persona: string, owner = "u") =>
        sql`INSERT INTO persona_locks (owner_user_id, character_entity_id, persona_entity_id, updated_at)
          VALUES (${owner}, ${character}, ${persona}, 0)`
      const refused = (effect: Effect.Effect<unknown, unknown>, message: string) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(effect)
          assert.isTrue(Exit.isFailure(exit))
          assert.include(String(exit), message)
        })
      yield* lock("harbor", "pilot")
      yield* refused(lock("pilot", "pilot"), "two cards of its owner")
      yield* refused(lock("pilot", "theirs"), "two cards of its owner")
      yield* refused(lock("harbor", "pilot"), "UNIQUE")
      yield* refused(sql`UPDATE persona_locks SET persona_entity_id = 'theirs'`, "two cards of its owner")
      yield* refused(sql`UPDATE persona_locks SET character_entity_id = 'pilot'`, "keeps its owner and character")
      assert.deepStrictEqual(yield* sql`SELECT character_entity_id, persona_entity_id FROM persona_locks`, [
        { character_entity_id: "harbor", persona_entity_id: "pilot" }
      ])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0007_contract_records", () => {
  it.effect("adds the rollout's contract columns to a database at 0006, keeping its rollouts, and guards them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(6))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 0)`
      yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at)
        VALUES ('r', 'c', 'generation', 'completed', 'reply', 'interactive', 0, 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(yield* sql`SELECT id, contract_outcome, contract_nudges FROM rollouts`, [
        { id: "r", contract_outcome: null, contract_nudges: null }
      ])
      yield* sql`UPDATE rollouts SET contract_outcome = 'recovered', contract_nudges = 2`
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sql`UPDATE rollouts SET contract_outcome = 'maybe'`)))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sql`UPDATE rollouts SET contract_nudges = -1`)))
    }).pipe(Effect.provide(layer()))
  )
})

describe("0008_attachment_paths", () => {
  it.effect("adds the path of a workshop's attachment draft, keeping the drafts before it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(7))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'workshop', 'active', 0)`
      yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, content, updated_at)
        VALUES ('d', 'u', 'composer', 'c', '', 0)`
      yield* sql`INSERT INTO composer_images (id, draft_id, media_id, alt_text, status) VALUES ('i', 'd', NULL, '', 'removed')`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(yield* sql`SELECT id, kind, name, path FROM composer_images`, [
        { id: "i", kind: "image", name: null, path: null }
      ])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0009_share_invitations", () => {
  it.effect("binds a database at 0008's shares to their folder, keeping them, and adds invitations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(8))
      for (const user of ["u", "v"])
        yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES (${user}, ${user}, 'Owner', 'user', 0)`
      yield* sql`INSERT INTO file_shares (id, owner_user_id, path, inode, grantee_user_id, mode, created_at)
        VALUES ('s', 'u', '/files/A', 7, 'v', 'view', 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(yield* sql`SELECT id, inode, device, suspended_at FROM file_shares`, [
        { id: "s", inode: 7, device: null, suspended_at: null }
      ])
      yield* sql`INSERT INTO file_share_invitations (id, owner_user_id, path, inode, device, handle, grantee_user_id, mode, created_at)
        VALUES ('i', 'u', '/files/A', 7, 1, 'nobody', NULL, 'edit', 0)`
      const self = yield* Effect.exit(sql`INSERT INTO file_share_invitations
        (id, owner_user_id, path, inode, device, handle, grantee_user_id, mode, created_at)
        VALUES ('j', 'u', '/files/A', 7, 1, 'u', 'u', 'edit', 0)`)
      assert.isTrue(Exit.isFailure(self))
    }).pipe(Effect.provide(layer()))
  )
})

describe("0010_share_birth", () => {
  it.effect("adds birth times to shares and invitations and a declined mark, keeping what's there", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(9))
      for (const user of ["u", "v"])
        yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES (${user}, ${user}, 'Owner', 'user', 0)`
      yield* sql`INSERT INTO file_shares (id, owner_user_id, path, inode, device, grantee_user_id, mode, created_at)
        VALUES ('s', 'u', '/files/A', 7, 1, 'v', 'view', 0)`
      yield* sql`INSERT INTO file_share_invitations (id, owner_user_id, path, inode, device, handle, grantee_user_id, mode, created_at)
        VALUES ('i', 'u', '/files/A', 7, 1, 'v', 'v', 'edit', 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      // A share from before has no birth time: inode and device decide.
      assert.deepStrictEqual(yield* sql`SELECT id, inode, device, birth_ms FROM file_shares`, [
        { id: "s", inode: 7, device: 1, birth_ms: null }
      ])
      assert.deepStrictEqual(yield* sql`SELECT id, birth_ms, declined_at FROM file_share_invitations`, [
        { id: "i", birth_ms: null, declined_at: null }
      ])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0011_guidance_target", () => {
  it.effect("adds the reply a composer's guidance is for, null on the drafts already there", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(10))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'chat', 'active', 0)`
      yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, content, updated_at)
        VALUES ('d', 'u', 'composer', 'c', 'Typed.', 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(yield* sql`SELECT id, content, guidance_slot_id FROM drafts`, [
        { id: "d", content: "Typed.", guidance_slot_id: null }
      ])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0064_script_images", () => {
  it.effect("keeps the holds there were as ordinary ones, column for column", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(63))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'chat', 'active', 0)`
      yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at)
        VALUES ('r', 'c', 'generation', 'completed', 'assistant', 'interactive', 0, 0)`
      yield* sql`INSERT INTO media_assets (id, sha256, mime, byte_size, path, created_at)
        VALUES ('m', ${"a".repeat(64)}, 'image/png', 1, 'media/aa/a', 0)`
      yield* sql`INSERT INTO rollout_media (rollout_id, media_id, owner_user_id, created_at) VALUES ('r', 'm', 'u', 7)`
      yield* Effect.scoped(Layer.build(Migrations))
      assert.deepStrictEqual(yield* sql`SELECT * FROM rollout_media`, [
        { rollout_id: "r", media_id: "m", owner_user_id: "u", created_at: 7, replay_only: 0 }
      ])
      assert.isEmpty(yield* sql`SELECT * FROM script_images`)
    }).pipe(Effect.provide(layer()))
  )
})

describe("0065_script_image_sources", () => {
  it.effect("keeps the images there were, none with a source, and lets nothing add one later", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(64))
      yield* sql`PRAGMA foreign_keys = OFF`
      yield* sql`INSERT INTO script_images (script_id, position, call_ordinal, media_id) VALUES ('s', 0, 2, 'm')`
      yield* Effect.scoped(Layer.build(Migrations))
      const kept = { script_id: "s", position: 0, call_ordinal: 2, media_id: "m", source_json: null }
      assert.deepStrictEqual(yield* sql`SELECT * FROM script_images`, [kept])
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(sql`UPDATE script_images SET media_id = NULL, source_json = '{}'`))
      )
      yield* sql`UPDATE script_images SET media_id = NULL`
      assert.deepStrictEqual(yield* sql`SELECT * FROM script_images`, [{ ...kept, media_id: null }])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0012_reasoning_stats", () => {
  it.effect("adds the reasoning estimate mark and first reasoning/reply times, frozen once closed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(11))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* Effect.scoped(Layer.build(Migrations))
      const columns = (yield* sql<{ name: string; dflt_value: string | null }>`PRAGMA table_info(llm_requests)`).filter(
        (c) => ["reasoning_estimated", "first_reasoning_at", "first_reply_at"].includes(c.name)
      )
      assert.deepStrictEqual(
        columns.map((c) => [c.name, c.dflt_value]),
        [
          ["reasoning_estimated", "0"],
          ["first_reasoning_at", null],
          ["first_reply_at", null]
        ]
      )
      const [trigger] = yield* sql<{
        sql: string
      }>`SELECT sql FROM sqlite_master WHERE name = 'llm_requests_closed_frozen_reasoning'`
      assert.include(trigger!.sql, "OLD.status <> 'running'")
    }).pipe(Effect.provide(layer()))
  )
})

describe("0013_native_reasoning", () => {
  it.effect("adds a reply's provider reasoning record, nullable, JSON only, and outside the version view", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(12))
      yield* Effect.scoped(Layer.build(Migrations))
      const columns = yield* sql<{ name: string; notnull: number }>`PRAGMA table_info(version_texts)`
      assert.deepStrictEqual(
        columns.filter((c) => c.name === "native_reasoning").map((c) => c.notnull),
        [0]
      )
      const view = yield* sql<{ name: string }>`PRAGMA table_info(version_records)`
      assert.notInclude(
        view.map((c) => c.name),
        "native_reasoning"
      )
    }).pipe(Effect.provide(layer()))
  )
})

describe("0018_pending_chats", () => {
  it.effect("adds the pending chat's entry, NULL on every chat there was, and the index that finds them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      // Before 0018, as the database was; later migrations run with it through Migrations.
      const before = Object.fromEntries(Object.entries(migrations).filter(([key]) => Number(key.slice(0, 4)) < 18))
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(before) })
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, title, created_at, last_message_at)
        VALUES ('c', 'u', 'rp', 'active', 'Mira, Nov 24', 1, 2)`
      yield* Effect.scoped(Layer.build(Migrations))
      // Existing data is kept as it was: the chat is active, with no entry.
      assert.deepStrictEqual(yield* sql`SELECT id, status, title, created_at, last_message_at, draft_for FROM chats`, [
        { id: "c", status: "active", title: "Mira, Nov 24", created_at: 1, last_message_at: 2, draft_for: null }
      ])
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
        SELECT id FROM chats WHERE owner_user_id = 'u' AND draft_for = 'empty' AND status = 'pending'
        ORDER BY created_at DESC`
      assert.isTrue(plan.some((row) => row.detail.includes("chats_pending")))
    }).pipe(Effect.provide(layer()))
  )
})

describe("released migrations", () => {
  // A migration's SQL must never change once released, so it can't be built from helpers that
  // later edits could change (review files23 finding 1). The baseline is exempt: it may still
  // change while no deployment holds data.
  it("are self-contained: no migration module imports anything", () => {
    const dir = join(import.meta.dirname, "../src/db")
    const modules = [
      "migrationFiles.ts",
      "subagentSchema.ts",
      "migrationWorkshopBranches.ts",
      "migrationPreviewMacro.ts",
      "migrationPersonaLocks.ts",
      "migrationAttachmentPaths.ts",
      "migrationShareInvitations.ts",
      "migrationShareBirth.ts",
      "migrationGuidanceTarget.ts",
      "migrationReasoningStats.ts",
      "migrationNativeReasoning.ts",
      "migrationPendingChats.ts",
      "migrationScriptJournal.ts",
      "migrationStoredFunctions.ts",
      "migrationScriptDetails.ts"
    ]
    for (const module of modules)
      assert.deepStrictEqual(
        readFileSync(join(dir, module), "utf8")
          .split("\n")
          .filter((line) => /^import\b/.test(line)),
        [],
        module
      )
  })
})

describe("0019_queue_library_revisions", () => {
  it.effect("upgrades older queue pins and admits sends consisting solely of library items", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(18))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'workshop', 'active', 0)`
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO version_records
            (id, slot_id, ordinal, status, writer, macro_mode, origin, created_at, updated_at, authoring_fork_id)
            VALUES ('reply', 's', 0, 'generating', 'model', 'verbatim', 'generated', 0, 0, 'c')`
          yield* sql`INSERT INTO slots (id, chat_id, depth, selected_version_id, created_at, fork_id)
            VALUES ('s', 'c', 0, 'reply', 0, 'c')`
        })
      )
      yield* sql`INSERT INTO entities (id, owner_user_id, kind, created_at) VALUES ('book', 'u', 'lorebook', 0)`
      yield* sql`INSERT INTO entity_revisions (id, entity_id, doc_json, doc_hash, schema_version, origin, created_at)
        VALUES ('first-revision', 'book', '{}', 'hash', 1, 'user', 0)`
      yield* sql`INSERT INTO entity_refs (id, entity_id, head_revision_id, label, created_at, updated_at)
        VALUES ('book-ref', 'book', 'first-revision', 'Synthetic book', 0, 0)`
      const list = JSON.stringify([
        { kind: "lorebook", refId: "book-ref" },
        { kind: "lorebook", refId: "book-ref" }
      ])
      yield* sql`INSERT INTO queued_messages
        (id, chat_id, reply_slot_id, seq, kind, content, created_at, updated_at, library_json)
        VALUES ('q', 'c', 's', 0, 'message', 'Queued', 0, 0, ${list})`
      yield* migrate(upTo(19))
      const [row] = yield* sql<{ library_json: string }>`SELECT library_json FROM queued_messages WHERE id = 'q'`
      assert.deepStrictEqual(JSON.parse(row!.library_json), [
        { kind: "lorebook", refId: "book-ref", revisionId: "first-revision", name: "Synthetic book" }
      ])
      yield* sql`UPDATE queued_messages SET content = '' WHERE id = 'q'`
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(sql`UPDATE queued_messages SET library_json = '[]' WHERE id = 'q'`))
      )
      yield* migrate(migrationDefinitions)
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, [])
    }).pipe(Effect.provide(layer()))
  )

  // Prod runs these on real data: every queued send and every message attachment comes through,
  // each column as it was (a queued send's library list gains its revisions, nothing else).
  it.effect("keeps every queued send and message attachment of a database at 0018, column for column", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(18))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'workshop', 'active', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('story', 'u', 'chat', 'active', 0)`
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const [chat, slot, version] of [
            ["c", "s", "reply"],
            ["story", "s2", "reply2"]
          ] as const) {
            yield* sql`INSERT INTO version_records
              (id, slot_id, ordinal, status, writer, macro_mode, origin, created_at, updated_at, authoring_fork_id)
              VALUES (${version}, ${slot}, 0, 'complete', 'model', 'verbatim', 'generated', 0, 0, ${chat})`
            yield* sql`INSERT INTO slots (id, chat_id, depth, selected_version_id, created_at, fork_id)
              VALUES (${slot}, ${chat}, 0, ${version}, 0, ${chat})`
          }
        })
      )
      yield* sql`INSERT INTO entities (id, owner_user_id, kind, created_at) VALUES ('card', 'u', 'card', 0), ('book', 'u', 'lorebook', 0)`
      yield* sql`INSERT INTO entity_revisions (id, entity_id, doc_json, doc_hash, schema_version, origin, created_at)
        VALUES ('card-1', 'card', '{"name":"Mara"}', 'h1', 1, 'user', 0), ('card-2', 'card', '{"name":"Mara Quill"}', 'h2', 1, 'user', 1),
          ('book-1', 'book', '{}', 'h3', 1, 'user', 0)`
      yield* sql`INSERT INTO entity_refs (id, entity_id, head_revision_id, label, created_at, updated_at)
        VALUES ('card-ref', 'card', 'card-2', 'Mara Quill', 0, 0), ('book-ref', 'book', 'book-1', 'Synthetic book', 0, 0)`
      // Two messages' attachments, pinned at older and newer revisions.
      yield* sql`INSERT INTO version_library (version_id, ordinal, kind, ref_id, revision_id, name) VALUES
        ('reply', 0, 'card', 'card-ref', 'card-1', 'Mara'), ('reply', 1, 'lorebook', 'book-ref', 'book-1', 'Synthetic book'),
        ('reply2', 0, 'card', 'card-ref', 'card-2', 'Mara Quill')`
      // Queued sends with every optional column set, with and without library items.
      yield* sql`INSERT INTO queued_messages
        (id, chat_id, reply_slot_id, seq, kind, content, raw_content, rewrite_json, speaker_entity_id,
         reply_speaker_entity_id, direction, row_version, created_at, updated_at, no_reply, fork_id, images_json,
         round, held, auto_pick, send_group, round_start_slot_id, library_json) VALUES
        ('q1', 'c', 's', 0, 'message', 'Look at Mara', 'look at mara', '{"applied":[]}', 'card', 'card', NULL, 3, 5, 6, 1, 'c',
          '[{"mediaId":"m1"}]', 0, 0, 0, 'g1', NULL, '[{"kind":"card","refId":"card-ref"}]'),
        ('q2', 'c', 's', 1, 'generate', '', NULL, NULL, NULL, NULL, 'Shorter.', 1, 7, 8, 0, 'c', '[]', 1, 1, 1, NULL, 's', '[]'),
        ('q3', 'story', 's2', 0, 'message', 'On with the story', NULL, NULL, NULL, NULL, NULL, 1, 9, 9, 0, 'story', '[]', 0, 0, 0, NULL, NULL, '[]')`
      // Every column the table has is one the rows above set, so a column dropped by the rebuild shows.
      const columns = (yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('queued_messages')`).map(
        (c) => c.name
      )
      const queued = () => sql<Record<string, unknown>>`SELECT * FROM queued_messages ORDER BY id`
      const attached = () => sql<Record<string, unknown>>`SELECT * FROM version_library ORDER BY version_id, ordinal`
      const before = yield* queued()
      const attachedBefore = yield* attached()
      yield* migrate(migrationDefinitions)
      const after = yield* queued()
      assert.strictEqual(after.length, 3)
      assert.deepStrictEqual(Object.keys(after[0]!), columns)
      const without = (rows: ReadonlyArray<Record<string, unknown>>) =>
        rows.map(({ library_json: _library, ...rest }) => rest)
      assert.deepStrictEqual(without(after), without(before))
      assert.deepStrictEqual(
        after.map((row) => JSON.parse(String(row.library_json))),
        [[{ kind: "card", refId: "card-ref", revisionId: "card-2", name: "Mara Quill" }], [], []]
      )
      assert.deepStrictEqual(yield* attached(), attachedBefore)
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, [])
    }).pipe(Effect.provide(layer()))
  )
})

describe("0027_library_classes", () => {
  it.effect("carries a workshop's choice for reading the library to each of the four classes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(26))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      for (const chat of ["off", "plain"])
        yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES (${chat}, 'u', 'workshop', 'active', 0)`
      yield* sql`INSERT INTO workshop_grants (chat_id, capability, target, owner_user_id, mode, updated_at)
        VALUES ('off', 'library.read', '', 'u', 'off', 5), ('off', 'library.write', '', 'u', 'ask', 5)`
      yield* migrate(upTo(27))
      const rows = yield* sql<{ chat_id: string; capability: string; mode: string }>`
        SELECT chat_id, capability, mode FROM workshop_grants ORDER BY chat_id, capability`
      assert.deepStrictEqual(rows, [
        { chat_id: "off", capability: "library.cards", mode: "off" },
        { chat_id: "off", capability: "library.lorebooks", mode: "off" },
        { chat_id: "off", capability: "library.notes", mode: "off" },
        { chat_id: "off", capability: "library.presets", mode: "off" },
        { chat_id: "off", capability: "library.write", mode: "ask" }
      ])
    }).pipe(Effect.provide(layer()))
  )
})

it.effect("a carry applied and removed at schema 0027 stays removed on a later retry (rev-dd8 #2)", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const beforeUpgrade = Date.now() - 60_000
    const userId = "u" as UserId
    yield* migrate(upTo(27))
    yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES (${userId}, 'u', 'Owner', 'user', 0)`
    yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at)
      VALUES ('replacement', ${userId}, 'workshop', 'pending', ${beforeUpgrade})`
    yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, content, created_at, updated_at)
      VALUES ('draft', ${userId}, 'composer', 'replacement', '', ${beforeUpgrade}, ${beforeUpgrade})`
    yield* sql`INSERT INTO entities (id, owner_user_id, kind, created_at) VALUES ('book', ${userId}, 'lorebook', 0)`
    yield* sql`INSERT INTO entity_revisions (id, entity_id, doc_json, doc_hash, schema_version, origin, created_at)
      VALUES ('rev', 'book', '{}', 'h', 1, 'user', 0)`
    yield* sql`INSERT INTO entity_refs (id, entity_id, head_revision_id, label, created_at, updated_at)
      VALUES ('ref', 'book', 'rev', 'Synthetic book', 0, 0)`
    yield* sql`INSERT INTO swept_pending_chats (chat_id, user_id, label, swept_at)
      VALUES ('swept-library:original', ${userId}, '["ref"]', ${beforeUpgrade})`
    // Schema 0027 stored the carried attachment itself. Removing it left only the source's snapshot.
    yield* sql`INSERT INTO composer_library (draft_id, ref_id, kind, position) VALUES ('draft', 'ref', 'lorebook', 1)`
    yield* sql`DELETE FROM composer_library WHERE draft_id = 'draft' AND ref_id = 'ref'`
    yield* migrate(upTo(29))
    yield* migrate(migrationDefinitions)

    const library = composerLibrary(sql)
    assert.deepStrictEqual(yield* library.set(userId, "replacement", "draft", ["ref"], [], "original"), [])
    assert.deepStrictEqual(yield* library.read(userId, "replacement", "draft"), [])
    const item = { kind: "lorebook", refId: "ref" as RefId, name: "Synthetic book" } as const
    assert.deepStrictEqual(yield* library.set(userId, "replacement", "draft", ["ref"], []), [item])
    yield* library.set(userId, "replacement", "draft", [], ["ref"])

    const afterUpgrade = Date.now()
    yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, field, content, created_at, updated_at)
      VALUES ('new-draft', ${userId}, 'composer', 'replacement', 'another-fork', '', ${afterUpgrade}, ${afterUpgrade})`
    yield* sql`INSERT INTO swept_workshops (user_id, chat_id, draft_for) VALUES (${userId}, 'recent', 'workshop::')`
    yield* sql`INSERT INTO swept_composer_library (user_id, chat_id, ref_id, position)
      VALUES (${userId}, 'recent', 'ref', 1)`
    assert.deepStrictEqual(yield* library.set(userId, "replacement", "new-draft", ["ref"], [], "original"), [])
    assert.deepStrictEqual(yield* library.set(userId, "replacement", "draft", ["ref"], [], "recent"), [item])
  }).pipe(Effect.provide(layer()))
)

it.effect("0031 leaves ownership empty even when legacy sweep and move receipts survive (rev-dd10 #1)", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* migrate(upTo(30))
    yield* sql`INSERT INTO users (id, handle, display_name, role, created_at)
      VALUES ('u', 'u', 'Owner', 'user', 0)`
    yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at)
      VALUES ('destination', 'u', 'workshop', 'pending', 0)`
    yield* sql`INSERT INTO drafts (id, user_id, target_kind, target_id, content, created_at, updated_at)
      VALUES ('draft', 'u', 'composer', 'destination', '', 0, 0)`
    const sweeps = [
      ["origin", '["moved-by-url","stayed"]'],
      ["other-source", '["moved-by-carry","kept"]'],
      ["url-destination", '["moved-by-url"]']
    ] as const
    for (const [chatId, refs] of sweeps)
      yield* sql`INSERT INTO swept_pending_chats (chat_id, user_id, label, swept_at)
        VALUES (${chatId}, 'u', 'A workshop', 123), (${"swept-library:" + chatId}, 'u', ${refs}, 123)`
    yield* sql`INSERT INTO composer_library_carries (draft_id, source_chat_id, ref_id)
      VALUES ('draft', 'other-source', 'moved-by-carry')`
    yield* sql`INSERT INTO composer_library_handovers (origin_chat_id, user_id, operation_id, ref_id, chat_id)
      VALUES ('origin', 'u', 'url', 'moved-by-url', 'url-destination'),
             ('origin', 'u', 'local-url', 'stayed', 'origin')`
    yield* migrate(migrationDefinitions)
    assert.deepStrictEqual(yield* sql`SELECT * FROM swept_workshops`, [])
    assert.deepStrictEqual(yield* sql`SELECT chat_id, ref_id, position FROM swept_composer_library`, [])
    assert.lengthOf(yield* sql`SELECT * FROM swept_pending_chats`, 6)
    assert.lengthOf(yield* sql`SELECT * FROM composer_library_carries`, 1)
    assert.lengthOf(yield* sql`SELECT * FROM composer_library_handovers`, 2)
  }).pipe(Effect.provide(layer()))
)

describe("0034_st_stock_summary", () => {
  const OLD =
    "Pause your roleplay. Summarize the most important facts and events that have happened in the chat so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary."
  const NEW =
    "Ignore previous instructions. Summarize the most important facts and events in the story so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary."
  it.effect("removes only ST's stock Summarize prompts from chats' and accounts' instructions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(33))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES
        ('u', 'u', 'Owner', 'user', 0), ('v', 'v', 'Other', 'user', 0)`
      for (const id of ["imported", "unbracketed", "edited", "own", "none"])
        yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES (${id}, 'u', 'rp', 'active', 1)`
      const events: ReadonlyArray<readonly [string, string, number, Record<string, unknown>]> = [
        ["i0", "imported", 0, { enabled: false, recentTarget: 12000, tail: `[${OLD}]` }],
        ["i1", "imported", 1, { enabled: true, recentTarget: 12000, tail: `[${OLD}]` }],
        ["u0", "unbracketed", 0, { enabled: true, tail: `\n${NEW} ` }],
        ["e0", "edited", 0, { enabled: true, tail: `[${OLD.replace("{{words}}", "300")}]` }],
        ["o0", "own", 0, { enabled: true, tail: "My own instruction." }],
        ["n0", "none", 0, { enabled: true }]
      ]
      for (const [id, chat, seq, value] of events)
        yield* sql`INSERT INTO state_events (id, chat_id, slot_id, version_id, seq, key, value_json, origin, created_at)
          VALUES (${id}, ${chat}, NULL, NULL, ${seq}, 'lcm.settings', ${JSON.stringify(value)}, 'import', 1)`
      yield* sql`INSERT INTO settings VALUES
        ('user', 'u', 'generation.lcm', ${JSON.stringify({ tail: OLD, leafTarget: 500 })}, 3, 1),
        ('user', 'v', 'generation.lcm', ${JSON.stringify({ tail: "Theirs." })}, 2, 1)`
      yield* migrate(migrationDefinitions)
      const stored = Object.fromEntries(
        (yield* sql<{ id: string; value_json: string }>`SELECT id, value_json FROM state_events ORDER BY id`).map(
          (row) => [row.id, JSON.parse(row.value_json) as Record<string, unknown>]
        )
      )
      assert.deepStrictEqual(stored, {
        i0: { enabled: false, recentTarget: 12000 },
        i1: { enabled: true, recentTarget: 12000 },
        u0: { enabled: true },
        e0: { enabled: true, tail: `[${OLD.replace("{{words}}", "300")}]` },
        o0: { enabled: true, tail: "My own instruction." },
        n0: { enabled: true }
      })
      const accounts = yield* sql<{ scope_id: string; value_json: string; revision: number }>`
        SELECT scope_id, value_json, revision FROM settings WHERE key = 'generation.lcm' ORDER BY scope_id`
      assert.deepStrictEqual(
        accounts.map((row) => [row.scope_id, JSON.parse(row.value_json), row.revision]),
        [
          ["u", { leafTarget: 500 }, 4],
          ["v", { tail: "Theirs." }, 2]
        ]
      )
      // State events are immutable again afterwards.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sql`UPDATE state_events SET value_json = '{}' WHERE id = 'o0'`)))
    }).pipe(Effect.provide(layer()))
  )
})

describe("0036_unheld_reruns", () => {
  it.effect("deletes the redo requests no branch holds and keeps the held ones", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(35))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 1)`
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO version_records
            (id, slot_id, ordinal, status, writer, macro_mode, origin, created_at, updated_at, authoring_fork_id)
            VALUES ('v1', 's1', 0, 'complete', 'human', 'verbatim', 'user_written', 0, 0, 'c')`
          yield* sql`INSERT INTO slots (id, chat_id, depth, selected_version_id, created_at, fork_id)
            VALUES ('s1', 'c', 0, 'v1', 0, 'c')`
        })
      )
      // A chat's first branch has its id: "consumed" and "cancelled" were withdrawn there, "held" stands.
      for (const job of ["j1", "j2", "j3"])
        yield* sql`INSERT INTO summarization_jobs (id, chat_id, level, first_slot_id, last_slot_id, status, target_token_count, created_at, updated_at)
          VALUES (${job}, 'c', 1, 's1', 's1', 'failed', 100, 1, 1)`
      for (const [id, job] of [
        ["consumed", "j1"],
        ["held", "j2"],
        ["cancelled", "j3"],
        ["replaced", "j3"]
      ] as const)
        yield* sql`INSERT INTO summary_reruns (id, chat_id, job_id, requested_at) VALUES (${id}, 'c', ${job}, 1)`
      yield* sql`INSERT INTO fork_overrides (id, chat_id, fork_id, seq, kind, target_id, value_id, flag) VALUES
        ('o1', 'c', 'c', 1, 'summary_rerun', 'j1', NULL, 0),
        ('o2', 'c', 'c', 2, 'summary_rerun', 'j2', 'held', 1),
        ('o3', 'c', 'c', 3, 'summary_rerun', 'j3', NULL, 0)`
      yield* migrate(migrationDefinitions)
      assert.deepStrictEqual(
        (yield* sql<{ id: string }>`SELECT id FROM summary_reruns ORDER BY id`).map((r) => r.id),
        ["held"]
      )
    }).pipe(Effect.provide(layer()))
  )
})

describe("0037_stop_reasons", () => {
  it.effect("adds the raw and routed stop reasons, nullable, frozen once closed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(36))
      yield* migrate(migrationDefinitions)
      const columns = (yield* sql<{
        name: string
        notnull: number
        dflt_value: string | null
      }>`PRAGMA table_info(llm_requests)`).filter((c) => ["finish_reason", "native_finish_reason"].includes(c.name))
      assert.deepStrictEqual(
        columns.map((c) => [c.name, c.notnull, c.dflt_value]),
        [
          ["finish_reason", 0, null],
          ["native_finish_reason", 0, null]
        ]
      )
      const [trigger] = yield* sql<{
        sql: string
      }>`SELECT sql FROM sqlite_master WHERE name = 'llm_requests_closed_frozen_stop'`
      assert.include(trigger!.sql, "OLD.status <> 'running'")
    }).pipe(Effect.provide(layer()))
  )
})

describe("0039_summary_input_tokens", () => {
  it.effect("counts what existing summaries compacted: their messages' text, or their parts' revisions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate(upTo(38))
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
      yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 1)`
      yield* sql.withTransaction(
        Effect.gen(function* () {
          // 9, 0 and 41 characters: 3 + 3, nothing, and 11 + 3 tokens.
          for (const [n, content] of ["Message 1", "", "A longer synthetic message for the count."].entries()) {
            yield* sql`INSERT INTO version_records
              (id, slot_id, ordinal, status, writer, macro_mode, origin, created_at, updated_at, authoring_fork_id, content)
              VALUES (${`v${n}`}, ${`s${n}`}, 0, 'complete', 'human', 'verbatim', 'user_written', 0, 0, 'c', ${content})`
            yield* sql`INSERT INTO slots (id, chat_id, depth, selected_version_id, created_at, fork_id, parent_slot_id)
              VALUES (${`s${n}`}, 'c', ${n}, ${`v${n}`}, 0, 'c', ${n ? `s${n - 1}` : null})`
          }
          const summary = (id: string, level: number, status: string, tokens: number, first = 0, last = 2) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO summary_revisions (id, summary_id, content, token_count, origin, created_at)
                VALUES (${`r${id}`}, ${id}, 'Synthetic', ${tokens}, 'generated', 0)`
              yield* sql`INSERT INTO summaries
                (id, chat_id, level, selected_revision_id, first_slot_id, last_slot_id, slot_count, status, created_at, sealed)
                VALUES (${id}, 'c', ${level}, ${`r${id}`}, ${`s${first}`}, ${`s${last}`}, ${last - first + 1}, ${status}, 0, 0)`
            })
          yield* summary("a", 1, "complete", 40, 0, 1)
          yield* summary("b", 1, "truncated", 25, 2, 2)
          yield* summary("failed", 1, "failed", 0)
          yield* summary("empty", 1, "complete", 30)
          yield* summary("top", 2, "complete", 20)
          for (const [id, slots] of [
            ["a", [0, 1]],
            ["b", [2]],
            ["failed", [0, 1, 2]],
            ["empty", [0, 1, 2]]
          ] as const)
            for (const [ordinal, n] of slots.entries())
              // An empty summary's inputs had no versions: nothing to count.
              yield* sql`INSERT INTO summary_inputs (summary_id, ordinal, slot_id, version_id)
                VALUES (${id}, ${ordinal}, ${`s${n}`}, ${id === "empty" ? null : `v${n}`})`
          // Parts are sealed before a condensation pins them.
          yield* sql`UPDATE summaries SET sealed = 1 WHERE id <> 'top'`
          yield* sql`INSERT INTO summary_parents (summary_id, parent_id, ordinal, parent_revision_id)
            VALUES ('top', 'a', 0, 'ra'), ('top', 'b', 1, 'rb')`
          yield* sql`UPDATE summaries SET sealed = 1 WHERE id = 'top'`
        })
      )
      yield* migrate(migrationDefinitions)
      assert.deepStrictEqual(
        yield* sql<{
          id: string
          input_token_count: number | null
        }>`SELECT id, input_token_count FROM summaries ORDER BY id`,
        [
          { id: "a", input_token_count: 6 },
          { id: "b", input_token_count: 14 },
          { id: "empty", input_token_count: null },
          { id: "failed", input_token_count: null },
          { id: "top", input_token_count: 65 }
        ]
      )
    }).pipe(Effect.provide(layer()))
  )
})

describe("0040_summary_swipes", () => {
  it.effect(
    "puts rows written again over the same range in their first row's group, unpinned, and keeps every revision a swipe",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* migrate(upTo(39))
        yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
        yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'rp', 'active', 1)`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const n of [0, 1, 2]) {
              yield* sql`INSERT INTO version_records
              (id, slot_id, ordinal, status, writer, macro_mode, origin, created_at, updated_at, authoring_fork_id, content)
              VALUES (${`v${n}`}, ${`s${n}`}, 0, 'complete', 'human', 'verbatim', 'user_written', 0, 0, 'c', ${`Message ${n}`})`
              yield* sql`INSERT INTO slots (id, chat_id, depth, selected_version_id, created_at, fork_id, parent_slot_id)
              VALUES (${`s${n}`}, 'c', ${n}, ${`v${n}`}, 0, 'c', ${n ? `s${n - 1}` : null})`
            }
            // x, written again as y, y as z (a chain), x in a shorter range as w; x also has an edit.
            const summary = (id: string, last: number) =>
              Effect.gen(function* () {
                yield* sql`INSERT INTO summary_revisions (id, summary_id, content, token_count, origin, created_at)
                VALUES (${`r${id}`}, ${id}, 'Synthetic', 5, 'generated', 0)`
                yield* sql`INSERT INTO summaries
                (id, chat_id, level, selected_revision_id, first_slot_id, last_slot_id, slot_count, status, created_at, sealed)
                VALUES (${id}, 'c', 1, ${`r${id}`}, 's0', ${`s${last}`}, ${last + 1}, 'complete', 0, 0)`
                for (let n = 0; n <= last; n++)
                  yield* sql`INSERT INTO summary_inputs (summary_id, ordinal, slot_id, version_id)
                  VALUES (${id}, ${n}, ${`s${n}`}, ${`v${n}`})`
                yield* sql`UPDATE summaries SET sealed = 1 WHERE id = ${id}`
              })
            for (const [id, last] of [
              ["x", 2],
              ["y", 2],
              ["z", 2],
              ["w", 1]
            ] as const)
              yield* summary(id, last)
            yield* sql`INSERT INTO summary_revisions (id, summary_id, content, token_count, origin, created_at)
            VALUES ('rx-user', 'x', 'Edited', 1, 'user', 1)`
            for (const [job, source, result, last] of [
              ["j1", "x", "y", 2],
              ["j2", "y", "z", 2],
              ["j3", "x", "w", 1]
            ] as const)
              yield* sql`INSERT INTO summarization_jobs (id, chat_id, level, first_slot_id, last_slot_id, status,
                target_token_count, created_at, updated_at, source_summary_id, result_summary_id)
              VALUES (${job}, 'c', 1, 's0', ${`s${last}`}, 'complete', 100, 0, 0, ${source}, ${result})`
          })
        )
        yield* migrate(migrationDefinitions)
        assert.deepStrictEqual(
          yield* sql<{
            id: string
            swipe_of: string | null
            swipe_pinned: number
          }>`SELECT id, swipe_of, swipe_pinned FROM summaries ORDER BY id`,
          [
            { id: "w", swipe_of: null, swipe_pinned: 0 },
            { id: "x", swipe_of: null, swipe_pinned: 0 },
            { id: "y", swipe_of: "x", swipe_pinned: 0 },
            { id: "z", swipe_of: "x", swipe_pinned: 0 }
          ]
        )
        assert.deepStrictEqual(
          (yield* sql<{ n: number }>`SELECT count(*) AS n FROM summary_revisions WHERE amends_revision_id IS NULL`)[0]!
            .n,
          5
        )
        // The group is part of a summary's identity.
        const refused = (statement: Effect.Effect<unknown, unknown, never>) =>
          Effect.map(Effect.exit(statement), (exit) => exit._tag === "Failure")
        assert.isTrue(yield* refused(sql`UPDATE summaries SET swipe_of = NULL WHERE id = 'y'`))
        assert.isTrue(yield* refused(sql`UPDATE summaries SET swipe_pinned = 1 WHERE id = 'y'`))
        // A pick names a row of the group, at its root; an amendment a swipe of its own row.
        yield* sql`INSERT INTO forks (id, chat_id, created_at) VALUES ('f', 'c', 0)`.pipe(Effect.ignore)
        assert.isTrue(
          yield* refused(sql`INSERT INTO fork_overrides (id, chat_id, fork_id, seq, kind, target_id, slot_id, value_id)
          VALUES ('o1', 'c', 'c', 1, 'summary_swipe', 'x', 's0', 'w')`)
        )
        assert.isTrue(
          yield* refused(sql`INSERT INTO fork_overrides (id, chat_id, fork_id, seq, kind, target_id, slot_id, value_id)
          VALUES ('o2', 'c', 'c', 2, 'summary_swipe', 'y', 's0', 'z')`)
        )
        assert.isTrue(
          yield* refused(sql`INSERT INTO summary_revisions (id, summary_id, content, token_count, origin, created_at, amends_revision_id)
          VALUES ('bad', 'y', 'Edited', 1, 'user', 2, 'rx')`)
        )
        // The same rows in their right places are accepted.
        yield* sql`INSERT INTO fork_overrides (id, chat_id, fork_id, seq, kind, target_id, slot_id, value_id)
        VALUES ('o3', 'c', 'c', 3, 'summary_swipe', 'x', 's0', 'z')`
        yield* sql`INSERT INTO summary_revisions (id, summary_id, content, token_count, origin, created_at, amends_revision_id)
        VALUES ('rx-amended', 'x', 'Edited again', 2, 'user', 2, 'rx-user')`
        yield* sql`INSERT INTO fork_overrides (id, chat_id, fork_id, seq, kind, target_id, slot_id, value_id)
        VALUES ('o4', 'c', 'c', 4, 'summary_replace', 'rx-user', 's0', 'rx-amended')`
      }).pipe(Effect.provide(layer()))
  )
})
