import { tokenStage } from "@dreamspan/shared/agentAudience.ts"
import { AppConfig } from "../config.ts"
import { hydrateMessageImages } from "../chat/messageImages.ts"
import { executionRegistry } from "../execution.ts"
import type { AssistantMessage, Message } from "@earendil-works/pi-ai"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { Cause, Context, Effect, Exit, Fiber, Layer, Stream } from "effect"
import type { ContextSnapshot, Generation } from "../assembler/types.ts"
import { rolloutPrefix } from "../assembler/wire.ts"
import { rolloutRequest } from "../agent/wire.ts"
import { ChatHub } from "../chat/ChatHub.ts"
import { Reader, Writer } from "../db/Database.ts"
import type { SummaryJob } from "../db/lcmJobs.ts"
import { ProviderError, Providers } from "../providers/Providers.ts"
import {
  compactionScopeForModel,
  nativeCompactionFormat,
  type ActiveProviderCompaction
} from "../providers/compaction.ts"
import { loadPoints } from "../agent/toolLoading.ts"
import { JudgeUnavailable } from "../decision/RefusalJudge.ts"
import { SummaryChecks } from "./OutputChecks.ts"
import { clipSummary } from "./summaryTool.ts"
import { DIRECT_INSTRUCTION } from "./instructions.ts"
import {
  audienceAgent,
  isWriterToken,
  nativeStageOf,
  stageAgentToken,
  stageAudience,
  type StageAgent
} from "./stageAgents.ts"

/** A check refused the output; it is not saved, and the attempt fails. */
class SummaryRefused {
  readonly _tag = "SummaryRefused"
  readonly message: string
  constructor(message: string) {
    this.message = message
  }
}

/** How an attempt's failure is recorded on the job and, at the end, on the failed summary. */
const describeFailure = (cause: Cause.Cause<unknown>) => {
  const found = Cause.findErrorOption(cause)
  const error = found._tag === "Some" ? found.value : undefined
  if (error instanceof ProviderError)
    return {
      error: error.message,
      errorClass: error.reason,
      ...(error.reason === "refused" ? { errorKind: "hard" as const, errorCategory: error.category } : {})
    }
  if (error instanceof SummaryRefused)
    return { error: error.message, errorClass: "refused", errorKind: "soft" as const }
  if (error instanceof JudgeUnavailable) return { error: error.message, errorClass: "judge" }
  // The job and failed summary are user-visible. Keep stack traces in the server log.
  const reason =
    Cause.isUnknownError(error) && error.cause instanceof Error ? error.cause : Cause.prettyErrors(cause)[0]
  return { error: (reason?.message || "The summary could not be written.").slice(0, 2000), errorClass: "unknown" }
}

type PlanReason = "reply" | "completion"

type Position = {
  readonly userId: UserId
  readonly chatId: ChatId
  readonly leafSlotId: SlotId
  /** The fork whose choices it plans with (a reply's own); absent: the fork through the leaf. */
  readonly forkId?: ForkId
  readonly triggerVersionId?: VersionId
}

/**
 * Whose history a pass is for (spec/PERSISTENT-AGENTS.md §4). `story`: the ordinary history and the
 * characters' views, with the agents named (`all`: every one). `agent`: that persistent stage alone.
 */
type Targets =
  | { readonly _tag: "Selected"; readonly stageId: string }
  | { readonly _tag: "Story"; readonly agents: ReadonlySet<string> | "all" }
  | { readonly _tag: "Agent"; readonly token: string }

/** What `beforeReply` waits for: see there. */
export type StageReads = StageAgent | "story"

export class Summarizer extends Context.Service<
  Summarizer,
  {
    /**
     * Plans once the reply is done: the story, the Writer and the persistent stages that ran for it. With
     * `stage`, that persistent stage alone, when its own work ends after the reply (a background stage).
     */
    readonly afterReply: (position: Position & { readonly stage?: StageAgent }) => Effect.Effect<void>
    /**
     * Waits for the summaries a request can't fit without; whether its history was over its window.
     * `stage` names whose they are: a persistent stage's own, or "story" for one that reads the
     * ordinary history. Without it, the turn's wait: the story's, but nothing in a workflow with
     * persistent agents, whose stages each wait for their own just before they start.
     */
    readonly beforeReply: (position: Position & { readonly stage?: StageReads }) => Effect.Effect<boolean>
    /** Runs a job this caller claimed to its outcome: completed, retried, failed or released. */
    readonly runJob: (job: SummaryJob) => Effect.Effect<void>
    /** Plans and enqueues now, as after a reply; the jobs it made. */
    readonly planNow: (
      position: Position & { stageId?: string },
      reason?: PlanReason
    ) => Effect.Effect<ReadonlyArray<SummaryJob>>
    /**
     * Enqueues the job answering a click's request (`AskSummaryNow`: › or Retry) now, for the pool to
     * claim first: `started`; `held` (the chat's summarizing is paused or at its cap); `no_model` or
     * `no_room`, as the plan is blocked; or `none`
     * (summaries are off, or nothing could be planned for it).
     */
    readonly startRequest: (
      position: Position,
      request: string
    ) => Effect.Effect<"started" | "held" | "none" | "no_model" | "no_room">
    /** Stops these jobs' running attempts (Reset summaries ended the jobs already). */
    readonly stop: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>
  }
>()("rp/lcm/Summarizer") {
  static readonly none = Layer.succeed(Summarizer)({
    afterReply: () => Effect.void,
    beforeReply: () => Effect.succeed(false),
    runJob: () => Effect.void,
    planNow: () => Effect.succeed([]),
    startRequest: () => Effect.succeed("none" as const),
    stop: () => Effect.void
  })
  static readonly layer = Layer.effect(Summarizer, makeSummarizer(true))
  /** The same service without its background pool: whoever holds it claims and runs jobs itself (tests). */
  static readonly manual = Layer.effect(Summarizer, makeSummarizer(false))
}

/** The summarizer; with `pool` false it has no background claiming, and the caller runs jobs itself (tests). */
export function makeSummarizer(pool: boolean) {
  return Effect.gen(function* () {
    const config = yield* AppConfig
    const execution = yield* executionRegistry
    const reader = yield* Reader,
      writer = yield* Writer,
      providers = yield* Providers,
      checks = yield* SummaryChecks,
      hub = yield* ChatHub
    const scope = yield* Effect.scope
    const running = new Map<string, SummaryJob>()
    const attempts = new Map<string, Fiber.Fiber<void>>()
    let planning = false
    const users = new Set<UserId>(),
      due = new Map<string, { position: Position; at: number; reason: PlanReason | undefined; targets: Targets }>()
    /** The persistent stages started for a branch's latest reply: a dormant stage isn't planned after it. */
    const started = new Map<string, Set<string>>()
    const branchKey = (position: Position) => `${position.chatId}:${position.forkId ?? ""}`
    const startedAgents = (position: Position): ReadonlySet<string> => started.get(branchKey(position)) ?? new Set()
    /** Open chats read their summaries again (ChatEvent `Lcm`). */
    const changed = (chatId: ChatId) => Effect.sync(() => hub.publish(chatId, { _tag: "Lcm" }))
    const safe = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((c) =>
          Cause.hasInterruptsOnly(c) ? Effect.interrupt : Effect.logWarning("LCM job failed", c)
        )
      )
    const run = (job: SummaryJob) =>
      Effect.gen(function* () {
        let rolloutId: string | null = null
        let frozenInputs: ContextSnapshot["summaryJob"]
        let candidate = () => ""
        let rejected = false
        const work = Effect.gen(function* () {
          // Pin execution and instruction policy together before the worker read yields.
          // Scope changes affect the next attempt, never half of an in-flight attempt.
          const strategies = new Map(execution.summaries.list().map((entry) => [entry.id, entry]))
          const factories = new Map(execution.summaryTools.list().map((entry) => [entry.id, entry]))
          const tools = { get: (id: string) => factories.get(id), list: () => [...factories.values()] }
          const instructionEntries = yield* Effect.forEach([...strategies], ([id, strategy]) =>
            Effect.try(() => {
              const instruction = strategy.instruction?.(tools) ?? DIRECT_INSTRUCTION
              return [[id, instruction && !instruction.startsWith("\n") ? `\n${instruction}` : instruction] as const]
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning(`Summary strategy ${id} instruction is unavailable`, error).pipe(Effect.as([]))
              )
            )
          )
          // A broken unselected strategy must not block the selected one. Missing
          // instructions fail clearly only if the worker selects that strategy.
          const instructions = Object.fromEntries(instructionEntries.flat())
          const assemble = reader.AssembleSummary({
            userId: job.userId,
            jobId: job.id,
            attempt: job.epoch,
            instructions
          })
          let assembled = yield* assemble
          // A summary request is a generation too (owner, 2026-11-01): library text it uses that
          // changed since its last revision gets a revision labelled with it, and it's
          // assembled again from that, as a reply is (ContextGenerator).
          for (let round = 0; round < 3; round++) {
            const { cut } = yield* writer.CheckpointLiveText({
              userId: job.userId,
              chatId: job.chatId,
              forkId: job.forkId,
              slotId: job.lastSlotId,
              versionId: null,
              summary: { from: assembled.from, to: assembled.to },
              leafSlotId: job.lastSlotId,
              message: assembled.to,
              used: assembled.used
            })
            if (cut === 0) break
            hub.publish(job.chatId, { _tag: "State" })
            assembled = yield* assemble
          }
          const snapshot = JSON.parse(assembled.snapshot) as ContextSnapshot,
            generation = JSON.parse(assembled.generation) as Generation
          frozenInputs = snapshot.summaryJob
          const model = generation.model
          if (!model) return yield* Effect.fail(new Error("No summarizer model selected."))
          const id = uuidv7()
          yield* writer.StartSummaryRollout({
            userId: job.userId,
            jobId: job.id,
            attempt: job.epoch,
            rolloutId: id,
            snapshot: assembled.snapshot
          })
          rolloutId = id
          const strategy = strategies.get(snapshot.summaryJob!.style)
          if (!strategy)
            return yield* Effect.fail(new Error(`Summary strategy ${snapshot.summaryJob!.style} is unavailable.`))
          const output = yield* Effect.try(() => strategy.create({ job, snapshot }, tools))
          const hydrated = yield* hydrateMessageImages(
            generation.request,
            model,
            (mediaId) => reader.GetMediaFile({ userId: job.userId, mediaId }),
            config.dataDir
          )
          const wire = rolloutPrefix(hydrated, model)
          candidate = output.candidate
          const workshopPiTools = (snapshot.summaryJob?.workshopTools ?? []).map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters as import("@earendil-works/pi-ai").Tool["parameters"]
          }))
          // Opportunistic provider-native compaction (Anthropic compact-2026-09-04 / OpenAI /responses/compact):
          // only runs when enabled, summary model === the history's own model, a level-1 job over a whole
          // history (the story's or a persistent stage's; never a character's view),
          // live-prefix assembly (never raw workshopTranscript), and either root coverage or strict
          // display-path adjacency to an active same-scope predecessor compaction of the same history.
          const stageId = nativeStageOf(job.audience)
          if (
            snapshot.summaryJob?.providerCompaction &&
            snapshot.summaryJob.sameReplyModel &&
            !snapshot.summaryJob.workshopTranscript &&
            job.level === 1 &&
            stageId !== null &&
            nativeCompactionFormat({ kind: model.kind, provider: model.provider, api: model.api, key: model.key }) !==
              null
          ) {
            const targetScope = compactionScopeForModel(model)
            const precedingSlotId = snapshot.summaryJob.precedingSlotId ?? null
            const priorRows = yield* reader
              .FindActiveProviderCompactions({
                userId: job.userId,
                chatId: job.chatId,
                ...(job.forkId ? { forkId: job.forkId } : {}),
                leafSlotId: job.leafSlotId,
                stageId,
                scopeKey: targetScope
              })
              .pipe(Effect.orElseSucceed(() => []))
            // Standalone native compaction must start at root (precedingSlotId === null);
            // chained native compaction must directly follow an active same-scope predecessor
            // (either a DB `provider_compactions` row or a valid mid-run native compaction on `firstSlotId`).
            const priorRow =
              precedingSlotId === null ? undefined : priorRows.find((r) => r.lastSlotId === precedingSlotId)
            // A mid-run compaction is found through the version's own rollout, which can't be told to be
            // this stage's, so only the story's history continues one.
            const midRunPrior =
              stageId === "" &&
              priorRow === undefined &&
              precedingSlotId !== null &&
              generation.request.providerCompaction &&
              !generation.request.providerCompaction.degraded &&
              generation.request.providerCompaction.scopeKey === targetScope
                ? generation.request.providerCompaction
                : undefined
            const canCompact = precedingSlotId === null || priorRow !== undefined || midRunPrior !== undefined
            if (canCompact) {
              // Remove only the explicit LCM summary instruction message by its piece identity,
              // never blindly slicing off a real transcript message.
              const instructionIndices = new Set(
                snapshot.pieces.find((p) => p.id === "lcm:instruction")?.messages ?? []
              )
              const rawForCompact =
                instructionIndices.size > 0
                  ? {
                      ...hydrated,
                      messages: hydrated.messages.filter((_m, idx) => !instructionIndices.has(idx))
                    }
                  : hydrated
              const compactWire = rolloutPrefix(rawForCompact, model)
              const compactReq = rolloutRequest(
                compactWire,
                model.api,
                [],
                workshopPiTools.length ? workshopPiTools : undefined,
                model
              )
              const deferredTools = (snapshot.summaryJob.workshopTools ?? []).filter((t) => t.deferred === true)
              const deferredLoads =
                deferredTools.length > 0
                  ? loadPoints(compactReq.context.messages, new Set(deferredTools.map((d) => d.name)))
                  : []
              const loaderByCall = new Map(
                deferredLoads.length === 0
                  ? []
                  : compactReq.context.messages.flatMap((m) =>
                      m.role === "toolResult" ? [[m.toolCallId, m.toolName] as const] : []
                    )
              )
              const compactToolLoading =
                deferredTools.length > 0
                  ? {
                      api: model.api,
                      deferred: deferredTools.map(({ name, description, parameters }) => ({
                        name,
                        description,
                        parameters
                      })),
                      loads: deferredLoads.map((point) => ({
                        ...point,
                        loader: loaderByCall.get(point.toolCallId) ?? "a loading call"
                      }))
                    }
                  : undefined
              const priorCompaction: ActiveProviderCompaction | undefined = priorRow
                ? {
                    id: priorRow.id,
                    scopeKey: priorRow.scopeKey,
                    providerKind: priorRow.providerKind,
                    format: priorRow.format,
                    firstSlotId: priorRow.firstSlotId,
                    lastSlotId: priorRow.lastSlotId,
                    slotCount: priorRow.slotCount,
                    contentText: priorRow.contentText,
                    payloadJson: priorRow.payloadJson,
                    coveredPrefixHash: priorRow.coveredPrefixHash,
                    tokenCount: priorRow.tokenCount,
                    degraded: false
                  }
                : midRunPrior
              const compacted = yield* providers
                .compact({
                  userId: job.userId,
                  connectionId: model.connectionId as ConnectionId,
                  modelId: model.modelId as ModelId,
                  context: compactReq.context,
                  payload: compactReq.payload,
                  ...(compactToolLoading ? { toolLoading: compactToolLoading } : {}),
                  ...(priorCompaction ? { priorCompaction } : {}),
                  instructions: snapshot.summaryJob.tail,
                  attribution: { chatId: job.chatId, rolloutId: id }
                })
                .pipe(
                  Effect.tapError((error) =>
                    Effect.logWarning(
                      `Provider-native compaction unavailable for ${model.key} (${model.kind}); falling back to LCM`,
                      error.message
                    )
                  ),
                  Effect.option
                )
              if (compacted._tag === "Some") {
                yield* writer.CompleteProviderCompactionJob({
                  userId: job.userId,
                  jobId: job.id,
                  rolloutId: id,
                  scopeKey: compacted.value.scopeKey,
                  providerKind: compacted.value.providerKind,
                  modelId: model.modelId,
                  ...(priorRow ? { parentCompactionId: priorRow.id } : {}),
                  format: compacted.value.format,
                  contentText: compacted.value.contentText,
                  payloadJson: compacted.value.payloadJson,
                  coveredPrefixHash: compacted.value.coveredPrefixHash,
                  tokenCount: compacted.value.tokenCount,
                  inputTokens: compacted.value.inputTokens,
                  stageId,
                  inputs: snapshot.summaryJob.inputs
                })
                hub.publish(job.chatId, { _tag: "Reload" })
                return
              }
            }
          }
          const summaryTools =
            workshopPiTools.length > 0
              ? [
                  ...workshopPiTools,
                  ...(output.tools ?? []).filter((t) => !workshopPiTools.some((w) => w.name === t.name))
                ]
              : output.tools
          const forbidTools = workshopPiTools.length > 0 && (output.tools === undefined || output.tools.length === 0)
          const extras: Message[] = []
          for (let turn = 0; turn < 8; turn++) {
            output.beginTurn()
            let answer: AssistantMessage | undefined
            const request = rolloutRequest(wire, model.api, extras, summaryTools, model)
            const payload = forbidTools
              ? {
                  ...request.payload,
                  tool_choice: model.api === "anthropic-messages" ? { type: "none" } : "none"
                }
              : request.payload
            yield* providers
              .stream({
                userId: job.userId,
                connectionId: model.connectionId as ConnectionId,
                modelId: model.modelId as ModelId,
                context: request.context,
                inspection: { request: generation.request, model, display: generation.inspection },
                options: { ...request, payload, sessionId: job.chatId },
                attribution: {
                  purpose: job.level === 1 ? "summarize" : "condense",
                  chatId: job.chatId,
                  rolloutId: id
                }
              })
              .pipe(
                Stream.runForEach((event) =>
                  Effect.sync(() => {
                    if (event.type === "done") answer = event.message
                    if (event.type === "text") output.onText(event.delta)
                  })
                )
              )
            if (!answer) return yield* Effect.fail(new Error("The provider returned no result."))
            const reply: AssistantMessage = answer
            const { done, content, appended } = output.accept(reply)
            extras.push(...appended)
            if (!done && turn < 7) continue
            if (!content.trim()) return yield* Effect.fail(new Error("The summary is empty."))
            for (const check of checks.list()) {
              rejected = true
              const verdict = yield* check.check({
                userId: job.userId,
                chatId: job.chatId,
                text: content,
                rolloutId: id,
                instruction: snapshot.summaryJob!.tail
              })
              if (verdict === "refused")
                return yield* Effect.fail(new SummaryRefused("The decision model judged the output a refusal."))
              rejected = false
            }
            const truncated = reply.stopReason === "length" || turn === 7 || content.length > job.target * 10
            yield* writer.CompleteSummary({
              userId: job.userId,
              jobId: job.id,
              rolloutId: id,
              content: truncated ? clipSummary(content, job.target) : content,
              status: truncated ? "truncated" : "complete",
              inputs: snapshot.summaryJob!.inputs,
              children: snapshot.summaryJob!.children ?? []
            })
            return
          }
        })
        yield* work.pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (!(error instanceof ProviderError)) return yield* Effect.fail(error)
              if (error.reason === "budget_held") return yield* error
              rejected = error.reason === "refused"
              if (
                job.attempts <= job.maxRetries ||
                rejected ||
                error.reason === "aborted" ||
                !rolloutId ||
                !frozenInputs ||
                !candidate().trim()
              )
                return yield* error
              const content = clipSummary(candidate(), job.target)
              const instruction = frozenInputs.tail
              for (const check of checks.list()) {
                rejected = true
                const verdict = yield* check
                  .check({ userId: job.userId, chatId: job.chatId, text: content, rolloutId, instruction })
                  .pipe(
                    Effect.catch((failure) =>
                      failure instanceof ProviderError && failure.reason === "budget_held"
                        ? Effect.fail(failure)
                        : Effect.succeed("refused" as const)
                    )
                  )
                if (verdict === "refused") return yield* error
                rejected = false
              }
              yield* writer.CompleteSummary({
                userId: job.userId,
                jobId: job.id,
                rolloutId,
                content,
                status: "truncated",
                inputs: frozenInputs.inputs,
                children: frozenInputs.children ?? []
              })
            })
          ),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isFailure(exit)) {
                const failure = Cause.findErrorOption(exit.cause)
                const held =
                  failure._tag === "Some" &&
                  failure.value instanceof ProviderError &&
                  failure.value.reason === "budget_held"
                if (Cause.hasInterruptsOnly(exit.cause) || held)
                  yield* safe(
                    writer
                      .ReleaseSummaryJob({ userId: job.userId, jobId: job.id, attempt: job.epoch })
                      // A job Reset summaries ended has nothing to release.
                      .pipe(Effect.catchTag("NotFound", () => Effect.void))
                  )
                else
                  yield* safe(
                    writer.FailSummaryAttempt({
                      userId: job.userId,
                      jobId: job.id,
                      attempt: job.epoch,
                      rolloutId,
                      draft: rejected ? null : candidate().slice(0, job.target * 10) || null,
                      ...describeFailure(exit.cause)
                    })
                  )
              }
              if (pool && !(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))) {
                // A later reply or a delayed sidecar may already have advanced the branch while
                // this job occupied its audience's single planning slot.
                const forks = job.forkId
                  ? yield* reader
                      .ListForks({ userId: job.userId, chatId: job.chatId })
                      .pipe(Effect.orElseSucceed(() => []))
                  : []
                const tip = forks.find((f) => f.id === job.forkId)?.tipSlotId
                schedule(
                  {
                    userId: job.userId,
                    chatId: job.chatId,
                    leafSlotId: tip ?? job.leafSlotId,
                    ...(job.forkId ? { forkId: job.forkId } : {})
                  },
                  "completion",
                  agentOf(job)
                )
              }
            })
          )
        )
      })
    /** The pass a finished job continues: its agent's alone, else the story's with the stages of its turn. */
    const agentOf = (job: SummaryJob): Targets | undefined => {
      const token = audienceAgent(job.audience)
      return token === undefined ? undefined : { _tag: "Agent", token }
    }
    /** Plans what a reply (or, continuing its work, a finished job) should start, and enqueues it. */
    const plan = (position: Position, reason: PlanReason | undefined, targets: Targets) =>
      Effect.gen(function* () {
        users.add(position.userId)
        const when = reason ? { reason } : {}
        const p = yield* reader.PlanSummaries({ ...position, ...when })
        const backfill = (action: "begin" | "finish", token: string | null) =>
          writer
            .SetBackfill({
              userId: position.userId,
              chatId: position.chatId,
              forkId: position.forkId ?? null,
              action,
              backfillToken: token
            })
            .pipe(
              Effect.catch(() => Effect.void),
              Effect.andThen(changed(position.chatId))
            )
        const story =
          targets._tag === "Story" ||
          (targets._tag === "Selected" &&
            !targets.stageId &&
            !p.views?.some((v) => audienceAgent(v) && isWriterToken(audienceAgent(v)!)))
        if (story && p.enabled && p.maintenancePins && reason === "reply")
          yield* writer.SaveLcmMaintenance({ ...position, pins: p.maintenancePins })
        if (!p.enabled) return p
        const held = p.backfill?.held === true
        const progress = new Map<string | null, boolean>()
        if (story && p.backfill) {
          if (p.backfill.armed && reason === "reply") yield* backfill("begin", null)
          progress.set(null, !held && p.backfill.settled)
        }

        /** Enqueues what one history's plan has due: all of it, or only what was asked for. */
        const enqueue = (due: typeof p, ahead: boolean, audience?: string) =>
          Effect.gen(function* () {
            const asked = (c: { readonly explicitRequested?: boolean; readonly rerunIds?: ReadonlyArray<string> }) =>
              c.explicitRequested === true || (c.rerunIds?.length ?? 0) > 0
            const chunks = ahead ? [...due.chunks, ...due.refresh] : due.refresh.filter(asked)
            const jobs = ahead ? due.condensations : due.condensations.filter(asked)
            const scope = {
              ...position,
              requestClass: "idle" as const,
              ...(audience === undefined ? {} : { audience })
            }
            const made = chunks.length ? yield* writer.EnqueueSummaries({ ...scope, chunks }) : []
            const condensed = jobs.length ? yield* writer.EnqueueCondensations({ ...scope, jobs }) : []
            return [...made, ...condensed]
          })
        const made = story && !held ? yield* enqueue(p, p.spendAhead || p.backfill?.drive === true) : []

        // Then each history with summaries of its own (db/lcmAudience.ts), by the same rules: one pass
        // per character that missed something, after the shared one, and per persistent stage with work
        // to plan for. A stage's settings, timing and backfill are its own plan's: the story's may be off.
        const planned = (token: string) =>
          targets._tag === "Selected"
            ? tokenStage(token) === targets.stageId
            : targets._tag === "Agent"
              ? token === targets.token
              : targets.agents === "all" || targets.agents.has(token) || isWriterToken(token)
        const viewJobs: Array<(typeof made)[number]> = []
        const begun = new Set<string>()
        for (const audience of p.views ?? []) {
          const token = audienceAgent(audience) ?? null
          if (token === null ? !story || held : !planned(token)) continue
          yield* Effect.gen(function* () {
            const v = yield* reader.PlanSummaries({ ...position, ...when, audience })
            if (!v.enabled) return
            if (v.backfill) {
              if (token && v.backfill.armed && reason === "reply" && !begun.has(token)) {
                yield* backfill("begin", token)
                begun.add(token)
              }
              progress.set(token, progress.get(token) !== false && !v.backfill.held && v.backfill.settled)
              if (v.backfill.held) return
            }
            if (v.maintenancePins && reason === "reply")
              yield* writer.SaveLcmMaintenance({ ...position, pins: v.maintenancePins, audience })
            const added = yield* enqueue(v, v.spendAhead || v.backfill?.drive === true, audience)
            if (added.length) progress.set(token, false)
            viewJobs.push(...added)
          }).pipe(
            Effect.catchTag(["AssemblyFailed", "NotFound"], (error) => {
              progress.set(token, false)
              return Effect.logWarning("LCM planning failed for a workflow view", error)
            })
          )
        }
        for (const [token, settled] of progress)
          if (settled && (token || !made.length)) yield* backfill("finish", token)
        const jobs = [...made, ...viewJobs]
        if (jobs.length) yield* changed(position.chatId)
        if (pool && jobs.some((j) => j.status === "complete")) schedule(position, "completion", targets)
        return { ...p, jobs: [...p.jobs, ...jobs] }
      })
    /**
     * Plans for a chat after a delay that lets triggers coalesce; a reply's pass is not weakened by a
     * job's. A stage's own pass is kept apart from the story's, so neither moves the other's.
     */
    const schedule = (position: Position, reason: PlanReason | undefined, given?: Targets) => {
      const targets: Targets = given ?? { _tag: "Story", agents: startedAgents(position) }
      const key = `${branchKey(position)}${targets._tag === "Agent" ? `:${targets.token}` : ""}`
      const prior = due.get(key)
      const kept = prior?.reason === "reply"
      due.set(key, {
        position: kept && reason !== "reply" ? prior.position : position,
        at: Date.now() + 250,
        reason: kept ? "reply" : reason,
        targets:
          targets._tag === "Story" && prior?.targets._tag === "Story"
            ? {
                _tag: "Story",
                agents:
                  targets.agents === "all" || prior.targets.agents === "all"
                    ? "all"
                    : new Set([...prior.targets.agents, ...targets.agents])
              }
            : targets
      })
    }
    const startup = yield* writer.ResetSummaryJobs()
    for (const p of startup) {
      users.add(p.userId)
      schedule(
        { userId: p.userId, chatId: p.chatId, leafSlotId: p.leafSlotId, ...(p.forkId ? { forkId: p.forkId } : {}) },
        "completion",
        p.stageToken ? { _tag: "Agent", token: p.stageToken } : undefined
      )
    }
    if (pool)
      yield* Effect.forkIn(
        Effect.gen(function* () {
          while (true) {
            // One coalesced maintenance pass at a time, off the claim/reconciliation loop.
            // A slow read must not hold up jobs already queued for another chat.
            if (!planning)
              for (const [key, p] of due) {
                if (p.at > Date.now()) continue
                due.delete(key)
                planning = true
                yield* Effect.forkIn(
                  plan(p.position, p.reason, p.targets).pipe(
                    Effect.catchCause((cause) => {
                      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
                      const error = Cause.findErrorOption(cause)
                      if (error._tag === "Some" && error.value._tag === "StorageError")
                        schedule(p.position, "completion", p.targets)
                      return Effect.logWarning("LCM planning failed", cause)
                    }),
                    Effect.ensuring(
                      Effect.sync(() => {
                        planning = false
                      })
                    )
                  ),
                  scope
                )
                break
              }
            for (const userId of users) {
              const reconciled = yield* writer
                .ReconcileSummaryJobs({
                  userId,
                  running: [...running.values()]
                    .filter((j) => j.userId === userId)
                    .map((j) => ({ id: j.id, epoch: j.epoch }))
                })
                .pipe(
                  Effect.as(true),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("LCM reconciliation failed", cause).pipe(Effect.as(false))
                  )
                )
              if (!reconciled) continue
              for (let n = 0; n < 2; n++) {
                const job = yield* writer
                  .ClaimSummaryJob({ userId })
                  .pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.interrupt
                        : Effect.logWarning("LCM claim failed", cause).pipe(Effect.as(null))
                    )
                  )
                if (!job) break
                running.set(job.id, job)
                yield* changed(job.chatId)
                const attempt = yield* Effect.forkIn(
                  safe(run(job)).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        running.delete(job.id)
                        attempts.delete(job.id)
                        hub.publish(job.chatId, { _tag: "Lcm" })
                      })
                    )
                  ),
                  scope
                )
                if (running.has(job.id)) attempts.set(job.id, attempt)
              }
            }
            yield* Effect.sleep(250)
          }
        }).pipe(Effect.catchCause((c) => Effect.logError("LCM pool stopped", c))),
        scope
      )
    const waitForRunway = ({ stage, ...position }: Position & { readonly stage?: StageReads }) =>
      Effect.gen(function* () {
        const deadline = Date.now() + 120_000
        users.add(position.userId)
        let story = yield* reader.PlanSummaries(position)
        // A workflow with persistent agents: each stage waits for its own history when it starts, so a
        // job one of them needs never holds up another.
        if (stage === undefined && story.views?.some((view) => audienceAgent(view) !== undefined))
          return story.partialBatch
        const audience = stage === undefined || stage === "story" ? undefined : stageAudience(story.views, stage)
        // A stage the plan keeps no summaries for has none to wait for.
        if (stage !== undefined && stage !== "story" && audience === undefined) return false
        const read = () =>
          Effect.gen(function* () {
            if (audience === undefined) return yield* reader.PlanSummaries(position)
            const plan = yield* reader.PlanSummaries({ ...position, audience, reason: "interactive" })
            // Save even when the new prefix removes all pressure. Assembly must see the same revisions.
            if (plan.maintenancePins) {
              yield* writer.SaveLcmMaintenance({ ...position, audience, pins: plan.maintenancePins })
              yield* changed(position.chatId)
            }
            return plan
          })
        const start = (p: typeof story) =>
          Effect.gen(function* () {
            if (!p.enabled || !p.over || !p.chunks.length || p.backfill?.held) return p
            const jobs = yield* writer.EnqueueSummaries({
              ...position,
              chunks: p.chunks,
              requestClass: "interactive",
              ...(audience === undefined ? {} : { audience })
            })
            if (jobs.length) yield* changed(position.chatId)
            return { ...p, jobs: [...p.jobs, ...jobs] }
          })
        let p = yield* start(audience === undefined ? story : yield* read())
        const over = p.partialBatch
        // A stage with nothing of its own to plan yet may be waiting for the story's summaries it reuses.
        const needed = () => (p.jobs.length || audience === undefined || p.chunks.length ? p.jobs : story.jobs)
        // A paused or capped backfill starts nothing: the send goes on with what is left out reported.
        while (p.over && !p.backfill?.held && needed().length && Date.now() < deadline) {
          for (const job of needed()) yield* writer.EscalateSummaryJob({ userId: position.userId, jobId: job.id })
          yield* Effect.sleep(250)
          p = yield* read()
          if (audience === undefined) continue
          if (p.jobs.length === 0) {
            p = yield* start(p)
            if (p.jobs.length === 0) story = yield* reader.PlanSummaries(position)
          }
        }
        return over
      }).pipe(
        Effect.catchCause((c) =>
          Cause.hasInterruptsOnly(c)
            ? Effect.interrupt
            : Effect.logWarning("LCM planning failed; retaining available originals", c).pipe(Effect.as(false))
        )
      )
    /** Notes a persistent stage as started for the branch's reply, whether or not it waits. */
    const noteStarted = (position: Position, stage: StageReads | undefined) => {
      const key = branchKey(position)
      // The turn's own wait comes first: no stage of this reply has started yet.
      if (stage === undefined) started.delete(key)
      else if (stage !== "story") started.set(key, (started.get(key) ?? new Set()).add(stageAgentToken(stage)))
    }
    return Summarizer.of({
      runJob: (job) => safe(run(job)),
      planNow: (position, reason = "reply") =>
        plan(
          position,
          reason,
          position.stageId === undefined
            ? { _tag: "Story", agents: "all" }
            : { _tag: "Selected", stageId: position.stageId }
        ).pipe(
          Effect.map((p) => p.jobs),
          Effect.orDie
        ),
      startRequest: (position, request) =>
        Effect.gen(function* () {
          users.add(position.userId)
          // Planned as a reply plans the request, but only the job that answers this one is
          // enqueued: nothing else a reply would start, record or answer is touched.
          const answers = (c: { readonly rerunIds?: ReadonlyArray<string> | undefined }) =>
            c.rerunIds?.includes(request) === true
          const shared = yield* reader.PlanSummaries({ ...position, reason: "reply" })
          if (!shared.enabled) return "none" as const
          // A stage's own model and backfill decide its requests; the story's decide the rest.
          const refusal = shared.blocked ?? (shared.backfill?.held ? ("held" as const) : null)
          let stageRefusal: typeof refusal = null
          for (const audience of [undefined, ...(shared.views ?? [])]) {
            const agent = audience !== undefined && audienceAgent(audience) !== undefined
            if (refusal !== null && !agent) continue
            const p =
              audience === undefined ? shared : yield* reader.PlanSummaries({ ...position, reason: "reply", audience })
            if (agent && (p.blocked || p.backfill?.held)) {
              stageRefusal ??= p.blocked ?? "held"
              continue
            }
            const chunks = p.refresh.filter(answers),
              condensations = p.condensations.filter(answers)
            if (!chunks.length && !condensations.length) continue
            const scope = audience === undefined ? {} : { audience }
            const made = [
              ...(chunks.length
                ? yield* writer.EnqueueSummaries({ ...position, chunks, requestClass: "interactive", ...scope })
                : []),
              ...(condensations.length
                ? yield* writer.EnqueueCondensations({
                    ...position,
                    jobs: condensations,
                    requestClass: "interactive",
                    ...scope
                  })
                : [])
            ]
            yield* changed(position.chatId)
            if (pool && made.some((j) => j.status === "complete")) schedule(position, "completion")
            return made.length ? ("started" as const) : ("none" as const)
          }
          return refusal ?? stageRefusal ?? ("none" as const)
        }).pipe(Effect.orDie),
      afterReply: ({ stage, ...position }) =>
        Effect.sync(() => {
          if (pool) schedule(position, "reply", stage ? { _tag: "Agent", token: stageAgentToken(stage) } : undefined)
        }),
      beforeReply: (position) =>
        Effect.suspend(() => {
          noteStarted(position, position.stage)
          return pool ? waitForRunway(position) : Effect.succeed(false)
        }),
      stop: (jobIds) =>
        Effect.forEach(
          jobIds.flatMap((id) => attempts.get(id) ?? []),
          (attempt) => Fiber.interrupt(attempt),
          { discard: true }
        )
    })
  })
}
