import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { STAGE_SUMMARY_INSTRUCTION, WORKSHOP_SUMMARY_INSTRUCTION } from "@dreamspan/shared/workshopLcm.ts"
import { effectiveProviderCompaction } from "@dreamspan/shared/lcmSettings.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect, Option, Stream } from "effect"
import { SummaryChecks } from "../lcm/OutputChecks.ts"
import { thinkingAllowance } from "../lcm/request.ts"
import type { AssembledRequest, ModelInput } from "../assembler/types.ts"
import { providerRequest, rolloutPrefix } from "../assembler/wire.ts"
import { GenerationFailed, type GenerationRequest } from "../chat/Generator.ts"
import type { Reader } from "../db/Database.ts"
import type { Providers } from "../providers/Providers.ts"
import {
  compactionScopeForModel,
  nativeCompactionStrategy,
  type ActiveProviderCompaction
} from "../providers/compaction.ts"
import {
  activeNativeRunCompaction,
  activeRunSummaries,
  runSummaryMessage,
  stageNativeBinding,
  compactionBoundaries,
  prefixWithoutHistory,
  transcriptData,
  type NativeCompactionInputStamp,
  type RunSummary
} from "./compaction.ts"
import { liveSuffix } from "./messages.ts"
import { loadPoints } from "./toolLoading.ts"
import { forTarget, rolloutRequest } from "./wire.ts"
import type { FrozenTool } from "./tools.ts"

interface RunCompactorInput {
  readonly taskTail?: (history: ReadonlyArray<AgentMessage>) => AgentMessage | null
  readonly continuation?: string
  readonly instructions?: string
  readonly reader: Reader["Service"]
  readonly providers: Providers["Service"]
  readonly request: GenerationRequest
  readonly rolloutId: string
  readonly model: ModelInput
  readonly prefix: AssembledRequest
  readonly messages: ReadonlyArray<AgentMessage>
  readonly tools: ReadonlyArray<FrozenTool>
  readonly leafSlotId: import("@dreamspan/shared/chat.ts").SlotId | null
  readonly reserve: number
  readonly recentPrefix?: number | undefined
  /** A persistent story stage's run: its own summary settings, under its raw id (`""`: the Writer). */
  readonly stage?: PersistentStage | undefined
  readonly stagePrefix?: import("../assembler/types.ts").Generation["stageNativePrefix"]
  /** The model's window, where the run's differs from `model.context`. */
  readonly window?: number
  /**
   * Asked before each summary request (a subagent's, spec/SUBAGENTS.md §6.2): whether it may be
   * sent. False: no more summaries now; the request goes out as it is if it fits.
   */
  readonly beforeSummary?: () => Effect.Effect<boolean>
}
/** A workflow stage running as a persistent agent (spec/PERSISTENT-AGENTS.md). */
export interface PersistentStage {
  /** The workflow ref used by summary audiences, frozen with the run for Resume. */
  readonly workflowRef: string
  readonly noteInputs?: ReadonlyArray<string> | undefined
  /** The raw stage id; `""` for the Writer. */
  readonly stageId: string
  readonly stageName: string
  readonly thinkingMode?: "off" | "last_n" | "all"
}
export interface RunCompactor {
  readonly id: string
  readonly compact: (input: RunCompactorInput) => Effect.Effect<ReadonlyArray<AgentMessage>, GenerationFailed>
}

/**
 * Registered policy for workshops, subagents and persistent story stages. It runs only while
 * handling an explicit submit/Resume.
 */
export const workshopCompactor: RunCompactor = {
  id: "workshop",
  compact: (input) =>
    Effect.gen(function* () {
      const { reader, providers, request, model, prefix, rolloutId, tools } = input
      // A generation rollout can hold several stages. Pin ownership on every individual request.
      // An older frozen run without the ref cannot safely spend any history's allowance.
      if (input.stage && !input.stage.workflowRef) return input.messages
      const attribution = {
        chatId: request.chatId,
        rolloutId,
        ...(input.stage ? { summaryStageToken: stageToken(input.stage.workflowRef, input.stage.stageId) } : {})
      }
      const checkInput = {
        userId: request.userId,
        ...attribution,
        ...(input.stage && request.forkId ? { forkId: request.forkId } : {})
      }
      let messages = [...input.messages]
      const room = (input.window ?? model.context ?? 128_000) - input.reserve
      // A fork's run starts after its parent's conversation and its task (spec/SUBAGENTS.md §2.3):
      // those are its fixed prefix, like the frozen request, never summarized.
      const forkAt = messages.findIndex((m) => m.role === "rpApp" && (m as { fork?: unknown }).fork === true)
      const floor = forkAt >= 0 ? forkAt + 1 : 1
      const countWithPrefix = (req: AssembledRequest, history: ReadonlyArray<AgentMessage>) =>
        reader.CountRolloutContext({
          model: JSON.stringify(model),
          request: JSON.stringify(req),
          ...(input.continuation ? { continuation: input.continuation } : {}),
          transcript: JSON.stringify(
            input.instructions ? [...history, { role: "rpApp", content: input.instructions, timestamp: 0 }] : history
          ),
          tools: JSON.stringify(tools)
        })
      const count = (history: ReadonlyArray<AgentMessage>) => {
        const tasks = input.taskTail?.(history)
        return countWithPrefix(prefix, tasks ? [...history, tasks] : history)
      }
      const fixedHistory = forkAt >= 0 ? messages.slice(0, floor) : messages.filter((m) => m.role === "rpRequest")
      const fixed = yield* countWithPrefix(prefix, fixedHistory)
      // Inherited summaries (including opaque native artifacts) belong to the immutable
      // prefix. Only the child's own layer can be rewritten or condensed.
      const summaries = (history: ReadonlyArray<AgentMessage>) =>
        activeRunSummaries(history).filter((summary) => forkAt < 0 || summary.from >= floor)
      const available = Math.max(0, room - fixed)
      // Hard room safety envelope (90% / 60%) so workshop recentMax (80%) and recentTarget (12%)
      // govern compaction without an earlier artificial 75% ceiling.
      const trigger = fixed + available * 0.9
      const keep = fixed + available * 0.6
      const resolved = yield* reader.WorkshopSummaryContext({
        userId: request.userId,
        chatId: request.chatId,
        forkId: request.forkId ?? null,
        leafSlotId: input.leafSlotId,
        ...(input.stage
          ? {
              stage: {
                stageId: input.stage.stageId,
                model: { connection: model.connectionId as ConnectionId, model: model.modelId as ModelId },
                ...(input.stage.thinkingMode === undefined ? {} : { thinkingMode: input.stage.thinkingMode })
              }
            }
          : { transcript: JSON.stringify(messages), rolloutId })
      })
      if (resolved === null) {
        if ((yield* count(messages)) <= room) return messages
        return yield* new GenerationFailed({
          class: "budget",
          message: "This run needs summaries to fit. Turn on Summaries or choose a model with more room, then resume."
        })
      }
      const settings = JSON.parse(resolved) as {
        model: ModelInput
        target: number
        enabled: boolean
        withPreset?: string
        withNotes?: boolean
        providerCompaction?: import("@dreamspan/shared/lcmSettings.ts").CompactionMode | boolean
        thinkingMode?: "off" | "last_n" | "all"
        pathInputs?: ReadonlyArray<NativeCompactionInputStamp>
        changes: string
        tail: string | null
        recentTarget?: number
        recentMax?: number
        layerMax?: number
      }
      const scopeKey = compactionScopeForModel(model)
      const nativeStrategy = nativeCompactionStrategy(model)
      const useProviderCompaction =
        forkAt < 0 &&
        settings.model.modelId === model.modelId &&
        settings.model.connectionId === model.connectionId &&
        settings.withPreset !== "raw" &&
        effectiveProviderCompaction(settings.providerCompaction ?? "auto", settings.thinkingMode ?? "all")
      const useOnDemandNative =
        useProviderCompaction && nativeStrategy?.mode === "on_demand" && (!input.stage || !!input.stagePrefix)
      const coveredInputs = input.stagePrefix?.inputs ?? settings.pathInputs ?? []
      const staticFixed =
        useOnDemandNative || (forkAt < 0 && activeNativeRunCompaction(messages, scopeKey) !== null)
          ? yield* countWithPrefix(prefixWithoutHistory(prefix), [{ role: "rpRequest", timestamp: 0 }])
          : fixed
      const staticAvailable = Math.max(0, room - staticFixed)
      const staticTrigger = staticFixed + staticAvailable * 0.9
      const staticKeep = staticFixed + staticAvailable * 0.6
      const latest = summaries(messages).at(-1)
      if (latest && latest.changes !== settings.changes)
        messages = messages.map((m) => (m === latest ? { ...m, changes: settings.changes } : m))
      if (!latest && settings.changes !== "[]" && prefix.messages.some((m) => m.content.includes("<summary "))) {
        const note = "[Saved Undo records override summary notes]\n" + settings.changes
        const at = messages.findIndex(
          (m, index) =>
            index >= floor && m.role === "rpApp" && m.content.startsWith("[Saved Undo records override summary notes]")
        )
        const entry: AgentMessage = { role: "rpApp", content: note, timestamp: 0 }
        if (at < 0) messages.push(entry)
        else messages[at] = entry
      }
      if (!settings.enabled) {
        if (input.taskTail && (yield* count(messages)) > room)
          return yield* new GenerationFailed({
            class: "budget",
            message:
              "The task list and conversation exceed the available context. Shorten the list or enable summaries."
          })
        return messages
      }
      // Count summary messages separately from recent raw steps. Tool definitions and loading
      // envelopes still count against the actual model window, even with a tiny recent band.
      const measure = Effect.fnUntraced(function* (history: ReadonlyArray<AgentMessage>) {
        const total = yield* count(history)
        const nativeActive = forkAt < 0 && activeNativeRunCompaction(history, scopeKey)
        if (nativeActive) {
          const layerTokens =
            nativeActive.compaction.tokenCount ?? Math.ceil(nativeActive.compaction.payloadJson.length / 4)
          return {
            total,
            layer: layerTokens,
            recent: Math.max(0, total - staticFixed - layerTokens),
            hasNative: true
          }
        }
        const layer = summaries(history).map(runSummaryMessage)
        const layerTokens = layer.length ? (yield* countWithPrefix(prefix, [...fixedHistory, ...layer])) - fixed : 0
        return {
          total,
          layer: layerTokens,
          recent: (input.recentPrefix ?? 0) + total - fixed - layerTokens,
          hasNative: false
        }
      })
      // In-run summaries can't lower the prefix's own verbatim part unless native compaction folds
      // the prefix too. Between replies it grows up to the recent maximum before summarizing, so
      // a prefix past the target moves the pair up with it, keeping its gap.
      const prefixRecent = input.recentPrefix ?? 0
      const recentTargetFor = (hasNative: boolean) =>
        hasNative ? (settings.recentTarget ?? Infinity) : Math.max(settings.recentTarget ?? Infinity, prefixRecent)
      const recentMaxFor = (hasNative: boolean) =>
        hasNative
          ? (settings.recentMax ?? Infinity)
          : Math.max(
              settings.recentMax ?? Infinity,
              prefixRecent + (settings.recentMax ?? Infinity) - (settings.recentTarget ?? 0)
            )
      const fits = (m: { total: number; layer: number; recent: number; hasNative: boolean }, target: boolean) => {
        const totalLimit = m.hasNative ? (target ? staticKeep : staticTrigger) : target ? keep : trigger
        return (
          m.total <= totalLimit &&
          m.recent <= (target ? recentTargetFor(m.hasNative) : recentMaxFor(m.hasNative)) &&
          m.layer <= (settings.layerMax ?? Infinity)
        )
      }
      const initialMeasured = yield* measure(messages)
      // A fixed prefix cannot be replaced by a text transcript summary (native compaction can fold it).
      if ((useOnDemandNative || initialMeasured.hasNative ? staticFixed : fixed) >= room)
        return yield* new GenerationFailed({
          class: "budget",
          message:
            "The instructions and earlier messages exceed this model's room. Choose a model with more room, then resume."
        })

      if (fits(initialMeasured, false)) return messages
      // When OpenRouter inline threshold compaction is active, defer to the server's inline
      // compaction unless we are breaching the hard 90% room safety ceiling.
      if (
        useProviderCompaction &&
        !input.instructions &&
        nativeStrategy?.mode === "inline_threshold" &&
        initialMeasured.total <= (initialMeasured.hasNative ? staticTrigger : trigger)
      ) {
        return messages
      }
      const summaryModel = settings.model
      const target = Math.max(
        64,
        Math.min(settings.target, Math.floor(room / 16), Math.floor((summaryModel.context ?? 128_000) / 8))
      )
      const countText = (text: string) =>
        reader.CountRolloutContext({
          model: JSON.stringify(summaryModel),
          request: JSON.stringify(prefix),
          transcript: "[]",
          tools: "[]",
          text
        })
      const base = input.stage ? STAGE_SUMMARY_INSTRUCTION : WORKSHOP_SUMMARY_INSTRUCTION
      const story = input.stage
        ? { story: true as const, ...(input.stage.noteInputs ? { noteInputs: input.stage.noteInputs } : {}) }
        : {}
      const instruction = (
        base + (settings.tail && settings.tail !== base ? `\nUser's summary preference: ${settings.tail}` : "")
      ).replaceAll("{{words}}", String(Math.floor(target * 0.75)))
      const checks = yield* Effect.serviceOption(SummaryChecks)
      const thinkRoom = thinkingAllowance(summaryModel)
      const summaryMaxTokens = Math.min(summaryModel.maxOutput ?? Number.POSITIVE_INFINITY, target * 2 + thinkRoom)
      const reservedOutput = Math.min(summaryMaxTokens, Math.floor((summaryModel.context ?? 128_000) / 2))
      const allowance =
        (summaryModel.context ?? 128_000) -
        Math.max(target * 3, target + reservedOutput) -
        (yield* countText(instruction)) -
        128
      if (allowance < (yield* countText(JSON.stringify({ workshop_transcript: "x" }))))
        return yield* new GenerationFailed({
          class: "budget",
          message: "The summary model has too little room. Choose a summary model with more room, then resume."
        })
      /** Out of summaries (`beforeSummary` said no): the request as it is, where it fits. */
      const held = (history: ReadonlyArray<AgentMessage>) =>
        Effect.gen(function* () {
          if ((yield* count(history)) <= room) return history
          return yield* new GenerationFailed({
            class: "budget",
            message: "This subagent reached its limits before it could summarize its work."
          })
        })
      // When summarizing on the same model with preset reuse enabled, send the live prefix +
      // in-run messages + live tools (`tool_choice: none`) + instruction at the tail so the
      // summary request reuses the live KV cache instead of re-prefilling a separate JSON body.
      // A fork must summarize just its own work. Sending the live prefix here would
      // include the parent's conversation and the delegation itself in the summary input.
      const canReuseLivePrefix =
        (!input.stage || settings.withNotes === true) &&
        forkAt < 0 &&
        summaryModel.modelId === model.modelId &&
        summaryModel.connectionId === model.connectionId &&
        settings.withPreset !== "raw"
      const livePiTools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters as import("@earendil-works/pi-ai").Tool["parameters"]
      }))
      const deferredTools = tools.filter((t) => t.deferred === true)
      const deferredNames = new Set(deferredTools.map((d) => d.name))
      /**
       * Opportunistic on-demand provider-native compaction (Anthropic `compact-2026-09-04` /
       * OpenAI `/responses/compact`): compacts the live prefix + in-run steps `0..through` in one
       * native block so kept mid-run thinking after `through` survives via `coveredPrefixHash`.
       * Returns `"held"` if `beforeSummary` vetoed, `"fallback"` if the provider call failed.
       */
      const compactNative = Effect.fnUntraced(function* (through: number) {
        if (input.beforeSummary && !(yield* input.beforeSummary())) return { _tag: "held" as const }
        const prevNative = activeNativeRunCompaction(messages, scopeKey)
        const baseReq = prevNative ? prefixWithoutHistory(prefix) : prefix
        const priorCompaction: ActiveProviderCompaction | undefined = prevNative
          ? {
              id: prevNative.summary.id,
              scopeKey: prevNative.compaction.scopeKey,
              providerKind: prevNative.compaction.providerKind,
              format: prevNative.compaction.format,
              firstSlotId: "",
              lastSlotId: "",
              slotCount: prevNative.compaction.coveredInputs.length,
              contentText: prevNative.summary.content || null,
              payloadJson: prevNative.compaction.payloadJson,
              coveredPrefixHash: prevNative.compaction.coveredPrefixHash,
              tokenCount: prevNative.compaction.tokenCount,
              triggerKind: "on_demand",
              degraded: false
            }
          : prefix.providerCompaction &&
              !prefix.providerCompaction.degraded &&
              prefix.providerCompaction.scopeKey === scopeKey
            ? prefix.providerCompaction
            : undefined
        const targetInfo = { api: model.api, key: model.key, kind: model.kind }
        const slice = messages.slice(0, through)
        const suffix = forTarget(liveSuffix(slice, prevNative ? { nativeScopeKey: scopeKey } : undefined), targetInfo)
        const baseWire = rolloutPrefix({ ...baseReq, prefill: null }, model)
        const compactReq = rolloutRequest(
          baseWire,
          model.api,
          suffix,
          livePiTools.length > 0 ? livePiTools : undefined,
          { ...model, replayReasoning: true, reasoningTarget: targetInfo }
        )
        const loads = deferredTools.length > 0 ? loadPoints(compactReq.context.messages, deferredNames) : []
        const loaderByCall = new Map(
          loads.length === 0
            ? []
            : compactReq.context.messages.flatMap((m) =>
                m.role === "toolResult" ? [[m.toolCallId, m.toolName] as const] : []
              )
        )
        const toolLoading =
          deferredTools.length > 0
            ? {
                api: model.api,
                deferred: deferredTools.map(({ name, description, parameters }) => ({
                  name,
                  description,
                  parameters
                })),
                loads: loads.map((point) => ({
                  ...point,
                  loader: loaderByCall.get(point.toolCallId) ?? "a loading call"
                }))
              }
            : undefined
        const compacted = yield* providers
          .compact({
            userId: request.userId,
            connectionId: model.connectionId as ConnectionId,
            modelId: model.modelId as ModelId,
            context: compactReq.context,
            payload: compactReq.payload,
            ...(toolLoading ? { toolLoading } : {}),
            ...(priorCompaction ? { priorCompaction } : {}),
            instructions: instruction,
            attribution
          })
          .pipe(
            Effect.tapError((error) =>
              Effect.logWarning(
                `Mid-run provider-native compaction unavailable for ${model.key} (${model.kind}); falling back to text summary`,
                error.message
              )
            ),
            Effect.option
          )
        if (compacted._tag === "None") return { _tag: "fallback" as const }
        const summary: RunSummary = {
          role: "rpCompaction",
          id: uuidv7(),
          from: floor,
          through,
          content: compacted.value.contentText ?? "",
          model: model.key,
          changes: settings.changes,
          nativeCompaction: {
            ...(input.stagePrefix
              ? { stageBinding: stageNativeBinding(input.stagePrefix.stamp, messages, floor, through) }
              : {}),
            format: compacted.value.format,
            scopeKey: compacted.value.scopeKey,
            providerKind: compacted.value.providerKind,
            payloadJson: compacted.value.payloadJson,
            coveredPrefixHash: compacted.value.coveredPrefixHash,
            tokenCount: compacted.value.tokenCount,
            coveredInputs
          },
          ...story,
          timestamp: Date.now()
        }
        return { _tag: "ok" as const, summary }
      })
      const summarizeLive = Effect.fnUntraced(function* (slice: ReadonlyArray<AgentMessage>) {
        if (input.beforeSummary && !(yield* input.beforeSummary())) return null
        const targetInfo = { api: summaryModel.api, key: summaryModel.key, kind: summaryModel.kind }
        const suffix = forTarget(liveSuffix(slice), targetInfo)
        const baseWire = rolloutPrefix(
          { ...prefix, prefill: null, samplers: { ...prefix.samplers, max_tokens: summaryMaxTokens } },
          summaryModel
        )
        const wire = rolloutRequest(
          baseWire,
          summaryModel.api,
          [...suffix, { role: "user", content: instruction, timestamp: Date.now() }],
          livePiTools.length > 0 ? livePiTools : undefined,
          summaryModel
        )
        const payload =
          livePiTools.length > 0
            ? {
                ...wire.payload,
                tool_choice: summaryModel.api === "anthropic-messages" ? { type: "none" } : "none"
              }
            : wire.payload
        let text = ""
        yield* providers
          .stream({
            userId: request.userId,
            connectionId: summaryModel.connectionId as ConnectionId,
            modelId: summaryModel.modelId as ModelId,
            context: wire.context,
            options: { ...wire, payload, sessionId: request.chatId },
            inspection: { request: prefix, model: summaryModel },
            attribution: { purpose: "summarize", ...attribution }
          })
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "text") text += event.delta
              })
            )
          )
        if (!text.trim())
          return yield* new GenerationFailed({
            class: "server",
            message: "The summary was empty. Resume to try again."
          })
        if (Option.isSome(checks))
          for (const check of checks.value.list()) {
            const verdict = yield* check.check({ ...checkInput, text, instruction })
            if (verdict === "refused")
              return yield* new GenerationFailed({
                class: "server",
                message: "The summary was refused. Resume to try again."
              })
          }
        return text.slice(0, target * 8)
      })
      // Summarize bounded pieces when a single old run is bigger than the summary model or
      // when using a different summary model / raw mode. Null: `beforeSummary` held the next request.
      const summarize = Effect.fnUntraced(function* (material: string) {
        const chunks: Array<string> = []
        while (material.length) {
          let lo = 1,
            hi = material.length
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2)
            if ((yield* countText(JSON.stringify({ workshop_transcript: material.slice(0, mid) }))) <= allowance)
              lo = mid
            else hi = mid - 1
          }
          const part = material.slice(0, lo)
          material = material.slice(lo)
          const assembled: AssembledRequest = {
            ...prefix,
            prefill: null,
            breakpoints: [],
            messages: [
              { role: "system", content: instruction },
              { role: "user", content: JSON.stringify({ workshop_transcript: part }) }
            ],
            samplers: { ...prefix.samplers, max_tokens: summaryMaxTokens }
          }
          if (input.beforeSummary && !(yield* input.beforeSummary())) return null
          const wire = providerRequest(assembled, summaryModel)
          let text = ""
          yield* providers
            .stream({
              userId: request.userId,
              connectionId: summaryModel.connectionId as ConnectionId,
              modelId: summaryModel.modelId as ModelId,
              context: wire.context,
              options: { ...wire, sessionId: request.chatId },
              inspection: { request: assembled, model: summaryModel },
              attribution: { purpose: "summarize", ...attribution }
            })
            .pipe(
              Stream.runForEach((event) =>
                Effect.sync(() => {
                  if (event.type === "text") text += event.delta
                })
              )
            )
          if (!text.trim())
            return yield* new GenerationFailed({
              class: "server",
              message: "The summary was empty. Resume to try again."
            })
          if (Option.isSome(checks))
            for (const check of checks.value.list()) {
              const verdict = yield* check.check({ ...checkInput, text, instruction })
              if (verdict === "refused")
                return yield* new GenerationFailed({
                  class: "server",
                  message: "The summary was refused. Resume to try again."
                })
            }
          chunks.push(text.slice(0, target * 8))
        }
        return chunks.join("\n")
      })
      let nativeFailed = false
      // A stand-in about as long as a summary: a span is chosen only if covering it still saves
      // room once its summary is written.
      const pending = "[Summary pending]" + " summary".repeat(target)
      for (let pass = 0; pass < 32; pass++) {
        const active = summaries(messages)
        const measured = yield* measure(messages)
        const tryNative = useOnDemandNative && !nativeFailed && nativeStrategy?.mode === "on_demand"
        const activeTrigger = measured.hasNative ? staticTrigger : trigger
        // Condensing shrinks only the summaries, so it runs for their size or for the model's
        // room, never for the recent maximum (which it can't lower).
        const condense =
          !tryNative &&
          (measured.layer > Math.min(room / 8, settings.layerMax ?? Infinity) ||
            (active.length > 0 &&
              measured.total > activeTrigger &&
              !compactionBoundaries(messages, active.at(-1)!.through).length))
        const from = Math.max(floor, tryNative || condense ? floor : (active.at(-1)?.through ?? floor))
        const boundaryStart = tryNative ? Math.max(floor, active.at(-1)?.through ?? floor) : from
        const boundaries = compactionBoundaries(messages, boundaryStart)
        // Keep the newest group (results the model hasn't read yet). Only the model's room can
        // make a huge one compactable; the recent and summary limits never do.
        const candidates =
          boundaries.length > 1 ? boundaries.slice(0, -1) : measured.total > activeTrigger ? boundaries : []
        const makeTrial = (throughIdx: number): RunSummary => ({
          role: "rpCompaction",
          id: "pending",
          from,
          through: throughIdx,
          content: pending,
          ...(tryNative && nativeStrategy
            ? {
                nativeCompaction: {
                  format: nativeStrategy.format,
                  scopeKey,
                  providerKind: model.kind,
                  payloadJson: "{}",
                  coveredPrefixHash: null,
                  tokenCount: target,
                  coveredInputs
                }
              }
            : {}),
          ...story,
          timestamp: 0
        })
        let lo = 0,
          hi = candidates.length - 1
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2)
          const trial = makeTrial(candidates[mid]!)
          if (fits(yield* measure([...messages, trial]), true)) hi = mid
          else lo = mid + 1
        }
        const through = candidates[lo]
        // Nothing left that a run summary can replace. Over the recent maximum only (for example
        // verbatim messages in the prefix whose between-reply summaries haven't landed yet) the
        // request still goes out; past the model's room it can't, and the user is told.
        if (through === undefined || through <= from) {
          if (fits(measured, false) || measured.total <= room) return messages
          return yield* new GenerationFailed({
            class: "budget",
            message: "One message or tool step is too large for this model. Choose a model with more room, then resume."
          })
        }
        // Never pay for a summary that can't shorten the request.
        const trial = makeTrial(through)
        if ((yield* count([...messages, trial])) >= measured.total) {
          if (measured.total <= room) return messages
          return yield* new GenerationFailed({
            class: "budget",
            message:
              "These tool steps can't be shortened enough for this model. Choose a model with more room, then resume."
          })
        }
        let summary: RunSummary | null = null
        if (tryNative) {
          const nativeResult = yield* compactNative(through)
          if (nativeResult._tag === "held") return yield* held(messages)
          if (nativeResult._tag === "ok") summary = nativeResult.summary
          else nativeFailed = true
        }
        if (summary === null) {
          const textFrom = Math.max(floor, condense ? floor : (active.at(-1)?.through ?? floor))
          const liveSlice = messages.slice(0, through)
          const liveFits =
            canReuseLivePrefix &&
            !activeNativeRunCompaction(messages, scopeKey) &&
            (yield* count(liveSlice)) + (yield* countText(instruction)) + target * 2 + 128 <=
              (summaryModel.context ?? 128_000)
          let content = liveFits
            ? yield* summarizeLive(liveSlice)
            : yield* summarize(transcriptData(compactedTranscriptRange(messages, textFrom, through)))
          if (content === null) return yield* held(messages)
          for (let reduction = 0; reduction < 8 && (yield* countText(content)) > target * 2; reduction++) {
            content = yield* summarize(content)
            if (content === null) return yield* held(messages)
          }
          if ((yield* countText(content)) > target * 2)
            return yield* new GenerationFailed({
              class: "budget",
              message: "The summary is too long. Resume to try again."
            })
          summary = {
            role: "rpCompaction",
            id: uuidv7(),
            from: textFrom,
            through,
            content,
            model: settings.model.key,
            changes: settings.changes,
            ...story,
            ...(input.stage && (liveFits || active.some((s) => s.prefixBound || s.nativeCompaction))
              ? { prefixBound: true as const }
              : {}),
            timestamp: Date.now()
          }
        }
        const next = [...messages, summary]
        const before = yield* count(messages),
          after = yield* count(next)
        if (after >= before) {
          // Left out rather than sent: the request without it already goes out.
          if (before <= room) return messages
          return yield* new GenerationFailed({
            class: "budget",
            message: "The summary didn't make enough room. Resume with a larger model or a shorter summary setting."
          })
        }
        messages = next
        // Passes go on toward the targets (fewer, larger rewrites); when only the newest group
        // is left, the next pass finds nothing to cover and returns.
        if (fits(yield* measure(messages), true)) return messages
      }
      return yield* new GenerationFailed({
        class: "budget",
        message: "More room is needed to summarize this run. Choose a larger model, then resume."
      })
    }).pipe(
      Effect.catch((error) =>
        Effect.fail(
          error instanceof GenerationFailed
            ? error
            : new GenerationFailed({
                class: "server",
                message: input.stage
                  ? `"${input.stage.stageName}" couldn't write its summary. Try again.`
                  : "The workshop couldn't write its summary. Resume to try again."
              })
        )
      )
    )
}

/** Projection with original indexes preserved before selecting a chunk. */
const compactedTranscriptRange = (messages: ReadonlyArray<AgentMessage>, from: number, through: number) => {
  const summaries = activeRunSummaries(messages).filter((s) => s.from >= from && s.through <= through)
  const range: Array<AgentMessage> = messages.slice(from, through).filter((m) => m.role !== "rpCompaction")
  // Children are data for a condensation. Originals already covered by them aren't sent twice.
  if (!summaries.length) return range
  return [
    ...summaries,
    ...messages
      .slice(from, through)
      .filter((m, i) => m.role !== "rpCompaction" && !summaries.some((s) => i + from >= s.from && i + from < s.through))
  ]
}
