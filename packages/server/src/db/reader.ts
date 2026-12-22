import { serverLogs } from "../serverLogs.ts"
import { describeWorkerStop } from "./startupError.ts"
import { makePluginReadHandlers } from "./pluginData.ts"
import { makeFileVersionReadHandlers } from "./fileVersions.ts"
import { makeFileShareReadHandlers } from "./fileShares.ts"
import { makeWorkingFolderReadHandlers } from "./workingFolders.ts"
import { makeAgentHistoryReadHandlers } from "./agentHistoryReads.ts"
import { makeMergeReadHandlers } from "./merges.ts"
import { libraryMergePolicies, defaultLibraryMergePolicy } from "@dreamspan/shared/forkMerge.ts"
import { stateModuleHandlers } from "./stateModules.ts"
import { moduleHandlers } from "../assembler/modules.ts"
import { providerDefinitionHandlers } from "../providers/definitions.ts"
import { makeHistoryReadHandlers } from "./historyReads.ts"
import { makeAssembler, WorkerAssembler } from "../assembler/assembler.ts"
import { makeLcmPlanningHandlers } from "./lcmPlanning.ts"
import { makeLcmReadHandlers } from "./lcmReads.ts"
import { makeLcmEnableReadHandlers } from "./lcmEnableReads.ts"
import { makeLcmUiReadHandlers } from "./lcmUiReads.ts"
// Reader worker entry point. Each reader holds one read-only connection. Under WAL,
// readers never block the writer and the writer never blocks readers.
import { workerData } from "node:worker_threads"
import { defaultBinLimits, type BinLimits } from "@dreamspan/shared/bin.ts"
import { BinLimitDefaults } from "./binLimits.ts"
import { NodeRuntime, NodeWorkerRunner } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { RpcServer } from "effect/rpc"
import { makeAccountReadHandlers } from "./accounts.ts"
import { makeChatSetupReadHandlers } from "./chatSetupReads.ts"
import { makeAssemblyReadHandlers } from "./assemblyReads.ts"
import { readerConnection } from "./connection.ts"
import { makeEditorReadHandlers } from "./editorReads.ts"
import { makeImportReadHandlers } from "./importReads.ts"
import { makeInspectorReadHandlers } from "./inspectorReads.ts"
import { makeAgentReadHandlers } from "./agentReads.ts"
import { makeDetachedReadHandlers } from "./detachedWork.ts"
import { makeSubagentReadHandlers } from "./subagents.ts"
import { makeBoardDraftReadHandlers } from "./boardDrafts.ts"
import { makeSubagentSettingReadHandlers } from "./subagentSettings.ts"
import { makeMessageSearchHandlers } from "./messageSearch.ts"
import { makeCardTextSearchHandlers } from "./cardTextSearch.ts"
import { makeLibraryReplaceReadHandlers } from "./libraryReplace.ts"
import { makeWorkshopInputReads } from "./workshopInputs.ts"
import { makeWorkshopGrantReadHandlers } from "./workshopGrants.ts"
import { makeWorkshopSightReadHandlers } from "./workshopSight.ts"
import { makeChangeReversalReadHandlers } from "./changeReversals.ts"
import { makePersonaLockReadHandlers } from "./personaLocks.ts"
import { makeBlindChatReadHandlers } from "./blindChats.ts"
import { makeWorkshopAttachReadHandlers } from "./workshopAttach.ts"
import { ReadOps } from "./ops.ts"
import { type OpsOf, serveOps } from "./opsOf.ts"
import { makeProviderReadHandlers } from "./providerReads.ts"
import { makeRouteGuardReadHandlers } from "./routeGuard.ts"
import { makeWorkflowReadHandlers } from "./workflowReads.ts"
import { makeScriptHandoffReadHandlers } from "./scriptHandoffReads.ts"
import { makeScriptJournalReadHandlers } from "./scriptJournalOps.ts"
import { makeScriptStepReadHandlers } from "./scriptSteps.ts"
import { makeAgentTurnReadHandlers } from "./agentTurnReads.ts"
import { makeThinkingPreservationReadHandlers } from "./thinkingPreservation.ts"
import { makeMcpReadHandlers } from "./mcpReads.ts"
import { makeBoardReadHandlers } from "./boardReads.ts"
import { makeFunctionReadHandlers } from "./functionReads.ts"
import { makeReadHandlers } from "./reads.ts"
import { makeStImportReadHandlers } from "./stImportReads.ts"
import { makeStImportPlanReadHandlers } from "./stImportPlanReads.ts"
import { runWarmWorker } from "./warmWorker.ts"
import type { WorkerRunner } from "effect/workers"
import { JAVASCRIPT_RELEASED } from "@dreamspan/shared/javaScriptMode.ts"
import { JavaScriptTools } from "./javaScriptDefault.ts"

interface ReaderWorkerData {
  readonly warmPool?: boolean
  readonly dbPath: string
  readonly binLimits?: BinLimits
  readonly javaScriptTools?: boolean
}

// A handler's defect answers its own request, so the pool (readerPool.ts) takes a Defect
// message for the protocol failing. Typed through `OpsOf` and `serveOps`, never inferred against
// the group (opsOf.ts).
const serveReader = (
  { dbPath, binLimits, javaScriptTools }: ReaderWorkerData,
  runner: Layer.Layer<WorkerRunner.WorkerRunnerPlatform>
) =>
  RpcServer.layer<OpsOf<typeof ReadOps>>(ReadOps, { concurrency: 1, disableFatalDefects: true }).pipe(
    Layer.provide(
      serveOps(
        ReadOps,
        Effect.flatMap(
          libraryMergePolicies.register(defaultLibraryMergePolicy).pipe(Effect.andThen(makeAssembler)),
          (assembler) =>
            Effect.map(
              Effect.all([
                makeHistoryReadHandlers.pipe(
                  Effect.flatMap((history) =>
                    Effect.map(makeAgentHistoryReadHandlers, (agent) => ({ ...history, ...agent }))
                  )
                ),
                makeReadHandlers.pipe(Effect.provideService(BinLimitDefaults, binLimits ?? defaultBinLimits)),
                makeProviderReadHandlers,
                makeAccountReadHandlers,
                makeImportReadHandlers,
                makeChatSetupReadHandlers,
                // --- ST data folder import (ARCHITECTURE.md §13)
                makeStImportReadHandlers,
                makeStImportPlanReadHandlers,
                makeEditorReadHandlers,
                makeAssemblyReadHandlers,
                makeInspectorReadHandlers,
                makeLcmPlanningHandlers,
                makeLcmReadHandlers,
                makeLcmUiReadHandlers,
                makeLcmEnableReadHandlers,
                makeMergeReadHandlers,
                makeAgentReadHandlers,
                makeMessageSearchHandlers,
                makeCardTextSearchHandlers,
                makeLibraryReplaceReadHandlers,
                makeWorkshopGrantReadHandlers,
                makeWorkshopInputReads,
                makeWorkshopSightReadHandlers,
                makeWorkshopAttachReadHandlers,
                makePluginReadHandlers,
                makeMcpReadHandlers,
                makeFunctionReadHandlers,
                makeBoardReadHandlers,
                makeFileVersionReadHandlers,
                makeFileShareReadHandlers,
                makeWorkingFolderReadHandlers,
                makeDetachedReadHandlers,
                makeSubagentReadHandlers,
                makeSubagentSettingReadHandlers,
                makePersonaLockReadHandlers,
                makeBlindChatReadHandlers,
                makeChangeReversalReadHandlers,
                makeRouteGuardReadHandlers,
                makeWorkflowReadHandlers,
                makeThinkingPreservationReadHandlers,
                makeAgentTurnReadHandlers,
                makeScriptJournalReadHandlers,
                makeScriptHandoffReadHandlers,
                makeScriptStepReadHandlers,
                makeBoardDraftReadHandlers
              ]),
              ([
                history,
                core,
                providers,
                accounts,
                imports,
                chatSetup,
                stImport,
                stImportPlan,
                editor,
                assembly,
                inspector,
                planning,
                lcm,
                lcmUi,
                lcmEnable,
                merges,
                agent,
                messageSearch,
                cardTextSearch,
                libraryReplace,
                grants,
                inputs,
                sight,
                attached,
                plugins,
                mcp,
                functions,
                boards,
                fileVersions,
                fileShares,
                workingFolders,
                detached,
                subagents,
                subagentSettings,
                personaLocks,
                blindChats,
                reversals,
                routeGuard,
                workflows,
                thinkingPreservation,
                agentTurns,
                scripts,
                scriptHandoffs,
                scriptSteps,
                boardDrafts
              ]) =>
                ReadOps.of(
                  stateModuleHandlers(
                    providerDefinitionHandlers(
                      moduleHandlers({
                        ...history,
                        ...core,
                        ...providers,
                        ...routeGuard,
                        ...workflows,
                        ...thinkingPreservation,
                        ...agentTurns,
                        ...scripts,
                        ...scriptHandoffs,
                        ...scriptSteps,
                        ...boardDrafts,
                        ...accounts,
                        ...imports,
                        ...chatSetup,
                        ...stImport,
                        ...stImportPlan,
                        ...editor,
                        ...reversals,
                        ...assembly,
                        ...inspector,
                        ...planning,
                        ...lcm,
                        ...lcmUi,
                        ...lcmEnable,
                        ...merges,
                        ...agent,
                        ...messageSearch,
                        ...cardTextSearch,
                        ...libraryReplace,
                        ...grants,
                        ...inputs,
                        ...sight,
                        ...attached,
                        ...plugins,
                        ...mcp,
                        ...functions,
                        ...boards,
                        ...fileVersions,
                        ...fileShares,
                        ...workingFolders,
                        ...personaLocks,
                        ...blindChats,
                        ...detached,
                        ...subagents,
                        ...subagentSettings
                      })
                    )
                  )
                )
            ).pipe(Effect.provideService(WorkerAssembler, assembler))
        )
      ).pipe(Layer.provide(Layer.succeed(JavaScriptTools, javaScriptTools ?? JAVASCRIPT_RELEASED)))
    ),
    Layer.provide(readerConnection(dbPath)),
    Layer.provide(RpcServer.layerProtocolWorkerRunner),
    Layer.provide(runner),
    Layer.launch,
    Effect.tapCause((cause) => Effect.logError(describeWorkerStop("Database reader stopped", cause), cause)),
    Effect.provide(serverLogs)
  )

const initial = workerData as ReaderWorkerData
if (initial.warmPool) runWarmWorker(serveReader)
else NodeRuntime.runMain(serveReader(initial, NodeWorkerRunner.layer), { disableErrorReporting: true })
