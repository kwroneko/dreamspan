import { Notices } from "./Notices.ts"
import { admitsEffect, outsideEffect } from "../agent/effects.ts"
import { toolForKind } from "../execution.ts"
import { storyReadStamp, type ContinuousSnapshot } from "../agent/continuity.ts"
import {
  finalJavaScript,
  javaScriptAssembly,
  type JavaScriptPrompt,
  sameRunModel,
  tellJavaScript
} from "../assembler/javaScriptPrompt.ts"
import { AppConfig } from "../config.ts"
import { hydrateMessageImages } from "./messageImages.ts"
import { executionRegistry } from "../execution.ts"
import { replySpeaker, type StageAgent } from "../lcm/stageAgents.ts"
import { Summarizer } from "../lcm/Summarizer.ts"
// The real generator: assembly, rollout, provider stream, and Story Workflow DAG scheduler
// (ARCHITECTURE §15, spec/WORKFLOWS.md §5).
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import { type SlotId, type VersionId, type VersionStage } from "@dreamspan/shared/chat.ts"
import type { WorkflowDoc, WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { Cause, Effect, Exit, Layer, Option, Queue, Semaphore, Stream } from "effect"
import { type ContextSnapshot, type Generation, generationOf } from "../assembler/types.ts"
import { Reader, Writer } from "../db/Database.ts"
import { Providers } from "../providers/Providers.ts"
import { GenerationFailed, type GenerationChunk, type GenerationRequest, Generator } from "./Generator.ts"
import { throughParse } from "./replySections.ts"
import { ChatHub } from "./ChatHub.ts"
import { replyContractText, toolGuidance } from "@dreamspan/shared/agentInstructions.ts"
import { type ReplySections, sectionsDisplay } from "@dreamspan/shared/replySections.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { noteAgentId, WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import { DEFAULT_REQUEST_CAP, foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { resolveThinkingPreservation, type TurnReminderKind } from "@dreamspan/shared/thinkingPreservation.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import {
  manualSkippedBackgroundIds,
  planWorkflowStages,
  type PlannedStage,
  type PresetSlotChoice,
  type ResolvedWorkflowSlots,
  type WorkflowStagePlan
} from "@dreamspan/shared/workflowResolution.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { defaultMode, planTurn, type OutputContract } from "../agent/modes.ts"
import { countSteps } from "../agent/steps.ts"
import {
  changedStageJavaScript,
  freezeJavaScript,
  javaScriptAvailable,
  type JavaScriptPlan,
  mainScriptAccess,
  offersWork,
  planStageJavaScript,
  planWorkshopJavaScript,
  refusedStageChoice,
  resumedJavaScript,
  resumedScriptTools,
  type RunJavaScript,
  type RunOffer,
  usesJavaScript
} from "../agent/javaScript.ts"
import { makeUncertainDirect } from "../agent/javascript/liveRun.ts"
import { mcpOutputs } from "../agent/javascript/toolDocs.ts"
import { makeRolloutMediaHost } from "../agent/mediaHost.ts"
import { buildStoryAssetsManifest } from "../agent/visualAssetsManifest.ts"
import {
  buildIncomingHandoffs,
  dependsOnStage,
  FINISH_STAGE,
  finishStageDefinition,
  legacyPhaseForStage,
  makeLiveStageMcpPolicy,
  reconstructStageHandoff,
  resolveStageTools,
  sliceTranscriptStages,
  stageContractText,
  synthesizeLegacySingleStageWorkflow,
  type CompletedStageResult,
  type StageHandoffPayload
} from "../agent/workflowEngine.ts"
import { withoutRunRequests } from "../agent/compaction.ts"
import { joinStages, matchesStageGraph, stageGraph } from "../agent/stageResume.ts"
import { SidecarRunner } from "./SidecarRunner.ts"
import {
  PLAIN_WORKFLOW_KEY,
  backgroundSources,
  type StageBrief,
  stageBriefs,
  stageResultRecord,
  withStageScripts
} from "./stageRuns.ts"
import type { StageAssembly } from "../agent/session.ts"
import type { PersistentStage } from "../agent/workshopCompactor.ts"
import {
  type BoundImageModel,
  type FrozenTool,
  frozenTool,
  offeredFor,
  type RolloutTool,
  noReplyDefinition,
  sendMessageDefinition,
  sendMessageWithPresence,
  severalMessageDefinition,
  prepareToolSnapshots,
  toolWriter
} from "../agent/tools.ts"
import { makePermit, offeredByGrants } from "../agent/approvals.ts"
import { makeLibrarySight } from "../agent/librarySight.ts"
import { loaderFor, loadingWireFor, offerableTools, planToolLoading, skillMarkerInput } from "../agent/loadingPlan.ts"
import { dispatcherDefinition } from "../agent/dispatcher.ts"
import { frozenOffer, type Skill } from "../agent/toolLoading.ts"
import { DecisionEngine } from "../decision/engine.ts"
import { RefusalJudge } from "../decision/RefusalJudge.ts"
import { McpConnections } from "../mcp/McpConnections.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { MediaHolds } from "../importer/MediaHolds.ts"
import {
  enabledServers,
  enabledStoryServers,
  mcpLoadingOverrides,
  mcpOfferTools,
  mcpSkillOf,
  mcpToolFromFrozen,
  readResultTool
} from "../agent/tools/mcp.ts"
import type { LoreAdmission, LoreInput } from "../decision/points/lore.ts"

/** A run that can't call its tools as chosen or as frozen fails before anything is sent for it. */
const javaScriptRefused = (refused: Extract<JavaScriptPlan, { readonly _tag: "Refused" }>, stage?: string) =>
  new GenerationFailed({
    class: refused.reason === "unread" ? "server" : "unavailable",
    message: stage === undefined ? refused.message : `Stage “${stage}”: ${refused.message}`
  })

/** Freezes a run's JavaScript plan (agent/javaScript.ts), or fails the run where it can't have one. */
const freezeRun = (input: Parameters<typeof freezeJavaScript>[0], stage?: string) =>
  freezeJavaScript(input).pipe(
    Effect.flatMap((frozen) =>
      frozen._tag === "Refused" ? Effect.fail(javaScriptRefused(frozen, stage)) : Effect.succeed(frozen)
    )
  )

/** Whether a stage runs in this turn, rather than on demand or as its kept run. */
const runsInTurn = (
  plan: WorkflowStagePlan,
  split: GenerationRequest["splitSwipe"],
  /** Background stages started by hand only. */
  manual: ReadonlySet<string>,
  planned: PlannedStage
): boolean => {
  const { id, blocking } = planned.stage
  if (!blocking && split?.backgrounds?.some((b) => b.stageId === id)) return true
  if (manual.has(id)) return false
  if (!split) return true
  if (!blocking) return !split.keptBackground?.some((kept) => kept.stageId === id)
  const upstream = plan.upstreamWaves.some((wave) => wave.includes(planned))
  switch (split.mode) {
    case "resume":
      return !split.keptStageIds?.includes(id)
    case "rewrite_keep_upstream":
      return !upstream
    case "rerun_upstream":
      return !upstream || !split.keptStageIds?.includes(id)
    case "rerun_stage": {
      const target = split.targetStageId ?? plan.downstreamWaves[0]?.[0]?.stage.id
      return target !== undefined && !upstream && (id === target || dependsOnStage(plan, id, target))
    }
  }
}

/** What a failed storage or worker call says on the version: the details stay in the log. */
const serverFailure = (operation: string) => (error: unknown) =>
  Effect.logError(`${operation} failed`, error).pipe(
    Effect.andThen(
      Effect.fail(new GenerationFailed({ class: "server", message: "The server couldn't prepare the request." }))
    )
  )

export const layer = Layer.effect(
  Generator,
  Effect.gen(function* () {
    const detachedScope = yield* Effect.scope
    const execution = yield* executionRegistry
    const summaries = yield* Summarizer
    const reader = yield* Reader
    const writer = yield* Writer
    const providers = yield* Providers
    const config = yield* AppConfig
    const hub = yield* ChatHub
    const notices = yield* Notices
    const decisions = yield* Effect.serviceOption(DecisionEngine)
    const refusalJudge = Option.getOrUndefined(yield* Effect.serviceOption(RefusalJudge))
    const mcp = Option.getOrUndefined(yield* Effect.serviceOption(McpConnections))
    const workshopFiles = Option.getOrUndefined(yield* Effect.serviceOption(WorkshopFiles))
    const sidecarRunner = Option.getOrUndefined(yield* Effect.serviceOption(SidecarRunner))
    const mediaHolds = Option.getOrUndefined(yield* Effect.serviceOption(MediaHolds))

    const { interrupted, unsettledScripts } = yield* writer.InterruptRollouts()
    if (interrupted > 0) yield* Effect.logWarning(`${interrupted} rollouts were interrupted by the last shutdown`)
    if (unsettledScripts.length > 0)
      yield* Effect.logError(`scripts left unsettled, with records that can't be read: ${unsettledScripts.join(", ")}`)

    const finishing = (request: GenerationRequest, rolloutId: string) => (exit: Exit.Exit<unknown, unknown>) =>
      writer
        .FinishRollout({
          userId: request.userId,
          rolloutId,
          versionId: request.versionId,
          status: Exit.isSuccess(exit) ? "completed" : Cause.hasInterruptsOnly(exit.cause) ? "stopped" : "failed",
          error: Exit.isFailure(exit)
            ? Option.getOrNull(
                Option.map(Cause.findErrorOption(exit.cause), (e) =>
                  e instanceof GenerationFailed ? e.message : String(e)
                )
              )
            : null
        })
        .pipe(
          Effect.asVoid,
          Effect.catch((error) => Effect.logError(`closing rollout ${rolloutId} failed`, error))
        )

    const emptyAfterPrefill = (
      request: GenerationRequest,
      generation: Generation,
      agentic: boolean,
      reply: Stream.Stream<GenerationChunk, GenerationFailed>
    ) => {
      if (agentic || request.initial || !generation.request.prefill) return reply
      let text = false
      return reply.pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            const said =
              typeof chunk === "string" ? chunk : "text" in chunk ? chunk.text : "held" in chunk ? chunk.held : ""
            if (said.trim() !== "") text = true
          })
        ),
        Stream.concat(
          Stream.suspend(() =>
            text
              ? Stream.empty
              : Stream.fail(
                  new GenerationFailed({
                    class: "empty_reply",
                    message: "The model returned no text after the reply's prefill."
                  })
                )
          )
        )
      )
    }

    const parsed = (
      request: GenerationRequest,
      generation: Generation,
      reply: Stream.Stream<GenerationChunk, GenerationFailed>
    ) =>
      execution.replyParsers
        .list()
        .flatMap((parser) => {
          const parse = parser.create({ request, generation })
          return parse ? [{ parse, fresh: () => parser.create({ request, generation })! }] : []
        })
        .reduce((stream, { parse, fresh }) => throughParse(stream, parse, fresh), reply)

    const projectInstructions = (request: GenerationRequest, generation: Generation, kind: string) =>
      workshopFiles && kind === "workshop"
        ? {
            projectInstructions: workshopFiles.projectInstructions.prompt({
              userId: request.userId,
              chatId: request.chatId,
              forkId: request.forkId ?? null,
              slotId: generation.leafSlotId as import("@dreamspan/shared/chat.ts").SlotId | null
            })
          }
        : {}

    const branchMcpNow = (request: GenerationRequest) =>
      Effect.gen(function* () {
        const events = yield* reader.StateEventsAt({
          userId: request.userId,
          chatId: request.chatId,
          slotId: request.slotId,
          forkId: request.forkId ?? null
        })
        return foldState(events).agentMcp ?? {}
      })

    /**
     * A resumed agent reply (spec/AGENTIC.md §4.2): no assembly. The stopped run's frozen
     * snapshot is the request, its frozen tools are what's offered, and its transcript goes on.
     */
    const resumed = (request: GenerationRequest, resume: NonNullable<GenerationRequest["resume"]>) =>
      Effect.gen(function* () {
        const snapshot = JSON.parse(resume.snapshot) as ContextSnapshot & {
          readonly agent?: {
            readonly mode: string
            readonly contract: OutputContract
            readonly turnCap?: number
            readonly tools: ReadonlyArray<FrozenTool>
            readonly cardSkills?: ReadonlyArray<Skill>
            readonly inspection?: Generation["inspection"]
            readonly mcpChoices?: Readonly<Record<string, boolean>>
            readonly workingBudget?: number
            readonly subagentModelPicks?: ReadonlyArray<string>
            readonly availableImageModels?: ReadonlyArray<BoundImageModel>
            readonly storyHelperMcpIds?: ReadonlyArray<string>
            readonly stageId?: string
            readonly persistentStage?: PersistentStage
            readonly workflowKey?: string
            readonly javaScript?: unknown
          }
        }
        const generation = {
          ...generationOf(snapshot),
          ...(snapshot.agent?.inspection ? { inspection: snapshot.agent.inspection } : {})
        }
        const { model } = generation
        const frozen = snapshot.agent
        if (model === null || frozen === undefined)
          return yield* new GenerationFailed({ class: "unavailable", message: "This reply can't be resumed." })
        const { rolloutId } = resume
        yield* Effect.addFinalizer(finishing(request, rolloutId))
        const javaScript = resumedJavaScript(frozen.javaScript, yield* javaScriptAvailable(config), {
          _tag: "Run",
          offered: frozen.tools
        })
        if (javaScript?._tag === "Refused") return yield* javaScriptRefused(javaScript)
        const outputStrategy = execution.replies.get("reply")
        const strategy = execution.replyStrategies.get("agent")
        if (!outputStrategy || !strategy)
          return yield* new GenerationFailed({ class: "unavailable", message: "Reply strategy is unavailable." })
        const output = outputStrategy.create({ prefix: null, request, generation, rolloutId })
        const chat = yield* reader
          .GetChat({ userId: request.userId, chatId: request.chatId })
          .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetChat")))
        const profile = execution.chatKinds.get(chat.kind)
        if (!profile)
          return yield* new GenerationFailed({ class: "unavailable", message: "This chat kind is unavailable." })
        const tools = frozen.tools.flatMap((t) => {
          const tool =
            toolForKind(execution, chat.kind, t.name) ??
            loaderFor(execution, t) ??
            mcpToolFromFrozen(mcp, t) ??
            (t.name === readResultTool.id ? (readResultTool as unknown as RolloutTool<never>) : undefined)
          return tool && admitsEffect(profile, tool.effect) ? [tool] : []
        })
        const scriptRun = yield* resumedScriptTools({
          actor: {
            execution,
            reader,
            userId: request.userId,
            chatId: request.chatId,
            forkId: request.forkId ?? null,
            slotId: request.slotId,
            versionId: request.versionId,
            noteAgent: generation.noteAgent
          },
          javaScript: javaScript?.javaScript,
          direct: frozen.tools,
          access: mainScriptAccess(profile.allowsOutside === true)
        })
        const resumeDefaults = yield* reader
          .GetGenerationDefaults({ userId: request.userId })
          .pipe(Effect.orElseSucceed(() => null))
        const resumeAttached =
          profile.allowsOutside &&
          foldState(
            (yield* reader
              .StateEventsAt({
                userId: request.userId,
                chatId: request.chatId,
                slotId: request.slotId,
                forkId: request.forkId ?? null
              })
              .pipe(Effect.orElseSucceed(() => []))) as unknown as ReadonlyArray<FoldableEvent>
          ).workshopAttached !== undefined
        const resumeIsWorkflow = !profile.allowsOutside && frozen.availableImageModels !== undefined
        const resumeMedia = makeRolloutMediaHost({
          dataDir: config.dataDir,
          userId: request.userId,
          chatId: request.chatId,
          versionId: request.versionId,
          rolloutId,
          reader,
          writer,
          providers,
          ...(mediaHolds ? { holds: mediaHolds } : {}),
          ...(request.autoGuard !== undefined ? { auto: request.autoGuard } : {}),
          defaultImageModel: resumeIsWorkflow ? null : (resumeDefaults?.imageModel ?? null),
          ...(resumeIsWorkflow ? { availableImageModels: frozen.availableImageModels } : {}),
          ...(profile.allowsOutside && !resumeAttached && workshopFiles
            ? {
                saveWorkshopFile: (fileInput) =>
                  workshopFiles.saveGeneratedImage(
                    {
                      userId: request.userId,
                      chatId: request.chatId,
                      rolloutId,
                      ...(fileInput.toolCallId ? { toolCallId: fileInput.toolCallId } : {}),
                      ...(fileInput.workspaceRoot ? { workspaceRoot: fileInput.workspaceRoot } : {})
                    },
                    fileInput
                  )
              }
            : {})
        })
        const resumeStoryMcp =
          !profile.allowsOutside && frozen.stageId !== undefined
            ? makeLiveStageMcpPolicy({
                reader,
                userId: request.userId,
                chatId: request.chatId,
                slotId: request.slotId,
                forkId: request.forkId ?? null,
                stageId: frozen.stageId,
                initialMcpChoices: frozen.mcpChoices ?? {}
              })
            : undefined
        const reply = strategy.run({
          purpose: profile.purpose,
          request,
          generation,
          rolloutId,
          output,
          providers,
          agent: {
            plan: {
              strategy: "agent",
              tools: tools.map((t) => t.id),
              contract: frozen.contract,
              ...(frozen.turnCap === undefined ? {} : { turnCap: frozen.turnCap })
            },
            mode: frozen.mode,
            // As it was frozen, never planned again for the offer as it is now.
            ...(javaScript ? { javaScript: javaScript.javaScript } : {}),
            ...scriptRun,
            ...(snapshot.sendNudge === undefined ? {} : { sendNudge: snapshot.sendNudge }),
            ...(frozen.workingBudget !== undefined ? { workingBudget: frozen.workingBudget } : {}),
            ...(frozen.subagentModelPicks ? { subagentModelPicks: frozen.subagentModelPicks } : {}),
            ...(frozen.storyHelperMcpIds !== undefined ? { storyHelperMcpIds: new Set(frozen.storyHelperMcpIds) } : {}),
            ...(resumeStoryMcp
              ? {
                  storyMcpLive: {
                    choicesNow: resumeStoryMcp.choicesNow,
                    workflowBindingsNow: resumeStoryMcp.workflowBindingsNow
                  }
                }
              : {}),
            checkpoints: (snapshot as ContinuousSnapshot).continuity?.breakpoints ?? [],
            recentPrefix: ((snapshot as ContinuousSnapshot).continuity?.prefix ?? snapshot).lcm?.measure?.recentNow,
            ...(frozen.persistentStage ? { persistentStage: frozen.persistentStage } : {}),
            ...(frozen.workflowKey !== undefined && snapshot.agentAssembly
              ? { assembly: { agent: snapshot.agentAssembly, workflowKey: frozen.workflowKey } as StageAssembly }
              : {}),
            detachedScope,
            allowsOutside: profile.allowsOutside,
            tools,
            offered: frozen.tools,
            ...projectInstructions(request, generation, chat.kind),
            kind: chat.kind,
            cardSkills: frozen.cardSkills ?? [],
            ...(loadingWireFor(execution, model) ? { loadingWire: loadingWireFor(execution, model)! } : {}),
            reader,
            writer,
            ...(resumeMedia ? { media: resumeMedia } : {}),
            ...(refusalJudge ? { refusalJudge } : {}),
            ...(profile.allowsOutside
              ? {
                  sight: makeLibrarySight({
                    registries: execution,
                    reader,
                    writer,
                    userId: request.userId,
                    chatId: request.chatId,
                    rolloutId
                  })
                }
              : {}),
            permit: makePermit({
              registries: execution,
              reader,
              writer,
              userId: request.userId,
              chatId: request.chatId,
              rolloutId,
              ...(profile.allowsOutside
                ? {}
                : {
                    story: resumeStoryMcp ?? {
                      mcpChoices: frozen.mcpChoices ?? {},
                      choicesNow: branchMcpNow(request)
                    }
                  })
            }),
            onChanged: (target) => {
              hub.publish(target, { _tag: "Reload" })
              hub.publish(target, { _tag: "Lcm" })
            },
            onState: () => hub.publish(request.chatId, { _tag: "State" }),
            onDisplayChanged: () => notices.publish(request.userId, { _tag: "DisplayPrefsChanged" }),
            onLibraryChanged: () => notices.publish(request.userId, { _tag: "LibraryChanged" }),
            resume: {
              transcript: resume.transcript,
              historical: (snapshot as ContinuousSnapshot).continuity?.historical ?? 0,
              ...(resume.continuation === undefined ? {} : { continuation: resume.continuation }),
              ...(resume.edited === undefined ? {} : { edited: resume.edited }),
              ...(resume.restarted ? { restarted: true } : {})
            }
          },
          resolveImages: (input) =>
            hydrateMessageImages(
              input,
              model,
              (id) => reader.GetMediaFile({ userId: request.userId, mediaId: id }),
              config.dataDir
            )
        })
        return parsed(request, generation, reply)
      })

    /**
     * The refusal a turn is certain to end in: a Workshop's or a blocking stage's own choice of
     * JavaScript (or what a stage was frozen with) on a server that can't run it. Read before the
     * turn waits for summaries or asks a decision model, which cost requests. Anything that can't be
     * told yet, an account default included, is left to the plan of the whole turn.
     */
    const certainRefusal = (
      request: GenerationRequest,
      scripts: Effect.Success<ReturnType<typeof javaScriptAvailable>>,
      at: { readonly parent: SlotId | null; readonly speaker: string | null }
    ): Effect.Effect<GenerationFailed | undefined> =>
      scripts.available
        ? Effect.succeed(undefined)
        : Effect.gen(function* () {
            const { userId, chatId, splitSwipe: split } = request
            const forkId = request.forkId ?? null
            const state = foldState(yield* reader.StateEventsAt({ userId, chatId, slotId: at.parent, forkId }))
            const chat = yield* reader.GetChat({ userId, chatId })
            const profile = execution.chatKinds.get(chat.kind)
            const played = at.speaker !== null && (state.playedByMe as ReadonlyArray<string>).includes(at.speaker)
            if (!profile || played || (request.initial !== undefined && !split)) return undefined
            if (profile.allowsOutside) {
              const planned = planTurn(execution.orchestrationModes, state, chat.kind, profile.planner, null)
              if ("unavailable" in planned || planned.plan.strategy === "reply") return undefined
              const own = planWorkshopJavaScript({ ...scripts, chat: state, defaults: null })
              return own._tag === "Refused" ? javaScriptRefused(own) : undefined
            }
            const binding = state.workflowBinding
            const workflow = yield* reader.ReadStoryWorkflow({
              userId,
              ...(binding
                ? {
                    workflowBinding: {
                      ref: binding.ref,
                      ...(binding.revision ? { revision: binding.revision as RevisionId } : {})
                    }
                  }
                : {})
            })
            // Without a workflow of its own, a chat's agent or planner runs no stage that chose anything.
            if (
              !workflow.explicit &&
              (state.agentEnabled === true || execution.orchestrationModes.get(profile.planner) !== defaultMode)
            )
              return undefined
            const plan = planWorkflowStages(workflow.doc)
            const manual = manualSkippedBackgroundIds(plan, state.stageTriggers)
            for (const planned of [...plan.upstreamWaves.flat(), plan.reply, ...plan.downstreamWaves.flat()]) {
              const { stage } = planned
              if (!runsInTurn(plan, split, manual, planned)) continue
              const frozen = split?.mode === "resume" ? split.workflow?.javaScript?.[stage.id] : null
              const own =
                frozen === null
                  ? refusedStageChoice(stage, scripts)
                  : resumedJavaScript(frozen, scripts, {
                      _tag: "Stage",
                      started: (split?.unfinished?.[stage.id]?.length ?? 0) > 0
                    })
              if (own?._tag === "Refused") return javaScriptRefused(own, stage.name)
            }
            return undefined
          }).pipe(Effect.orElseSucceed(() => undefined))

    const generate = (request: GenerationRequest) =>
      request.resume ? Stream.unwrap(resumed(request, request.resume)) : fresh(request)

    const fresh = (request: GenerationRequest) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { userId, chatId, slotId, versionId } = request
          const forkId = request.forkId ?? null
          // A split rollout already exists. Even a failed preflight must close it for the next Resume.
          if (request.splitSwipe) yield* Effect.addFinalizer(finishing(request, request.splitSwipe.rolloutId))
          let slot = yield* reader
            .GetSlot({ userId, slotId, forkId })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetSlot")))
          const parent = slot.entry.parentSlotId
          // One answer for the whole turn, so what the check below lets through isn't refused after it paid.
          const scripts = yield* javaScriptAvailable(config)
          const refused = yield* certainRefusal(request, scripts, {
            parent,
            speaker: slot.entry.version.speakerEntityId
          })
          // In a workflow with persistent stages this waits for nothing: each stage waits for the history
          // it reads (`stagePartialBatch`).
          const partialBatch =
            parent && !request.replyOnly && !refused
              ? yield* summaries.beforeReply({
                  userId,
                  chatId,
                  leafSlotId: parent,
                  ...(forkId === null ? {} : { forkId })
                })
              : false
          const events = yield* reader
            .StateEventsAt({ userId, chatId, slotId: parent, forkId })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("StateEventsAt")))
          const changed =
            !request.replyOnly && !refused && Option.isSome(decisions)
              ? yield* decisions.value.beforeReply({
                  userId,
                  chatId,
                  slotId,
                  versionId,
                  forkId,
                  parentSlotId: parent,
                  version: slot.entry.version,
                  events
                })
              : false
          const settled =
            slot.entry.version.speakerPick?.by === "auto"
              ? yield* writer
                  .SettleSpeaker({ userId, versionId })
                  .pipe(
                    Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], (error) =>
                      Effect.as(Effect.logWarning("SettleSpeaker failed", error), false)
                    )
                  )
              : false
          if (changed || settled)
            slot = yield* reader.GetSlot({ userId, slotId, forkId }).pipe(
              Effect.tap(({ entry }) => Effect.sync(() => hub.publish(chatId, { _tag: "Slot", entry }))),
              Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetSlot"))
            )
          // Its speaker is settled first, as for any reply that fails.
          if (refused) return yield* refused
          const state = foldState(events)
          const chat = yield* reader
            .GetChat({ userId, chatId })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetChat")))
          const profile = execution.chatKinds.get(chat.kind)
          if (!profile)
            return yield* new GenerationFailed({ class: "unavailable", message: "This chat kind is unavailable." })

          // Null only when they couldn't be read: never what an account that chose nothing gives.
          const accountDefaults = yield* reader.GetGenerationDefaults({ userId }).pipe(Effect.orElseSucceed(() => null))
          const javaScriptFrom = { ...scripts, chat: state, defaults: accountDefaults }
          const scriptActor = { execution, reader, userId, chatId, forkId: forkId ?? null, slotId, versionId }
          const assemblyNow = Date.now()
          const agentCallbacks = {
            onChanged: (target: typeof chatId) => {
              hub.publish(target, { _tag: "Reload" })
              hub.publish(target, { _tag: "Lcm" })
            },
            onState: () => hub.publish(chatId, { _tag: "State" }),
            onDisplayChanged: () => notices.publish(userId, { _tag: "DisplayPrefsChanged" }),
            onLibraryChanged: () => notices.publish(userId, { _tag: "LibraryChanged" })
          }
          const resolveImagesFor =
            (targetModel: NonNullable<Generation["model"]>) => (input: Parameters<typeof hydrateMessageImages>[0]) =>
              hydrateMessageImages(
                input,
                targetModel,
                (id) => reader.GetMediaFile({ userId, mediaId: id }),
                config.dataDir
              )
          const saveWorkshopFileFor =
            profile.allowsOutside && state.workshopAttached === undefined && workshopFiles
              ? (targetRolloutId: string) =>
                  (fileInput: {
                    readonly bytes: Uint8Array
                    readonly mime: string
                    readonly mediaId: string
                    readonly hint?: string
                    readonly toolCallId?: string
                    readonly workspaceRoot?: string
                  }) =>
                    workshopFiles.saveGeneratedImage(
                      {
                        userId,
                        chatId,
                        rolloutId: targetRolloutId,
                        ...(fileInput.toolCallId ? { toolCallId: fileInput.toolCallId } : {}),
                        ...(fileInput.workspaceRoot ? { workspaceRoot: fileInput.workspaceRoot } : {})
                      },
                      fileInput
                    )
              : null
          const makeMediaFor = (
            targetRolloutId: string,
            availableImageModels?: ReadonlyArray<BoundImageModel>,
            defaultImgOverride?: { readonly connection: ConnectionId; readonly model: ModelId } | null
          ) =>
            makeRolloutMediaHost({
              dataDir: config.dataDir,
              userId,
              chatId,
              versionId,
              rolloutId: targetRolloutId,
              reader,
              writer,
              providers,
              ...(mediaHolds ? { holds: mediaHolds } : {}),
              ...(request.autoGuard !== undefined ? { auto: request.autoGuard } : {}),
              defaultImageModel:
                defaultImgOverride !== undefined
                  ? defaultImgOverride
                  : availableImageModels !== undefined
                    ? null
                    : (accountDefaults?.imageModel ?? null),
              ...(availableImageModels !== undefined ? { availableImageModels } : {}),
              ...(saveWorkshopFileFor ? { saveWorkshopFile: saveWorkshopFileFor(targetRolloutId) } : {})
            })

          const toPresetArg = (preset: PresetSlotChoice) =>
            preset.revision !== undefined ? { ref: preset.ref, revision: preset.revision } : { ref: preset.ref }

          type AssembledResult = Effect.Success<ReturnType<typeof reader.AssembleContext>>

          /** Assembles until no message that the request holds has text a live stream may still change. */
          const checkpointed = (assembleFn: () => Effect.Effect<AssembledResult, GenerationFailed>) =>
            Effect.gen(function* () {
              let assembled = yield* assembleFn()
              let generation = JSON.parse(assembled.generation) as Generation
              for (let round = 0; round < 3; round++) {
                const { cut } = yield* writer
                  .CheckpointLiveText({
                    userId,
                    chatId,
                    forkId,
                    slotId,
                    versionId,
                    leafSlotId: generation.leafSlotId as SlotId | null,
                    message: assembled.message,
                    used: assembled.used
                  })
                  .pipe(
                    Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("CheckpointLiveText"))
                  )
                if (cut === 0) break
                hub.publish(chatId, { _tag: "State" })
                assembled = yield* assembleFn()
                generation = JSON.parse(assembled.generation) as Generation
              }
              return { assembled, generation }
            })

          /**
           * A run's prompt assembled again where its frozen JavaScript isn't what `told` said: Only's
           * guidance is known now, or a default it can't use became Off. Undefined: the prompt stands.
           * `assembleAgain` takes what to tell it now. The plan was made for the first prompt's model.
           */
          const finalPrompt = (
            told: JavaScriptPrompt,
            record: RunJavaScript | undefined,
            first: Generation,
            assembleAgain: (
              final: JavaScriptPrompt
            ) => Effect.Effect<
              { readonly assembled: AssembledResult; readonly generation: Generation },
              GenerationFailed
            >
          ) =>
            Effect.gen(function* () {
              const final = finalJavaScript(told, record)
              if (final === undefined) return undefined
              const again = yield* assembleAgain(final)
              if (!sameRunModel(first.model, again.generation.model))
                return yield* new GenerationFailed({
                  class: "unavailable",
                  message: "The model's settings changed while this reply was prepared. Try again."
                })
              return again
            })

          const withGeneration = (assembled: AssembledResult) => ({
            assembled,
            generation: JSON.parse(assembled.generation) as Generation
          })

          const checkpointAndDecideLore = (
            assembleFn: (admitted?: {
              readonly stamp: string
              readonly lore: ReadonlyArray<LoreAdmission>
            }) => Effect.Effect<AssembledResult, GenerationFailed>
          ) =>
            Effect.gen(function* () {
              let { assembled, generation } = yield* checkpointed(assembleFn)
              let admittedLore: { readonly stamp: string; readonly lore: ReadonlyArray<LoreAdmission> } | undefined
              if (
                !request.replyOnly &&
                assembled.loreDecision &&
                Option.isSome(decisions) &&
                decisions.value.points.get("lore")
              ) {
                const outcome = yield* decisions.value.evaluate<LoreInput, ReadonlyArray<LoreAdmission>>(
                  "lore",
                  assembled.loreDecision,
                  { userId, chatId, slotId, forkId, requestClass: "interactive" }
                )
                if (outcome.source === "model" && outcome.value.length > 0) {
                  admittedLore = { stamp: assembled.loreDecision.stamp, lore: outcome.value }
                  assembled = yield* assembleFn(admittedLore)
                  generation = JSON.parse(assembled.generation) as Generation
                }
              }
              const decisionsOff =
                !request.replyOnly && Option.isSome(decisions) && state.decisionsOff?.length
                  ? yield* decisions.value.skippedIn(userId, { state, loreAsked: assembled.loreDecision !== undefined })
                  : []
              return { assembled, generation, admittedLore, decisionsOff }
            })

          const openRollout = (opts: {
            readonly rolloutId: string
            readonly generation: Generation
            readonly model: NonNullable<Generation["model"]>
            readonly snapshotJson: string
            readonly mode?: string
          }) =>
            Effect.acquireRelease(
              writer.StartRollout({
                userId,
                chatId,
                slotId,
                versionId,
                rolloutId: opts.rolloutId,
                leafSlotId: opts.generation.leafSlotId as SlotId | null,
                forkId,
                connectionId: opts.model.connectionId as ConnectionId,
                modelId: opts.model.modelId as ModelId,
                snapshot: opts.snapshotJson,
                ...(opts.mode ? { mode: opts.mode } : {}),
                issues: opts.generation.issues,
                variables: opts.generation.variables,
                frozenMessages: opts.generation.frozenMessages.map((m) => ({
                  ...m,
                  versionId: m.versionId as VersionId
                }))
              }),
              (_, exit) => finishing(request, opts.rolloutId)(exit)
            ).pipe(
              Effect.catchTag("NotFound", () =>
                Effect.fail(new GenerationFailed({ class: "not_found", message: "The model or the message is gone." }))
              ),
              Effect.catchTag("AutoRefused", (refused) =>
                Effect.fail(
                  new GenerationFailed({
                    class: "auto_refused",
                    message:
                      refused.reason === "settings"
                        ? "Not sent: your settings changed after auto replies started this reply."
                        : "Not sent: this chat changed after auto replies started this reply."
                  })
                )
              ),
              Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("StartRollout"))
            )

          // =========================================================================
          // PATH A: Workshops (preserved untouched) & Custom Story OrchestrationMode
          // =========================================================================
          const registeredPlanner = execution.orchestrationModes.get(profile.planner)
          const isCustomStoryPlanner = !profile.allowsOutside && registeredPlanner !== defaultMode

          let storyWorkflowData: Effect.Success<ReturnType<typeof reader.ReadStoryWorkflow>> | undefined
          if (!profile.allowsOutside) {
            const mainPresetBinding = state.presetBindings[""]
            const mainModelBinding = state.modelBindings[""]
            storyWorkflowData = yield* reader
              .ReadStoryWorkflow({
                userId,
                ...(state.workflowBinding
                  ? {
                      workflowBinding: {
                        ref: state.workflowBinding.ref,
                        ...(state.workflowBinding.revision
                          ? { revision: state.workflowBinding.revision as RevisionId }
                          : {})
                      }
                    }
                  : {}),
                ...(state.slotModelBindings ? { slotModelBindings: state.slotModelBindings } : {}),
                ...(state.slotPresetBindings
                  ? {
                      slotPresetBindings: Object.fromEntries(
                        Object.entries(state.slotPresetBindings).map(([k, v]) => [
                          k,
                          { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
                        ])
                      )
                    }
                  : {}),
                ...(state.slotToolBindings ? { slotToolBindings: state.slotToolBindings } : {}),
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
                Effect.catchTag("NotFound", () =>
                  Effect.fail(
                    new GenerationFailed({
                      class: "not_found",
                      message: "The workflow bound to this chat is gone or invalid. Choose another."
                    })
                  )
                ),
                Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("ReadStoryWorkflow"))
              )
          }

          const restoring = request.splitSwipe?.workflow
          if (
            restoring &&
            (!storyWorkflowData ||
              restoring.key !== storyWorkflowData.workflowKey ||
              !matchesStageGraph(restoring.stages, storyWorkflowData.doc) ||
              (isCustomStoryPlanner && !storyWorkflowData.explicit) ||
              (slot.entry.version.speakerEntityId !== null &&
                state.playedByMe.includes(slot.entry.version.speakerEntityId)))
          )
            return yield* new GenerationFailed({
              class: "unavailable",
              message: "The workflow changed before the run started. Restore the original workflow and try again."
            })

          if (profile.allowsOutside || (isCustomStoryPlanner && !storyWorkflowData?.explicit)) {
            const planned = planTurn(execution.orchestrationModes, state, chat.kind, profile.planner, null)
            if ("unavailable" in planned)
              return yield* new GenerationFailed({
                class: "unavailable",
                message: `The reply planner “${planned.unavailable}” is unavailable.`
              })
            const plainTurn =
              request.initial !== undefined ||
              (slot.entry.version.speakerEntityId !== null &&
                state.playedByMe.includes(slot.entry.version.speakerEntityId))
            const passedHere =
              !plainTurn && planned.plan.noReply === true && slot.entry.versionCount > 1
                ? (yield* reader
                    .ListVersions({ userId, slotId, forkId })
                    .pipe(
                      Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("ListVersions"))
                    )).some((v) => v.id !== versionId && v.mark === "silent")
                : false
            const plan = plainTurn
              ? { ...planned.plan, strategy: "reply", tools: [], contract: "final_text" as const }
              : passedHere
                ? { ...planned.plan, noReply: false }
                : planned.plan
            if (
              plan.sendPresence &&
              plan.contract !== "final_text" &&
              (state.contextPerSpeaker ?? "shared") === "shared"
            )
              return yield* new GenerationFailed({
                class: "context_view",
                message:
                  "Replies that say who's in the scene need Separate contexts. Choose Separate contexts, or set Who's in the scene to Replies don't say."
              })
            const agentic = plan.strategy !== "reply"
            const storyMcp = agentic && mcp !== undefined && admitsEffect({ ...profile, allowsOutside: false }, "mcp")
            const mcpChoices = state.agentMcp ?? {}
            const mcpListed =
              agentic && mcp && !profile.allowsOutside
                ? storyMcp
                  ? enabledStoryServers(
                      yield* reader
                        .McpStoryConnections({ userId })
                        .pipe(
                          Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("McpStoryConnections"))
                        ),
                      mcpChoices
                    )
                  : []
                : agentic && mcp && profile.allowsOutside
                  ? enabledServers(
                      yield* reader
                        .McpWorkshopConnections({ userId, chatId })
                        .pipe(
                          Effect.catchTag(
                            ["StorageError", "RpcClientError", "NotFound"],
                            serverFailure("McpWorkshopConnections")
                          )
                        )
                    )
                  : []
            const mcpServers = mcpListed.filter((entry) => entry.connection.transport !== "stdio" || mcp?.localPrograms)
            const candidates = [
              ...plan.tools.flatMap((id) => {
                const tool = toolForKind(execution, chat.kind, id)
                return tool && (profile.allowsOutside || !outsideEffect(tool.effect)) ? [tool] : []
              }),
              ...(mcp && mcpServers.length ? mcpOfferTools(mcp, mcpServers) : []),
              ...(mcp && mcpServers.length && !profile.allowsOutside
                ? [readResultTool as unknown as RolloutTool<never>]
                : [])
            ]
            const { tools, off } = yield* offeredByGrants({ registries: execution, reader, userId, chatId }, candidates)
            const javaScriptPlan = !agentic
              ? undefined
              : profile.allowsOutside
                ? planWorkshopJavaScript(javaScriptFrom)
                : planStageJavaScript({
                    ...javaScriptFrom,
                    stage: {},
                    hasTools: yield* offersWork(tools, {
                      reader,
                      userId,
                      chatId,
                      forkId: forkId ?? null,
                      leafSlotId: parent,
                      contract: plan.contract,
                      kind: chat.kind,
                      execution
                    })
                  })
            if (javaScriptPlan?._tag === "Refused") return yield* javaScriptRefused(javaScriptPlan)
            const markerSkills = agentic
              ? skillMarkerInput(execution, chat.kind, yield* offerableTools({ reader, userId }, tools))
              : undefined
            const notes = plan.assembly?.workshop
              ? (yield* Effect.forEach(execution.turnNotes.list(), (note) =>
                  note
                    .line({
                      userId,
                      chatId,
                      forkId,
                      leafSlotId: parent,
                      kind: chat.kind,
                      state,
                      offered: tools.map((t) => t.id)
                    })
                    .pipe(
                      Effect.map((line) => ({ id: note.id, line })),
                      Effect.orElseSucceed(() => ({ id: note.id, line: null }))
                    )
                )).flatMap(({ id, line }) => {
                  const note = typeof line === "string" ? { text: line, events: [] } : line
                  return note?.text.trim() ? [{ ...note, id }] : []
                })
              : []
            let turnNotes: Array<string> = notes.map((note) => note.text)
            let pendingReminders:
              | Array<{ readonly kind: TurnReminderKind; readonly title?: string | null; readonly content: string }>
              | undefined
            if (plan.assembly?.workshop) {
              // Persist dynamic turn notes into `turn_reminders` attached to the turn's user message
              // (or this assistant turn on Continue/Regenerate), deduplicating `Working folder:` along
              // the active uncompacted suffix so Turn T+1 replays Turn T's exact bytes and re-emits
              // once after compaction so the model never loses track of the current folder.
              const priorReminders = parent
                ? yield* reader
                    .ListTurnReminders({
                      userId,
                      chatId,
                      forkId,
                      leafSlotId: parent,
                      stageId: "",
                      afterCompaction: true
                    })
                    .pipe(Effect.orElseSucceed(() => []))
                : []
              const lastFolder = priorReminders.findLast((r) => r.kind === "working_folder")?.content
              const toPersist: Array<{
                readonly kind: TurnReminderKind
                readonly dedupeKey?: string | null
                readonly title?: string | null
                readonly content: string
              }> = []
              for (const note of notes) {
                if (note.id === "files.workingFolder") {
                  if (note.text !== lastFolder) {
                    toPersist.push({
                      kind: "working_folder",
                      dedupeKey: "working_folder",
                      title: "Working folder",
                      content: note.text
                    })
                  }
                } else if (note.id.includes("changed")) {
                  toPersist.push({
                    kind: "changed_in_view",
                    dedupeKey: null,
                    title: "Changed in view",
                    content: note.text
                  })
                } else if (note.id.includes("reversal")) {
                  toPersist.push({ kind: "reversal", dedupeKey: null, title: "Reverted changes", content: note.text })
                } else {
                  toPersist.push({ kind: "custom", dedupeKey: note.id, title: note.id, content: note.text })
                }
              }
              if (toPersist.length > 0) {
                const WORKSHOP_REPLY_BOUND = new Set<TurnReminderKind>([
                  "stage_handoff",
                  "direction",
                  "turn_cue",
                  "ephemeral_tail"
                ])
                const userBound = toPersist.filter((r) => !WORKSHOP_REPLY_BOUND.has(r.kind))
                const replyBound = toPersist.filter((r) => WORKSHOP_REPLY_BOUND.has(r.kind))
                const pendingList: Array<{
                  readonly kind: TurnReminderKind
                  readonly title?: string | null
                  readonly content: string
                }> = []
                if (userBound.length > 0) {
                  const parentSlot = parent
                    ? yield* reader.GetSlot({ userId, slotId: parent, forkId }).pipe(Effect.orElseSucceed(() => null))
                    : null
                  const attachToParent = parentSlot !== null && parentSlot.entry.side === "user"
                  const targetSlot = attachToParent ? parentSlot.entry.slotId : slotId
                  const targetVersion = attachToParent ? parentSlot.entry.version.id : versionId
                  yield* writer
                    .RecordTurnReminders({
                      userId,
                      chatId,
                      slotId: targetSlot,
                      versionId: targetVersion,
                      stageId: "",
                      reminders: userBound
                    })
                    .pipe(Effect.ignore)
                  if (!attachToParent) {
                    for (const { kind, title, content } of userBound) {
                      pendingList.push({ kind, ...(title !== undefined ? { title } : {}), content })
                    }
                  }
                }
                if (replyBound.length > 0) {
                  yield* writer
                    .RecordTurnReminders({
                      userId,
                      chatId,
                      slotId,
                      versionId,
                      stageId: "",
                      reminders: replyBound
                    })
                    .pipe(Effect.ignore)
                  for (const { kind, title, content } of replyBound) {
                    pendingList.push({ kind, ...(title !== undefined ? { title } : {}), content })
                  }
                }
                if (pendingList.length > 0) pendingReminders = pendingList
              }
              // In append-only mode, reminders live in `turn_reminders` (or `pendingReminders`), never volatile `turnNotes`.
              turnNotes = []
            }
            let told: JavaScriptPrompt = agentic ? javaScriptAssembly(javaScriptPlan?.javaScript) : {}
            const assembleWith = (admitted?: { readonly stamp: string; readonly lore: ReadonlyArray<LoreAdmission> }) =>
              reader
                .AssembleContext({
                  noteAgent: WRITER_AGENT,
                  userId,
                  chatId,
                  slotId,
                  versionId,
                  forkId,
                  now: assemblyNow,
                  timeZone: "UTC",
                  frozen: null,
                  partialBatch,
                  ...(request.model ? { model: request.model } : {}),
                  ...(admitted ? { decisions: admitted } : {}),
                  ...(plan.assembly || agentic
                    ? {
                        agent: {
                          instructions:
                            plan.assembly?.instructions(
                              tools.map((t) => t.id),
                              plan.contract,
                              { off, noReply: plan.noReply === true }
                            ) ?? "",
                          ...(plan.assembly?.facts
                            ? {
                                facts: plan.assembly.facts(
                                  tools.map((t) => t.id),
                                  off
                                )
                              }
                            : {}),
                          speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                          ...(plan.assembly?.workshop ? { workshop: true } : {}),
                          ...(turnNotes.length ? { turnNotes } : {}),
                          ...(pendingReminders?.length ? { pendingReminders } : {}),
                          ...(plan.assembly?.response ? { response: plan.assembly.response } : {}),
                          ...(markerSkills ? { skills: markerSkills } : {}),
                          ...told
                        }
                      }
                    : {})
                })
                .pipe(
                  Effect.catchTag("AssemblyFailed", (error) =>
                    Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                  ),
                  Effect.catchTag("NotFound", () =>
                    Effect.fail(
                      new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                    )
                  ),
                  Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                )
            const {
              assembled,
              generation: initGen,
              admittedLore,
              decisionsOff
            } = yield* checkpointAndDecideLore(assembleWith)
            let generation = initGen
            let snapshot: ContinuousSnapshot = JSON.parse(assembled.snapshot) as ContinuousSnapshot
            const runTools = agentic
              ? yield* offeredFor(tools, {
                  reader,
                  userId,
                  chatId,
                  forkId: forkId ?? null,
                  leafSlotId: generation.leafSlotId as SlotId | null,
                  contract: plan.contract,
                  kind: chat.kind,
                  execution
                })
              : tools
            const { offer, cardSkills } = agentic
              ? yield* planToolLoading(
                  { execution, reader, userId },
                  {
                    kind: chat.kind,
                    tools: runTools,
                    model: generation.model,
                    skills: mcpServers.map((entry) => mcpSkillOf(entry.connection, !profile.allowsOutside)),
                    ...(mcpServers.length ? { loading: mcpLoadingOverrides(mcpServers, !profile.allowsOutside) } : {}),
                    cards: profile.allowsOutside
                      ? snapshot.inputs.cards.filter((c) => !state.playedByMe.includes(c.entity as never))
                      : []
                  }
                )
              : { offer: { tools: runTools, deferred: new Set<string>() }, cardSkills: [] }
            const contractTools =
              plan.contract === "final_text"
                ? []
                : [
                    plan.contract === "several"
                      ? severalMessageDefinition
                      : plan.sendPresence
                        ? sendMessageWithPresence(plan.sendPresence)
                        : sendMessageDefinition,
                    ...(plan.noReply && plan.contract === "send_message" ? [noReplyDefinition] : [])
                  ]
            const frozenTools: ReadonlyArray<FrozenTool> = [
              ...frozenOffer(offer.tools, offer.deferred, frozenTool),
              ...contractTools,
              ...(offer.deferred.size && loadingWireFor(execution, generation.model)?.dispatcher
                ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                : [])
            ]
            const { model } = generation
            if (model === null)
              return yield* new GenerationFailed({
                class: "no_model",
                message: "No model is chosen: bind one to this chat, or choose a default model."
              })
            const { run: scriptRun } = yield* freezeRun({
              actor: { ...scriptActor, noteAgent: generation.noteAgent },
              javaScript: javaScriptPlan?.javaScript,
              offered: frozenTools,
              tools: offer.tools,
              cardSkills,
              loadingWire: loadingWireFor(execution, model),
              access: mainScriptAccess(profile.allowsOutside === true),
              outputs: mcpOutputs(mcpServers.map((entry) => entry.connection)),
              images: model.vision !== false
            })
            const sent = yield* finalPrompt(told, scriptRun.javaScript, generation, (final) => {
              told = final
              return checkpointed(() => assembleWith(admittedLore))
            })
            if (sent) {
              generation = sent.generation
              snapshot = JSON.parse(sent.assembled.snapshot) as ContinuousSnapshot
            }
            // Persist assembler-generated Workshop reminders (append-on-trigger lore / mid-epoch note updates).
            if (snapshot.pendingPersistReminders?.length) {
              const WORKSHOP_REPLY_BOUND = new Set<TurnReminderKind>([
                "stage_handoff",
                "direction",
                "turn_cue",
                "ephemeral_tail"
              ])
              const userBound = snapshot.pendingPersistReminders.filter((r) => !WORKSHOP_REPLY_BOUND.has(r.kind))
              const replyBound = snapshot.pendingPersistReminders.filter((r) => WORKSHOP_REPLY_BOUND.has(r.kind))
              if (userBound.length > 0) {
                const parentSlot = parent
                  ? yield* reader.GetSlot({ userId, slotId: parent, forkId }).pipe(Effect.orElseSucceed(() => null))
                  : null
                const attachToParent = parentSlot !== null && parentSlot.entry.side === "user"
                yield* writer
                  .RecordTurnReminders({
                    userId,
                    chatId,
                    slotId: attachToParent ? parentSlot.entry.slotId : slotId,
                    versionId: attachToParent ? parentSlot.entry.version.id : versionId,
                    stageId: "",
                    reminders: userBound.map((r) => ({
                      kind: r.kind,
                      dedupeKey: r.dedupeKey,
                      title: r.title,
                      content: r.content
                    }))
                  })
                  .pipe(Effect.ignore)
              }
              if (replyBound.length > 0) {
                yield* writer
                  .RecordTurnReminders({
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    stageId: "",
                    reminders: replyBound
                  })
                  .pipe(Effect.ignore)
              }
            }
            if (request.storyAt)
              snapshot = {
                ...snapshot,
                storyStamp:
                  (yield* storyReadStamp(reader, request.userId, request.storyAt).pipe(
                    Effect.catch(serverFailure("StoryReadStamp"))
                  )) ?? null
              }
            if (agentic && plan.assembly?.workshop) {
              const turnEvents = notes.flatMap((note, i) =>
                snapshot.pieces.some((piece) => piece.id === `workshop:turn-note:${i}` && piece.messages.length)
                  ? note.events
                  : []
              )
              snapshot = { ...snapshot, turnEvents }
            }
            const rolloutId = uuidv7()
            if (agentic) {
              const prepared = yield* prepareToolSnapshots(runTools, {
                userId,
                chatId,
                slotId,
                versionId,
                forkId: forkId ?? null,
                leafSlotId: generation.leafSlotId as SlotId | null,
                viewers: generation.viewers,
                ...(generation.noteAgent === undefined ? {} : { noteAgent: generation.noteAgent }),
                rolloutId,
                toolCallId: "",
                cache: new Map(),
                reader,
                writer: toolWriter(writer)
              }).pipe(Effect.catchCause((cause) => serverFailure("PrepareToolSnapshots")(cause)))
              if (Object.keys(prepared.frozen).length > 0) snapshot = { ...snapshot, agentToolState: prepared.frozen }
              if (Object.keys(prepared.state).length > 0) generation = { ...generation, agentToolState: prepared.state }
            }
            const snapshotSendNudge = snapshot.sendNudge
            const snapshotRecentPrefix = snapshot.lcm?.measure?.recentNow
            const startSnapshotJson = agentic
              ? `${JSON.stringify({ ...snapshot, ...(request.storyAt ? { storyAt: request.storyAt } : {}), ...(decisionsOff.length ? { decisionsOff } : {}) }).slice(0, -1)},"agent":${JSON.stringify(
                  {
                    mode: planned.mode,
                    contract: plan.contract,
                    turnCap: plan.turnCap,
                    inspection: generation.inspection,
                    tools: frozenTools,
                    ...(scriptRun.javaScript ? { javaScript: scriptRun.javaScript } : {}),
                    ...(cardSkills.length ? { cardSkills } : {}),
                    ...(storyMcp && Object.keys(mcpChoices).length ? { mcpChoices } : {})
                  }
                )}}`
              : decisionsOff.length
                ? `${assembled.snapshot.slice(0, -1)},"decisionsOff":${JSON.stringify(decisionsOff)}}`
                : assembled.snapshot
            yield* openRollout({
              rolloutId,
              generation,
              model,
              snapshotJson: startSnapshotJson,
              ...(agentic ? { mode: planned.mode } : {})
            })
            const outputStrategy = execution.replies.get("reply")
            const strategy = execution.replyStrategies.get(plan.strategy)
            if (!outputStrategy || !strategy)
              return yield* new GenerationFailed({ class: "unavailable", message: "Reply strategy is unavailable." })
            const output = outputStrategy.create({
              prefix: !agentic && model.prefill === "tool_schema" ? generation.request.prefill : null,
              request,
              generation,
              rolloutId
            })
            const reply = strategy.run({
              purpose: profile.purpose,
              request,
              generation,
              rolloutId,
              output,
              providers,
              ...(agentic
                ? {
                    agent: {
                      plan,
                      ...(snapshotSendNudge === undefined ? {} : { sendNudge: snapshotSendNudge }),
                      mode: planned.mode,
                      ...scriptRun,
                      recentPrefix: snapshotRecentPrefix,
                      detachedScope,
                      allowsOutside: profile.allowsOutside,
                      tools: offer.tools,
                      offered: frozenTools,
                      ...projectInstructions(request, generation, chat.kind),
                      kind: chat.kind,
                      cardSkills,
                      ...(loadingWireFor(execution, model) ? { loadingWire: loadingWireFor(execution, model)! } : {}),
                      reader,
                      writer,
                      media: makeMediaFor(rolloutId),
                      ...(refusalJudge ? { refusalJudge } : {}),
                      ...(profile.allowsOutside
                        ? {
                            sight: makeLibrarySight({
                              registries: execution,
                              reader,
                              writer,
                              userId,
                              chatId,
                              rolloutId
                            })
                          }
                        : {}),
                      permit: makePermit({
                        registries: execution,
                        reader,
                        writer,
                        userId,
                        chatId,
                        rolloutId,
                        ...(profile.allowsOutside ? {} : { story: { mcpChoices, choicesNow: branchMcpNow(request) } })
                      }),
                      ...agentCallbacks
                    }
                  }
                : {}),
              resolveImages: resolveImagesFor(model)
            })
            return parsed(request, generation, emptyAfterPrefill(request, generation, agentic, reply))
          }

          // =========================================================================
          // PATH B: Story Workflow DAG Execution Engine (spec/WORKFLOWS.md §5)
          // =========================================================================
          const wfData = storyWorkflowData!
          const plainTurn =
            (request.initial !== undefined && !request.splitSwipe) ||
            (slot.entry.version.speakerEntityId !== null &&
              state.playedByMe.includes(slot.entry.version.speakerEntityId))

          const isLegacyBranchAgent = !plainTurn && !wfData.explicit && state.agentEnabled === true
          const effectiveDoc: WorkflowDoc = plainTurn
            ? getBuiltinWorkflow("plain")!.doc
            : isLegacyBranchAgent
              ? synthesizeLegacySingleStageWorkflow(state)
              : wfData.doc
          const resolvedSlots = JSON.parse(wfData.resolvedSlotsJson) as ResolvedWorkflowSlots
          const plan = planWorkflowStages(effectiveDoc)
          const workflowKey = plainTurn ? PLAIN_WORKFLOW_KEY : wfData.workflowKey

          const replyStage = plan.reply.stage
          const replyModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } | null =
            request.model ?? resolvedSlots.models["main"]?.models[0] ?? accountDefaults?.model ?? null
          const replyPresetChoice: PresetSlotChoice | undefined =
            !plainTurn && !isLegacyBranchAgent ? resolvedSlots.presets["main"]?.preset : undefined

          const passedHere =
            !plainTurn && slot.entry.versionCount > 1
              ? (yield* reader
                  .ListVersions({ userId, slotId, forkId })
                  .pipe(
                    Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("ListVersions"))
                  )).some((v) => v.id !== versionId && v.mark === "silent")
              : false

          const allMcpConnections = mcp
            ? yield* reader
                .McpStoryConnections({ userId })
                .pipe(Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("McpStoryConnections")))
            : []

          const rpThinking = resolveThinkingPreservation(
            false,
            state.thinkingSettings,
            accountDefaults?.thinkingDefaults ?? null
          )

          const resolveToolsForStage = (
            plannedStage: PlannedStage,
            stageModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } | null
          ) => {
            if (isLegacyBranchAgent && plannedStage.stage.kind === "reply") {
              const legacyMcpChoices = state.agentMcp ?? {}
              const mcpServers = mcp
                ? enabledStoryServers(allMcpConnections, legacyMcpChoices).filter(
                    (e) => e.connection.transport !== "stdio" || mcp.localPrograms
                  )
                : []
              const base = resolveStageTools({
                plannedStage,
                resolvedSlots,
                imageModelKeys: wfData.imageModelKeys,
                execution,
                chatKind: chat.kind,
                hasReferenceFolder: state.storyReferenceFolder !== undefined,
                mcp: undefined,
                allMcpConnections: [],
                stageModelChoice,
                mainModelChoice: replyModelChoice,
                allowLegacyImageFallback: true
              })
              const mcpTools = mcp && mcpServers.length > 0 ? mcpOfferTools(mcp, mcpServers) : []
              return {
                ...base,
                availableImageModels: undefined as ReadonlyArray<BoundImageModel> | undefined,
                tools: [
                  ...base.tools,
                  ...mcpTools,
                  ...(mcpTools.length > 0 ? [readResultTool as unknown as RolloutTool<never>] : [])
                ],
                mcpServers,
                mcpChoices: legacyMcpChoices,
                // Legacy branch `ask_helper` reads `state.subagentModels` via SubagentModelsAt (no picksOverride).
                subagentModelPicks: undefined
              }
            }
            const resolved = resolveStageTools({
              plannedStage,
              resolvedSlots,
              imageModelKeys: wfData.imageModelKeys,
              execution,
              chatKind: chat.kind,
              hasReferenceFolder: state.storyReferenceFolder !== undefined,
              ...(mcp ? { mcp } : {}),
              allMcpConnections,
              stageModelChoice,
              mainModelChoice: replyModelChoice
            })
            return {
              ...resolved,
              availableImageModels: resolved.availableImageModels as ReadonlyArray<BoundImageModel> | undefined
            }
          }

          const replyToolsResolved = resolveToolsForStage(plan.reply, replyModelChoice)
          const resuming = request.splitSwipe?.mode === "resume"
          const savedJavaScript = request.splitSwipe?.workflow?.javaScript
          /**
           * A stage's mode: a resumed turn's as it was frozen, any other run's from the settings now. So is
           * a resumed one's that has no record yet (null): its rerun stopped before planning it.
           */
          const stageJavaScript = (
            stage: WorkflowStage,
            resolved: ReturnType<typeof resolveToolsForStage>
          ): Effect.Effect<JavaScriptPlan | undefined> =>
            resuming && savedJavaScript?.[stage.id] !== null
              ? Effect.succeed(
                  resumedJavaScript(savedJavaScript?.[stage.id], scripts, {
                    _tag: "Stage",
                    // One that did something froze its plan first; one that didn't may still have to.
                    started: (request.splitSwipe?.unfinished?.[stage.id]?.length ?? 0) > 0
                  })
                )
              : offersWork(resolved.tools, {
                  reader,
                  userId,
                  chatId,
                  forkId: forkId ?? null,
                  leafSlotId: parent,
                  contract: "final_text",
                  kind: chat.kind,
                  execution,
                  ...(resolved.subagentModelPicks ? { subagentModelPicks: resolved.subagentModelPicks } : {}),
                  ...(resolved.availableImageModels ? { availableImageModels: resolved.availableImageModels } : {})
                }).pipe(Effect.map((hasTools) => planStageJavaScript({ ...javaScriptFrom, stage, hasTools })))
          // A tool run whose tools all turn out to have nothing to work on stays one, but inherits no JavaScript.
          const replyOffersTools = replyToolsResolved.tools.length > 0 || isLegacyBranchAgent
          const replyJavaScript = yield* stageJavaScript(replyStage, replyToolsResolved)
          // A stage's own choice of JavaScript makes a plain reply a tool run; a default never does.
          const replyHasTools =
            replyOffersTools || (replyJavaScript?._tag === "Run" && usesJavaScript(replyJavaScript.javaScript))

          const replyRawContract: OutputContract = replyStage.outputContract ?? "send_message"
          const replySendPresence =
            state.sendPresence === "required"
              ? ("required" as const)
              : replyRawContract === "final_text"
                ? undefined
                : state.sendPresence
          const replyContract: OutputContract = !replyHasTools
            ? "final_text"
            : replySendPresence === "required"
              ? "send_message"
              : replyRawContract
          const replyNoReply = replyHasTools && replyContract === "send_message" && !passedHere
          const replyTurnCap = replyStage.requestCap ?? DEFAULT_REQUEST_CAP

          if (
            replyHasTools &&
            replySendPresence &&
            replyContract !== "final_text" &&
            (state.contextPerSpeaker ?? "shared") === "shared"
          ) {
            return yield* new GenerationFailed({
              class: "context_view",
              message:
                "Replies that say who's in the scene need Separate contexts. Choose Separate contexts, or set Who's in the scene to Replies don't say."
            })
          }

          const replyContractTools: ReadonlyArray<FrozenTool> =
            !replyHasTools || replyContract === "final_text"
              ? []
              : [
                  replySendPresence ? sendMessageWithPresence(replySendPresence) : sendMessageDefinition,
                  ...(replyNoReply ? [noReplyDefinition] : [])
                ]

          // The stage's own text is the workflow's and replaces all of it; without one, the preset may
          // word the guidance and the app adds how the reply is given.
          const replyInstructions = (
            offeredIds: ReadonlyArray<string>,
            told: JavaScriptPrompt
          ): { readonly instructions: string; readonly guidance?: string } => {
            const custom = replyStage.instructions.trim()
            if (custom) return { instructions: custom }
            if (!replyHasTools) return { instructions: "" }
            return {
              instructions: replyContractText(replyContract, { noReply: replyNoReply }),
              guidance: toolGuidance(offeredIds, told.javaScript?.mode === "only")
            }
          }

          const referenceManifest =
            state.storyReferenceFolder && workshopFiles
              ? yield* workshopFiles
                  .storyReferenceManifest(userId, state.storyReferenceFolder)
                  .pipe(Effect.orElseSucceed(() => null))
              : null

          const stageContinuityOf = (stage: WorkflowStage): "per_turn" | "persistent" => stage.continuity ?? "per_turn"
          const stageThinkingOverrideOf = (
            stage: WorkflowStage
          ): { readonly mode?: "off" | "last_n" | "all"; readonly lastN?: number } => {
            const pick = stage.thinkingPreservation
            if (!pick || pick === "inherit") return {}
            return { mode: pick, lastN: stage.thinkingLastN ?? rpThinking.lastN }
          }
          const persistentStages = [
            ...plan.upstreamWaves.flat(),
            plan.reply,
            ...plan.downstreamWaves.flat(),
            ...plan.backgroundStages
          ].some((planned) => stageContinuityOf(planned.stage) === "persistent")
          /** A persistent stage as the summarizer knows it; "story" for one that reads the ordinary history. */
          const summariesReadBy = (stage: WorkflowStage): StageAgent | "story" =>
            stageContinuityOf(stage) === "persistent"
              ? {
                  workflowKey: wfData.workflowRef,
                  stageId: stage.kind === "reply" ? "" : stage.id,
                  speaker: replySpeaker(state, slot.entry.version.speakerEntityId)
                }
              : "story"
          const waitForSummaries = (stage: StageAgent | "story") =>
            parent && !request.replyOnly
              ? summaries.beforeReply({
                  userId,
                  chatId,
                  leafSlotId: parent,
                  ...(forkId === null ? {} : { forkId }),
                  stage
                })
              : Effect.succeed(false)
          // The turn's per-turn stages read one history: the first of them to start waits for it.
          const storyWait = yield* Effect.cached(waitForSummaries("story"))
          /** Waits, before a stage is assembled, for the summaries of its own history alone. */
          const stagePartialBatch = (stage: WorkflowStage) => {
            const reads = summariesReadBy(stage)
            return reads !== "story"
              ? waitForSummaries(reads)
              : persistentStages
                ? storyWait
                : Effect.succeed(partialBatch)
          }
          const replyStageContinuity = stageContinuityOf(replyStage)
          const replyStageThinkingOverride = stageThinkingOverrideOf(replyStage)
          const replyPlainThinkingOverrides =
            replyStageContinuity !== "per_turn" || replyStageThinkingOverride.mode !== undefined
              ? {
                  ...(replyStageContinuity !== "per_turn" ? { continuity: replyStageContinuity } : {}),
                  ...(replyStageThinkingOverride.mode !== undefined
                    ? { mode: replyStageThinkingOverride.mode, lastN: replyStageThinkingOverride.lastN! }
                    : {})
                }
              : undefined

          /** How the stage runs as a persistent agent; nothing for a per-turn one. */
          const persistentStageOf = (stage: WorkflowStage): { readonly persistentStage?: PersistentStage } => {
            if (stageContinuityOf(stage) !== "persistent") return {}
            const { mode } = stageThinkingOverrideOf(stage)
            return {
              persistentStage: {
                workflowRef: wfData.workflowRef,
                stageId: stage.kind === "reply" ? "" : stage.id,
                stageName: stage.name,
                ...(mode === undefined ? {} : { thinkingMode: mode })
              }
            }
          }
          const isMultiStage =
            request.splitSwipe !== undefined ||
            plan.upstreamWaves.length > 0 ||
            plan.downstreamWaves.length > 0 ||
            plan.backgroundStages.length > 0

          const skippedManualBackgrounds = manualSkippedBackgroundIds(plan, state.stageTriggers)
          const javaScriptPlans = new Map<string, JavaScriptPlan>()
          for (const planned of [
            ...plan.upstreamWaves.flat(),
            plan.reply,
            ...plan.downstreamWaves.flat(),
            ...plan.backgroundStages
          ].filter((stage) => runsInTurn(plan, request.splitSwipe, skippedManualBackgrounds, stage))) {
            const { stage } = planned
            const checkpoint = request.splitSwipe?.backgrounds?.find((b) => b.stageId === stage.id)
            const javaScript =
              checkpoint && checkpoint.javaScript !== null
                ? resumedJavaScript(checkpoint.javaScript, scripts, {
                    _tag: "Stage",
                    started: checkpoint.transcript.length > 0
                  })
                : planned === plan.reply
                  ? replyJavaScript
                  : yield* stageJavaScript(
                      stage,
                      resolveToolsForStage(
                        planned,
                        resolvedSlots.models[stage.modelSlot]?.models[0] ?? replyModelChoice
                      )
                    )
            if (javaScript) javaScriptPlans.set(stage.id, javaScript)
            // A background stage that can't run as chosen, or whose default can't be read, fails alone,
            // as it does without a model.
            if (javaScript?._tag === "Refused" && stage.blocking)
              return yield* javaScriptRefused(javaScript, stage.name)
          }
          const runningJavaScript = new Map<string, RunJavaScript>(
            [...javaScriptPlans].flatMap(([id, planned]) => (planned._tag === "Run" ? [[id, planned.javaScript]] : []))
          )

          const rolloutId = request.splitSwipe?.rolloutId ?? uuidv7()
          // A failed assembly or interrupted wave may leave unconsumed claims.
          yield* Effect.addFinalizer(() => writer.ReleaseStageRun({ userId, rolloutId }).pipe(Effect.ignore))
          const requireSelection = (selected: boolean) =>
            selected
              ? Effect.void
              : Effect.fail(new GenerationFailed({ class: "server", message: "The stage's selected history changed." }))
          const pinRun = (stage: WorkflowStage) =>
            writer
              .PinStageRun({
                userId,
                chatId,
                forkId,
                slotId,
                versionId,
                leafSlotId: parent,
                stageId: stage.kind === "reply" ? "" : stage.id,
                rolloutId,
                workflowKey,
                continuity: stageContinuityOf(stage)
              })
              .pipe(Effect.catch(serverFailure("PinStageRun")), Effect.flatMap(requireSelection))
          const recordRun = (stage: WorkflowStage, snapshot: ContextSnapshot, briefs?: ReadonlyArray<StageBrief>) =>
            writer
              .RecordStageRollout({
                userId,
                versionId,
                rolloutId,
                stage: stageResultRecord(stage.kind === "reply" ? "" : stage.id, snapshot, briefs, isMultiStage)
              })
              .pipe(Effect.catch(serverFailure("RecordStageRollout")), Effect.flatMap(requireSelection))

          const outputStrategy = execution.replies.get("reply")
          const agentStrategy = execution.replyStrategies.get("agent")
          const plainStrategy = execution.replyStrategies.get("reply")
          if (!outputStrategy || !agentStrategy || !plainStrategy)
            return yield* new GenerationFailed({ class: "unavailable", message: "Reply strategy is unavailable." })

          // -------------------------------------------------------------------------
          // B1. Fast 1-Request Plain Path (`builtin:plain` / 0 tools / 0 other stages)
          // -------------------------------------------------------------------------
          if (!isMultiStage && !replyHasTools && replyStage.instructions.trim() === "") {
            yield* pinRun(replyStage)
            const plainPartialBatch = yield* stagePartialBatch(replyStage)
            const assemblePlain = (admitted?: {
              readonly stamp: string
              readonly lore: ReadonlyArray<LoreAdmission>
            }) =>
              reader
                .AssembleContext({
                  noteAgent: WRITER_AGENT,
                  userId,
                  chatId,
                  slotId,
                  versionId,
                  forkId,
                  now: assemblyNow,
                  timeZone: "UTC",
                  frozen: null,
                  partialBatch: plainPartialBatch,
                  workflowKey,
                  ...(replyPlainThinkingOverrides ? { thinkingOverrides: replyPlainThinkingOverrides } : {}),
                  ...(replyModelChoice ? { model: replyModelChoice } : {}),
                  ...(replyPresetChoice ? { preset: toPresetArg(replyPresetChoice) } : {}),
                  ...(admitted ? { decisions: admitted } : {})
                })
                .pipe(
                  Effect.catchTag("AssemblyFailed", (error) =>
                    Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                  ),
                  Effect.catchTag("NotFound", () =>
                    Effect.fail(
                      new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                    )
                  ),
                  Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                )
            const { assembled, generation, decisionsOff } = yield* checkpointAndDecideLore(assemblePlain)
            const { model } = generation
            if (model === null)
              return yield* new GenerationFailed({
                class: "no_model",
                message: "No model is chosen: bind one to this chat, or choose a default model."
              })
            const snapshotJson = decisionsOff.length
              ? `${assembled.snapshot.slice(0, -1)},"decisionsOff":${JSON.stringify(decisionsOff)}}`
              : assembled.snapshot
            yield* openRollout({ rolloutId, generation, model, snapshotJson })
            if (!request.initial) yield* recordRun(replyStage, JSON.parse(assembled.snapshot) as ContextSnapshot)
            const output = outputStrategy.create({
              prefix: model.prefill === "tool_schema" ? generation.request.prefill : null,
              request,
              generation,
              rolloutId
            })
            const rawReply = plainStrategy.run({
              purpose: profile.purpose,
              request,
              generation,
              rolloutId,
              output,
              providers,
              resolveImages: resolveImagesFor(model)
            })
            return parsed(request, generation, emptyAfterPrefill(request, generation, false, rawReply))
          }

          // -------------------------------------------------------------------------
          // B2. Single-Stage Agentic Reply (`builtin:story-tools` / legacy `agent.enabled`)
          // -------------------------------------------------------------------------
          if (!isMultiStage) {
            const replyAssetsManifest = replyToolsResolved.hasVisualTools
              ? yield* buildStoryAssetsManifest(reader, { userId, chatId, forkId, leafSlotId: parent, versionId })
              : ""
            const markerSkills =
              replyToolsResolved.mcpServers.length > 0
                ? skillMarkerInput(
                    execution,
                    chat.kind,
                    yield* offerableTools({ reader, userId }, replyToolsResolved.tools)
                  )
                : undefined
            yield* pinRun(replyStage)
            const singlePartialBatch = yield* stagePartialBatch(replyStage)
            let replyAssembly: StageAssembly | undefined
            let told: JavaScriptPrompt = replyHasTools ? javaScriptAssembly(runningJavaScript.get(replyStage.id)) : {}
            const assembleSingle = (admitted?: {
              readonly stamp: string
              readonly lore: ReadonlyArray<LoreAdmission>
            }) => {
              const assembly: StageAssembly = {
                partialBatch: singlePartialBatch,
                workflowKey,
                ...(replyPresetChoice ? { preset: toPresetArg(replyPresetChoice) } : {}),
                ...(admitted ? { decisions: admitted } : {}),
                agent: {
                  ...replyInstructions(
                    replyToolsResolved.tools.map((t) => t.id),
                    told
                  ),
                  speakerCardOnly: state.cardsRotation === true,
                  stageId: replyStage.id,
                  stageName: replyStage.name,
                  stageKind: "reply",
                  stagePosition: "reply",
                  stageContinuity: replyStageContinuity,
                  ...(replyStageThinkingOverride.mode !== undefined
                    ? {
                        stageThinkingMode: replyStageThinkingOverride.mode,
                        stageThinkingLastN: replyStageThinkingOverride.lastN!
                      }
                    : {}),
                  allowPrefill: !replyHasTools,
                  ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
                  ...(replyStage.sendNudge?.trim() ? { sendNudge: replyStage.sendNudge.trim() } : {}),
                  ...(replyToolsResolved.hasRefTools && referenceManifest ? { referenceManifest } : {}),
                  ...(replyAssetsManifest ? { assetsManifest: replyAssetsManifest } : {}),
                  ...(markerSkills ? { skills: markerSkills } : {}),
                  ...told
                }
              }
              replyAssembly = assembly
              return reader
                .AssembleContext({
                  noteAgent: WRITER_AGENT,
                  userId,
                  chatId,
                  slotId,
                  versionId,
                  forkId,
                  now: assemblyNow,
                  timeZone: "UTC",
                  frozen: null,
                  ...(replyModelChoice ? { model: replyModelChoice } : {}),
                  ...assembly
                })
                .pipe(
                  Effect.catchTag("AssemblyFailed", (error) =>
                    Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                  ),
                  Effect.catchTag("NotFound", () =>
                    Effect.fail(
                      new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                    )
                  ),
                  Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                )
            }
            const {
              assembled,
              generation: initGen,
              admittedLore,
              decisionsOff
            } = yield* checkpointAndDecideLore(assembleSingle)
            let generation = initGen
            let snapshot: ContinuousSnapshot = JSON.parse(assembled.snapshot) as ContinuousSnapshot
            const { model } = generation
            if (model === null)
              return yield* new GenerationFailed({
                class: "no_model",
                message: "No model is chosen: bind one to this chat, or choose a default model."
              })
            if (!replyHasTools) {
              const snapshotJson = decisionsOff.length
                ? `${assembled.snapshot.slice(0, -1)},"decisionsOff":${JSON.stringify(decisionsOff)}}`
                : assembled.snapshot
              yield* openRollout({ rolloutId, generation, model, snapshotJson })
              yield* recordRun(replyStage, snapshot)
              const output = outputStrategy.create({
                prefix: model.prefill === "tool_schema" ? generation.request.prefill : null,
                request,
                generation,
                rolloutId
              })
              const rawReply = plainStrategy.run({
                purpose: profile.purpose,
                request,
                generation,
                rolloutId,
                output,
                providers,
                resolveImages: resolveImagesFor(model)
              })
              return parsed(request, generation, emptyAfterPrefill(request, generation, false, rawReply))
            }

            const runTools = yield* offeredFor(replyToolsResolved.tools, {
              reader,
              userId,
              chatId,
              forkId: forkId ?? null,
              leafSlotId: generation.leafSlotId as SlotId | null,
              contract: replyContract,
              kind: chat.kind,
              execution,
              ...(replyToolsResolved.subagentModelPicks
                ? { subagentModelPicks: replyToolsResolved.subagentModelPicks }
                : {}),
              ...(replyToolsResolved.availableImageModels !== undefined
                ? { availableImageModels: replyToolsResolved.availableImageModels }
                : {})
            })
            const { offer, cardSkills } = yield* planToolLoading(
              { execution, reader, userId },
              {
                kind: chat.kind,
                tools: runTools,
                model,
                skills: replyToolsResolved.mcpServers.map((entry) => mcpSkillOf(entry.connection, true)),
                ...(replyToolsResolved.mcpServers.length
                  ? { loading: mcpLoadingOverrides(replyToolsResolved.mcpServers, true) }
                  : {}),
                cards: []
              }
            )
            const frozenTools: ReadonlyArray<FrozenTool> = [
              ...frozenOffer(offer.tools, offer.deferred, frozenTool),
              ...replyContractTools,
              ...(offer.deferred.size && loadingWireFor(execution, model)?.dispatcher
                ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                : [])
            ]
            const { run: scriptRun } = yield* freezeRun({
              actor: { ...scriptActor, noteAgent: generation.noteAgent },
              javaScript: runningJavaScript.get(replyStage.id),
              offered: frozenTools,
              tools: offer.tools,
              cardSkills,
              loadingWire: loadingWireFor(execution, model),
              access: mainScriptAccess(false),
              outputs: mcpOutputs(replyToolsResolved.mcpServers.map((entry) => entry.connection)),
              images: model.vision !== false
            })
            const sent = yield* finalPrompt(told, scriptRun.javaScript, generation, (final) => {
              told = final
              return checkpointed(() => assembleSingle(admittedLore))
            })
            if (sent) {
              generation = sent.generation
              snapshot = JSON.parse(sent.assembled.snapshot) as ContinuousSnapshot
            }
            const prepared = yield* prepareToolSnapshots(runTools, {
              userId,
              chatId,
              slotId,
              versionId,
              forkId: forkId ?? null,
              leafSlotId: generation.leafSlotId as SlotId | null,
              viewers: generation.viewers,
              ...(generation.noteAgent === undefined ? {} : { noteAgent: generation.noteAgent }),
              rolloutId,
              toolCallId: "",
              cache: new Map(),
              reader,
              writer: toolWriter(writer)
            }).pipe(Effect.catchCause((cause) => serverFailure("PrepareToolSnapshots")(cause)))
            if (Object.keys(prepared.frozen).length > 0) snapshot = { ...snapshot, agentToolState: prepared.frozen }
            if (Object.keys(prepared.state).length > 0) generation = { ...generation, agentToolState: prepared.state }

            const snapshotSendNudge = snapshot.sendNudge
            const snapshotRecentPrefix = snapshot.lcm?.measure?.recentNow
            const mcpChoices = replyToolsResolved.mcpChoices
            const storyHelperMcpIds = isLegacyBranchAgent
              ? undefined
              : new Set(replyToolsResolved.mcpServers.map((s) => s.connection.id))
            const snapshotJson = `${JSON.stringify({
              ...snapshot,
              ...(decisionsOff.length ? { decisionsOff } : {})
            }).slice(0, -1)},"agent":${JSON.stringify({
              mode: "default",
              contract: replyContract,
              turnCap: replyTurnCap,
              inspection: generation.inspection,
              tools: frozenTools,
              ...(scriptRun.javaScript ? { javaScript: scriptRun.javaScript } : {}),
              ...(cardSkills.length ? { cardSkills } : {}),
              ...(Object.keys(mcpChoices).length ? { mcpChoices } : {}),
              ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
              ...(replyToolsResolved.subagentModelPicks
                ? { subagentModelPicks: replyToolsResolved.subagentModelPicks }
                : {}),
              ...(replyToolsResolved.availableImageModels !== undefined
                ? { availableImageModels: replyToolsResolved.availableImageModels }
                : {}),
              ...(storyHelperMcpIds !== undefined ? { storyHelperMcpIds: [...storyHelperMcpIds] } : {}),
              ...(!isLegacyBranchAgent ? { stageId: replyStage.id } : {}),
              workflowKey,
              ...persistentStageOf(replyStage)
            })}}`
            yield* openRollout({ rolloutId, generation, model, snapshotJson, mode: "default" })
            yield* recordRun(replyStage, snapshot)
            const output = outputStrategy.create({ prefix: null, request, generation, rolloutId })
            const b2StoryMcp = isLegacyBranchAgent
              ? { mcpChoices, choicesNow: branchMcpNow(request) }
              : makeLiveStageMcpPolicy({
                  reader,
                  userId,
                  chatId,
                  slotId,
                  forkId,
                  stageId: replyStage.id,
                  initialMcpChoices: mcpChoices
                })
            const rawReply = agentStrategy.run({
              purpose: profile.purpose,
              request,
              generation,
              rolloutId,
              output,
              providers,
              agent: {
                plan: {
                  strategy: "agent",
                  tools: runTools.map((t) => t.id),
                  contract: replyContract,
                  ...(replyNoReply ? { noReply: true } : {}),
                  ...(replySendPresence ? { sendPresence: replySendPresence } : {}),
                  turnCap: replyTurnCap
                },
                ...(snapshotSendNudge === undefined ? {} : { sendNudge: snapshotSendNudge }),
                mode: "default",
                ...scriptRun,
                recentPrefix: snapshotRecentPrefix,
                ...persistentStageOf(replyStage),
                ...(replyAssembly ? { assembly: replyAssembly } : {}),
                allowsOutside: false,
                tools: offer.tools,
                offered: frozenTools,
                kind: chat.kind,
                cardSkills,
                ...(loadingWireFor(execution, model) ? { loadingWire: loadingWireFor(execution, model)! } : {}),
                ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
                ...(replyToolsResolved.subagentModelPicks
                  ? { subagentModelPicks: replyToolsResolved.subagentModelPicks }
                  : {}),
                ...(storyHelperMcpIds !== undefined ? { storyHelperMcpIds } : {}),
                ...(!isLegacyBranchAgent && "workflowBindingsNow" in b2StoryMcp
                  ? {
                      storyMcpLive: {
                        choicesNow: b2StoryMcp.choicesNow,
                        workflowBindingsNow: b2StoryMcp.workflowBindingsNow
                      }
                    }
                  : {}),
                reader,
                writer,
                media: makeMediaFor(rolloutId, replyToolsResolved.availableImageModels),
                ...(refusalJudge ? { refusalJudge } : {}),
                permit: makePermit({
                  registries: execution,
                  reader,
                  writer,
                  userId,
                  chatId,
                  rolloutId,
                  story: b2StoryMcp
                }),
                ...agentCallbacks
              },
              resolveImages: resolveImagesFor(model)
            })
            return parsed(request, generation, emptyAfterPrefill(request, generation, true, rawReply))
          }

          // -------------------------------------------------------------------------
          // B3. Multi-Stage DAG Workflow Engine (upstream waves, Reply, downstream waves,
          //     concurrent & chained background stages, and generalized SplitSwipe!)
          // -------------------------------------------------------------------------
          const assembleBase = (admitted?: { readonly stamp: string; readonly lore: ReadonlyArray<LoreAdmission> }) =>
            reader
              .AssembleContext({
                noteAgent: WRITER_AGENT,
                userId,
                chatId,
                slotId,
                versionId,
                forkId,
                now: assemblyNow,
                timeZone: "UTC",
                frozen: null,
                partialBatch,
                workflowKey,
                ...(replyModelChoice ? { model: replyModelChoice } : {}),
                ...(replyPresetChoice ? { preset: toPresetArg(replyPresetChoice) } : {}),
                ...(admitted ? { decisions: admitted } : {})
              })
              .pipe(
                Effect.catchTag("AssemblyFailed", (error) =>
                  Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                ),
                Effect.catchTag("NotFound", () =>
                  Effect.fail(
                    new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                  )
                ),
                Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
              )
          const {
            assembled: baseAssembled,
            generation: baseGen,
            admittedLore,
            decisionsOff
          } = yield* checkpointAndDecideLore(assembleBase)
          const baseModel = baseGen.model
          if (baseModel === null) {
            return yield* new GenerationFailed({
              class: "no_model",
              message: "No model is chosen: bind one to this chat, or choose a default model."
            })
          }
          const effectiveMainModel: { readonly connection: ConnectionId; readonly model: ModelId } =
            replyModelChoice ?? {
              connection: baseModel.connectionId as ConnectionId,
              model: baseModel.modelId as ModelId
            }

          const createWriteTracker = (initial?: {
            readonly text?: string
            readonly reasoning?: string
            readonly sections?: ReplySections
          }) => {
            let text = initial?.text ?? ""
            let reasoning = initial?.reasoning ?? ""
            let sections: ReplySections | undefined = initial?.sections
            let passed = false
            return {
              text: () => text,
              passed: () => passed,
              onChunk: (chunk: GenerationChunk) => {
                if (typeof chunk === "string") {
                  text += chunk
                } else if (typeof chunk === "object" && chunk !== null) {
                  if ("silent" in chunk && chunk.silent === true) {
                    passed = true
                  } else if ("reasoning" in chunk && typeof chunk.reasoning === "string") {
                    reasoning += chunk.reasoning
                  } else if ("sections" in chunk && chunk.sections) {
                    sections = chunk.sections
                  }
                }
              },
              writtenReasoning: () => {
                const parts: Array<string> = []
                const nativeReasoning = reasoning.trim()
                if (nativeReasoning) parts.push(nativeReasoning)
                const sectionReasoning = sectionsDisplay(sections).trim()
                if (sectionReasoning && sectionReasoning !== nativeReasoning) parts.push(sectionReasoning)
                const combined = parts.join("\n\n")
                const maxChars = 24_000
                return combined.length <= maxChars
                  ? combined
                  : `${combined.slice(0, maxChars)}\n[Truncated at ${maxChars} characters.]`
              }
            }
          }

          // Collect union of all blocking stage tool definitions for the rollout snapshot metadata.
          const allBlockingStages: Array<PlannedStage> = [
            ...plan.upstreamWaves.flat(),
            plan.reply,
            ...plan.downstreamWaves.flat()
          ]
          const seenToolNames = new Set<string>()
          const snapshotFrozenTools: Array<FrozenTool> = []
          const addSnapshotTool = (t: FrozenTool) => {
            if (seenToolNames.has(t.name)) return
            seenToolNames.add(t.name)
            snapshotFrozenTools.push(t)
          }
          for (const planned of allBlockingStages) {
            const stModel = resolvedSlots.models[planned.stage.modelSlot]?.models[0] ?? effectiveMainModel
            const stTools = resolveToolsForStage(planned, stModel)
            for (const tool of stTools.tools) addSnapshotTool(frozenTool(tool))
            if (planned.stage.kind === "stage") {
              addSnapshotTool({
                name: FINISH_STAGE,
                label: "Finished stage",
                description: "Finish this workflow stage.",
                parameters: {},
                effect: "read"
              })
            }
          }
          for (const t of replyContractTools) addSnapshotTool(t)

          // Open or reuse rollout
          if (request.splitSwipe) {
            // Its snapshot is the source turn's and can't change: what runs again now is saved beside it
            // before it starts, so a later Resume carries each stage on as it ran.
            const changed = changedStageJavaScript(savedJavaScript, runningJavaScript)
            if (request.splitSwipe.workflow && Object.keys(changed).length > 0)
              yield* writer
                .FreezeStageJavaScript({ userId, rolloutId, stages: JSON.stringify(changed) })
                .pipe(Effect.catch(serverFailure("FreezeStageJavaScript")))
          } else {
            const baseSnapshot = JSON.parse(baseAssembled.snapshot) as ContinuousSnapshot
            const multiSnapshotJson = `${JSON.stringify({
              ...baseSnapshot,
              ...(decisionsOff.length ? { decisionsOff } : {}),
              workflow: {
                ref: wfData.workflowRef,
                key: workflowKey,
                label: wfData.workflowLabel,
                spoilerSafe: effectiveDoc.spoiler_safe === true,
                stages: stageGraph(effectiveDoc),
                // Null for a background stage refused here: it never starts, so it's planned again if it's run.
                javaScript: Object.fromEntries(
                  [...javaScriptPlans.keys()].map((id) => [id, runningJavaScript.get(id) ?? null])
                )
              }
            }).slice(0, -1)},"agent":${JSON.stringify({
              mode: "default",
              contract: replyContract,
              turnCap: replyTurnCap,
              inspection: baseGen.inspection,
              tools: snapshotFrozenTools,
              ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
              ...(replyToolsResolved.availableImageModels !== undefined
                ? { availableImageModels: replyToolsResolved.availableImageModels }
                : {}),
              storyHelperMcpIds: replyToolsResolved.mcpServers.map((s) => s.connection.id),
              stageId: replyStage.id
            })}}`
            yield* openRollout({
              rolloutId,
              generation: baseGen,
              model: baseModel,
              snapshotJson: multiSnapshotJson,
              mode: "default"
            })
          }

          // Shared DAG execution state
          const completed = new Map<string, CompletedStageResult>()
          /** What `target` starts from; it doesn't start when that can't be read (stageRuns.ts). */
          const sourcesOf = (target: PlannedStage) =>
            withStageScripts({ reader, userId, rolloutId }, target, completed).pipe(
              Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("ScriptHandoffs"))
            )
          const liveStages = new Map<string, VersionStage>()
          const setLiveStage = (entry: VersionStage) => {
            liveStages.set(entry.id, entry)
          }
          const snapshotLiveStages = (): ReadonlyArray<VersionStage> => [...liveStages.values()]
          const chatStateMutex = yield* Semaphore.make(1)
          /**
           * What a stage's direct calls may have done, for the scripts of every other stage of the turn,
           * a kept one's included. Undefined where no blocking stage has or had scripts: there is
           * nothing to compare then, and its stages run as they always did.
           */
          const uncertainDirect = [...Object.entries(savedJavaScript ?? {}), ...runningJavaScript].some(
            ([id, record]) =>
              plan.byId[id]?.stage.blocking !== false && usesJavaScript((record as RunJavaScript | null) ?? undefined)
          )
            ? makeUncertainDirect()
            : undefined
          const keptMessages = (request.splitSwipe?.keptMessages ?? []) as ReadonlyArray<AgentMessage>
          const keptSegments = sliceTranscriptStages(keptMessages)
          let accumulatedSteps: Array<RolloutStep> = []
          const launchedBackground = new Set(request.splitSwipe?.staleBackground)
          const startedBeforeReply = new Set<string>()
          const unreadHandoffs = new Set<string>()
          let replyCompleted = false
          let turnPassed = false
          let aborted = false
          const tracker = createWriteTracker(request.initial)

          if (request.splitSwipe) {
            const sw = request.splitSwipe
            accumulatedSteps = [...sw.keptSteps]
            const keptTools = sw.keptTools as ReadonlyArray<FrozenTool>
            const replySegIdx = keptSegments.findIndex((s) => s.kind === "reply")
            for (let i = 0; i < keptSegments.length; i++) {
              const seg = keptSegments[i]!
              const planned = plan.byId[seg.stageId] ?? null
              const pos: VersionStage["position"] =
                seg.kind === "reply"
                  ? "reply"
                  : planned
                    ? legacyPhaseForStage(plan, seg.stageId) === "post"
                      ? "downstream"
                      : "upstream"
                    : replySegIdx >= 0 && i > replySegIdx
                      ? "downstream"
                      : "upstream"
              const segStepsCount = accumulatedSteps.filter((st) => st.stage?.id === seg.stageId).length
              setLiveStage({
                id: seg.stageId,
                name: planned?.stage.name ?? seg.stageName,
                kind: seg.kind,
                position: pos,
                status: "done",
                stepCount: segStepsCount,
                ...(planned && planned.effectiveAfter.length > 0 ? { after: [...planned.effectiveAfter] } : {}),
                hasContext: true
              })
              const keptResult: CompletedStageResult = {
                stageId: seg.stageId,
                stageName: planned?.stage.name ?? seg.stageName,
                stageKind: seg.kind,
                includeAutoSummary: planned?.stage.includeAutoSummary !== false,
                handoff: reconstructStageHandoff(planned, seg.messages),
                messages: seg.messages,
                tools: keptTools,
                steps: [],
                outboundHandoffs: planned?.outboundHandoffs ?? []
              }
              completed.set(seg.stageId, keptResult)
            }
            // Background stages it keeps: done, so what follows them can go on.
            for (const kept of sw.keptBackground ?? []) {
              const planned = plan.byId[kept.stageId] ?? null
              const messages = kept.messages as ReadonlyArray<AgentMessage>
              const keptResult: CompletedStageResult = {
                sidecarRolloutId: kept.rolloutId,
                stageId: kept.stageId,
                stageName: planned?.stage.name ?? kept.stageName,
                stageKind: "stage",
                includeAutoSummary: planned?.stage.includeAutoSummary !== false,
                handoff: reconstructStageHandoff(planned, messages),
                messages,
                tools: keptTools,
                steps: [],
                outboundHandoffs: planned?.outboundHandoffs ?? []
              }
              launchedBackground.add(kept.stageId)
              completed.set(kept.stageId, keptResult)
            }
          }
          /** What an unfinished stage of a resumed turn had done: it carries on from there. */
          const carriedOn = (stageId: string) => {
            const transcript = request.splitSwipe?.unfinished?.[stageId] as ReadonlyArray<AgentMessage> | undefined
            return transcript?.length
              ? { resume: { transcript, ...(request.splitSwipe?.restarted ? { restarted: true } : {}) } }
              : {}
          }

          /**
           * A blocking stage's plan, frozen once its offer is final and saved before it sends anything, so
           * that a Resume carries it on as it ran. One that has a plan (a resumed stage's) goes on with it.
           */
          const freezeStage = (
            stage: WorkflowStage,
            at: RunOffer & {
              readonly model: NonNullable<Generation["model"]>
              readonly noteAgent: string | undefined
              readonly mcpServers: ReturnType<typeof resolveToolsForStage>["mcpServers"]
            }
          ) =>
            Effect.gen(function* () {
              const { model, noteAgent, mcpServers, ...offer } = at
              const planned = runningJavaScript.get(stage.id)
              const frozen = yield* freezeRun(
                {
                  ...offer,
                  actor: { ...scriptActor, noteAgent },
                  javaScript: planned,
                  loadingWire: loadingWireFor(execution, model),
                  access: mainScriptAccess(false),
                  outputs: mcpOutputs(mcpServers.map((entry) => entry.connection)),
                  images: model.vision !== false,
                  stage: { mcp }
                },
                stage.name
              )
              const { javaScript } = frozen.run
              if (javaScript && javaScript !== planned)
                yield* writer
                  .FreezeStageJavaScript({ userId, rolloutId, stages: JSON.stringify({ [stage.id]: javaScript }) })
                  .pipe(Effect.catch(serverFailure("FreezeStageJavaScript")))
              return frozen
            })

          const cancelBeforeReplyBackgrounds = (): Effect.Effect<void> =>
            Effect.gen(function* () {
              aborted = true
              if (!sidecarRunner) return
              for (const bgId of startedBeforeReply) {
                yield* sidecarRunner.cancelInternal(versionId, bgId)
              }
            })

          const launchReadyBackgroundStages = (): Effect.Effect<void> =>
            Effect.gen(function* () {
              if (!sidecarRunner || turnPassed || aborted) return
              for (const bg of plan.backgroundStages) {
                if (launchedBackground.has(bg.stage.id)) continue
                const checkpoint = request.splitSwipe?.backgrounds?.find((b) => b.stageId === bg.stage.id)
                // Resume is explicit for stages already started, including an interrupted manual run.
                if (!checkpoint && skippedManualBackgrounds.has(bg.stage.id)) continue
                if (!bg.startsBeforeReply && (!replyCompleted || tracker.text().trim() === "")) continue
                const ready = bg.effectiveAfter.every((depId) =>
                  depId === plan.reply.stage.id ? replyCompleted : completed.has(depId)
                )
                if (!ready) continue
                launchedBackground.add(bg.stage.id)
                const sources = yield* sourcesOf(bg).pipe(
                  Effect.catch(() =>
                    Effect.sync(() => {
                      // Not started, so a later wave tries again. The stages before it stay done.
                      launchedBackground.delete(bg.stage.id)
                      if (unreadHandoffs.has(bg.stage.id)) return null
                      unreadHandoffs.add(bg.stage.id)
                      request.onNotice?.(`Stage "${bg.stage.name}" didn't start: its handoff couldn't be read.`)
                      return null
                    })
                  )
                )
                if (turnPassed || aborted) return
                if (sources === null) continue
                if (bg.startsBeforeReply && !replyCompleted) startedBeforeReply.add(bg.stage.id)
                const bgModel = resolvedSlots.models[bg.stage.modelSlot]?.models[0] ?? effectiveMainModel
                const bgPreset = resolvedSlots.presets[bg.stage.presetSlot]?.preset
                const bgTools = resolveToolsForStage(bg, bgModel)
                const bgContinuity = stageContinuityOf(bg.stage)
                // A persistent stage keeps its briefs in its history, so they aren't sent to it twice.
                const bgBriefs = bgContinuity === "persistent" ? stageBriefs(bg, sources) : []
                const bgHandoffs = bgContinuity === "persistent" ? "" : buildIncomingHandoffs(bg, sources)
                const bgThinkingOverride = stageThinkingOverrideOf(bg.stage)
                const seesReply = dependsOnStage(plan, bg.stage.id, plan.reply.stage.id)
                const bgJavaScript = javaScriptPlans.get(bg.stage.id)
                yield* sidecarRunner.launch({
                  ...(bgJavaScript ? { javaScript: bgJavaScript } : {}),
                  ...(checkpoint ? { checkpoint } : {}),
                  userId,
                  chatId,
                  forkId,
                  slotId,
                  versionId,
                  parentRolloutId: rolloutId,
                  leafSlotId: baseGen.leafSlotId as SlotId | null,
                  stageId: bg.stage.id,
                  stageName: bg.stage.name,
                  noteAgent: noteAgentId(wfData.workflowRef, bg.stage),
                  workflowRef: wfData.workflowRef,
                  plannedStage: bg,
                  sources: backgroundSources(bg, sources),
                  startsBeforeReply: bg.startsBeforeReply,
                  stageContinuity: bgContinuity,
                  workflowKey,
                  ...(bgBriefs.length > 0 ? { briefs: bgBriefs } : {}),
                  ...(bgThinkingOverride.mode !== undefined
                    ? {
                        stageThinkingMode: bgThinkingOverride.mode,
                        stageThinkingLastN: bgThinkingOverride.lastN!
                      }
                    : {}),
                  model: bgModel,
                  ...(bgPreset ? { preset: bgPreset } : {}),
                  defaultImageModel: null,
                  availableImageModels: bgTools.availableImageModels ?? [],
                  tools: bgTools.tools,
                  mcpServers: bgTools.mcpServers,
                  mcpChoices: bgTools.mcpChoices,
                  ...(bgTools.subagentModelPicks ? { subagentModelPicks: bgTools.subagentModelPicks } : {}),
                  ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
                  ...(bgTools.hasRefTools && referenceManifest ? { referenceManifest } : {}),
                  ...(bgHandoffs ? { stageHandoffs: bgHandoffs } : {}),
                  ...(seesReply ? { writtenReply: tracker.text() } : {}),
                  ...(seesReply && bg.stage.receiveReplyReasoning !== false && tracker.writtenReasoning()
                    ? { writtenReasoning: tracker.writtenReasoning() }
                    : {}),
                  speakerCardOnly: state.cardsRotation === true,
                  ...(bg.stage.requestCap !== undefined ? { turnCap: bg.stage.requestCap } : {}),
                  assemblyNow,
                  ...(persistentStages && !request.replyOnly
                    ? { summaries: summariesReadBy(bg.stage) }
                    : partialBatch
                      ? { partialBatch }
                      : {}),
                  ...(admittedLore ? { admittedLore } : {}),
                  chatStateMutex,
                  request,
                  onComplete: (outcome) =>
                    Effect.gen(function* () {
                      if (aborted || turnPassed) return
                      completed.set(bg.stage.id, outcome)
                      yield* launchReadyBackgroundStages()
                    })
                })
              }
            })

          /** Prepares and returns the Effect running one non-Reply blocking stage. */
          const executeBlockingStage = (opts: {
            readonly plannedStage: PlannedStage
            readonly position: "upstream" | "downstream"
            readonly onSteps: (ownSteps: ReadonlyArray<RolloutStep>) => void
            readonly saveTranscript: (messages: ReadonlyArray<AgentMessage>) => Promise<boolean>
          }): Effect.Effect<
            {
              readonly stream: Stream.Stream<GenerationChunk, GenerationFailed>
              readonly getResult: () => CompletedStageResult
            },
            GenerationFailed
          > =>
            Effect.gen(function* () {
              const { plannedStage, position, onSteps, saveTranscript } = opts
              const { stage } = plannedStage
              const sources = yield* sourcesOf(plannedStage)
              const stageModelChoice = resolvedSlots.models[stage.modelSlot]?.models[0] ?? effectiveMainModel
              const stagePresetChoice = resolvedSlots.presets[stage.presetSlot]?.preset
              const stageTools = resolveToolsForStage(plannedStage, stageModelChoice)
              const allowPass = position === "upstream" && stage.allowPass === true && !passedHere
              yield* pinRun(stage)
              const stageAssetsManifest = stageTools.hasVisualTools
                ? yield* buildStoryAssetsManifest(reader, {
                    userId,
                    chatId,
                    forkId,
                    leafSlotId: parent,
                    versionId,
                    rolloutId
                  })
                : ""
              const stageImageModels = stageTools.availableImageModels ?? []
              const offeredTools = yield* offeredFor(stageTools.tools, {
                reader,
                userId,
                chatId,
                forkId: forkId ?? null,
                leafSlotId: baseGen.leafSlotId as SlotId | null,
                contract: "final_text",
                kind: chat.kind,
                execution,
                ...(stageTools.subagentModelPicks ? { subagentModelPicks: stageTools.subagentModelPicks } : {}),
                availableImageModels: stageImageModels
              })
              const stageMarkerSkills =
                stageTools.mcpServers.length > 0
                  ? skillMarkerInput(execution, chat.kind, yield* offerableTools({ reader, userId }, offeredTools))
                  : undefined
              const seesReply = position === "downstream" && dependsOnStage(plan, stage.id, plan.reply.stage.id)
              const stagePhase = legacyPhaseForStage(plan, stage.id)
              const contract = stageContractText(plannedStage, allowPass)
              const stContinuity = stageContinuityOf(stage)
              const stThinkingOverride = stageThinkingOverrideOf(stage)
              const stagePendingHandoffs = stContinuity === "persistent" ? stageBriefs(plannedStage, sources) : []
              const volatileStageHandoffs =
                stContinuity === "persistent" ? undefined : buildIncomingHandoffs(plannedStage, sources)

              const waitedPartialBatch = yield* stagePartialBatch(stage)
              const stageAssembly = {
                partialBatch: waitedPartialBatch,
                includeVersionState: true,
                workflowKey,
                ...(stagePresetChoice ? { preset: toPresetArg(stagePresetChoice) } : {}),
                ...(admittedLore ? { decisions: admittedLore } : {}),
                agent: {
                  instructions: stage.instructions,
                  splitContract: contract,
                  stageId: stage.id,
                  stageName: stage.name,
                  stageKind: "stage",
                  stagePosition: position,
                  stageContinuity: stContinuity,
                  ...(stThinkingOverride.mode !== undefined
                    ? { stageThinkingMode: stThinkingOverride.mode, stageThinkingLastN: stThinkingOverride.lastN! }
                    : {}),
                  ...(stagePendingHandoffs.length > 0 ? { pendingReminders: stagePendingHandoffs } : {}),
                  allowPrefill: false,
                  speakerCardOnly: state.cardsRotation === true,
                  splitPhase: stagePhase === "prep" ? "prep" : "post",
                  ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
                  ...(volatileStageHandoffs ? { stageHandoffs: volatileStageHandoffs } : {}),
                  ...(stageTools.hasRefTools && referenceManifest ? { referenceManifest } : {}),
                  ...(stageAssetsManifest ? { assetsManifest: stageAssetsManifest } : {}),
                  ...(stageMarkerSkills ? { skills: stageMarkerSkills } : {}),
                  ...(seesReply ? { writtenReply: tracker.text() } : {}),
                  ...(seesReply && stage.receiveReplyReasoning !== false && tracker.writtenReasoning()
                    ? { writtenReasoning: tracker.writtenReasoning() }
                    : {})
                }
              } satisfies StageAssembly
              let stageTold = javaScriptAssembly(runningJavaScript.get(stage.id))
              const assembleStage = () =>
                reader
                  .AssembleContext({
                    noteAgent: noteAgentId(wfData.workflowRef, stage),
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    forkId,
                    now: assemblyNow,
                    timeZone: "UTC",
                    frozen: null,
                    model: stageModelChoice,
                    ...tellJavaScript(stageAssembly, stageTold)
                  })
                  .pipe(
                    Effect.catchTag("AssemblyFailed", (error) =>
                      Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                    ),
                    Effect.catchTag("NotFound", () =>
                      Effect.fail(
                        new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                      )
                    ),
                    Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                  )

              const assembled = yield* assembleStage()
              let stageGen = JSON.parse(assembled.generation) as Generation
              let stageSnapshot = JSON.parse(assembled.snapshot) as ContinuousSnapshot
              const stageModel = stageGen.model
              if (stageModel === null) {
                return yield* new GenerationFailed({
                  class: "no_model",
                  message: `Model for stage "${stage.name}" is unavailable.`
                })
              }

              const stageLoading = yield* planToolLoading(
                { execution, reader, userId },
                {
                  kind: chat.kind,
                  tools: offeredTools,
                  model: stageModel,
                  skills: stageTools.mcpServers.map((e) => mcpSkillOf(e.connection, true)),
                  ...(stageTools.mcpServers.length
                    ? { loading: mcpLoadingOverrides(stageTools.mcpServers, true) }
                    : {}),
                  cards: []
                }
              )
              const finishDef = finishStageDefinition(plannedStage, allowPass)
              const stageDirect: ReadonlyArray<FrozenTool> = [
                ...frozenOffer(stageLoading.offer.tools, stageLoading.offer.deferred, frozenTool),
                finishDef,
                ...(stageLoading.offer.deferred.size && loadingWireFor(execution, stageModel)?.dispatcher
                  ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                  : [])
              ]
              const { run: stageScripts, offer: stageOffer } = yield* freezeStage(stage, {
                offered: stageDirect,
                tools: stageLoading.offer.tools,
                cardSkills: stageLoading.cardSkills,
                model: stageModel,
                noteAgent: stageGen.noteAgent,
                mcpServers: stageTools.mcpServers
              })
              const sent = yield* finalPrompt(stageTold, stageScripts.javaScript, stageGen, (final) => {
                stageTold = final
                return Effect.map(assembleStage(), withGeneration)
              })
              if (sent) {
                stageGen = sent.generation
                stageSnapshot = JSON.parse(sent.assembled.snapshot) as ContinuousSnapshot
              }

              const prepared = yield* prepareToolSnapshots(offeredTools, {
                userId,
                chatId,
                slotId,
                versionId,
                forkId: forkId ?? null,
                leafSlotId: stageGen.leafSlotId as SlotId | null,
                viewers: stageGen.viewers,
                stageId: stage.id,
                ...(stageGen.noteAgent === undefined ? {} : { noteAgent: stageGen.noteAgent }),
                rolloutId,
                toolCallId: "",
                cache: new Map(),
                reader,
                writer: toolWriter(writer)
              }).pipe(Effect.catchCause((cause) => serverFailure("PrepareToolSnapshots")(cause)))
              if (Object.keys(prepared.state).length > 0) stageGen = { ...stageGen, agentToolState: prepared.state }

              let donePayload:
                | {
                    readonly handoff: StageHandoffPayload
                    readonly messages: ReadonlyArray<AgentMessage>
                    readonly steps: ReadonlyArray<RolloutStep>
                  }
                | undefined

              const stageMcpIdSet = new Set(stageTools.mcpServers.map((s) => s.connection.id))
              const stageLiveMcp = makeLiveStageMcpPolicy({
                reader,
                userId,
                chatId,
                slotId,
                forkId,
                stageId: stage.id,
                initialMcpChoices: stageTools.mcpChoices
              })
              const turnCap = stage.requestCap ?? DEFAULT_REQUEST_CAP
              const stageStream = agentStrategy.run({
                purpose: profile.purpose,
                request,
                generation: stageGen,
                rolloutId,
                output: outputStrategy.create({ prefix: null, request, generation: stageGen, rolloutId }),
                providers,
                agent: {
                  plan: {
                    strategy: "agent",
                    tools: offeredTools.map((t) => t.id),
                    contract: "final_text",
                    turnCap
                  },
                  mode: "default",
                  ...stageScripts,
                  recentPrefix: stageSnapshot.lcm?.measure?.recentNow,
                  ...persistentStageOf(stage),
                  assembly: tellJavaScript(stageAssembly, stageTold),
                  ...carriedOn(stage.id),
                  allowsOutside: false,
                  ...stageOffer,
                  kind: chat.kind,
                  ...(loadingWireFor(execution, stageModel)
                    ? { loadingWire: loadingWireFor(execution, stageModel)! }
                    : {}),
                  ...(effectiveDoc.working_budget !== undefined ? { workingBudget: effectiveDoc.working_budget } : {}),
                  ...(stageTools.subagentModelPicks ? { subagentModelPicks: stageTools.subagentModelPicks } : {}),
                  storyHelperMcpIds: stageMcpIdSet,
                  storyMcpLive: {
                    choicesNow: stageLiveMcp.choicesNow,
                    workflowBindingsNow: stageLiveMcp.workflowBindingsNow
                  },
                  receiptScope: stage.id,
                  chatStateMutex,
                  ...(uncertainDirect ? { uncertainDirect } : {}),
                  reader,
                  writer,
                  media: makeMediaFor(rolloutId, stageImageModels),
                  ...(refusalJudge ? { refusalJudge } : {}),
                  permit: makePermit({
                    registries: execution,
                    reader,
                    writer,
                    userId,
                    chatId,
                    rolloutId,
                    story: stageLiveMcp
                  }),
                  ...agentCallbacks,
                  stageRun: {
                    role: "stage",
                    stage: {
                      stageId: stage.id,
                      stageName: stage.name,
                      stageKind: "stage",
                      phase: stagePhase,
                      after: plannedStage.effectiveAfter
                    },
                    plannedStage,
                    allowPass,
                    deferTranscriptSave: true,
                    onSteps,
                    saveTranscript,
                    onDone: (res) => {
                      donePayload = { handoff: res.handoff, messages: res.messages, steps: res.steps }
                    }
                  }
                },
                resolveImages: resolveImagesFor(stageModel)
              })

              const getResult = (): CompletedStageResult => ({
                stageId: stage.id,
                stageName: stage.name,
                stageKind: "stage",
                includeAutoSummary: stage.includeAutoSummary !== false,
                handoff: donePayload?.handoff ?? { briefs: {} },
                messages: donePayload?.messages ?? [],
                tools: stageOffer.offered,
                steps: donePayload?.steps ?? [],
                outboundHandoffs: plannedStage.outboundHandoffs
              })

              const record = recordRun(stage, stageSnapshot, stagePendingHandoffs)
              return {
                stream: stageStream.pipe(Stream.concat(Stream.fromEffect(record).pipe(Stream.drain))),
                getResult
              }
            })

          // A retry can have unfinished work in several waves. The first flush must retain all of it.
          // Manual splits can have an unmarked legacy prefix, which we carry verbatim.
          const stageParts = new Map((resuming ? keptSegments : []).map((part) => [part.stageId, part]))
          for (const { stage } of allBlockingStages) {
            const seed = carriedOn(stage.id).resume?.transcript
            if (seed && stage.kind !== "reply")
              stageParts.set(stage.id, { stageId: stage.id, stageName: stage.name, kind: stage.kind, messages: seed })
          }
          const checkpointStage = (stage: WorkflowStage, messages: ReadonlyArray<AgentMessage>) => {
            stageParts.set(stage.id, {
              stageId: stage.id,
              stageName: stage.name,
              kind: stage.kind,
              messages: withoutRunRequests(messages)
            })
          }
          const turnMessages = () => [
            ...(resuming ? [] : keptMessages),
            ...joinStages(
              allBlockingStages.flatMap(({ stage }) => {
                const part = stageParts.get(stage.id)
                return part ? [part] : []
              })
            )
          ]
          // Serialize sibling saves, including the final wave snapshot, in checkpoint order.
          let saving = Promise.resolve(true)
          const saveTurn = () => {
            const messages = turnMessages()
            saving = saving.then(() =>
              Effect.runPromise(
                writer
                  .SaveRolloutTranscript({
                    userId,
                    rolloutId,
                    transcript: JSON.stringify(messages),
                    steps: countSteps(messages)
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.catchCause((error) =>
                      Effect.as(Effect.logWarning("Saving a workflow wave's steps failed", error), false)
                    )
                  )
              )
            )
            return saving
          }

          /** Runs one wave of blocking stages. A single downstream retry uses the same checkpoint path as its wave. */
          const runBlockingWaveStream = (
            wave: ReadonlyArray<PlannedStage>,
            position: "upstream" | "downstream"
          ): Stream.Stream<GenerationChunk, GenerationFailed> =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (turnPassed) return Stream.empty
                if (position === "downstream" && tracker.text().trim() === "") return Stream.empty

                const queue = yield* Queue.unbounded<GenerationChunk, GenerationFailed | Cause.Done>()
                const perStageSteps = new Map<string, ReadonlyArray<RolloutStep>>()
                for (const plannedStage of wave) {
                  setLiveStage({
                    id: plannedStage.stage.id,
                    name: plannedStage.stage.name,
                    kind: "stage",
                    position,
                    status: "running",
                    stepCount: 0,
                    ...(plannedStage.effectiveAfter.length > 0 ? { after: [...plannedStage.effectiveAfter] } : {}),
                    hasContext: true
                  })
                }
                const emitMergedSteps = () => {
                  const merged = [...accumulatedSteps, ...wave.flatMap((s) => perStageSteps.get(s.stage.id) ?? [])]
                  void Queue.offerUnsafe(queue, { steps: merged, stages: snapshotLiveStages() })
                }

                yield* Effect.forkScoped(
                  Effect.gen(function* () {
                    if (position !== "downstream") void Queue.offerUnsafe(queue, { agentic: true })
                    emitMergedSteps()
                    const results = yield* Effect.all(
                      wave.map((plannedStage): Effect.Effect<CompletedStageResult | null, GenerationFailed> => {
                        const runOne = Effect.gen(function* () {
                          const exec = yield* executeBlockingStage({
                            plannedStage,
                            position,
                            saveTranscript: (own) => {
                              checkpointStage(plannedStage.stage, own)
                              return saveTurn()
                            },
                            onSteps: (ownSteps) => {
                              perStageSteps.set(plannedStage.stage.id, ownSteps)
                              setLiveStage({
                                id: plannedStage.stage.id,
                                name: plannedStage.stage.name,
                                kind: "stage",
                                position,
                                status: "running",
                                stepCount: ownSteps.length,
                                ...(plannedStage.effectiveAfter.length > 0
                                  ? { after: [...plannedStage.effectiveAfter] }
                                  : {}),
                                hasContext: true
                              })
                              emitMergedSteps()
                            }
                          })
                          yield* Stream.runDrain(exec.stream)
                          const done = exec.getResult()
                          checkpointStage(plannedStage.stage, done.messages)
                          perStageSteps.set(plannedStage.stage.id, done.steps)
                          setLiveStage({
                            id: plannedStage.stage.id,
                            name: plannedStage.stage.name,
                            kind: "stage",
                            position,
                            status: "done",
                            stepCount: done.steps.length,
                            ...(plannedStage.effectiveAfter.length > 0
                              ? { after: [...plannedStage.effectiveAfter] }
                              : {}),
                            hasContext: true
                          })
                          emitMergedSteps()
                          return done
                        })
                        if (position === "downstream") {
                          return runOne.pipe(
                            Effect.catch((err) =>
                              Effect.logWarning(`Stage "${plannedStage.stage.name}" failed`, err).pipe(
                                Effect.tap(() =>
                                  Effect.sync(() => {
                                    // Assembly can fail before the first flush. Preserve any older seed.
                                    if (!stageParts.has(plannedStage.stage.id)) checkpointStage(plannedStage.stage, [])
                                    setLiveStage({
                                      id: plannedStage.stage.id,
                                      name: plannedStage.stage.name,
                                      kind: "stage",
                                      position,
                                      status: "failed",
                                      stepCount: perStageSteps.get(plannedStage.stage.id)?.length ?? 0,
                                      ...(plannedStage.effectiveAfter.length > 0
                                        ? { after: [...plannedStage.effectiveAfter] }
                                        : {}),
                                      hasContext: true
                                    })
                                    emitMergedSteps()
                                    request.onNotice?.(
                                      `Stage "${plannedStage.stage.name}" failed; your reply was kept.`
                                    )
                                  })
                                ),
                                Effect.as(null)
                              )
                            )
                          )
                        }
                        return runOne
                      }),
                      { concurrency: "unbounded" }
                    )

                    let anyPassed = false
                    for (const res of results) {
                      if (res === null) continue
                      completed.set(res.stageId, res)
                      const planned = plan.byId[res.stageId]
                      if (
                        position === "upstream" &&
                        res.handoff.pass === true &&
                        planned?.stage.allowPass === true &&
                        !passedHere
                      ) {
                        anyPassed = true
                      }
                    }

                    accumulatedSteps = [
                      ...accumulatedSteps,
                      ...wave.flatMap((s) => perStageSteps.get(s.stage.id) ?? [])
                    ]
                    yield* Effect.promise(saveTurn)
                    void Queue.offerUnsafe(queue, { steps: accumulatedSteps, stages: snapshotLiveStages() })

                    if (anyPassed) {
                      turnPassed = true
                      yield* cancelBeforeReplyBackgrounds()
                      void Queue.offerUnsafe(queue, { silent: true })
                    } else {
                      yield* launchReadyBackgroundStages()
                    }
                  }).pipe(
                    Effect.onExit((exit) =>
                      Exit.isFailure(exit)
                        ? Queue.failCause(queue, exit.cause).pipe(Effect.asVoid)
                        : Queue.end(queue).pipe(Effect.asVoid)
                    ),
                    Effect.catchCause(() => Effect.void)
                  )
                )

                return Stream.fromQueue(queue)
              })
            )

          /** Builds the Reply stage stream (0-tool plain with prefill OR agentic with tools). */
          const buildReplyStageStream = (): Stream.Stream<GenerationChunk, GenerationFailed> =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (turnPassed) return Stream.empty
                const sources = yield* sourcesOf(plan.reply)
                yield* pinRun(replyStage)
                const replyAssetsManifest = replyToolsResolved.hasVisualTools
                  ? yield* buildStoryAssetsManifest(reader, {
                      userId,
                      chatId,
                      forkId,
                      leafSlotId: parent,
                      versionId,
                      rolloutId
                    })
                  : ""
                const replyImageModels = replyToolsResolved.availableImageModels ?? []
                const replyOfferedTools = replyHasTools
                  ? yield* offeredFor(replyToolsResolved.tools, {
                      reader,
                      userId,
                      chatId,
                      forkId: forkId ?? null,
                      leafSlotId: baseGen.leafSlotId as SlotId | null,
                      contract: replyContract,
                      kind: chat.kind,
                      execution,
                      ...(replyToolsResolved.subagentModelPicks
                        ? { subagentModelPicks: replyToolsResolved.subagentModelPicks }
                        : {}),
                      availableImageModels: replyImageModels
                    })
                  : []
                const replyMarkerSkills =
                  replyToolsResolved.mcpServers.length > 0
                    ? skillMarkerInput(
                        execution,
                        chat.kind,
                        yield* offerableTools({ reader, userId }, replyOfferedTools)
                      )
                    : undefined

                const replyContinuity = stageContinuityOf(replyStage)
                const replyThinkingOverride = stageThinkingOverrideOf(replyStage)
                const replyPendingHandoffs = replyContinuity === "persistent" ? stageBriefs(plan.reply, sources) : []
                const volatileReplyHandoffs =
                  replyContinuity === "persistent" ? undefined : buildIncomingHandoffs(plan.reply, sources)

                const writerPartialBatch = yield* stagePartialBatch(replyStage)
                let writerTold: JavaScriptPrompt = replyHasTools
                  ? javaScriptAssembly(runningJavaScript.get(replyStage.id))
                  : {}
                const writerAssembly = (): StageAssembly => ({
                  partialBatch: writerPartialBatch,
                  includeVersionState: true,
                  workflowKey,
                  ...(replyPresetChoice ? { preset: toPresetArg(replyPresetChoice) } : {}),
                  ...(admittedLore ? { decisions: admittedLore } : {}),
                  agent: {
                    ...replyInstructions(
                      replyOfferedTools.map((t) => t.id),
                      writerTold
                    ),
                    speakerCardOnly: state.cardsRotation === true,
                    stageId: replyStage.id,
                    stageName: replyStage.name,
                    stageKind: "reply",
                    stagePosition: "reply",
                    stageContinuity: replyContinuity,
                    ...(replyThinkingOverride.mode !== undefined
                      ? {
                          stageThinkingMode: replyThinkingOverride.mode,
                          stageThinkingLastN: replyThinkingOverride.lastN!
                        }
                      : {}),
                    ...(replyPendingHandoffs.length > 0 ? { pendingReminders: replyPendingHandoffs } : {}),
                    allowPrefill: !replyHasTools,
                    splitPhase: "write",
                    ...(effectiveDoc.working_budget !== undefined
                      ? { workingBudget: effectiveDoc.working_budget }
                      : {}),
                    ...(replyStage.sendNudge?.trim() ? { sendNudge: replyStage.sendNudge.trim() } : {}),
                    ...(volatileReplyHandoffs ? { stageHandoffs: volatileReplyHandoffs } : {}),
                    ...(replyToolsResolved.hasRefTools && referenceManifest ? { referenceManifest } : {}),
                    ...(replyAssetsManifest ? { assetsManifest: replyAssetsManifest } : {}),
                    ...(replyMarkerSkills ? { skills: replyMarkerSkills } : {}),
                    ...writerTold
                  }
                })
                const assembleWriter = () =>
                  reader
                    .AssembleContext({
                      noteAgent: WRITER_AGENT,
                      userId,
                      chatId,
                      slotId,
                      versionId,
                      forkId,
                      now: assemblyNow,
                      timeZone: "UTC",
                      frozen: null,
                      model: effectiveMainModel,
                      ...writerAssembly()
                    })
                    .pipe(
                      Effect.catchTag("AssemblyFailed", (error) =>
                        Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                      ),
                      Effect.catchTag("NotFound", () =>
                        Effect.fail(
                          new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                        )
                      ),
                      Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                    )

                const writerAssembled = yield* assembleWriter()
                let writerGen = JSON.parse(writerAssembled.generation) as Generation
                const writerSnapshot = JSON.parse(writerAssembled.snapshot) as ContinuousSnapshot
                const writerModel = writerGen.model
                if (writerModel === null) {
                  return yield* new GenerationFailed({
                    class: "no_model",
                    message: "No model is chosen: bind one to this chat, or choose a default model."
                  })
                }

                let innerStream: Stream.Stream<GenerationChunk, GenerationFailed>
                if (!replyHasTools) {
                  yield* recordRun(replyStage, writerSnapshot, replyPendingHandoffs)
                  const writerOutput = outputStrategy.create({
                    prefix: writerModel.prefill === "tool_schema" ? writerGen.request.prefill : null,
                    request,
                    generation: writerGen,
                    rolloutId
                  })
                  const rawReply = plainStrategy.run({
                    purpose: profile.purpose,
                    request,
                    generation: writerGen,
                    rolloutId,
                    output: writerOutput,
                    providers,
                    splitPhase: "write",
                    stageMeta: {
                      stageId: replyStage.id,
                      stageName: replyStage.name,
                      stageKind: "reply",
                      phase: "write",
                      after: plan.reply.effectiveAfter
                    },
                    resolveImages: resolveImagesFor(writerModel)
                  })
                  innerStream = parsed(request, writerGen, emptyAfterPrefill(request, writerGen, false, rawReply))
                } else {
                  const writeLoading = yield* planToolLoading(
                    { execution, reader, userId },
                    {
                      kind: chat.kind,
                      tools: replyOfferedTools,
                      model: writerModel,
                      skills: replyToolsResolved.mcpServers.map((e) => mcpSkillOf(e.connection, true)),
                      ...(replyToolsResolved.mcpServers.length
                        ? { loading: mcpLoadingOverrides(replyToolsResolved.mcpServers, true) }
                        : {}),
                      cards: []
                    }
                  )
                  const writeDirect: ReadonlyArray<FrozenTool> = [
                    ...frozenOffer(writeLoading.offer.tools, writeLoading.offer.deferred, frozenTool),
                    ...replyContractTools,
                    ...(writeLoading.offer.deferred.size && loadingWireFor(execution, writerModel)?.dispatcher
                      ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                      : [])
                  ]
                  const { run: writeScripts, offer: writeOffer } = yield* freezeStage(replyStage, {
                    offered: writeDirect,
                    tools: writeLoading.offer.tools,
                    cardSkills: writeLoading.cardSkills,
                    model: writerModel,
                    noteAgent: writerGen.noteAgent,
                    mcpServers: replyToolsResolved.mcpServers
                  })
                  // The Reply as it's sent, on what the plan made of its JavaScript.
                  const sentWriter = yield* finalPrompt(writerTold, writeScripts.javaScript, writerGen, (final) => {
                    writerTold = final
                    return Effect.map(assembleWriter(), withGeneration)
                  })
                  if (sentWriter) writerGen = sentWriter.generation
                  const sentSnapshot = sentWriter
                    ? (JSON.parse(sentWriter.assembled.snapshot) as ContinuousSnapshot)
                    : writerSnapshot
                  yield* recordRun(replyStage, sentSnapshot, replyPendingHandoffs)
                  const writerSendNudge = sentSnapshot.sendNudge
                  const writerOutput = outputStrategy.create({
                    prefix: null,
                    request,
                    generation: writerGen,
                    rolloutId
                  })
                  const writeMcpIdSet = new Set(replyToolsResolved.mcpServers.map((s) => s.connection.id))
                  const replyLiveMcp = makeLiveStageMcpPolicy({
                    reader,
                    userId,
                    chatId,
                    slotId,
                    forkId,
                    stageId: replyStage.id,
                    initialMcpChoices: replyToolsResolved.mcpChoices
                  })
                  const rawReply = agentStrategy.run({
                    purpose: profile.purpose,
                    request,
                    generation: writerGen,
                    rolloutId,
                    output: writerOutput,
                    providers,
                    agent: {
                      plan: {
                        strategy: "agent",
                        tools: replyOfferedTools.map((t) => t.id),
                        contract: replyContract,
                        ...(replyNoReply ? { noReply: true } : {}),
                        ...(replySendPresence ? { sendPresence: replySendPresence } : {}),
                        turnCap: replyTurnCap
                      },
                      ...(writerSendNudge === undefined ? {} : { sendNudge: writerSendNudge }),
                      mode: "default",
                      ...writeScripts,
                      recentPrefix: sentSnapshot.lcm?.measure?.recentNow,
                      ...persistentStageOf(replyStage),
                      assembly: writerAssembly(),
                      ...carriedOn(replyStage.id),
                      allowsOutside: false,
                      ...writeOffer,
                      kind: chat.kind,
                      ...(loadingWireFor(execution, writerModel)
                        ? { loadingWire: loadingWireFor(execution, writerModel)! }
                        : {}),
                      ...(effectiveDoc.working_budget !== undefined
                        ? { workingBudget: effectiveDoc.working_budget }
                        : {}),
                      ...(replyToolsResolved.subagentModelPicks
                        ? { subagentModelPicks: replyToolsResolved.subagentModelPicks }
                        : {}),
                      storyHelperMcpIds: writeMcpIdSet,
                      storyMcpLive: {
                        choicesNow: replyLiveMcp.choicesNow,
                        workflowBindingsNow: replyLiveMcp.workflowBindingsNow
                      },
                      receiptScope: replyStage.id,
                      chatStateMutex,
                      ...(uncertainDirect ? { uncertainDirect } : {}),
                      reader,
                      writer,
                      media: makeMediaFor(rolloutId, replyImageModels),
                      ...(refusalJudge ? { refusalJudge } : {}),
                      permit: makePermit({
                        registries: execution,
                        reader,
                        writer,
                        userId,
                        chatId,
                        rolloutId,
                        story: replyLiveMcp
                      }),
                      ...agentCallbacks,
                      stageRun: {
                        role: "reply",
                        stage: {
                          stageId: replyStage.id,
                          stageName: replyStage.name,
                          stageKind: "reply",
                          phase: "write",
                          after: plan.reply.effectiveAfter
                        },
                        priorSteps: accumulatedSteps,
                        priorMessages: turnMessages(),
                        liveStages: (ownSteps) => {
                          setLiveStage({
                            id: replyStage.id,
                            name: replyStage.name,
                            kind: "reply",
                            position: "reply",
                            status: "running",
                            stepCount: ownSteps.length,
                            ...(plan.reply.effectiveAfter.length > 0 ? { after: [...plan.reply.effectiveAfter] } : {}),
                            hasContext: true
                          })
                          return snapshotLiveStages()
                        },
                        onDone: (res) => {
                          const part = sliceTranscriptStages(res.messages).find((s) => s.stageId === replyStage.id)
                          if (part) stageParts.set(part.stageId, part)
                          accumulatedSteps = [...res.steps]
                        }
                      }
                    },
                    resolveImages: resolveImagesFor(writerModel)
                  })
                  innerStream = parsed(request, writerGen, emptyAfterPrefill(request, writerGen, true, rawReply))
                }

                setLiveStage({
                  id: replyStage.id,
                  name: replyStage.name,
                  kind: "reply",
                  position: "reply",
                  status: "running",
                  stepCount: 0,
                  ...(plan.reply.effectiveAfter.length > 0 ? { after: [...plan.reply.effectiveAfter] } : {}),
                  hasContext: true
                })

                return Stream.succeed<GenerationChunk>({
                  steps: accumulatedSteps,
                  stages: snapshotLiveStages()
                }).pipe(
                  Stream.concat(innerStream),
                  Stream.tap((chunk) => Effect.sync(() => tracker.onChunk(chunk))),
                  Stream.concat(
                    Stream.suspend(() => {
                      const replyStepCount = accumulatedSteps.filter((st) => st.stage?.id === replyStage.id).length
                      setLiveStage({
                        id: replyStage.id,
                        name: replyStage.name,
                        kind: "reply",
                        position: "reply",
                        status: "done",
                        stepCount: replyStepCount,
                        ...(plan.reply.effectiveAfter.length > 0 ? { after: [...plan.reply.effectiveAfter] } : {}),
                        hasContext: true
                      })
                      return Stream.succeed<GenerationChunk>({
                        steps: accumulatedSteps,
                        stages: snapshotLiveStages()
                      })
                    })
                  ),
                  Stream.onExit((exit) =>
                    Effect.gen(function* () {
                      if (Exit.isFailure(exit) || tracker.passed() || tracker.text().trim() === "") {
                        if (tracker.passed()) turnPassed = true
                        yield* cancelBeforeReplyBackgrounds()
                        return
                      }
                      replyCompleted = true
                      yield* launchReadyBackgroundStages()
                    })
                  )
                )
              })
            )

          // Assemble the complete DAG stream!
          if (request.splitSwipe) {
            const sw = request.splitSwipe
            const initStream = Stream.fromIterable<GenerationChunk>([
              { agentic: true },
              ...(accumulatedSteps.length > 0 || liveStages.size > 0
                ? [{ steps: accumulatedSteps, stages: snapshotLiveStages() }]
                : [])
            ])
            if (sw.mode === "resume") {
              const kept = new Set(sw.keptStageIds ?? [])
              const replied = kept.has(replyStage.id)
              replyCompleted = replied
              let stream: Stream.Stream<GenerationChunk, GenerationFailed> = initStream.pipe(
                Stream.concat(Stream.fromEffect(launchReadyBackgroundStages()).pipe(Stream.drain))
              )
              const rest = (waves: ReadonlyArray<ReadonlyArray<PlannedStage>>, position: "upstream" | "downstream") => {
                for (const wave of waves) {
                  const left = wave.filter((s) => !kept.has(s.stage.id))
                  if (left.length > 0) stream = stream.pipe(Stream.concat(runBlockingWaveStream(left, position)))
                }
              }
              if (!replied) {
                rest(plan.upstreamWaves, "upstream")
                stream = stream.pipe(Stream.concat(buildReplyStageStream()))
              }
              rest(plan.downstreamWaves, "downstream")
              return stream.pipe(Stream.onExit(() => (!replyCompleted ? cancelBeforeReplyBackgrounds() : Effect.void)))
            }
            if (sw.mode === "rerun_stage") {
              replyCompleted = true
              const targetStage =
                (sw.targetStageId ? plan.byId[sw.targetStageId] : undefined) ?? plan.downstreamWaves[0]?.[0]
              if (!targetStage) return initStream
              const rerunBlockingIds = new Set<string>([targetStage.stage.id])
              for (const wave of plan.downstreamWaves) {
                for (const s of wave) {
                  if (dependsOnStage(plan, s.stage.id, targetStage.stage.id)) rerunBlockingIds.add(s.stage.id)
                }
              }
              for (const bg of plan.backgroundStages) {
                if (!dependsOnStage(plan, bg.stage.id, targetStage.stage.id)) launchedBackground.add(bg.stage.id)
              }
              let stream: Stream.Stream<GenerationChunk, GenerationFailed> = initStream
              for (const wave of plan.downstreamWaves) {
                const subWave = wave.filter((s) => rerunBlockingIds.has(s.stage.id))
                if (subWave.length > 0) {
                  stream = stream.pipe(Stream.concat(runBlockingWaveStream(subWave, "downstream")))
                }
              }
              return stream
            }
            if (sw.mode === "rerun_upstream") {
              const keptSet = new Set(sw.keptStageIds ?? [...completed.keys()])
              for (const bg of plan.backgroundStages) {
                if (
                  bg.startsBeforeReply &&
                  bg.stage.id !== sw.targetStageId &&
                  !dependsOnStage(plan, bg.stage.id, sw.targetStageId ?? "") &&
                  bg.effectiveAfter.every((dep) => keptSet.has(dep))
                ) {
                  launchedBackground.add(bg.stage.id)
                }
              }
              let stream: Stream.Stream<GenerationChunk, GenerationFailed> = initStream.pipe(
                Stream.concat(Stream.fromEffect(launchReadyBackgroundStages()).pipe(Stream.drain))
              )
              for (const wave of plan.upstreamWaves) {
                const subWave = wave.filter((s) => !keptSet.has(s.stage.id))
                if (subWave.length > 0) {
                  stream = stream.pipe(Stream.concat(runBlockingWaveStream(subWave, "upstream")))
                }
              }
              stream = stream.pipe(Stream.concat(buildReplyStageStream()))
              for (const wave of plan.downstreamWaves) {
                stream = stream.pipe(Stream.concat(runBlockingWaveStream(wave, "downstream")))
              }
              return stream.pipe(Stream.onExit(() => (!replyCompleted ? cancelBeforeReplyBackgrounds() : Effect.void)))
            }
            // rewrite_keep_upstream: keep upstream stages (and independent pre-reply backgrounds), re-run Reply + downstream waves + post-reply backgrounds!
            for (const bg of plan.backgroundStages) {
              if (bg.startsBeforeReply) launchedBackground.add(bg.stage.id)
            }
            let stream: Stream.Stream<GenerationChunk, GenerationFailed> = initStream.pipe(
              Stream.concat(buildReplyStageStream())
            )
            for (const wave of plan.downstreamWaves) {
              stream = stream.pipe(Stream.concat(runBlockingWaveStream(wave, "downstream")))
            }
            return stream.pipe(Stream.onExit(() => (!replyCompleted ? cancelBeforeReplyBackgrounds() : Effect.void)))
          }

          // Fresh multi-stage DAG run:
          // 1. Launch any background stages with empty `after: []` inside the stream so a top-level
          //    Stream.onExit guarantees cancellation if ANY upstream stage or Reply assembly fails/aborts!
          let dagStream: Stream.Stream<GenerationChunk, GenerationFailed> = Stream.fromEffect(
            launchReadyBackgroundStages()
          ).pipe(Stream.drain)

          // 2. Upstream waves (sequentially wave-by-wave; parallel within each wave).
          for (const wave of plan.upstreamWaves) {
            dagStream = dagStream.pipe(Stream.concat(runBlockingWaveStream(wave, "upstream")))
          }

          // 3. Reply stage (triggers post-reply background stages on success, cancels pre-reply backgrounds on failure/pass).
          dagStream = dagStream.pipe(Stream.concat(buildReplyStageStream()))

          // 4. Blocking downstream waves (sequentially wave-by-wave; parallel within each wave).
          for (const wave of plan.downstreamWaves) {
            dagStream = dagStream.pipe(Stream.concat(runBlockingWaveStream(wave, "downstream")))
          }

          return dagStream.pipe(Stream.onExit(() => (!replyCompleted ? cancelBeforeReplyBackgrounds() : Effect.void)))
        })
      )

    return Option.some({ kind: "provider" as const, generate, requiresModel: true })
  })
)
