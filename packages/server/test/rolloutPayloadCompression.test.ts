import { statSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { databaseFile, writerConnection } from "../src/db/connection.ts"
import * as Database from "../src/db/Database.ts"
import { migrate, migrationDefinitions } from "../src/db/migrations.ts"
import {
  decodePayloadBlobValue,
  decodePayloadFromDbSync,
  encodePayloadJson,
  encodePayloadValue,
  extractBlobChunkHashes,
  extractSentMeta,
  extractSnapshotMeta,
  insertRolloutPayload
} from "../src/db/rolloutPayloadCodec.ts"
import { testWorkers } from "./support/bundles.ts"
import { tempDir } from "./support/tempDir.ts"

const migrationNumber = (key: string) => Number(key.split("_", 1)[0])

describe("rolloutPayloadCodec", () => {
  it("round-trips arbitrary JSON 100% bit-for-bit losslessly, including adversarial sentinel keys and __proto__", () => {
    const longProseA =
      "The lantern flickered over the rain-slick cobblestones of the northern harbor, casting sharp amber bands across the stacked cedar crates and coiled hemp rope. ".repeat(
        6
      )
    const longProseB =
      "「雨の港に灯りが揺れる」— multilingual UTF-8 prose with emoji 🌙✨ and punctuation that exceeds 128 bytes cleanly. ".repeat(
        4
      )
    const inputJson = JSON.stringify({
      short: "ok",
      empty: "",
      zero: 0,
      flag: false,
      nothing: null,
      repeated: [longProseA, longProseB, longProseA],
      nested: {
        pieces: [{ content: longProseA }, { content: longProseB }],
        request: {
          messages: [
            { role: "user", content: longProseA },
            { role: "assistant", content: longProseB }
          ]
        }
      },
      // Adversarial objects containing the internal sentinel keys `"$dc"` and `"$v"`.
      sentinelNum: { $dc: 0 },
      sentinelNull: { $dc: null, $v: "literal-v" },
      sentinelLong: { $dc: longProseA, extra: 42 },
      sentinelNested: { $dc: { $dc: 1, $v: { $dc: longProseB } } },
      sentinelArray: [{ $dc: 0 }, { $dc: null, $v: { $dc: 0 } }]
    })
    // Also inject a literal own "__proto__" key via JSON.parse.
    const withProto = JSON.parse(`{"__proto__":{"$dc":0,"text":${JSON.stringify(longProseA)}},"body":${inputJson}}`)

    const encoded = encodePayloadValue(withProto)
    assert.strictEqual(encoded.chunks.length, 2, "identical long strings deduplicate within one envelope")
    assert.strictEqual(extractBlobChunkHashes(encoded.blob).length, 2)

    const chunksByHex = new Map(encoded.chunks.map((c) => [c.hex, c.text]))
    const decoded = decodePayloadBlobValue(encoded.blob, chunksByHex) as Record<string, unknown>

    assert.strictEqual(JSON.stringify(decoded), JSON.stringify(withProto))
    assert.isTrue(Object.prototype.hasOwnProperty.call(decoded, "__proto__"))
    const protoOwn = Object.getOwnPropertyDescriptor(decoded, "__proto__")?.value as Record<string, unknown>
    assert.strictEqual(protoOwn.$dc, 0)
    assert.strictEqual(protoOwn.text, longProseA)
  })

  it("preserves strings >= 128 bytes containing lone UTF-16 surrogates without U+FFFD corruption or hash collisions", () => {
    const pad = "x".repeat(150)
    const input = {
      s1: `\ud800${pad}`,
      s2: `\ud801${pad}`,
      s3: `\ufffd${pad}`,
      wellFormed: `valid-${pad}`
    }
    const encoded = encodePayloadValue(input)
    // Only the well-formed long string is chunked; ill-formed strings stay inline in JSON.
    assert.strictEqual(encoded.chunks.length, 2) // s3 (well-formed U+FFFD) + wellFormed
    const chunksByHex = new Map(encoded.chunks.map((c) => [c.hex, c.text]))
    const decoded = decodePayloadBlobValue(encoded.blob, chunksByHex) as typeof input
    assert.strictEqual(decoded.s1, input.s1)
    assert.strictEqual(decoded.s2, input.s2)
    assert.strictEqual(decoded.s3, input.s3)
    assert.strictEqual(decoded.wellFormed, input.wellFormed)
  })

  it("normalizes toJSON() objects like Date and preserves turnEvents: null metadata parity", () => {
    const dt = new Date("2026-12-19T18:00:00.000Z")
    const encoded = encodePayloadValue({ when: dt, nested: [{ at: dt }] })
    const decoded = decodePayloadBlobValue(encoded.blob, new Map()) as { when: string; nested: Array<{ at: string }> }
    assert.deepStrictEqual(decoded, { when: dt.toISOString(), nested: [{ at: dt.toISOString() }] })

    const metaNullEvents = JSON.parse(extractSnapshotMeta({ turnEvents: null })) as Record<string, unknown>
    assert.isTrue("turnEvents" in metaNullEvents)
    assert.isNull(metaNullEvents.turnEvents)
  })

  it("extracts exact SQL metadata subsets for snapshot_meta_json and sent_meta_json", () => {
    const snap = {
      agent: { tools: [{ name: "search" }], contract: "several", turnCap: 12, ignored: true },
      continuity: { historical: 3, parent: { versionId: "v1" } },
      subagent: { versionId: "v2", workspace: { copy: { path: "/a/b" } }, bigPrompt: "x".repeat(500) },
      sidecar: { versionId: "v3", stageId: "scribe", stageName: "Scribe" },
      workshop: { chat: "c1", rollout: "r1", toolCall: "tc1", version: "v4", slot: "s1" },
      storyAt: { chatId: "c1", forkId: "f1", leafSlotId: "s1" },
      historyStart: { state: { mode: "pin" }, huge: "y".repeat(500) },
      turnEvents: ["rev-1", "rev-2"],
      agentLore: [{ id: "lb-1", revision: "er-1" }],
      agentAssembly: { workshop: 1 },
      inputs: { model: { key: "m1" }, hugeSystem: "z".repeat(500) },
      request: { names: ["Alice", "Bob"], messages: [{ role: "user", content: "w".repeat(500) }] },
      pieces: [{ content: "p".repeat(500) }]
    }
    const meta = JSON.parse(extractSnapshotMeta(snap)) as Record<string, unknown>
    assert.deepStrictEqual(meta, {
      agent: { tools: [{ name: "search" }], contract: "several", turnCap: 12 },
      continuity: { historical: 3 },
      subagent: { versionId: "v2", workspace: { copy: { path: "/a/b" } } },
      sidecar: { versionId: "v3", stageId: "scribe", stageName: "Scribe" },
      workshop: { chat: "c1", rollout: "r1", toolCall: "tc1", version: "v4", slot: "s1" },
      storyAt: { chatId: "c1", forkId: "f1", leafSlotId: "s1" },
      historyStart: { state: { mode: "pin" } },
      turnEvents: ["rev-1", "rev-2"],
      agentLore: [{ id: "lb-1", revision: "er-1" }],
      agentAssembly: { workshop: 1 },
      inputs: { model: { key: "m1" } },
      request: { names: ["Alice", "Bob"] }
    })

    const sent = {
      messages: [{ role: "user", content: "huge".repeat(500) }],
      phases: { prep: { messages: [] }, write: { messages: [] } },
      historyCheckpointSent: { viewer: null, digest: "abc" }
    }
    assert.deepStrictEqual(JSON.parse(extractSentMeta(sent)), {
      phases: { prep: 1, write: 1 },
      historyCheckpointSent: { viewer: null, digest: "abc" }
    })
  })
})

describe("rollout_payloads compression, compaction, GC, and space reclamation", () => {
  it.live(
    "enforces rollout_snapshot_frozen on both legacy JSON and compressed blobs while allowing one-time compaction",
    () =>
      Effect.gen(function* () {
        const dataDir = tempDir("rollout-freeze")
        const dbPath = databaseFile(dataDir)
        const conn = yield* Layer.build(writerConnection(dbPath))
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* migrate(migrationDefinitions)
          yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
          yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c', 'u', 'story', 'active', 0)`
          yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at)
          VALUES ('r-legacy', 'c', 'generation', 'completed', 'narrator', 'interactive', 0, 0),
                 ('r-blob', 'c', 'generation', 'completed', 'narrator', 'interactive', 0, 0)`

          // Legacy row: mutating JSON or clearing JSON without blob is rejected.
          yield* sql`INSERT INTO rollout_payloads (rollout_id, context_snapshot_json) VALUES ('r-legacy', '{"v":1}')`
          const mutateLegacy = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET context_snapshot_json = '{"v":2}' WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(mutateLegacy._tag === "Failure")
          const clearLegacy = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET context_snapshot_json = NULL WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(clearLegacy._tag === "Failure")
          const hybridWrite = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET context_snapshot_blob = ${encodePayloadJson('{"v":99}').blob} WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(hybridWrite._tag === "Failure")
          const metaTamperLegacy = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET snapshot_meta_json = '{"tampered":true}' WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(metaTamperLegacy._tag === "Failure")

          // One-time compaction transition (JSON -> NULL + blob -> non-NULL) is allowed, then frozen forever.
          const encoded = encodePayloadJson('{"v":1}')
          yield* sql`UPDATE rollout_payloads
          SET context_snapshot_json = NULL, context_snapshot_blob = ${encoded.blob}, snapshot_meta_json = '{}'
          WHERE rollout_id = 'r-legacy'`
          const mutateAfterCompact = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET context_snapshot_blob = ${encodePayloadJson('{"v":2}').blob} WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(mutateAfterCompact._tag === "Failure")
          const addLegacyBack = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET context_snapshot_json = '{"v":3}' WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(addLegacyBack._tag === "Failure")
          const metaTamperBlob = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET snapshot_meta_json = '{"tampered":true}' WHERE rollout_id = 'r-legacy'`
          )
          assert.isTrue(metaTamperBlob._tag === "Failure")

          // Fresh compressed row is immediately frozen.
          yield* insertRolloutPayload(sql, { rolloutId: "r-blob", snapshot: '{"v":10}' })
          const mutateFreshBlob = yield* Effect.exit(
            sql`UPDATE rollout_payloads SET context_snapshot_blob = ${encodePayloadJson('{"v":11}').blob} WHERE rollout_id = 'r-blob'`
          )
          assert.isTrue(mutateFreshBlob._tag === "Failure")
        }).pipe(Effect.provide(conn))
      }).pipe(Effect.scoped)
  )

  it.live(
    "compacts legacy multi-turn payloads losslessly, shrinks DB via VACUUM + auto_vacuum=INCREMENTAL, and GCs orphaned chunks",
    () =>
      Effect.gen(function* () {
        const dataDir = tempDir("rollout-compact-e2e")
        const dbPath = databaseFile(dataDir)

        // 1. Create a legacy schema-0050 database (auto_vacuum = 0) with 40 growing turns of realistic varied prose.
        const legacyMessages: Array<{ role: string; content: string }> = []
        const expectedSnapshots = new Map<string, string>()
        const expectedSents = new Map<string, string>()

        const seedConn = yield* Layer.build(writerConnection(dbPath))
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          // Force legacy auto_vacuum = 0 to simulate pre-0051 production databases.
          yield* sql.unsafe("PRAGMA auto_vacuum = NONE")
          yield* sql.unsafe("VACUUM")
          yield* migrate(
            Object.fromEntries(Object.entries(migrationDefinitions).filter(([key]) => migrationNumber(key) <= 50))
          )
          yield* sql`INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)`
          yield* sql`INSERT INTO chats (id, owner_user_id, kind, status, created_at)
          VALUES ('c1', 'u', 'story', 'active', 0), ('c2', 'u', 'story', 'active', 0)`

          const systemPrompt =
            "You are narrating an atmospheric maritime chronicle set in a misty northern archipelago. Preserve character continuity, weather details, inventory, and maritime terminology carefully. ".repeat(
              10
            )

          for (let turn = 0; turn < 40; turn++) {
            const userMsg = `Turn ${turn} player action: Inspecting harbor berth #${turn * 7 + 3} while checking the tide table, brass barometer (${995 + turn} hPa), and manifest entries ${Array.from({ length: 16 }, (_, j) => `item-${turn}-${j}`).join(", ")}.`
            const replyMsg = `Turn ${turn} narration: Salt spray drifts across pier ${turn + 1} as the watchman marks entry #${turn * 13 + 5} in his damp ledger. The moored brigantine creaks against heavy pine pilings while lanterns sway through the fog (${Array.from({ length: 24 }, (_, j) => `detail-${turn}-${j}`).join(" / ")}).`
            legacyMessages.push({ role: "user", content: userMsg })
            const snapshotObj = {
              assemblerVersion: 2,
              agent: { contract: "send_message", tools: [{ name: "lookup_lore", label: "Lore", effect: "read" }] },
              inputs: { model: { key: "synthetic-model" } },
              pieces: [
                { id: "sys", content: systemPrompt },
                ...legacyMessages.map((m, idx) => ({ id: `m-${idx}`, role: m.role, content: m.content }))
              ],
              request: {
                names: ["Watchman"],
                messages: [{ role: "system", content: systemPrompt }, ...legacyMessages]
              }
            }
            const sentObj = {
              messages: [{ role: "system", content: systemPrompt }, ...legacyMessages],
              phases: { write: { messages: [] } },
              historyCheckpointSent: { viewer: null, digest: `d-${turn}` }
            }
            const rolloutId = `ro-${String(turn).padStart(3, "0")}`
            const chatId = turn < 35 ? "c1" : "c2"
            const snapStr = JSON.stringify(snapshotObj)
            const sentStr = JSON.stringify(sentObj)
            expectedSnapshots.set(rolloutId, snapStr)
            expectedSents.set(rolloutId, sentStr)

            yield* sql`INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at)
            VALUES (${rolloutId}, ${chatId}, 'generation', 'completed', 'narrator', 'interactive', ${turn}, ${turn})`
            yield* sql`INSERT INTO rollout_payloads (rollout_id, context_snapshot_json, sent_context_json, transcript_json)
            VALUES (${rolloutId}, ${snapStr}, ${sentStr}, '[]')`
            legacyMessages.push({ role: "assistant", content: replyMsg })
          }
          yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
        }).pipe(Effect.provide(seedConn))

        const rawDbSize = statSync(dbPath).size
        const beforePayloadBytes = (() => {
          const db = new DatabaseSync(dbPath, { readOnly: true })
          try {
            return Number(
              db.prepare("SELECT coalesce(sum(pgsize), 0) AS n FROM dbstat WHERE name = 'rollout_payloads'").get()?.n ??
                0
            )
          } finally {
            db.close()
          }
        })()
        assert.isAbove(beforePayloadBytes, 1024 * 1024, "rollout_payloads should exceed 1 MiB before compaction")

        // 2. Boot Database.layer (runs migration 0051) and exercise maintenance WriteOps.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* Database.Writer

            // Compact in two batches of 25 -> 40 total.
            const b1 = yield* writer.CompactRolloutPayloads({ limit: 25 })
            assert.strictEqual(b1.compacted, 25)
            assert.strictEqual(b1.remaining, 15)
            assert.isAbove(b1.chunksAdded, 0)

            const b2 = yield* writer.CompactRolloutPayloads({ limit: 25 })
            assert.strictEqual(b2.compacted, 15)
            assert.strictEqual(b2.remaining, 0)

            // Reclaim space (switches legacy auto_vacuum = 0 -> 2 via VACUUM).
            const vacuumed = yield* writer.ReclaimDatabaseSpace({
              allowFullVacuum: true,
              minVacuumFreelistBytes: 256 * 1024
            })
            assert.strictEqual(vacuumed.action, "vacuum")
            assert.strictEqual(vacuumed.autoVacuum, 2)
            assert.isAbove(vacuumed.freedPages, 0)

            // Verify normal writer transactions (which read connection-scoped TEMP triggers/tables) still succeed post-VACUUM.
            const afterVac = yield* writer.CompactRolloutPayloads({ limit: 5 })
            assert.strictEqual(afterVac.remaining, 0)
          }).pipe(Effect.provide(Database.layer({ dataDir, readers: 1, allowNetworkFs: false, ...testWorkers })))
        )

        // 3. Verify massive payload + DB file shrinkage, integrity, AND 100% bit-for-bit lossless hydration!
        const compactedDbSize = statSync(dbPath).size
        assert.isBelow(
          compactedDbSize,
          rawDbSize * 0.6,
          `expected substantial DB file shrinkage (raw=${rawDbSize}, compacted=${compactedDbSize})`
        )

        const checkDb = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const afterPayloadBytes = Number(
            checkDb
              .prepare(
                "SELECT coalesce(sum(pgsize), 0) AS n FROM dbstat WHERE name IN ('rollout_payloads', 'rollout_chunks')"
              )
              .get()?.n ?? 0
          )
          assert.isBelow(
            afterPayloadBytes,
            beforePayloadBytes * 0.12,
            `expected >8x rollout payload shrinkage (before=${beforePayloadBytes}, after=${afterPayloadBytes})`
          )
          assert.strictEqual(checkDb.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok")
          assert.strictEqual(checkDb.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2)
          const rows = checkDb
            .prepare(
              "SELECT rollout_id, context_snapshot_json, context_snapshot_blob, sent_context_json, sent_context_blob FROM rollout_payloads"
            )
            .all() as Array<{
            rollout_id: string
            context_snapshot_json: string | null
            context_snapshot_blob: Uint8Array | null
            sent_context_json: string | null
            sent_context_blob: Uint8Array | null
          }>
          assert.strictEqual(rows.length, 40)
          for (const row of rows) {
            assert.isNull(row.context_snapshot_json)
            assert.isNotNull(row.context_snapshot_blob)
            assert.isNull(row.sent_context_json)
            assert.isNotNull(row.sent_context_blob)
            assert.strictEqual(
              decodePayloadFromDbSync(checkDb, row.context_snapshot_json, row.context_snapshot_blob),
              expectedSnapshots.get(row.rollout_id)
            )
            assert.strictEqual(
              decodePayloadFromDbSync(checkDb, row.sent_context_json, row.sent_context_blob),
              expectedSents.get(row.rollout_id)
            )
          }
        } finally {
          checkDb.close()
        }

        // 4. Delete chat c2 (turns 35..39), verify PruneOrphanedRolloutChunks removes only dead chunks
        //    and incremental_vacuum reclaims pages without another full VACUUM.
        const delConn = yield* Layer.build(writerConnection(dbPath))
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`DELETE FROM chats WHERE id = 'c2'`
        }).pipe(Effect.provide(delConn))

        yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* Database.Writer
            const gc = yield* writer.PruneOrphanedRolloutChunks({})
            assert.isAbove(gc.deleted, 0, "chunks unique to deleted chat c2 should be pruned")
            assert.isAbove(gc.kept, 0, "chunks still referenced by c1 must remain")

            const inc = yield* writer.ReclaimDatabaseSpace({ allowFullVacuum: false })
            assert.isTrue(inc.action === "incremental_vacuum" || inc.action === "none")
            assert.strictEqual(inc.autoVacuum, 2)
          }).pipe(Effect.provide(Database.layer({ dataDir, readers: 1, allowNetworkFs: false, ...testWorkers })))
        )

        // Surviving rollouts in c1 must still hydrate 100% identically after chunk GC!
        const afterGcDb = new DatabaseSync(dbPath, { readOnly: true })
        try {
          assert.strictEqual(afterGcDb.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok")
          const rows = afterGcDb
            .prepare(
              "SELECT rollout_id, context_snapshot_json, context_snapshot_blob, sent_context_json, sent_context_blob FROM rollout_payloads"
            )
            .all() as Array<{
            rollout_id: string
            context_snapshot_json: string | null
            context_snapshot_blob: Uint8Array | null
            sent_context_json: string | null
            sent_context_blob: Uint8Array | null
          }>
          assert.strictEqual(rows.length, 35)
          for (const row of rows) {
            assert.strictEqual(
              decodePayloadFromDbSync(afterGcDb, row.context_snapshot_json, row.context_snapshot_blob),
              expectedSnapshots.get(row.rollout_id)
            )
            assert.strictEqual(
              decodePayloadFromDbSync(afterGcDb, row.sent_context_json, row.sent_context_blob),
              expectedSents.get(row.rollout_id)
            )
          }
        } finally {
          afterGcDb.close()
        }
      }).pipe(Effect.scoped),
    30_000
  )

  it.live(
    "preserves chunks of empty-string rollout_id during GC and immediately erases chunks on permanent chat purge",
    () =>
      Effect.gen(function* () {
        const dataDir = tempDir("rollout-gc-purge")
        const dbPath = databaseFile(dataDir)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* Database.Writer
            const emptyIdProse =
              "Empty-string rollout id regression prose that must survive mark-and-sweep GC. ".repeat(4)
            const purgedProse =
              "Unique permanently deleted chat prose that must disappear immediately on purge. ".repeat(4)
            const sharedProse = "Shared system prompt prose referenced by both surviving and purged chats. ".repeat(4)

            const setupDb = new DatabaseSync(dbPath)
            try {
              setupDb.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")
              setupDb.exec(
                "INSERT INTO users (id, handle, display_name, role, created_at) VALUES ('u', 'u', 'Owner', 'user', 0)"
              )
              setupDb.exec(
                "INSERT INTO chats (id, owner_user_id, kind, status, created_at) VALUES ('c-keep', 'u', 'story', 'active', 0), ('c-purge', 'u', 'story', 'active', 0)"
              )
              setupDb.exec(
                "INSERT INTO rollouts (id, chat_id, kind, status, role, request_class, created_at, updated_at) VALUES ('', 'c-keep', 'generation', 'completed', 'narrator', 'interactive', 0, 0), ('r-purge', 'c-purge', 'generation', 'completed', 'narrator', 'interactive', 0, 0)"
              )
              const insertLegacy = setupDb.prepare(
                "INSERT INTO rollout_payloads (rollout_id, context_snapshot_json) VALUES (?, ?)"
              )
              insertLegacy.run("", JSON.stringify({ prose: emptyIdProse, shared: sharedProse }))
              insertLegacy.run("r-purge", JSON.stringify({ prose: purgedProse, shared: sharedProse }))
            } finally {
              setupDb.close()
            }

            // Compact both rollouts, then run PruneOrphanedRolloutChunks: empty-string rollout_id's chunks MUST survive!
            const compacted = yield* writer.CompactRolloutPayloads({ limit: 10 })
            assert.strictEqual(compacted.compacted, 2)
            const gc = yield* writer.PruneOrphanedRolloutChunks({})
            assert.strictEqual(gc.deleted, 0)
            assert.strictEqual(gc.kept, 3)

            // Soft-delete then permanently purge `c-purge` via the recycle bin: unique purged chunk vanishes immediately.
            const deleted = yield* writer.DeleteChat({ userId: "u" as never, chatId: "c-purge" as never })
            yield* writer.PurgeBinItem({ userId: "u" as never, itemId: deleted.id })

            const afterPurge = new DatabaseSync(dbPath, { readOnly: true })
            try {
              const chunkCount = Number(afterPurge.prepare("SELECT count(*) AS n FROM rollout_chunks").get()?.n ?? 0)
              assert.strictEqual(
                chunkCount,
                2,
                "purged chat's unique chunk must be erased immediately without waiting for periodic GC"
              )
              const keptRow = afterPurge
                .prepare(
                  "SELECT context_snapshot_json, context_snapshot_blob FROM rollout_payloads WHERE rollout_id = ''"
                )
                .get() as { context_snapshot_json: string | null; context_snapshot_blob: Uint8Array | null }
              assert.deepStrictEqual(
                JSON.parse(
                  decodePayloadFromDbSync(afterPurge, keptRow.context_snapshot_json, keptRow.context_snapshot_blob)!
                ),
                { prose: emptyIdProse, shared: sharedProse }
              )
            } finally {
              afterPurge.close()
            }
          }).pipe(Effect.provide(Database.layer({ dataDir, readers: 1, allowNetworkFs: false, ...testWorkers })))
        )
      }).pipe(Effect.scoped)
  )
})
