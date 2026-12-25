import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import type { VersionBlock } from "@dreamspan/shared/chat.ts"
import { RefusalJudge, UNSENT_TASK } from "../decision/RefusalJudge.ts"
import { Summarizer } from "../lcm/Summarizer.ts"
// Running generations (DESIGN §3.1): one fiber each, any number at once, several under one
// slot. Their text streams to the chat's subscribers as deltas and is saved now and then,
// so a crash keeps most of it. Stopping one keeps its text; a failure becomes a failed
// version with its cause. Everything here runs on the main thread and never blocks it:
// text arrives in chunks, and storage is a message to the writer worker.
import type { ChatId, ForkId, NewVersion, SlotId, Version, VersionId, VersionStage } from "@dreamspan/shared/chat.ts"
import { buildAttemptPlan, refusalKindOf, resolveEffectiveRefusalRetry } from "@dreamspan/shared/refusalRetry.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { resolveModel } from "@dreamspan/shared/providers.ts"
import { shownModel } from "./shownModel.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Stream } from "effect"
import { Reader, Writer } from "../db/Database.ts"
import { serverStoryAt } from "../agent/continuity.ts"
import type { QueueOutcome } from "../db/ops.ts"
import { sectionsDisplay, type ReplySections } from "@dreamspan/shared/replySections.ts"
import { CacheWarmth } from "./CacheWarmth.ts"
import { ChatHub } from "./ChatHub.ts"
import { DecisionEngine } from "../decision/engine.ts"
import { fromItems, type Rewritten, rewriteItems, rewriteText } from "./rewrites.ts"
import { settleHeld } from "./replySections.ts"
import { executionRegistry } from "../execution.ts"
import { OUT_OF_TIME } from "@dreamspan/shared/regexScripts.ts"
import type { LiveRewrite } from "./liveRewrites.ts"
import { Notices } from "./Notices.ts"
import { Providers } from "../providers/Providers.ts"
import { SidecarRunner } from "./SidecarRunner.ts"
import {
  AutoRequestGuard,
  GenerationFailed,
  type GenerationRequest,
  Generator,
  type GeneratorShape
} from "./Generator.ts"

/** How often a generating version's text so far is saved. */
const SAVE_EVERY_MS = 2000
/** How often a stalled stream checks for text not saved yet. */
const SAVE_TICK_MS = 500
const SAVE_TICK: unique symbol = Symbol("save")

/** The longest pause between two live rewrites of one reply (see `pump`). */
const LIVE_PAUSE_MS = 100
/** How many times in a row a failed live rewrite is tried again before waiting for more text. */
const LIVE_RETRIES = 5

interface Running {
  request: GenerationRequest
  /** True when the run executed through the agent strategy (which owns mid-rollout refusal redo). */
  agentic: boolean
  several: boolean
  /** The character passed (`no_reply`): the finished version is marked `silent`. */
  silent?: boolean
  /** The reasoning as the provider sent it, once the reply ended (`native` chunk): saved with the final text. */
  native?: string
  text: string
  /** The reasoning streamed so far (DESIGN §7.4), kept apart from the text. */
  reasoning: string
  /** Whether this generation streamed any reasoning yet (a continuation starts with its source's). */
  reasoned: boolean
  /** The reply's leading tagged sections as parsed so far (replySections.ts), and their panel text. */
  sections: ReplySections | null
  sectionsText: string
  /** An agent reply's steps as last sent, for a subscriber that joins while it runs (spec/AGENTIC.md §5.1). */
  blocks?: ReadonlyArray<VersionBlock> | undefined
  waitingFor?: number | undefined
  steps: ReadonlyArray<RolloutStep> | null
  stages?: ReadonlyArray<VersionStage> | undefined
  /** What a reply parser holds back for now, kept if the reply ends here. */
  held: { readonly held: string; readonly into: "body" | "section" } | null
  /**
   * What subscribers were last sent of the text, reasoning and section panel: the texts above
   * through the live rewrites (liveRewrites.ts), or as they are (`direct`). `pending` until
   * the first rewrite says whether any script applies; nothing is sent until then.
   */
  shown: { text: string; reasoning: string; sections: string }
  sequence: number
  mode: "pending" | "direct" | "rewrite"
  /** Texts changed since the last rewrite started, and whether one is running. */
  dirty: boolean
  pumping: boolean
  /** Scripts already reported as failing while this reply streamed. */
  reported: Set<string>
  /** Live rewrites that failed in a row (`pump`). */
  failures: number
  /** Ended: nothing more is sent as it streams. */
  closed: boolean
  waitingCache: boolean
  thinking: boolean
  thinkingTokens: number
  savedAt: number
  /** Text, reasoning or sections changed since the last save. */
  unsaved: boolean
  /** Stopped by the user (`stopped`), as opposed to the server going down (`interrupted`). */
  stopped: boolean
  fiber: Fiber.Fiber<void, GenerationFailed> | undefined
  /** The version as saved when the generation ended. */
  final: Version | undefined
  /** Serving upstream route / group reported by the provider (e.g. UnoRouter supplier group). */
  upstream: string | null
}

export class Generations extends Context.Service<
  Generations,
  {
    /** Starts generating into a version that was just created with status `generating`. */
    readonly start: (request: GenerationRequest) => Effect.Effect<void>
    /** Stops one generation and returns its version as saved; NotFound unless it's running and the user's. */
    readonly stop: (userId: UserId, versionId: VersionId) => Effect.Effect<Version, NotFound>
    /** The text so far of each version generating in a chat. */
    readonly live: (chatId: ChatId) => Array<{
      readonly versionId: VersionId
      readonly text: string
      readonly sequence: number
      readonly waitingCache?: boolean
      readonly thinking?: boolean
      readonly thinkingTokens?: number
      readonly reasoning?: string
      readonly sections?: string
      readonly blocks?: ReadonlyArray<VersionBlock>
      readonly waitingFor?: number
      readonly steps?: ReadonlyArray<RolloutStep>
      readonly stages?: ReadonlyArray<VersionStage>
    }>
    /** The versions generating in a chat. */
    readonly runningIn: (chatId: ChatId, forkIds?: ReadonlyArray<ForkId>) => Array<VersionId>
    /** After a write moved the send queue: starts the reply it posted, and publishes what changed. */
    readonly continueQueue: (userId: UserId, outcome: typeof QueueOutcome.Type) => Effect.Effect<void>
  }
>()("rp/chat/Generations") {
  static readonly layer = Layer.effect(
    Generations,
    Effect.gen(function* () {
      const summaries = yield* Summarizer
      const judge = yield* RefusalJudge
      const writer = yield* Writer
      const reader = yield* Reader
      const files = yield* Effect.serviceOption(WorkshopFiles)
      const hub = yield* ChatHub
      const notices = yield* Notices
      const generator = yield* Generator
      const providers = yield* Effect.serviceOption(Providers)
      const sidecars = yield* Effect.serviceOption(SidecarRunner)
      const warmth = yield* Effect.serviceOption(CacheWarmth)
      // Decision points that act after a reply (spec/AGENTIC.md §7: presence); optional.
      const decisions = yield* Effect.serviceOption(DecisionEngine)
      const { liveRewrites } = yield* executionRegistry
      const scope = yield* Effect.scope
      const running = new Map<VersionId, Running>()

      // Versions a previous process left generating can't continue: they keep their text.
      // What was queued behind them posts without replies (chatSetupWrites.ts).
      const { interrupted, queued } = yield* writer.InterruptGenerations()
      const settleSwipe = Effect.fnUntraced(function* (versionId?: VersionId) {
        const pending = yield* writer.SettleWorkshopSwipe(versionId ? { versionId } : {})
        let restored = pending.restored
        if (Option.isNone(files)) return restored
        for (const job of pending.files) {
          for (const file of job.files) {
            const didRestore = yield* files.value
              .restoreSwipeFile(job.actor, file)
              .pipe(
                Effect.catch(() =>
                  Effect.logWarning("A workshop file could not be restored from its version.").pipe(Effect.as(false))
                )
              )
            if (didRestore) restored++
          }
          yield* writer.ForgetWorkshopSwipeFiles({ userId: job.actor.id, versionId: job.versionId })
        }
        return restored
      })
      yield* settleSwipe()
      if (interrupted > 0) yield* Effect.logWarning(`${interrupted} generations were interrupted by the last shutdown`)
      if (queued > 0)
        yield* Effect.logWarning(`${queued} queued messages were posted or dropped after the last shutdown`)

      /** The text and sections to save: with what a parser holds back, as if the reply ended now. */
      const settled = (entry: Running) => {
        const { text, sections } = settleHeld(entry.text, entry.sections, entry.held)
        return { content: text, ...(sections ? { replySections: sections } : {}) }
      }

      const save = (entry: Running, status: Version["status"], error: Version["error"]) =>
        writer.SaveGeneration({
          userId: entry.request.userId,
          versionId: entry.request.versionId,
          ...settled(entry),
          ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
          status,
          error
        })

      /**
       * A finished reply is read by the judge model, if the user chose one: a refusal marks the
       * version and leaves its text (spec/LCM.md §2.4). A judge that fails marks nothing.
       */
      const markIfRefused = (request: GenerationRequest, text: string, at?: "ending") =>
        judge
          .judge({
            userId: request.userId,
            chatId: request.chatId,
            text,
            versionId: request.versionId,
            // A reply never sent: the judge reads what it wrote instead, if the user turned that on.
            ...(at ? { at, instruction: UNSENT_TASK } : {})
          })
          .pipe(
            Effect.flatMap((verdict) =>
              verdict === "refused"
                ? writer
                    .MarkVersion({ userId: request.userId, versionId: request.versionId, mark: "refused" })
                    .pipe(
                      Effect.tap((version) =>
                        Effect.sync(() => hub.publish(request.chatId, { _tag: "Version", version }))
                      )
                    )
                : Effect.void
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("judging a reply failed", cause)
            ),
            Effect.asVoid
          )

      const finish = (entry: Running, exit: Exit.Exit<void, GenerationFailed>) =>
        Effect.gen(function* () {
          let { request } = entry
          let status: Version["status"] = "complete"
          let error: Version["error"] = null
          let unsent: string | undefined
          if (Exit.isFailure(exit)) {
            if (Cause.hasInterruptsOnly(exit.cause)) {
              status = entry.stopped ? "stopped" : "interrupted"
            } else {
              status = "failed"
              const failure = Cause.findErrorOption(exit.cause)
              if (Option.isSome(failure)) {
                const { contextLimit, outputLimit } = failure.value
                unsent = failure.value.unsent
                error = {
                  class: failure.value.class,
                  message: failure.value.message,
                  ...(contextLimit === undefined ? {} : { contextLimit }),
                  ...(outputLimit === undefined ? {} : { outputLimit })
                }
              } else {
                yield* Effect.logError("generation crashed", exit.cause)
                error = { class: "unknown", message: "The generation failed unexpectedly." }
              }
            }
          }
          entry.closed = true
          // A reply that ended with text goes through the scripts with neither flag, as ST's
          // cleanUpMessage runs them on what it received (ARCHITECTURE §12, "Rewrites"): its
          // body once the sections are out, its reasoning and each section's text (placement
          // 6); a continuation with the text it continues, which they rewrote already.
          const { content, replySections } = settled(entry)
          const written: Rewritten =
            (status === "complete" || status === "stopped") &&
            !(request.splitSwipe?.mode === "resume" && request.initial)
              ? yield* rewriteText(reader, {
                  userId: request.userId,
                  chatId: request.chatId,
                  forkId: request.forkId,
                  at: { slotId: request.slotId, versionId: request.versionId },
                  edit: false,
                  content,
                  reasoning: entry.reasoning || undefined,
                  sections: replySections
                })
              : {
                  content,
                  ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
                  ...(replySections ? { sections: replySections } : {})
                }
          entry.text = written.content
          if (written.reasoning !== undefined) entry.reasoning = written.reasoning
          // A reply that ended before its first live rewrite came back (a short one, a busy
          // host) has shown nothing yet: its stream ends on the texts as saved, which went
          // through the scripts.
          if (entry.mode === "pending" && (status === "complete" || status === "stopped")) {
            send(entry, "text", entry.text)
            send(entry, "reasoning", entry.reasoning)
            send(entry, "sections", sectionsDisplay(written.sections))
          }
          // The final save posts what was queued behind this reply, in the same transaction.
          const saved = yield* Effect.exit(
            writer.FinishGeneration({
              userId: request.userId,
              versionId: request.versionId,
              content: written.content,
              ...(written.sections ? { replySections: written.sections } : {}),
              ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
              ...(entry.native !== undefined && status === "complete" ? { nativeReasoning: entry.native } : {}),
              status,
              error,
              ...(entry.several ? { discardEmpty: true } : {}),
              ...(entry.silent && status === "complete" ? { mark: "silent" as const } : {}),
              ...(written.rewrite ? { rewrite: written.rewrite } : {})
            })
          )
          running.delete(request.versionId)
          if (Exit.isFailure(saved))
            return yield* Effect.logError(`saving generation ${request.versionId} failed`, saved.cause)
          const restored = !request.workshopSwipe
            ? 0
            : yield* settleSwipe(request.versionId).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Restoring the previous swipe’s changes failed", error).pipe(Effect.as(0))
                )
              )
          if (restored) {
            hub.publish(request.chatId, { _tag: "WorkshopSwipe", message: "Restored the previous swipe’s changes." })
            notices.publish(request.userId, { _tag: "LibraryChanged" })
            if (Option.isSome(warmth)) yield* warmth.value.refreshUser(request.userId, true)
          }
          const finished = saved.value
          entry.final = finished.version
          if (finished.removedSlotId)
            request = { ...request, slotId: finished.version.slotId, versionId: finished.version.id }
          if (finished.removedSlotId) hub.publish(request.chatId, { _tag: "Reload" })
          else hub.publish(request.chatId, { _tag: "Version", version: finished.version })

          // Automated refusal retry for non-agentic replies, Regenerate, and Continue
          // (spec/REFUSAL-RETRY.md §3.2). Agentic/workshop rollouts handle refusal fallback
          // in-rollout via Mikuswarm fork-point mechanics so side effects are preserved.
          const retry = request.refusalRetry
          let softChecked = false
          if (
            retry &&
            retry.enabled &&
            !entry.agentic &&
            !entry.stopped &&
            status !== "interrupted" &&
            !request.replyOnly &&
            !entry.silent &&
            error?.class !== "length_cutoff"
          ) {
            const currentAttempt = retry.plan[retry.attemptIndex]
            const modelChoice = currentAttempt
              ? { connection: currentAttempt.connection, model: currentAttempt.model }
              : (request.model ?? null)
            const newVisibleBody = request.initial
              ? written.content.slice(request.initial.text.length)
              : written.content
            let refusalReason: string | null = null
            if (status === "failed" && error?.class === "refused") {
              refusalReason = error.message || "Provider refused"
            } else if (status === "complete" && newVisibleBody.trim() === "") {
              refusalReason = "Empty reply body"
              yield* writer.MarkVersion({ userId: request.userId, versionId: request.versionId, mark: "refused" }).pipe(
                Effect.tap((version) => Effect.sync(() => hub.publish(request.chatId, { _tag: "Version", version }))),
                Effect.catch(() => Effect.void)
              )
            } else if (retry.softRefusal.enabled && retry.softRefusal.detector) {
              if (status === "complete" && newVisibleBody.trim() !== "") {
                softChecked = true
                const res = yield* judge.detectSoftRefusal({
                  userId: request.userId,
                  chatId: request.chatId,
                  text: newVisibleBody,
                  config: retry.softRefusal,
                  modelChoice,
                  versionId: request.versionId
                })
                if (res.verdict === "refused") {
                  refusalReason =
                    res.method === "system-one" && res.probability !== undefined
                      ? `Soft refusal (${Math.round(res.probability * 100)}%)`
                      : "Soft refusal"
                  yield* writer
                    .MarkVersion({ userId: request.userId, versionId: request.versionId, mark: "refused" })
                    .pipe(
                      Effect.tap((version) =>
                        Effect.sync(() => hub.publish(request.chatId, { _tag: "Version", version }))
                      ),
                      Effect.catch(() => Effect.void)
                    )
                  if (Option.isSome(sidecars)) {
                    yield* sidecars.value.cancelInternal(request.versionId).pipe(Effect.catch(() => Effect.void))
                  }
                }
              } else if (status === "failed" && error?.class === "contract" && unsent) {
                softChecked = true
                const res = yield* judge.detectSoftRefusal({
                  userId: request.userId,
                  chatId: request.chatId,
                  text: unsent,
                  config: retry.softRefusal,
                  modelChoice,
                  versionId: request.versionId,
                  at: "ending"
                })
                if (res.verdict === "refused") {
                  refusalReason =
                    res.method === "system-one" && res.probability !== undefined
                      ? `Soft refusal (${Math.round(res.probability * 100)}%)`
                      : "Soft refusal"
                  yield* writer
                    .MarkVersion({ userId: request.userId, versionId: request.versionId, mark: "refused" })
                    .pipe(
                      Effect.tap((version) =>
                        Effect.sync(() => hub.publish(request.chatId, { _tag: "Version", version }))
                      ),
                      Effect.catch(() => Effect.void)
                    )
                }
              }
            }
            const nextAttempt = retry.plan[retry.attemptIndex + 1]
            // Record refusal telemetry & differential refusal success on discount-router groups.
            if (Option.isSome(providers) && modelChoice && entry.upstream) {
              const resolvedKey = yield* reader.GetModel({ userId: request.userId, modelId: modelChoice.model }).pipe(
                Effect.map((m) => m.key),
                Effect.catch(() => Effect.succeed<string | null>(null))
              )
              if (resolvedKey) {
                if (refusalReason !== null) {
                  yield* providers.value
                    .observeRefusal({
                      userId: request.userId,
                      connectionId: modelChoice.connection,
                      modelKey: resolvedKey,
                      group: entry.upstream,
                      kind: status === "failed" && error?.class === "refused" ? "hard" : "soft"
                    })
                    .pipe(Effect.catch(() => Effect.void))
                } else if (status === "complete" && retry.refusedRoutes && retry.refusedRoutes.length > 0) {
                  yield* providers.value
                    .observeDifferentialSuccess({
                      userId: request.userId,
                      connectionId: modelChoice.connection,
                      modelKey: resolvedKey,
                      refusedGroups: retry.refusedRoutes,
                      succeededGroup: entry.upstream
                    })
                    .pipe(Effect.catch(() => Effect.void))
                }
              }
            }
            if (refusalReason !== null && nextAttempt !== undefined && !entry.stopped) {
              const nextRefusedRoutes = entry.upstream
                ? [...new Set([...(retry.refusedRoutes ?? []), entry.upstream])]
                : [...(retry.refusedRoutes ?? [])]
              const sameModel =
                modelChoice !== null &&
                nextAttempt.connection === modelChoice.connection &&
                nextAttempt.model === modelChoice.model
              const currentModelName = modelChoice
                ? yield* reader.GetModel({ userId: request.userId, modelId: modelChoice.model }).pipe(
                    Effect.map((m) => resolveModel(m.key, m.upstream, m.overrides).name.value),
                    Effect.catch(() => Effect.succeed(modelChoice.model as string))
                  )
                : "Unknown model"
              const nextPrior = [
                ...retry.prior,
                {
                  versionId: request.versionId,
                  swipeNumber: finished.version.ordinal + 1,
                  model: currentModelName,
                  reason: refusalReason
                }
              ]
              const currentSlot = yield* reader
                .GetSlot({
                  userId: request.userId,
                  slotId: request.slotId,
                  forkId: request.forkId ?? null
                })
                .pipe(Effect.option)
              const newVersion: NewVersion = {
                writer: "model",
                content: request.initial?.text ?? "",
                status: "generating",
                origin: "generated",
                macroMode: "verbatim",
                speakerEntityId: finished.version.speakerEntityId,
                ...(request.initial?.reasoning ? { reasoning: request.initial.reasoning } : {}),
                ...(finished.version.images === undefined ? {} : { images: finished.version.images }),
                ...(finished.version.direction ? { direction: finished.version.direction } : {}),
                ...(request.initial && finished.version.sourceVersionId
                  ? { sourceVersionId: finished.version.sourceVersionId }
                  : {})
              }
              const added = Option.isSome(currentSlot)
                ? yield* writer
                    .AddSelectedVersion({
                      userId: request.userId,
                      slotId: request.slotId,
                      forkId: request.forkId ?? null,
                      expectedRowVersion: currentSlot.value.entry.rowVersion,
                      version: newVersion,
                      model: { connection: nextAttempt.connection, model: nextAttempt.model }
                    })
                    .pipe(Effect.option)
                : Option.none()
              if (Option.isSome(added)) {
                yield* writer
                  .RecordRefusalRetries({
                    userId: request.userId,
                    versionId: added.value.version.id,
                    retries: nextPrior
                  })
                  .pipe(Effect.catch(() => Effect.void))
                const slot = yield* reader
                  .GetSlot({
                    userId: request.userId,
                    slotId: request.slotId,
                    forkId: added.value.forkId
                  })
                  .pipe(Effect.option)
                if (Option.isSome(slot)) hub.publish(request.chatId, { _tag: "Slot", entry: slot.value.entry })
                yield* startGeneration({
                  ...request,
                  versionId: added.value.version.id,
                  forkId: added.value.forkId,
                  model: { connection: nextAttempt.connection, model: nextAttempt.model },
                  ...(sameModel && nextRefusedRoutes.length > 0 ? { excludeRoutes: nextRefusedRoutes } : {}),
                  refusalRetry: {
                    ...retry,
                    attemptIndex: retry.attemptIndex + 1,
                    prior: nextPrior,
                    ...(sameModel ? { refusedRoutes: nextRefusedRoutes } : { refusedRoutes: [] })
                  }
                })
                return
              }
            }
          }

          // A reply that ended on its own is news wherever the user is (DESIGN §10.1).
          if (status === "complete" || status === "failed") {
            notices.publish(request.userId, {
              _tag: "ReplyFinished",
              chatId: request.chatId,
              slotId: request.slotId,
              versionId: request.versionId,
              status
            })
          }
          if (!softChecked && !request.replyOnly && status === "complete" && entry.text.trim() !== "")
            yield* Effect.forkIn(markIfRefused(request, entry.text), scope)
          // The ending check (spec/REPLY-CONTRACT.md §3.6): observe-only, it marks the failed reply.
          if (!softChecked && !request.replyOnly && status === "failed" && error?.class === "contract" && unsent)
            yield* Effect.forkIn(markIfRefused(request, unsent, "ending"), scope)
          // A pass said nothing, so there's nothing for a decision point to read after it.
          if (!request.replyOnly && status === "complete" && !entry.silent && Option.isSome(decisions))
            yield* Effect.forkIn(
              decisions.value
                .afterReply({
                  userId: request.userId,
                  chatId: request.chatId,
                  slotId: request.slotId,
                  versionId: request.versionId,
                  forkId: request.forkId ?? null
                })
                .pipe(
                  Effect.tap((changed) =>
                    Effect.sync(() => {
                      if (changed) hub.publish(request.chatId, { _tag: "State" })
                    })
                  )
                ),
              scope
            )
          if (!request.replyOnly && status === "complete")
            yield* summaries.afterReply({
              userId: request.userId,
              chatId: request.chatId,
              leafSlotId: request.slotId,
              ...(request.forkId === undefined ? {} : { forkId: request.forkId ?? null }),
              triggerVersionId: request.versionId
            })
          yield* continueQueue(request.userId, finished)
        })

      /**
       * After the queue moved: the reply it posted starts, and subscribers hear of both. The
       * queue goes out first, before anything here waits, so queue events leave in the order
       * the writer committed them: a reply posted from this queue may end at once and publish
       * the next queue, and an older one must never follow it.
       */
      const continueQueue = (userId: GenerationRequest["userId"], outcome: typeof QueueOutcome.Type) =>
        Effect.gen(function* () {
          if (!outcome.queueChanged) return
          hub.publish(outcome.chatId, { _tag: "Queue", queue: outcome.queue })
          for (const next of outcome.next === null ? [] : [outcome.next, ...(outcome.more ?? [])])
            yield* startGeneration({
              userId,
              chatId: outcome.chatId,
              slotId: next.slotId,
              versionId: next.versionId,
              ...(next.forkId === undefined ? {} : { forkId: next.forkId })
            })
          yield* publishPosted(userId, outcome.chatId, outcome.posted)
        })

      /** Slots the queue posted, then the chat whose leaf they moved. */
      const publishPosted = (userId: GenerationRequest["userId"], chatId: ChatId, posted: ReadonlyArray<SlotId>) =>
        Effect.gen(function* () {
          if (posted.length === 0) return
          for (const slotId of posted) {
            const { entry } = yield* reader.GetSlot({ userId, slotId })
            hub.publish(chatId, { _tag: "Slot", entry })
          }
          hub.publish(chatId, { _tag: "Chat", chat: yield* reader.GetChat({ userId, chatId }) })
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("publishing posted messages failed", cause)))

      /** Sends what changed of one shown text: added at its end, or replaced from where it differs. */
      const send = (entry: Running, field: keyof Running["shown"], next: string) => {
        const previous = entry.shown[field]
        if (next === previous) return
        let offset = 0
        if (next.startsWith(previous)) offset = previous.length
        else {
          const end = Math.min(previous.length, next.length)
          while (offset < end && previous.charCodeAt(offset) === next.charCodeAt(offset)) offset++
        }
        entry.shown[field] = next
        const { chatId, versionId } = entry.request
        const _tag = field === "text" ? "Delta" : field === "reasoning" ? "Reasoning" : "Section"
        hub.publish(chatId, {
          _tag,
          versionId,
          offset,
          text: next.slice(offset),
          sequence: ++entry.sequence,
          ...(offset < previous.length ? { replace: true } : {})
        })
      }

      /** The texts as they are, sent as they stream (no rewrite applies). */
      const sendRaw = (entry: Running) => {
        send(entry, "text", entry.text)
        send(entry, "reasoning", entry.reasoning)
        send(entry, "sections", entry.sectionsText)
      }

      /**
       * Rewrites the texts so far and sends them, again while they changed meanwhile: one
       * rewrite at a time per reply, each on the newest text, so chunks that arrive during one
       * are taken together by the next. A rewrite that fails sends nothing: the texts shown
       * stay as they were and the next rewrite tries again, since what failed may be a script
       * that would take something out (a worker that's busy or restarting, say).
       */
      const pump = (entry: Running, steps: ReadonlyArray<LiveRewrite>): Effect.Effect<void> =>
        Effect.gen(function* () {
          while (entry.dirty && !entry.closed) {
            entry.dirty = false
            const { text, reasoning, sections } = entry
            const started = Date.now()
            const items = rewriteItems(text, reasoning || undefined, sections)
            let current: ReadonlyArray<{ readonly text: string }> = items
            let active = false
            let failed = false
            for (const step of steps) {
              // Each rewrite takes what the one before made.
              const given = current.map((item, i) => ({ text: item.text, kind: items[i]!.kind }))
              const result = yield* Effect.suspend(() => step.rewrite({ reader }, entry.request, given)).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.as(
                        entry.failures++ === 0
                          ? Effect.logWarning(
                              `live rewrite ${step.id} failed; the shown text waits for the next`,
                              cause
                            )
                          : Effect.void,
                        "failed" as const
                      )
                )
              )
              if (result === "failed") {
                failed = true
                break
              }
              if (result === null) continue
              // A script that ran out of time (a busy host) left a text as it came, which may
              // hold what it takes out: as a failure, what's shown waits for the next rewrite.
              if (result.texts.some((text) => text.failed.some((failure) => failure.reason === OUT_OF_TIME))) {
                if (entry.failures++ === 0)
                  yield* Effect.logWarning(`live rewrite ${step.id} ran out of time; tried again`)
                failed = true
                break
              }
              active = true
              current = result.texts
              for (const failure of result.texts.flatMap((r) => r.failed)) {
                const key = `${failure.script.scope}:${failure.script.id}`
                if (entry.reported.has(key)) continue
                entry.reported.add(key)
                yield* Effect.logWarning("A regex script was skipped while a reply streamed")
              }
            }
            if (entry.closed) return
            if (failed) {
              // Tried again soon even if nothing more arrives, a few times; then with the next chunk.
              if (entry.failures <= LIVE_RETRIES) {
                entry.dirty = true
                yield* Effect.sleep(LIVE_PAUSE_MS)
              }
              continue
            }
            entry.failures = 0
            if (!active) {
              // Nothing changes this reply's text: it streams as it is from now on.
              entry.mode = "direct"
              return sendRaw(entry)
            }
            entry.mode = "rewrite"
            // Only text that went through the scripts is ever shown: what came meanwhile waits
            // for the next rewrite, so nothing a script takes out shows for a moment.
            const next = fromItems(current, text, reasoning || undefined, sections)
            send(entry, "text", next.content)
            send(entry, "reasoning", next.reasoning ?? "")
            send(entry, "sections", sectionsDisplay(next.sections))
            // As long again before the next one (at most 100 ms), so a long reply under heavy
            // scripts takes about half a reader worker, not all of one, while it streams.
            const spent = Date.now() - started
            if (entry.dirty && spent >= 5) yield* Effect.sleep(Math.min(spent, LIVE_PAUSE_MS))
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              entry.pumping = false
            })
          )
        )

      /** After a chunk: sends it, or has the texts so far rewritten (`pump`). */
      const changed = (entry: Running) => {
        if (entry.mode === "direct") return Effect.sync(() => sendRaw(entry))
        entry.dirty = true
        if (entry.pumping) return Effect.void
        entry.pumping = true
        return Effect.asVoid(Effect.forkIn(pump(entry, liveRewrites.list()), scope))
      }

      const run = (gen: GeneratorShape, entry: Running) =>
        gen
          .generate({
            ...entry.request,
            onNotice: (message) =>
              hub.publish(entry.request.chatId, { _tag: "RequestNotice", versionId: entry.request.versionId, message }),
            onWaitingCache: (waiting) => {
              entry.waitingCache = waiting
              hub.publish(entry.request.chatId, { _tag: "WaitingCache", versionId: entry.request.versionId, waiting })
            },
            onUpstream: (upstream) => {
              entry.upstream = upstream
            }
          })
          .pipe(
            // A tick in the same loop as the chunks, so a stream that stalls still gets its
            // text saved, and never after the final save.
            Stream.merge(
              Stream.map(Stream.tick(SAVE_TICK_MS), (): typeof SAVE_TICK => SAVE_TICK),
              { haltStrategy: "left" }
            ),
            Stream.runForEach((chunk) =>
              Effect.suspend(() => {
                if (chunk === SAVE_TICK) return saveSoFar(entry)
                if (typeof chunk === "object" && "several" in chunk) {
                  entry.several = true
                  return Effect.void
                }
                if (typeof chunk === "object" && "silent" in chunk) {
                  entry.silent = true
                  return Effect.void
                }
                if (typeof chunk === "object" && "thinking" in chunk) {
                  if (entry.thinking !== chunk.thinking) {
                    entry.thinking = chunk.thinking
                    // Use the shown offset even when a rewrite is still running. No raw text or
                    // signature crosses this boundary, and older clients see a harmless empty delta.
                    hub.publish(entry.request.chatId, {
                      _tag: "Reasoning",
                      versionId: entry.request.versionId,
                      offset: entry.shown.reasoning.length,
                      text: "",
                      sequence: ++entry.sequence,
                      thinking: chunk.thinking
                    })
                  }
                  return Effect.void
                }
                if (typeof chunk === "object" && "thinkingTokens" in chunk) {
                  if (chunk.thinkingTokens >= 0 && chunk.thinkingTokens !== entry.thinkingTokens) {
                    entry.thinkingTokens = chunk.thinkingTokens
                    hub.publish(entry.request.chatId, {
                      _tag: "Reasoning",
                      versionId: entry.request.versionId,
                      offset: entry.shown.reasoning.length,
                      text: "",
                      sequence: ++entry.sequence,
                      thinkingTokens: chunk.thinkingTokens
                    })
                  }
                  return Effect.void
                }
                if (typeof chunk === "object" && "native" in chunk) {
                  entry.native = chunk.native
                  return Effect.void
                }
                if (typeof chunk === "object" && "post" in chunk)
                  return Effect.gen(function* () {
                    // A live rewrite owns the old message until it finishes. No chunks of the
                    // next message can arrive while send_message awaits this boundary.
                    while (entry.pumping) yield* Effect.sleep(5)
                    const { request } = entry
                    const { content, replySections } = settled(entry)
                    const written = yield* rewriteText(reader, {
                      userId: request.userId,
                      chatId: request.chatId,
                      forkId: request.forkId,
                      at: { slotId: request.slotId, versionId: request.versionId },
                      edit: false,
                      content,
                      reasoning: entry.reasoning || undefined,
                      sections: replySections
                    })
                    const next = yield* writer.PostRolloutMessage({
                      userId: request.userId,
                      rolloutId: chunk.post.rolloutId,
                      versionId: request.versionId,
                      toolCallId: chunk.post.toolCallId,
                      content: written.content,
                      ...(written.reasoning ? { reasoning: written.reasoning } : {}),
                      ...(written.sections ? { replySections: written.sections } : {}),
                      ...(written.rewrite ? { rewrite: written.rewrite } : {})
                    })
                    running.delete(request.versionId)
                    entry.request = { ...request, slotId: next.slotId, versionId: next.versionId }
                    running.set(next.versionId, entry)
                    entry.text = ""
                    entry.reasoning = ""
                    entry.reasoned = false
                    entry.sections = null
                    entry.sectionsText = ""
                    entry.held = null
                    entry.steps = null
                    entry.shown = { text: "", reasoning: "", sections: "" }
                    entry.sequence = 0
                    entry.thinking = false
                    entry.thinkingTokens = 0
                    entry.mode = liveRewrites.list().length > 0 ? "pending" : "direct"
                    entry.dirty = false
                    entry.savedAt = Date.now()
                    entry.unsaved = false
                    const previous = yield* reader.GetSlot({
                      userId: request.userId,
                      slotId: request.slotId,
                      forkId: request.forkId ?? null
                    })
                    hub.publish(request.chatId, { _tag: "Slot", entry: previous.entry })
                    const working = yield* reader.GetSlot({
                      userId: request.userId,
                      slotId: next.slotId,
                      forkId: request.forkId ?? null
                    })
                    hub.publish(request.chatId, { _tag: "Slot", entry: working.entry })
                    const chat = yield* reader.GetChat({ userId: request.userId, chatId: request.chatId })
                    hub.publish(request.chatId, { _tag: "Chat", chat })
                    chunk.post.resolve(next)
                  }).pipe(
                    // Once the post commits, Stop must observe its new working version.
                    Effect.uninterruptible,
                    Effect.mapError(
                      () => new GenerationFailed({ class: "server", message: "The server couldn't post the message." })
                    ),
                    Effect.tapCause((cause) => Effect.sync(() => chunk.post.reject(cause)))
                  )
                if (typeof chunk === "string") {
                  entry.text += chunk
                } else if ("agentic" in chunk) {
                  entry.agentic = true
                  return Effect.void
                } else if ("sections" in chunk) {
                  entry.sections = chunk.sections
                  entry.sectionsText += chunk.text
                } else if ("held" in chunk) {
                  entry.held = chunk
                  return Effect.void
                } else if ("steps" in chunk) {
                  // Steps go to subscribers as they stand; the transcript is what keeps them.
                  const { chatId } = entry.request
                  const versionId = chunk.versionId ?? entry.request.versionId
                  if (versionId === entry.request.versionId) {
                    entry.steps = chunk.steps
                    if (chunk.stages !== undefined) entry.stages = chunk.stages
                    entry.blocks = chunk.blocks
                    entry.waitingFor = chunk.waitingFor
                  }
                  hub.publish(chatId, {
                    _tag: "Steps",
                    versionId,
                    steps: chunk.steps,
                    ...(chunk.stages === undefined ? {} : { stages: chunk.stages }),
                    ...(chunk.blocks === undefined ? {} : { blocks: chunk.blocks }),
                    ...(chunk.blockBoundary ? { blockBoundary: true } : {}),
                    ...(chunk.waitingFor ? { waitingFor: chunk.waitingFor } : {})
                  })
                  if (versionId !== entry.request.versionId)
                    return reader.GetVersion({ userId: entry.request.userId, versionId }).pipe(
                      Effect.tap((version) => Effect.sync(() => hub.publish(chatId, { _tag: "Version", version }))),
                      Effect.catch(() => Effect.void),
                      Effect.asVoid
                    )
                  return Effect.void
                } else if ("restart" in chunk) {
                  // Back to where it began (a continuation's source text stays).
                  const initial = entry.request.initial
                  entry.text = initial?.text ?? ""
                  entry.reasoning = initial?.reasoning ?? ""
                  entry.reasoned = false
                  entry.sections = initial?.sections ?? null
                  entry.sectionsText = sectionsDisplay(initial?.sections)
                  entry.held = null
                  if (entry.thinking || entry.thinkingTokens > 0) {
                    entry.thinking = false
                    entry.thinkingTokens = 0
                    hub.publish(entry.request.chatId, {
                      _tag: "Reasoning",
                      versionId: entry.request.versionId,
                      offset: entry.shown.reasoning.length,
                      text: "",
                      sequence: ++entry.sequence,
                      thinking: false,
                      thinkingTokens: 0
                    })
                  }
                } else {
                  if (chunk.reasoning.length === 0) return Effect.void
                  // A continuation's own reasoning goes after its source's, a paragraph apart.
                  const text =
                    !entry.reasoned && entry.reasoning.length > 0 ? `\n\n${chunk.reasoning}` : chunk.reasoning
                  entry.reasoned = true
                  entry.reasoning += text
                }
                entry.unsaved = true
                return Effect.andThen(
                  changed(entry),
                  Effect.suspend(() => saveSoFar(entry))
                )
              })
            ),
            (generation) =>
              entry.request.workshopSwipe ? Effect.andThen(entry.request.workshopSwipe, generation) : generation,
            Effect.onExit((exit) => finish(entry, exit)),
            Effect.provideService(AutoRequestGuard, entry.request.autoGuard ?? null)
          )

      /** Saves the text so far now and then, so a crash keeps most of it. */
      const saveSoFar = (entry: Running) => {
        if (!entry.unsaved || Date.now() - entry.savedAt < SAVE_EVERY_MS) return Effect.void
        entry.savedAt = Date.now()
        entry.unsaved = false
        return save(entry, "generating", null).pipe(
          // Gone for good (purged from the bin): nothing it writes would be kept.
          Effect.catchTag("NotFound", () =>
            Effect.suspend(() => {
              entry.stopped = true
              return Effect.interrupt
            })
          ),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("saving a generation's text so far failed", cause)
          ),
          Effect.catchTag(["StorageError", "RpcClientError"], () => Effect.void)
        )
      }

      const resolveRefusalRetry = (given: GenerationRequest) =>
        Effect.gen(function* () {
          if (given.refusalRetry !== undefined || given.replyOnly) return given.refusalRetry
          if (typeof reader.GetRefusalRetrySettings !== "function" || typeof reader.StateEventsAt !== "function")
            return undefined
          const chat = yield* reader.GetChat({ userId: given.userId, chatId: given.chatId })
          const kind = refusalKindOf(chat.kind)
          const [settings, events, activeModel] = yield* Effect.all([
            reader.GetRefusalRetrySettings({ userId: given.userId }),
            reader.StateEventsAt({
              userId: given.userId,
              chatId: given.chatId,
              slotId: given.slotId,
              reply: true,
              forkId: given.forkId ?? null
            }),
            given.model
              ? Effect.succeed(given.model)
              : shownModel(reader, {
                  userId: given.userId,
                  chatId: given.chatId,
                  slotId: given.slotId,
                  forkId: given.forkId ?? null
                })
          ])
          const effective = resolveEffectiveRefusalRetry({
            kind,
            settings,
            activeModel: activeModel ?? null,
            chatLock: foldState(events).refusalRetry
          })
          if (!effective.config.enabled || !activeModel) return undefined
          return {
            enabled: true,
            kind,
            plan: buildAttemptPlan(activeModel, effective.config),
            attemptIndex: 0,
            prior: [],
            softRefusal: effective.config.softRefusal
          }
        }).pipe(Effect.catch(() => Effect.succeed(undefined)))

      const startGeneration = (given: GenerationRequest): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (Option.isNone(generator)) return yield* Effect.die(new Error("no generator: refuse before writing"))
          // A workshop beside a story reads it where its version recorded the paired branch standing
          // when it was written (spec/WORKSHOP-BRANCHES.md §2.2); every other chat has none.
          const storyAt =
            given.storyAt ??
            (yield* serverStoryAt(reader, given.userId, given.chatId, given.forkId ?? null, given.versionId))
          const refusalRetry = yield* resolveRefusalRetry(given)
          const request: GenerationRequest = {
            ...given,
            ...(storyAt ? { storyAt } : {}),
            ...(refusalRetry ? { refusalRetry } : {})
          }
          const entry: Running = {
            request,
            agentic: false,
            several: false,
            // Continue starts from the text it continues: deltas go on from its end.
            text: request.initial?.text ?? "",
            reasoning: request.initial?.reasoning ?? "",
            reasoned: false,
            sections: request.initial?.sections ?? null,
            sectionsText: sectionsDisplay(request.initial?.sections),
            steps: null,
            held: null,
            shown: {
              text: request.initial?.text ?? "",
              reasoning: request.initial?.reasoning ?? "",
              sections: sectionsDisplay(request.initial?.sections)
            },
            sequence: 0,
            mode: liveRewrites.list().length > 0 ? "pending" : "direct",
            dirty: false,
            pumping: false,
            reported: new Set(),
            failures: 0,
            closed: false,
            waitingCache: false,
            thinking: false,
            thinkingTokens: 0,
            savedAt: Date.now(),
            unsaved: false,
            stopped: false,
            fiber: undefined,
            final: undefined,
            upstream: null
          }
          running.set(request.versionId, entry)
          // The scripts are prepared while the provider is still on its first token.
          if (entry.mode === "pending") yield* changed(entry)
          // The chat's cache estimate waits until the reply ends: it would assemble beside it.
          const release = Option.match(warmth, { onNone: () => () => {}, onSome: (w) => w.hold(request.chatId) })
          entry.fiber = yield* Effect.forkIn(
            run(generator.value, entry).pipe(Effect.ensuring(Effect.sync(release))),
            scope
          )
        })

      return Generations.of({
        start: startGeneration,
        continueQueue,
        stop: (userId, versionId) =>
          Effect.gen(function* () {
            const entry = running.get(versionId)
            if (entry === undefined || entry.request.userId !== userId || entry.fiber === undefined) {
              return yield* new NotFound({ entity: "generation", id: versionId })
            }
            entry.stopped = true
            yield* Fiber.interrupt(entry.fiber)
            if (entry.final === undefined) return yield* new NotFound({ entity: "generation", id: versionId })
            return entry.final
          }),
        live: (chatId) =>
          [...running.values()]
            .filter((entry) => entry.request.chatId === chatId)
            .map((entry) => ({
              versionId: entry.request.versionId,
              // What subscribers were sent: a new one goes on from there.
              text: entry.shown.text,
              sequence: entry.sequence,
              waitingCache: entry.waitingCache,
              ...(entry.thinking ? { thinking: true } : {}),
              ...(entry.thinkingTokens > 0 ? { thinkingTokens: entry.thinkingTokens } : {}),
              ...(entry.shown.reasoning ? { reasoning: entry.shown.reasoning } : {}),
              ...(entry.shown.sections ? { sections: entry.shown.sections } : {}),
              ...(entry.steps ? { steps: entry.steps } : {}),
              ...(entry.stages ? { stages: entry.stages } : {}),
              ...(entry.blocks ? { blocks: entry.blocks } : {}),
              ...(entry.waitingFor ? { waitingFor: entry.waitingFor } : {})
            })),
        runningIn: (chatId, forkIds) =>
          [...running.values()]
            .filter(
              (entry) =>
                entry.request.chatId === chatId &&
                (forkIds === undefined ||
                  (entry.request.forkId !== undefined && forkIds.includes(entry.request.forkId)))
            )
            .map((entry) => entry.request.versionId)
      })
    })
  )
}
