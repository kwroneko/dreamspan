// Writer-worker handlers for rollout payload compaction, chunk GC, and space reclamation.
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { toStorageError } from "./connection.ts"
import type { WriteOps } from "./ops.ts"
import { compactRolloutPayloadBatch, pruneOrphanedRolloutChunks, reclaimDatabaseSpace } from "./rolloutPayloadCodec.ts"
import { timed } from "./timed.ts"
import { transaction } from "./tx.ts"

export const makeRolloutMaintenanceWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const sqlite = yield* SqliteClient.SqliteClient

  return {
    CompactRolloutPayloads: ({ limit }) =>
      compactRolloutPayloadBatch(sql, limit).pipe(transaction(sql, "CompactRolloutPayloads")),

    PruneOrphanedRolloutChunks: () =>
      pruneOrphanedRolloutChunks(sql).pipe(transaction(sql, "PruneOrphanedRolloutChunks")),

    // Runs outside any transaction because SQLite forbids VACUUM and incremental_vacuum inside a transaction.
    // The writer worker executes WriteOps serially (concurrency: 1), so no write can interleave.
    ReclaimDatabaseSpace: ({ allowFullVacuum, minVacuumFreelistBytes }) =>
      reclaimDatabaseSpace(sqlite, {
        allowFullVacuum,
        ...(minVacuumFreelistBytes !== undefined ? { minVacuumFreelistBytes } : {})
      }).pipe(
        Effect.catch((error) => {
          const storageError = toStorageError("ReclaimDatabaseSpace")(error)
          return Effect.logError(`storage operation ReclaimDatabaseSpace failed (${storageError.reason})`).pipe(
            Effect.andThen(Effect.fail(storageError))
          )
        }),
        timed("ReclaimDatabaseSpace")
      )
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
