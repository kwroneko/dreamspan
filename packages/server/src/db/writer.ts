import { makeWorkshopSwipeHandlers } from "./workshopSwipe.ts"
import { serverLogs } from "../serverLogs.ts"
import { makePluginWriteHandlers } from "./pluginData.ts"
import { makeFileVersionWriteHandlers } from "./fileVersions.ts"
import { makeFileShareWriteHandlers } from "./fileShares.ts"
import { makeWorkingFolderWriteHandlers } from "./workingFolders.ts"
import { makeWorkshopEffectHandlers } from "./workshopEffects.ts"
import { makeChangeReversalWriteHandlers } from "./changeReversals.ts"
import { makeWorkshopInputWrites } from "./workshopInputs.ts"
import { makeWorkshopGrantWriteHandlers } from "./workshopGrants.ts"
import { makeWorkshopSightWriteHandlers } from "./workshopSight.ts"
import { makePersonaLockWriteHandlers } from "./personaLocks.ts"
import { makeBlindChatWriteHandlers } from "./blindChats.ts"
import { installStorageKindValidation } from "./storageKinds.ts"
import { makeStImportPrefix, stImportPrefixHandlers } from "./stImportPrefix.ts"
import { stateModuleHandlers } from "./stateModules.ts"
import { providerDefinitionHandlers } from "../providers/definitions.ts"
import { makeHistoryWriteHandlers } from "./historyWrites.ts"
import { makeInsertWriteHandlers } from "./insertWrites.ts"
import { makeMoveWriteHandlers } from "./moveWrites.ts"
import { makeMergeWriteHandlers } from "./merges.ts"
import { makeThreadWriteHandlers } from "./threadWrites.ts"
import { makeNoteCopyWriteHandlers } from "./noteCopyWrites.ts"
import { makeLcmQueueHandlers } from "./lcmQueue.ts"
import { makeLcmEnableWriteHandlers } from "./lcmEnableWrites.ts"
import { makeLcmUiWriteHandlers } from "./lcmUiWrites.ts"
import { makeLcmWriteHandlers } from "./lcmWrites.ts"
// Writer worker entry point. Holds the only read-write connection to the database
// and serves WriteOps one at a time, each as one synchronous transaction.
import { workerData } from "node:worker_threads"
import { NodeRuntime, NodeWorkerRunner } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { RpcServer } from "effect/rpc"
import { SqlClient } from "effect/sql"
import { writerConnection } from "./connection.ts"
import { DatabaseStartup as StartupReport, Migrations } from "./migrations.ts"
import { BrokenReferences, DatabaseStartup } from "@dreamspan/shared/databaseStartup.ts"
import { WriteOps } from "./ops.ts"
import { type OpsOf, serveOps } from "./opsOf.ts"
import { defaultBinLimits, type BinLimits } from "@dreamspan/shared/bin.ts"
import { makeAccountWriteHandlers } from "./accounts.ts"
import { makeBin } from "./bin.ts"
import { fileLegacyWorkshopDrafts } from "./pendingChats.ts"
import { transaction } from "./tx.ts"
import { makeBinWriteHandlers } from "./binWrites.ts"
import { makeChatSetupWriteHandlers } from "./chatSetupWrites.ts"
import { makeGenerationWriteHandlers } from "./generationWrites.ts"
import { makeRolloutMaintenanceWriteHandlers } from "./rolloutMaintenanceWrites.ts"
import { makeRolloutWriteHandlers } from "./rolloutWrites.ts"
import { makeSubagentWriteHandlers } from "./subagents.ts"
import { makeSubagentSettingWriteHandlers } from "./subagentSettings.ts"
import { makeScriptJournalWriteHandlers } from "./scriptJournalOps.ts"
import { makeScriptDetailWriteHandlers } from "./scriptDetailOps.ts"
import { makeSubagentResumeHandlers } from "./subagentResume.ts"
import { makeBoardDraftWriteHandlers } from "./boardDrafts.ts"
import { makeDecisionWriteHandlers } from "./decisions.ts"
import { makeLibraryWriteHandlers } from "./libraryWrites.ts"
import { makeAdoptWriteHandlers } from "./cardOrigins.ts"
import { makeProviderWriteHandlers } from "./providerWrites.ts"
import { makeRouteGuardWriteHandlers } from "./routeGuard.ts"
import { makeWorkflowWriteHandlers } from "./workflowWrites.ts"
import { makeThinkingPreservationWriteHandlers } from "./thinkingPreservation.ts"
import { makeMcpWriteHandlers } from "./mcpWrites.ts"
import { makeBoardWrites } from "./boardWrites.ts"
import { makeFunctionWrites } from "./functionWrites.ts"
import { makeWriteHandlers } from "./writes.ts"
import { makeStImportWriteHandlers } from "./stImportWrites.ts"
import { makeStImportJobWriteHandlers } from "./stImportJobWrites.ts"
import { trackSummaryTouches } from "./summaryValidity.ts"
import { attributed, trackAutoRuns } from "./autoGuard.ts"
import { JAVASCRIPT_RELEASED } from "@dreamspan/shared/javaScriptMode.ts"
import { JavaScriptTools } from "./javaScriptDefault.ts"
import { runWarmWorker } from "./warmWorker.ts"
import { describeWriterStop } from "./startupError.ts"
import type { WorkerRunner } from "effect/workers"

interface WriterWorkerData {
  readonly warmPool?: boolean
  readonly draftClock?: SharedArrayBuffer | null
  readonly dbPath: string
  readonly binLimits?: BinLimits
  readonly javaScriptTools?: boolean
}

const makeHandlers = (binLimits: BinLimits, draftClock: SharedArrayBuffer | null) =>
  Layer.unwrap(
    Effect.gen(function* () {
      // After the migrations, which make the tables it watches.
      yield* installStorageKindValidation
      yield* trackSummaryTouches(yield* SqlClient.SqlClient)
      yield* trackAutoRuns(yield* SqlClient.SqlClient)
      // One bin (and draft store) for every handler group.
      const bin = makeBin(
        yield* SqlClient.SqlClient,
        binLimits,
        draftClock === null ? Date.now : () => Number(Atomics.load(new BigInt64Array(draftClock), 0))
      )
      // The old workshop pages' first messages, which nothing reads now: to recovered texts with
      // their history, before anything else is written (pendingChats.ts).
      yield* fileLegacyWorkshopDrafts(yield* SqlClient.SqlClient, bin).pipe(
        transaction(yield* SqlClient.SqlClient, "FileLegacyWorkshopDrafts")
      )
      const [graph, library, binOps, providers, accounts, chatSetup, generation] = yield* Effect.all([
        makeWriteHandlers(bin),
        makeLibraryWriteHandlers(bin),
        makeBinWriteHandlers(bin, binLimits),
        makeProviderWriteHandlers,
        makeAccountWriteHandlers,
        makeChatSetupWriteHandlers(bin),
        makeGenerationWriteHandlers
      ])
      // --- ST data folder import (ARCHITECTURE.md §13)
      const prefix = makeStImportPrefix()
      const stImport = yield* makeStImportWriteHandlers(prefix)
      const adoption = yield* makeAdoptWriteHandlers(
        library.ImportFile,
        chatSetup.StartChat,
        library.CommitEditorDrafts,
        bin.drafts
      )
      const startup = yield* StartupReport
      const startupReport = new DatabaseStartup({
        broken: startup.broken.map((row) => new BrokenReferences(row)),
        applied: startup.applied
      })
      const { handlers: effects, binForSwipe } = yield* makeWorkshopEffectHandlers(
        {
          ...library,
          ...chatSetup,
          ...graph,
          ...binOps,
          ...generation,
          ...(yield* makeHistoryWriteHandlers),
          // A card added from a card source by the workshop (cardextools1).
          AdoptRemoteCard: adoption.AdoptRemoteCard
        },
        bin
      )
      const reversals = yield* makeChangeReversalWriteHandlers({ EditRef: library.EditRef })
      const swipes = yield* makeWorkshopSwipeHandlers(bin.drafts, { ...graph, ...binOps, ...reversals, binForSwipe })
      const served = WriteOps.of(
        providerDefinitionHandlers(
          stateModuleHandlers(
            stImportPrefixHandlers(
              {
                GetDatabaseStartup: () => Effect.succeed(startupReport),
                ...(yield* makeHistoryWriteHandlers),
                ...(yield* makeInsertWriteHandlers(bin)),
                ...(yield* makeMoveWriteHandlers(bin)),
                ...(yield* makeMergeWriteHandlers(bin)),
                // --- Parallel threads (spec/THREADS.md §5)
                ...(yield* makeThreadWriteHandlers(bin)),
                ...(yield* makeNoteCopyWriteHandlers(bin)),

                ...graph,
                ...library,
                ...binOps,
                ...providers,
                ...(yield* makeRouteGuardWriteHandlers),
                ...(yield* makeWorkflowWriteHandlers),
                // --- MCP servers (spec/MCP.md §12)
                ...(yield* makeMcpWriteHandlers),
                // --- Stored functions (spec/JAVASCRIPT.md §9)
                ...makeFunctionWrites(yield* SqlClient.SqlClient, bin.drafts).handlers,
                // --- Story maps (spec/BOARDS.md)
                ...makeBoardWrites(yield* SqlClient.SqlClient, bin.drafts),
                ...accounts,
                ...chatSetup,
                ...effects,
                ...reversals,
                ...swipes,
                ...(yield* makeWorkshopGrantWriteHandlers),
                ...(yield* makeWorkshopInputWrites(bin.drafts)),
                ...(yield* makeWorkshopSightWriteHandlers),
                ...(yield* makePersonaLockWriteHandlers),
                ...(yield* makeBlindChatWriteHandlers),
                ...(yield* makePluginWriteHandlers),
                ...(yield* makeFileVersionWriteHandlers),
                ...(yield* makeFileShareWriteHandlers),
                ...(yield* makeWorkingFolderWriteHandlers),
                ...stImport,
                ...(yield* makeStImportJobWriteHandlers),
                ...generation,
                ...(yield* makeLcmWriteHandlers(bin)),
                ...(yield* makeLcmQueueHandlers),
                ...(yield* makeLcmUiWriteHandlers),
                ...(yield* makeLcmEnableWriteHandlers(bin)),
                ...(yield* makeThinkingPreservationWriteHandlers(bin)),
                ...(yield* makeRolloutWriteHandlers(graph.AddSelectedVersion)),
                ...(yield* makeRolloutMaintenanceWriteHandlers),
                // --- `run_js` scripts and their calls (spec/JAVASCRIPT.md §7)
                ...(yield* makeScriptJournalWriteHandlers),
                ...(yield* makeScriptDetailWriteHandlers),
                // --- Subagents (spec/SUBAGENTS.md §11)
                ...(yield* makeSubagentWriteHandlers),
                ...(yield* makeSubagentSettingWriteHandlers),
                ...(yield* makeSubagentResumeHandlers),
                ...(yield* makeBoardDraftWriteHandlers),
                ...adoption,
                ...(yield* makeDecisionWriteHandlers(bin))
              },
              prefix
            )
          )
        )
      )
      // Each says who is writing, for the Auto runs its writes reach (db/autoGuard.ts).
      const tracked = attributed(served)
      return serveOps(WriteOps, Effect.succeed(tracked))
    })
  )

const serveWriter = (
  { dbPath, binLimits = defaultBinLimits, draftClock = null, javaScriptTools = JAVASCRIPT_RELEASED }: WriterWorkerData,
  runner: Layer.Layer<WorkerRunner.WorkerRunnerPlatform>
) =>
  RpcServer.layer<OpsOf<typeof WriteOps>>(WriteOps, { concurrency: 1 }).pipe(
    Layer.provide(
      makeHandlers(binLimits, draftClock).pipe(Layer.provide(Layer.succeed(JavaScriptTools, javaScriptTools)))
    ),
    Layer.provide(Migrations),
    Layer.provide(writerConnection(dbPath)),
    Layer.provide(RpcServer.layerProtocolWorkerRunner),
    Layer.provide(runner),
    Layer.launch,
    Effect.tapCause((cause) => Effect.logError(describeWriterStop(cause), cause)),
    Effect.provide(serverLogs)
  )

const initial = workerData as WriterWorkerData
if (initial.warmPool) runWarmWorker(serveWriter)
else NodeRuntime.runMain(serveWriter(initial, NodeWorkerRunner.layer), { disableErrorReporting: true })
