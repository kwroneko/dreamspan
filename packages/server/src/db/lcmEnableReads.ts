import { isStretchView } from "./knowers.ts"
import { agentToken } from "@dreamspan/shared/agentAudience.ts"
import { compactionScopeForModel, selectActiveCompaction } from "../providers/compaction.ts"
import { workshopMessageCost } from "../agent/workshopHistory.ts"
import { estimateImage } from "../assembler/imageTokens.ts"
import { enabledStageFields, enableFollowers, type EnableContext } from "./lcmEnableTargets.ts"
import { excludedNotes, noteAccessAt } from "./lcmNotes.ts"
import { firstStagePosition, stageContexts } from "./stageAudience.ts"
import { ownedBy } from "./lcmStage.ts"
import { backlogChunk, planningContext, summaryChunkBudget } from "./lcmModelBudget.ts"
import { resolveSummaryModel } from "../assembler/summaryModel.ts"
import { WORKSHOP_AFTER_REPLY_TRIGGER } from "@dreamspan/shared/workshopLcm.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { workshopText, workshopTranscript } from "./workshopTranscript.ts"
import { prepareTextTokens } from "../assembler/textTokens.ts"
import { requireSummaries } from "./chatKindPolicy.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
// What enabling LCM on a chat takes (spec/LCM.md §2.7, §2.11), measured in one read: the
// imported summary that could stand in for its hidden run, and the work the planner would do
// from the first message or after that summary. The counts are priced on the main thread, where
// the cost formulas are.
import { type FoldableEvent, foldState, noteSwitches } from "@dreamspan/shared/state.ts"
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { inFork, shownIn, shownVersionDeletedIn, slotDeletedIn, viewAt } from "./forkState.ts"
import type { BackfillCounts, CompactionMethod, Summary } from "@dreamspan/shared/lcm.ts"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { WorkerAssembler } from "../assembler/assembler.ts"
import { AssemblySources, type PositionedEvent } from "../assembler/pipeline.ts"
import { AssemblyFailed } from "../assembler/types.ts"
import { estimateTokens, tokensOf } from "../assembler/st.ts"
import { backfillSeconds, estimateBackfill, layerTokens } from "../lcm/backfill.ts"
import { expectedThinking } from "../lcm/request.ts"
import { readImageTokenFacts, sqlSources } from "./assemblySources.ts"
import { backfillOf, backfillTokenAt, overCap, spentSince } from "./lcmBackfill.ts"
import { importedSummary, importedSummaryNotes } from "./lcmImported.ts"
import { displaySlots } from "./displayPath.ts"
import { pathView } from "./lcmDisplay.ts"
import { selectSummaryLayer } from "./lcmLayer.ts"
import { activeViews } from "./lcmAudience.ts"
import { knowsSql } from "./knowers.ts"
import { lcmPath } from "./lcmPath.ts"
import { NotFound, type ReadOps, StorageError } from "./ops.ts"
import { query } from "./tx.ts"
import { readDefaults } from "./generationSettings.ts"
import {
  backlogLength,
  chunkSize,
  effectiveProviderCompaction,
  lcmMisfits,
  type ResolvedLcm,
  resolveLcm,
  summaryModelMisfit
} from "@dreamspan/shared/lcmSettings.ts"
import {
  MAIN_STAGE,
  persistentAgents,
  resolveStageLcm,
  stageLcmCustomized,
  stageLcmFields,
  stageSummarizer,
  stateWorkflowRef
} from "@dreamspan/shared/stageLcm.ts"
import { resolveThinkingPreservation, type ThinkingPreservationMode } from "@dreamspan/shared/thinkingPreservation.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { nativeCompactionStrategy } from "../providers/compaction.ts"
import { resolveStateWorkflow } from "./workflowReads.ts"
import { endOfRequestText } from "@dreamspan/shared/endOfRequest.ts"

/** The speed of the model's last requests, for how long the work takes; null without any. */
const recentSpeed = (sql: SqlClient.SqlClient, userId: string, modelId: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ latency: number | null; tps: number | null }>`
      SELECT avg(first_token_at - started_at) / 1000.0 AS latency,
        sum(output) * 1000.0 / nullif(sum(ended_at - first_token_at), 0) AS tps
      FROM (SELECT first_token_at, started_at, ended_at, output FROM llm_requests
        WHERE owner_user_id = ${userId} AND model_id = ${modelId} AND status = 'complete' AND output > 0
          AND first_token_at IS NOT NULL ORDER BY started_at DESC LIMIT 30)`
    return row?.latency != null && row.tps != null && row.tps > 0
      ? { latencyS: row.latency, tokensPerSecond: row.tps }
      : null
  })

/**
 * The thinking the model's recent summaries returned, on average per request, from the ledger
 * (its reported or estimated reasoning tokens); null before any summary of this model recorded it.
 */
const measuredThinking = (sql: SqlClient.SqlClient, userId: string, modelId: string) =>
  Effect.map(
    sql<{ thinking: number | null }>`SELECT avg(reasoning) AS thinking FROM (SELECT reasoning FROM llm_requests
      WHERE owner_user_id = ${userId} AND model_id = ${modelId} AND purpose IN ('summarize', 'condense')
        AND status = 'complete' AND reasoning IS NOT NULL ORDER BY started_at DESC LIMIT 30)`,
    ([row]) => row?.thinking ?? null
  )

/**
 * How the next compaction runs, and why (spec/PERSISTENT-AGENTS.md §4): the chosen way, the
 * thinking kept, and whether the model compacts by itself.
 */
const compactionMethod = (
  settings: ResolvedLcm,
  thinking: ThinkingPreservationMode,
  model: Parameters<typeof nativeCompactionStrategy>[0] | null
): CompactionMethod => {
  if (!settings.enabled) return { method: "off", reason: "disabled" }
  if (settings.providerCompaction === "lcm") return { method: "lcm", reason: "chosen" }
  if (!effectiveProviderCompaction(settings.providerCompaction, thinking))
    return { method: "lcm", reason: "thinking_off" }
  if (!model) return { method: "lcm", reason: "no_model" }
  if (!nativeCompactionStrategy(model)) return { method: "lcm", reason: "unsupported" }
  return { method: "native", reason: settings.providerCompaction === "native" ? "chosen" : "thinking_on" }
}

export const makeLcmEnableReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const assembler = yield* WorkerAssembler

  /**
   * The messages after depth `after` that the planner would count, and their tokens; with
   * identities, only those a separate context's character knew (db/lcmAudience.ts).
   */
  const tail = (
    chatId: string,
    leafSlotId: string,
    after: number,
    shownThrough: number,
    identities?: ReadonlyArray<string>
  ) =>
    Effect.gen(function* () {
      const fork = yield* viewAt(sql, chatId, leafSlotId)
      const shown = yield* pathView(sql, chatId, leafSlotId)
      const path = shown
        ? sql`${displaySlots(sql, shown.pieces, Math.max(0, after + 1), shown.end)}, path(id, depth) AS (SELECT id,position FROM display_slots)`
        : sql`WITH RECURSIVE path(id, parent, depth) AS (
        SELECT id, parent_slot_id, depth FROM slots WHERE id = ${leafSlotId} AND depth > ${after}
        UNION ALL SELECT s.id, s.parent_slot_id, s.depth FROM slots s JOIN path p ON s.id = p.parent
          WHERE s.depth > ${after}
      )`
      const [row] = yield* sql<{ n: number; tokens: number }>`${path}
      SELECT count(*) AS n, coalesce(sum((v.content_length + 3) / 4 + 3), 0) AS tokens
      FROM path p JOIN slots s ON s.id = p.id JOIN ${sql.literal(identities ? "version_records" : "versions")} v ON v.id = ${shownIn(sql, fork, "s")}
      WHERE NOT ${slotDeletedIn(sql, fork, "s")} AND (${contextExcludedIn(sql, fork)} = 0 OR p.depth <= ${shownThrough})
        AND NOT ${shownVersionDeletedIn(sql, fork, "v")} AND v.status NOT IN ('generating', 'failed')
        AND v.content_length > 0 AND ${identities ? yield* knowsSql(sql, identities, fork) : sql`1`}`
      return row ?? { n: 0, tokens: 0 }
    })

  const reads = {
    // The settings panel (DESIGN §8): what the chat stores, what applies, and the fit, measured on
    // one assembly of the next context with LCM on, as the planner would see it.
    LcmSettingsAt: ({ userId, chatId, leafSlotId, forkId, stageId = MAIN_STAGE }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{
          kind: string
        }>`SELECT kind FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        const at0 = { userId, chatId, next: true, leafSlotId } as const
        const chatSources = yield* Effect.map(AssemblySources, (s) => s).pipe(
          Effect.provide(sqlSources(sql, at0).layer)
        )
        const at = (yield* chatSources.target).parentSlotId
        const chatState = foldState((yield* chatSources.events(at)).map((e) => e.event))
        const defaults = yield* readDefaults(sql, userId)
        const account = defaults.lcm ?? null
        // The branch's workflow, for its persistent agents and the thinking each keeps. A plain chat
        // has none to resolve.
        const workflow = chatState.workflowBinding ? yield* resolveStateWorkflow(sql, userId, chatState) : null
        const agents = workflow ? persistentAgents(workflow.doc) : []
        const context = (yield* stageContexts(sql, userId, chatState)).find(
          (c) => c.stageId === stageId && c.stage.continuity === "persistent"
        )
        const agent = context?.stage
        if (stageId !== MAIN_STAGE && !agent) return yield* new NotFound({ entity: "workflow agent", id: stageId })
        const agentModel = agent ? (workflow!.resolvedSlots.models[agent.modelSlot]?.models[0] ?? null) : null
        const agentPreset = agent ? (workflow!.resolvedSlots.presets[agent.presetSlot]?.preset ?? null) : null
        const of = resolveStageLcm(chatState, stageId, { model: agentModel, defaults: account })
        const { state, resolved } = of
        // The agent's own next context: its private history, prompt preset and model.
        const base = agent
          ? yield* Effect.map(AssemblySources, (s) => s).pipe(
              Effect.provide(
                sqlSources(sql, {
                  ...at0,
                  workflowKey: context!.workflowKey,
                  afterReply:
                    context!.agent.stagePosition === "downstream" || context!.agent.stagePosition === "background_post",
                  persistentHistory: true,
                  stageId,
                  stageKind: agent.kind,
                  ...(agentPreset ? { presetOverride: agentPreset } : {})
                }).layer
              )
            )
          : chatSources
        const event = (data: FoldableEvent["data"], scope: FoldableEvent["scope"] = null): PositionedEvent => ({
          depth: null,
          event: { scope, data }
        })
        const model = (
          scope: FoldableEvent["scope"],
          binding: { readonly connection: string; readonly model: string } | undefined
        ) =>
          binding
            ? event({ key: "model.binding", value: binding } as FoldableEvent["data"], scope)
            : event({ key: "model.unbind", value: {} }, scope)
        const forced: ReadonlyArray<PositionedEvent> = [
          event({ key: "lcm.settings", value: { ...state.lcm, enabled: true } }),
          ...(stageId
            ? [
                event({
                  key: "lcm.stage_settings",
                  value: { workflow: stateWorkflowRef(chatState), stageId, enabled: true }
                } as FoldableEvent["data"])
              ]
            : []),
          ...(agent
            ? [
                model(null, state.modelBindings[""]),
                model("narrator", state.modelBindings["narrator"]),
                model("summarizer", state.modelBindings["summarizer"])
              ]
            : [])
        ]
        const layer = Layer.succeed(AssemblySources)({
          ...base,
          events: (slot) => Effect.map(base.events(slot), (read) => [...read, ...forced]),
          // The agent's preset is its replies'; a summary's own choice of preset still applies.
          ...(agent
            ? {
                model: (binding: Parameters<typeof base.model>[0]) =>
                  Effect.andThen(chatSources.model(binding), base.model(binding)),
                preset: (chain: Parameters<typeof base.preset>[0]) =>
                  chain.summary ? chatSources.preset(chain) : base.preset(chain)
              }
            : {})
        })
        const replyModel = yield* base
          .model(state.modelBindings["narrator"] ?? state.modelBindings[""] ?? null)
          .pipe(Effect.catchTag("AssemblyFailed", () => Effect.succeed(null)))
        const chatThinking = resolveThinkingPreservation(
          Boolean(chatKinds.get(chat.kind)?.summaryTranscript),
          chatState.thinkingSettings,
          defaults.thinkingDefaults
        )
        const stageThinking = (agent ?? workflow?.doc.stages.find((s) => s.enabled && s.kind === "reply"))
          ?.thinkingPreservation
        const thinking = !stageThinking || stageThinking === "inherit" ? chatThinking.mode : stageThinking
        const snapshot = yield* assembler
          .assemble({
            now: Date.now(),
            timeZone: "UTC",
            frozen: {},
            random: Math.random,
            noteAgent: context?.noteAgent ?? WRITER_AGENT,
            ...(context ? { agent: context.agent } : {})
          })
          .pipe(
            Effect.provide(layer),
            Effect.catchTag("AssemblyFailed", () => Effect.succeed(null))
          )
        const built = snapshot?.lcm ?? null
        const measure = built?.measure
        const summaryModel = resolveSummaryModel(base, state.modelBindings)
        // The summary model's fit, as planning measures it: whether the configured reply length
        // leaves it room for any messages, and the chunk for older history.
        const summaryFitOf = (chunk: number) =>
          Effect.gen(function* () {
            const { model } = yield* summaryModel
            if (!model || !snapshot) return null
            const input = {
              sql,
              assembler,
              layer,
              model,
              reply: snapshot,
              settings: resolved,
              configuredStyle: state.lcm?.style ?? account?.style,
              chatId
            }
            const { tooSmall } = yield* summaryChunkBudget(input)
            const wide = yield* backlogChunk({ ...input, leafInput: chunk, layerMax: built?.layerBudget?.maximum ?? 0 })
            return { wide, tooSmall }
          }).pipe(Effect.catchTag("AssemblyFailed", () => Effect.succeed(null)))
        const chosenModel = agent
          ? (yield* summaryModel.pipe(Effect.catchTag("AssemblyFailed", () => Effect.succeed({ model: null })))).model
          : null
        const chunk = built?.recentBudget ? chunkSize(resolved.leafInput, built.recentBudget) : 0
        const summaryFit = built?.recentBudget && built.layerBudget && measure ? yield* summaryFitOf(chunk) : null
        const wide = summaryFit?.wide ?? null
        const fitted =
          built?.recentBudget && built.layerBudget && measure
            ? {
                recent: { ...built.recentBudget, clamped: measure.recentClamped },
                layer: { ...built.layerBudget, clamped: measure.layerClamped },
                chunk,
                backlog: wide
                  ? { chunk: wide.chunk, length: wide.length, clamped: wide.clamped }
                  : {
                      chunk: resolved.backlogInput,
                      length: backlogLength(resolved.leafTarget, resolved.backlogInput),
                      clamped: false
                    }
              }
            : null
        const room = measure ? { context: measure.context, fixed: measure.fixed, reply: measure.reply } : null
        let recentNow = measure?.recentNow ?? 0
        if (resolved.enabled && at && chatKinds.get(chat.kind)?.summaryTranscript) {
          const selected = yield* selectSummaryLayer(sql, userId, chatId, at)
          const path = (yield* lcmPath(sql, userId, chatId, at, selected.cursor ?? undefined)).filter(
            (s) => s.position > selected.cursorDepth
          )
          const model = yield* base.model(state.modelBindings[""] ?? null)
          const count = yield* prepareTextTokens(assembler.textCounters.list(), model)
          const transcripts = yield* workshopTranscript(
            sql,
            userId,
            chatId,
            path.flatMap((s) => (s.versionId ? [s.versionId] : [])),
            Effect.succeed(count),
            model?.context
          )
          recentNow = path.reduce(
            (n, s) => n + count(workshopText(s.content, s.versionId ? transcripts.get(s.versionId) : undefined)) + 3,
            0
          )
        }
        return {
          stored: state.lcm,
          resolved,
          account,
          fitted,
          room,
          now: measure ? { recent: recentNow, layer: measure.layerNow } : null,
          fit: [
            ...lcmMisfits(resolved, room, built?.recentBudget),
            ...(summaryFit?.tooSmall ? [summaryModelMisfit(summaryFit.tooSmall)] : [])
          ],
          compaction: compactionMethod(resolved, thinking, replyModel),
          ...(agents.length > 0
            ? {
                agents: agents.map((stage) => ({
                  id: stage.id,
                  name: stage.name,
                  customized: stageLcmCustomized(stageLcmFields(chatState, stage.id))
                }))
              }
            : {}),
          ...(agent && stageId !== MAIN_STAGE
            ? {
                stage: {
                  id: agent.id,
                  workflow: stateWorkflowRef(chatState),
                  name: agent.name,
                  customized: of.customized,
                  main: { ...of.main },
                  summarizer: stageSummarizer(of.own),
                  model: agentModel,
                  summaryModel: chosenModel
                    ? { connection: chosenModel.connectionId as ConnectionId, model: chosenModel.modelId as ModelId }
                    : null
                }
              }
            : {})
        }
      }).pipe(
        // Only reading the leaf's state can fail this way: a leaf that isn't the chat's.
        Effect.catchTag("AssemblyFailed", () =>
          Effect.fail(new NotFound({ entity: "slot", id: leafSlotId ?? chatId }))
        ),
        inFork(sql, chatId, forkId, leafSlotId),
        query("LcmSettingsAt")
      ),
    ReadLcmImported: ({ userId, chatId, leafSlotId, forkId, stageId }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql`SELECT 1 FROM slots s JOIN chats c ON c.id = s.chat_id
        WHERE s.id = ${leafSlotId} AND c.id = ${chatId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "chat", id: chatId })
        if (yield* backfillTokenAt(sql, userId, chatId, leafSlotId, stageId)) return null
        const [existing] = yield* sql`SELECT 1 FROM summaries s WHERE chat_id = ${chatId} AND sealed = 1
          AND ${ownedBy(sql, "s", undefined)} LIMIT 1`
        return existing ? null : yield* importedSummary(sql, userId, chatId, leafSlotId)
      }).pipe(inFork(sql, chatId, forkId, leafSlotId), query("ReadLcmImported")),
    GetBackfill: ({ userId, chatId, forkId, stageId }) =>
      Effect.gen(function* () {
        const [owned] =
          yield* sql`SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "chat", id: chatId })
        const token = yield* backfillTokenAt(sql, userId, chatId, null, stageId)
        const row = yield* backfillOf(sql, chatId, forkId, token)
        if (!row) return null
        const spent = yield* spentSince(sql, chatId, row.startedAt, row.forkId, token)
        const state =
          row.status === "complete"
            ? ("done" as const)
            : row.paused
              ? ("paused" as const)
              : row.capped || overCap(row, spent)
                ? ("capped" as const)
                : row.armed
                  ? ("waiting" as const)
                  : ("running" as const)
        return {
          state,
          choice: row.choice,
          startedAt: row.startedAt,
          armed: row.armed,
          paused: row.paused,
          capped: row.capped,
          drive: row.drive,
          spentTokens: spent.tokens,
          spentCost: spent.cost,
          capTokens: row.capTokens,
          capCost: row.capCost,
          currency: row.currency ?? spent.currency
        }
      }).pipe(inFork(sql, chatId, forkId, null), query("GetBackfill"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>

  const estimate = ({
    userId,
    chatId,
    leafSlotId,
    forkId,
    stageId = "",
    agentEnable,
    reset,
    selectedOnly
  }: Parameters<Parameters<typeof ReadOps.of>[0]["EstimateBackfill"]>[0]) =>
    Effect.gen(function* () {
      yield* lcmPath(sql, userId, chatId, leafSlotId, leafSlotId)
      yield* requireSummaries(sql, chatId)
      const position = { userId, chatId, next: true, cut: leafSlotId } as const
      const ordinary = yield* Effect.map(AssemblySources, (s) => s).pipe(
        Effect.provide(sqlSources(sql, position).layer)
      )
      const events = yield* ordinary.events(leafSlotId)
      const main = foldState(events.map((e) => e.event))
      // Resolve models and budgets *after* applying the proposed override replacement.
      // In particular Follow the Writer removes the agent's own summarizer and sizes.
      let prospective = main
      if (stageId && agentEnable && !reset) {
        const value = {
          workflow: stateWorkflowRef(main),
          stageId,
          ...enabledStageFields(stageLcmFields(main, stageId) ?? {}, agentEnable)
        }
        prospective = foldState([{ scope: null, data: { key: "lcm.stage_settings", value } }], main)
      }
      const contexts = yield* stageContexts(sql, userId, prospective)
      const selectedContext = contexts.find((c) => c.stageId === stageId && c.stage.continuity === "persistent")
      if (stageId && !selectedContext) return yield* new NotFound({ entity: "workflow agent", id: stageId })
      const defaults = yield* readDefaults(sql, userId)
      const imported = reset || selectedContext ? null : yield* importedSummary(sql, userId, chatId, leafSlotId)
      const [lastRow] = imported
        ? yield* sql<{ depth: number }>`SELECT depth FROM slots WHERE id = ${imported.lastSlotId}`
        : []
      const measure = Effect.fnUntraced(function* (context: EnableContext) {
        const stageId = context?.stageId ?? ""
        const token = context?.token
        const state = context?.state ?? main
        const base = context
          ? yield* Effect.map(AssemblySources, (s) => s).pipe(
              Effect.provide(
                sqlSources(sql, {
                  ...position,
                  stageKind: context.stage.kind,
                  stageId,
                  workflowKey: context.workflowKey,
                  afterReply:
                    context.agent.stagePosition === "downstream" || context.agent.stagePosition === "background_post",
                  persistentHistory: true,
                  ...(context.preset ? { presetOverride: context.preset } : {})
                }).layer
              )
            )
          : ordinary
        // Measure with LCM on, even if an agent explicitly switched it off over Main.
        const forced: PositionedEvent[] = [
          { depth: null, event: { scope: null, data: { key: "lcm.settings", value: { ...state.lcm, enabled: true } } } }
        ]
        // The forced settings already contain the agent's fields. Prevent assembly from
        // applying the disabled override a second time on top of them.
        if (stageId)
          forced.push({
            depth: null,
            event: {
              scope: null,
              data: {
                key: "lcm.stage_settings",
                value: { workflow: stateWorkflowRef(main), stageId, enabled: true }
              }
            }
          })
        const layer = Layer.succeed(AssemblySources)({
          ...base,
          events: (at) => Effect.map(base.events(at), (read) => [...read, ...forced]),
          ...(context?.model ? { model: () => base.model(context.model!) } : {})
        })
        const narrator = context?.model ?? state.modelBindings["narrator"] ?? state.modelBindings[""] ?? null
        const { model } = yield* resolveSummaryModel(base, state.modelBindings).pipe(
          Effect.catchTag("AssemblyFailed", () => Effect.succeed({ model: null }))
        )
        const narrating = yield* base
          .model(narrator)
          .pipe(Effect.catchTag("AssemblyFailed", () => Effect.succeed(null)))
        const none = {
          ...(token ? { stageToken: token } : {}),
          messages: 0,
          tokens: 0,
          l1Jobs: 0,
          condensations: 0,
          uncachedInput: 0,
          cachedInput: 0,
          cacheWrite: 0,
          output: 0,
          cached: false,
          model: null,
          blocked: null,
          seconds: null
        } satisfies BackfillCounts
        const enabled = (stageLcmFields(main, stageId)?.enabled ?? main.lcm?.enabled) === true
        // Enabling switches the imported summary off where it's on (DESIGN §8 [P]); the dialog says so.
        const switches = noteSwitches(events.map((e) => e.event))
        const notesOn = token
          ? []
          : (yield* importedSummaryNotes(sql, userId, chatId)).filter((id) => switches.get(id) === true)
        const noted = notesOn.length ? { summaryNotesOn: notesOn as Array<EntityId> } : {}
        const scopeModel = narrating ?? model
        const scope = scopeModel ? compactionScopeForModel(scopeModel) : undefined
        // Reset retires only this history's own rows. A valid inherited prefix is still free.
        const selected = (identities?: readonly string[]) =>
          Effect.gen(function* () {
            if (reset && !token) return { summaries: [] as Array<Summary>, cursorDepth: -1 }
            const ids = token ? [...(identities ?? []), token] : identities
            const current = yield* selectSummaryLayer(
              sql,
              userId,
              chatId,
              leafSlotId,
              false,
              ids ? { identities: ids } : undefined,
              !!token,
              token ? scope : undefined
            )
            // A due agent can advance past its pinned prefix by reusing fresh shared coverage.
            if (token && ids && !reset) {
              const reusable = yield* selectSummaryLayer(
                sql,
                userId,
                chatId,
                leafSlotId,
                false,
                { identities: ids, adoptShared: true },
                true,
                scope
              )
              if (reusable.cursorDepth > current.cursorDepth) return reusable
            }
            if (!reset) return current
            const own = current.summaries.findIndex((s) => agentToken(s.audience) !== undefined)
            if (own < 0) return current
            const inherited = current.summaries.slice(0, own)
            return { summaries: inherited, cursorDepth: (inherited.at(-1)?.to ?? 0) - 1 }
          })
        const summaries = yield* selected()
        const adoptable = imported !== null && lastRow !== undefined && summaries.summaries.length === 0
        const offer = adoptable
          ? {
              to: lastRow.depth + 1,
              tokens: tokensOf({ content: imported.content }),
              hidden: imported.hidden,
              preview: imported.content.slice(0, 400)
            }
          : null
        if (model === null) {
          const blocked = { ...none, blocked: "no_model" as const }
          return { enabled, imported: offer, fromScratch: blocked, adopted: offer ? blocked : null, ...noted }
        }
        const built = yield* planningContext(assembler, layer, model, context?.agent, context?.noteAgent).pipe(
          Effect.catchTag("AssemblyFailed", (error: AssemblyFailed) => Effect.succeed(error))
        )
        const info = {
          connection: model.connectionId as never,
          model: model.modelId as never,
          name: model.key,
          sharesCache: narrating?.modelId === model.modelId
        }
        const blockedWith = (blocked: "runway") => ({ ...none, model: info, blocked })
        if (built instanceof AssemblyFailed) {
          const blocked = blockedWith("runway")
          return { enabled, imported: offer, fromScratch: blocked, adopted: offer ? blocked : null, ...noted }
        }
        const settings = resolveLcm(state.lcm, defaults.lcm)
        const recent = built.lcm?.recentBudget ?? { target: 0, maximum: 0 }
        const summaryBudget = yield* summaryChunkBudget({
          sql,
          assembler,
          layer,
          model,
          reply: built,
          settings,
          configuredStyle: state.lcm?.style ?? defaults.lcm?.style,
          chatId,
          countPrefix: settings.withPreset === "specific"
        })
        const leafInput = Math.min(chunkSize(settings.leafInput, recent), summaryBudget.room)
        if (leafInput < 1 || leafInput > recent.maximum - recent.target) {
          const blocked = blockedWith("runway")
          return { enabled, imported: offer, fromScratch: blocked, adopted: offer ? blocked : null, ...noted }
        }
        let prefix = summaryBudget.prefix ?? 0
        if (settings.withPreset === "current") {
          // The current preset can reuse the reply prefix, excluding history, summaries and
          // reply-only prompts such as the end-of-request message (DESIGN §2.2).
          const notPrefix = new Set<number>()
          const replyOnly = new Map<number, boolean>()
          for (const piece of built.pieces) {
            if (piece.source.kind === "message" || piece.source.kind === "summary")
              for (const message of piece.messages) notPrefix.add(message)
            const only =
              (piece.source.kind === "preset" &&
                (piece.source.condition !== undefined || endOfRequestText(piece.source.identifier) !== undefined)) ||
              (piece.source.kind === "assembler" && piece.id === "assembler:last-turn")
            for (const message of piece.messages) replyOnly.set(message, (replyOnly.get(message) ?? true) && only)
          }
          for (const [message, only] of replyOnly) if (only) notPrefix.add(message)
          prefix = built.request.messages.reduce((n, m, at) => n + (notPrefix.has(at) ? 0 : tokensOf(m)), 0)
        }
        // Older history is cut into larger chunks, as the planner cuts it (DESIGN §8, 2026-11-29).
        const wide = yield* backlogChunk({
          sql,
          assembler,
          layer,
          model,
          reply: built,
          settings,
          configuredStyle: state.lcm?.style ?? defaults.lcm?.style,
          chatId,
          leafInput,
          layerMax: built.lcm?.layerBudget?.maximum ?? 0
        })
        const [chat] = yield* sql<{ kind: string }>`SELECT kind FROM chats WHERE id = ${chatId}`
        const isWorkshop = chatKinds.get(chat?.kind ?? "")?.summaryTranscript === true
        const speed = yield* recentSpeed(sql, userId, model.modelId)
        const thinking = expectedThinking(model, yield* measuredThinking(sql, userId, model.modelId))
        const [priced] = yield* sql<{ write: number | null }>`
          SELECT json_extract(upstream_json, '$.price.cacheWrite') AS write FROM models WHERE id = ${model.modelId}`
        const sizes = summaries.summaries.map((s) => s.tokens)
        let covered = summaries.cursorDepth
        if (token && scope && base.providerCompactions) {
          const native = yield* base.providerCompactions(leafSlotId, token)
          const active = selectActiveCompaction(
            native.compactions,
            scope,
            native.slotDepths,
            covered,
            40,
            native.firstVisibleDepth
          )
          if (active) covered = Math.max(covered, native.slotDepths.get(active.lastSlotId) ?? -1)
        }
        // Match the planner's persistent transcript projection. Keep large payloads in bounded
        // pages and only count versions visible in the selected character's view.
        const stageTail = (after: number, identities?: readonly string[]) =>
          Effect.gen(function* () {
            const reply = narrating ?? model
            const count = yield* prepareTextTokens(assembler.textCounters.list(), reply)
            const path = yield* lcmPath(
              sql,
              userId,
              chatId,
              leafSlotId,
              undefined,
              Number.MAX_SAFE_INTEGER,
              identities,
              false
            )
            const slots = path.filter((s) => s.position > after && s.versionId !== null)
            if (!slots.length) return { n: 0, tokens: 0 }
            const visible = new Set<string | null>(slots.map((s) => s.versionId))
            const images = slots.flatMap((s) => s.images ?? [])
            const facts = yield* readImageTokenFacts(
              sql,
              userId,
              { connectionId: reply.connectionId, kind: reply.kind, modelKey: reply.key },
              [...new Set(images.flatMap((image) => (image.sha256 ? [image.sha256] : [])))]
            )
            const target = { kind: reply.kind, api: reply.api, model: reply.key }
            let tokens = tokensOf({
              content: "",
              images: images.map((image) => ({
                estimate: estimateImage(image, target, assembler.imageTokens.list(), facts)
              }))
            })
            const stop = slots[0]!.previous ?? undefined
            const excluded = excludedNotes(state.noteAudiences, context?.noteAgent)
            let leaf: string | null = leafSlotId
            while (leaf && leaf !== stop) {
              const at: string = leaf
              const window: import("../assembler/types.ts").HistoryWindow = yield* base.history(
                at,
                32,
                stop,
                scope,
                { identities: identities ?? null, ...(isStretchView(identities) ? { stretch: true as const } : {}) },
                false,
                (notes) => !notes.some((id) => excluded.includes(id))
              )
              for (const entry of window.entries) {
                if (!visible.has(entry.versionId)) continue
                tokens += entry.reminders?.reduce((n, r) => n + count(r.content) + 3, 0) ?? 0
                const trace = entry.workshopHistory
                tokens += trace?.length
                  ? trace.reduce((n, m) => n + workshopMessageCost(m, count), 0) +
                    (stageId ? count(entry.content) + 6 : 0)
                  : count(entry.content) + 3
              }
              leaf = window.older
            }
            return { n: slots.length, tokens }
          })
        const work = (after: number, shownThrough: number, layerBefore: number, identities?: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const rest = token
              ? yield* stageTail(after, identities)
              : yield* tail(chatId, leafSlotId, after, shownThrough, identities)
            // The stage transcript only contains currently visible entries. A scratch
            // enable also reveals the imported run for every newly enabled follower.
            if (token && shownThrough > after) {
              const shown = yield* tail(chatId, leafSlotId, after, shownThrough, identities)
              const visible = yield* tail(chatId, leafSlotId, after, -1, identities)
              rest.n += shown.n - visible.n
              rest.tokens += shown.tokens - visible.tokens
            }
            const totals = estimateBackfill({
              tokens: rest.tokens,
              messages: rest.n,
              recentTarget: recent.target,
              recentMax: recent.maximum,
              ...(isWorkshop ? { triggerFraction: WORKSHOP_AFTER_REPLY_TRIGGER } : {}),
              withPreset: settings.withPreset !== "raw",
              layerMax: built.lcm?.layerBudget?.maximum ?? Number.MAX_SAFE_INTEGER,
              prefix,
              layer: layerBefore,
              leafInput,
              leafTarget: settings.leafTarget,
              ...(wide.applies ? { backlogInput: wide.chunk, backlogTarget: wide.length } : {}),
              fanout: state.lcm?.fanout ?? 5,
              condenseTarget: state.lcm?.condenseTarget ?? 800,
              cached: settings.withPreset === "current" && (model.cacheTtlS ?? 0) > 0,
              cacheWrites: (priced?.write ?? 0) > 0,
              thinking: thinking.tokens
            })
            return {
              ...(token ? { stageToken: token } : {}),
              messages: rest.tokens > 0 ? Math.round((rest.n * totals.summarized) / rest.tokens) : 0,
              tokens: totals.summarized,
              plannedRequests: totals.plannedRequests,
              l1Jobs: totals.l1Jobs,
              condensations: totals.condensations,
              uncachedInput: totals.uncachedInput,
              cachedInput: totals.cachedInput,
              cacheWrite: totals.cacheWrite,
              output: totals.output,
              ...(totals.thinking > 0 ? { thinking: totals.thinking, thinkingMeasured: thinking.measured } : {}),
              cached: settings.withPreset === "current" && (model.cacheTtlS ?? 0) > 0,
              model: info,
              blocked: null,
              seconds: backfillSeconds(totals, speed)
            } satisfies BackfillCounts
          })
        // In a chat set to separate contexts, each character that missed something gets its own
        // summaries from where it diverged, of the messages it knew (spec/CHARACTER-CONTEXT.md §2.3):
        // the work is the shared pass and one more per such character, each counted here.
        const views = yield* Effect.forEach(
          yield* activeViews(
            sql,
            chatId,
            leafSlotId,
            state,
            events.map((e) => e.event)
          ),
          (view) =>
            Effect.gen(function* () {
              const own = yield* selected(view.identities)
              const counts = yield* work(
                Math.max(own.cursorDepth, view.unknownFrom - 1),
                -1,
                layerTokens(own.summaries.map((s) => s.tokens)),
                view.identities
              )
              return { entity: view.entity as EntityId, counts }
            })
        )
        const withViews = (shared: BackfillCounts): BackfillCounts => {
          if (views.length === 0) return shared
          const all = [shared, ...views.map((v) => v.counts)]
          const sum = (pick: (c: BackfillCounts) => number) => all.reduce((n, c) => n + pick(c), 0)
          const seconds = all.map((c) => c.seconds)
          return {
            ...shared,
            plannedRequests: all.flatMap((c) => c.plannedRequests ?? []),
            l1Jobs: sum((c) => c.l1Jobs),
            condensations: sum((c) => c.condensations),
            uncachedInput: sum((c) => c.uncachedInput),
            cachedInput: sum((c) => c.cachedInput),
            cacheWrite: sum((c) => c.cacheWrite),
            output: sum((c) => c.output),
            ...(shared.thinking ? { thinking: sum((c) => c.thinking ?? 0) } : {}),
            seconds: seconds.every((n) => n !== null) ? seconds.reduce((n, s) => n + s, 0) : null,
            views: views.map((v) => ({
              entity: v.entity,
              messages: v.counts.messages,
              l1Jobs: v.counts.l1Jobs,
              condensations: v.counts.condensations
            }))
          }
        }
        // Without the imported summary, the run is shown and summarized with the rest.
        const fromScratch = withViews(yield* work(covered, adoptable ? lastRow.depth : -1, layerTokens(sizes)))
        // An imported summary is a shared child only before divergence and for
        // readers who may receive the note it came from.
        if (adoptable && token) {
          const privateFrom = yield* firstStagePosition(sql, chatId, leafSlotId, token)
          const allowed = yield* noteAccessAt(sql, chatId, leafSlotId, [token])
          if ((privateFrom !== null && privateFrom <= lastRow.depth) || !allowed(JSON.stringify([imported.noteEntity])))
            return { enabled, imported: offer, fromScratch, adopted: fromScratch, ...noted }
        }
        const adopted = adoptable
          ? withViews(
              yield* work(
                Math.max(covered, lastRow.depth),
                -1,
                layerTokens([...sizes, estimateTokens(imported.content)])
              )
            )
          : null
        return { enabled, imported: offer, fromScratch, adopted, ...noted }
      })
      const primary = yield* measure(selectedContext)
      const followers = stageId || reset || selectedOnly ? [] : enableFollowers(main, contexts)
      if (!followers.length && !agentEnable) return primary
      const others = yield* Effect.forEach(followers, (context) =>
        Effect.map(measure(context), (basis) => ({ name: context?.stage.name ?? "Shared story", basis }))
      )
      const withFollowers = (counts: BackfillCounts, adopt: boolean) => ({
        ...counts,
        ...(stageId && agentEnable && !reset ? { agentEnable } : {}),
        ...(others.length
          ? {
              followers: others.map(({ name, basis }) => ({
                name,
                ...(adopt && basis.adopted ? basis.adopted : basis.fromScratch)
              }))
            }
          : {})
      })
      return {
        ...primary,
        fromScratch: withFollowers(primary.fromScratch, false),
        adopted: primary.adopted ? withFollowers(primary.adopted, true) : null
      }
    }).pipe(
      inFork(sql, chatId, forkId, leafSlotId),
      // A document the sources can't read means nothing can be assembled to measure.
      Effect.catchTag("AssemblyFailed", (error) =>
        Effect.fail(new StorageError({ operation: "EstimateBackfill", reason: "constraint", message: error.message }))
      ),
      query("EstimateBackfill")
    )

  return { ...reads, EstimateBackfill: estimate } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
