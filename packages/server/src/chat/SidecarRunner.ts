// Generalized non-blocking background stage runner (spec/WORKFLOWS.md §5.5):
// executes any `blocking: false` workflow stage as a linked child rollout
// (`spawned_by_rollout_id`, `role = 'sidecar'`), tracked independently per `(versionId, stageId)`
// so multiple background stages can run concurrently, chain off each other, stream live progress
// with `{ stageId, stageName }`, and be individually stopped or manually re-run.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { compatiblePlan, type SavedPlan } from "../agent/stageResume.ts"
import { noteAgentId } from "@dreamspan/shared/noteAudience.ts"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import {
  cascadeAutoBackgroundStages,
  planWorkflowStages,
  type PlannedStage,
  type PresetSlotChoice,
  type ResolvedWorkflowSlots
} from "@dreamspan/shared/workflowResolution.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Semaphore, Stream } from "effect"
import { stageFinished } from "../agent/stageResume.ts"
import { withRunJs } from "../agent/javascript/frozenTools.ts"
import { stepsOf } from "../agent/steps.ts"
import { makePermit } from "../agent/approvals.ts"
import { dispatcherDefinition } from "../agent/dispatcher.ts"
import { loadingWireFor, offerableTools, planToolLoading, skillMarkerInput } from "../agent/loadingPlan.ts"
import { makeRolloutMediaHost } from "../agent/mediaHost.ts"
import { frozenOffer } from "../agent/toolLoading.ts"
import {
  freezeJavaScript,
  javaScriptAvailable,
  type JavaScriptPlan,
  mainScriptAccess,
  offersWork,
  planStageJavaScript
} from "../agent/javaScript.ts"
import { mcpOutputs } from "../agent/javascript/toolDocs.ts"
import { finalJavaScript, javaScriptAssembly, sameRunModel, tellJavaScript } from "../assembler/javaScriptPrompt.ts"
import { type BoundImageModel, type FrozenTool, type RolloutTool, frozenTool, offeredFor } from "../agent/tools.ts"
import { type McpWorkshopEntry, mcpLoadingOverrides, mcpSkillOf } from "../agent/tools/mcp.ts"
import { wantsAssetsManifest } from "../agent/tools/visualMedia.ts"
import { BOARD_TOOL_IDS } from "../agent/boardEdits.ts"
import { buildStoryAssetsManifest } from "../agent/visualAssetsManifest.ts"
import {
  buildIncomingHandoffs,
  dependsOnStage,
  finishStageDefinition,
  makeLiveStageMcpPolicy,
  reconstructStageHandoff,
  resolveStageTools,
  sliceTranscriptStages,
  stageContractText,
  type CompletedStageResult,
  type StageHandoffPayload
} from "../agent/workflowEngine.ts"
import type { ContextSnapshot, Generation } from "../assembler/types.ts"
import type { StageAssembly } from "../agent/session.ts"
import { AppConfig } from "../config.ts"
import { Reader, Writer } from "../db/Database.ts"
import { executionRegistry } from "../execution.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { Formats } from "../importer/Formats.ts"
import { MediaHolds } from "../importer/MediaHolds.ts"
import { replySpeaker, type StageAgent } from "../lcm/stageAgents.ts"
import { Summarizer } from "../lcm/Summarizer.ts"
import { McpConnections } from "../mcp/McpConnections.ts"
import { Providers } from "../providers/Providers.ts"
import { ChatHub } from "./ChatHub.ts"
import type { GenerationRequest } from "./Generator.ts"
import { hydrateMessageImages } from "./messageImages.ts"
import { Notices } from "./Notices.ts"
import { backgroundSources, type StageBrief, stageBriefs, stageResultRecord, withStageScripts } from "./stageRuns.ts"

export interface SidecarLaunchInput {
  readonly userId: UserId
  readonly chatId: ChatId
  readonly forkId: ForkId | null
  readonly slotId: SlotId
  readonly versionId: VersionId
  readonly parentRolloutId: string
  readonly checkpoint?: {
    readonly rolloutId: string
    readonly transcript: ReadonlyArray<AgentMessage>
    /** The server had stopped under it. */
    readonly restarted?: boolean
  }
  readonly leafSlotId: SlotId | null
  readonly stageId: string
  readonly stageName: string
  /** The stage's identity for note audiences (`noteAgentId`). */
  readonly noteAgent: string
  readonly plannedStage: PlannedStage
  /** How it calls its tools from JavaScript; one refused fails here, before it sends anything. */
  readonly javaScript?: JavaScriptPlan
  readonly sources: ReadonlyArray<{ readonly stageId: string; readonly rolloutId: string }>
  readonly startsBeforeReply: boolean
  readonly stageContinuity?: "per_turn" | "persistent"
  /** The workflow it runs under: with its stage id, which agent it is. */
  readonly workflowKey: string
  readonly workflowRef: string
  /** A persistent stage's briefs, kept in its history (a per-turn one's go in `stageHandoffs`). */
  readonly briefs?: ReadonlyArray<StageBrief>
  readonly stageThinkingMode?: "off" | "last_n" | "all"
  readonly stageThinkingLastN?: number
  readonly model: { readonly connection: ConnectionId; readonly model: ModelId }
  readonly preset?: PresetSlotChoice | undefined
  readonly defaultImageModel?: { readonly connection: ConnectionId; readonly model: ModelId } | null
  readonly availableImageModels?: ReadonlyArray<BoundImageModel> | undefined
  readonly tools: ReadonlyArray<RolloutTool<never>>
  readonly mcpServers?: ReadonlyArray<McpWorkshopEntry>
  readonly mcpChoices?: Readonly<Record<string, boolean>>
  readonly subagentModelPicks?: ReadonlyArray<string> | undefined
  readonly workingBudget?: number | undefined
  readonly assemblyNow?: number
  /** Whether the history was over its window when the reply waited for its summaries. */
  readonly partialBatch?: boolean
  /**
   * Whose summaries the stage waits for itself, before it is assembled: its own as a persistent stage,
   * else the story's. A persistent stage's history is planned again once it completes.
   */
  readonly summaries?: StageAgent | "story"
  readonly admittedLore?: {
    readonly stamp: string
    readonly lore: ReadonlyArray<{ readonly entry: string; readonly probability: number }>
  }
  readonly referenceManifest?: string
  readonly stageHandoffs?: string
  readonly writtenReply?: string
  readonly writtenReasoning?: string
  readonly speakerCardOnly: boolean
  readonly turnCap?: number
  readonly request: GenerationRequest
  readonly chatStateMutex?: Semaphore.Semaphore | undefined
  /** Invoked after this background stage finishes successfully (for chaining dependent background stages). */
  readonly onComplete?: (outcome: CompletedStageResult) => Effect.Effect<void>
}

interface ActiveSidecar {
  readonly rolloutId: string
  readonly key: string
  readonly userId: UserId
  readonly chatId: ChatId
  readonly versionId: VersionId
  readonly stageId: string
  readonly stageName: string
  readonly after: ReadonlyArray<string>
  label: string
  steps: ReadonlyArray<RolloutStep>
  fiber: Fiber.Fiber<void, never> | undefined
}

const activeKey = (versionId: VersionId, stageId: string) => `${versionId}:${stageId}`

const currentLabelOf = (steps: ReadonlyArray<RolloutStep>): string => {
  const running = [...steps].reverse().find((s) => s.kind === "tool" && s.status === "running")
  if (running && running.kind === "tool") {
    return running.progress || running.label || "Working…"
  }
  const last = [...steps].reverse().find((s) => s.kind === "tool")
  if (last && last.kind === "tool") return last.label || "Working…"
  return "Working…"
}

export class SidecarRunner extends Context.Service<
  SidecarRunner,
  {
    readonly launch: (input: SidecarLaunchInput) => Effect.Effect<void>
    readonly cancelInternal: (versionId: VersionId, stageId?: string) => Effect.Effect<void>
    readonly stop: (userId: UserId, versionId: VersionId, stageId?: string) => Effect.Effect<boolean>
    readonly liveIn: (chatId: ChatId) => Array<{
      readonly versionId: VersionId
      readonly stageId: string
      readonly stageName: string
      readonly after?: ReadonlyArray<string>
      readonly label?: string
      readonly steps?: ReadonlyArray<RolloutStep>
    }>
    readonly runManual: (input: {
      readonly userId: UserId
      readonly versionId: VersionId
      readonly forkId?: ForkId | null
      readonly stageId?: string | undefined
      /** When true alongside `stageId`, also cascade and chain dependent background stages. */
      readonly cascade?: boolean | undefined
    }) => Effect.Effect<boolean, NotFound>
  }
>()("rp/chat/SidecarRunner") {
  static readonly layer = Layer.effect(
    SidecarRunner,
    Effect.gen(function* () {
      const reader = yield* Reader
      const writer = yield* Writer
      const hub = yield* ChatHub
      const notices = yield* Notices
      const config = yield* AppConfig
      const execution = yield* executionRegistry
      const providersOpt = yield* Effect.serviceOption(Providers)
      const mcpOpt = yield* Effect.serviceOption(McpConnections)
      const workshopFilesOpt = yield* Effect.serviceOption(WorkshopFiles)
      const holdsOpt = yield* Effect.serviceOption(MediaHolds)
      const formatsOpt = yield* Effect.serviceOption(Formats)
      const summarizer = yield* Summarizer
      const scope = yield* Effect.scope

      const active = new Map<string, ActiveSidecar>()
      const versionMutexes = new Map<VersionId, Semaphore.Semaphore>()
      const getVersionMutex = (versionId: VersionId): Semaphore.Semaphore => {
        let mutex = versionMutexes.get(versionId)
        if (!mutex) {
          mutex = Semaphore.makeUnsafe(1)
          versionMutexes.set(versionId, mutex)
        }
        return mutex
      }
      const pruneVersionMutex = (versionId: VersionId) => {
        for (const entry of active.values()) {
          if (entry.versionId === versionId) return
        }
        versionMutexes.delete(versionId)
      }

      const release = ({ userId, rolloutId }: ActiveSidecar) =>
        writer.ReleaseStageRun({ userId, rolloutId }).pipe(Effect.ignore)

      const stopEntry = (entry: ActiveSidecar) =>
        Effect.gen(function* () {
          yield* release(entry)
          if (entry.fiber) yield* Fiber.interrupt(entry.fiber)
        })

      const cancelInternal = (versionId: VersionId, stageId?: string) =>
        Effect.gen(function* () {
          const matching: Array<ActiveSidecar> = []
          for (const [key, entry] of active.entries()) {
            if (entry.versionId !== versionId || (stageId !== undefined && entry.stageId !== stageId)) continue
            active.delete(key)
            matching.push(entry)
          }
          for (const entry of matching) yield* stopEntry(entry)
        })

      /**
       * Plans a persistent stage's summaries once its run is saved, at its branch's newest message: a
       * late or manual run may end after the story has gone on.
       */
      const planStage = (input: SidecarLaunchInput) =>
        Effect.gen(function* () {
          const stage = input.summaries
          if (!stage || stage === "story") return
          const forks = input.forkId
            ? yield* reader
                .ListForks({ userId: input.userId, chatId: input.chatId })
                .pipe(Effect.orElseSucceed(() => []))
            : []
          yield* summarizer.afterReply({
            userId: input.userId,
            chatId: input.chatId,
            leafSlotId: forks.find((f) => f.id === input.forkId)?.tipSlotId ?? input.slotId,
            ...(input.forkId ? { forkId: input.forkId } : {}),
            stage
          })
        })

      const launch = (input: SidecarLaunchInput): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (Option.isNone(providersOpt)) return
          const providers = providersOpt.value
          const outputStrategy = execution.replies.get("reply")
          const agentStrategy = execution.replyStrategies.get("agent")
          if (!outputStrategy || !agentStrategy) return

          const key = activeKey(input.versionId, input.stageId)
          const previous = active.get(key)
          const sidecarRolloutId = input.checkpoint?.rolloutId ?? uuidv7()
          const after = [...input.plannedStage.effectiveAfter]
          const stageTag = {
            id: input.stageId,
            name: input.stageName,
            kind: "stage" as const,
            position: "background" as const
          }
          const entry: ActiveSidecar = {
            rolloutId: sidecarRolloutId,
            key,
            userId: input.userId,
            chatId: input.chatId,
            versionId: input.versionId,
            stageId: input.stageId,
            stageName: input.stageName,
            after,
            label: "Starting…",
            steps: [],
            fiber: undefined
          }
          // Reserve the launch before waiting. A third launch can supersede this one even
          // while the first is still unwinding.
          active.set(key, entry)
          if (previous) {
            yield* stopEntry(previous)
            if (active.get(key) !== entry) return
          }
          hub.publish(input.chatId, {
            _tag: "Sidecar",
            versionId: input.versionId,
            stageId: input.stageId,
            stageName: input.stageName,
            ...(after.length > 0 ? { after } : {}),
            status: "running",
            label: entry.label
          })

          let failureMessage: string | undefined
          let completedResult: CompletedStageResult | undefined
          const runEffect = Effect.gen(function* () {
            if (active.get(key) !== entry) return yield* Effect.interrupt
            const seed = input.checkpoint?.transcript
            const finished = seed !== undefined && stageFinished(seed)
            if (input.javaScript?._tag === "Refused" && !finished)
              return yield* Effect.fail(new Error(input.javaScript.message))
            const pinned = yield* writer.PinStageRun({
              userId: input.userId,
              chatId: input.chatId,
              forkId: input.forkId,
              slotId: input.slotId,
              versionId: input.versionId,
              leafSlotId: input.leafSlotId,
              stageId: input.stageId,
              rolloutId: sidecarRolloutId,
              sources: input.sources,
              workflowKey: input.workflowKey,
              continuity: input.stageContinuity ?? "per_turn"
            })
            if (!pinned || active.get(key) !== entry) return yield* Effect.interrupt
            const hasMapTools = input.tools.some((t) => BOARD_TOOL_IDS.has(t.id))
            const hasMcpTools = input.tools.some((t) => t.mcp !== undefined)
            const assetsManifest = wantsAssetsManifest(input.tools)
              ? yield* buildStoryAssetsManifest(reader, {
                  userId: input.userId,
                  chatId: input.chatId,
                  forkId: input.forkId,
                  leafSlotId: input.leafSlotId,
                  versionId: input.versionId,
                  rolloutId: input.parentRolloutId
                })
              : ""

            const effectiveImageModels = input.availableImageModels ?? []
            const runTools = yield* offeredFor(input.tools, {
              reader,
              userId: input.userId,
              chatId: input.chatId,
              forkId: input.forkId,
              leafSlotId: input.leafSlotId,
              contract: "final_text",
              kind: "rp",
              execution,
              ...(input.subagentModelPicks ? { subagentModelPicks: input.subagentModelPicks } : {}),
              availableImageModels: effectiveImageModels
            })
            const markerSkills = hasMcpTools
              ? skillMarkerInput(execution, "rp", yield* offerableTools({ reader, userId: input.userId }, runTools))
              : undefined

            const contract = stageContractText(input.plannedStage, false)
            const partialBatch =
              input.summaries && input.leafSlotId
                ? yield* summarizer.beforeReply({
                    userId: input.userId,
                    chatId: input.chatId,
                    leafSlotId: input.leafSlotId,
                    ...(input.forkId ? { forkId: input.forkId } : {}),
                    stage: input.summaries
                  })
                : input.partialBatch
            const stageAssembly = {
              ...(partialBatch ? { partialBatch } : {}),
              includeVersionState: true,
              workflowKey: input.workflowKey,
              ...(input.preset
                ? {
                    preset:
                      input.preset.revision !== undefined
                        ? { ref: input.preset.ref, revision: input.preset.revision }
                        : { ref: input.preset.ref }
                  }
                : {}),
              ...(input.admittedLore ? { decisions: input.admittedLore } : {}),
              agent: {
                instructions: input.plannedStage.stage.instructions,
                splitContract: contract,
                workflowRef: input.workflowRef,
                stageId: input.stageId,
                stageName: input.stageName,
                stageKind: "stage",
                stagePosition: input.startsBeforeReply ? "background_pre" : "background_post",
                ...(input.stageContinuity !== undefined ? { stageContinuity: input.stageContinuity } : {}),
                ...(input.stageThinkingMode !== undefined ? { stageThinkingMode: input.stageThinkingMode } : {}),
                ...(input.stageThinkingLastN !== undefined ? { stageThinkingLastN: input.stageThinkingLastN } : {}),
                allowPrefill: false,
                speakerCardOnly: input.speakerCardOnly,
                splitPhase: "sidecar",
                ...(input.workingBudget !== undefined ? { workingBudget: input.workingBudget } : {}),
                ...(input.referenceManifest ? { referenceManifest: input.referenceManifest } : {}),
                ...(assetsManifest ? { assetsManifest } : {}),
                ...(hasMapTools ? { namesMap: true } : {}),
                ...(markerSkills ? { skills: markerSkills } : {}),
                ...(input.briefs?.length
                  ? { pendingReminders: input.briefs.map(({ kind, title, content }) => ({ kind, title, content })) }
                  : {}),
                ...(input.stageHandoffs ? { stageHandoffs: input.stageHandoffs } : {}),
                ...(input.writtenReply ? { writtenReply: input.writtenReply } : {}),
                ...(input.writtenReasoning ? { writtenReasoning: input.writtenReasoning } : {})
              }
            } satisfies StageAssembly
            const told = javaScriptAssembly(input.javaScript?.javaScript)
            const assembly = tellJavaScript(stageAssembly, told)
            const assemblyNow = input.assemblyNow ?? Date.now()
            const assembleSidecar = (of: StageAssembly) =>
              reader
                .AssembleContext({
                  noteAgent: input.noteAgent,
                  userId: input.userId,
                  chatId: input.chatId,
                  slotId: input.slotId,
                  versionId: input.versionId,
                  forkId: input.forkId,
                  now: assemblyNow,
                  timeZone: "UTC",
                  frozen: null,
                  model: input.model,
                  ...of
                })
                .pipe(Effect.mapError((e) => new Error(String(e))))
            const assembled = yield* assembleSidecar(assembly)

            const freshGen = JSON.parse(assembled.generation) as Generation
            const sidecarModel = freshGen.model
            if (!sidecarModel) {
              return yield* Effect.fail(new Error(`Model for background stage "${input.stageName}" is unavailable.`))
            }

            const sidecarMcpServers = input.mcpServers ?? []
            const sidecarLoading = yield* planToolLoading(
              { execution, reader, userId: input.userId },
              {
                kind: "rp",
                tools: runTools,
                model: sidecarModel,
                skills: sidecarMcpServers.map((s) => mcpSkillOf(s.connection, true)),
                ...(sidecarMcpServers.length ? { loading: mcpLoadingOverrides(sidecarMcpServers, true) } : {}),
                cards: []
              }
            )
            const sidecarLoadingWire = loadingWireFor(execution, sidecarModel)
            const finishDef = finishStageDefinition(input.plannedStage, false)
            const sidecarDirect: ReadonlyArray<FrozenTool> = [
              ...frozenOffer(sidecarLoading.offer.tools, sidecarLoading.offer.deferred, frozenTool),
              finishDef,
              ...(sidecarLoading.offer.deferred.size && sidecarLoadingWire?.dispatcher
                ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                : [])
            ]
            const frozen = yield* freezeJavaScript({
              actor: {
                execution,
                reader,
                userId: input.userId,
                chatId: input.chatId,
                forkId: input.forkId,
                slotId: input.slotId,
                versionId: input.versionId,
                noteAgent: freshGen.noteAgent
              },
              // One that had finished sends nothing more, so it needs no plan.
              javaScript: finished ? undefined : input.javaScript?.javaScript,
              offered: sidecarDirect,
              tools: sidecarLoading.offer.tools,
              cardSkills: sidecarLoading.cardSkills,
              loadingWire: sidecarLoadingWire,
              access: mainScriptAccess(false),
              outputs: mcpOutputs(sidecarMcpServers.map((s) => s.connection)),
              images: sidecarModel.vision !== false,
              stage: { mcp: Option.getOrUndefined(mcpOpt) }
            })
            if (frozen._tag === "Refused") return yield* Effect.fail(new Error(frozen.message))
            const { offered: sidecarFrozen } = frozen.offer
            const javaScript = finished ? input.javaScript?.javaScript : frozen.run.javaScript
            // Only's guidance is known now, or a default it can't use became Off: assembled as it's sent.
            const final = finalJavaScript(told, javaScript)
            const sentAssembly = final === undefined ? assembly : tellJavaScript(stageAssembly, final)
            const sent = final === undefined ? assembled : yield* assembleSidecar(sentAssembly)
            const sidecarGen = JSON.parse(sent.generation) as Generation
            const assembledSnapshot = JSON.parse(sent.snapshot) as ContextSnapshot
            if (!sameRunModel(sidecarModel, sidecarGen.model))
              return yield* Effect.fail(
                new Error(`The settings of the model for background stage "${input.stageName}" changed. Try again.`)
              )
            const effectiveTurnCap = input.plannedStage.stage.requestCap ?? input.turnCap ?? 12
            const snapshot = JSON.stringify({
              ...assembledSnapshot,
              sidecar: {
                workflowKey: input.workflowKey,
                versionId: input.versionId,
                stageId: input.stageId,
                stageName: input.stageName,
                after
              },
              agent: {
                mode: "default",
                contract: "final_text",
                turnCap: effectiveTurnCap,
                inspection: sidecarGen.inspection,
                tools: sidecarFrozen,
                ...(javaScript ? { javaScript } : {})
              }
            })

            const startRollout = writer
              .StartSidecarRollout({
                ...(input.checkpoint ? { resume: true } : {}),
                userId: input.userId,
                parentRolloutId: input.parentRolloutId,
                rolloutId: sidecarRolloutId,
                connectionId: sidecarModel.connectionId as ConnectionId,
                modelId: sidecarModel.modelId as ModelId,
                snapshot,
                mode: "default",
                forkId: input.forkId,
                versionId: input.versionId,
                stageId: input.stageId,
                stageName: input.stageName
              })
              .pipe(Effect.mapError((e) => new Error(String(e))))

            let selected = false
            const record = stageResultRecord(input.stageId, assembledSnapshot, input.briefs)
            const finishRollout = (status: "completed" | "failed" | "stopped", error: string | null) =>
              writer.FinishRollout({
                userId: input.userId,
                rolloutId: sidecarRolloutId,
                versionId: input.versionId,
                status,
                error,
                ...(status === "completed"
                  ? {
                      stage: input.stageContinuity === "persistent" ? record : { ...record, reminders: [] }
                    }
                  : {})
              })

            const media = makeRolloutMediaHost({
              dataDir: config.dataDir,
              userId: input.userId,
              chatId: input.chatId,
              versionId: input.versionId,
              rolloutId: sidecarRolloutId,
              reader,
              writer,
              providers,
              ...(Option.isSome(holdsOpt) ? { holds: holdsOpt.value } : {}),
              ...(Option.isSome(formatsOpt) ? { formats: formatsOpt.value } : {}),
              ...(input.request.autoGuard !== undefined ? { auto: input.request.autoGuard } : {}),
              defaultImageModel: null,
              availableImageModels: effectiveImageModels
            })

            const stageMcpChoices = input.mcpChoices ?? {}
            const stageMcpIdSet = new Set(sidecarMcpServers.map((s) => s.connection.id))
            const liveMcp = makeLiveStageMcpPolicy({
              reader,
              userId: input.userId,
              chatId: input.chatId,
              slotId: input.slotId,
              forkId: input.forkId,
              stageId: input.stageId,
              initialMcpChoices: stageMcpChoices
            })
            const chatStateMutex = input.chatStateMutex ?? getVersionMutex(input.versionId)

            let stageResult:
              | {
                  readonly handoff: StageHandoffPayload
                  readonly messages: ReadonlyArray<AgentMessage>
                  readonly steps: ReadonlyArray<RolloutStep>
                }
              | undefined

            const stream = agentStrategy.run({
              purpose: "generation",
              request: input.request,
              generation: sidecarGen,
              rolloutId: sidecarRolloutId,
              output: outputStrategy.create({
                prefix: null,
                request: input.request,
                generation: sidecarGen,
                rolloutId: sidecarRolloutId
              }),
              providers,
              agent: {
                plan: {
                  strategy: "agent",
                  tools: runTools.map((t) => t.id),
                  contract: "final_text",
                  turnCap: effectiveTurnCap
                },
                mode: "default",
                ...frozen.run,
                ...(seed?.length
                  ? { resume: { transcript: seed, ...(input.checkpoint?.restarted ? { restarted: true } : {}) } }
                  : {}),
                recentPrefix: assembledSnapshot.lcm?.measure?.recentNow,
                ...(input.stageContinuity === "persistent"
                  ? {
                      persistentStage: {
                        workflowRef: input.workflowRef,
                        stageId: input.stageId,
                        stageName: input.stageName,
                        ...(input.stageThinkingMode === undefined ? {} : { thinkingMode: input.stageThinkingMode })
                      }
                    }
                  : {}),
                assembly: sentAssembly,
                allowsOutside: false,
                ...frozen.offer,
                kind: "rp",
                ...(sidecarLoadingWire ? { loadingWire: sidecarLoadingWire } : {}),
                ...(input.workingBudget !== undefined ? { workingBudget: input.workingBudget } : {}),
                ...(input.subagentModelPicks ? { subagentModelPicks: input.subagentModelPicks } : {}),
                storyHelperMcpIds: stageMcpIdSet,
                storyMcpLive: {
                  choicesNow: liveMcp.choicesNow,
                  workflowBindingsNow: liveMcp.workflowBindingsNow
                },
                chatStateMutex,
                reader,
                writer,
                media,
                permit: makePermit({
                  registries: execution,
                  reader,
                  writer,
                  userId: input.userId,
                  chatId: input.chatId,
                  rolloutId: sidecarRolloutId,
                  story: liveMcp
                }),
                onChanged: (target) => {
                  hub.publish(target, { _tag: "Reload" })
                },
                onState: () => hub.publish(input.chatId, { _tag: "State" }),
                onDisplayChanged: () => notices.publish(input.userId, { _tag: "DisplayPrefsChanged" }),
                onLibraryChanged: () => notices.publish(input.userId, { _tag: "LibraryChanged" }),
                stageRun: {
                  role: "stage",
                  stage: {
                    stageId: input.stageId,
                    stageName: input.stageName,
                    stageKind: "stage",
                    phase: "sidecar",
                    after
                  },
                  plannedStage: input.plannedStage,
                  allowPass: false,
                  background: true,
                  onSteps: (steps) => {
                    if (active.get(key) !== entry) return
                    const tagged = steps.map((s) => ({ ...s, stage: stageTag }))
                    entry.steps = tagged
                    entry.label = currentLabelOf(tagged)
                    hub.publish(input.chatId, {
                      _tag: "Sidecar",
                      versionId: input.versionId,
                      stageId: input.stageId,
                      stageName: input.stageName,
                      ...(after.length > 0 ? { after } : {}),
                      status: "running",
                      label: entry.label,
                      steps: [...tagged]
                    })
                  },
                  onDone: (res) => {
                    stageResult = { handoff: res.handoff, messages: res.messages, steps: res.steps }
                  }
                }
              },
              resolveImages: (assembledReq) =>
                hydrateMessageImages(
                  assembledReq,
                  sidecarModel,
                  (id) => reader.GetMediaFile({ userId: input.userId, mediaId: id }),
                  config.dataDir
                )
            })

            // A crash between saving finish_stage and closing the child needs no model request.
            if (seed && finished) {
              stageResult = {
                handoff: reconstructStageHandoff(input.plannedStage, seed),
                messages: seed,
                steps: stepsOf(seed, withRunJs(sidecarFrozen, input.javaScript?.javaScript), true)
              }
            }
            yield* Effect.acquireUseRelease(
              startRollout,
              () => (stageResult ? Effect.void : Stream.runDrain(stream)),
              (_, exit) => {
                const status = Exit.isFailure(exit)
                  ? Cause.hasInterruptsOnly(exit.cause)
                    ? "stopped"
                    : "failed"
                  : active.get(key) === entry
                    ? "completed"
                    : "stopped"
                const errText = Exit.isFailure(exit)
                  ? Option.getOrNull(
                      Option.map(Cause.findErrorOption(exit.cause), (e) => (e instanceof Error ? e.message : String(e)))
                    )
                  : null
                if (errText) failureMessage = errText.slice(0, 240)
                return finishRollout(status, errText).pipe(
                  Effect.map((accepted) => {
                    selected = accepted
                  }),
                  Effect.catch((error) =>
                    Effect.logError("Saving background stage failed", error).pipe(
                      Effect.andThen(finishRollout("failed", "Saving background stage failed").pipe(Effect.ignore))
                    )
                  )
                )
              }
            )

            if (!selected || active.get(key) !== entry) return yield* Effect.interrupt
            completedResult = {
              sidecarRolloutId,
              stageId: input.stageId,
              stageName: input.stageName,
              stageKind: "stage",
              includeAutoSummary: input.plannedStage.stage.includeAutoSummary !== false,
              handoff: stageResult?.handoff ?? { briefs: {} },
              messages: stageResult?.messages ?? [],
              tools: sidecarFrozen,
              steps: stageResult?.steps ?? entry.steps,
              outboundHandoffs: input.plannedStage.outboundHandoffs
            }
            yield* planStage(input)
          }).pipe(
            Effect.tap(() =>
              active.get(key) === entry && completedResult && input.onComplete
                ? input
                    .onComplete(completedResult)
                    .pipe(
                      Effect.catch((err) =>
                        Effect.logWarning(`Background stage chaining after ${input.stageId} failed`, err)
                      )
                    )
                : Effect.void
            ),
            Effect.ensuring(release(entry)),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (active.has(key) && active.get(key) !== entry) return
                active.delete(key)
                pruneVersionMutex(input.versionId)
                const status = Exit.isSuccess(exit)
                  ? ("done" as const)
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? ("stopped" as const)
                    : ("failed" as const)
                const errLabel =
                  status === "failed"
                    ? (failureMessage ??
                      (Exit.isFailure(exit)
                        ? Option.getOrUndefined(
                            Option.map(Cause.findErrorOption(exit.cause), (e) =>
                              (e instanceof Error ? e.message : String(e)).slice(0, 240)
                            )
                          )
                        : undefined))
                    : undefined
                hub.publish(input.chatId, {
                  _tag: "Sidecar",
                  versionId: input.versionId,
                  stageId: input.stageId,
                  stageName: input.stageName,
                  ...(after.length > 0 ? { after } : {}),
                  status,
                  ...(errLabel ? { label: errLabel } : {}),
                  ...(entry.steps.length > 0 ? { steps: [...entry.steps] } : {})
                })
                hub.publish(input.chatId, { _tag: "Reload" })
                hub.publish(input.chatId, { _tag: "State" })
              })
            ),
            Effect.catch((error) =>
              Effect.logWarning(
                `Background stage "${input.stageId}" failed for version ${input.versionId}`,
                error
              ).pipe(Effect.asVoid)
            )
          )

          entry.fiber = yield* Effect.forkIn(Effect.interruptible(runEffect), scope)
        }).pipe(Effect.uninterruptible)

      const stop = (userId: UserId, versionId: VersionId, stageId?: string): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (stageId !== undefined) {
            const entry = active.get(activeKey(versionId, stageId))
            if (!entry || entry.userId !== userId) return false
            yield* cancelInternal(versionId, stageId)
            return true
          }
          let any = false
          for (const entry of [...active.values()]) {
            if (entry.versionId !== versionId || entry.userId !== userId) continue
            any = true
            yield* cancelInternal(versionId, entry.stageId)
          }
          return any
        })

      const liveIn = (chatId: ChatId) => {
        const out: Array<{
          readonly versionId: VersionId
          readonly stageId: string
          readonly stageName: string
          readonly after?: ReadonlyArray<string>
          readonly label?: string
          readonly steps?: ReadonlyArray<RolloutStep>
        }> = []
        for (const entry of active.values()) {
          if (entry.chatId !== chatId) continue
          out.push({
            versionId: entry.versionId,
            stageId: entry.stageId,
            stageName: entry.stageName,
            ...(entry.after.length > 0 ? { after: entry.after } : {}),
            label: entry.label,
            ...(entry.steps.length > 0 ? { steps: [...entry.steps] } : {})
          })
        }
        return out
      }

      const runManual = ({
        userId,
        versionId,
        forkId,
        stageId,
        cascade
      }: {
        readonly userId: UserId
        readonly versionId: VersionId
        readonly forkId?: ForkId | null
        readonly stageId?: string | undefined
        readonly cascade?: boolean | undefined
      }): Effect.Effect<boolean, NotFound> =>
        Effect.gen(function* () {
          const material = yield* reader
            .SplitSwipeMaterial({ userId, versionId })
            .pipe(
              Effect.catchTag(["StorageError", "RpcClientError"], () =>
                Effect.fail(new NotFound({ entity: "version", id: versionId }))
              )
            )
          const chatId = material.chatId
          const slotId = material.slotId
          const [chatRow, defaults] = yield* Effect.all([
            reader
              .GetChat({ userId, chatId })
              .pipe(
                Effect.catchTag(["StorageError", "RpcClientError"], () =>
                  Effect.fail(new NotFound({ entity: "chat", id: chatId }))
                )
              ),
            // Null only when they couldn't be read.
            reader.GetGenerationDefaults({ userId }).pipe(Effect.orElseSucceed(() => null))
          ])
          const effectiveFork = forkId ?? chatRow.currentForkId
          const slot = yield* reader
            .GetSlot({ userId, slotId, forkId: effectiveFork })
            .pipe(
              Effect.catchTag(["StorageError", "RpcClientError"], () =>
                Effect.fail(new NotFound({ entity: "slot", id: slotId }))
              )
            )
          const versions = yield* reader
            .ListVersions({ userId, slotId, forkId: effectiveFork })
            .pipe(Effect.orElseSucceed(() => []))
          const version = versions.find((v) => v.id === versionId) ?? slot.entry.version
          if (!version || version.id !== versionId) return yield* new NotFound({ entity: "version", id: versionId })

          const readWorkflowAt = (atSlotId: SlotId | null) =>
            Effect.gen(function* () {
              const positioned = yield* reader
                .StateAtDisplayPosition({ userId, chatId, slotId: atSlotId, forkId: effectiveFork })
                .pipe(Effect.orElseSucceed(() => ({ slotId: atSlotId, forkId: effectiveFork, events: [] })))
              const folded = foldState(positioned.events as unknown as ReadonlyArray<FoldableEvent>)
              const mainPresetBinding = folded.presetBindings[""]
              const mainModelBinding = folded.modelBindings[""]
              const workflow = yield* reader
                .ReadStoryWorkflow({
                  userId,
                  ...(folded.workflowBinding
                    ? {
                        workflowBinding: {
                          ref: folded.workflowBinding.ref,
                          ...(folded.workflowBinding.revision
                            ? { revision: folded.workflowBinding.revision as RevisionId }
                            : {})
                        }
                      }
                    : {}),
                  ...(folded.slotModelBindings ? { slotModelBindings: folded.slotModelBindings } : {}),
                  ...(folded.slotPresetBindings
                    ? {
                        slotPresetBindings: Object.fromEntries(
                          Object.entries(folded.slotPresetBindings).map(([k, v]) => [
                            k,
                            { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
                          ])
                        )
                      }
                    : {}),
                  ...(folded.slotToolBindings ? { slotToolBindings: folded.slotToolBindings } : {}),
                  mainModelBinding: mainModelBinding ?? null,
                  mainPresetBinding:
                    mainPresetBinding !== undefined
                      ? {
                          ref: mainPresetBinding.ref ?? null,
                          ...(mainPresetBinding.revision ? { revision: mainPresetBinding.revision as RevisionId } : {}),
                          locked: true
                        }
                      : null
                })
                .pipe(
                  Effect.catchTag(["StorageError", "RpcClientError"], () =>
                    Effect.fail(new NotFound({ entity: "workflow", id: versionId }))
                  )
                )
              return { state: folded, workflowData: workflow, plan: planWorkflowStages(workflow.doc) }
            })

          let resolved = yield* readWorkflowAt(slotId)
          if (stageId !== undefined && !resolved.plan.backgroundStages.some((s) => s.stage.id === stageId)) {
            const forks = yield* reader.ListForks({ userId, chatId }).pipe(Effect.orElseSucceed(() => []))
            const tipSlotId = forks.find((f) => f.id === effectiveFork)?.tipSlotId ?? chatRow.activeLeafSlotId ?? null
            if (tipSlotId !== slotId) {
              const atTip = yield* readWorkflowAt(tipSlotId).pipe(Effect.orElseSucceed(() => null))
              if (atTip && atTip.plan.backgroundStages.some((s) => s.stage.id === stageId)) {
                resolved = atTip
              }
            }
          }

          const { state, workflowData, plan } = resolved
          const saved = (JSON.parse(material.snapshot) as { workflow?: SavedPlan }).workflow
          const mayReplay = compatiblePlan(saved, workflowData.workflowKey, workflowData.workflowRef, workflowData.doc)
          const resolvedSlots = JSON.parse(workflowData.resolvedSlotsJson) as ResolvedWorkflowSlots
          const thinkingLastN = resolveThinkingPreservation(
            false,
            state.thinkingSettings,
            defaults?.thinkingDefaults ?? null
          ).lastN

          // Reconstruct completed upstream & background stage handoffs from stored transcripts.
          const completed = new Map<string, CompletedStageResult>()
          const snapTools = (() => {
            try {
              const snap = JSON.parse(material.snapshot) as {
                readonly agent?: { readonly tools?: ReadonlyArray<FrozenTool> }
              }
              return snap.agent?.tools ?? []
            } catch {
              return []
            }
          })()
          const parentStageIds = new Set<string>()
          if (mayReplay && material.transcript) {
            try {
              const transcript = JSON.parse(material.transcript) as ReadonlyArray<AgentMessage>
              for (const seg of sliceTranscriptStages(transcript)) {
                const planned = plan.byId[seg.stageId] ?? null
                parentStageIds.add(seg.stageId)
                completed.set(seg.stageId, {
                  stageId: seg.stageId,
                  stageName: planned?.stage.name ?? seg.stageName,
                  stageKind: seg.kind,
                  includeAutoSummary: planned?.stage.includeAutoSummary !== false,
                  handoff: reconstructStageHandoff(planned, seg.messages),
                  messages: seg.messages,
                  tools: snapTools,
                  steps: [],
                  outboundHandoffs: planned?.outboundHandoffs ?? []
                })
              }
            } catch {
              // ignore malformed transcript
            }
          }
          for (const sc of mayReplay ? (material.sidecars ?? []) : []) {
            // A later attempt that failed or was stopped doesn't stand for its stage.
            if (!sc.selected || !sc.transcript || parentStageIds.has(sc.stageId)) continue
            try {
              const scMsgs = JSON.parse(sc.transcript) as ReadonlyArray<AgentMessage>
              const planned = plan.byId[sc.stageId] ?? null
              completed.set(sc.stageId, {
                sidecarRolloutId: sc.rolloutId,
                stageId: sc.stageId,
                stageName: planned?.stage.name ?? sc.stageName,
                stageKind: "stage",
                includeAutoSummary: planned?.stage.includeAutoSummary !== false,
                handoff: reconstructStageHandoff(planned, scMsgs),
                messages: scMsgs,
                tools: snapTools,
                steps: [],
                outboundHandoffs: planned?.outboundHandoffs ?? []
              })
            } catch {
              // ignore malformed sidecar transcript
            }
          }

          const targets =
            stageId === undefined
              ? plan.backgroundStages
              : cascade
                ? cascadeAutoBackgroundStages(plan, stageId, state.stageTriggers, new Set(completed.keys()))
                : plan.backgroundStages.filter((s) => s.stage.id === stageId)
          if (stageId !== undefined && targets.length === 0) {
            return yield* new NotFound({ entity: "stage", id: stageId })
          }
          if (targets.length === 0) return false

          const mainModel =
            resolvedSlots.models["main"]?.models[0] ??
            (material.connectionId && material.modelId
              ? { connection: material.connectionId, model: material.modelId }
              : (defaults?.model ?? null))
          if (!mainModel) return false

          const allMcpConnections = Option.isSome(mcpOpt)
            ? yield* reader.McpStoryConnections({ userId }).pipe(Effect.orElseSucceed(() => []))
            : []

          const referenceManifest =
            state.storyReferenceFolder && Option.isSome(workshopFilesOpt)
              ? yield* workshopFilesOpt.value
                  .storyReferenceManifest(userId, state.storyReferenceFolder)
                  .pipe(Effect.orElseSucceed(() => null))
              : null

          // When running multiple background stages (e.g. `stageId` omitted or `cascade: true`),
          // launch only ready roots whose in-target background dependencies are satisfied and
          // chain dependent background stages sequentially in `onComplete` with fresh handoffs.
          const targetSet = new Set(targets.map((s) => s.stage.id))
          if (targets.length > 1) {
            for (const tid of targetSet) completed.delete(tid)
          }
          const launched = new Set<string>()
          const manualMutex = getVersionMutex(versionId)

          const launchReady = (): Effect.Effect<boolean, NotFound> =>
            Effect.gen(function* () {
              let started = false
              const ready = targets.filter(
                (bg) =>
                  !launched.has(bg.stage.id) &&
                  bg.effectiveAfter.every((depId) => !targetSet.has(depId) || completed.has(depId))
              )
              for (const bg of ready) launched.add(bg.stage.id)
              // All are read before any starts, so a run asked for again repeats none of them.
              const sources = yield* Effect.forEach(ready, (bg) =>
                withStageScripts({ reader, userId, rolloutId: material.rolloutId }, bg, completed)
              ).pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("Reading a background stage's handoffs failed", error).pipe(
                    Effect.tap(() => Effect.sync(() => ready.forEach((bg) => launched.delete(bg.stage.id))))
                  )
                ),
                Effect.catchTag(["StorageError", "RpcClientError"], () =>
                  Effect.fail(new NotFound({ entity: "handoff", id: versionId }))
                )
              )
              for (const [i, bg] of ready.entries()) {
                const from = sources[i]!
                const stageModel = resolvedSlots.models[bg.stage.modelSlot]?.models[0] ?? mainModel
                const stagePreset = resolvedSlots.presets[bg.stage.presetSlot]?.preset
                const resolvedTools = resolveStageTools({
                  plannedStage: bg,
                  resolvedSlots,
                  imageModelKeys: workflowData.imageModelKeys,
                  execution,
                  chatKind: chatRow.kind,
                  hasReferenceFolder: state.storyReferenceFolder !== undefined,
                  ...(Option.isSome(mcpOpt) ? { mcp: mcpOpt.value } : {}),
                  allMcpConnections,
                  stageModelChoice: stageModel,
                  mainModelChoice: mainModel
                })
                const javaScript = planStageJavaScript({
                  ...(yield* javaScriptAvailable(config)),
                  chat: state,
                  defaults,
                  stage: bg.stage,
                  hasTools: yield* offersWork(resolvedTools.tools, {
                    reader,
                    userId,
                    chatId,
                    forkId: effectiveFork,
                    leafSlotId: slot.entry.parentSlotId,
                    contract: "final_text",
                    kind: chatRow.kind,
                    execution,
                    ...(resolvedTools.subagentModelPicks
                      ? { subagentModelPicks: resolvedTools.subagentModelPicks }
                      : {}),
                    availableImageModels: resolvedTools.availableImageModels
                  })
                })
                const persistent = bg.stage.continuity === "persistent"
                const briefs = persistent ? stageBriefs(bg, from) : []
                const handoffs = persistent ? "" : buildIncomingHandoffs(bg, from)
                const thinking = bg.stage.thinkingPreservation
                const seesReply = dependsOnStage(plan, bg.stage.id, plan.reply.stage.id)
                yield* launch({
                  userId,
                  chatId,
                  forkId: effectiveFork,
                  slotId,
                  versionId,
                  parentRolloutId: material.rolloutId,
                  leafSlotId: slot.entry.parentSlotId,
                  stageId: bg.stage.id,
                  stageName: bg.stage.name,
                  noteAgent: noteAgentId(workflowData.workflowRef, bg.stage),
                  workflowRef: workflowData.workflowRef,
                  plannedStage: bg,
                  javaScript,
                  sources: backgroundSources(bg, from),
                  startsBeforeReply: bg.startsBeforeReply,
                  stageContinuity: persistent ? "persistent" : "per_turn",
                  workflowKey: workflowData.workflowKey,
                  ...(briefs.length > 0 ? { briefs } : {}),
                  ...(thinking && thinking !== "inherit"
                    ? { stageThinkingMode: thinking, stageThinkingLastN: bg.stage.thinkingLastN ?? thinkingLastN }
                    : {}),
                  summaries: persistent
                    ? {
                        workflowKey: workflowData.workflowRef,
                        stageId: bg.stage.id,
                        speaker: replySpeaker(state, version.speakerEntityId)
                      }
                    : "story",
                  model: stageModel,
                  ...(stagePreset ? { preset: stagePreset } : {}),
                  defaultImageModel: null,
                  availableImageModels: resolvedTools.availableImageModels,
                  tools: resolvedTools.tools,
                  mcpServers: resolvedTools.mcpServers,
                  mcpChoices: resolvedTools.mcpChoices,
                  ...(resolvedTools.subagentModelPicks ? { subagentModelPicks: resolvedTools.subagentModelPicks } : {}),
                  ...(workflowData.doc.working_budget !== undefined
                    ? { workingBudget: workflowData.doc.working_budget }
                    : {}),
                  ...(resolvedTools.hasRefTools && referenceManifest ? { referenceManifest } : {}),
                  ...(handoffs ? { stageHandoffs: handoffs } : {}),
                  ...(seesReply ? { writtenReply: version.content } : {}),
                  ...(seesReply && bg.stage.receiveReplyReasoning !== false && version.reasoning
                    ? { writtenReasoning: version.reasoning }
                    : {}),
                  speakerCardOnly: state.cardsRotation === true,
                  ...(bg.stage.requestCap !== undefined ? { turnCap: bg.stage.requestCap } : {}),
                  chatStateMutex: manualMutex,
                  request: {
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    ...(effectiveFork ? { forkId: effectiveFork } : {})
                  },
                  ...(targets.length > 1
                    ? {
                        onComplete: (outcome) =>
                          Effect.gen(function* () {
                            completed.set(bg.stage.id, outcome)
                            // Its own work stands. What follows it can be run by hand.
                            yield* launchReady().pipe(Effect.ignore)
                          })
                      }
                    : {})
                })
                started = true
              }
              return started
            })

          return yield* launchReady()
        })

      return SidecarRunner.of({
        launch,
        cancelInternal,
        stop,
        liveIn,
        runManual
      })
    })
  )
}
