import type { ForkId } from "@dreamspan/shared/chat.ts"
import { type AppApi, CurrentUser } from "@dreamspan/shared/api.ts"
import { TextTooLong } from "@dreamspan/shared/composerApi.ts"
import { summaryDraftKey } from "@dreamspan/shared/drafts.ts"
import {
  type BackfillBasis,
  type BackfillCounts,
  type BackfillEstimate,
  type BoundRates,
  LcmEstimateChanged,
  LcmBackfill,
  LcmEnableOffer
} from "@dreamspan/shared/lcm.ts"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"
import type { RerunTarget } from "@dreamspan/shared/lcm.ts"
import type { ModelChoice } from "@dreamspan/shared/lcmSettings.ts"
import { stageParam } from "@dreamspan/shared/stageLcm.ts"
import { NotFound, ServerError } from "@dreamspan/shared/errors.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect, Option } from "effect"
import { ChatHub } from "../chat/ChatHub.ts"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
import { Reader, Writer } from "../db/Database.ts"
import { DraftTooLarge } from "../db/ops.ts"
import { judgeInputTokens } from "../decision/RefusalJudge.ts"
import { Summarizer } from "../lcm/Summarizer.ts"
import { ExecutionRegistry } from "../execution.ts"
import * as Providers from "../providers/Providers.ts"
import { internal } from "./internal.ts"

/** Tokens billed for an estimate's work: what is sent, read from cache or written to it, and returned. */
const billed = (e: BackfillCounts) => e.uncachedInput + e.cachedInput + e.cacheWrite + e.output

/** Pricing, approval and the backfill as the UI shows it, shared by the LCM handler layers. */
const lcmShared = Effect.gen(function* () {
  const reader = yield* Reader
  const warmth = yield* CacheWarmth
  const hub = yield* ChatHub
  const providers = yield* Providers.Providers
  /** The counts through the summarizer's cost formulas; unpriced when none applies. */
  const priceHistory = (id: UserId, counts: BackfillCounts): Effect.Effect<BackfillEstimate> =>
    Effect.gen(function* () {
      if (counts.model === null || counts.blocked !== null) return { ...counts, cost: null }
      // Thinking is part of each request's output and priced at the output rate, as it is billed.
      const costs = yield* Effect.forEach(counts.plannedRequests ?? [], (request) =>
        providers
          .estimateCost(id, counts.model!.connection, counts.model!.model, {
            inputUncached: request.uncachedInput,
            cacheRead: request.cachedInput,
            cacheWrite: request.cacheWrite,
            cacheWriteLong: 0,
            output: request.output,
            reasoning: null
          })
          .pipe(Effect.catch(() => Effect.succeed(null)))
      )
      const defaults = yield* reader
        .GetGenerationDefaults({ userId: id })
        .pipe(Effect.catch(() => Effect.succeed(null)))
      const judge = defaults?.judge
      const requests = counts.plannedRequests ?? []
      const judged = judge
        ? yield* Effect.forEach(requests, (request) =>
            providers
              .estimateCost(id, judge.connection, judge.model, {
                inputUncached: judgeInputTokens(request.output - (request.thinking ?? 0)),
                cacheRead: 0,
                cacheWrite: 0,
                cacheWriteLong: 0,
                output: 2,
                reasoning: null
              })
              .pipe(Effect.catch(() => Effect.succeed(null)))
          )
        : []
      costs.push(...judged)
      const judgeInput = judge ? requests.reduce((n, r) => n + judgeInputTokens(r.output - (r.thinking ?? 0)), 0) : 0
      const measured = {
        ...counts,
        uncachedInput: counts.uncachedInput + judgeInput,
        output: counts.output + judged.length * 2
      }
      const currency = costs[0]?.currency
      const cost =
        costs.length && currency && costs.every((c) => c !== null && c.currency === currency)
          ? { amount: costs.reduce((n, c) => n + c!.amount, 0), currency }
          : null
      return { ...measured, cost }
    })
  const priced = (
    id: UserId,
    { followers, ...counts }: BackfillBasis["fromScratch"]
  ): Effect.Effect<BackfillEstimate> =>
    Effect.gen(function* () {
      const current = yield* priceHistory(id, counts)
      if (!followers?.length) return current
      const estimates = yield* Effect.forEach(followers, ({ name, ...history }) =>
        Effect.map(priceHistory(id, history), (estimate) => ({ name, ...estimate }))
      )
      return { ...current, followers: estimates }
    })
  const exceeds = (seen: BackfillEstimate | undefined, current: BackfillEstimate) =>
    !seen ||
    seen.stageToken !== current.stageToken ||
    seen.agentEnable !== current.agentEnable ||
    billed(current) > billed(seen) ||
    (current.cost !== null &&
      (seen.cost === null || current.cost.currency !== seen.cost.currency || current.cost.amount > seen.cost.amount))
  const validateApproval = (seen: BackfillEstimate | undefined, current: BackfillEstimate) =>
    exceeds(seen, current) ||
    (seen?.followers?.length ?? 0) !== (current.followers?.length ?? 0) ||
    current.followers?.some((history, i) => exceeds(seen?.followers?.[i], history))
      ? Effect.fail(
          new LcmEstimateChanged({
            message: "The estimate changed. Review the new figures and confirm again.",
            estimate: current
          })
        )
      : Effect.void
  /**
   * What the writer holds the work to. `rates` are the summarizing model's bound rates now, from
   * the server's own estimate (`current`), so a request later priced dearer counts as dearer.
   */
  const approval = (e: BackfillEstimate, rates: BoundRates | null) => ({
    stageToken: e.stageToken ?? null,
    jobs: e.l1Jobs + e.condensations,
    tokens: billed(e),
    cost: e.cost?.amount ?? null,
    currency: e.cost?.currency ?? null,
    rates
  })
  const ratesOf = (id: UserId, e: BackfillCounts): Effect.Effect<BoundRates | null> =>
    e.model === null
      ? Effect.succeed(null)
      : providers.boundRates(id, e.model.connection, e.model.model).pipe(Effect.catch(() => Effect.succeed(null)))
  /** The chat's backfill as the UI shows it, with what is left priced; null when it never had one. */
  const backfillOf = (id: UserId, chatId: ChatId, leafSlotId: SlotId, forkId?: ForkId | null, stageId?: string) =>
    Effect.gen(function* () {
      const status = yield* reader.GetBackfill({ userId: id, chatId, forkId: forkId ?? null, ...stageParam(stageId) })
      if (status === null) return null
      const remaining =
        status.state === "done"
          ? yield* priced(id, {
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
            })
          : yield* priced(
              id,
              (yield* reader.EstimateBackfill({
                selectedOnly: true,
                userId: id,
                chatId,
                leafSlotId,
                forkId: forkId ?? null,
                ...stageParam(stageId)
              })).fromScratch
            )
      return new LcmBackfill({
        chatId,
        state: status.state,
        choice: status.choice,
        startedAt: status.startedAt,
        spentTokens: status.spentTokens,
        spentCost: status.spentCost,
        capTokens: status.capTokens,
        capCost: status.capCost,
        currency: status.currency,
        remaining
      })
    })
  /** Summaries or the setting changed: open chats read the layer again, and the estimate is made again. */
  const changed = (chatId: string, id: Parameters<typeof warmth.refreshUser>[0]) =>
    Effect.andThen(
      Effect.sync(() => hub.publish(chatId as never, { _tag: "Lcm" })),
      warmth.refreshUser(id)
    )
  return { priced, validateApproval, approval, ratesOf, backfillOf, changed }
})

export const makeLcmHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const summarizer = yield* Summarizer
  const userId = Effect.map(CurrentUser, (user) => user.id)
  const { priced, validateApproval, approval, ratesOf, backfillOf, changed } = yield* lcmShared
  return {
    GetSummaryDetails: (params) =>
      Effect.flatMap(CurrentUser, (user) => reader.GetSummaryDetails({ userId: user.id, ...params })).pipe(
        internal("GetSummaryDetails")
      ),
    GetSummary: (params) =>
      Effect.flatMap(CurrentUser, (user) => reader.GetSummary({ userId: user.id, ...params })).pipe(
        internal("GetSummary")
      ),
    EditSummary: (params) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const result = yield* writer.EditSummary({ userId: user.id, ...params })
        yield* changed(result.summary.chatId, user.id)
        return result
      }).pipe(internal("EditSummary")),
    SelectSummaryRevision: (params) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const result = yield* writer.SelectSummaryRevision({ userId: user.id, ...params })
        yield* changed(result.chatId, user.id)
        return result
      }).pipe(internal("SelectSummaryRevision")),
    GetLcmState: (params) =>
      Effect.flatMap(userId, (id) => reader.GetLcmState({ userId: id, ...params })).pipe(internal("GetLcmState")),
    GetLcmCoverage: (params) =>
      Effect.flatMap(userId, (id) => reader.GetLcmCoverage({ userId: id, ...params })).pipe(internal("GetLcmCoverage")),
    ListSummaryRevisions: (params) =>
      Effect.flatMap(userId, (id) => reader.ListSummaryRevisions({ userId: id, ...params })).pipe(
        internal("ListSummaryRevisions")
      ),
    GetLcmEnableOffer: ({ chatId, leafSlotId, forkId, stageId, agentEnable, reset }) =>
      Effect.gen(function* () {
        const id = yield* userId
        const basis = yield* reader.EstimateBackfill({
          userId: id,
          chatId,
          leafSlotId,
          ...(forkId != null ? { forkId } : {}),
          ...stageParam(stageId),
          ...(agentEnable ? { agentEnable } : {}),
          ...(reset ? { reset } : {})
        })
        return new LcmEnableOffer({
          chatId,
          leafSlotId,
          enabled: basis.enabled,
          imported: basis.imported,
          fromScratch: yield* priced(id, basis.fromScratch),
          adopted: basis.adopted ? yield* priced(id, basis.adopted) : null,
          ...(basis.summaryNotesOn?.length ? { summaryNoteOn: true } : {})
        })
      }).pipe(internal("GetLcmEnableOffer")),
    EnableLcm: ({ chatId, leafSlotId, forkId, stageId, workflow, agentEnable, choice, approved }) =>
      Effect.gen(function* () {
        const id = yield* userId
        // Revalidation never grants a higher allowance than the figures the caller saw.
        const revalidate = Effect.gen(function* () {
          const basis = yield* reader.EstimateBackfill({
            userId: id,
            chatId,
            leafSlotId,
            ...(forkId != null ? { forkId } : {}),
            ...stageParam(stageId),
            ...(agentEnable ? { agentEnable } : {})
          })
          const counts = choice === "adopt" ? basis.adopted : basis.fromScratch
          if (counts === null) return yield* new NotFound({ entity: "imported summary", id: chatId })
          const current = yield* priced(id, counts)
          yield* validateApproval(approved, current)
          return { basis, current }
        })
        yield* revalidate
        const imported = yield* reader.ReadLcmImported({
          userId: id,
          chatId,
          leafSlotId,
          ...(forkId != null ? { forkId } : {}),
          ...stageParam(stageId)
        })
        let staged = yield* writer.StageLcmEnable({
          userId: id,
          chatId,
          leafSlotId,
          ...(forkId != null ? { forkId } : {}),
          ...stageParam(stageId),
          choice,
          approved: approval(approved!, null),
          imported
        })
        while (!staged.ready)
          staged = yield* writer.StageLcmEnable({
            userId: id,
            chatId,
            leafSlotId,
            ...(forkId != null ? { forkId } : {}),
            ...stageParam(stageId),
            choice,
            approved: approval(approved!, null),
            imported,
            runId: staged.runId
          })
        // Pricing/settings may also change while a very long range is being staged.
        const { basis: refreshed, current } = yield* revalidate
        const allowance = (seen: BackfillEstimate, now: BackfillEstimate) =>
          Effect.map(ratesOf(id, now), (rates) => ({
            ...approval(seen, rates),
            // Reuse may have eliminated work since preview. Never arm an empty backfill.
            jobs: now.l1Jobs + now.condensations
          }))
        const followers = yield* Effect.forEach(current.followers ?? [], (history, i) =>
          allowance(approved!.followers![i]!, history)
        )
        const done = yield* writer.EnableLcm({
          forkId: forkId ?? null,
          ...stageParam(stageId),
          ...(workflow !== undefined ? { workflow } : {}),
          ...(agentEnable ? { agentEnable } : {}),
          runId: staged.runId,
          userId: id,
          chatId,
          leafSlotId,
          choice,
          approved: yield* allowance(approved!, current),
          followers,
          ...(refreshed.summaryNotesOn?.length ? { switchOff: refreshed.summaryNotesOn } : {})
        })
        // The run is shown again: open tabs read the chat anew.
        hub.publish(chatId, done.unhidden > 0 ? { _tag: "Reload" } : { _tag: "State" })
        yield* changed(chatId, id)
        return yield* backfillOf(id, chatId, leafSlotId, forkId, stageId)
      }).pipe(internal("EnableLcm")),
    GetLcmBackfill: ({ chatId, leafSlotId, forkId, stageId }) =>
      Effect.flatMap(userId, (id) => backfillOf(id, chatId, leafSlotId, forkId, stageId)).pipe(
        internal("GetLcmBackfill")
      ),
    SetLcmBackfill: ({ chatId, leafSlotId, forkId, stageId, action, approved }) =>
      Effect.gen(function* () {
        const id = yield* userId
        if (action === "continue") {
          const basis = yield* reader.EstimateBackfill({
            selectedOnly: true,
            userId: id,
            chatId,
            leafSlotId,
            forkId: forkId ?? null,
            ...stageParam(stageId)
          })
          const current = yield* priced(id, basis.fromScratch)
          yield* validateApproval(approved, current)
          yield* writer.SetBackfill({
            userId: id,
            chatId,
            forkId: forkId ?? null,
            ...stageParam(stageId),
            action,
            approved: approval(approved!, yield* ratesOf(id, basis.fromScratch))
          })
        } else
          yield* writer.SetBackfill({
            userId: id,
            chatId,
            forkId: forkId ?? null,
            ...stageParam(stageId),
            action: action === "pause" ? "pause" : "drive"
          })
        // "Summarize now" and Continue are the clicks that plan; the pool runs what they make.
        if (action !== "pause")
          yield* summarizer.planNow(
            { userId: id, chatId, leafSlotId, ...(forkId ? { forkId } : {}), stageId: stageId ?? "" },
            "completion"
          )
        yield* changed(chatId, id)
        return yield* backfillOf(id, chatId, leafSlotId, forkId, stageId)
      }).pipe(internal("SetLcmBackfill")),
    // One write of the chat's settings, the others kept (DESIGN §8); nothing is planned by it.
    ChangeLcmSettings: ({ chatId, change, forkId, stageId, workflow }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* writer.ChangeLcmSettings({
          userId: id,
          chatId,
          change,
          forkId: forkId ?? null,
          ...stageParam(stageId),
          ...(workflow !== undefined ? { workflow } : {})
        })
        hub.publish(chatId, { _tag: "State" })
        yield* changed(chatId, id)
      }).pipe(internal("ChangeLcmSettings")),
    GetLcmSettings: ({ chatId, leafSlotId, forkId, stageId }) =>
      Effect.flatMap(userId, (id) =>
        reader.LcmSettingsAt({ userId: id, chatId, leafSlotId, forkId: forkId ?? null, ...stageParam(stageId) })
      ).pipe(internal("GetLcmSettings")),
    SetLcmEnabled: ({ chatId, enabled, forkId, stageId }) =>
      Effect.gen(function* () {
        const id = yield* userId
        // The other settings stay as they are; only the switch moves.
        // The switch alone can't put a target above its maximum.
        yield* writer
          .ChangeLcmSettings({
            userId: id,
            chatId,
            forkId: forkId ?? null,
            ...stageParam(stageId),
            change: { enabled }
          })
          .pipe(Effect.catchTag("LcmSettingsInvalid", (error) => Effect.die(error)))
        hub.publish(chatId, { _tag: "State" })
        yield* changed(chatId, id)
      }).pipe(internal("SetLcmEnabled")),
    GetSummaryDraft: ({ summaryId, forkId, stageId, workflow }) =>
      Effect.gen(function* () {
        const id = yield* userId
        // Drafts are the user's own already; the summary must be too, as for every other read.
        yield* reader.GetSummary({
          userId: id,
          summaryId,
          forkId: forkId ?? null,
          ...stageParam(stageId),
          ...(workflow !== undefined ? { workflow } : {})
        })
        return yield* reader.GetDraft({ userId: id, key: summaryDraftKey(summaryId, forkId, stageId, workflow) })
      }).pipe(internal("GetSummaryDraft")),
    SaveSummaryDraft: ({
      summaryId,
      forkId,
      stageId,
      workflow,
      draftId,
      content,
      expectedRowVersion,
      expectedSession,
      baseRevisionId,
      observedDeletion
    }) =>
      Effect.flatMap(userId, (id) =>
        writer.SaveDraft({
          userId: id,
          key: summaryDraftKey(summaryId, forkId, stageId, workflow),
          draftId,
          ...(observedDeletion === undefined ? {} : { observedDeletion }),
          content,
          expectedRowVersion,
          expectedSession,
          baseRevision: baseRevisionId
        })
      ).pipe(
        Effect.catchIf(
          (error): error is DraftTooLarge => error instanceof DraftTooLarge,
          ({ length, max }) => Effect.fail(new TextTooLong({ length, max }))
        ),
        internal("SaveSummaryDraft")
      ),
    SummaryDraftHistory: ({ summaryId, forkId, stageId, workflow, limit, before }) =>
      Effect.flatMap(userId, (id) =>
        reader.DraftHistory({
          userId: id,
          key: summaryDraftKey(summaryId, forkId, stageId, workflow),
          limit,
          ...(before === undefined ? {} : { before })
        })
      ).pipe(internal("SummaryDraftHistory")),
    RestoreSummaryDraft: ({ summaryId, forkId, stageId, workflow, ...restore }) =>
      Effect.flatMap(userId, (id) =>
        writer.RestoreDraftState({ userId: id, key: summaryDraftKey(summaryId, forkId, stageId, workflow), ...restore })
      ).pipe(internal("RestoreSummaryDraft")),
    DiscardSummaryDraft: ({ summaryId, forkId, stageId, workflow, draftId, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        writer.ClearDraft({
          userId: id,
          key: summaryDraftKey(summaryId, forkId, stageId, workflow),
          draftId,
          outcome: "discarded",
          expectedRowVersion
        })
      ).pipe(internal("DiscardSummaryDraft"))
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
})

/** Kept in a small handler layer to stay below TypeScript's RPC union instantiation limit. */
export const makeSummaryRequestHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  // Optional, so the handlers' requirements stay as they were; the server always provides it.
  const execution = yield* Effect.serviceOption(ExecutionRegistry)
  return {
    ListSummaryStyles: () =>
      Effect.sync(() =>
        Option.match(execution, { onNone: () => [], onSome: (registry) => registry.summaries.list() }).map((style) => ({
          id: style.id,
          label: style.label ?? style.id,
          description: style.description ?? null
        }))
      ),
    GetSummaryRunContext: (params) =>
      Effect.flatMap(CurrentUser, (user) => reader.SummaryRunContext({ userId: user.id, ...params })).pipe(
        internal("GetSummaryRunContext")
      ),
    GetSummaryRevisionRequest: (params) =>
      Effect.flatMap(CurrentUser, (user) => reader.GetSummaryRevisionRequest({ userId: user.id, ...params })).pipe(
        internal("GetSummaryRevisionRequest")
      )
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
})

/** Reset summaries (DESIGN §8), in its own layer for the same reason. */
export const makeSummaryDraftStateHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const userId = Effect.map(CurrentUser, (user) => user.id)
  return {
    SummaryDraftState: ({ summaryId, forkId, stageId, workflow, seq }) =>
      Effect.flatMap(userId, (id) =>
        reader.GetDraftState({ userId: id, key: summaryDraftKey(summaryId, forkId, stageId, workflow), seq })
      ).pipe(
        Effect.map((state) => state.content),
        internal("SummaryDraftState")
      )
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
})

export const makeSummarySwipesHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const summarizer = yield* Summarizer
  const { changed } = yield* lcmShared
  /** Why the work couldn't start, in the user's words. */
  const unstarted = {
    held: "Summarizing is paused in this chat, so it can't start now.",
    no_model: "Choose a model to summarize with first.",
    no_room: "The summary model's context is too small to write this summary.",
    none: "This summary can't be written now."
  } as const
  /**
   * An explicit click never waits for a reply (owner, 2026-11-30): the request the planner answers
   * is written and answered in one go, its job enqueued for the pool to claim first. Nothing while
   * the same work is already queued or running in the branch; withdrawn, with the reason, when it
   * can't start.
   */
  const startNow = (params: {
    readonly chatId: ChatId
    readonly forkId?: ForkId | null | undefined
    readonly leafSlotId: SlotId
    readonly target: RerunTarget
    readonly stageId?: string | undefined
    readonly model?: typeof ModelChoice.Type | undefined
  }) =>
    Effect.gen(function* () {
      const { id } = yield* CurrentUser
      const { chatId, leafSlotId, target, model } = params
      const fork = { ...(params.forkId == null ? {} : { forkId: params.forkId }), ...stageParam(params.stageId) }
      const request = yield* writer.AskSummaryNow({ userId: id, chatId, target, ...fork, ...(model ? { model } : {}) })
      if (request === null) return
      const started = yield* summarizer.startRequest({ userId: id, chatId, leafSlotId, ...fork }, request)
      if (started !== "started") {
        yield* writer.SetSummaryRerun({ userId: id, chatId, target, requested: false, ...fork })
        yield* changed(chatId, id)
        return yield* new ServerError({ message: unstarted[started] })
      }
      yield* changed(chatId, id)
    })
  return {
    ListSummarySwipes: (params) =>
      Effect.flatMap(CurrentUser, (user) => reader.ListSummarySwipes({ userId: user.id, ...params })).pipe(
        internal("ListSummarySwipes")
      ),
    // › past the last swipe generates now, as a message's does.
    GenerateSummarySwipe: ({ summaryId, ...params }) =>
      startNow({ ...params, target: { _tag: "Summary", summaryId } }).pipe(internal("GenerateSummarySwipe")),
    // Retry on a failed summary or a job that gave up, through the same path.
    RetrySummary: (params) => startNow(params).pipe(internal("RetrySummary"))
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
})

export const makeResetSummariesHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const summarizer = yield* Summarizer
  const userId = Effect.map(CurrentUser, (user) => user.id)
  const { priced, validateApproval, approval, ratesOf, backfillOf, changed } = yield* lcmShared
  return {
    ResetSummaries: ({ chatId, leafSlotId, forkId, stageId, approved }) =>
      Effect.gen(function* () {
        const id = yield* userId
        // The figures the user saw bound the allowance, as for enabling.
        const basis = yield* reader.EstimateBackfill({
          userId: id,
          chatId,
          leafSlotId,
          ...(forkId != null ? { forkId } : {}),
          ...stageParam(stageId),
          reset: true
        })
        yield* validateApproval(approved, yield* priced(id, basis.fromScratch))
        const done = yield* writer.ResetSummaries({
          userId: id,
          chatId,
          leafSlotId,
          forkId: forkId ?? null,
          ...stageParam(stageId),
          approved: approval(approved!, yield* ratesOf(id, basis.fromScratch))
        })
        // Work already sent stops; its jobs ended in the write, so nothing records it.
        yield* summarizer.stop(done.stopped)
        if (approved!.l1Jobs + approved!.condensations > 0)
          yield* summarizer.planNow(
            { userId: id, chatId, leafSlotId, ...(forkId ? { forkId } : {}), stageId: stageId ?? "" },
            "completion"
          )
        hub.publish(chatId, { _tag: "State" })
        yield* changed(chatId, id)
        return yield* backfillOf(id, chatId, leafSlotId, forkId, stageId)
      }).pipe(internal("ResetSummaries"))
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
})
