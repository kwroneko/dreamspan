import { ProviderRegistry } from "../providers/registry.ts"
import { CALL_TOOL, dispatcherDefinition } from "../agent/dispatcher.ts"
import { serverStoryAt, storyReadStamp } from "../agent/continuity.ts"
import { loadingWireFor } from "../agent/loadingPlan.ts"
import { loadedSet } from "../agent/toolLoading.ts"
import {
  changedStageJavaScript,
  javaScriptAvailable,
  refusedStageChoice,
  replannedJavaScript,
  resumedJavaScript,
  type RunJavaScript,
  runWire,
  savedStageJavaScript,
  type StageJavaScript
} from "../agent/javaScript.ts"
import { stageRecord, withRunJs } from "../agent/javascript/frozenTools.ts"
import { countedOffer } from "../agent/javascript/liveRun.ts"
import { AppConfig } from "../config.ts"
import { isDeepStrictEqual } from "node:util"
import { outsideEffect } from "../agent/effects.ts"
import { ScratchActors, type ScratchOwner } from "../agent/javascript/scratchActors.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
type RetryModel = { readonly connection: ConnectionId; readonly model: ModelId }
import type { AssembledRequest, ContextSnapshot, ModelInput } from "../assembler/types.ts"
import type { ContextBudget } from "@dreamspan/shared/inspectorApi.ts"
// The agent RPCs (@dreamspan/shared/agentApi.ts). Storage checks the version or chat is the caller's.
import { REPLACEABLE_CARD_FIELDS } from "@dreamspan/shared/docs/note.ts"
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import { type ChatState, foldState, permissionKey } from "@dreamspan/shared/state.ts"
import { ACTIVITY_PAGE, NotResumable, type StepEdit } from "@dreamspan/shared/agent.ts"
import { type AgentApi } from "@dreamspan/shared/agentApi.ts"
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { ChatId, EntityId, ForkId, StoryAt, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { GenerationUnavailable } from "@dreamspan/shared/chatApi.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect, Option } from "effect"
import {
  danglingCalls,
  planResume,
  planStepResume,
  type ResumePlan,
  StepNotResumable,
  withoutThinking
} from "../agent/resume.ts"
import {
  backgroundCheckpoint,
  joinStages,
  keptStageSteps,
  matchesStageGraph,
  planStagedResume,
  stagedStep,
  stageFinished,
  type ResumedStage
} from "../agent/stageResume.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import { planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import { attachedMediaIdsIn, FINISH_STAGE, scopedToolCallId, sliceTranscriptStages } from "../agent/workflowEngine.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { DUPLICATE_CALL, registerCalls } from "../agent/callIdentity.ts"
import { countSteps } from "../agent/steps.ts"
import { notesAt } from "../agent/tools/notes.ts"
import { STORY_REF_TOOLS } from "../agent/tools/storyFiles.ts"
import {
  type FrozenTool,
  frozenTool,
  noReplyDefinition,
  sendMessageDefinition,
  severalMessageDefinition
} from "../agent/tools.ts"
import { offeredByGrants } from "../agent/approvals.ts"
import { planTurn } from "../agent/modes.ts"
import { ChatHub } from "../chat/ChatHub.ts"
import { SidecarRunner } from "../chat/SidecarRunner.ts"
import { Generations } from "../chat/Generations.ts"
import { finalJavaScript, javaScriptAssembly } from "../assembler/javaScriptPrompt.ts"
import { shownModel } from "../chat/shownModel.ts"
import { Generator } from "../chat/Generator.ts"
import { Reader, Writer } from "../db/Database.ts"
import { ExecutionRegistry, toolForKind } from "../execution.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { internal } from "./internal.ts"
import { mayUse, stopSubagent, typesFor } from "../agent/subagents.ts"
import { checkTypeEdit, subagentToolCatalog as toolCatalog } from "../agent/subagentTypeEdits.ts"
import { SubagentSettingsRejected, type SubagentTypeEdit } from "@dreamspan/shared/subagents.ts"

/** What a resume needs of the stopped run's frozen snapshot. */
interface Frozen {
  readonly storyAt?: StoryAt
  readonly storyStamp?: string | null
  readonly inputs?: { readonly model?: { readonly prefill?: string } | null }
  readonly continuity?: { readonly historical?: number }
  readonly agent?: {
    readonly tools?: ReadonlyArray<FrozenTool>
    readonly contract?: string
    readonly javaScript?: unknown
  }
  /** The stages of a turn that ran several. */
  readonly workflow?: {
    readonly key?: string
    readonly stages?: ReadonlyArray<ResumedStage>
    readonly javaScript?: StageJavaScript
  }
}

/**
 * The stopped run's frozen request, rebuilt for the model the chat uses now (spec/AGENTIC.md
 * §12.3): the same messages and transcript, so the model is still sent what the run had
 * written, with the new model's own parameters and cache layout. The previous turn's carried
 * cache checkpoints index the old model's wire, so they go.
 */
const forModel = (
  snapshot: ContextSnapshot,
  now: { readonly model: ModelInput; readonly samplers: AssembledRequest["samplers"]; readonly budget?: ContextBudget }
): ContextSnapshot => {
  const continuity = (snapshot as { readonly continuity?: Record<string, unknown> }).continuity
  return {
    ...snapshot,
    inputs: { ...snapshot.inputs, model: now.model },
    request: { ...snapshot.request, samplers: now.samplers },
    ...(now.budget ? { contextBudget: now.budget } : {}),
    ...(continuity
      ? {
          continuity: {
            ...continuity,
            parent: undefined,
            breakpoints: [],
            reason:
              "The model changed. If its tool list changes, the next request reads the chat again once at full input cost."
          }
        }
      : {})
  } as ContextSnapshot
}

const agentVersionResumer = Effect.gen(function* () {
  const config = yield* AppConfig
  const scratch = yield* ScratchActors
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const generations = yield* Generations
  const sidecarRunner = Option.getOrUndefined(yield* Effect.serviceOption(SidecarRunner))
  const generator = yield* Generator
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry)
  const execution = yield* ExecutionRegistry
  const requiresSignedToolThinking = (model: ModelInput | null) =>
    !!model &&
    Option.isSome(providerRegistry) &&
    providerRegistry.value.thinkingBindings
      .list()
      .find((b) => b.appliesTo({ kind: model.kind, api: model.api, model: model.key }))
      ?.deferHiddenThinking?.(model.key) === true
  /**
   * The tools the chat offers now (spec/AGENTIC.md §12.4), or undefined when that's what the run
   * froze. Only a change of the chat's settings since the run counts: the planner sees the state
   * before the reply (as the run did) and the state now, and what it adds or removes between the
   * two is added to or removed from the frozen offer. A planner or tool replaced since then
   * (code, not the user's settings) leaves the run's offer as it was. A tool kept keeps its frozen
   * definition; the output contract's tool stays.
   */
  const toolsNow = (at: {
    readonly userId: UserId
    readonly chatId: ChatId
    readonly then: ChatState
    readonly now: ChatState
    readonly frozen: ReadonlyArray<FrozenTool>
  }) =>
    Effect.gen(function* () {
      const chat = yield* reader.GetChat({ userId: at.userId, chatId: at.chatId })
      const profile = execution.chatKinds.get(chat.kind)
      if (!profile) return undefined
      const before = planTurn(execution.orchestrationModes, at.then, chat.kind, profile.planner)
      const after = planTurn(execution.orchestrationModes, at.now, chat.kind, profile.planner)
      if ("unavailable" in before || "unavailable" in after) return undefined
      const removed = new Set(before.plan.tools.filter((id) => !after.plan.tools.includes(id)))
      const candidates = after.plan.tools.flatMap((id) => {
        if (before.plan.tools.includes(id) || at.frozen.some((t) => t.name === id)) return []
        if ((STORY_REF_TOOLS as ReadonlyArray<string>).includes(id) && !at.now.storyReferenceFolder) return []
        const tool = toolForKind(execution, chat.kind, id)
        return tool && (profile.allowsOutside || !outsideEffect(tool.effect)) ? [tool] : []
      })
      // A tool new to the run is offered only as a new run would offer it; one the run was offered
      // stays even if its capability was turned off, and is refused when called, as it is mid-run
      // (spec/WORKSHOP.md §3.4), so the model is told why.
      const { tools: added } = yield* offeredByGrants(
        { registries: execution, reader, userId: at.userId, chatId: at.chatId },
        candidates
      )
      const contract = new Set([sendMessageDefinition.name, severalMessageDefinition.name, noReplyDefinition.name])
      const kept = at.frozen.filter((t) => !contract.has(t.name) && !removed.has(t.name))
      const now = [...kept, ...added.map(frozenTool), ...at.frozen.filter((t) => contract.has(t.name))]
      return isDeepStrictEqual(
        now.map((t) => t.name),
        at.frozen.map((t) => t.name)
      )
        ? undefined
        : now
    })
  /**
   * Carries on a stopped turn of several stages (spec/PERSISTENT-AGENTS.md): finished stages keep
   * their results, each unfinished one goes on from its own steps, and those not reached run.
   * Each request is built from the chat as it is now, since every stage has its own.
   */
  const resumeStages = (at: {
    readonly userId: UserId
    readonly versionId: VersionId
    readonly forkId: ForkId | null
    readonly expectedRowVersion: number
    readonly frozen: Frozen
    readonly completed: boolean
    readonly restarted: boolean
    readonly step?: number | undefined
    readonly edit?: StepEdit | undefined
    readonly stageId?: string | undefined
    readonly model?: RetryModel | undefined
  }) =>
    Effect.gen(function* () {
      const { userId, versionId, forkId, frozen } = at
      const material = yield* reader.SplitSwipeMaterial({ userId, versionId })
      const source = yield* reader.GetVersion({ userId, versionId })
      const { chatId } = material
      const slotId = source.slotId
      const stages = frozen.workflow?.stages ?? []
      const refuse = (message: string) => Effect.fail(new NotResumable({ versionId, message }))
      const slot = yield* reader.GetSlot({ userId, slotId, forkId })
      const state = foldState(
        yield* reader.StateEventsAt({
          userId,
          chatId,
          slotId: slot.entry.parentSlotId,
          forkId
        })
      )
      const binding = state.workflowBinding
      const current = yield* reader
        .ReadStoryWorkflow({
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
        .pipe(Effect.catchTag("NotFound", () => refuse("Restore this reply’s workflow before resuming.")))
      if (current.workflowKey !== frozen.workflow?.key || !matchesStageGraph(stages, current.doc))
        return yield* refuse("The workflow or its stages changed. Restore the original workflow before resuming.")
      const graph = planWorkflowStages(current.doc)
      const tools = frozen.agent?.tools ?? []
      const sidecars = material.sidecars ?? []
      if (
        sidecarRunner?.liveIn(chatId).some((s) => s.versionId === versionId) ||
        sidecars.some((s) => s.status === "running" || s.status === "created")
      )
        return yield* refuse("A background stage is still running. Wait for it to finish or stop it first.")
      if (
        sidecars.some(
          (s) =>
            (s.workflowKey && s.workflowKey !== current.workflowKey) ||
            !graph.backgroundStages.some((bg) => bg.stage.id === s.stageId)
        )
      )
        return yield* refuse("A background run belongs to a different workflow. Restore its workflow before resuming.")
      const raw = yield* Effect.try({
        try: () => JSON.parse(material.transcript ?? "[]") as Array<AgentMessage>,
        catch: () => new NotResumable({ versionId, message: "The saved workflow transcript could not be read." })
      })
      if (!Array.isArray(raw)) return yield* refuse("The saved workflow transcript is incomplete.")
      const segments = sliceTranscriptStages(raw)
      if (raw.length && !segments.length)
        return yield* refuse("The saved transcript does not identify which stage made each call.")
      if (
        segments.some(
          (seg, i) =>
            !stages.some((s) => s.id === seg.stageId && s.kind === seg.kind && s.blocking) ||
            segments.findIndex((other) => other.stageId === seg.stageId) !== i ||
            !registerCalls(new Set(), seg.messages)
        )
      )
        return yield* refuse("The saved stages or tool calls are ambiguous. This reply cannot be resumed safely.")
      const sent = material.sentContext ? (JSON.parse(material.sentContext) as Record<string, unknown>) : {}
      const sentStages = (sent.stages ?? {}) as Readonly<Record<string, Record<string, unknown>>>
      const stageJavaScript = savedStageJavaScript(frozen.workflow?.javaScript, sent)
      // Each stage's own `run_js` names its steps and checks an edit; `tools` stays without any.
      const toolsOf = (id: string) => withRunJs(tools, stageRecord(stageJavaScript, id))
      const chosen =
        at.step === undefined
          ? undefined
          : stagedStep({
              transcript: material.transcript,
              tools: toolsOf,
              versionId,
              stageId: at.stageId,
              step: at.step,
              edit: at.edit,
              newCallId: uuidv7(),
              signed: true
            })
      if (chosen instanceof StepNotResumable) return yield* refuse(chosen.message)
      if (chosen && sidecars.length)
        return yield* refuse("Background stages have already run. Resume the whole turn or run a stage again.")
      const plan = planStagedResume({
        transcript: material.transcript,
        stages,
        content: source.content,
        sent: [...Object.keys(sentStages), ...sidecars.map((s) => s.stageId)],
        completed: at.completed,
        chosen
      })
      if (
        chosen &&
        graph.upstreamWaves.flat().some((s) => s.stage.id === chosen.stageId) &&
        (plan.replied || Object.hasOwn(sentStages, graph.reply.stage.id))
      )
        return yield* refuse("The Writer already used this stage. Run the stage again to replace its work.")
      if (at.completed && !chosen && !plan.replied)
        return yield* refuse("There is no written reply to restore for the remaining stages.")
      const model =
        at.model ??
        (yield* shownModel(reader, { userId, chatId, slotId, forkId })) ??
        (material.connectionId && material.modelId
          ? { connection: material.connectionId, model: material.modelId }
          : undefined)
      if (!model)
        return yield* new NotResumable({
          versionId,
          message: "No model is chosen for this chat. Choose one, then resume."
        })
      const reply = stages.find((s) => s.kind === "reply")?.id
      const hidden =
        reply !== undefined &&
        plan.unfinished[reply] !== undefined &&
        (yield* reader.GetThinkingHidden({ userId, versionId, forkId })).includes("reasoning")
      const unfinished =
        hidden && reply !== undefined
          ? {
              ...plan.unfinished,
              [reply]: withoutThinking(
                plan.unfinished[reply]!,
                0,
                requiresSignedToolThinking((frozen as unknown as ContextSnapshot).inputs.model)
              )
            }
          : plan.unfinished
      const keptSidecars = sidecars.filter((s) => s.selected)
      const keptBackground = new Set(keptSidecars.map((s) => s.stageId))
      // Attempts are oldest first. A failed manual rerun never replaces a completed result.
      const pending = new Map(sidecars.filter((s) => !keptBackground.has(s.stageId)).map((s) => [s.stageId, s]))
      // Decide from the latest attempt before excluding rejected results. Falling back to an
      // older checkpoint could repeat its tools. Don't auto-launch these stages on a sibling's resume.
      const staleBackground: string[] = []
      for (const [id, attempt] of pending) {
        if (attempt.status !== "discarded") continue
        staleBackground.push(id)
        pending.delete(id)
      }
      if (pending.size && !sidecarRunner) return yield* refuse("Background stages are unavailable on this server.")
      const backgrounds: Array<{
        stageId: string
        sourceId: string
        rolloutId: string
        transcript: ReadonlyArray<AgentMessage>
        javaScript?: unknown
        restarted?: boolean
      }> = []
      const checkCalls = (id: string, messages: ReadonlyArray<AgentMessage>, child?: string) =>
        Effect.gen(function* () {
          if (danglingCalls(messages).length === 0) return
          // A script left open gets its receipt here, or may start once more if it had done nothing.
          const run = child ?? material.rolloutId
          const { restartable } = yield* writer.ReconcileRolloutScripts({ userId, rolloutId: run })
          const mayStart = new Set(restartable.map((script) => script.receiptId))
          for (const call of danglingCalls(messages)) {
            if (call.name === FINISH_STAGE || call.name === "send_message" || call.name === "no_reply") continue
            const toolCallId = child ? call.id : scopedToolCallId(id, call.id)
            if (mayStart.has(toolCallId)) continue
            const receipt = yield* reader.RolloutToolReceipt({ userId, rolloutId: run, toolCallId })
            if (!receipt)
              return yield* refuse(
                `Stage “${id}” stopped during “${call.name}”. Its result is unknown. Check the action before running the stage again.`
              )
          }
        })
      // A stage goes on as it was frozen, or not at all, before a new version is made for it. One a
      // rerun never got to plan is a new run: the generator plans it, and only its own choice is known here.
      const scripts = yield* javaScriptAvailable(config)
      const checkJavaScript = (id: string, own: unknown, started: boolean) => {
        const stage = graph.byId[id]?.stage
        const planned =
          own === null
            ? stage && refusedStageChoice(stage, scripts)
            : resumedJavaScript(own, scripts, { _tag: "Stage", started })
        return planned?._tag === "Refused"
          ? refuse(`Stage “${graph.byId[id]?.stage.name ?? id}”: ${planned.message}`)
          : Effect.void
      }
      for (const [id, messages] of Object.entries(unfinished)) yield* checkCalls(id, messages)
      for (const sc of pending.values()) {
        const deps = graph.byId[sc.stageId]?.effectiveAfter ?? []
        if (deps.some((dep) => graph.backgroundStages.some((bg) => bg.stage.id === dep) && !keptBackground.has(dep)))
          return yield* refuse(`Stage “${sc.stageName}” is missing a completed background dependency.`)
        const transcript = backgroundCheckpoint(sc.transcript, sc.stageId)
        if (transcript instanceof StepNotResumable) return yield* refuse(transcript.message)
        yield* checkCalls(sc.stageId, transcript, sc.rolloutId)
        const javaScript =
          sc.javaScript === undefined
            ? stageJavaScript?.[sc.stageId]
            : sc.javaScript === null
              ? undefined
              : (JSON.parse(sc.javaScript) as unknown)
        // One that had finished only has its end recorded: nothing more is sent.
        if (!stageFinished(transcript)) yield* checkJavaScript(sc.stageId, javaScript, transcript.length > 0)
        backgrounds.push({
          stageId: sc.stageId,
          sourceId: sc.rolloutId,
          rolloutId: uuidv7(),
          transcript,
          ...(javaScript === undefined ? {} : { javaScript }),
          ...(sc.status === "interrupted" ? { restarted: true } : {})
        })
      }
      // A background stage's latest attempt can differ from the turn. Saved with the new version, so
      // that stopping it again before the stage starts doesn't lose it.
      const ownJavaScript = changedStageJavaScript(
        stageJavaScript,
        new Map(backgrounds.flatMap((b) => (b.javaScript ? [[b.stageId, b.javaScript as RunJavaScript]] : [])))
      )
      const sentJavaScript = { ...(sent.javaScript as StageJavaScript | undefined), ...ownJavaScript }
      const newJavaScript = savedStageJavaScript(frozen.workflow?.javaScript, { javaScript: sentJavaScript })
      const keptJavaScript = Object.keys(sentJavaScript).length > 0 ? { javaScript: sentJavaScript } : {}
      const carried = new Set([...keptSidecars.map((s) => s.rolloutId), ...backgrounds.map((b) => b.sourceId)])
      const left = sidecars.filter((s) => !carried.has(s.rolloutId))
      const messagesOf = (json: string | null) =>
        json === null ? [] : (JSON.parse(json) as ReadonlyArray<AgentMessage>)
      const droppedMedia = new Set(left.flatMap((s) => attachedMediaIdsIn(messagesOf(s.transcript))))
      const kept = new Set([
        ...plan.kept.map((s) => s.stageId),
        ...(plan.replied && reply !== undefined ? [reply] : [])
      ])
      for (const { id, blocking } of stages)
        if (blocking && !kept.has(id))
          yield* checkJavaScript(id, stageJavaScript?.[id], (unfinished[id]?.length ?? 0) > 0)
      if (plan.replied && graph.upstreamWaves.flat().some((s) => !kept.has(s.stage.id)))
        return yield* refuse("An upstream stage has no reliable checkpoint for the written reply.")
      if (at.completed) {
        // A complete reply may have failed downstream work. Never start a missing stage from
        // scratch here: older turns could lose its checkpoint after committing an effect.
        const downstream = graph.downstreamWaves.flat()
        let hasUnfinishedStage = false
        for (const { stage } of downstream) {
          if (stage.id === chosen?.stageId) continue
          const saved = segments.some((s) => s.stageId === stage.id)
          const status = source.stages?.find((s) => s.id === stage.id)?.status
          const done = kept.has(stage.id)
          if (!saved || (status === "done" && !done) || (status === "failed" && done))
            return yield* refuse(`Stage “${stage.name}” has no reliable checkpoint. Resuming could repeat its actions.`)
          if (!done) hasUnfinishedStage = true
        }
        if (!chosen && !pending.size && !hasUnfinishedStage)
          return yield* refuse(
            staleBackground.length
              ? "The background inputs changed. Run the stage again."
              : "It finished. Run a stage again instead."
          )
      }
      // A restored ending may complete without sending a new request. Keep the request that
      // produced the call for the inspector, independently of whether the stage needs to run.
      const keepContext = new Set(kept)
      for (const [id, messages] of Object.entries(unfinished)) {
        const last = messages.findLast((m) => m.role === "assistant")
        if (
          last?.role === "assistant" &&
          last.content.some((p) => p.type === "toolCall" && [FINISH_STAGE, "send_message", "no_reply"].includes(p.name))
        )
          keepContext.add(id)
      }
      const keptSent = Object.fromEntries(Object.entries(sentStages).filter(([id]) => keepContext.has(id)))
      const order = (
        Array.isArray(sent.stageOrder) ? (sent.stageOrder as Array<string>) : Object.keys(sentStages)
      ).filter((id) => keptSent[id] !== undefined)
      const messages = joinStages(plan.kept)
      // A second interruption before dispatch must leave each unfinished part recoverable.
      const checkpoint = joinStages(
        segments.flatMap((s) => {
          const part = unfinished[s.stageId]
          return part ? [{ ...s, messages: part }] : kept.has(s.stageId) ? [s] : []
        })
      )
      const steps = keptStageSteps(plan.kept, toolsOf)
      const rolloutId = uuidv7()
      // What its scripts kept goes before anything can start again.
      for (const run of [material.rolloutId, ...sidecars.map((s) => s.rolloutId)])
        yield* scratch.endRun({ userId, rolloutId: run }, chosen ? "edited" : "resumed")
      const images = source.images?.filter((image) => !droppedMedia.has(image.mediaId))
      const added = yield* writer.PrepareSplitSwipe({
        userId,
        sourceVersionId: versionId,
        forkId,
        expectedRowVersion: at.expectedRowVersion,
        rolloutId,
        completed: false,
        ...(plan.replied ? { preservePresence: true } : {}),
        version: {
          speakerEntityId: source.speakerEntityId,
          writer: "model",
          content: plan.replied ? source.content : "",
          status: "generating",
          macroMode: "verbatim",
          origin: "resumed",
          sourceVersionId: source.id,
          ...(images ? { images } : {}),
          ...(source.direction ? { direction: source.direction } : {}),
          ...(plan.replied && source.reasoning ? { reasoning: source.reasoning } : {}),
          ...(plan.replied && source.replySections ? { replySections: source.replySections } : {})
        },
        model,
        prepTranscript: JSON.stringify(checkpoint),
        prepSteps: countSteps(checkpoint),
        keptSentContext: JSON.stringify(
          plan.replied || (reply !== undefined && keepContext.has(reply))
            ? { ...sent, stages: keptSent, stageOrder: order, ...keptJavaScript }
            : {
                ...(order[0] ? keptSent[order[0]] : {}),
                ...(order.length ? { stages: keptSent, stageOrder: order } : {}),
                ...keptJavaScript
              }
        ),
        dropCallIds: plan.cutCalls,
        dropOriginPrefixes: left.map((s) => `${s.rolloutId}:`),
        dropStageIds: [
          ...stages.filter((s) => !kept.has(s.id) && !keptBackground.has(s.id)).map((s) => (s.id === reply ? "" : s.id))
        ],
        keepSidecarRolloutIds: [...carried],
        resumed: {
          keptCalls: plan.keptCalls,
          reason: chosen ? "edit" : "resume",
          cut: plan.cut.length > 0 ? JSON.stringify(plan.cut) : null,
          attempts: sidecars.map((s) => s.rolloutId),
          backgrounds: backgrounds.map(({ sourceId, rolloutId, transcript }) => ({
            sourceId,
            rolloutId,
            transcript: JSON.stringify(transcript)
          }))
        }
      })
      hub.publish(chatId, { _tag: "State" })
      const { entry } = yield* reader.GetSlot({ userId, slotId, forkId: added.forkId })
      hub.publish(chatId, { _tag: "Slot", entry })
      yield* generations.start({
        userId,
        chatId: added.chatId,
        slotId,
        versionId: added.version.id,
        forkId: added.forkId,
        model,
        ...(plan.replied
          ? {
              ...(at.completed ? { replyOnly: true } : {}),
              initial: {
                text: source.content,
                reasoning: source.reasoning ?? "",
                ...(source.replySections ? { sections: source.replySections } : {})
              }
            }
          : {}),
        splitSwipe: {
          mode: "resume",
          rolloutId,
          workflow: {
            key: current.workflowKey,
            stages,
            ...(newJavaScript ? { javaScript: newJavaScript } : {})
          },
          backgrounds,
          staleBackground,
          keptStageIds: [...kept],
          keptMessages: messages,
          keptTools: tools,
          keptSteps: steps,
          keptBackground: keptSidecars.map((s) => ({
            rolloutId: added.sidecarRolloutIds[s.rolloutId]!,
            stageId: s.stageId,
            stageName: s.stageName,
            messages: messagesOf(s.transcript)
          })),
          unfinished,
          ...(at.restarted ? { restarted: true } : {})
        }
      })
      return entry
    })
  /**
   * A new version that carries on `versionId`'s run as `plan` keeps it (spec/AGENTIC.md §4.2):
   * written with its rollout in one transaction, then generated from the kept transcript.
   */
  return (
    versionId: VersionId,
    forkId: ForkId | null,
    expectedRowVersion: number,
    plan: (
      material: { readonly status: string; readonly transcript: string | null },
      frozen: Frozen,
      /** The model the run goes on with: the chat's now (spec/AGENTIC.md §12.3). */
      model: ModelInput,
      requiresSignedToolThinking: boolean,
      workshopRolloutId?: string
    ) => ResumePlan | StepNotResumable,
    reason: "resume" | "edit",
    options?: {
      readonly model?: RetryModel
      readonly direction?: string
      readonly saved?: boolean
      readonly step?: number
      readonly edit?: StepEdit | undefined
      readonly stageId?: string | undefined
    }
  ) =>
    Effect.gen(function* () {
      if (Option.isNone(generator))
        return yield* new GenerationUnavailable({ message: "This server has nothing to generate with." })
      const userId = (yield* CurrentUser).id
      const refuse = (message: string) => Effect.fail(new NotResumable({ versionId, message }))
      const material = yield* reader.RolloutMaterial({ userId, versionId })
      // A workshop beside a story reads its paired branch where it stands now (WORKSHOP-BRANCHES §2.2).
      const located = yield* reader.GetVersion({ userId, versionId })
      const storyAt = yield* serverStoryAt(
        reader,
        userId,
        (yield* reader.GetSlot({ userId, slotId: located.slotId, forkId })).chatId,
        forkId
      )
      if (!isDeepStrictEqual((JSON.parse(material.snapshot) as Frozen).storyAt, storyAt))
        return yield* refuse(
          "The story position changed. Return to the branch and message this reply read before resuming, or regenerate it to use the position shown now."
        )
      if ((JSON.parse(material.snapshot) as Frozen).storyStamp !== (yield* storyReadStamp(reader, userId, storyAt)))
        return yield* refuse(
          "The story changed since this reply read it. Regenerate it to read the story as it is now."
        )
      if (material.mode === null) return yield* refuse("It wasn't written with tools.")
      if (material.versionStatus === "generating" || material.status === "running")
        return yield* refuse("It's still being written.")
      const several = JSON.parse(material.snapshot) as Frozen
      if ((several.workflow?.stages?.length ?? 0) > 1) {
        if (options?.saved)
          return yield* refuse("Each stage had its own request. Resume without saved replay to rebuild those requests.")
        if (reason === "edit" && options?.step === undefined)
          return yield* refuse("Choose a step in the last blocking stage.")
        return yield* resumeStages({
          userId,
          versionId,
          forkId,
          expectedRowVersion,
          frozen: several,
          completed: material.status === "completed",
          restarted: material.status === "interrupted",
          step: options?.step,
          edit: options?.edit,
          stageId: options?.stageId,
          model: options?.model
        })
      }
      const source = yield* reader.GetVersion({ userId, versionId })
      const sourceSlot = yield* reader.GetSlot({ userId, slotId: source.slotId, forkId })
      const chatId = sourceSlot.chatId
      const chat = yield* reader.GetChat({ userId, chatId })
      const frozen = JSON.parse(material.snapshot) as ContextSnapshot
      const frozenAgent = (frozen as Frozen).agent
      const javaScript = resumedJavaScript(frozenAgent?.javaScript, yield* javaScriptAvailable(config), {
        _tag: "Run",
        offered: frozenAgent?.tools ?? []
      })
      if (javaScript?._tag === "Refused") return yield* refuse(javaScript.message)
      const rolloutId = uuidv7()
      const workshopRolloutId = execution.chatKinds.get(chat.kind)?.allowsOutside ? rolloutId : undefined
      let planned: ResumePlan | StepNotResumable
      let snapshot = material.snapshot
      let chosen: RetryModel | undefined
      let checkBudget = false
      if (options?.saved) {
        // The stored request as it was, with its model and tools: only on the user's word.
        const model = frozen.inputs.model
        if (!model) return yield* refuse("Its saved request names no model.")
        planned = plan(material, frozen as Frozen, model, requiresSignedToolThinking(model), workshopRolloutId)
      } else {
        // The chat's settings as they are now decide the model and the tools: the model "Retry
        // with…" names, or the one the composer shows under this reply, which takes a choice
        // made after it stopped (spec/AGENTIC.md §12.3). The assembly alone reads the state
        // before the reply.
        const events = yield* reader.StateEventsAt({ userId, chatId, slotId: source.slotId, forkId, displayEnd: true })
        const state = foldState(events)
        const shown = options?.model ?? (yield* shownModel(reader, { userId, chatId, slotId: source.slotId, forkId }))
        if (!shown) return yield* refuse("No model is chosen for this chat. Choose one, then resume.")
        const failed = yield* reader
          .AssembleContext({
            noteAgent: frozen.noteAgent ?? WRITER_AGENT,
            userId,
            chatId,
            slotId: source.slotId,
            versionId: source.id,
            forkId,
            now: Date.now(),
            timeZone: "UTC",
            frozen: null,
            ...(shown ? { model: shown } : {})
          })
          .pipe(
            Effect.map((assembled) => ({ assembled })),
            Effect.catchTag("AssemblyFailed", (error) => Effect.succeed({ failure: error.message }))
          )
        // Never sent silently: the user is told, and may send the saved request instead.
        if ("failure" in failed)
          return yield* new NotResumable({
            versionId,
            message: `Its request can't be built from the chat as it is now: ${failed.failure}`,
            savedRequest: true
          })
        const fresh = JSON.parse(failed.assembled.snapshot) as ContextSnapshot
        const model = fresh.inputs.model
        if (!model)
          return yield* refuse(
            options?.model
              ? "The chosen model is unavailable."
              : "No model is chosen for this chat. Choose one, then resume."
          )
        // The same model (connection and model, the connection unedited) sends the frozen request
        // byte for byte, so the provider's cache still holds, the model's settings edited since
        // included: its samplers and its provider route, which the run's tool loading froze with
        // it (spec/TOOL-LOADING.md §10). Another model takes its own settings (spec/AGENTIC.md §12.3).
        const modelChanged =
          frozen.inputs.model?.connectionId !== model.connectionId ||
          frozen.inputs.model?.modelId !== model.modelId ||
          frozen.inputs.model?.connectionRevision !== model.connectionRevision ||
          frozen.inputs.model?.api !== model.api ||
          frozen.inputs.model?.vision !== model.vision ||
          frozen.inputs.model?.maxImages !== model.maxImages
        planned = plan(
          material,
          frozen as Frozen,
          model,
          requiresSignedToolThinking(modelChanged ? model : frozen.inputs.model),
          workshopRolloutId
        )
        if (planned instanceof StepNotResumable) return yield* refuse(planned.message)
        checkBudget = modelChanged
        const tools = frozenAgent?.tools
          ? yield* toolsNow({
              userId,
              chatId,
              then: foldState(
                yield* reader.StateEventsAt({ userId, chatId, slotId: sourceSlot.entry.parentSlotId, forkId })
              ),
              now: state,
              frozen: frozenAgent.tools
            })
          : undefined
        let offered = tools ?? frozenAgent?.tools
        if (modelChanged && frozenAgent?.tools) {
          const real = (offered ?? []).filter((t) => t.name !== CALL_TOOL)
          const dispatcher = loadingWireFor(execution, model)?.dispatcher && real.some((t) => t.deferred)
          const transport = frozenAgent.tools.find((t) => t.name === CALL_TOOL)
          offered = [
            ...real,
            ...(dispatcher
              ? [transport ?? { ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
              : [])
          ]
        }
        let record = javaScript?.javaScript
        // Its tools or its model changed, so its JavaScript plan follows: its settings stay as frozen.
        if ((modelChanged || tools) && record && frozenAgent?.tools) {
          const replanned = replannedJavaScript(record, frozenAgent.tools, {
            offered: offered ?? [],
            loadingWire: loadingWireFor(execution, model),
            images: model.vision !== false
          })
          if (replanned._tag === "Refused") return yield* refuse(replanned.message)
          record = replanned.javaScript
        }
        // What the new plan says about its tools is part of the prompt: that is assembled again from
        // what the run read, so the request, its pieces and its wire agree with the record. A plan that
        // says the same leaves every byte as it was.
        const told = finalJavaScript(javaScriptAssembly(javaScript?.javaScript), record)
        let base = frozen
        if (told) {
          const unbuilt = (message: string) =>
            Effect.fail(
              new NotResumable({
                versionId,
                message: `Its request can't be built for the tools it has now: ${message}`,
                savedRequest: true
              })
            )
          const again = yield* reader
            .RebuildContext({ userId, snapshot: material.snapshot, javaScript: told.javaScript ?? null })
            .pipe(Effect.catchTag("AssemblyFailed", (error) => unbuilt(error.message)))
          if (again._tag !== "Rebuilt")
            return yield* unbuilt("the app changed how requests are built since it was written.")
          base = JSON.parse(again.snapshot) as ContextSnapshot
        }
        let rebuilt: ContextSnapshot = modelChanged
          ? forModel(base, {
              model,
              samplers: fresh.request.samplers,
              ...(fresh.contextBudget ? { budget: fresh.contextBudget } : {})
            })
          : base
        if (tools || (modelChanged && frozenAgent?.tools))
          rebuilt = {
            ...rebuilt,
            agent: { ...(rebuilt as Frozen).agent, tools: offered, ...(record ? { javaScript: record } : {}) }
          } as ContextSnapshot
        if (modelChanged || tools) snapshot = JSON.stringify(rebuilt)
        if (modelChanged) chosen = { connection: model.connectionId as ConnectionId, model: model.modelId as ModelId }
      }
      if (planned instanceof StepNotResumable) return yield* refuse(planned.message)
      if (!registerCalls(new Set(), planned.transcript.slice((frozen as Frozen).continuity?.historical ?? 0)))
        return yield* refuse(DUPLICATE_CALL)
      // Only the user's thinking choices override a saved request. Its other pinned text,
      // settings and tool receipts remain as they were, including "send the saved request".
      const thinkingForkId = sourceSlot.entry.shownForkId
      if (thinkingForkId) {
        const updated = yield* reader
          .RebuildContext({ userId, snapshot, thinkingForkId })
          .pipe(Effect.catchTag("AssemblyFailed", (error) => refuse(error.message)))
        if (updated._tag === "Rebuilt") snapshot = updated.snapshot
      }
      // Reasoning the user hid on this reply isn't sent again by the run that carries it on.
      if ((yield* reader.GetThinkingHidden({ userId, versionId, forkId })).includes("reasoning")) {
        const model = (JSON.parse(snapshot) as ContextSnapshot).inputs.model
        planned = {
          ...planned,
          transcript: withoutThinking(
            planned.transcript,
            (frozen as Frozen).continuity?.historical ?? 0,
            requiresSignedToolThinking(model)
          )
        }
      }
      if (options?.direction !== undefined)
        planned = {
          ...planned,
          transcript: [
            ...planned.transcript,
            {
              role: "rpApp",
              content: `Direction for the next message (replaces the earlier direction): ${options.direction.trim() || "None."}`,
              timestamp: Date.now()
            }
          ]
        }
      // Assembly sizes today's chat, not the frozen prefix and kept tool results. Check the
      // actual carried run before creating a version or executing any dangling effect.
      const resumedSnapshot = JSON.parse(snapshot) as ContextSnapshot & Frozen
      const budget = resumedSnapshot.contextBudget
      if (checkBudget && budget && resumedSnapshot.inputs.model) {
        // The tools as the resumed request sends them (agent/session.ts): on a model whose wire
        // API defers tools, one not loaded in the kept transcript takes no room yet.
        const offered = resumedSnapshot.agent?.tools ?? []
        const deferred = new Set(
          loadingWireFor(execution, resumedSnapshot.inputs.model)
            ? offered.filter((t) => t.deferred === true).map((t) => t.name)
            : []
        )
        const loaded = loadedSet(planned.transcript, deferred)
        const javaScriptOffer = runWire(resumedSnapshot.agent?.javaScript as RunJavaScript | undefined)
        const count = yield* reader.CountRolloutContext({
          model: JSON.stringify(resumedSnapshot.inputs.model),
          request: JSON.stringify(resumedSnapshot.request),
          transcript: JSON.stringify(planned.transcript),
          tools: JSON.stringify(
            javaScriptOffer
              ? countedOffer(javaScriptOffer, planned.transcript)
              : offered.some((t) => t.name === CALL_TOOL)
                ? offered
                : offered.filter((t) => !deferred.has(t.name) || loaded.has(t.name))
          ),
          ...(planned.continuation === undefined ? {} : { continuation: planned.continuation })
        })
        if (count > budget.maximum - budget.responseReserve && !execution.chatKinds.get(chat.kind)?.summaryTranscript)
          return yield* refuse(
            "The saved run is too large for this model's context window. Choose a model with more room, then resume."
          )
      }
      // What its scripts kept goes before anything can start again.
      yield* scratch.endRun({ userId, rolloutId: material.rolloutId }, reason === "edit" ? "edited" : "resumed")
      const added = yield* writer.StartResumedVersion({
        userId,
        versionId,
        forkId,
        expectedRowVersion,
        rolloutId,
        ...(chosen ? { model: chosen } : {}),
        ...(snapshot === material.snapshot ? {} : { snapshot }),
        version: {
          speakerEntityId: source.speakerEntityId,
          writer: "model",
          content: planned.continuation ?? "",
          status: "generating",
          macroMode: "verbatim",
          origin: "resumed",
          sourceVersionId: source.id,
          ...((options?.direction ?? source.direction) ? { direction: options?.direction ?? source.direction! } : {})
        },
        transcript: JSON.stringify(planned.transcript),
        steps: countSteps(planned.transcript),
        keptCalls: planned.keptCalls,
        branch: planned.cut.length > 0 ? { reason, messages: JSON.stringify(planned.cut) } : null
      })
      const { entry } = yield* reader.GetSlot({ userId, slotId: source.slotId, forkId: added.forkId })
      hub.publish(chatId, { _tag: "Slot", entry })
      yield* generations.start({
        userId,
        chatId: added.chatId,
        slotId: source.slotId,
        versionId: added.version.id,
        forkId: added.forkId,
        ...(planned.continuation === undefined ? {} : { initial: { text: planned.continuation, reasoning: "" } }),
        ...(storyAt ? { storyAt } : {}),
        resume: {
          rolloutId,
          snapshot,
          transcript: planned.transcript,
          ...(planned.continuation === undefined ? {} : { continuation: planned.continuation }),
          ...(planned.edited === undefined ? {} : { edited: planned.edited }),
          ...(material.status === "interrupted" ? { restarted: true } : {})
        }
      })
      return entry
    }).pipe(Effect.uninterruptible)
})

export const makeAgentHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const files = yield* WorkshopFiles
  const scratch = yield* ScratchActors

  const resume = yield* agentVersionResumer

  const registry = yield* ExecutionRegistry
  /** The tools a subagent type may be given (§10): what a workshop offers, less what no subagent gets. */
  const subagentToolCatalog = () => toolCatalog(registry)
  /** The list and an opened script say it the same way, so a page sees that one is behind the other. */
  const withScratchLive = <A extends { readonly scratchOwner: Omit<ScratchOwner, "userId"> | null }>(
    userId: UserId,
    { scratchOwner, ...script }: A
  ) =>
    Effect.map(scratchOwner === null ? Effect.succeed(false) : scratch.isLive({ userId, ...scratchOwner }), (live) => ({
      ...script,
      scratchLive: live
    }))
  return {
    GetRolloutSteps: ({ versionId }) =>
      Effect.flatMap(CurrentUser, (user) => reader.RolloutSteps({ userId: user.id, versionId })).pipe(
        internal("GetRolloutSteps")
      ),

    ListStepScripts: ({ versionId }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const scripts = yield* reader.StepScripts({ userId: user.id, versionId })
        return yield* Effect.forEach(scripts, (script) => withScratchLive(user.id, script))
      }).pipe(internal("ListStepScripts")),
    GetStepScript: ({ versionId, scriptId, callId }) =>
      Effect.flatMap(CurrentUser, (user) =>
        Effect.gen(function* () {
          const stored = yield* reader.StepScript({
            userId: user.id,
            versionId,
            scriptId,
            ...(callId === undefined ? {} : { callId })
          })
          const script = yield* withScratchLive(user.id, stored)
          return {
            ...script,
            calls: script.calls.map((call) => ({ ...call, effects: files.inspectCommands(user.id, call.effects) }))
          }
        })
      ).pipe(internal("GetStepScript")),

    GetStepScratch: ({ versionId, scriptId, key }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        // The version finds the script, and the script's own record says whose scratch it used.
        const found = yield* reader.StepScriptScratch({ userId: user.id, versionId, scriptId })
        if (found === null) return null
        const kept = yield* scratch.inspect({ userId: user.id, ...found }, key)
        return kept && { ...kept, reset: kept.reset ?? null }
      }).pipe(internal("GetStepScratch")),

    GetStepFunction: ({ versionId, scriptId, frame }) =>
      Effect.flatMap(CurrentUser, (user) =>
        reader.StepScriptFunction({ userId: user.id, versionId, scriptId, frame })
      ).pipe(internal("GetStepFunction")),

    ResumeVersion: ({ versionId, forkId, expectedRowVersion, saved }) =>
      resume(
        versionId,
        forkId ?? null,
        expectedRowVersion,
        (material, frozen, model) =>
          material.status === "completed"
            ? new StepNotResumable("It finished. Carry on from one of its steps instead.")
            : planResume(material.transcript, {
                // Text cut off goes on only where the model it goes on with takes a prefill, and
                // where text may be the reply: under the send tool alone it never is, so the turn
                // is written again with its tools (spec/REPLY-CONTRACT.md §3.2, §3.4).
                prefill: model.prefill === "assistant" && frozen.agent?.contract !== "send_message",
                historical: frozen.continuity?.historical ?? 0
              }),
        "resume",
        saved ? { saved: true } : undefined
      ).pipe(internal("ResumeVersion")),

    ResumeFromStep: ({ versionId, step, edit, stageId, forkId, expectedRowVersion }) =>
      resume(
        versionId,
        forkId ?? null,
        expectedRowVersion,
        (material, frozen, _model, needsSignedToolThinking, workshopRolloutId) =>
          planStepResume(
            material.transcript,
            withRunJs(frozen.agent?.tools ?? [], frozen.agent?.javaScript),
            step,
            edit as StepEdit | undefined,
            uuidv7(),
            versionId,
            frozen.continuity?.historical ?? 0,
            needsSignedToolThinking,
            workshopRolloutId
          ),
        "edit",
        { step, edit: edit as StepEdit | undefined, stageId }
      ).pipe(internal("ResumeFromStep")),
    GetRunTranscript: ({ versionId, phase, stageId }) =>
      Effect.flatMap(CurrentUser, (user) =>
        reader.RolloutTranscript({
          userId: user.id,
          versionId,
          ...(phase ? { phase } : {}),
          ...(stageId ? { stageId } : {})
        })
      ).pipe(internal("GetRunTranscript")),
    GetModelBehaviour: () =>
      Effect.flatMap(CurrentUser, (user) => reader.ModelBehaviour({ userId: user.id })).pipe(
        internal("GetModelBehaviour")
      ),
    // A subagent's own run, through the reply it belongs to (spec/SUBAGENTS.md §7).
    GetSubagentRun: ({ versionId, rolloutId }) =>
      Effect.flatMap(CurrentUser, (user) => reader.SubagentRun({ userId: user.id, versionId, rolloutId })).pipe(
        internal("GetSubagentRun")
      ),
    // Its row's Stop: only a subagent of this reply's run, and only that one (spec/SUBAGENTS.md §8).
    StopSubagent: ({ versionId, rolloutId }) =>
      Effect.gen(function* () {
        const userId = (yield* CurrentUser).id
        yield* reader.SubagentStatus({ userId, versionId, rolloutId })
        return { stopped: stopSubagent(userId, rolloutId) }
      }).pipe(internal("StopSubagent")),
    // The account's subagent models and limits (spec/SUBAGENTS.md §5.1, §6.2): the user's alone.
    GetSubagentSettings: () =>
      Effect.flatMap(CurrentUser, (user) => reader.SubagentSettings({ userId: user.id })).pipe(
        internal("GetSubagentSettings")
      ),
    ChangeSubagentSettings: ({ picks, rows, limits }) =>
      Effect.gen(function* () {
        const userId = (yield* CurrentUser).id
        yield* writer.ChangeSubagentSettings({
          userId,
          ...(picks === undefined ? {} : { picks: [...new Set(picks)] }),
          ...(rows === undefined ? {} : { rows }),
          ...(limits === undefined ? {} : { limits })
        })
      }).pipe(internal("ChangeSubagentSettings")),
    // The rule the note and card tools apply (agent/tools/notes.ts, cardEdit.ts): the chat's
    // `agent.permission`, else the note's `agent_editable` or the card's `agent_editable_fields`.
    GetAgentPermissions: ({ chatId, slotId, forkId }) =>
      Effect.gen(function* () {
        const userId = (yield* CurrentUser).id
        const { notes, state } = yield* notesAt({
          userId,
          chatId,
          forkId: forkId ?? null,
          slotId,
          reader,
          displayEnd: true,
          everyAudience: true
        })
        const chosen = (key: string | null, own: boolean) => {
          const choice = key === null ? undefined : state.agentPermissions[key]
          return { on: choice ?? own, own, chosen: choice !== undefined }
        }
        const ids = [...new Set([...state.participants, ...state.playedByMe])] as Array<EntityId>
        const cards = ids.length
          ? yield* reader.AgentCards({
              userId,
              chatId,
              entityIds: ids,
              bindings: Object.fromEntries(
                Object.entries(state.cardBindings).map(([entity, b]) => [
                  entity,
                  { ref: b.ref ?? null, revision: b.revision ?? null }
                ])
              )
            })
          : []
        return {
          notes: notes.map((note) => ({
            entityId: note.entity,
            title: note.title,
            card: note.card,
            linked: note.linked,
            ...chosen(permissionKey({ note: note.entity }), note.doc["agent_editable"] === true)
          })),
          cards: cards.map((card) => ({
            entityId: card.entityId as EntityId,
            name: card.name,
            fields: REPLACEABLE_CARD_FIELDS.map((field) => ({
              field,
              ...chosen(permissionKey({ card: card.entityId, field }), card.editableFields.includes(field))
            }))
          }))
        }
      }).pipe(internal("GetAgentPermissions")),
    // The subagent types as they apply to the user (spec/SUBAGENTS.md §10), and the tools a type may get.
    GetSubagentTypes: () =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const settings = yield* reader.SubagentSettings({ userId: user.id })
        const catalog = subagentToolCatalog()
        return {
          types: typesFor(registry.subagentTypes.list(), settings.types)
            .filter((t) => t.kinds.includes("workshop"))
            .map((t) => ({
              id: t.id,
              label: t.label,
              explanation: t.explanation ?? "",
              description: t.description,
              instructions: t.instructions,
              tools: catalog.filter((tool) => mayUse(t, tool)).map((tool) => tool.id),
              defaultAlias: t.defaultAlias,
              effort: t.effort ?? null,
              context: t.context ?? "task",
              isolation: t.isolation ?? ("none" as const),
              source: t.source,
              edited: t.edited,
              off: t.off
            })),
          tools: catalog.map((tool) => ({
            id: tool.id,
            label: tool.label,
            explanation: tool.explanation ?? tool.label,
            effect: tool.effect
          }))
        }
      }).pipe(internal("GetSubagentTypes")),
    ChangeSubagentType: ({ id, edit }) =>
      Effect.gen(function* () {
        const userId = (yield* CurrentUser).id
        const current = (yield* reader.SubagentSettings({ userId })).types
        const rest = current.filter((e) => e.id !== id)
        let stored: SubagentTypeEdit | null = null
        if (edit !== null) {
          const reject = (message: string) => new SubagentSettingsRejected({ message })
          if (edit.id !== id) return yield* reject("A type keeps its id.")
          const checked = checkTypeEdit(registry.subagentTypes.list(), subagentToolCatalog(), edit)
          if ("rejected" in checked) return yield* reject(checked.rejected)
          stored = checked.stored
          if (stored && !registry.subagentTypes.get(id) && !current.some((e) => e.id === id) && rest.length >= 32)
            return yield* reject("You have as many subagent types as you may.")
        }
        const at = current.findIndex((e) => e.id === id)
        const types =
          stored === null ? rest : at < 0 ? [...current, stored] : current.map((e, i) => (i === at ? stored : e))
        yield* writer.ChangeSubagentSettings({ userId, types })
      }).pipe(internal("ChangeSubagentType")),
    // External tools are never offered in an RP reply.
    ListReplyTools: () =>
      Effect.sync(() => {
        const tools = registry.rolloutTools
          .list()
          .filter((tool) => !outsideEffect(tool.effect) && tool.replyTool !== false)
        const registered = new Set(tools.map((tool) => tool.id))
        const plan = registry.orchestrationModes.get("default")?.plan({
          state: foldState([{ scope: null, data: { key: "agent.enabled", value: { on: true } } }]),
          kind: "rp"
        })
        return {
          defaultTools: (plan?.tools ?? []).filter((id) => registered.has(id)),
          tools: tools.map((tool) => ({
            id: tool.id,
            label: tool.label,
            explanation: tool.explanation ?? tool.label,
            effect: tool.effect,
            ...(tool.subagents ? { subagents: true } : {})
          }))
        }
      }),
    ListActivity: ({ chatId, before, limit }) =>
      Effect.flatMap(CurrentUser, (user) =>
        reader.ListActivity({
          userId: user.id,
          chatId,
          limit: limit ?? ACTIVITY_PAGE,
          ...(before === undefined ? {} : { before })
        })
      ).pipe(internal("ListActivity"))
  } satisfies Parameters<typeof AgentApi.of>[0]
})
