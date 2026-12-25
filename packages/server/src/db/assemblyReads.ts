import { combinedNotes } from "./lcmNotes.ts"
import { createHash } from "node:crypto"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { nativeCompactionStrategy } from "../providers/compaction.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import { stageInputStamp } from "./stageInputs.ts"
import { hiddenParts } from "./rows.ts"
import { sectionsPrefix } from "@dreamspan/shared/replySections.ts"
import { modelName } from "@dreamspan/shared/cardNames.ts"
import { makeExternalMediaReadHandlers } from "./externalMedia.ts"
import { makeSavedMediaReadHandlers } from "./savedMedia.ts"
import { makeCustomCssReadHandlers } from "./customCssFiles.ts"
import type { ContinuousSnapshot } from "../agent/continuity.ts"
import type { FrozenTool } from "../agent/tools.ts"
import type { NextRun } from "../chat/nextOffer.ts"
import type { CapturedRequestTools } from "../providers/requestTools.ts"
import { prepareTextTokens } from "../assembler/textTokens.ts"
import { tokensOf } from "../assembler/st.ts"
import { calibratedCount, textDisplay } from "./textDisplay.ts"
import { fitSummaryOutput } from "../lcm/requestBudget.ts"
import { presetContext } from "./presetContext.ts"
import { cacheExpiry } from "./cacheExpiry.ts"
import { hydratePayloadValue, sentWire } from "./rolloutPayloadCodec.ts"
import { inFork, viewAt, thinkingHiddenSql, withFork } from "./forkState.ts"
// Context assembly and rebuilding in the reader workers (ARCHITECTURE §15).
import { Effect, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { withAssemblyModules } from "../assembler/modules.ts"
import { type PreparedRewrite, WorkerAssembler } from "../assembler/assembler.ts"
import type { ChatId, EntityId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import type { ThinkingHealth } from "@dreamspan/shared/thinkingSends.ts"
import { eventApplies, forkAt, originalSql } from "./forkState.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { DEFAULT_MAX_IMAGES } from "../assembler/images.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { applyDrafts, newCardDoc } from "@dreamspan/shared/editing.ts"
import type { CardDoc } from "@dreamspan/shared/docs/card.ts"
import { PresetAgentDefaults } from "@dreamspan/shared/docs/preset.ts"
import { withEndOfRequest } from "@dreamspan/shared/presetConditions.ts"
import type { ReplySections } from "@dreamspan/shared/replySections.ts"
import { BUILTIN_PRESET_LABEL } from "@dreamspan/shared/generation.ts"
import type { EffectivePreset } from "@dreamspan/shared/inspectorApi.ts"
import { wireContext } from "../assembler/wire.ts"
import {
  lastBreakpoint,
  prefixChange,
  speakerPrefixChange,
  tokensBetween,
  withSentGuidance
} from "../assembler/warmth.ts"
import { javaScriptGuidance } from "../assembler/javaScriptPrompt.ts"
import { bestEffortCache, documentedCacheMinimum } from "../providers/cachePolicy.ts"
import { nextImages, estimateImage } from "../assembler/imageTokens.ts"
import { budgetOrigins } from "../assembler/budget.ts"
import { describer, inspectionInputs, requestToolDisplay } from "./inspectorReads.ts"
import { requestViewCounted } from "./requestView.ts"
import { requestSize, requestTotal, requestView } from "./requestView.ts"
import { draftSources } from "./draftSources.ts"
import type { Assembler } from "../assembler/assembler.ts"
import type { ContextSource } from "@dreamspan/shared/inspectorApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import {
  ASSEMBLER_VERSION,
  AssemblyFailed,
  type ContextSnapshot,
  type ModelInput,
  type WireContext,
  generationOf,
  historyLeafOf
} from "../assembler/types.ts"
import type { RequestImage } from "../assembler/types.ts"
import { builtinPreset, sqlSources, readImageTokenFacts } from "./assemblySources.ts"
import { previousStartIn, selectedStageRun } from "./historyStart.ts"
import { historyGap, sentSummaryNotes } from "./historyGap.ts"
import { displayThrough } from "./displayPath.ts"
import { readDefaults, readGlobalRegex } from "./generationSettings.ts"
import {
  type LastRequest,
  nextJavaScript,
  shownLeaf,
  toldAssembly,
  type ToldRun,
  type SentRecords,
  sentReplyJavaScript,
  type ToldSnapshot
} from "./nextJavaScript.ts"
import { readWorkflowThinkingInfo } from "./workflowReads.ts"
import { readCardPromptUse, readLorebookPresets } from "./lorebookSettings.ts"
import { makeDisplayPrefsReadHandlers } from "./displayPrefs.ts"
import { makeSourcePrefsReadHandlers } from "./sourcePrefs.ts"
import { makeCardOriginReadHandlers } from "./cardOrigins.ts"
import { makeTokenCountingReadHandlers } from "./tokenCounting.ts"
import { makeDecisionReadHandlers } from "./decisions.ts"
import { makeAwayMarkReadHandlers } from "./awayMarks.ts"
import { makeStateMarkReadHandlers } from "./stateMarks.ts"
import { NextRequestUnbuilt, type ReadOps } from "./ops.ts"
import { usedEntries } from "./usedEntries.ts"
import { query } from "./tx.ts"
import { readingOnce } from "./lcmReads.ts"
import { personaInStory, workshopDefaultsOf, workshopSpeaker } from "./workshopDefaults.ts"
import { defaultSeed } from "./workshopSeeds.ts"
import { unchanged } from "../assembler/scriptSources.ts"

/** Freeze the prefix in the same read as the request. A later settings read can already
 * see a replaced background attempt. Include runs inherited from original versions on a fork. */
const stageNativePrefix = (sql: SqlClient.SqlClient, snapshot: ContextSnapshot, workflowKey: string, stageId: string) =>
  Effect.gen(function* () {
    const { chatId, slotId, leafSlotId, contextView, viewer, viewerAliases, stretchViewers } = snapshot.inputs
    const path = leafSlotId === null ? [] : yield* activePathSlots(sql, chatId, leafSlotId)
    const inputs = path.flatMap((p) =>
      p.visibleVersionId === null ? [] : [{ slotId: p.slotId, versionId: p.visibleVersionId, amendCount: p.amendCount }]
    )
    const versions = path.flatMap((p) => (p.shownVersionId === null ? [] : [p.shownVersionId]))
    const stage = yield* stageInputStamp(sql, stageToken(workflowKey, stageId), versions)
    const attempts =
      yield* sql`SELECT ${selectedStageRun(sql, stageId, workflowKey, "persistent", sql`sr.rollout_id`)} AS run
      FROM json_each(${JSON.stringify(versions)}) j JOIN versions v ON v.id = j.value
        JOIN versions o ON o.id = ${sql.literal(originalSql("v"))} ORDER BY j.key`
    const stamp = createHash("sha256")
      .update(
        JSON.stringify([
          chatId,
          slotId,
          stage,
          attempts,
          inputs,
          contextView,
          viewer,
          viewerAliases,
          stretchViewers,
          snapshot.lcm?.selected,
          snapshot.request
        ])
      )
      .digest("hex")
    return { stamp, inputs }
  })

// Estimate and inspect the same inherited sections as dispatch. The tool offer and its
// capability facts are only known at dispatch, so leave that part empty in the preview.
const workshopPreview = (kind: string, builtin = true) => ({
  instructions: "",
  speakerCardOnly: false,
  workshop: true,
  ...(builtin && chatKinds.get(kind)?.planner === "workshop" ? { facts: { capabilities: "" } } : {})
})

/** How many generating replies' prepared rewrites a worker keeps, and for how long unused. */
const LIVE_MAX = 32
const LIVE_IDLE_MS = 10 * 60_000

/**
 * What the next request's estimate says of it, for a saved chat's next reply and a chat not sent
 * yet alike: why it can't be built, the model and preset it uses, and its budget with the
 * request counted by the model's local tokenizer (an approximation where it has none).
 */
const estimateOf = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  assembler: Assembler,
  next: ContextSnapshot | AssemblyFailed,
  sources: Pick<ReturnType<typeof sqlSources>, "chosenModel" | "resolvedModel">,
  now: number,
  link?: (source: ContextSource) => ContextSource
) =>
  Effect.gen(function* () {
    // The next request's one count (the request view's: the messages as the API is sent them,
    // calibrated), which the boundary line, the context chip, the cache chip and the preview read.
    const view =
      next instanceof AssemblyFailed || !next.inputs.model
        ? null
        : yield* requestViewCounted(sql, userId, assembler, next, next.inputs.model, now, link)
    const displayTokens =
      next instanceof AssemblyFailed || view !== null
        ? null
        : yield* textDisplay(
            sql,
            userId,
            next.inputs.model,
            assembler,
            next.request.messages.map((m) => m.content + (m.name ?? ""))
          )
    const budget = next.contextBudget
    const preset = next instanceof AssemblyFailed ? next.preset : next.inputs.preset
    const [presetRef] = preset?.ref
      ? yield* sql<{ label: string }>`SELECT r.label FROM entity_refs r JOIN entities e ON e.id = r.entity_id
          WHERE r.id = ${preset.ref} AND e.owner_user_id = ${userId}`
      : []
    const presetName = presetRef?.label ?? (preset?.scope === "builtin" ? BUILTIN_PRESET_LABEL : "Unnamed")
    // The model by name, as the panel shows it: also a hidden one, which is still used.
    const chosen = sources.chosenModel()
    const resolved = sources.resolvedModel()
    const [named] = chosen
      ? yield* sql<{ connection_name: string; model_key: string | null; hidden: number | null }>`
          SELECT c.name AS connection_name, m.model_key, m.hidden
          FROM connections c LEFT JOIN models m ON m.id = ${chosen.model} AND m.connection_id = c.id
          WHERE c.id = ${chosen.connection} AND c.owner_user_id = ${userId}
            AND c.deleted_at IS NULL AND c.purged_at IS NULL`
      : []
    const estimate = {
      assemblyError: next instanceof AssemblyFailed ? next.message : null,
      assemblyErrorReason: next instanceof AssemblyFailed ? next.reason : null,
      presetContext: next instanceof AssemblyFailed ? null : yield* presetContext(sql, userId, next),
      ...(chosen === undefined
        ? {}
        : {
            model: chosen && {
              connection: chosen.connection,
              model: chosen.model,
              connectionName: named?.connection_name ?? null,
              modelKey: named?.model_key ?? null,
              hidden: named?.hidden === 1,
              scope: chosen.scope,
              // Whether Continue can use it (a prefill), as the next request would read it.
              ...(resolved
                ? {
                    prefill: resolved.prefill,
                    vision: resolved.vision,
                    maxImages: resolved.maxImages,
                    ...(resolved.continueUnavailable ? { continueUnavailable: resolved.continueUnavailable } : {})
                  }
                : {})
            }
          }),
      preset: preset ? { ref: preset.ref, name: presetName, scope: preset.scope as EffectivePreset["scope"] } : null,
      budget:
        budget && preset
          ? {
              ...budget,
              ...(view !== null
                ? { countedInput: requestTotal(view.request), tokenizer: view.request.tokenizer }
                : displayTokens && !(next instanceof AssemblyFailed)
                  ? {
                      countedInput:
                        displayTokens.counts.reduce(
                          (n, c) => n + c,
                          next.request.messages.filter((m) => m.content).length * 3
                        ) + next.request.messages.reduce((n, m) => n + tokensOf({ content: "", images: m.images }), 0),
                      tokenizer: displayTokens.tokenizer
                    }
                  : {}),
              presetName,
              builtinPreset: preset.scope === "builtin",
              origins: budgetOrigins(
                resolved ?? null,
                next instanceof AssemblyFailed ? undefined : next.request.samplers.max_tokens
              )
            }
          : null
    }
    return { estimate, view }
  })

/** The chat's last request that reached its provider, on any branch: what the provider's cache may hold. */
const lastRequestOf = (sql: SqlClient.SqlClient, userId: UserId, chatId: ChatId) =>
  sql<{
    rollout_id: string
    leaf_slot_id: string | null
    started_at: number
    cache_read: number | null
    cache_write: number | null
    model_id: string | null
    sent_context_json: string | null
    sent_context_blob: Uint8Array | null
    snapshot: string | null
    snapshot_blob: Uint8Array | null
  }>`
  SELECT r.id AS rollout_id, r.leaf_slot_id, q.started_at, q.cache_read, q.cache_write, q.model_id,
    p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob,
    p.sent_context_json, p.sent_context_blob
  FROM llm_requests q JOIN rollout_payloads p ON p.rollout_id = q.rollout_id
    -- A decision model's request (the scene check, say) is no chat request: its snapshot has
    -- no request messages or breakpoints, and it warms no cache the next reply reads. Nor
    -- does a subagent's: its own instructions and task make a prefix no reply shares.
    JOIN rollouts r ON r.id = q.rollout_id AND r.kind <> 'decision' AND r.spawned_by_rollout_id IS NULL
  WHERE q.chat_id = ${chatId} AND q.owner_user_id = ${userId}
    AND (q.status IN ('running', 'complete') OR q.first_token_at IS NOT NULL)
  ORDER BY q.started_at DESC, q.id DESC LIMIT 1`.pipe(Effect.map((rows) => rows[0]))

/** What planning the assembled request's turn needs of it (chat/nextOffer.ts). */
const nextRunOf = (
  { inputs: { speaker, cards, model } }: ContextSnapshot,
  told: ToldRun,
  models: NextRun["models"]
): NextRun => ({ speaker, cards, model, models, told })

/** Its sent context as stored, which may hold no request (`sentWire`). Decoded when first asked for, once. */
const lastSentOf = (sql: SqlClient.SqlClient, last: Effect.Success<ReturnType<typeof lastRequestOf>>) =>
  Effect.cached(hydratePayloadValue<WireContext & SentRecords>(sql, last?.sent_context_json, last?.sent_context_blob))
const toldRequest = (
  last: Effect.Success<ReturnType<typeof lastRequestOf>>,
  snapshot: ContextSnapshot | null,
  sent: LastRequest["sent"]
): LastRequest | null =>
  last
    ? {
        rolloutId: last.rollout_id,
        leafSlotId: last.leaf_slot_id,
        startedAt: last.started_at,
        snapshot,
        sent
      }
    : null

export const makeAssemblyReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const assembler = yield* WorkerAssembler
  /** Prepared rewrites of replies generating now (`RewriteLive`), least recently used first. */
  const live = new Map<string, { readonly prepared: PreparedRewrite; used: number }>()
  const handlers = {
    ...(yield* makeDisplayPrefsReadHandlers),
    ...(yield* makeExternalMediaReadHandlers),
    ...(yield* makeSavedMediaReadHandlers),
    ...(yield* makeCustomCssReadHandlers),
    ...(yield* makeSourcePrefsReadHandlers),
    ...(yield* makeCardOriginReadHandlers),
    ...(yield* makeTokenCountingReadHandlers),
    ...(yield* makeDecisionReadHandlers),
    ...(yield* makeAwayMarkReadHandlers),
    ...(yield* makeStateMarkReadHandlers),
    RoleProjections: () => assembler.projectionOptions,
    MergeLayouts: () => assembler.mergeLayoutOptions,
    ContextViews: () => assembler.contextViewOptions,
    AssembleContext: ({
      userId,
      chatId,
      slotId,
      versionId,
      forkId,
      now,
      timeZone,
      frozen,
      partialBatch,
      model,
      preset,
      includeVersionState,
      workflowKey,
      thinkingOverrides,
      agent,
      decisions,
      noteAgent
    }) =>
      Effect.gen(function* () {
        const [thinkingRow] = yield* sql<{ value_json: string }>`
          SELECT value_json FROM state_events e
          WHERE chat_id = ${chatId} AND slot_id IS NULL AND scope IS NULL AND key = 'thinking.settings'
            AND ${eventApplies(sql, forkId ?? (yield* forkAt(sql, chatId, slotId)), "e")}
          ORDER BY seq DESC LIMIT 1`
        const thinkingChat = thinkingRow ? JSON.parse(thinkingRow.value_json) : null
        const thinkingDefs = (yield* readDefaults(sql, userId)).thinkingDefaults ?? null
        const resolvedMode = resolveThinkingPreservation(Boolean(agent?.workshop), thinkingChat, thinkingDefs)
        const effectiveContinuity = agent?.stageContinuity ?? thinkingOverrides?.continuity ?? resolvedMode.continuity
        const persistent = effectiveContinuity === "persistent"
        const sources = sqlSources(sql, {
          userId,
          chatId,
          slotId,
          versionId,
          ...(partialBatch === undefined ? {} : { partialBatch }),
          ...(includeVersionState ? { includeVersionState: true } : {}),
          ...(agent?.workshop ? { workshopHistory: true } : {}),
          ...(persistent ? { persistentHistory: true } : {}),
          ...(agent?.stageId ? { stageId: agent.stageKind === "reply" ? "" : agent.stageId } : {}),
          ...(agent?.stageKind ? { stageKind: agent.stageKind } : {}),
          ...(workflowKey === undefined ? {} : { workflowKey }),
          ...(agent?.stagePosition === "downstream" || agent?.stagePosition === "background_post"
            ? { afterReply: true }
            : {}),
          ...(model === undefined ? {} : { modelOverride: model }),
          ...(preset === undefined ? {} : { presetOverride: preset })
        })
        return yield* assembler
          .assemble({
            now,
            timeZone,
            frozen: frozen ?? {},
            random: Math.random,
            ...(thinkingOverrides ? { thinkingOverrides } : {}),
            ...(agent ? { agent } : {}),
            ...(noteAgent === undefined ? {} : { noteAgent }),
            ...(decisions ? { decisions } : {})
          })
          .pipe(
            Effect.provide(sources.layer),
            Effect.flatMap(({ loreDecision, ...built }) =>
              Effect.gen(function* () {
                const snapshot: ContextSnapshot = {
                  ...built,
                  sources: sources.pins(),
                  ...(built.inputs.model ? { wire: wireContext(built.request, built.inputs.model) } : {})
                }
                const inspection = yield* inspectionInputs(sql, userId, snapshot, assembler)
                const stageId = agent?.stageKind === "stage" ? agent.stageId : ""
                const noteInputs =
                  persistent && agent && !agent.workshop
                    ? yield* combinedNotes(
                        sql,
                        snapshot.noteInputs ?? [],
                        snapshot.lcm?.selected.map((s) => s.id) ?? [],
                        snapshot.request.providerCompaction?.id
                      )
                    : snapshot.noteInputs
                const prefix =
                  persistent &&
                  workflowKey &&
                  agent &&
                  !agent.workshop &&
                  stageId !== undefined &&
                  snapshot.inputs.model &&
                  nativeCompactionStrategy(snapshot.inputs.model)?.mode === "on_demand"
                    ? yield* stageNativePrefix(sql, snapshot, workflowKey, stageId)
                    : undefined
                return {
                  snapshot: JSON.stringify(snapshot),
                  generation: JSON.stringify({
                    ...generationOf(snapshot),
                    inspection,
                    stageNativePrefix: prefix,
                    noteInputs: noteInputs ?? undefined
                  }),
                  used: usedEntries(snapshot),
                  message: (snapshot.sources?.target.depth ?? 0) + 1,
                  ...(loreDecision ? { loreDecision } : {})
                }
              })
            )
          )
      }).pipe(readingOnce, inFork(sql, chatId, forkId, slotId), query("AssembleContext")),

    RebuildContext: ({ userId, snapshot: json, thinkingForkId, javaScript }) =>
      Effect.gen(function* () {
        const stored = JSON.parse(json) as ContinuousSnapshot
        let taken = stored.continuity?.prefix ?? stored
        if ((taken.assemblerVersion ?? 0) !== ASSEMBLER_VERSION) {
          return {
            _tag: "EarlierAssemblerVersion" as const,
            assemblerVersion: taken.assemblerVersion ?? 0,
            currentVersion: ASSEMBLER_VERSION,
            storedSnapshot: json
          }
        }
        if (!taken.sources) {
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: "The context can't be built again: it was taken before contexts pinned what they read."
          })
        }
        if (thinkingForkId !== undefined) {
          const [branch] = yield* sql`SELECT f.id FROM forks f JOIN chats c ON c.id=f.chat_id
            WHERE f.id=${thinkingForkId} AND c.id=${taken.inputs.chatId} AND c.owner_user_id=${userId}
              AND c.deleted_at IS NULL AND f.deleted_at IS NULL`
          if (!branch) return yield* new NotFound({ entity: "branch", id: thinkingForkId })
          const ids = [...new Set(taken.sources.history.flatMap((h) => h.entries.map((e) => e.versionId)))]
          const continued = taken.sources.target.continues
          if (continued) ids.push(continued.version)
          const choices = ids.length
            ? yield* sql<{ id: string; hidden: number; reply_sections: string | null }>`
            SELECT v.id, ${withFork(sql, thinkingForkId, (f) => thinkingHiddenSql(f, "o.id"))} AS hidden, v.reply_sections
            FROM version_records v JOIN versions o ON o.id=CASE WHEN v.fork_id IS NULL THEN v.id ELSE v.source_version_id END
            JOIN slots s ON s.id=v.slot_id WHERE s.chat_id=${taken.inputs.chatId} AND v.id IN ${sql.in(ids)}`
            : []
          const byId = new Map(choices.map((c) => [c.id, c]))
          let changed = false
          const history = taken.sources.history.map((h) => ({
            ...h,
            entries: h.entries.map((e) => {
              const hidden = hiddenParts(byId.get(e.versionId)?.hidden)
              if (hidden.includes("sections") === !!e.thinkingHidden?.includes("sections")) return e
              changed = true
              return { ...e, thinkingHidden: hidden }
            })
          }))
          let target = taken.sources.target
          const choice = continued ? byId.get(continued.version) : undefined
          if (continued && choice && (choice.hidden & 2) !== 0 && choice.reply_sections) {
            const prefix = sectionsPrefix(JSON.parse(choice.reply_sections) as ReplySections)
            if (continued.text.startsWith(prefix)) {
              changed = true
              target = { ...target, continues: { ...continued, text: continued.text.slice(prefix.length) } }
            }
          }
          if (!changed && javaScript === undefined) return { _tag: "Rebuilt" as const, snapshot: json }
          taken = { ...taken, sources: { ...taken.sources, target, history } }
        }
        if (javaScript !== undefined && taken.agentAssembly) {
          const { javaScript: _was, ...agent } = taken.agentAssembly
          taken = { ...taken, agentAssembly: { ...agent, ...(javaScript ? { javaScript } : {}) } }
        }
        const { inputs } = taken
        const sources = sqlSources(
          sql,
          { userId, chatId: inputs.chatId as ChatId, slotId: inputs.slotId, versionId: inputs.versionId },
          { pins: taken.sources!, inputs }
        )
        const built = yield* assembler
          .assemble({
            now: inputs.now,
            timeZone: inputs.timeZone,
            frozen: taken.frozen,
            ...(taken.historyStart?.state?.lcm === undefined ? { legacyHistoryStart: true } : {}),
            random: Math.random,
            ...(taken.agentAssembly ? { agent: taken.agentAssembly } : {}),
            ...(taken.javaScriptAssembly ? { javaScript: taken.javaScriptAssembly } : {}),
            ...(taken.noteAgent === undefined ? {} : { noteAgent: taken.noteAgent }),
            ...(taken.decisionAssembly ? { decisions: taken.decisionAssembly } : {}),
            ...(taken.summaryJob
              ? {
                  summarizing: true,
                  summaryClipTokens: taken.summaryJob.clipTokens,
                  summaryJob: taken.summaryAssembly?.job ?? taken.summaryJob,
                  ...(taken.summaryAssembly?.instruction
                    ? { summaryInstruction: taken.summaryAssembly.instruction }
                    : {}),
                  summarySamplers: taken.summaryAssembly?.samplers ?? taken.request.samplers
                }
              : {}),
            ...(taken.loreFallback ? { loreFallback: taken.loreFallback } : {})
          })
          .pipe(Effect.provide(sources.layer))
        const { loreDecision: _asked, ...assembled } = built
        const rebuilt = taken.summaryJob
          ? yield* fitSummaryOutput(assembled, taken.request.samplers.max_tokens)
          : assembled
        // What the run was sent and what the inspector shows of it follow a changed prompt.
        const told =
          javaScript === undefined
            ? undefined
            : {
                ...(rebuilt.inputs.model ? { wire: wireContext(rebuilt.request, rebuilt.inputs.model) } : {}),
                ...(stored.agent
                  ? {
                      agent: {
                        ...stored.agent,
                        inspection: yield* inspectionInputs(
                          sql,
                          userId,
                          { ...rebuilt, sources: sources.pins() },
                          assembler
                        )
                      }
                    }
                  : {})
              }
        return {
          _tag: "Rebuilt" as const,
          snapshot: JSON.stringify({
            ...(thinkingForkId !== undefined || told ? stored : {}),
            ...rebuilt,
            ...(stored.continuity?.prefix
              ? {
                  ...stored,
                  request: rebuilt.request,
                  ...(thinkingForkId !== undefined
                    ? {
                        continuity: {
                          ...stored.continuity,
                          prefix: { ...taken, request: rebuilt.request, sources: sources.pins() }
                        }
                      }
                    : {})
                }
              : {}),
            // Earlier snapshots predate frozen transform inputs; retain their original shape.
            ...(!taken.summaryAssembly && rebuilt.summaryAssembly ? { summaryAssembly: undefined } : {}),
            sources: sources.pins(),
            ...(taken.agentToolState ? { agentToolState: taken.agentToolState } : {}),
            ...(taken.wire ? { wire: taken.wire } : {}),
            ...told
          })
        }
      }).pipe(query("RebuildContext")),

    // The cache-warmth estimate (DESIGN §5.5): the chat's last request that reached its
    // provider and the next request's TTL eligibility and prefix at the end of the active path
    // compared up to its last breakpoint. Null when there's nothing to estimate.
    CacheWarmth: ({ userId, chatId, leafSlotId, forkId, builtinWorkshop, javaScriptAvailable, planned }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ id: string; kind: string }>`
          SELECT id, kind FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const isWorkshop = chatKinds.get(chat.kind)?.summaryTranscript === true
        const warmFork = forkId ?? (yield* forkAt(sql, chatId, leafSlotId ?? null))
        const [warmThinkingRow] = yield* sql<{ value_json: string }>`
          SELECT value_json FROM state_events e
          WHERE chat_id = ${chatId} AND slot_id IS NULL AND scope IS NULL AND key = 'thinking.settings'
            AND ${eventApplies(sql, warmFork, "e")}
          ORDER BY seq DESC LIMIT 1`
        const warmDefaults = yield* readDefaults(sql, userId)
        const warmThinking = resolveThinkingPreservation(
          isWorkshop,
          warmThinkingRow ? JSON.parse(warmThinkingRow.value_json) : null,
          warmDefaults.thinkingDefaults ?? null
        )
        const warmLeaf = yield* shownLeaf(sql, chatId, leafSlotId ?? null, warmFork)
        const warmWorkflowInfo = !isWorkshop
          ? yield* readWorkflowThinkingInfo(sql, userId, chatId, warmLeaf, warmFork, warmThinking)
          : undefined
        const warmContinuity = isWorkshop ? "persistent" : (warmWorkflowInfo?.replyContinuity ?? "per_turn")
        const warmOverrides =
          !isWorkshop && warmWorkflowInfo
            ? {
                ...(warmContinuity === "persistent" ? { continuity: warmContinuity } : {}),
                ...(warmWorkflowInfo.replyThinkingMode !== warmThinking.mode ||
                warmWorkflowInfo.replyThinkingLastN !== warmThinking.lastN
                  ? { mode: warmWorkflowInfo.replyThinkingMode, lastN: warmWorkflowInfo.replyThinkingLastN }
                  : {})
              }
            : undefined
        const last = yield* lastRequestOf(sql, userId, chatId)
        const sources = sqlSources(sql, {
          userId,
          chatId,
          next: true,
          leafSlotId: leafSlotId ?? null,
          ...(isWorkshop ? { workshopHistory: true } : {}),
          ...(warmContinuity === "persistent" ? { persistentHistory: true } : {}),
          ...(warmWorkflowInfo ? { workflowKey: warmWorkflowInfo.workflowKey } : {})
        })
        const saved = last ? yield* hydratePayloadValue<ContextSnapshot>(sql, last.snapshot, last.snapshot_blob) : null
        const lastSent = yield* lastSentOf(sql, last)
        const { told, only } = planned
          ? { told: planned, only: false }
          : yield* nextJavaScript(sql, {
              chatId,
              leafSlotId: warmLeaf,
              forkId: warmFork,
              workshop: isWorkshop,
              available: javaScriptAvailable === true,
              account: warmDefaults.javaScript,
              reply: warmWorkflowInfo,
              last: toldRequest(last, saved, lastSent)
            })
        const next = yield* assembler
          .assemble({
            now: Date.now(),
            timeZone: "UTC",
            frozen: {},
            random: Math.random,
            noteAgent: WRITER_AGENT,
            ...toldAssembly(told),
            ...(warmOverrides && Object.keys(warmOverrides).length > 0 ? { thinkingOverrides: warmOverrides } : {}),
            ...(isWorkshop ? { agent: workshopPreview(chat.kind, builtinWorkshop) } : {})
          })
          .pipe(
            Effect.provide(sources.layer),
            Effect.map((built): ContextSnapshot => ({ ...built, sources: sources.pins() })),
            Effect.catchTag("AssemblyFailed", (error) => Effect.succeed(error))
          )
        const leaf = historyLeafOf(sources.pins().target)
        const recorded =
          next instanceof AssemblyFailed
            ? yield* previousStartIn(
                sql,
                userId,
                chatId,
                leaf,
                yield* displayThrough(sql, chatId, yield* viewAt(sql, chatId, leaf), leaf),
                undefined,
                warmWorkflowInfo
                  ? {
                      stageId: "",
                      workflowKey: warmWorkflowInfo.workflowKey,
                      persistent: warmContinuity === "persistent"
                    }
                  : undefined
              )
            : undefined
        const fallback = recorded
          ? { slotId: recorded.slot_id, depth: recorded.depth }
          : (sources.pins().historyStart ?? null)
        const start = next instanceof AssemblyFailed ? fallback : (next.historyStart ?? fallback)
        const resolved = sources.resolvedModel()
        const { estimate, view } = yield* estimateOf(sql, userId, assembler, next, sources, Date.now())
        const nextFork = (yield* viewAt(sql, chatId, sources.pins().target.parentSlotId)) as ForkId | null
        // Composer uploads already belong to a server-backed, owner/fork-scoped draft.
        // Estimate them before Send with the same registered rules and stored facts as history.
        const draftImages = yield* sql<RequestImage>`SELECT m.id AS mediaId, m.sha256, m.width, m.height
          FROM drafts d JOIN composer_images i ON i.draft_id=d.id JOIN media_assets m ON m.id=i.media_id
          WHERE d.user_id=${userId} AND d.target_kind='composer' AND d.target_id=${chatId}
            AND d.field=${nextFork ?? ""} AND i.status='active' ORDER BY i.rowid`
        let imagePreview = next instanceof AssemblyFailed ? {} : nextImages(next)
        if (resolved && draftImages.length) {
          const facts = yield* readImageTokenFacts(
            sql,
            userId,
            { connectionId: resolved.connectionId, kind: resolved.kind, modelKey: resolved.key },
            draftImages.flatMap((image) => (image.sha256 ? [image.sha256] : []))
          )
          const target = { kind: resolved.kind, api: resolved.api, model: resolved.key }
          const history = next instanceof AssemblyFailed ? [] : next.request.messages
          let remaining = resolved.maxImages ?? DEFAULT_MAX_IMAGES
          const messages = [
            ...history,
            {
              role: "user" as const,
              content: "",
              images: draftImages.map((image) => ({
                ...image,
                estimate: estimateImage(image, target, assembler.imageTokens.list(), facts)
              }))
            }
          ]
            .toReversed()
            .map((message) => ({
              ...message,
              images: (message.images ?? [])
                .toReversed()
                .map((image) => ({
                  ...image,
                  estimate: {
                    ...(image.estimate ?? { tokens: null, basis: "unknown" as const }),
                    ...(image.estimate?.sent === false || resolved.vision === false || remaining-- <= 0
                      ? { sent: false as const }
                      : {})
                  }
                }))
                .reverse()
            }))
            .reverse()
          // The regular snapshot stays unchanged: these images are still drafts.
          imagePreview = nextImages({ request: { messages }, inputs: { model: resolved } })
        }
        const summarizedThrough = (sources.pins().lcm?.cursorDepth ?? -1) < 0 ? null : sources.pins().lcm!.cursorDepth
        // Why the messages above the start aren't sent, for the timeline's boundary lines.
        const gap =
          next instanceof AssemblyFailed || !start
            ? null
            : yield* historyGap(
                sql,
                chatId,
                nextFork,
                sources.pins(),
                start.depth,
                summarizedThrough ?? -1,
                next.historyCut
              )
        const summaryNotes = next instanceof AssemblyFailed ? [] : yield* sentSummaryNotes(sql, userId, chatId, next)
        // The next request's size by part, counted as its request view counts it (`NextRequest`).
        const size =
          next instanceof AssemblyFailed || view === null
            ? {}
            : { size: requestSize(next, view.request, sources.pins().target.depth) }
        const workflowInfo =
          !isWorkshop && !(next instanceof AssemblyFailed)
            ? (warmWorkflowInfo ?? (yield* readWorkflowThinkingInfo(sql, userId, chatId, leaf, nextFork, warmThinking)))
            : undefined
        const stageHealth = workflowInfo?.stages
        const fallbackHealth: ThinkingHealth = {
          modelId: (resolved?.modelId as ModelId | undefined) ?? null,
          modelKey: resolved?.key ?? null,
          providerKind: resolved?.kind ?? null,
          lastN: workflowInfo?.replyThinkingLastN ?? warmThinking.lastN,
          mode: workflowInfo?.replyThinkingMode ?? warmThinking.mode,
          continuity: warmContinuity,
          binding: resolved?.thinkingBinding ?? "unbound",
          bindingSource: resolved?.thinkingBindingSource ?? "unknown",
          preservedCount: 0,
          totalCount: 0,
          compactionActive: "none",
          compactionNote: null,
          blockers: []
        }
        const decorateHealth = (base: ThinkingHealth): ThinkingHealth => {
          const needsToolStageWarning =
            !isWorkshop &&
            Boolean(workflowInfo?.replyHasTools) &&
            workflowInfo?.replyContinuity !== "persistent" &&
            base.mode !== "off" &&
            base.binding === "prefix_bound"
          const extraBlocker = needsToolStageWarning
            ? [
                {
                  code: "non_persistent_tool_stage" as const,
                  severity: "warning" as const,
                  message: `Workflow stage “${workflowInfo?.replyStageName ?? "Reply"}” uses tools with Persistent Agent off — tool calls reset between turns, which breaks cross-turn thinking on prefix-locked models. Enable Persistent Agent on that stage in the workflow editor.`
                }
              ]
            : []
          const mergedBlockers = extraBlocker.length > 0 ? [...base.blockers, ...extraBlocker] : base.blockers
          return {
            ...base,
            ...(stageHealth?.length ? { stages: stageHealth } : {}),
            blockers: mergedBlockers
          }
        }
        const baseHealth =
          next instanceof AssemblyFailed
            ? undefined
            : (next.thinkingSends?.health ?? (stageHealth?.length ? fallbackHealth : undefined))
        const decoratedHealth = baseHealth ? decorateHealth(baseHealth) : undefined
        const thinkingWithStages =
          next instanceof AssemblyFailed
            ? undefined
            : next.thinkingSends
              ? {
                  ...next.thinkingSends,
                  ...(decoratedHealth ? { health: decoratedHealth } : {})
                }
              : decoratedHealth
                ? {
                    sections: 0,
                    reasoning: 0,
                    mode: workflowInfo?.replyThinkingMode ?? warmThinking.mode,
                    items: [],
                    health: decoratedHealth
                  }
                : undefined
        // Two guesses are the plan's to settle, which the main process makes from `run` (chat/CacheWarmth.ts):
        // Only's guidance, and a prefill dropped for tools that may all resolve to none.
        const guessed =
          !planned &&
          !(next instanceof AssemblyFailed) &&
          (only || (told.toolRun && next.issues.some((issue) => issue.kind === "prefill_dropped")))
        const boundary = {
          ...estimate,
          ...(guessed ? { run: JSON.stringify(nextRunOf(next, told, [])) } : {}),
          ...size,
          forkId: nextFork,
          leafSlotId: sources.pins().target.parentSlotId,
          historyStart: start ? { slotId: start.slotId, depth: start.depth, ...(gap ?? {}) } : null,
          ...(summaryNotes.length > 0 ? { summaryNotes } : {}),
          summarizedThrough,
          ...(next instanceof AssemblyFailed || !next.lcm?.recentBudget ? {} : { recentLimit: next.lcm.recentBudget }),
          // The next request's images, and those whose model hasn't counted them (for ImageTokenCounts).
          ...imagePreview,
          ...(next instanceof AssemblyFailed || !next.imagesLeftOut ? {} : { images: next.imagesLeftOut }),
          ...(thinkingWithStages ? { thinking: thinkingWithStages } : {}),
          ...(resolved
            ? {
                modelRef: {
                  connectionId: resolved.connectionId as ConnectionId,
                  modelId: resolved.modelId as ModelId,
                  modelKey: resolved.key
                }
              }
            : {})
        }
        if (next instanceof AssemblyFailed || !next.inputs.model || !last || !saved || last.model_id === null) {
          return { ...boundary, warmth: null }
        }
        // One whose capture was lost can still hold how its stages call their tools: no request.
        const savedWire = sentWire(yield* lastSent)
        const captured: ContextSnapshot = {
          ...saved,
          ...(savedWire ? { wire: savedWire } : {})
        }
        const guidance = javaScriptGuidance(
          yield* sentReplyJavaScript(saved, lastSent, (saved as ToldSnapshot).agent?.stageId)
        )
        const previous = guidance === null ? captured : withSentGuidance(captured, guidance)
        const end = lastBreakpoint(previous)
        const sameModel =
          next.inputs.model.modelId === previous.inputs.model?.modelId &&
          next.inputs.model.connectionId === previous.inputs.model?.connectionId
        // Earlier requests sent before a provider gained a cacheContract recorded wire.cache.ttlS = null;
        // if that request actually hit/wrote cache and the model now has a contract TTL, use it.
        const fallbackTtl =
          sameModel &&
          previous.wire?.cache?.ttlS == null &&
          previous.inputs.model?.cacheContract == null &&
          next.inputs.model.cacheTtlS !== null &&
          (last.cache_read ?? 0) + (last.cache_write ?? 0) > 0
            ? next.inputs.model.cacheTtlS
            : null
        const ttlS =
          (!next.inputs.model.cacheTtlOverride && sameModel
            ? previous.wire?.cache
              ? (previous.wire.cache.ttlS ?? fallbackTtl)
              : next.inputs.model.cacheTtlS
            : next.inputs.model.cacheTtlS) ?? null
        // Counted as the request view counts (calibrated), and for the next request's own messages
        // to the view's very numbers, so the chip's parts and total agree with every other place.
        const previousCount = yield* calibratedCount(
          sql,
          userId,
          previous.inputs.model,
          assembler,
          yield* prepareTextTokens(assembler.textCounters.list(), previous.inputs.model)
        )
        const nextRaw = yield* calibratedCount(
          sql,
          userId,
          next.inputs.model,
          assembler,
          yield* prepareTextTokens(assembler.textCounters.list(), next.inputs.model)
        )
        const nextCount = (text: string) => view?.counted.get(text) ?? nextRaw(text)
        const prefixTokens = tokensBetween(previous, 0, end, previousCount)
        const speakerCost = sameModel ? speakerPrefixChange(previous, next, nextCount) : null
        let speakerChange: string | undefined
        if (speakerCost) {
          const revisions = [previous, next].flatMap((s) =>
            s.inputs.cards.filter((c) => c.entity === s.inputs.speaker).map((c) => c.revision)
          )
          const rows = yield* sql<{
            id: string
            name: string
            nickname: string | null
          }>`SELECT v.id, json_extract(v.doc_json, '$.name') AS name, json_extract(v.doc_json, '$.nickname') AS nickname
            FROM entity_revisions v JOIN entities e ON e.id = v.entity_id WHERE e.owner_user_id = ${userId} AND v.id IN ${sql.in(revisions)}`
          const name = (s: ContextSnapshot) => {
            const revision = s.inputs.cards.find((c) => c.entity === s.inputs.speaker)?.revision
            const found = rows.find((r) => r.id === revision)
            return found ? modelName({ name: found.name, nickname: found.nickname ?? undefined }) : "A character"
          }
          const upcoming = name(next),
            preceding = name(previous)
          speakerChange = `${upcoming}'s turn starts differently from ${preceding}'s: ~${speakerCost.tokens.toLocaleString("en-US")} tokens are written again when ${upcoming}'s cached copy has expired.`
        }
        const speakerWarning = speakerChange === undefined ? {} : { speakerChange }

        // A prefix below the model's minimum cacheable size is never cached (liveapi F6).
        // The provider's documented contract; a snapshot from before providers names only its kind.
        const contract = next.inputs.model.cacheContract
        const target = {
          provider: contract === undefined ? next.inputs.model.kind : (contract ?? ""),
          api: next.inputs.model.api,
          model: next.inputs.model.key
        }
        const minimum = next.inputs.model.cacheLayout?.minTokens ?? documentedCacheMinimum(target)
        const nextEnd = lastBreakpoint(next)
        const nextTokens = nextEnd < 0 ? 0 : tokensBetween(next, 0, nextEnd, nextCount)
        // The total the chip shows the uncached part out of, counted the same way and sent with it.
        const requestTokens =
          view === null
            ? tokensBetween(next, 0, next.request.messages.length - 1, nextCount)
            : requestTotal(view.request)
        if (minimum !== null && end >= 0 && prefixTokens < minimum) {
          return {
            ...boundary,
            warmth:
              nextTokens < minimum
                ? speakerChange === undefined
                  ? null
                  : {
                      lastRequestAt: last.started_at,
                      ttlS: null,
                      expiresAt: null,
                      verified: false,
                      prefixTokens: 0,
                      changed: null,
                      ...speakerWarning
                    }
                : {
                    lastRequestAt: last.started_at,
                    ttlS,
                    expiresAt: null,
                    verified: false,
                    prefixTokens: 0,
                    requestTokens,
                    ...speakerWarning,
                    changed: {
                      reason: `The last request was below the model's minimum cacheable size (${minimum.toLocaleString("en-US")} tokens), so nothing was cached.`,
                      tokens: Math.min(nextTokens, requestTokens)
                    }
                  }
          }
        }
        // OpenAI's automatic cache, measured live (livefix, 2026-11-07): an edited prompt read none of
        // its unchanged start, a follow-up seconds later read nothing, and later requests read what an
        // earlier one did, not the whole previous prompt. So a change re-sends everything, and the
        // estimate claims only what the last request read (nothing before the first read).
        const bestEffort = bestEffortCache(target)
        const compared = prefixChange(
          previous,
          next,
          yield* describer(sql, userId, chatId, [previous, next], assembler),
          nextCount
        )
        // Never more uncached than the request holds: "50k of 50k" is the whole request.
        const changed =
          compared &&
          ({
            ...compared,
            tokens: Math.min(requestTokens, bestEffort ? Math.max(compared.tokens, nextTokens) : compared.tokens)
          } as const)
        const lastRead = last.cache_read ?? 0
        const reusable = bestEffort ? Math.min(prefixTokens, lastRead) : prefixTokens
        const expiresAt = yield* cacheExpiry(sql, userId, chatId, last, previous, fallbackTtl)
        return {
          ...boundary,
          warmth:
            (ttlS === null || expiresAt === null) && changed === null && speakerChange === undefined
              ? null
              : {
                  lastRequestAt: last.started_at,
                  ttlS,
                  expiresAt,
                  verified: (last.cache_read ?? 0) + (last.cache_write ?? 0) > 0,
                  prefixTokens: reusable,
                  requestTokens,
                  ...speakerWarning,
                  changed
                }
        }
      }).pipe(inFork(sql, chatId, forkId, leafSlotId ?? null), query("CacheWarmth"), (effect) =>
        withAssemblyModules(assembler, effect)
      ),

    NextContextAccess: ({ userId, chatId, leafSlotId, forkId }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ id: string; leaf: SlotId | null }>`
          SELECT id, active_leaf_slot_id AS leaf FROM chats
          WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        if (leafSlotId != null) {
          const [slot] = yield* sql<{
            id: string
          }>`SELECT id FROM slots WHERE id = ${leafSlotId} AND chat_id = ${chatId}`
          if (!slot) return yield* new NotFound({ entity: "slot", id: leafSlotId })
        }
        if (forkId != null) {
          const [fork] = yield* sql<{ id: string }>`SELECT id FROM forks WHERE id = ${forkId} AND chat_id = ${chatId}`
          if (!fork) return yield* new NotFound({ entity: "fork", id: forkId })
        }
        return {
          leafSlotId: leafSlotId ?? chat.leaf,
          forkId: forkId ?? ((yield* forkAt(sql, chatId, leafSlotId ?? null)) as ForkId | null)
        }
      }).pipe(query("NextContextAccess")),

    // The next reply's request at the leaf, as the inspector shows a sent one (the context chip's
    // View request): assembled as `CacheWarmth` assembles it and counted as its `size` is, so the
    // two agree. Nothing is written and nothing leaves the worker. Without a model, or when it can't
    // be assembled, it fails with why and what its turn can still be planned from.
    NextRequest: ({ userId, chatId, leafSlotId, forkId, builtinWorkshop, javaScriptAvailable, models, planned }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ id: string; kind: string }>`
          SELECT id, kind FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const isWorkshop = chatKinds.get(chat.kind)?.summaryTranscript === true
        const nextForkId = forkId ?? (yield* forkAt(sql, chatId, leafSlotId ?? null))
        const [nextThinkingRow] = yield* sql<{ value_json: string }>`
          SELECT value_json FROM state_events e
          WHERE chat_id = ${chatId} AND slot_id IS NULL AND scope IS NULL AND key = 'thinking.settings'
            AND ${eventApplies(sql, nextForkId, "e")}
          ORDER BY seq DESC LIMIT 1`
        const nextDefaults = yield* readDefaults(sql, userId)
        const nextThinking = resolveThinkingPreservation(
          isWorkshop,
          nextThinkingRow ? JSON.parse(nextThinkingRow.value_json) : null,
          nextDefaults.thinkingDefaults ?? null
        )
        const nextLeaf = yield* shownLeaf(sql, chatId, leafSlotId ?? null, nextForkId)
        const nextWorkflowInfo = !isWorkshop
          ? yield* readWorkflowThinkingInfo(sql, userId, chatId, nextLeaf, nextForkId, nextThinking)
          : undefined
        const nextContinuity = isWorkshop ? "persistent" : (nextWorkflowInfo?.replyContinuity ?? "per_turn")
        const nextOverrides =
          !isWorkshop && nextWorkflowInfo
            ? {
                ...(nextContinuity === "persistent" ? { continuity: nextContinuity } : {}),
                ...(nextWorkflowInfo.replyThinkingMode !== nextThinking.mode ||
                nextWorkflowInfo.replyThinkingLastN !== nextThinking.lastN
                  ? { mode: nextWorkflowInfo.replyThinkingMode, lastN: nextWorkflowInfo.replyThinkingLastN }
                  : {})
              }
            : undefined
        const sources = sqlSources(sql, {
          userId,
          chatId,
          next: true,
          leafSlotId: leafSlotId ?? null,
          ...(isWorkshop ? { workshopHistory: true } : {}),
          ...(nextContinuity === "persistent" ? { persistentHistory: true } : {}),
          ...(nextWorkflowInfo ? { workflowKey: nextWorkflowInfo.workflowKey } : {})
        })
        const last = planned ? undefined : yield* lastRequestOf(sql, userId, chatId)
        const told =
          planned ??
          (yield* nextJavaScript(sql, {
            chatId,
            leafSlotId: nextLeaf,
            forkId: nextForkId,
            workshop: isWorkshop,
            available: javaScriptAvailable === true,
            account: nextDefaults.javaScript,
            reply: nextWorkflowInfo,
            last: toldRequest(
              last,
              last ? yield* hydratePayloadValue<ContextSnapshot>(sql, last.snapshot, last.snapshot_blob) : null,
              yield* lastSentOf(sql, last)
            )
          })).told
        const next = yield* assembler
          .assemble({
            now: Date.now(),
            timeZone: "UTC",
            frozen: {},
            random: Math.random,
            noteAgent: WRITER_AGENT,
            ...toldAssembly(told),
            ...(nextOverrides && Object.keys(nextOverrides).length > 0 ? { thinkingOverrides: nextOverrides } : {}),
            ...(isWorkshop ? { agent: workshopPreview(chat.kind, builtinWorkshop) } : {})
          })
          .pipe(
            Effect.provide(sources.layer),
            Effect.map((built): ContextSnapshot => ({ ...built, sources: sources.pins() })),
            Effect.catchTag("AssemblyFailed", (error) => Effect.succeed(error))
          )
        const resolved = yield* Effect.forEach(models ?? [], (modelOverride) =>
          sqlSources(sql, { userId, chatId, next: true, leafSlotId: leafSlotId ?? null, modelOverride })
            .service.model(null)
            .pipe(Effect.catchTag("AssemblyFailed", (error) => Effect.succeed({ failed: error.message })))
        )
        if (next instanceof AssemblyFailed)
          return yield* new NextRequestUnbuilt({
            reason: "failed",
            message: next.message,
            run: JSON.stringify({ cards: [], model: null, models: resolved, told } satisfies NextRun)
          })
        const run = JSON.stringify(nextRunOf(next, told, resolved))
        if (!next.inputs.model)
          return yield* new NextRequestUnbuilt({
            reason: "no_model",
            message: "No model is chosen for this chat.",
            run
          })
        return { ...(yield* requestView(sql, userId, assembler, next, next.inputs.model, Date.now())), run }
      }).pipe(inFork(sql, chatId, forkId, leafSlotId ?? null), query("NextRequest"), (effect) =>
        withAssemblyModules(assembler, effect)
      ),

    CountToolDefinitions: ({ offers }) =>
      Effect.gen(function* () {
        // Stages mostly share their tools: a counter remembers what it counted, so each model has one.
        const counters = new Map<string, (text: string) => number>()
        return yield* Effect.forEach(offers, (offer) =>
          Effect.gen(function* () {
            const model = JSON.parse(offer.model) as ModelInput
            const count = counters.get(offer.model) ?? (yield* prepareTextTokens(assembler.textCounters.list(), model))
            counters.set(offer.model, count)
            return {
              toolDeclarations: yield* requestToolDisplay(
                JSON.parse(offer.tools) as CapturedRequestTools,
                JSON.parse(offer.frozen) as ReadonlyArray<FrozenTool>,
                assembler,
                model,
                count
              ),
              guidanceTokens: offer.guidance === null ? null : count(offer.guidance)
            }
          })
        )
      }).pipe(query("CountToolDefinitions"), (effect) => withAssemblyModules(assembler, effect)),

    // A chat not made yet: the request its first send would make (DESIGN §2.1), from the same
    // pipeline over sources standing in for what StartChat would write. Nothing is written, and
    // this worker has no network: counts are the local tokenizers' (`textDisplay` refuses any).
    AssembleDraftChat: ({ userId, cards, persona, greeters, first, replier, remote, now }) =>
      Effect.gen(function* () {
        const sources = yield* draftSources(sql, {
          userId,
          cards,
          persona,
          greeters,
          first,
          replier,
          remote,
          now
        })
        // No model, no request: nothing is built (the first send would refuse before building).
        // A model that's gone says so, as the send would.
        const chosen = yield* sources.model().pipe(Effect.catchTag("AssemblyFailed", (error) => Effect.succeed(error)))
        if (chosen instanceof AssemblyFailed)
          return {
            ...(yield* estimateOf(sql, userId, assembler, chosen, sources, now)).estimate,
            warmth: null,
            leafSlotId: null,
            historyStart: null,
            summarizedThrough: null,
            request: null
          }
        if (chosen === null)
          return {
            model: null,
            warmth: null,
            leafSlotId: null,
            historyStart: null,
            summarizedThrough: null,
            request: null
          }
        const built = yield* assembler
          .assemble({ now, timeZone: "UTC", frozen: {}, random: Math.random, noteAgent: WRITER_AGENT })
          .pipe(
            Effect.provide(sources.layer),
            Effect.map((snapshot): ContextSnapshot => snapshot),
            Effect.catchTag("AssemblyFailed", (error) => Effect.succeed(error))
          )
        // Message sources lead nowhere in the preview, since the chat's messages don't exist yet.
        const unlinked = (source: ContextSource): ContextSource => ({ ...source, slotId: null })
        const { estimate, view } = yield* estimateOf(sql, userId, assembler, built, sources, now, unlinked)
        const base = {
          ...estimate,
          warmth: null,
          leafSlotId: null,
          historyStart: null,
          summarizedThrough: null,
          ...(built instanceof AssemblyFailed ? {} : nextImages(built)),
          ...(built instanceof AssemblyFailed || !built.imagesLeftOut ? {} : { images: built.imagesLeftOut }),
          ...(built instanceof AssemblyFailed || !built.thinkingSends ? {} : { thinking: built.thinkingSends })
        }
        const model = built instanceof AssemblyFailed ? null : built.inputs.model
        if (built instanceof AssemblyFailed || model === null || view === null) return { ...base, request: null }
        // The request mapped for the model's API, as the inspector shows a sent one, and its size
        // by part: the estimate's own count.
        return { ...base, size: requestSize(built, view.request, 0), request: view.request }
      }).pipe(query("AssembleDraftChat"), (effect) => withAssemblyModules(assembler, effect)),

    GetGenerationDefaults: ({ userId }) => readDefaults(sql, userId).pipe(query("GetGenerationDefaults")),
    GetPresetAgentDefaults: ({ userId, binding }) =>
      Effect.gen(function* () {
        let docJson: string | null = null
        let liveRefId: string | null = null
        if (binding?.revision) {
          const [row] = yield* sql<{ doc_json: string }>`
            SELECT v.doc_json FROM entity_revisions v JOIN entities e ON e.id = v.entity_id
            WHERE v.id = ${binding.revision} AND e.owner_user_id = ${userId} AND e.kind = 'preset' AND e.deleted_at IS NULL`
          docJson = row?.doc_json ?? null
        } else {
          const refId = binding !== null ? (binding.ref ?? null) : (yield* readDefaults(sql, userId)).preset
          if (refId !== null) {
            const [row] = yield* sql<{ id: string; doc_json: string }>`
              SELECT r.id, h.doc_json FROM entity_refs r
              JOIN entities e ON e.id = r.entity_id JOIN entity_revisions h ON h.id = r.head_revision_id
              WHERE r.id = ${refId} AND e.owner_user_id = ${userId} AND e.kind = 'preset' AND e.deleted_at IS NULL`
            if (row) {
              docJson = row.doc_json
              liveRefId = row.id
            }
          }
        }
        if (docJson === null) return null
        let doc: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(docJson)
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
          doc = parsed as Record<string, unknown>
        } catch {
          return null
        }
        if (liveRefId !== null) {
          const drafts = yield* sql<{ field: string; content: string }>`
            SELECT field, content FROM drafts
            WHERE user_id = ${userId} AND target_kind = 'entity_field' AND status = 'active'
              AND target_id = ${liveRefId}
            ORDER BY field`
          if (drafts.length > 0) {
            const applied = applyDrafts("preset", doc, drafts)
            if (applied.problems.length === 0) doc = applied.doc
          }
        }
        if (doc["agent_defaults"] === undefined) return null
        return Option.getOrNull(Schema.decodeUnknownOption(PresetAgentDefaults)(doc["agent_defaults"]))
      }).pipe(query("GetPresetAgentDefaults")),
    LorebookPresets: ({ userId, ref }) => readLorebookPresets(sql, userId, ref).pipe(query("LorebookPresets")),
    GetGlobalRegex: ({ userId }) => readGlobalRegex(sql, userId).pipe(query("GetGlobalRegex")),

    RawVersionText: ({ userId, versionId }) =>
      sql<{ raw_content: string | null; raw_reasoning: string | null; raw_sections: string | null }>`
        SELECT v.raw_content, v.raw_reasoning, v.raw_sections FROM version_records v
        JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
        WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL
          AND v.deleted_at IS NULL AND v.purged_at IS NULL`.pipe(
        Effect.flatMap(([row]) =>
          row
            ? Effect.succeed({
                content: row.raw_content,
                reasoning: row.raw_reasoning,
                sections: row.raw_sections === null ? null : (JSON.parse(row.raw_sections) as ReplySections)
              })
            : Effect.fail(new NotFound({ entity: "version", id: versionId }))
        ),
        query("RawVersionText")
      ),

    // A generating reply's text so far, through the scripts its finish runs (ARCHITECTURE §12,
    // "Live rewrites"). The stages run once per reply in each worker; later calls only run them.
    RewriteLive: ({ userId, chatId, forkId, slotId, versionId, items }) =>
      Effect.gen(function* () {
        const key = `${userId}:${versionId}`
        const now = Date.now()
        for (const [k, entry] of live) if (now - entry.used > LIVE_IDLE_MS) live.delete(k)
        let entry = live.get(key)
        if (entry === undefined) {
          const [version] = yield* sql<{ speaker_entity_id: string | null; writer: "human" | "model" }>`
            SELECT v.speaker_entity_id, v.writer FROM versions v
            JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
            WHERE v.id = ${versionId} AND s.id = ${slotId} AND c.id = ${chatId} AND c.owner_user_id = ${userId}`
          if (!version) return yield* new NotFound({ entity: "version", id: versionId })
          const sources = sqlSources(sql, { userId, chatId, slotId, versionId })
          const prepared = yield* assembler
            .prepareRewrite(
              { now: Date.now(), timeZone: "UTC", frozen: {}, random: Math.random },
              { edit: false, speaker: version.speaker_entity_id, writer: version.writer }
            )
            .pipe(Effect.provide(sources.layer), inFork(sql, chatId, forkId, slotId))
          entry = { prepared, used: now }
          if (live.size >= LIVE_MAX) live.delete(live.keys().next().value!)
          live.set(key, entry)
        } else {
          // Most recently used last, so the oldest goes first.
          live.delete(key)
          live.set(key, entry)
          entry.used = now
        }
        if (!entry.prepared.active) return { active: false, texts: [], ms: 0 }
        const start = performance.now()
        const texts = entry.prepared.run(items)
        return { active: true, texts, ms: performance.now() - start }
      }).pipe(query("RewriteLive")),

    // Text being written, through the scripts at its position (ARCHITECTURE §12, "Rewrites").
    RewriteText: ({ userId, chatId, forkId, at, edit, items }) =>
      Effect.gen(function* () {
        const existing = "versionId" in at
        const [version] = existing
          ? yield* sql<{ speaker_entity_id: string | null; writer: "human" | "model" }>`
              SELECT v.speaker_entity_id, v.writer FROM versions v
              JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
              WHERE v.id = ${at.versionId} AND s.id = ${at.slotId} AND c.id = ${chatId} AND c.owner_user_id = ${userId}`
          : []
        if (existing && !version) return yield* new NotFound({ entity: "version", id: at.versionId })
        const sources = existing
          ? sqlSources(sql, { userId, chatId, slotId: at.slotId, versionId: at.versionId })
          : sqlSources(sql, { userId, chatId, next: true, leafSlotId: at.leafSlotId })
        const options = existing
          ? { edit, speaker: version!.speaker_entity_id, writer: version!.writer }
          : { edit, speaker: at.speakerEntityId, writer: "human" as const }
        return yield* assembler
          .rewrite({ now: Date.now(), timeZone: "UTC", frozen: {}, random: Math.random }, options, items)
          .pipe(Effect.provide(sources.layer))
      }).pipe(inFork(sql, chatId, forkId, "versionId" in at ? at.slotId : at.leafSlotId), query("RewriteText")),
    // Prepare the first human message in the same cast and preset while the workshop is still a draft.
    RewriteWorkshopStart: ({ userId, attachTo, card, persona, preset, speaker, content }) =>
      Effect.gen(function* () {
        const defaults = yield* workshopDefaultsOf(sql, userId)
        const localAssistant = card ?? defaults.card
        const assistant = (localAssistant ?? "draft-workshop-assistant") as EntityId
        const virtualCards: Array<{ entity: string; docJson: string; notes: [] }> = []
        const sources = sqlSources(sql, { userId, chatId: "draft" as ChatId, next: true }).service
        const assistantDoc = localAssistant
          ? (yield* sources.cards([assistant], {}))[0]?.doc
          : (defaultSeed("card")?.doc() as CardDoc | undefined)
        if (!assistantDoc) return unchanged({ text: content })
        if (!localAssistant) virtualCards.push({ entity: assistant, docJson: JSON.stringify(assistantDoc), notes: [] })

        let playing = (persona === undefined ? defaults.persona : persona) as EntityId | null
        if (playing && attachTo && (yield* personaInStory(sql, userId, attachTo, playing))) playing = null
        if (persona === undefined && defaults.makesPersona) {
          const [account] = yield* sql<{ display_name: string }>`SELECT display_name FROM users WHERE id = ${userId}`
          playing = "draft-workshop-persona" as EntityId
          virtualCards.push({
            entity: playing,
            docJson: JSON.stringify(newCardDoc(account?.display_name.trim() || "Me")),
            notes: []
          })
        }
        const defaultPreset = preset === undefined && defaults.preset === null ? defaultSeed("preset") : undefined
        const binding = defaultPreset
          ? {
              scope: "chat" as const,
              ref: null,
              revision: null,
              doc: withEndOfRequest({ ...builtinPreset, ...defaultPreset.doc() }).doc
            }
          : preset?._tag === "Account"
            ? undefined
            : ((preset === undefined ? defaults.preset : preset.ref) as RefId | null)
        const picked = workshopSpeaker(speaker, assistant, playing)
        const now = Date.now()
        const draft = yield* draftSources(sql, {
          userId,
          cards: [assistant],
          persona: playing,
          greeters: [
            {
              entityId: assistant,
              greeting: 0,
              options: [{ index: 0, text: assistantDoc.first_mes, frozen: null }]
            }
          ],
          first: { _tag: "Generate", direction: "", speakerEntityId: picked },
          replier: null,
          remote: virtualCards,
          now,
          ...(binding === undefined ? {} : { preset: binding })
        })
        const [written] = yield* assembler
          .rewrite(
            { now, timeZone: "UTC", frozen: {}, random: Math.random },
            { edit: false, speaker: picked, writer: "human" },
            [{ text: content, kind: "message" }]
          )
          .pipe(Effect.provide(draft.layer))
        return written ?? unchanged({ text: content })
      }).pipe(query("RewriteWorkshopStart")),
    GetCardPromptUse: ({ userId }) => readCardPromptUse(sql, userId).pipe(query("GetCardPromptUse"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
  return handlers
})
