// Background maintenance fiber for lossless rollout payload compaction, orphaned chunk GC,
// and gradual SQLite space reclamation. Runs only outside fast-test mode so tests stay deterministic.
import { Cause, Duration, Effect, Layer, Schedule } from "effect"
import { Writer } from "./Database.ts"

const INITIAL_DELAY = Duration.seconds(2)
const BATCH_LIMIT = 25
const BATCH_PAUSE = Duration.millis(100)
const PERIODIC_INTERVAL = Duration.hours(6)

const formatMiB = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`

const drainIncrementalVacuum = (firstFreed: number, firstRemaining: number, pageSize: number) =>
  Effect.gen(function* () {
    const writer = yield* Writer
    let freed = firstFreed
    let remaining = firstRemaining
    for (let step = 0; step < 64 && remaining > 0; step++) {
      yield* Effect.sleep(BATCH_PAUSE)
      const next = yield* writer.ReclaimDatabaseSpace({ allowFullVacuum: false })
      freed += next.freedPages
      remaining = next.remainingFreelist
      if (next.freedPages === 0) break
    }
    if (freed > 0) {
      yield* Effect.logInfo(
        `Reclaimed ${freed} pages (${formatMiB(freed * pageSize)}) via incremental_vacuum (${remaining} freelist pages left).`
      )
    }
  })

const runStartupCompaction = Effect.gen(function* () {
  const writer = yield* Writer
  let totalCompacted = 0
  let totalChunksAdded = 0
  let totalRawBytes = 0
  let totalBlobBytes = 0

  while (true) {
    const batch = yield* writer.CompactRolloutPayloads({ limit: BATCH_LIMIT })
    totalCompacted += batch.compacted
    totalChunksAdded += batch.chunksAdded
    totalRawBytes += batch.rawBytes
    totalBlobBytes += batch.blobBytes
    if (batch.remaining === 0 || batch.compacted === 0) break
    yield* Effect.sleep(BATCH_PAUSE)
  }

  if (totalCompacted > 0) {
    const ratio = totalBlobBytes > 0 ? `${(totalRawBytes / totalBlobBytes).toFixed(1)}x` : "n/a"
    yield* Effect.logInfo(
      `Compacted ${totalCompacted} legacy rollout payloads (${formatMiB(totalRawBytes)} raw -> ${formatMiB(totalBlobBytes)} envelopes, ${ratio}, +${totalChunksAdded} chunks).`
    )
  }

  const pruned = yield* writer.PruneOrphanedRolloutChunks({})
  if (pruned.deleted > 0) {
    yield* Effect.logInfo(`Pruned ${pruned.deleted} orphaned rollout chunks (${pruned.kept} kept).`)
  }

  // Drain any freed pages: performs a one-time safe VACUUM + auto_vacuum=INCREMENTAL switch on
  // legacy auto_vacuum=0 databases with large freelists, or incremental_vacuum chunks otherwise.
  const first = yield* writer.ReclaimDatabaseSpace({ allowFullVacuum: true })
  if (first.action === "vacuum") {
    yield* Effect.logInfo(
      `Reclaimed database space via VACUUM: freed ${first.freedPages} pages (${formatMiB(first.freedPages * first.pageSize)}), now ${first.pageCount} pages (${formatMiB(first.pageCount * first.pageSize)}), auto_vacuum=${first.autoVacuum}.`
    )
  } else if (first.action === "skipped" && first.reason !== null) {
    yield* Effect.logInfo(
      `Deferred full database VACUUM (${first.reason}); ${first.remainingFreelist} freed pages remain reusable in-place.`
    )
  } else if (first.action === "incremental_vacuum") {
    yield* drainIncrementalVacuum(first.freedPages, first.remainingFreelist, first.pageSize)
  }
})

const runPeriodicMaintenance = Effect.gen(function* () {
  const writer = yield* Writer
  const pruned = yield* writer.PruneOrphanedRolloutChunks({})
  if (pruned.deleted > 0) {
    yield* Effect.logInfo(`Pruned ${pruned.deleted} orphaned rollout chunks (${pruned.kept} kept).`)
  }
  const first = yield* writer.ReclaimDatabaseSpace({ allowFullVacuum: false })
  if (first.action === "incremental_vacuum") {
    yield* drainIncrementalVacuum(first.freedPages, first.remainingFreelist, first.pageSize)
  }
})

const logNonInterrupt = (label: string) => (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logWarning(label, cause)

/** Scoped layer running gentle background rollout compaction, chunk GC, and space reclamation. */
export const rolloutMaintenanceLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (process.env.RP_TEST_FAST_SQLITE === "1") return
    yield* Effect.gen(function* () {
      yield* Effect.sleep(INITIAL_DELAY)
      yield* runStartupCompaction.pipe(Effect.catchCause(logNonInterrupt("Startup rollout payload maintenance failed")))
      yield* Effect.sleep(PERIODIC_INTERVAL)
      yield* runPeriodicMaintenance.pipe(
        Effect.catchCause(logNonInterrupt("Periodic rollout payload maintenance failed")),
        Effect.repeat(Schedule.spaced(PERIODIC_INTERVAL))
      )
    }).pipe(Effect.forkScoped)
  })
)
