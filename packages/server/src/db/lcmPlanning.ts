import { offeredTools } from "../agent/javascript/wireOffer.ts"
import { type JavaScriptAssembly, javaScriptAssembly } from "../assembler/javaScriptPrompt.ts"
import { isStretchView } from "./knowers.ts"
import { blockedSummaries, combinedNotes, excludedNotes, noteAccess, noteAudiencesAt } from "./lcmNotes.ts"
import { summaryTip } from "./lcmStage.ts"
import { agentToken, characterIds } from "@dreamspan/shared/agentAudience.ts"
import { stageInputStamp } from "./stageInputs.ts"
import { stageContexts, stageStateAt } from "./stageAudience.ts"
import { workshopMessageCost } from "../agent/workshopHistory.ts"
import { backlogChunk, planningContext, summaryChunkBudget } from "./lcmModelBudget.ts"
import { resolveSummaryModel } from "../assembler/summaryModel.ts"
import { workshopText, workshopTranscript } from "./workshopTranscript.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { type SentRecords, sentReplyJavaScript, type ToldSnapshot } from "./nextJavaScript.ts"
import { hydratePayloadValue } from "./rolloutPayloadCodec.ts"
import { activePathSlots, findValidMidRunCompactionOnPath, validCompactionsOnPath } from "./thinkingPreservation.ts"
import { compactionScopeForModel, nativeCompactionStrategy, selectActiveCompaction } from "../providers/compaction.ts"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { WORKSHOP_AFTER_REPLY_TRIGGER, WORKSHOP_SUMMARY_INSTRUCTION } from "@dreamspan/shared/workshopLcm.ts"
import { chatAllows } from "./chatKindPolicy.ts"
import { inJobFork } from "./lcmFork.ts"
import { viewAt } from "./forkState.ts"
import { leafThresholds } from "../lcm/leafThresholds.ts"
import { slotCost } from "../lcm/planning.ts"
import { withAssemblyModules } from "../assembler/modules.ts"
import type { SummaryPrefix } from "../lcm/prefix.ts"
import { inFork } from "./forkState.ts"
import { completedCoverage, failedHold } from "./lcmCoverage.ts"
import { inheritedSummaries, maintain, MAX_JOBS_PER_PLAN } from "./lcmMaintain.ts"
import { fitSummaryOutput } from "../lcm/requestBudget.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import {
  BUILTIN_SUMMARY_INSTRUCTION,
  chunkSize,
  effectiveProviderCompaction,
  resolveLcm
} from "@dreamspan/shared/lcmSettings.ts"
import { Effect } from "effect"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import { SqlClient } from "effect/sql"
import { AssemblySources } from "../assembler/pipeline.ts"
import { WorkerAssembler } from "../assembler/assembler.ts"
import { AssemblyFailed, generationOf, type ContextSnapshot, type WorkshopFacts } from "../assembler/types.ts"
import { usedEntries } from "./usedEntries.ts"
import { wireContext } from "../assembler/wire.ts"
import { prepareTextTokens } from "../assembler/textTokens.ts"
import { estimateImage } from "../assembler/imageTokens.ts"
import { sqlSources, readImageTokenFacts } from "./assemblySources.ts"
import { readDefaults } from "./generationSettings.ts"
import { backfillOf, overCap, spentSince } from "./lcmBackfill.ts"
import { jobColumns, type SummaryJob } from "./lcmJobs.ts"
import { lcmPath, slotInput, type LcmSlot } from "./lcmPath.ts"
import { rangeCast } from "./lcmRangeCast.ts"
import { pathView } from "./lcmDisplay.ts"
import { readingOnce } from "./lcmReads.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { condensationParts, selectSummaryLayer } from "./lcmLayer.ts"
import { activeViews, audienceIds, audienceKey } from "./lcmAudience.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { query } from "./tx.ts"
import { inspectionInputs } from "./inspectorReads.ts"

export const makeLcmPlanningHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const assembler = yield* WorkerAssembler
  /**
   * Slots as the planner counts them (`slotCost`): a workshop's material in their text, and
   * their images' estimates for the summary model. A summary records its messages' total so
   * (the Summaries tab's "from ~38k").
   */
  const costed = (
    userId: UserId,
    chatId: string,
    slots: ReadonlyArray<LcmSlot>,
    usable: NonNullable<Effect.Success<ReturnType<typeof resolveSummaryModel>>["model"]>
  ) =>
    Effect.gen(function* () {
      const hashes = [
        ...new Set(
          slots.flatMap((slot) => (slot.images ?? []).flatMap((image) => (image.sha256 ? [image.sha256] : [])))
        )
      ]
      const facts = yield* readImageTokenFacts(
        sql,
        userId,
        { connectionId: usable.connectionId, kind: usable.kind, modelKey: usable.key },
        hashes
      )
      const imageTarget = { kind: usable.kind, api: usable.api, model: usable.key }
      const transcripts = yield* workshopTranscript(
        sql,
        userId,
        chatId,
        slots.flatMap((s) => (s.versionId ? [s.versionId] : [])),
        prepareTextTokens(assembler.textCounters.list(), usable),
        usable.context
      )
      const path = slots.map((slot) => {
        const material = slot.versionId ? transcripts.get(slot.versionId) : undefined
        const content = workshopText(slot.content, material)
        let contentLength = slot.contentLength ?? slot.content.length
        if (slot.content === "" && contentLength > 0) {
          if (material) {
            const extra = workshopText("", material)
            if (extra.length > 0) contentLength += 1 + extra.length
          }
        } else {
          contentLength = content.length
        }
        return {
          ...slot,
          content: slot.content === "" && (slot.contentLength ?? 0) > 0 ? "" : content,
          contentLength,
          images:
            slot.images?.map((image) => ({
              ...image,
              estimate: estimateImage(image, imageTarget, assembler.imageTokens.list(), facts)
            })) ?? []
        }
      })
      return path
    })
  // Read only the uncovered tail, in bounded windows, using the same projected transcript as replay.
  const stageCosts = (
    sources: ReturnType<typeof sqlSources>,
    slots: readonly LcmSlot[],
    model: NonNullable<Effect.Success<ReturnType<typeof resolveSummaryModel>>["model"]>,
    reply: boolean,
    excluded: readonly string[],
    identities?: readonly string[]
  ) =>
    Effect.gen(function* () {
      const count = yield* prepareTextTokens(assembler.textCounters.list(), model)
      const costs = new Map<string, number>()
      const after = slots[0]?.previous ?? undefined
      let leaf: string | null = slots.at(-1)?.id ?? null
      while (leaf && leaf !== after) {
        const at: string = leaf
        const window = yield* Effect.flatMap(AssemblySources, (s) =>
          s.history(
            at,
            32,
            after,
            compactionScopeForModel(model),
            { identities: identities ?? null, ...(isStretchView(identities) ? { stretch: true as const } : {}) },
            false,
            (notes) => !notes.some((id) => excluded.includes(id))
          )
        ).pipe(Effect.provide(sources.layer))
        for (const entry of window.entries) {
          const trace = entry.workshopHistory
          const extra = entry.reminders?.reduce((n, r) => n + count(r.content) + 3, 0) ?? 0
          costs.set(
            entry.versionId,
            extra +
              (trace?.length
                ? trace.reduce((n, m) => n + workshopMessageCost(m, count), 0) + (reply ? 0 : count(entry.content) + 6)
                : count(entry.content) + 3)
          )
        }
        leaf = window.older
      }
      return slots.map((s) =>
        s.versionId && costs.has(s.versionId) ? { ...s, stageTokens: costs.get(s.versionId)! } : s
      )
    })
  return {
    PlanSummaries: ({ userId, chatId, leafSlotId, forkId, reason, audience: key }) =>
      Effect.gen(function* () {
        // A view's own summaries (db/lcmAudience.ts), or the shared ones.
        const audience = key ?? null
        const allIds = audience === null ? undefined : audienceIds(audience)
        const token = agentToken(allIds)
        const identities = characterIds(allIds)
        const view = allIds === undefined ? undefined : { identities: allIds }
        yield* lcmPath(sql, userId, chatId, leafSlotId, leafSlotId, Number.MAX_SAFE_INTEGER, undefined, false)
        const ordinary = sqlSources(sql, { userId, chatId, next: true, cut: leafSlotId })
        const events = yield* Effect.flatMap(AssemblySources, (s) => s.events(leafSlotId)).pipe(
          Effect.provide(ordinary.layer)
        )
        const main = foldState(events.map((e) => e.event))
        const contexts = yield* stageContexts(sql, userId, main)
        const persistent = contexts.filter((c) => c.stage.continuity === "persistent" && c.state.lcm?.enabled)
        const context = token ? persistent.find((c) => c.token === token) : undefined
        const state = context?.state ?? main
        const sources = context
          ? sqlSources(sql, {
              userId,
              chatId,
              next: true,
              cut: leafSlotId,
              stageKind: context.stage.kind,
              stageId: context.stageId,
              workflowKey: context!.workflowKey,
              afterReply:
                context!.agent.stagePosition === "downstream" || context!.agent.stagePosition === "background_post",
              persistentHistory: true,
              ...(context.preset ? { presetOverride: context.preset } : {})
            })
          : ordinary
        const characters = yield* activeViews(
          sql,
          chatId,
          leafSlotId,
          main,
          events.map((e) => e.event)
        )
        const views =
          audience === null
            ? [
                ...(main.lcm?.enabled ? characters.map((v) => v.audience) : []),
                ...persistent.flatMap((c) => [
                  audienceKey([c.token]),
                  ...characters.map((v) => audienceKey([...v.identities, c.token]))
                ])
              ]
            : []
        const defaults = yield* readDefaults(sql, userId)
        const fork = yield* viewAt(sql, chatId, leafSlotId)
        const jobs = yield* sql.unsafe<SummaryJob>(
          `SELECT ${jobColumns} FROM summarization_jobs j JOIN chats c ON c.id = j.chat_id WHERE j.chat_id = ? AND c.owner_user_id = ? AND (j.fork_id IS NULL OR j.fork_id = ?) AND j.status IN ('pending','processing') AND j.audience_json IS ? ORDER BY j.created_at,j.id`,
          [chatId, userId, fork, audience]
        )
        const empty = {
          ...(views.length ? { views } : {}),
          chunks: [],
          refresh: [],
          condensations: [],
          flagged: [],
          enabled: state.lcm?.enabled === true && (yield* chatAllows(sql, chatId, "allowsSummaries")),
          over: false,
          partialBatch: false,
          windowMax: 0,
          jobs: [],
          // "When it runs" (DESIGN §8): the chat's, else the account default's.
          spendAhead: resolveLcm(state.lcm, defaults.lcm).when !== "next-reply",
          blocked: null as "no_model" | "no_room" | null,
          liveJobs: 0,
          backfill: null as { armed: boolean; held: boolean; drive: boolean; settled: boolean } | null
        }
        if (token && !context) return { ...empty, enabled: false }
        if (!state.lcm?.enabled || !empty.enabled) return { ...empty, enabled: audience === null && views.length > 0 }
        // With only persistent consumers the ordinary layer is a reusable prefix. No redundant prose jobs.
        if (!token && contexts.length > 0 && contexts.every((c) => c.stage.continuity === "persistent")) return empty
        // The chat's backfill (spec/LCM.md §2.11): begun by a reply, held at its cap.
        const row = yield* backfillOf(sql, chatId, fork, token)
        const live = row?.status === "processing" ? row : null
        const stopped = live
          ? live.paused ||
            live.capped ||
            overCap(live, yield* spentSince(sql, chatId, live.startedAt, live.forkId, token))
          : false
        const progress = live ? { armed: live.armed, held: stopped, drive: live.drive } : null
        // Enabling waits for the next reply; startup and a finished job's pass do not begin it.
        if (progress?.armed && reason !== "reply") return { ...empty, backfill: { ...progress, settled: false } }
        // Nothing is planned without a model to summarize with: jobs would only fail. The state is the caller's to show.
        const usable = yield* Effect.flatMap(AssemblySources, (s) => resolveSummaryModel(s, state.modelBindings)).pipe(
          Effect.map((resolved) => resolved.model),
          Effect.provide(sources.layer),
          Effect.catchTag("AssemblyFailed", () => Effect.succeed(null))
        )
        if (usable === null)
          return { ...empty, blocked: "no_model" as const, backfill: progress && { ...progress, settled: false } }
        // In a chat set to separate contexts, the views with summaries of their own: the shared
        // plan cuts its chunks where each diverges, and names them to be planned after it.
        const own = identities ? characters.find((v) => v.audience === audienceKey(identities)) : undefined
        if (identities && !own) return empty
        const replyModel = yield* Effect.flatMap(AssemblySources, (s) => s.model(state.modelBindings[""] ?? null)).pipe(
          Effect.provide(sources.layer),
          Effect.catchTag("AssemblyFailed", () => Effect.succeed(null))
        )
        const scopeModel = replyModel ?? usable
        const scope = compactionScopeForModel(scopeModel)
        let layer = yield* selectSummaryLayer(sql, userId, chatId, leafSlotId, false, view, !!token, scope)
        const [chatRow] = yield* sql<{ kind: string }>`SELECT kind FROM chats WHERE id = ${chatId}`
        const isWorkshop = chatKinds.get(chatRow?.kind ?? "")?.summaryTranscript === true
        // Account for valid active root provider-native compactions so LCM does not re-summarize turns
        // already covered by an active Anthropic signed or OpenAI encrypted compaction.
        // Disabled for speaker-restricted separate-context views (`audience !== null`).
        if (!identities) {
          const fullPath = yield* activePathSlots(sql, chatId, leafSlotId)
          const activeCompactions = yield* validCompactionsOnPath(sql, chatId, fullPath, {
            stageId: token ?? "",
            activeOnly: true
          })
          if (activeCompactions.length > 0) {
            // Use 0-based display-path positions matching `layer.cursorDepth` (`newest.to - 1`).
            const slotDepths = new Map(fullPath.map((p) => [p.slotId, p.position]))
            const firstVisibleDepth = fullPath.find((p) => p.visibleVersionId !== null)?.position ?? 0
            const selectedComp = selectActiveCompaction(
              activeCompactions.map((row) => ({
                id: row.id,
                scopeKey: row.scope_key,
                providerKind: row.provider_kind,
                format: row.format,
                firstSlotId: row.first_slot_id,
                lastSlotId: row.last_slot_id,
                slotCount: row.slot_count,
                contentText: row.content_text,
                payloadJson: row.payload_json,
                coveredPrefixHash: row.covered_prefix_hash,
                tokenCount: row.token_count,
                triggerKind: row.trigger_kind,
                createdAt: row.created_at
              })),
              scope,
              slotDepths,
              layer.cursorDepth,
              40,
              firstVisibleDepth
            )
            if (selectedComp) {
              const compDepth = slotDepths.get(selectedComp.lastSlotId) ?? layer.cursorDepth
              if (compDepth > layer.cursorDepth) {
                layer = { ...layer, cursor: selectedComp.lastSlotId as SlotId, cursorDepth: compDepth }
              }
            }
          }
          // Account for a valid mid-run native compaction recorded on a Workshop turn after
          // `layer.cursorDepth` so LCM does not re-summarize turns already folded into it.
          const midRun =
            context || !isWorkshop
              ? null
              : yield* findValidMidRunCompactionOnPath(sql, fullPath, scope, layer.cursorDepth)
          if (midRun && midRun.precedingSlotId !== null && midRun.precedingPosition > layer.cursorDepth) {
            layer = {
              ...layer,
              cursor: midRun.precedingSlotId as SlotId,
              cursorDepth: midRun.precedingPosition
            }
          }
        }
        const readPath = yield* lcmPath(
          sql,
          userId,
          chatId,
          leafSlotId,
          layer.cursor ?? undefined,
          Number.MAX_SAFE_INTEGER,
          identities,
          false
        )
        const costedStory = yield* costed(userId, chatId, readPath, replyModel ?? usable)
        const path = context
          ? yield* stageCosts(
              sources,
              costedStory,
              replyModel ?? usable,
              !context.stageId,
              excludedNotes(state.noteAudiences, context.noteAgent),
              identities
            )
          : costedStory
        const onPath = new Set<string>(path.map((s) => s.id))
        // Condensations and refreshes can be entirely before the raw window.
        if (jobs.some((j) => !onPath.has(j.lastSlotId)))
          for (const row of yield* activePathSlots(sql, chatId, leafSlotId)) onPath.add(row.slotId)
        const active = jobs.filter((j) => onPath.has(j.lastSlotId))
        const built = yield* planningContext(
          assembler,
          context?.model
            ? sqlSources(sql, {
                userId,
                chatId,
                next: true,
                cut: leafSlotId,
                stageKind: context.stage.kind,
                stageId: context.stageId,
                workflowKey: context!.workflowKey,
                afterReply:
                  context!.agent.stagePosition === "downstream" || context!.agent.stagePosition === "background_post",
                persistentHistory: true,
                modelOverride: context.model,
                ...(context.preset ? { presetOverride: context.preset } : {})
              }).layer
            : sources.layer,
          usable,
          context?.agent,
          context?.noteAgent
        )
        // Recent messages kept as written (DESIGN §8): their pair as the assembly fitted it to the
        // history allowance. A full-band chunk starts at the fitted maximum.
        const recent = built.lcm?.recentBudget ?? { target: 0, maximum: 0 }
        const windowMax = recent.maximum
        const settings = resolveLcm(state.lcm, defaults.lcm)
        const configured = chunkSize(settings.leafInput, recent)
        // A chunk larger than the band plans nothing: the Summaries section says so under the
        // chunk size, and it's the user's setting, not a failure.
        if (configured < 1 || configured > recent.maximum - recent.target) return empty
        const budgetInput = {
          sql,
          assembler,
          layer: sources.layer,
          model: usable,
          reply: built,
          settings,
          configuredStyle: state.lcm?.style ?? defaults.lcm?.style,
          chatId
        }
        const { room, tooSmall } = yield* summaryChunkBudget(budgetInput)
        const leafInput = Math.min(configured, room)
        // The summary model's context can't take a summary with any messages: the Summaries
        // section says so (GetLcmSettings), and the state is the caller's to show.
        if (leafInput < 1)
          return tooSmall
            ? { ...empty, blocked: "no_room" as const, backfill: progress && { ...progress, settled: false } }
            : empty
        const leafPlanner = assembler.leafPlanners.get("leaf")
        const maintenancePlanner = assembler.maintenancePlanners.get("maintenance")
        if (!leafPlanner || !maintenancePlanner)
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: "Summary planning strategy is unavailable."
          })
        const replyMaxImages = built.inputs.model?.maxImages ?? usable.maxImages
        const tooManyImages = (slots: readonly LcmSlot[]) =>
          typeof replyMaxImages === "number" &&
          replyMaxImages > 0 &&
          slots.reduce((n, s) => n + (s.images?.length ?? 0), 0) > replyMaxImages &&
          slots.length >= 2 &&
          slots.slice(0, -1).some((s) => (s.images?.length ?? 0) > 0)
        let raw = path.filter((s) => s.position > layer.cursorDepth)
        let adopted: string | undefined
        if (
          token &&
          view &&
          (reason === "reply" || reason === "interactive") &&
          (raw.reduce((n, s) => n + slotCost(s), 0) >= leafThresholds(recent.target, recent.maximum, leafInput).start ||
            tooManyImages(raw))
        ) {
          const reusable = yield* selectSummaryLayer(
            sql,
            userId,
            chatId,
            leafSlotId,
            false,
            { ...view, adoptShared: true },
            true,
            scope
          )
          if (reusable.cursorDepth > layer.cursorDepth) {
            layer = reusable
            raw = raw.filter((s) => s.position > layer.cursorDepth)
            if (reason === "interactive")
              adopted = JSON.stringify({
                inherited: inheritedSummaries(layer.summaries, audience).map((s) => [s.id, s.revisionId])
              })
          }
        }
        // A view maintains its own summaries; the shared ones in its layer are the shared plan's.
        const ownLayer =
          audience === null || token
            ? layer
            : { summaries: layer.summaries.filter((s) => (s.audience ? audienceKey(s.audience) : null) === audience) }
        const maintenance =
          reason === "reply" || reason === "completion"
            ? yield* maintain(sql, userId, chatId, leafSlotId, ownLayer, {
                ...(audience === null ? {} : { audience }),
                planner: maintenancePlanner,
                reason,
                fanout: state.lcm.fanout,
                condenseTarget: state.lcm.condenseTarget,
                leafTarget: resolveLcm(state.lcm, defaults.lcm).leafTarget,
                clipTokens: Math.max(1, Math.floor(leafInput * 1.5)),
                budget: built.lcm?.layerBudget ?? { target: Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }
              })
            : { condensations: [], refresh: [], flagged: [] }
        const cost = slotCost
        const total = raw.reduce((n, s) => n + cost(s), 0)
        const triggerFraction = isWorkshop ? WORKSHOP_AFTER_REPLY_TRIGGER : undefined
        const thresholds = leafThresholds(recent.target, recent.maximum, leafInput, triggerFraction)
        // Skip the extra model assembly when this pass only needs the running chat's chunk.
        const wide =
          total - recent.target >= thresholds.backlog
            ? yield* backlogChunk({
                ...budgetInput,
                leafInput,
                layerMax: built.lcm?.layerBudget?.maximum ?? 0
              })
            : null
        const backlog = wide?.applies ? { leafInput: wide.chunk, target: wide.length } : undefined
        const partialBatch = total > windowMax
        const available = partialBatch
          ? yield* selectSummaryLayer(sql, userId, chatId, leafSlotId, true, view, !!token, scope)
          : layer
        const remaining = path.filter((s) => s.position > Math.max(available.cursorDepth, layer.cursorDepth))
        const settled = (r: {
          chunks: ReadonlyArray<unknown>
          refresh: ReadonlyArray<unknown>
          condensations: ReadonlyArray<unknown>
        }) =>
          progress && {
            ...progress,
            settled: active.length === 0 && !r.chunks.length && !r.refresh.length && !r.condensations.length
          }
        const imageOverflow = tooManyImages(raw)
        const remainingImageOverflow = tooManyImages(remaining)
        const result = {
          ...empty,
          ...maintenance,
          ...(adopted ? { maintenancePins: adopted } : {}),
          liveJobs: active.length,
          windowMax,
          partialBatch,
          over: remaining.reduce((n, s) => n + cost(s), 0) > windowMax || remainingImageOverflow,
          jobs: active.filter((j) => j.firstSlotId === remaining[0]?.id)
        }
        if (active.length) return { ...result, backfill: settled(result) }
        // A view whose shared summaries are still being written up to where it diverged waits for
        // them, so the stretch everyone knew is summarized once.
        if (own !== undefined && path.length > 0 && layer.cursorDepth + 1 < own.unknownFrom) {
          const [sharedLive] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM summarization_jobs j
            WHERE j.chat_id = ${chatId} AND (j.fork_id IS NULL OR j.fork_id = ${fork}) AND j.audience_json IS ${token ? audienceKey([token]) : null}
              AND j.status IN ('pending', 'processing') AND j.last_slot_id IN ${sql.in(path.map((s) => s.id))}`
          if ((sharedLive?.n ?? 0) > 0) return { ...result, backfill: progress && { ...progress, settled: false } }
        }
        const shown = (yield* pathView(sql, chatId, leafSlotId)) ?? undefined
        const held = yield* failedHold(sql, userId, chatId, path, shown, audience)
        const covered = yield* completedCoverage(sql, userId, chatId, path, leafSlotId, shown, audience)
        // The shared plan ends a chunk before each view's first message it didn't know.
        const cuts = new Set(
          !identities ? path.filter((s) => characters.some((v) => v.unknownFrom === s.position)).map((s) => s.id) : []
        )
        const thinkingMode =
          context?.agent.stageThinkingMode ??
          resolveThinkingPreservation(isWorkshop, state.thinkingSettings, defaults.thinkingDefaults).mode
        const useNativeCompaction = effectiveProviderCompaction(settings.providerCompaction, thinkingMode)
        const replyCompactionStrategy = replyModel ? nativeCompactionStrategy(replyModel) : null
        // When the reply model runs server-side inline threshold compaction (e.g. OpenRouter
        // Anthropic `compact_20260112` or OpenRouter OpenAI Responses `context_management`),
        // let the server trigger compaction at threshold rather than queueing rolling text LCM
        // jobs that would drop signed thinking prematurely. Still allow image-overflow fallback.
        const deferToInlineCompaction =
          !identities &&
          useNativeCompaction &&
          (context || !contexts.some((c) => c.stage.kind === "reply" && c.stage.continuity === "persistent")) &&
          replyCompactionStrategy?.mode === "inline_threshold" &&
          (!context || (!result.over && windowMax >= replyCompactionStrategy.minThreshold))
        const keepTurnPairs = !identities && useNativeCompaction && replyCompactionStrategy?.mode === "on_demand"
        const chunks = deferToInlineCompaction
          ? []
          : [
              ...leafPlanner.plan({
                raw,
                recent,
                leafInput,
                target: resolveLcm(state.lcm, defaults.lcm).leafTarget,
                covered,
                held,
                ...(cuts.size ? { cuts } : {}),
                limit: MAX_JOBS_PER_PLAN,
                ...(triggerFraction === undefined ? {} : { triggerFraction }),
                ...(keepTurnPairs ? { keepTurnPairs: true } : {}),
                ...(backlog ? { backlog } : {})
              })
            ].slice(0, MAX_JOBS_PER_PLAN)
        // Image-overflow compaction-first (spec/THINKING-PRESERVATION.md §6.3): when the active
        // history exceeds the model's `maxImages` limit and earlier turns carry images, compact
        // the oldest prefix needed to free image slots rather than silently dropping old images.
        if (chunks.length === 0 && imageOverflow && typeof replyMaxImages === "number") {
          const neededToDrop = raw.reduce((n, s) => n + (s.images?.length ?? 0), 0) - replyMaxImages
          const chunk: Array<LcmSlot> = []
          let freed = 0
          for (const s of raw.slice(0, -1)) {
            if (s.generating || covered.has(s.id) || held.has(s.id)) break
            if (cuts.has(s.id) && chunk.length > 0 && freed >= neededToDrop) break
            chunk.push(s)
            freed += s.images?.length ?? 0
            if (freed >= neededToDrop) break
          }
          if (chunk.length > 0 && freed > 0) {
            chunks.push({
              inputs: chunk.map(slotInput),
              target: resolveLcm(state.lcm, defaults.lcm).leafTarget,
              clipTokens: Math.max(1, Math.floor(leafInput * 1.5))
            })
          }
        }
        return { ...result, chunks, backfill: settled({ ...result, chunks }) }
      }).pipe(readingOnce, inFork(sql, chatId, forkId, leafSlotId), query("PlanSummaries"), (effect) =>
        withAssemblyModules(assembler, effect)
      ),
    AssembleSummary: ({ userId, jobId, attempt, instructions }) =>
      Effect.gen(function* () {
        const [job] = yield* sql.unsafe<SummaryJob>(
          `SELECT ${jobColumns} FROM summarization_jobs j JOIN chats c ON c.id = j.chat_id WHERE j.id = ? AND c.owner_user_id = ? AND c.deleted_at IS NULL AND j.status = 'processing' AND j.claim_epoch = ?`,
          [jobId, userId, attempt]
        )
        if (!job) return yield* new NotFound({ entity: "summary job", id: jobId })
        // A view's own job (db/lcmAudience.ts): written from what its character knew.
        const allIds = job.audience === null ? undefined : audienceIds(job.audience)
        const token = agentToken(allIds)
        const identities = characterIds(allIds)
        const atLeaf = yield* stageStateAt(sql, job.chatId, job.leafSlotId)
        const context = token
          ? (yield* stageContexts(sql, userId, atLeaf)).find(
              (c) => c.token === token && c.stage.continuity === "persistent"
            )
          : undefined
        if (token && !context)
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: "This persistent agent is no longer active."
          })
        // Keep the planned workflow and chunk. Only routing follows the job fork's
        // display end on each attempt, even if another fork is now current.
        const noteAudiences = yield* noteAudiencesAt(sql, job.chatId, yield* summaryTip(sql, job.chatId))
        const excluded = excludedNotes(noteAudiences, context?.noteAgent)
        const allowed = noteAccess(excluded)
        const stageOptions = context
          ? {
              stageKind: context.stage.kind,
              stageId: context.stageId,
              workflowKey: context!.workflowKey,
              afterReply:
                context!.agent.stagePosition === "downstream" || context!.agent.stagePosition === "background_post",
              persistentHistory: true as const,
              ...(context.preset ? { presetOverride: context.preset } : {})
            }
          : {}
        const [chat] = yield* sql<{
          kind: string
        }>`SELECT kind FROM chats WHERE id=${job.chatId} AND owner_user_id=${userId}`
        const transcriptSummary = chatKinds.get(chat?.kind ?? "")?.summaryTranscript === true
        const chain = yield* lcmPath(
          sql,
          userId,
          job.chatId,
          job.lastSlotId,
          job.firstSlotId,
          Number.MAX_SAFE_INTEGER,
          identities,
          job.level === 1
        )
        if (chain[0]?.id !== job.firstSlotId || chain.some((s) => s.generating))
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: "The summary job does not cover a ready primary-parent chain."
          })
        // A condensation is addressed by its parts: exactly these, at their selected revisions, in order.
        const children: Array<Summary> = []
        if (job.level > 1) {
          const [declared] = yield* sql<{ input_child_ids: string | null }>`
            SELECT input_child_ids FROM summarization_jobs WHERE id = ${jobId}`
          const parts = yield* condensationParts(
            sql,
            userId,
            job.chatId,
            job.leafSlotId,
            job.audience,
            JSON.parse(declared?.input_child_ids ?? "[]")
          ).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
          if (!parts)
            return yield* new AssemblyFailed({
              reason: "invalid_document",
              message: "The condensation's parts changed or are no longer available to this view."
            })
          children.push(...parts)
          // A queued condensation may predate a routing change. Even an edited or copied
          // child must be safe before any part of its text enters this request.
          if ((yield* blockedSummaries(sql, children, allowed)).size)
            return yield* new AssemblyFailed({
              reason: "invalid_document",
              message: "The audience for a condensation input changed."
            })
          // In a fork that shows inserted slots, parts may have only inserted slots between them: a
          // job claimed before such an insertion still condenses its parts (spec/MESSAGE-INSERT.md §3.4).
          const shown = (yield* pathView(sql, job.chatId, job.lastSlotId)) !== null
          let at = 0
          for (const child of children) {
            const first = shown ? chain.findIndex((s, n) => n >= at && s.id === child.firstSlotId) : at
            const last = shown ? chain.findIndex((s, n) => n >= first && s.id === child.lastSlotId) : 0
            if (
              child.status === "failed" ||
              first < 0 ||
              child.firstSlotId !== chain[first]?.id ||
              (shown && (last < 0 || chain.slice(at, first).some((s) => !s.inserted)))
            )
              return yield* new AssemblyFailed({
                reason: "invalid_document",
                message: "The condensation's parts do not follow the job's chain."
              })
            at = shown ? last + 1 : at + child.slotCount
          }
          if (children.length < 2 || at !== chain.length || children.at(-1)!.lastSlotId !== job.lastSlotId)
            return yield* new AssemblyFailed({
              reason: "invalid_document",
              message: "The condensation's parts do not cover the job's chain."
            })
        }
        const summaryBefore = { slot: chain[0]!.previous, depth: chain[0]!.position - 1, noteAudiences }
        const baseSources = sqlSources(sql, {
          ...stageOptions,
          userId,
          chatId: job.chatId,
          next: true,
          cut: job.lastSlotId,
          summaryBefore,
          partialBatch: true,
          ...(job.level > 1
            ? { condense: { children, cursor: job.lastSlotId, cursorDepth: chain.at(-1)!.position } }
            : {}),
          ...(job.modelJson
            ? { modelOverride: JSON.parse(job.modelJson) as { connection: string; model: string } }
            : {})
        })
        const events = yield* Effect.flatMap(AssemblySources, (s) => s.events(job.lastSlotId)).pipe(
          Effect.provide(baseSources.layer)
        )
        const state = context?.state ?? foldState(events.map((e) => e.event)),
          defaults = yield* readDefaults(sql, userId)
        if (!state.lcm?.enabled)
          return yield* new AssemblyFailed({ reason: "invalid_document", message: "LCM is disabled." })
        const settings = resolveLcm(state.lcm, defaults.lcm)
        const thinkingMode =
          context?.agent.stageThinkingMode ??
          resolveThinkingPreservation(transcriptSummary, state.thinkingSettings, defaults.thinkingDefaults).mode
        const useNativeCompaction = effectiveProviderCompaction(settings.providerCompaction, thinkingMode)
        const [replyModel, summaryModel] = yield* Effect.all([
          Effect.flatMap(AssemblySources, (base) => base.model(state.modelBindings[""] ?? null)).pipe(
            Effect.provide(
              job.modelJson
                ? sqlSources(sql, { userId, chatId: job.chatId, next: true, cut: job.lastSlotId }).layer
                : baseSources.layer
            ),
            Effect.orElseSucceed(() => null)
          ),
          Effect.flatMap(AssemblySources, (base) => resolveSummaryModel(base, state.modelBindings)).pipe(
            Effect.provide(baseSources.layer),
            Effect.map((r) => r.model),
            Effect.orElseSucceed(() => null)
          )
        ])
        const sameSummaryModel =
          replyModel !== null &&
          summaryModel !== null &&
          replyModel.modelId === summaryModel.modelId &&
          replyModel.connectionId === summaryModel.connectionId
        const onDemandNativeSupported =
          replyModel !== null && nativeCompactionStrategy(replyModel)?.mode === "on_demand"
        // The common story still serves per-turn consumers of a workflow with a persistent Writer.
        // Its plain summaries cannot use that Writer's private native prefix or declarations.
        const ordinaryStoryOnly =
          !token &&
          !transcriptSummary &&
          (yield* stageContexts(sql, userId, atLeaf)).some(
            (c) => c.stage.kind === "reply" && c.stage.continuity === "persistent"
          )
        const liveCompactionPrefix =
          !ordinaryStoryOnly && job.level === 1 && settings.withPreset !== "raw" && sameSummaryModel && !identities
        const liveWorkshopPrefix = transcriptSummary && liveCompactionPrefix
        const liveReplyCompaction =
          !transcriptSummary && liveCompactionPrefix && useNativeCompaction && onDemandNativeSupported
        const sources =
          // A story's shared compaction cannot read private reminders through Workshop history.
          liveWorkshopPrefix
            ? sqlSources(sql, {
                userId,
                chatId: job.chatId,
                next: true,
                cut: job.lastSlotId,
                summaryBefore,
                partialBatch: true,
                ...(context ? stageOptions : { workshopHistory: true as const }),
                ...(job.modelJson
                  ? { modelOverride: JSON.parse(job.modelJson) as { connection: string; model: string } }
                  : {})
              })
            : baseSources
        // Who the range's messages were written with, not the chat's cast now (ARCHITECTURE §16).
        const cast = yield* rangeCast(sql, userId, job.chatId, chain, events)
        // What it compacts, as the planner counts it, recorded with the summary (Summaries tab).
        const inputTokens =
          job.level > 1
            ? undefined
            : yield* Effect.flatMap(AssemblySources, (base) => resolveSummaryModel(base, state.modelBindings)).pipe(
                Effect.provide(sources.layer),
                Effect.flatMap(({ model }) =>
                  model
                    ? Effect.map(
                        context
                          ? stageCosts(sources, chain, model, !context.stageId, excluded, identities)
                          : costed(userId, job.chatId, chain, model),
                        (slots) => slots.reduce((n, s) => n + slotCost(s), 0)
                      )
                    : Effect.succeed(undefined)
                ),
                Effect.catchTag("AssemblyFailed", () => Effect.succeed(undefined))
              )
        const [pinned] = yield* sql<{
          prefix_json: string | null
        }>`SELECT prefix_json FROM summarization_jobs WHERE id=${jobId}`
        const saved = !context && pinned?.prefix_json ? (JSON.parse(pinned.prefix_json) as SummaryPrefix) : undefined
        const prefix =
          saved && (!excluded.length || (saved.noteInputs && !saved.noteInputs.some((id) => excluded.includes(id))))
            ? saved
            : undefined
        const selector = assembler.summaryStyles.get("settings")
        if (!selector)
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: "Summary style selection is unavailable."
          })
        const style = selector.select(state.lcm.style ?? defaults.lcm?.style)
        const outputInstruction = instructions === undefined ? undefined : instructions[style]
        if (instructions !== undefined && (!Object.hasOwn(instructions, style) || outputInstruction === undefined))
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: `Summary strategy ${style} is unavailable.`
          })
        const clipTokens = job.clipTokens
        let liveWorkshopAgent:
          | { readonly instructions: string; readonly facts?: WorkshopFacts; readonly tools: ReadonlyArray<FrozenTool> }
          | undefined
        let liveReplyTools: ReadonlyArray<FrozenTool> = []
        let liveJavaScript: JavaScriptAssembly | undefined
        let precedingSlotId: string | null = null
        if (liveCompactionPrefix && useNativeCompaction && onDemandNativeSupported) {
          const compPath = yield* activePathSlots(sql, job.chatId, job.lastSlotId)
          const firstIdx = compPath.findIndex((p) => p.slotId === job.firstSlotId)
          if (firstIdx > 0) {
            for (let i = firstIdx - 1; i >= 0; i--) {
              if (compPath[i]!.visibleVersionId !== null) {
                precedingSlotId = compPath[i]!.slotId
                break
              }
            }
          }
        }
        if (context && liveCompactionPrefix) {
          // A combined rollout snapshot contains the union of every stage's tools. Only the
          // captured request for this selected stage is eligible for a live-prefix summary.
          const versions = chain.flatMap((s) => (s.versionId ? [s.versionId] : []))
          const [capture] = yield* sql<{ sent_context_json: string | null; sent_context_blob: Uint8Array | null }>`
            SELECT p.sent_context_json,p.sent_context_blob FROM json_each(${JSON.stringify(versions)}) j
            JOIN versions v ON v.id=j.value
            JOIN stage_rollouts sr ON sr.version_id=v.id AND sr.stage_id=${context.stageId}
              AND sr.workflow_key=${context.workflowKey} AND sr.continuity='persistent'
            JOIN rollout_payloads p ON p.rollout_id=sr.rollout_id
            ORDER BY j.key DESC LIMIT 1`
          if (capture) {
            const wire = yield* hydratePayloadValue<import("../assembler/types.ts").WireContext>(
              sql,
              capture.sent_context_json,
              capture.sent_context_blob
            ).pipe(Effect.orElseSucceed(() => null))
            const declared = wire?.stages?.[context.stage.id]?.toolDeclarations
            if (declared)
              liveReplyTools = (declared.attempts[declared.latest] ?? []).flatMap((id) => {
                const json = declared.definitions[id]
                if (!json) return []
                const tool = JSON.parse(json) as import("../providers/requestTools.ts").CapturedTool
                return tool.parameters !== undefined && !tool.loadedBy
                  ? [
                      {
                        name: tool.name,
                        label: tool.name,
                        effect: "read" as const,
                        description: tool.description,
                        parameters: tool.parameters
                      }
                    ]
                  : []
              })
          }
        }
        if (liveWorkshopPrefix || (liveReplyCompaction && !context)) {
          const rolloutKind = liveWorkshopPrefix ? "workshop" : "generation"
          // `turn`: a message's own run, not a background stage or subagent it started.
          const newestRun = (turn: boolean) =>
            sql<{
              spawned_by_rollout_id: string | null
              context_snapshot_json: string | null
              context_snapshot_blob: Uint8Array | null
              sent_context_json: string | null
              sent_context_blob: Uint8Array | null
            }>`
            SELECT r.spawned_by_rollout_id, p.context_snapshot_json, p.context_snapshot_blob,
              p.sent_context_json, p.sent_context_blob
            FROM rollouts r JOIN rollout_payloads p ON p.rollout_id = r.id
            WHERE r.chat_id = ${job.chatId} AND r.kind = ${rolloutKind} AND r.status NOT IN ('created', 'running')
              ${turn ? sql`AND r.spawned_by_rollout_id IS NULL` : sql``}
            ORDER BY r.started_at DESC, r.id DESC LIMIT 1`.pipe(Effect.map((rows) => rows[0]))
          const snapshotOf = (run: Effect.Success<ReturnType<typeof newestRun>>) =>
            run
              ? hydratePayloadValue<
                  ToldSnapshot & {
                    readonly request?: {
                      readonly agent?: { readonly instructions?: string; readonly facts?: WorkshopFacts }
                    }
                    readonly agent?: { readonly tools?: ReadonlyArray<FrozenTool> }
                  }
                >(sql, run.context_snapshot_json, run.context_snapshot_blob).pipe(Effect.orElseSucceed(() => null))
              : Effect.succeed(null)
          const latestRollout = yield* newestRun(false)
          const prevSnap = yield* snapshotOf(latestRollout)
          if (liveWorkshopPrefix) {
            // The definitions the run was sent: its cached prefix starts with them.
            const wire = prevSnap?.agent?.javaScript?.wire ?? null
            const ranWith = prevSnap?.agentAssembly?.javaScript
            if (ranWith?.guidance !== undefined) liveJavaScript = ranWith
            const saved = prevSnap?.agentAssembly ?? prevSnap?.request?.agent
            liveWorkshopAgent = {
              instructions: saved?.instructions ?? "",
              ...(saved?.facts ? { facts: saved.facts } : {}),
              tools: offeredTools(prevSnap?.agent?.tools ?? [], [], wire, wire?.tool)
            }
          } else {
            // Only a Reply's record says how the story's prefix was sent, whatever its turn started
            // after it. The snapshot of a turn of several stages has all of their tools, so the Reply's
            // own offer is in its plan (`offered`). Without a plan the tools are the snapshot's.
            const spawned = latestRollout !== undefined && latestRollout.spawned_by_rollout_id !== null
            const turn = spawned ? yield* newestRun(true) : latestRollout
            const turnSnap = spawned ? yield* snapshotOf(turn) : prevSnap
            const record = yield* sentReplyJavaScript(
              turnSnap,
              hydratePayloadValue<SentRecords>(sql, turn?.sent_context_json, turn?.sent_context_blob),
              turnSnap?.agent?.stageId
            )
            const wire = record?.wire ?? null
            liveReplyTools = wire
              ? offeredTools(record?.offered ?? turnSnap?.agent?.tools ?? [], [], wire, wire.tool)
              : (prevSnap?.agent?.tools ?? [])
            const told = javaScriptAssembly(record).javaScript
            if (told?.guidance !== undefined) liveJavaScript = told
          }
        }
        const transcript =
          transcriptSummary && !liveWorkshopPrefix
            ? yield* Effect.gen(function* () {
                if (job.level > 1)
                  return children.map((s) => ({
                    role: "user" as const,
                    content: JSON.stringify({ summary: s.id, content: s.content })
                  }))
                const { model } = yield* Effect.flatMap(AssemblySources, (base) =>
                  resolveSummaryModel(base, state.modelBindings)
                ).pipe(Effect.provide(sources.layer))
                const transcripts = yield* workshopTranscript(
                  sql,
                  userId,
                  job.chatId,
                  chain.flatMap((s) => (s.versionId ? [s.versionId] : [])),
                  prepareTextTokens(assembler.textCounters.list(), model),
                  model?.context
                )
                return chain.map((s) => {
                  const material = s.versionId ? transcripts.get(s.versionId) : undefined
                  return {
                    role: "user" as const,
                    content: JSON.stringify({
                      message: s.position + 1,
                      version: s.versionId,
                      text: s.content,
                      ...(material?.library ? { library: material.library } : {}),
                      transcript: material?.transcript ?? null
                    })
                  }
                })
              })
            : undefined
        const built = yield* assembler
          .assemble({
            now: prefix?.inputs.now ?? Date.now(),
            timeZone: prefix?.inputs.timeZone ?? "UTC",
            frozen: prefix?.frozen ?? {},
            random: Math.random,
            summarizing: true,
            ...(context
              ? {
                  agent: context.agent,
                  noteAgent: context.noteAgent,
                  stageSummaryState: {
                    workflowBinding: state.workflowBinding!,
                    modelBindings: state.modelBindings,
                    lcm: state.lcm,
                    thinkingSettings: state.thinkingSettings
                  }
                }
              : {}),
            ...(liveWorkshopAgent
              ? {
                  agent: {
                    instructions: liveWorkshopAgent.instructions,
                    ...(liveWorkshopAgent.facts ? { facts: liveWorkshopAgent.facts } : {}),
                    speakerCardOnly: false,
                    workshop: true
                  }
                }
              : {}),
            ...(liveJavaScript ? { javaScript: liveJavaScript } : {}),
            summaryClipTokens: clipTokens,
            summaryInstruction: {
              target: job.target,
              ...(outputInstruction === undefined ? {} : { output: outputInstruction }),
              ...(children.length ? { range: { from: children[0]!.from, to: children.at(-1)!.to } } : {})
            },
            summaryJob: {
              id: jobId,
              ...(excluded.length ? { excludedNotes: excluded } : {}),
              ...(token
                ? {
                    stageInputs: yield* stageInputStamp(
                      sql,
                      token,
                      chain.flatMap((s) => (s.versionId ? [s.versionId] : []))
                    )
                  }
                : {}),
              clipTokens,
              inputs: job.level > 1 ? [] : chain.map(slotInput),
              ...(inputTokens === undefined ? {} : { inputTokens }),
              ...(job.level > 1
                ? { children: children.map((c) => ({ summaryId: c.id, revisionId: c.revisionId })) }
                : {}),
              tail:
                settings.tail ??
                (transcriptSummary
                  ? WORKSHOP_SUMMARY_INSTRUCTION
                  : BUILTIN_SUMMARY_INSTRUCTION +
                    (context ? " Include this agent’s tool findings, handoffs, decisions and unfinished work." : "")),
              ...(transcriptSummary ? { workshop: true } : {}),
              ...(sameSummaryModel ? { sameReplyModel: true } : {}),
              ...(useNativeCompaction && onDemandNativeSupported && liveCompactionPrefix
                ? { providerCompaction: true, precedingSlotId }
                : {}),
              ...(liveWorkshopAgent?.tools.length
                ? { workshopTools: liveWorkshopAgent.tools }
                : liveReplyTools.length
                  ? { workshopTools: liveReplyTools }
                  : {}),
              ...(transcript ? { workshopTranscript: transcript } : {}),
              style,
              ...(settings.withPreset === "raw" ? { withPreset: false } : {}),
              ...(prefix ? { prefix } : {}),
              ...(identities ? { audience: identities } : {}),
              ...(cast ? { cast } : {})
            }
          })
          .pipe(Effect.provide(sources.layer))

        const rendered = new Set(
          built.pieces
            .filter((p) => p.source.kind === "message" && p.messages.length > 0)
            .map((p) => (p.source.kind === "message" ? p.source.version : ""))
        )
        const sent = built.lcm?.selected.slice(-children.length || undefined) ?? []
        if (
          !transcriptSummary &&
          (job.level === 1
            ? chain.some((s) => s.versionId && !rendered.has(s.versionId))
            : sent.length !== children.length ||
              sent.some((s, n) => s.id !== children[n]!.id || s.revision !== children[n]!.revisionId))
        )
          return yield* new AssemblyFailed({
            reason: "budget",
            message:
              job.level === 1
                ? "The summary request cannot render its whole declared chunk."
                : "The condensation request cannot render exactly its declared parts."
          })
        if (!transcriptSummary && built.lcm?.omitted.length)
          return yield* new AssemblyFailed({
            reason: "budget",
            message: "The summary request cannot render its whole declared chunk."
          })
        // Prefix material is a real input too. Later corrections must invalidate dependent leaves.
        const stagePrior = token
          ? built.pieces.flatMap((p) =>
              p.messages.length &&
              p.source.kind === "summary" &&
              !children.some((c) => c.id === (p.source as { id: string }).id)
                ? [{ id: p.source.id, revision: p.source.revision }]
                : []
            )
          : []
        // A legacy prefix may be reused while everything is public. Its descendants
        // still cannot prove the absence of a note that becomes private later.
        const direct = prefix && prefix.noteInputs === undefined ? null : (built.noteInputs ?? [])
        const noteInputs = yield* combinedNotes(sql, direct, [
          ...new Set([
            ...children.map((s) => s.id),
            ...built.pieces.flatMap(({ messages, source }) =>
              messages.length && source.kind === "summary" ? [source.id] : []
            )
          ])
        ])
        const dependencies = { noteInputs, ...(stagePrior.length ? { stagePrior } : {}) }
        const snapshot: ContextSnapshot = {
          ...built,
          sources: sources.pins(),
          summaryJob: { ...built.summaryJob!, ...dependencies },
          ...(built.summaryAssembly
            ? { summaryAssembly: { ...built.summaryAssembly, job: { ...built.summaryAssembly.job, ...dependencies } } }
            : {})
        }
        const taken = yield* fitSummaryOutput(snapshot)
        const wire = taken.inputs.model ? wireContext(taken.request, taken.inputs.model) : undefined
        return {
          snapshot: JSON.stringify({ ...taken, ...(wire ? { wire } : {}) }),
          generation: JSON.stringify({
            ...generationOf(taken),
            inspection: yield* inspectionInputs(sql, userId, taken, assembler)
          }),
          used: usedEntries(taken),
          from: chain[0]!.position + 1,
          to: chain.at(-1)!.position + 1
        }
      }).pipe(inJobFork(sql, jobId), query("AssembleSummary"), (effect) => withAssemblyModules(assembler, effect))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
