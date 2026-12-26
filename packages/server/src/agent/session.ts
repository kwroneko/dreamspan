import { createHash } from "node:crypto"
import type { Message } from "@earendil-works/pi-ai"
import { newResultRef, resultRecovery } from "./resultRecovery.ts"
import { detachedReports } from "./detachedWork.ts"
import { workshopBlocks } from "./workshopBlocks.ts"
import { claimCall, DUPLICATE_CALL, nameOfCall, registerCalls, sharedCallId } from "./callIdentity.ts"
import { recoverScriptResult, type ScriptImageAccess } from "./javascript/recordedResult.ts"
import { type JavaScriptHost, javaScriptTool } from "./javascript/runTool.ts"
import type { JavaScriptInvocation } from "./javascript/runtime.ts"
import {
  actionDigest,
  countedOffer,
  liveFunctions,
  liveJavaScript,
  LiveJavaScriptRefused,
  makeUncertainDirect,
  openAction,
  refuseRepairedScripts,
  REPEAT_UNCHECKED,
  REPEATED_ACTION,
  RESERVED_CALL,
  scratchAfter,
  scrubbedArgs,
  uncertainActions,
  type UncertainDirect,
  uncheckedAction
} from "./javascript/liveRun.ts"
import { type ScratchActor, ScratchActors } from "./javascript/scratchActors.ts"
import { directRefusal, requestLoading, wireMessages, wireOffer } from "./javascript/wireOffer.ts"
import { scriptJournal, scriptRecovery, usesReservedCallId } from "./scriptJournal.ts"
import { placedSteps } from "./steps.ts"
import { toolData, toolDataPage, toolDataParts, TOOL_RESULT_CHARS } from "./toolData.ts"
import { admitsEffect, mayAct } from "./effects.ts"
import { callState, failureKind, isIndependent, makeToolExecutor } from "./toolExecutor.ts"
// The agent reply strategy (spec/AGENTIC.md §3): a pi-agent-core loop over the frozen request.
// The assembler built the context once; each provider request is that prefix plus the
// rollout's own transcript (wire.ts), sent through the provider layer so its ledger, retries,
// proxy, transforms and inspector capture apply. The loop's output is the same chunk stream a
// plain reply yields, so reply parsers, live rewrites and the version's persistence treat both
// alike (DESIGN §7.2: one commit pipeline). The transcript is flushed as each turn ends.
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type StreamFn
} from "@earendil-works/pi-agent-core"
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Tool,
  type ToolCall,
  Type,
  validateToolArguments
} from "@earendil-works/pi-ai"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { resolveModel } from "@dreamspan/shared/providers.ts"
import { Cause, Deferred, Effect, Exit, Fiber, Option, Queue, Result, type Semaphore, Stream } from "effect"
import type { AssembledRequest, Generation, ModelInput } from "../assembler/types.ts"
import { providerRequest, rolloutPrefix } from "../assembler/wire.ts"
import type { Reader, Writer } from "../db/Database.ts"
import { GenerationFailed, type GenerationChunk, type GenerationRequest } from "../chat/Generator.ts"
import type { ReplyOutputStrategy } from "../chat/replyOutput.ts"
import type { Providers, ProviderError } from "../providers/Providers.ts"
import { ProviderRegistry } from "../providers/registry.ts"
import type { RefusalJudge } from "../decision/RefusalJudge.ts"
import {
  findRefusalForkPoint,
  isIrreversibleTool,
  makeRefusalBranchMessage,
  projectDiscardedSteps
} from "./refusalFallback.ts"
import { declaredTools, replyRoomFor, windowFor, type ReplyRoom } from "./replyRoom.ts"
import { effectiveContextBudget } from "@dreamspan/shared/modelSettings.ts"
import type { AgentPlan } from "./modes.ts"
import { javaScriptAvailable, type RunJavaScript, usesJavaScript } from "./javaScript.ts"
import { countSteps, NO_REPLY, SEND_MESSAGE } from "./steps.ts"
import {
  FINISH_POST,
  FINISH_PREP,
  FINISH_SIDECAR,
  SEND_NUDGES,
  sendNudgeText
} from "@dreamspan/shared/agentInstructions.ts"
import { orderedTools, type SessionTool } from "./parallelReads.ts"
import { danglingCalls } from "./resume.ts"
import {
  answersDue,
  humanMessage,
  questionBatchRefusal,
  questionOf,
  waitForAnswer,
  rememberQuestion
} from "./workshopInputs.ts"
import type { Clarification, ApprovalPrompt, RolloutStep, SubagentRow } from "@dreamspan/shared/agent.ts"
import type { VersionStage } from "@dreamspan/shared/chat.ts"
import { type Permit, stillAllowed } from "./approvals.ts"
import {
  budgetResult,
  finishPostDefinition,
  finishPrepDefinition,
  finishSidecarDefinition,
  type FrozenTool,
  frozenTool,
  knownStepTitle,
  type KeptScriptCall,
  nestedCaller,
  sendMessageDefinition,
  sendPresenceOf,
  severalMessageDefinition,
  type RolloutTool,
  type ToolContext,
  type ToolOutput,
  toolWriter
} from "./tools.ts"
import type { PlannedStage } from "@dreamspan/shared/workflowResolution.ts"
import type { PrepHandoff } from "./splitTurn.ts"
import {
  FINISH_STAGE,
  finishStageDefinition,
  parseFinishStageArgs,
  scopedToolCallId,
  stageBoundaryMessage,
  type StageHandoffPayload,
  type StageInspectionMeta
} from "./workflowEngine.ts"
import { forTarget, rolloutRequest, servingModel } from "./wire.ts"
import { CommandSession } from "./commandSession.ts"
import { Mailbox } from "./mailbox.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { declarePresence } from "./tools/sendPresence.ts"
import { READ_RESULT, storyMcpResultPage } from "./tools/mcp.ts"
import {
  BAD_ARGS,
  CALL_TOOL,
  countedTools,
  dispatcherDefinition,
  dispatchRefusal,
  fitsTool,
  missingTool,
  resolveDispatch
} from "./dispatcher.ts"
import { cutAnswersIn, detachedLaunch, forkStart, nudgesIn, runProjection, sendOnlyTranscript } from "./messages.ts"
import { prefixWithoutHistory, validatedStageTranscript, withoutRunRequests, withRunRequest } from "./compaction.ts"
import type { PersistentStage } from "./workshopCompactor.ts"
import { taskSnapshot } from "@dreamspan/shared/workshopTasks.ts"
import { taskListMessage, UPDATE_TASKS } from "./taskNote.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { contractAttempts, runOutcome } from "./contract.ts"
import { loadedSet, scriptLoadDetails, selfLoaded, type Skill, type ToolLoadingWire } from "./toolLoading.ts"
import { AppConfig } from "../config.ts"
import { executionRegistry } from "../execution.ts"
import { compactionScopeForModel, type ActiveProviderCompaction } from "../providers/compaction.ts"
import { resolveEffectiveWireApi } from "@dreamspan/shared/providerWire.ts"

type AssembleInput = Parameters<Reader["Service"]["AssembleContext"]>[0]
export type StageAssembly = Pick<
  AssembleInput,
  "agent" | "preset" | "decisions" | "workflowKey" | "includeVersionState" | "partialBatch"
>

/** What an agent turn needs beyond a plain reply's. */
export interface AgentRun {
  /** Live user-approved files, never stored in the frozen prefix or the agent transcript. */
  readonly projectInstructions?: Effect.Effect<string | null>
  readonly detachedScope?: import("effect").Scope.Scope
  readonly allowsOutside?: boolean
  readonly checkpoints?: ReadonlyArray<number>
  /** Verbatim history already inside the frozen prefix, counted by assembly. */
  readonly recentPrefix?: number | undefined
  /** A workflow stage running as a persistent agent: its own steps are summarized as it goes (workshopCompactor.ts). */
  readonly persistentStage?: PersistentStage | undefined
  /** What its context was assembled with beyond the message, to assemble it again for another model. */
  readonly assembly?: StageAssembly
  readonly plan: AgentPlan
  readonly mode: string
  /**
   * How it calls its tools from JavaScript, as frozen with it (javaScript.ts); absent: not at all.
   * `offered` and `tools` stay what the run may call; what the provider is sent follows from this
   * (javascript/liveRun.ts).
   */
  readonly javaScript?: RunJavaScript
  /** Tools that only its scripts may call: never offered, nor taken, as a direct call. */
  readonly scriptTools?: ReadonlyArray<RolloutTool<never>>
  /**
   * What else its scripts get: quotas, a caller's memory and reports. Scratch and saved functions
   * are the session's own; `onCall` and `onEnd` run after it has taken the same report.
   */
  readonly scriptHost?: Partial<
    Pick<
      JavaScriptHost,
      "limits" | "parent" | "onInvocation" | "gate" | "redact" | "scrub" | "imageAllowed" | "onCall" | "onEnd"
    >
  >
  readonly tools: ReadonlyArray<RolloutTool<never>>
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  /** Optional soft-refusal detector for Mikuswarm mid-rollout refusal fallback. */
  readonly refusalJudge?: RefusalJudge["Service"]
  readonly onChanged?: (chatId: import("@dreamspan/shared/chat.ts").ChatId) => void
  readonly onDisplayChanged?: () => void
  readonly onLibraryChanged?: () => void
  readonly onState?: () => void
  /** The tool definitions to offer as frozen into the snapshot; absent: `tools`' own. */
  readonly offered?: ReadonlyArray<FrozenTool>
  /** The chat kind, for the loading tools' skill lookups (spec/TOOL-LOADING.md). */
  readonly kind?: string
  /** All offered skills, frozen with the run (the persisted field retains its original name). */
  readonly cardSkills?: ReadonlyArray<Skill>
  /** How this model's wire API carries deferred tools; absent: every tool is sent from the start. */
  readonly loadingWire?: ToolLoadingWire
  /**
   * The preset's own "When the reply wasn't sent" text, frozen with the run's snapshot
   * (spec/REPLY-CONTRACT.md §3.3); absent: the default.
   */
  readonly sendNudge?: string
  /** Carrying on a stopped run (resume.ts): its kept transcript, and text cut off to continue. */
  readonly resume?: {
    readonly transcript: ReadonlyArray<unknown>
    readonly continuation?: string
    readonly historical?: number
    readonly receiptStart?: number
    /** The call the user gave new arguments (`ResumePlan.edited`). */
    readonly edited?: string
    /** The server had stopped under it, rather than the user stopping it or it failing. */
    readonly restarted?: boolean
  }
  /**
   * Whether a call may run now (approvals.ts): its capability's standing, asking the user first
   * where it says so. Absent: every offered call runs.
   */
  readonly permit?: Permit
  /**
   * What the library tools may look at without asking, and the class questions beyond it
   * (librarySight.ts, spec/WORKSHOP-CARDS.md §2). Absent: no gate (outside a workshop).
   */
  readonly sight?: import("./librarySight.ts").LibrarySightFor
  /**
   * This run is a subagent (spec/SUBAGENTS.md): its tools get no host to start one of their own,
   * and its last request says `writeNow`. Its transcript is summarized as it goes, as a workshop
   * reply's is (SA7).
   */
  readonly subagent?: {
    readonly authorize?: Effect.Effect<boolean>
    readonly writeNow: string
    /**
     * Asked at each request boundary (spec/SUBAGENTS.md §6.2): a harness message to add before
     * the next request (the 80% "wrap up"), or nothing. At a limit it stops the run itself.
     */
    readonly beforeNextRequest?: (signal?: AbortSignal) => Promise<string | undefined>
    /**
     * Asked before each of its summary requests (§6.2): whether its limits leave room for one.
     * At a limit it stops the run itself. Summary requests also count toward its turn cap.
     */
    readonly beforeSummary?: (signal?: AbortSignal) => Promise<boolean>
    /**
     * It's being stopped at a limit: nothing more is taken from its mailbox, so a message that
     * came meanwhile stays undelivered and its sender is told (spec/SUBAGENTS.md §4).
     */
    readonly stopping?: () => boolean
    /** Its `report_progress` line, shown in its row at once (spec/SUBAGENTS.md §4). */
    readonly onProgress?: (text: string) => void
    /** Its working folder (spec/SUBAGENTS.md §3.3), for its file tools and commands. */
    readonly workspace?: { readonly start: string; readonly root?: string }
  }
  /**
   * The tool definitions its requests send, in place of its own: a fork subagent's are its
   * parent's, exactly as the parent sent them, so the provider reads the shared prefix from cache
   * (spec/SUBAGENTS.md §2.3). A call to a tool the run doesn't have (`tools`) fails as an unknown tool.
   */
  readonly wireTools?: ReadonlyArray<Tool>
  /**
   * What reaches the run while it works (spec/SUBAGENTS.md §3.2, §4): a subagent's messages from
   * its parent. Absent: the run makes its own (its background subagents' reports).
   */
  readonly mailbox?: Mailbox
  /** Rollout media & image-generation host (spec/IMAGE-MODELS-AND-SIDECAR.md). */
  readonly media?: ToolContext["media"]
  /** Workflow working-context token budget passed into `pin_context`. */
  readonly workingBudget?: number
  /** Workflow stage's resolved `subagentModelSlot` picks for `ask_helper`. */
  readonly subagentModelPicks?: ReadonlyArray<string>
  /** MCP connection IDs bound to this workflow stage (available to `ask_helper` on the same stage). */
  readonly storyHelperMcpIds?: ReadonlySet<string>
  /** Live story MCP policy hooks so `ask_helper` checks active workflow slot bindings on every MCP call. */
  readonly storyMcpLive?: {
    readonly choicesNow: Effect.Effect<Readonly<Record<string, boolean>>, unknown>
    readonly workflowBindingsNow?: Effect.Effect<ReadonlyMap<string, ReadonlySet<string> | null> | null, unknown>
  }
  /**
   * Optional namespace prefix for `rollout_receipts` and `state_events.origin_ref` when multiple
   * blocking workflow stages share one `rolloutId` (defaults to `stageRun.stage.stageId` for
   * blocking multi-stage runs so duplicate provider `toolCallId`s never collide across stages).
   */
  readonly receiptScope?: string
  /** A helper's: the workflow stage that spawned it, whose history it may read and no other's. */
  readonly historyStage?: string
  /** Per-turn mutex serializing `chat_state` tool executions across concurrent parallel waves / sidecars. */
  readonly chatStateMutex?: Semaphore.Semaphore
  /**
   * The direct actions that may have happened, shared by the stages of one rollout, where any of them
   * has or had scripts: a stage with JavaScript off then keeps to it too. Absent: the run's own.
   */
  readonly uncertainDirect?: UncertainDirect
  /** Generalized multi-stage workflow execution descriptor (spec/WORKFLOWS.md §5). */
  readonly stageRun?:
    | {
        readonly role: "stage"
        readonly stage: StageInspectionMeta
        readonly plannedStage: PlannedStage
        readonly allowPass: boolean
        readonly background?: boolean
        readonly priorSteps?: ReadonlyArray<RolloutStep>
        readonly priorMessages?: ReadonlyArray<AgentMessage>
        readonly deferTranscriptSave?: boolean
        /** With `deferTranscriptSave`: saves its messages so far beside its wave's; false when it couldn't. */
        readonly saveTranscript?: (messages: ReadonlyArray<AgentMessage>) => Promise<boolean>
        readonly liveStages?: (ownSteps: ReadonlyArray<RolloutStep>) => ReadonlyArray<VersionStage>
        readonly onSteps?: (ownSteps: ReadonlyArray<RolloutStep>) => void
        readonly onDone?: (result: {
          readonly handoff: StageHandoffPayload
          readonly messages: ReadonlyArray<AgentMessage>
          readonly steps: ReadonlyArray<RolloutStep>
          readonly wireTools: ReadonlyArray<Tool>
        }) => void
      }
    | {
        readonly role: "reply"
        readonly stage: StageInspectionMeta
        readonly priorSteps: ReadonlyArray<RolloutStep>
        readonly priorMessages: ReadonlyArray<AgentMessage>
        readonly liveStages?: (ownSteps: ReadonlyArray<RolloutStep>) => ReadonlyArray<VersionStage>
        readonly onDone?: (result: {
          readonly messages: ReadonlyArray<AgentMessage>
          readonly steps: ReadonlyArray<RolloutStep>
          readonly wireTools: ReadonlyArray<Tool>
        }) => void
      }
  /**
   * Legacy split-model agentic RP phase (kept for compatibility).
   */
  readonly splitPhase?:
    | {
        readonly kind: "prep"
        readonly noReply: boolean
        readonly onDone: (result: {
          readonly handoff: PrepHandoff
          readonly messages: ReadonlyArray<AgentMessage>
          readonly steps: ReadonlyArray<RolloutStep>
          readonly wireTools: ReadonlyArray<Tool>
        }) => void
      }
    | {
        readonly kind: "write"
        readonly priorSteps: ReadonlyArray<RolloutStep>
        readonly priorMessages: ReadonlyArray<AgentMessage>
        readonly onDone: (result: {
          readonly messages: ReadonlyArray<AgentMessage>
          readonly steps: ReadonlyArray<RolloutStep>
          readonly wireTools: ReadonlyArray<Tool>
        }) => void
      }
    | {
        readonly kind: "post"
        readonly priorSteps: ReadonlyArray<RolloutStep>
        readonly priorMessages: ReadonlyArray<AgentMessage>
      }
    | {
        readonly kind: "sidecar"
        readonly onSteps?: (steps: ReadonlyArray<RolloutStep>) => void
      }
}

export interface AgentStrategyInput {
  readonly purpose?: "generation" | "workshop"
  readonly resolveImages: (input: AssembledRequest) => Effect.Effect<AssembledRequest, GenerationFailed>
  readonly request: GenerationRequest
  readonly generation: Generation
  readonly rolloutId: string
  readonly output: ReturnType<ReplyOutputStrategy["create"]>
  readonly providers: Providers["Service"]
  readonly agent?: AgentRun
}

export { imagesLeftOut } from "./wire.ts"

export const WRITE_NOW = "Write the reply now."

/**
 * What a reply that never sent fails with (spec/REPLY-CONTRACT.md §3.4): `times` plain turns,
 * the nudges' and the first. Resume and Regenerate are offered on it.
 */
const contractFailure = (times: number, unsent: string) =>
  new GenerationFailed({
    class: "contract",
    message: `The model didn't send a reply: it wrote text ${times} times without calling send_message.`,
    ...(unsent === "" ? {} : { unsent })
  })

/** The last text the run wrote outside a send, at most 8,000 characters: what the ending check reads. */
const lastUnsent = (messages: ReadonlyArray<AgentMessage>) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role !== "assistant") continue
    const text = m.content
      .flatMap((p) => (p.type === "text" ? [p.text] : []))
      .join("")
      .trim()
    if (text !== "") return text.length > 8000 ? text.slice(-8000) : text
  }
  return ""
}

/** A long script result in a story whose run has no `read_result`. */
const SHORTENED_SCRIPT = "[Result shortened. Return less from the script to see the rest.]"

/** A result's details with what else is known of it; null where there's nothing. */
const withDetails = (...parts: ReadonlyArray<Readonly<Record<string, unknown>> | null>) => {
  const details = Object.assign({}, ...parts) as Readonly<Record<string, unknown>>
  return Object.keys(details).length ? details : null
}

/** A tool result's `details` when a stop cut the call off: resume runs the call again. */
const INTERRUPTED = { interrupted: true } as const

/**
 * How often a turn being streamed is saved as it is (spec/AGENTIC.md §12.2), as a plain reply's
 * text is (Generations): a process killed mid-turn leaves it as a stop would, so Resume carries
 * its text on instead of losing it.
 */
const PARTIAL_SAVE_MS = 2000

/**
 * The contract's tool (DESIGN §7.2): the message, ending the turn; one a turn. Where the chat
 * has the tool say who is present (`definition` takes `present`), `declare` records it with the
 * message before the message is taken; its refusal (a name nobody in the chat has) goes back to
 * the model, which sends again.
 */
const sendMessageTool = (
  definition: FrozenTool,
  send: { readonly sent: () => boolean; readonly take: (message: string) => boolean; readonly passed?: () => boolean },
  declare?: (toolCallId: string, present: ReadonlyArray<string>) => Promise<string | null>
): AgentTool => {
  const presence = sendPresenceOf(definition)
  const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], details: null, isError: true })
  return {
    name: definition.name,
    label: definition.label,
    description: definition.description,
    parameters: definition.parameters as AgentTool["parameters"],
    executionMode: "sequential",
    execute: async (id, params) => {
      const { message, present } = params as { message: string; present?: unknown }
      if (send.passed?.()) return refuse("You passed this turn with no_reply: nothing more is sent.")
      if (send.sent()) return refuse("Only one message a turn: the first one was sent.")
      if (presence !== null && declare) {
        const names = Array.isArray(present) && present.every((name) => typeof name === "string") ? present : null
        if (present !== undefined && names === null) return refuse(PRESENT_NEEDED)
        if (names === null && presence === "required") return refuse(PRESENT_NEEDED)
        if (names !== null) {
          const refusal = await declare(id, names)
          if (refusal !== null) return refuse(refusal)
        }
      }
      const sent = send.take(message)
      return sent
        ? { content: [{ type: "text", text: "Sent." }], details: null, terminate: true }
        : refuse("Only one message a turn: the first one was sent.")
    }
  }
}

/**
 * The pass (spec/REPLY-CONTRACT.md §3.1): the character says nothing this turn. It ends the turn
 * like a send; after a send, or a second time, it's refused.
 */
const noReplyTool = (
  definition: FrozenTool,
  pass: { readonly sent: () => boolean; readonly take: () => boolean }
): AgentTool => ({
  name: definition.name,
  label: definition.label,
  description: definition.description,
  parameters: definition.parameters as AgentTool["parameters"],
  executionMode: "sequential",
  execute: async () =>
    !pass.sent() && pass.take()
      ? { content: [{ type: "text", text: "Passed." }], details: null, terminate: true }
      : {
          content: [{ type: "text", text: "The reply has already been given this turn." }],
          details: null,
          isError: true
        }
})

/** A send that had to say who is present and didn't, or said it as something other than names. */
const PRESENT_NEEDED =
  "Say who is in the scene: send the message again with `present`, the names of the characters there for it."

const emptyAssistant = (model: Model<Api>): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  },
  stopReason: "stop",
  timestamp: Date.now()
})

const failedOf = (error: ProviderError | GenerationFailed, modelId: string): GenerationFailed =>
  error._tag === "GenerationFailed"
    ? error
    : new GenerationFailed({
        class: error.reason,
        message: error.message,
        ...(error.contextLimit === undefined ? {} : { contextLimit: { tokens: error.contextLimit, modelId } }),
        ...(error.outputLimit === undefined ? {} : { outputLimit: { tokens: error.outputLimit, modelId } })
      })

/** Runs one agentic reply; the stream ends when the loop does. */
export const runAgent = (input: AgentStrategyInput, run: AgentRun): Stream.Stream<GenerationChunk, GenerationFailed> =>
  Stream.callback<GenerationChunk, GenerationFailed>((queue) =>
    Effect.gen(function* () {
      const { request, generation, rolloutId, output, providers } = input
      const { plan, tools, writer } = run
      const execution = yield* executionRegistry
      const model = generation.model!
      const registry = yield* Effect.serviceOption(ProviderRegistry)
      const effectivePiProvider = (kind: string, api: string, fallback: string | undefined) =>
        kind === "anthropic-bedrock" || kind === "anthropic-vertex"
          ? fallback
          : api === "anthropic-messages"
            ? "anthropic"
            : api === "google-generative-ai"
              ? "google"
              : fallback
      const target = {
        ...model,
        provider: effectivePiProvider(
          model.kind,
          model.api,
          Option.isSome(registry) ? registry.value.kinds.get(model.kind)?.piProvider : undefined
        )
      }
      // Mutable serving model/prefix/target for Mikuswarm sticky mid-rollout refusal fallback
      // (spec/REFUSAL-RETRY.md §3.3). Starts as the rollout's own model and pins on fallback.
      let activeModel: ModelInput = model
      let activeTarget = target
      let activeModelLabel = model.key
      const refusalState = request.refusalRetry
      const refusalPlan = refusalState?.enabled ? refusalState.plan : []
      let refusalAttemptIndex = 0
      const canAdvanceRefusal = () => refusalState?.enabled === true && refusalAttemptIndex + 1 < refusalPlan.length
      let pendingRedo: {
        readonly reason: string
        readonly method: "stop_reason" | "empty_body" | "system-one" | "judge"
        readonly probability?: number
        readonly refusedToolCallId?: string
      } | null = null
      const services = yield* Effect.context<never>()
      const runFork = Effect.runForkWith(services)
      const runPromise = Effect.runPromiseWith(services)
      /** The run's own scope: background subagents run in it, so a stop stops them (spec/SUBAGENTS.md §3.2). */
      const runScope = yield* Effect.scope
      const mailbox = run.mailbox ?? new Mailbox()
      const commandSession = new CommandSession(mailbox)
      yield* Effect.addFinalizer(() => Effect.promise(() => commandSession.close()))
      /**
       * Its dangling calls have run (a resumed run's, §8): a background subagent it carries on
       * waits for this before its first request, so a dangling message to it is read there.
       */
      const dangled = Deferred.makeUnsafe<void>()
      yield* Effect.addFinalizer(() => Deferred.done(dangled, Exit.void))
      /** Background subagents the run waits for, shown on the working message while it does. */
      let waitingFor = 0
      // A turn that may call tools can't be prefilled (spec/AGENTIC.md §3.2).
      const resolved = yield* input.resolveImages({ ...generation.request, prefill: null })
      const basePrefix = rolloutPrefix(resolved, model)
      const prefix = run.checkpoints?.length
        ? { ...basePrefix, breakpoints: [...new Set([...basePrefix.breakpoints, ...run.checkpoints])] }
        : basePrefix
      let activeResolved = resolved
      /** The request it goes out with, as counted: another once a refusal retry had to change it. */
      let countedRequest = generation.request
      let activePrefix = prefix
      let activeProviderCompaction = generation.request.providerCompaction
      // An inline provider can replace the whole history, including a fork's fixed task.
      let activeInlineCompaction = run.subagent && run.wireTools ? undefined : generation.request.inlineCompaction

      /** Switch and pin the rollout to the next attempt's model (sticky for the rest of this rollout). */
      const switchToRefusalAttempt = async (attempt: {
        readonly connection: ConnectionId
        readonly model: ModelId
      }): Promise<string> => {
        if (attempt.connection === activeModel.connectionId && attempt.model === activeModel.modelId) {
          return activeModelLabel
        }
        try {
          const [conn, fetched] = await Promise.all([
            runPromise(run.reader.GetConnection({ userId: request.userId, connectionId: attempt.connection })),
            runPromise(run.reader.GetModel({ userId: request.userId, modelId: attempt.model }))
          ])
          const kindEntry = Option.isSome(registry) ? registry.value.kinds.get(conn.kind) : undefined
          const resolvedMeta = resolveModel(
            fetched.key,
            fetched.upstream,
            fetched.overrides,
            conn.compat,
            conn.providerSettings,
            { ...conn, provider: conn.provider }
          )
          const nextApi = resolveEffectiveWireApi({
            provider: conn.provider,
            kind: conn.kind,
            api: kindEntry?.api ?? conn.api ?? activeModel.api,
            key: fetched.key,
            wireApi: resolvedMeta.settings.wireApi,
            baseUrl: conn.baseUrl,
            supportedEndpoints: fetched.upstream.supportedEndpoints
          })
          const nextModel: ModelInput = {
            ...activeModel,
            connectionId: conn.id,
            ...(conn.cacheRevision !== undefined ? { connectionRevision: conn.cacheRevision } : {}),
            modelId: fetched.id,
            kind: conn.kind,
            provider: conn.provider,
            api: nextApi,
            key: fetched.key,
            vision: resolvedMeta.vision.value,
            maxImages: resolvedMeta.maxImages.value,
            thinkingBinding: resolvedMeta.thinkingBinding.value,
            thinkingBindingSource: resolvedMeta.thinkingBinding.source,
            context: resolvedMeta.context.value,
            maxOutput: resolvedMeta.maxOutput.value,
            settings: resolvedMeta.settings
          }
          activeModel = nextModel
          activeTarget = {
            ...nextModel,
            provider: effectivePiProvider(conn.kind, nextApi, kindEntry?.piProvider)
          }
          // Reconcile native provider compaction when refusal retry switches connection/model/scope:
          // never inject an artifact into a mismatched scope; degrade readable Anthropic compactions
          // inline or reassemble full history for opaque compactions so covered turns are never lost.
          let resolvedForAttempt = resolved
          const origComp = generation.request.providerCompaction
          const nextScope = compactionScopeForModel(nextModel)
          if (origComp && !origComp.degraded && origComp.scopeKey !== nextScope) {
            activeProviderCompaction = undefined
            if (origComp.contentText?.trim()) {
              const firstNonSystem = resolved.messages.findIndex((m) => m.role !== "system")
              const insertAt = firstNonSystem < 0 ? resolved.messages.length : firstNonSystem
              const handoffMsg = {
                role: "user" as const,
                content: `<summary level="1" from="1" to="${origComp.slotCount}">\n${origComp.contentText}\n</summary>`
              }
              resolvedForAttempt = {
                ...resolved,
                messages: [...resolved.messages.slice(0, insertAt), handoffMsg, ...resolved.messages.slice(insertAt)]
              }
            } else {
              // Opaque compaction (e.g. OpenAI encrypted) cannot cross connections: reassemble
              // context for the target model so uncovered raw history is restored.
              try {
                const reassembled = await runPromise(
                  run.reader.AssembleContext({
                    userId: request.userId,
                    chatId: request.chatId,
                    slotId: request.slotId,
                    versionId: working.versionId,
                    ...(request.forkId !== undefined ? { forkId: request.forkId } : {}),
                    ...(generation.noteAgent === undefined ? {} : { noteAgent: generation.noteAgent }),
                    ...run.assembly,
                    model: { connection: attempt.connection, model: attempt.model },
                    now: Date.now(),
                    timeZone: "UTC",
                    frozen: null
                  })
                )
                const reGen = JSON.parse(reassembled.generation) as Generation
                resolvedForAttempt = await runPromise(input.resolveImages({ ...reGen.request, prefill: null }))
                activeProviderCompaction = reGen.request.providerCompaction
                activeInlineCompaction = reGen.request.inlineCompaction
              } catch {
                activeInlineCompaction = undefined
              }
            }
          } else {
            activeProviderCompaction = origComp
          }
          activeResolved = resolvedForAttempt
          countedRequest = resolvedForAttempt === resolved ? generation.request : resolvedForAttempt
          const nextBase = rolloutPrefix(resolvedForAttempt, nextModel)
          activePrefix = run.checkpoints?.length
            ? { ...nextBase, breakpoints: [...new Set([...nextBase.breakpoints, ...run.checkpoints])] }
            : nextBase
          activeModelLabel = resolvedMeta.name.value
          return activeModelLabel
        } catch {
          return activeModelLabel
        }
      }

      /** Evaluate candidate outgoing/ending text for empty body or soft refusal. */
      const evaluateRefusalText = async (
        text: string,
        opts: { readonly at?: "ending"; readonly allowEmpty?: boolean; readonly timeoutMs: number }
      ): Promise<{
        readonly reason: string
        readonly method: "empty_body" | "system-one" | "judge"
        readonly probability?: number
      } | null> => {
        if (!refusalState?.enabled) return null
        if (!opts.allowEmpty && text.trim() === "") {
          return { reason: "Empty reply body", method: "empty_body" }
        }
        if (
          text.trim() !== "" &&
          refusalState.softRefusal.enabled &&
          refusalState.softRefusal.detector &&
          run.refusalJudge
        ) {
          const res = await runPromise(
            run.refusalJudge.detectSoftRefusal({
              userId: request.userId,
              chatId: request.chatId,
              text,
              config: refusalState.softRefusal,
              modelChoice: {
                connection: activeModel.connectionId as ConnectionId,
                model: activeModel.modelId as ModelId
              },
              rolloutId,
              versionId: working.versionId,
              ...(opts.at ? { at: opts.at } : {}),
              timeoutMs: opts.timeoutMs
            })
          )
          if (res.verdict === "refused") {
            return {
              reason:
                res.method === "system-one" && res.probability !== undefined
                  ? `Soft refusal (${Math.round(res.probability * 100)}%)`
                  : "Soft refusal",
              method: res.method ?? "judge",
              ...(res.probability !== undefined ? { probability: res.probability } : {})
            }
          }
        }
        return null
      }
      /** The most requests this reply makes (`AgentPlan.turnCap`); a workshop has no cap. */
      const cap = plan.turnCap ?? Number.POSITIVE_INFINITY
      const splitPhase = run.splitPhase
      const stageRun = run.stageRun
      const receiptScope =
        run.receiptScope ??
        (stageRun && !(stageRun.role === "stage" && stageRun.background) ? stageRun.stage.stageId : undefined)
      const scopedCallId = (id: string) => (receiptScope ? scopedToolCallId(receiptScope, id) : id)
      const scopedReader: Reader["Service"] = receiptScope
        ? new Proxy(run.reader, {
            get: (target, key, receiver) => {
              if (key === "RolloutToolReceipt") {
                return (req: Parameters<Reader["Service"]["RolloutToolReceipt"]>[0]) =>
                  target.RolloutToolReceipt({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "RecoverFunctionChange") {
                return (req: Parameters<Reader["Service"]["RecoverFunctionChange"]>[0]) =>
                  target.RecoverFunctionChange({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "RolloutReceipt") {
                return (req: Parameters<Reader["Service"]["RolloutReceipt"]>[0]) =>
                  target.RolloutReceipt({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              return Reflect.get(target, key, receiver)
            }
          })
        : run.reader
      const scopedRawWriter: Writer["Service"] = receiptScope
        ? new Proxy(writer, {
            get: (target, key, receiver) => {
              if (key === "ApplyRolloutEffect") {
                return (req: Parameters<Writer["Service"]["ApplyRolloutEffect"]>[0]) =>
                  target.ApplyRolloutEffect({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "ApplyFunctionEffect") {
                return (req: Parameters<Writer["Service"]["ApplyFunctionEffect"]>[0]) =>
                  target.ApplyFunctionEffect({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "ApplyBoardEffect") {
                return (req: Parameters<Writer["Service"]["ApplyBoardEffect"]>[0]) =>
                  target.ApplyBoardEffect({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "AttachRolloutImage") {
                return (req: Parameters<Writer["Service"]["AttachRolloutImage"]>[0]) =>
                  target.AttachRolloutImage({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "DeclareRolloutPresence") {
                return (req: Parameters<Writer["Service"]["DeclareRolloutPresence"]>[0]) =>
                  target.DeclareRolloutPresence({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              if (key === "RecordRolloutEffects") {
                return (req: Parameters<Writer["Service"]["RecordRolloutEffects"]>[0]) =>
                  target.RecordRolloutEffects({ ...req, toolCallId: scopedCallId(req.toolCallId) })
              }
              return Reflect.get(target, key, receiver)
            }
          })
        : writer
      const scopedToolWriter = toolWriter(scopedRawWriter)
      const scopedRun: AgentRun = receiptScope ? { ...run, reader: scopedReader, writer: scopedRawWriter } : run
      const isNonWriteSplit =
        stageRun?.role === "stage" ||
        splitPhase?.kind === "prep" ||
        splitPhase?.kind === "post" ||
        splitPhase?.kind === "sidecar"
      const sends = !isNonWriteSplit && plan.contract !== "final_text"
      const several = !isNonWriteSplit && plan.contract === "several"
      const workshop =
        !run.subagent &&
        !splitPhase &&
        !stageRun &&
        (plan.assembly?.workshop === true || generation.request.workshop === true || run.kind === "workshop")
      if (workshop && tools.some((tool) => tool.id === "bash_output"))
        commandSession.bind(execution, request.userId, request.chatId, request.forkId ?? null)
      const background = several || workshop
      let working = { slotId: request.slotId, versionId: request.versionId }
      const historical = run.resume?.historical ?? 0
      let sent: string | undefined
      /** The character passed (`no_reply`): the version is the silent line. */
      let passed = false
      let prepHandoff: PrepHandoff | undefined
      let stageHandoff: StageHandoffPayload | undefined
      /** The handoff sent back once for an id several calls share: it stands if the stage doesn't finish again. */
      let returnedHandoff: StageHandoffPayload | undefined
      let postDone = false
      let sidecarDone = false
      const send = (message: string) => {
        if (sent !== undefined || passed) return false
        sent = message
        emit(message)
        return true
      }
      const pass = () => {
        if (sent !== undefined || passed) return false
        passed = true
        // Anything streamed meanwhile (the pass's own thinking stays as the version's reasoning).
        emit({ silent: true })
        return true
      }
      /** Under the send tool alone, text is never the reply (§3.2): it shows in Steps, not the body. */
      const sendOnly = !isNonWriteSplit && plan.contract === "send_message"
      const finishStageDef =
        stageRun?.role === "stage" ? finishStageDefinition(stageRun.plannedStage, stageRun.allowPass) : undefined
      const finishStageTool: AgentTool | undefined =
        stageRun?.role === "stage" && finishStageDef
          ? {
              name: finishStageDef.name,
              label: finishStageDef.label,
              description: finishStageDef.description,
              // Runtime validation uses parseFinishStageArgs so pass=true works even when brief/handoffs is required in JSON Schema.
              parameters: Type.Any() as AgentTool["parameters"],
              executionMode: "sequential",
              execute: async (_id, params) => {
                if (stageHandoff !== undefined) {
                  return {
                    content: [{ type: "text", text: "This stage has already finished." }],
                    details: null,
                    isError: true
                  }
                }
                const parsed = parseFinishStageArgs(params, stageRun.plannedStage, stageRun.allowPass)
                if (!parsed.ok) {
                  return {
                    content: [{ type: "text", text: parsed.error }],
                    details: null,
                    isError: true
                  }
                }
                // An id that could mean several calls hands on none of them. The model may correct it
                // once, while it still has a request with tools to do so.
                if (
                  returnedHandoff === undefined &&
                  requests + 1 < cap &&
                  stageRun.plannedStage.outboundHandoffs.length
                ) {
                  const shared = (parsed.payload.includeCallIds ?? []).flatMap(
                    (id) => sharedCallId(agent.state.messages, id.trim()) ?? []
                  )
                  if (shared.length > 0) {
                    returnedHandoff = parsed.payload
                    return {
                      content: [
                        {
                          type: "text",
                          text: `Not finished yet. ${[...new Set(shared)].join(" ")} Call ${FINISH_STAGE} again with ids that mean one call, or without these: they hand on no result.`
                        }
                      ],
                      details: null,
                      isError: true
                    }
                  }
                }
                stageHandoff = parsed.payload
                return {
                  content: [{ type: "text", text: parsed.payload.pass ? "Passed." : "Done." }],
                  details: null,
                  terminate: true
                }
              }
            }
          : undefined
      const finishPrepDef = splitPhase?.kind === "prep" ? finishPrepDefinition(splitPhase.noReply) : undefined
      const finishPrepTool: AgentTool | undefined = finishPrepDef
        ? {
            name: finishPrepDef.name,
            label: finishPrepDef.label,
            description: finishPrepDef.description,
            parameters: finishPrepDef.parameters as AgentTool["parameters"],
            executionMode: "sequential",
            execute: async (_id, params) => {
              if (prepHandoff !== undefined) {
                return {
                  content: [{ type: "text", text: "Preparation has already finished." }],
                  details: null,
                  isError: true
                }
              }
              const raw = (params ?? {}) as { brief?: unknown; include_call_ids?: unknown; pass?: unknown }
              const brief = typeof raw.brief === "string" && raw.brief.trim() ? raw.brief.trim() : undefined
              const includeCallIds = Array.isArray(raw.include_call_ids)
                ? raw.include_call_ids.filter((id): id is string => typeof id === "string" && id.trim() !== "")
                : undefined
              const wantPass = splitPhase?.kind === "prep" && splitPhase.noReply && raw.pass === true
              prepHandoff = {
                ...(brief !== undefined ? { brief } : {}),
                ...(includeCallIds && includeCallIds.length > 0 ? { includeCallIds } : {}),
                ...(wantPass ? { pass: true } : {})
              }
              return {
                content: [{ type: "text", text: wantPass ? "Passed." : "Prepared." }],
                details: null,
                terminate: true
              }
            }
          }
        : undefined
      const finishPostTool: AgentTool | undefined =
        splitPhase?.kind === "post"
          ? {
              name: finishPostDefinition.name,
              label: finishPostDefinition.label,
              description: finishPostDefinition.description,
              parameters: finishPostDefinition.parameters as AgentTool["parameters"],
              executionMode: "sequential",
              execute: async () => {
                postDone = true
                return { content: [{ type: "text", text: "Done." }], details: null, terminate: true }
              }
            }
          : undefined
      const finishSidecarTool: AgentTool | undefined =
        splitPhase?.kind === "sidecar"
          ? {
              name: finishSidecarDefinition.name,
              label: finishSidecarDefinition.label,
              description: finishSidecarDefinition.description,
              parameters: finishSidecarDefinition.parameters as AgentTool["parameters"],
              executionMode: "sequential",
              execute: async (_id, params) => {
                sidecarDone = true
                const note =
                  params && typeof (params as { note?: unknown }).note === "string"
                    ? (params as { note: string }).note.trim()
                    : ""
                return { content: [{ type: "text", text: note || "Done." }], details: null, terminate: true }
              }
            }
          : undefined
      /** The pass, where the snapshot froze it beside the send tool. */
      const passDefinition = sendOnly ? run.offered?.find((t) => t.name === NO_REPLY) : undefined
      const passTool = passDefinition
        ? noReplyTool(passDefinition, { sent: () => sent !== undefined || passed, take: pass })
        : undefined
      /** The ask to send, as the preset words it or by default (§3.3). */
      const nudgeText = run.sendNudge ?? sendNudgeText(passTool !== undefined)
      /** Set when the nudges ran out: the version fails with the contract's message (§3.4). */
      let exhausted: GenerationFailed | undefined
      /** A nudge the next request answers, appended after the failed turn. */
      let pendingNudge: number | undefined
      const sendTool: AgentTool = several
        ? {
            ...(run.offered?.find((t) => t.name === SEND_MESSAGE) ?? severalMessageDefinition),
            parameters: sendMessageDefinition.parameters,
            executionMode: "sequential",
            execute: async (id, params, signal) => {
              const receipt = await runPromise(
                run.reader.RolloutReceipt({ userId: request.userId, rolloutId, toolCallId: scopedCallId(id) })
              )
              if (receipt !== null) {
                const previous = JSON.parse(receipt) as { postedVersionId: string }
                return { content: [{ type: "text", text: "Sent." }], details: { versionId: previous.postedVersionId } }
              }
              if (signal?.aborted)
                return { content: [{ type: "text", text: "Stopped." }], details: INTERRUPTED, isError: true }
              const message = (params as { message: string }).message
              // Hold outgoing message before delivery for soft-refusal / empty-body check (Mikuswarm §6).
              if (canAdvanceRefusal()) {
                const verdict = await evaluateRefusalText(message, { timeoutMs: 5_000 })
                if (verdict) {
                  pendingRedo = { ...verdict, refusedToolCallId: id }
                  return {
                    content: [{ type: "text", text: "Message held for refusal retry." }],
                    details: { refusalRedo: true },
                    isError: true
                  }
                }
              }
              emit(message)
              const next = await new Promise<{
                slotId: typeof request.slotId
                versionId: typeof request.versionId
                postedVersionId: typeof request.versionId
              }>((resolve, reject) => {
                const abort = () => reject(new Error("Stopped."))
                signal?.addEventListener("abort", abort, { once: true })
                emit({
                  post: {
                    rolloutId,
                    toolCallId: id,
                    resolve: (value) => {
                      signal?.removeEventListener("abort", abort)
                      resolve(value)
                    },
                    reject: (error) => {
                      signal?.removeEventListener("abort", abort)
                      reject(error)
                    }
                  }
                })
              })
              working = next
              // Delivered message starts a fresh refusal-point retry budget (Mikuswarm decision 28).
              refusalAttemptIndex = 0
              return { content: [{ type: "text", text: "Sent." }], details: { versionId: next.postedVersionId } }
            }
          }
        : sendMessageTool(
            // What the snapshot froze, so a resume offers and reads the same tool.
            run.offered?.find((t) => t.name === SEND_MESSAGE) ?? sendMessageDefinition,
            { sent: () => sent !== undefined, take: send, passed: () => passed },
            (id, present) => {
              const eff = declarePresence(context(id), present)
              const guarded = run.chatStateMutex ? run.chatStateMutex.withPermits(1)(eff) : eff
              return runPromise(guarded).catch(() => "Who is present could not be saved.")
            }
          )
      // A resume offers the definitions its snapshot froze, exactly as they were sent.
      const frozenBase = (run.offered ?? tools.map(frozenTool)).filter(
        (t) =>
          t.name !== SEND_MESSAGE &&
          t.name !== CALL_TOOL &&
          t.name !== NO_REPLY &&
          t.name !== FINISH_POST &&
          t.name !== FINISH_SIDECAR &&
          t.name !== FINISH_STAGE
      )
      const frozen = [
        ...frozenBase,
        ...(finishPrepDef && !frozenBase.some((t) => t.name === FINISH_PREP) ? [finishPrepDef] : []),
        ...(finishStageDef ? [finishStageDef] : [])
      ]
      // Deferred tools (spec/TOOL-LOADING.md): declared from the first request where the wire API
      // declares them (Anthropic), else sent only at their load points (Responses). Without a wire
      // for this model they're all sent from the start, as before.
      // Forks retain the wire prefix, but loading and discovery see only their own tools.
      const executable = new Set(tools.map((t) => t.id))
      const toolOffer = run.subagent ? frozen.filter((t) => executable.has(t.name)) : frozen
      const loadingWire = run.loadingWire
      const deferred = new Set(loadingWire ? frozen.filter((t) => t.deferred === true).map((t) => t.name) : [])
      const loadable = run.subagent ? new Set([...deferred].filter((id) => executable.has(id))) : deferred
      const definition = (t: FrozenTool): Tool => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters as Tool["parameters"]
      })
      let piTools: ReadonlyArray<Tool> = [
        ...frozen.filter((t) => !deferred.has(t.name)).map(definition),
        ...(sends ? [{ name: sendTool.name, description: sendTool.description, parameters: sendTool.parameters }] : []),
        ...(passTool
          ? [{ name: passTool.name, description: passTool.description, parameters: passTool.parameters }]
          : []),
        ...(finishPostTool
          ? [
              {
                name: finishPostTool.name,
                description: finishPostTool.description,
                parameters: finishPostTool.parameters
              }
            ]
          : []),
        ...(finishSidecarTool
          ? [
              {
                name: finishSidecarTool.name,
                description: finishSidecarTool.description,
                parameters: finishSidecarTool.parameters
              }
            ]
          : []),
        ...(loadingWire?.declaresDeferred ? frozen.filter((t) => deferred.has(t.name)).map(definition) : [])
      ]
      const dispatcher = loadingWire?.dispatcher === true && deferred.size > 0
      if (dispatcher) {
        const transport = run.offered?.find((t) => t.name === CALL_TOOL)
        piTools = [...piTools, transport ? definition(transport) : dispatcherDefinition]
      }
      if (run.wireTools) piTools = run.wireTools
      const deferredDefinitions = frozen.filter((t) => deferred.has(t.name)).map(definition)
      const emit = (chunk: GenerationChunk) => void Queue.offerUnsafe(queue, chunk)
      const isBackgroundStage = stageRun?.role === "stage" && stageRun.background === true
      const isDownstreamStage = stageRun?.role === "stage" && stageRun.stage.phase === "post"
      if (
        !isBackgroundStage &&
        !isDownstreamStage &&
        !(stageRun?.role === "stage" && stageRun.deferTranscriptSave) &&
        splitPhase?.kind !== "post" &&
        splitPhase?.kind !== "sidecar"
      )
        emit({ agentic: true })
      if (several) emit({ several: true })

      // JavaScript (spec/JAVASCRIPT.md §3): what is sent, what may be called directly and what
      // scripts may call, all decided here for the run. Off leaves the direct offer as it is.
      let scriptConfig: JavaScriptHost["config"] | undefined
      if (usesJavaScript(run.javaScript)) {
        const config = Option.getOrUndefined(yield* Effect.serviceOption(AppConfig))
        const now = config ? yield* javaScriptAvailable(config) : { available: false }
        if (!now.available)
          return yield* Queue.fail(
            queue,
            new GenerationFailed({
              class: "unavailable",
              message: `${now.unavailable ?? "JavaScript tool calls aren't available on this server"}.`
            })
          )
        scriptConfig = config!.javaScript
      }
      const live = yield* Effect.try({
        try: () =>
          liveJavaScript({
            javaScript: run.javaScript,
            direct: piTools,
            deferred: deferredDefinitions,
            dispatch: dispatcher,
            forkOwn: run.wireTools ? toolOffer : undefined
          }),
        catch: (error) =>
          new GenerationFailed({
            class: "unavailable",
            message:
              error instanceof LiveJavaScriptRefused ? error.message : "JavaScript couldn't be set up for this reply."
          })
      }).pipe(Effect.result)
      if (Result.isFailure(live)) return yield* Queue.fail(queue, live.failure)
      const javaScript = live.success
      const offer =
        javaScript?.offer ??
        wireOffer({ direct: piTools, deferred: deferredDefinitions, dispatch: dispatcher, javaScript: null })
      const { dispatch } = offer
      /** Deferred tools a direct call loads. Only's scripts call theirs as they are. */
      const awaited = new Set(offer.deferred.map((t) => t.name))
      /** Every definition a step may name. */
      const definitions = javaScript ? [...frozen, javaScript.tool] : frozen
      const journal = scriptJournal({
        reader: run.reader,
        writer,
        userId: request.userId,
        rolloutId,
        scope: receiptScope ?? null
      })
      /** Its actions are compared with those of scripts: its own, or another stage's. */
      const guards = javaScript !== undefined || run.uncertainDirect !== undefined
      const callable = new Set((javaScript?.catalog.tools ?? (guards ? toolOffer : [])).map((t) => t.name))
      /** One of each server's tools: they share its secrets. */
      const guarded = new Map(
        [...tools, ...(run.scriptTools ?? [])].flatMap((tool) =>
          tool.secrets && callable.has(tool.id) ? [[tool.mcp?.connection ?? tool.id, tool.secrets] as const] : []
        )
      )
      /**
       * What takes the secrets of those servers out of a text that is recorded or compared, by
       * server and version. One replaced during the run stays: what was written before may have it.
       */
      const scrubbers = new Map<string, (text: string) => string>()
      /** The last read knew every secret. Until one does, nothing is recorded or compared. */
      let secretsKnown = guarded.size === 0
      /**
       * Read again for each script and each direct action, since a key or a sign-in can change
       * meanwhile. False when one can't be read.
       */
      const readSecrets =
        guarded.size > 0
          ? Effect.forEach([...guarded], ([server, secrets]) =>
              Effect.map(secrets(request.userId), (read) => ({ ...read, key: `${server}\n${read.version}` }))
            ).pipe(
              Effect.map((read) => {
                for (const { key, scrub } of read) if (!scrubbers.has(key)) scrubbers.set(key, scrub)
                secretsKnown = true
                return true
              }),
              Effect.catchCause((cause) => {
                secretsKnown = false
                return Effect.as(
                  Effect.logWarning(`reading the secrets to keep out of scripts failed (${failureKind(cause)})`),
                  false
                )
              })
            )
          : Effect.succeed(true)
      if (guards) yield* readSecrets
      /** Direct actions made while a secret couldn't be read: they may have one no later read knows. */
      const madeUnread = new Set<string>()
      const scrub = (text: string) => {
        const clean = [...scrubbers.values()].reduce((out, scrubServer) => scrubServer(out), text)
        return run.scriptHost?.scrub?.(clean) ?? clean
      }
      const redact = (tool: string, args: Readonly<Record<string, unknown>>): unknown => {
        const clean = scrubbers.size > 0 || run.scriptHost?.scrub ? scrubbedArgs(args, scrub) : args
        return run.scriptHost?.redact?.(tool, clean as Readonly<Record<string, unknown>>) ?? clean
      }
      /** The grants, servers and live bindings this run goes by. */
      const access = run.permit?.access ?? {
        registries: execution,
        userId: request.userId,
        chatId: request.chatId,
        rolloutId
      }
      /**
       * Whether an image a script chose may be seen here now, asked when it is first shown and each
       * time its result is given again, by `run_js` or from its receipt. It asks the user nothing.
       * Fails where that can't be read: the image isn't shown then, and isn't called gone either.
       */
      const imageAllowed = (image: ScriptImageAccess): Effect.Effect<boolean, unknown> =>
        Effect.gen(function* () {
          const tool = callable.has(image.tool) ? runTools.find((t) => t.id === image.tool) : undefined
          if (!tool || tool[nestedCaller] || !admits(tool.effect)) return false
          const authorize = run.subagent?.authorize
          if (authorize && !(yield* authorize)) return false
          // Detached work has no one to ask, so only what is allowed outright counts for it.
          if (!(yield* stillAllowed({ ...access, reader: run.reader }, tool, { asks: authorize === undefined })))
            return false
          return yield* run.scriptHost?.imageAllowed?.(image) ?? Effect.succeed(true)
        })
      /** What this run's scripts keep between them. Set before the first script can start. */
      let scratch: ScratchActor | undefined
      /** The saved functions of its scripts (spec/JAVASCRIPT.md §9). */
      const functions =
        javaScript &&
        liveFunctions({
          javaScript: run.javaScript!,
          catalog: javaScript.catalog,
          scope: receiptScope ?? null,
          journal,
          context: (toolCallId) => context(toolCallId)
        })
      /**
       * The memory of the scripts running now, by the calls they wait for: a subagent such a call
       * waits for has its scripts go first. Kept until the call is recorded, or its script ends.
       */
      const invocations = new Map<string, JavaScriptInvocation>()
      const scriptTool =
        javaScript && scriptConfig
          ? (javaScriptTool({
              ...run.scriptHost,
              ...(functions ? { prepare: functions.prepare } : {}),
              onInvocation: (callId, invocation) => {
                invocations.set(callId, invocation)
                run.scriptHost?.onInvocation?.(callId, invocation)
              },
              onCall: (call) =>
                Effect.suspend(() => {
                  invocations.delete(call.callId)
                  return Effect.andThen(
                    functions?.onCall(call) ?? Effect.void,
                    Effect.suspend(() => run.scriptHost?.onCall?.(call) ?? Effect.void)
                  )
                }),
              onEnd: (end) =>
                Effect.suspend(() => {
                  // One script at a time: a call whose record failed is still here.
                  invocations.clear()
                  return Effect.andThen(
                    functions?.onEnd(end) ?? Effect.void,
                    Effect.suspend(() => run.scriptHost?.onEnd?.(end) ?? Effect.void)
                  )
                }),
              config: scriptConfig,
              catalog: javaScript.catalog,
              redact,
              scrub,
              get scratch() {
                return javaScript.catalog.scratch ? scratch : undefined
              },
              // The journal adds the stage's scope itself.
              reader: run.reader,
              writer,
              scope: receiptScope ?? null,
              resolve: (name) => runTools.find((t) => t.id === name),
              imageAllowed,
              gate: (tool, starting) =>
                Effect.gen(function* () {
                  const over = runOver()
                  if (over) return over
                  // What it may use is gone, so what its scripts kept goes with it.
                  if (run.subagent?.authorize && !(yield* run.subagent.authorize))
                    return { revoked: true as const, message: "This work is no longer allowed." }
                  // Only before the script starts: what comes of it couldn't be recorded safely.
                  if (starting && !(yield* readSecrets))
                    return "The app couldn't read which secrets to keep out of its record. Try again."
                  return yield* run.scriptHost?.gate?.(tool, starting) ?? Effect.succeed(undefined)
                })
            }) as unknown as RolloutTool<never>)
          : undefined
      /** Everything this run can execute, directly or inside a script. */
      const runTools: ReadonlyArray<RolloutTool<never>> = scriptTool
        ? [...tools, ...(run.scriptTools ?? []), scriptTool]
        : tools

      /** The typed failure behind an `error` turn, for the version's failure class. */
      let failure: GenerationFailed | undefined
      const kickoff = (): AgentMessage & { readonly role: "rpRequest" } => ({
        role: "rpRequest",
        timestamp: Date.now(),
        ...(sendOnly
          ? { contract: "send_message" as const }
          : stageRun?.role === "stage"
            ? {
                contract:
                  stageRun.stage.phase === "post"
                    ? ("post" as const)
                    : stageRun.stage.phase === "sidecar"
                      ? ("sidecar" as const)
                      : ("prep" as const)
              }
            : splitPhase?.kind === "prep" || splitPhase?.kind === "post" || splitPhase?.kind === "sidecar"
              ? { contract: splitPhase.kind }
              : {})
      })
      const carried = run.resume?.transcript as ReadonlyArray<AgentMessage> | undefined
      // A stage's part of a turn's transcript is kept without its request.
      const restored = carried && stageRun ? withRunRequest(kickoff(), carried) : carried
      // Only a freshly assembled story prefix can justify replacing history. A frozen
      // legacy resume has no current evidence, and a refusal retry can rebuild the prefix.
      const story = !execution.chatKinds.get(run.kind ?? "")?.summaryTranscript
      const stagePrefix =
        run.persistentStage && generation.stageNativePrefix
          ? {
              ...generation.stageNativePrefix,
              stamp: createHash("sha256")
                .update(JSON.stringify([generation.stageNativePrefix.stamp, frozen, offer.tools]))
                .digest("hex")
            }
          : undefined
      const seed = story && restored ? validatedStageTranscript(restored, stagePrefix?.stamp) : restored
      // Subagent historical counts include its own resumed calls for spend accounting.
      // A follow-up starts new receipts after the inherited child history.
      const receiptStart = run.resume?.receiptStart ?? (run.subagent ? forkStart(seed ?? []) : historical)
      const callIds = new Set<string>()
      if (seed && !registerCalls(callIds, seed.slice(receiptStart)))
        return yield* Queue.fail(queue, new GenerationFailed({ class: "contract", message: DUPLICATE_CALL }))
      /** One action as the journal compares it: with its secrets taken out. */
      const recordedArgs = (tool: string, args: unknown) =>
        redact(tool, (args ?? {}) as Readonly<Record<string, unknown>>)
      const frozenParameters = new Map(
        [...(javaScript?.catalog.tools ?? []), ...definitions].map((t) => [t.name, t.parameters] as const)
      )
      /**
       * A direct call's arguments as its tool takes them. The transcript has what the model wrote,
       * before the provider library fits it to the frozen schema ("3" for a number), so a call read
       * back from there is compared, and made again, as it was made.
       */
      const takenArgs = (tool: string, args: unknown): unknown => {
        const parameters = frozenParameters.get(tool)
        if (parameters === undefined) return args ?? {}
        try {
          return validateToolArguments(
            { name: tool, description: "", parameters: parameters as Tool["parameters"] },
            { type: "toolCall", id: "", name: tool, arguments: (args ?? {}) as ToolCall["arguments"] }
          )
        } catch {
          return args ?? {}
        }
      }
      const recordedDigest = (tool: string, args: unknown) => actionDigest(tool, recordedArgs(tool, args))
      /** Direct actions that may have happened, so no script of any stage makes them again. */
      const uncertain = run.uncertainDirect ?? makeUncertainDirect()
      if (javaScript && seed)
        uncertain.marked(
          uncertainActions(seed.slice(receiptStart)).map((a) => ({ ...a, toolCallId: scopedCallId(a.toolCallId) }))
        )
      // What the other stages and the runs this one carries on left open: a stage that starts now has
      // no steps to tell it, a Resume from an earlier step drops the call and its mark from the
      // transcript, and an interrupted call never had a result.
      const leftOpenRead =
        !javaScript || !(run.resume || stageRun || receiptScope)
          ? true
          : yield* run.reader.UncertainDirectCalls({ userId: request.userId, rolloutId }).pipe(
              Effect.map((calls) => {
                uncertain.restore(
                  calls.flatMap(({ stage, toolCallId, tool: name, args, digest, server }) => {
                    const tool = runTools.find((t) => t.id === name)
                    // A chat-state change is one write with its receipt: without one it wasn't made.
                    return !tool || !mayAct(tool) || tool.effect === "chat_state" || (tool.mcp && server !== "open")
                      ? []
                      : [
                          {
                            // A background stage's transcript names its stage, but its ids have none.
                            toolCallId: receiptScope ? scopedToolCallId(stage ?? receiptScope, toolCallId) : toolCallId,
                            tool: name,
                            args: takenArgs(name, args),
                            digest
                          }
                        ]
                  })
                )
                return true
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  `reading what run ${rolloutId} may have done before failed (${failureKind(cause)})`
                ).pipe(Effect.as(false))
              )
            )
      const room = effectiveContextBudget({
        contextSetting: model.settings?.samplers?.openai_max_context,
        modelWindow: model.context,
        replyTokens: generation.request.samplers.max_tokens,
        contextTarget: model.settings?.context_target
      }).maxInput
      let resultTurn: AgentMessage | undefined
      let resultTokens = 0
      let chargedThrough = 0
      const textTokens = (text: string) =>
        runPromise(
          run.reader.CountRolloutContext({
            model: JSON.stringify(activeModel),
            request: JSON.stringify(generation.request),
            transcript: "[]",
            tools: "[]",
            text
          })
        )
      // A resumed run counts the requests it made before, so its turn cap still holds.
      let requests = seed?.slice(historical).filter((m) => m.role === "assistant").length ?? 0
      /** Text a stop cut off: the first request sends it as the reply's start, and its output goes on from it. */
      // Under the send tool alone, text is never the reply, so it's never carried on (Resume
      // writes the turn again with its tools, api/agent.ts): this only guards that.
      let continuation = plan.contract === "send_message" ? undefined : run.resume?.continuation
      /** The room the next request leaves the reply when the run grew its context (replyRoom.ts). */
      let replyRoom: ReplyRoom | undefined
      let summaryFailed = false
      /** Whether this turn streamed any output into the body. */
      const body = { text: false }
      let partialSavedAt = Date.now()
      let countedInstructions: string | null = null
      const projectSources =
        !run.subagent && tools.some((t) => t.id === "read_file") ? run.projectInstructions : undefined
      const projection = runProjection(
        (messages) =>
          story && countedRequest !== generation.request ? validatedStageTranscript(messages, undefined) : messages,
        // Nothing waits in JavaScript only, so its summarized scripts need no stub.
        awaited
      )
      const streamFn: StreamFn = (piModel, transcript, options) => {
        const events = createAssistantMessageEventStream()
        if (options?.signal?.aborted) {
          const message: AssistantMessage = {
            ...emptyAssistant(piModel),
            stopReason: "aborted",
            errorMessage: "Stopped."
          }
          events.push({ type: "error", reason: "aborted", error: message })
          events.end(message)
          return events
        }
        requests++
        const carried = continuation
        continuation = undefined
        const last = requests >= cap || carried !== undefined
        // Measured with thinking enabled: keeping declarations and forbidding calls preserves
        // Anthropic's signed prefix and cache. Other wires retain their existing cap shape.
        const finalRequest = Option.isSome(registry)
          ? registry.value.thinkingBindings
              .list()
              .find((b) => b.appliesTo({ kind: activeModel.kind, api: activeModel.api, model: activeModel.key }))
              ?.finalRequest
          : undefined
        const cappedWithTools = requests >= cap && finalRequest !== undefined
        const offerTools = !last || cappedWithTools
        events.push({ type: "start", partial: emptyAssistant(piModel) })
        let currentAbort: (() => void) | undefined
        const runStreamAttempt = () => {
          const activeScopeKey = compactionScopeForModel(activeModel)
          const { native: midRunNative, suffix: projected } = projection.resolve(transcript.messages, activeScopeKey)
          const effectivePrefix = midRunNative
            ? rolloutPrefix(prefixWithoutHistory(activeResolved), activeModel)
            : activePrefix
          const effectiveProviderCompaction: ActiveProviderCompaction | undefined = midRunNative
            ? {
                id: midRunNative.summary.id,
                scopeKey: midRunNative.compaction.scopeKey,
                providerKind: midRunNative.compaction.providerKind,
                format: midRunNative.compaction.format,
                firstSlotId: "",
                lastSlotId: "",
                slotCount: midRunNative.compaction.coveredInputs.length,
                contentText: midRunNative.summary.content || null,
                payloadJson: midRunNative.compaction.payloadJson,
                coveredPrefixHash: midRunNative.compaction.coveredPrefixHash,
                tokenCount: midRunNative.compaction.tokenCount,
                triggerKind: "on_demand",
                degraded: false
              }
            : activeProviderCompaction
          // Another model's thinking isn't sent to this one (a resume or refusal fallback on another model).
          const suffix = forTarget(projected, activeTarget)
          // Native loading uses declared tools. A dispatcher also replays definition text in
          // results when its capped request has no top-level tools.
          // The history before the run goes along so that a call id reused from it is told apart. It
          // holds no loads itself: earlier replies keep their calls without the results' details.
          const toolLoading = requestLoading(offer, [...effectivePrefix.context.messages, ...suffix], {
            api: activeModel.api,
            offerTools
          })
          const requestSuffix = wireMessages(offer, suffix)
          // Text streams into the body as it comes; a tool call in the same turn makes it an
          // intermediate step, and the body starts over (DESIGN §7.2: not the message).
          body.text = false
          let prose = false
          let called = false
          let done: AssistantMessage | undefined
          let requestId: string | undefined
          let rawArguments: Readonly<Record<string, string>> | undefined
          let duplicateCallIds = false
          let partial: AssistantMessage = {
            ...emptyAssistant(piModel),
            content: carried === undefined ? [] : [{ type: "text", text: carried }]
          }
          let saveTimer: ReturnType<typeof setTimeout> | undefined
          const withInstructions = (instructions: string | null) => {
            // Keep an unchanged source at the same prefix position for every tool round.
            // Appending it after the results would change earlier signed/cacheable inputs.
            const tail: ReadonlyArray<Message> = instructions
              ? [{ role: "user", content: instructions, timestamp: 0 }, ...requestSuffix]
              : requestSuffix
            const wire = rolloutRequest(
              effectivePrefix,
              activeModel.api,
              carried === undefined
                ? tail
                : [...tail, { ...emptyAssistant(piModel), content: [{ type: "text", text: carried }] }],
              offerTools ? offer.tools : undefined,
              {
                explicitTail: activeModel.cacheBreakpoints === "explicit",
                replayReasoning: background || run.persistentStage !== undefined,
                reasoningTarget: activeTarget,
                vision: activeModel.vision,
                maxImages: activeModel.maxImages,
                thinkingBinding: activeModel.thinkingBinding,
                ...(dispatch &&
                (activeModel.kind === "deepseek" ||
                  (activeModel.kind === "openrouter" && activeModel.key.startsWith("deepseek/")))
                  ? { requireReasoning: true }
                  : {})
              }
            )
            return providers.stream({
              userId: request.userId,
              connectionId: activeModel.connectionId as ConnectionId,
              modelId: activeModel.modelId as ModelId,
              context: wire.context,
              ...(instructions && projectSources
                ? {
                    validateSend: Effect.map(projectSources, (current) =>
                      current === instructions
                        ? null
                        : "Project instructions changed before sending. Resume to use the current instructions."
                    )
                  }
                : {}),
              inspection: {
                request: generation.request,
                model: activeModel,
                display: generation.inspection,
                ...(stageRun
                  ? {
                      stage: stageRun.stage,
                      ...(stageRun.stage.phase ? { phase: stageRun.stage.phase } : {})
                    }
                  : splitPhase
                    ? { phase: splitPhase.kind }
                    : {})
              },
              options: {
                ...(activePrefix.cacheRetention ? { cacheRetention: activePrefix.cacheRetention } : {}),
                ...(request.outputBudget ? { outputBudget: request.outputBudget } : {}),
                ...(activePrefix.temperature !== undefined ? { temperature: activePrefix.temperature } : {}),
                ...(activePrefix.maxTokens !== undefined ? { maxTokens: activePrefix.maxTokens } : {}),
                ...(replyRoom !== undefined ? { replyRoom } : {}),
                ...(activePrefix.reasoning ? { reasoning: activePrefix.reasoning } : {}),
                ...(generation.request.replayReasoning ? { replayReasoning: true } : {}),
                ...(effectiveProviderCompaction ? { providerCompaction: effectiveProviderCompaction } : {}),
                // Inline provider summaries could persist a revocable source.
                ...(activeInlineCompaction && !instructions
                  ? {
                      inlineCompaction: {
                        ...activeInlineCompaction,
                        ...(request.forkId !== undefined ? { forkId: request.forkId } : {})
                      }
                    }
                  : {}),
                sessionId: request.chatId,
                payload: cappedWithTools ? { ...wire.payload, ...finalRequest } : wire.payload,
                breakpoints: wire.breakpoints,
                ...(run.checkpoints?.length ? { preserveBreakpoints: true } : {}),
                ...(wire.stable ? { stable: wire.stable } : {}),
                ...(toolLoading ? { toolLoading } : {}),
                ...(request.excludeRoutes?.length ? { excludeRoutes: request.excludeRoutes } : {})
              },
              attribution: {
                purpose: input.purpose ?? "generation",
                chatId: request.chatId,
                rolloutId,
                versionId: working.versionId
              }
            })
          }
          // Use exactly the bytes budgeted before compaction. The transport rechecks them
          // after any summary, queue wait or retry and refuses stale payloads.
          const response = withInstructions(countedInstructions)
          const fiber = runFork(
            response.pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  if (event.type === "retrying" && event.notice) request.onNotice?.(event.notice)
                  else if (event.type === "waiting-cache") request.onWaitingCache?.(event.waiting)
                  else if (event.type === "attempt") {
                    requestId = event.requestId
                    if (!isNonWriteSplit && !called) emit({ thinkingTokens: 0 })
                  } else if (event.type === "done") {
                    if (event.upstream) request.onUpstream?.(event.upstream)
                    done = { ...event.message, inspectionRequestId: event.requestId } as AssistantMessage
                    rawArguments = event.toolArguments
                    duplicateCallIds = event.duplicateCallIds === true
                  } else if (event.type === "toolcall") {
                    const sending = sends && (event.name === SEND_MESSAGE || event.name === NO_REPLY) && !last
                    // Thinking before the message is the message's reasoning; text before any
                    // call, or thinking before another tool, was a step.
                    const restart = !called && body.text && (!sending || prose)
                    called = true
                    // Kept on a turn cut off after it, so a resume resamples rather than continues it.
                    partial = {
                      ...partial,
                      content: [
                        ...partial.content,
                        {
                          type: "toolCall",
                          id: event.id,
                          name: event.name,
                          arguments: (event.arguments ?? {}) as Record<string, never>
                        }
                      ]
                    }
                    if (restart) {
                      showSteps(false, partial)
                      emit({ restart: true })
                    }
                  } else if (event.type === "thinking-block") {
                    if (!isNonWriteSplit && !called) emit({ thinking: event.active })
                  } else if (event.type === "thinking-tokens") {
                    if (!isNonWriteSplit && !called) emit({ thinkingTokens: event.tokens })
                  } else if (event.type === "text" || event.type === "thinking") {
                    if (event.type === "thinking" && event.delta.length === 0) return
                    // Preserve the failed/aborted turn too; a stop must not replace its
                    // already visible text with an empty assistant in the transcript.
                    const previous = partial.content.at(-1)
                    const same = previous?.type === event.type
                    const block =
                      event.type === "text"
                        ? {
                            type: "text" as const,
                            text: (previous?.type === "text" ? previous.text : "") + event.delta
                          }
                        : {
                            type: "thinking" as const,
                            thinking: (previous?.type === "thinking" ? previous.thinking : "") + event.delta
                          }
                    partial = {
                      ...partial,
                      content: [...(same ? partial.content.slice(0, -1) : partial.content), block]
                    }
                    // At most every PARTIAL_SAVE_MS, and once more that long after a delta, so a
                    // stream that stalls and then dies with the app still leaves its text.
                    const due = partialSavedAt + PARTIAL_SAVE_MS - Date.now()
                    if (due <= 0) {
                      if (saveTimer !== undefined) clearTimeout(saveTimer)
                      saveTimer = undefined
                      partialSavedAt = Date.now()
                      savePartial(partial)
                    } else
                      saveTimer ??= setTimeout(() => {
                        saveTimer = undefined
                        partialSavedAt = Date.now()
                        savePartial(partial)
                      }, due)
                    // Split-model Prep and Post phases never stream prose or thinking into the writer's reply body.
                    if (isNonWriteSplit) return
                    const decoded = yield* output.decode(event)
                    if (Result.isFailure(decoded) || called) return
                    // Under the send tool alone, a turn's text isn't the reply: it shows in Steps
                    // once the turn ends (spec/REPLY-CONTRACT.md §3.2). The cap's answer is.
                    if (typeof decoded.success === "string") {
                      if (decoded.success.trim()) prose = true
                      if (sendOnly && !last) return
                    }
                    body.text = true
                    emit(decoded.success)
                  }
                })
              )
            )
          )
          const abort = () => runFork(Fiber.interrupt(fiber))
          currentAbort = abort
          options?.signal?.addEventListener("abort", abort, { once: true })
          fiber.addObserver((exit) => {
            options?.signal?.removeEventListener("abort", abort)
            if (currentAbort === abort) currentAbort = undefined
            if (saveTimer !== undefined) clearTimeout(saveTimer)
            saveTimer = undefined
            if (Exit.isSuccess(exit) && done && carried !== undefined) {
              // The reply goes on from the text cut off: one turn, as if it had never stopped.
              const at = done.content.findIndex((p) => p.type === "text")
              const content = done.content.slice()
              if (at < 0) content.unshift({ type: "text", text: carried })
              else content[at] = { type: "text", text: carried + (content[at] as { text: string }).text }
              done = { ...done, content }
            }
            if (Exit.isSuccess(exit) && done) {
              if (dispatch) done = resolveDispatch(done, frozen, rawArguments)
              else if (javaScript) done = refuseRepairedScripts(done, rawArguments)
              // pi-agent starts executing immediately after this event. Reject the
              // whole batch before even its first call can commit an effect.
              const reserved = usesReservedCallId(done)
              if (reserved || duplicateCallIds || !registerCalls(callIds, [done])) {
                failure = new GenerationFailed({
                  class: "contract",
                  message: reserved ? RESERVED_CALL : DUPLICATE_CALL
                })
                const error: AssistantMessage = {
                  ...done,
                  content: done.content.filter((part) => part.type !== "toolCall"),
                  stopReason: "error",
                  errorMessage: failure.message
                }
                events.push({ type: "error", reason: "error", error })
                events.end(error)
                return
              }
              const reason = done.stopReason === "toolUse" || done.stopReason === "length" ? done.stopReason : "stop"
              events.push({ type: "done", reason, message: done })
              events.end(done)
              return
            }
            const aborted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            const rawError =
              Exit.isFailure(exit) && !aborted ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined
            // Mikuswarm hard-refusal in-rollout retry/fallback: re-issue this exact LLM request
            // without discarding prior tool work, pinning sticky on fallback (spec/REFUSAL-RETRY.md §3.3).
            if (
              !aborted &&
              !options?.signal?.aborted &&
              rawError !== undefined &&
              (rawError as ProviderError)._tag === "ProviderError" &&
              (rawError as ProviderError).reason === "refused" &&
              canAdvanceRefusal()
            ) {
              const fromModel = activeModelLabel
              refusalAttemptIndex++
              const nextAttempt = refusalPlan[refusalAttemptIndex]!
              void switchToRefusalAttempt(nextAttempt).then((toModel) => {
                if (options?.signal?.aborted) {
                  const message: AssistantMessage = {
                    ...emptyAssistant(piModel),
                    stopReason: "aborted",
                    errorMessage: "Stopped."
                  }
                  events.push({ type: "error", reason: "aborted", error: message })
                  events.end(message)
                  return
                }
                agent.state.messages = [
                  ...agent.state.messages,
                  makeRefusalBranchMessage({
                    reason: (rawError as ProviderError).message || "Provider refused",
                    method: "stop_reason",
                    fromModel,
                    toModel,
                    discardedSteps: []
                  })
                ]
                emit({ restart: true })
                showSteps(false)
                request.onNotice?.(`Refused by ${fromModel}; retrying on ${toModel}…`)
                runStreamAttempt()
              })
              return
            }
            if (Exit.isFailure(exit) && !aborted) {
              failure =
                rawError === undefined
                  ? new GenerationFailed({ class: "server", message: "The request failed unexpectedly." })
                  : failedOf(rawError as ProviderError, activeModel.modelId)
            } else if (!aborted) {
              failure = new GenerationFailed({ class: "server", message: "The provider returned no result." })
            }
            const message: AssistantMessage = {
              ...partial,
              ...(requestId ? { inspectionRequestId: requestId } : {}),
              stopReason: aborted ? "aborted" : "error",
              errorMessage: aborted ? "Stopped." : failure!.message
            }
            const canonical = dispatch ? resolveDispatch(message, frozen) : message
            events.push({ type: "error", reason: aborted ? "aborted" : "error", error: canonical })
            events.end(canonical)
          })
        }
        runStreamAttempt()
        return events
      }

      const workshopData = execution.chatKinds.get(run.kind ?? "")?.allowsOutside === true
      // What this chat kind admits: in a story, outside effects only of the classes it names
      // (an MCP server the user enabled there, spec/MCP.md §8.1).
      const outsideClasses = execution.chatKinds.get(run.kind ?? "")?.outsideClasses ?? []
      const admits = (effect: string) =>
        admitsEffect({ allowsOutside: run.allowsOutside === true, outsideClasses }, effect)
      /** The model that answers now, which a fallback may have changed, is sent images (wire.ts). */
      const seesImages = () => activeModel.vision !== false
      const cache = new Map<string, unknown>()
      const deliveredContent = new WeakSet<object>()
      const fitResult = async (initial: string, recovery: string, page: (limit: number, marker: string) => string) => {
        if (!execution.chatKinds.get(run.kind ?? "")?.summaryTranscript) return initial
        const turn = agent.state.messages.findLastIndex((m) => m.role === "assistant")
        if (agent.state.messages[turn] !== resultTurn) {
          resultTurn = agent.state.messages[turn]
          resultTokens = 0
          chargedThrough = turn
        }
        // Charge each prior model page once, including a durable prefix on
        // Resume, receipt replays and errors produced by the engine itself.
        for (const earlier of agent.state.messages.slice(chargedThrough + 1)) {
          if (earlier.role !== "toolResult") continue
          const page = (earlier.details as { sentText?: string } | null)?.sentText
          resultTokens += await textTokens(
            page ?? earlier.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
          )
        }
        chargedThrough = agent.state.messages.length - 1
        const quota = Math.max(128, Math.floor(room / 4))
        const remaining = Math.max(0, quota - resultTokens)

        if ((await textTokens(initial)) <= remaining) return initial
        const marker = (await textTokens("\n" + recovery)) <= remaining ? "\n" + recovery : ""
        let lo = 0,
          hi = Math.min(TOOL_RESULT_CHARS, initial.length)
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2)
          if ((await textTokens(page(mid, marker))) <= remaining) lo = mid
          else hi = mid - 1
        }
        // Keep the address even after exhausting the payload allowance.
        return page(lo, marker) || recovery
      }
      const pages = [...toolOffer, ...(javaScript?.catalog.tools ?? [])].some((t) => t.name === READ_RESULT)
      /** The first page of a long result in a story. Only a run with JavaScript can lack the tool for the rest. */
      const storyPage = (text: string, callId: string, frame?: string) =>
        !javaScript || pages
          ? storyMcpResultPage(text, callId, frame)
          : toolDataPage(text, { frame, more: () => SHORTENED_SCRIPT }).text || SHORTENED_SCRIPT
      /**
       * This run's scripts and their calls, as the journal has them. Their calls aren't in the
       * transcript. Null: the journal couldn't be read.
       */
      const scriptCalls: Effect.Effect<ReadonlyArray<KeptScriptCall> | null> = javaScript
        ? journal.scripts({ detail: true }).pipe(
            Effect.map((scripts) =>
              scripts
                .filter((s) => s.scope === (receiptScope ?? null))
                .flatMap((s) =>
                  s.calls.map(({ callId, tool, status, args, output }) => ({
                    outerCallId: s.outerCallId,
                    callId,
                    tool,
                    status,
                    args,
                    text: status === "completed" ? (output?.text ?? null) : null
                  }))
                )
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning(`reading what the scripts of run ${rolloutId} did failed (${failureKind(cause)})`).pipe(
                Effect.as(null)
              )
            )
          )
        : Effect.succeed([])
      /** What a script's calls loaded, where its receipt answers for it: read from the journal, as its host does. */
      const recordedScriptLoads = (callId: string) =>
        journal.scripts().pipe(
          Effect.map((scripts) =>
            scriptLoadDetails(
              scripts.find((s) => s.outerCallId === callId && s.scope === (receiptScope ?? null))?.calls ?? []
            )
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(`reading what a script of run ${rolloutId} loaded failed (${failureKind(cause)})`).pipe(
              Effect.as<ReturnType<typeof scriptLoadDetails>>({})
            )
          )
        )
      // A receipt-only Resume uses the same quota as an executed result.
      const receiptDetails = async (text: string, callId: string, paged: boolean) => {
        if (!workshopData && !paged) return null
        const body = toolDataParts(text)
        if (!workshopData)
          return text.length <= TOOL_RESULT_CHARS
            ? null
            : {
                sentText: storyPage(
                  body.text,
                  nameOfCall(agent.state.messages, callId, servingModel(activeTarget)),
                  body.frame
                )
              }
        const resultRef = newResultRef(rolloutId)
        const recovery = resultRecovery(resultRef)
        const page = (limit: number) => toolDataPage(body.text, { limit, frame: body.frame, more: () => recovery }).text
        const sentText = await fitResult(
          text.length <= TOOL_RESULT_CHARS ? text : page(TOOL_RESULT_CHARS) || recovery,
          recovery,
          page
        )
        return sentText === text ? { resultRef } : { resultRef, sentText }
      }
      // The engine itself produces unknown-tool, schema and thrown-execution errors,
      // bypassing both the registered executor and its before/after hooks. Quote these
      // at completion, before the engine constructs its durable result message.
      const quoteRuntimeFailure = (result: AgentToolResult<unknown>, isError: boolean) => {
        if (!workshopData || !isError || deliveredContent.has(result.content)) return
        const text = result.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
        // Fixed refusals with syntax-constrained identifiers contain no retrieved prose.
        const resultRef = newResultRef(rolloutId)
        if (text === BAD_ARGS || /^Tool [a-zA-Z0-9_-]{1,150} not found(\. Do all work through run_js\.)?$/.test(text)) {
          result.details = { ...(result.details as object | null), resultRef }
          return
        }
        const full = toolData(text)
        const recovery = resultRecovery(resultRef)
        const sent =
          full.length > TOOL_RESULT_CHARS ? toolDataPage(text, { more: () => recovery }).text || recovery : full
        result.content = [{ type: "text", text: full }]
        result.details = {
          ...(result.details as object | null),
          resultRef,
          ...(sent !== full ? { sentText: sent } : {})
        }
        deliveredContent.add(result.content)
      }
      const inputFor = (answerIds: string[]) =>
        run.reader.PendingWorkshopInputs({
          userId: request.userId,
          chatId: request.chatId,
          versionId: working.versionId,
          answerIds
        })
      const clarify = (call: string, question: Omit<Clarification, "id">): Effect.Effect<ToolOutput> =>
        Effect.gen(function* () {
          const turn = agent.state.messages.findLast((m) => m.role === "assistant")
          if (!turn || turn.role !== "assistant") return { text: "Question unavailable.", isError: true }
          const previous = questionOf(turn, call)
          if (previous && (yield* inputFor([previous])).some((row) => row.id === previous))
            return { text: "The user answered. See their message after the tool results." }
          const prompt = { ...question, id: uuidv7() }
          // Keep the token on the original turn shared by the engine and its transcript.
          // It never becomes a tool argument or a provider call id.
          rememberQuestion(turn, call, prompt.id)
          if (!(yield* Effect.promise(() => flush())))
            return { text: "The question could not be saved.", isError: true }
          yield* waitForAnswer(request.userId, working.versionId, prompt, (value) => {
            if (value) clarifications.set(call, value)
            else clarifications.delete(call)
            showSteps(false)
          })
          return { text: "The user answered. See their message after the tool results." }
        }).pipe(Effect.orElseSucceed(() => ({ text: "Could not check the saved answer.", isError: true })))
      const baseContext = (toolCallId: string, parent?: string) => ({
        ...(workshopData
          ? {
              formatResult: (text: string, frame?: string) => {
                const formatted = toolData(text, frame)
                cache.set(`tool-data:${toolCallId}`, formatted)
                return formatted
              }
            }
          : {}),
        cache,
        commandSession,
        ...(run.onDisplayChanged ? { onDisplayChanged: run.onDisplayChanged } : {}),
        ...(run.onChanged ? { onChanged: run.onChanged } : {}),
        userId: request.userId,
        chatId: request.chatId,
        forkId: request.forkId ?? null,
        slotId: working.slotId,
        versionId: working.versionId,
        rolloutId,
        toolCallId,
        ...(receiptScope ? { scopedCallId: scopedCallId(toolCallId) } : {}),
        ...(parent === undefined ? {} : { parentCallId: parent }),
        ...(run.workingBudget !== undefined ? { workingBudget: run.workingBudget } : {}),
        transcript: () => agent.state.messages,
        leafSlotId: generation.leafSlotId as import("@dreamspan/shared/chat.ts").SlotId | null,
        viewers: generation.viewers,
        speaker: generation.speaker ?? null,
        ...(run.stageRun?.role === "stage"
          ? { stageId: run.stageRun.stage.stageId }
          : run.historyStage
            ? { stageId: run.historyStage }
            : {}),
        ...(generation.noteAgent === undefined ? {} : { noteAgent: generation.noteAgent }),
        ...(request.storyAt === undefined ? {} : { storyAt: request.storyAt }),
        offer: {
          kind: run.kind ?? "",
          tools: javaScript ? [...toolOffer, javaScript.tool] : toolOffer,
          loaded: loadedSet(agent.state.messages, loadable),
          cardSkills: run.cardSkills ?? []
        },
        reader: scopedReader,
        ...(execution.portraitSources.list()[0] ? { portraits: execution.portraitSources.list()[0]! } : {}),
        ...(run.media ? { media: run.media } : {}),
        ...(run.subagent?.onProgress ? { reportProgress: run.subagent.onProgress } : {}),
        ...(run.subagent?.workspace ? { workspace: run.subagent.workspace } : {}),
        // A subagent's tools start none of their own (spec/SUBAGENTS.md §6.1).
        ...(run.subagent
          ? {}
          : {
              subagentHost: {
                input,
                run: scopedRun,
                offered: frozen,
                children,
                wireTools: offer.tools,
                scriptCalls,
                ...(parent === undefined ? {} : { invocation: () => invocations.get(toolCallId) }),
                show: (row: SubagentRow | null) => {
                  if (row) children.set(toolCallId, row)
                  else children.delete(toolCallId)
                  showSteps(false)
                },
                wait: (prompt: ApprovalPrompt | null) => waitingChanged(toolCallId, prompt),
                // Only a run that can go on after its model ended a turn waits for reports (§3.2).
                ...(background
                  ? {
                      join: (id: string) => mailbox.join(id),
                      replaying: !Deferred.isDoneUnsafe(dangled),
                      background: (
                        callId: string,
                        child: Effect.Effect<AgentMessage | null, never, import("effect").Scope.Scope>
                      ) => {
                        mailbox.start(callId)
                        runFork(
                          child.pipe(
                            Effect.scoped,
                            Effect.flatMap((message) => Effect.sync(() => message && mailbox.post(message))),
                            Effect.ensuring(Effect.sync(() => mailbox.end(callId))),
                            Effect.forkIn(runScope)
                          )
                        )
                      },
                      note: (handle: string, message: AgentMessage) => mailbox.note(handle, message),
                      dangled: Deferred.await(dangled)
                    }
                  : {})
              }
            }),
        progress: (text: string | null) => {
          if (text === null) progressOf.delete(toolCallId)
          else progressOf.set(toolCallId, text)
          showProgress()
        },
        vision: seesImages(),
        countTokens: (text: string) =>
          run.reader.CountRolloutContext({
            model: JSON.stringify(activeModel),
            request: JSON.stringify(generation.request),
            transcript: "[]",
            tools: "[]",
            text
          }),
        ...(model.context ? { window: model.context } : {}),
        // Tools never reach what only the user may do: grants and approvals.
        writer: scopedToolWriter
      })
      // What the library tools may look at (librarySight.ts): a class's question shows on the call's step.
      const context = (toolCallId: string, parent?: string) => {
        if (parent !== undefined) insideOf.set(toolCallId, parent)
        const base = baseContext(toolCallId, parent)
        return run.sight ? { ...base, sight: run.sight(base, (prompt) => waitingChanged(toolCallId, prompt)) } : base
      }
      /** Calls waiting for the user, with what each will do: shown in their steps. */
      const clarifications = new Map<string, Clarification>()
      const waiting = new Map<string, ApprovalPrompt>()
      /** The subagents `agent` calls started, as they run: shown in their calls' steps. */
      const children = new Map<string, SubagentRow>()
      /** How far running calls say they got, shown in their rows (spec/MCP.md §7.3). */
      const progressOf = new Map<string, string>()
      /** Nested calls, by the transcript's call each is made inside: they have no steps of their own. */
      const insideOf = new Map<string, string>()
      /** Calls something irreversible was done inside: a refusal's redo keeps them. */
      const irreversibleInside = new Set<string>()
      const insideMark = (callId: string) => (irreversibleInside.has(callId) ? { irreversible: true } : null)
      /** What a step's call shows live: its own, else the newest of the calls made inside it. */
      const liveOf = <A>(
        values: ReadonlyMap<string, A>,
        stepId: string,
        first: (value: A) => boolean = () => false
      ) => {
        const own = values.get(stepId)
        if (own !== undefined || insideOf.size === 0) return own
        const inside = [...values].flatMap(([id, value]) => (insideOf.get(id) === stepId ? [value] : []))
        return inside.find(first) ?? inside.at(-1)
      }
      // A server may report progress many times a second: the row follows at most 4 times a second.
      let progressTimer: ReturnType<typeof setTimeout> | null = null
      /** The final steps went out: a late progress update mustn't follow them. */
      let stepsFinal = false
      const showProgress = () => {
        if (progressTimer !== null) return
        progressTimer = setTimeout(() => {
          progressTimer = null
          if (!stepsFinal) showSteps(false)
        }, 250)
      }
      const waitingChanged = (toolCallId: string, prompt: ApprovalPrompt | null) => {
        if (prompt) waiting.set(toolCallId, prompt)
        else waiting.delete(toolCallId)
        showSteps(false)
      }
      const runOver = () =>
        terminalRefusal() ??
        (run.subagent?.stopping?.() ? "This run is stopping, so nothing more was done." : undefined)
      const executor = makeToolExecutor({
        userId: request.userId,
        rolloutId,
        reader: run.reader,
        writer,
        tools: runTools,
        offered: javaScript?.catalog.tools ?? toolOffer,
        ...(run.permit ? { permit: run.permit } : {}),
        admits,
        quotesAll: workshopData,
        allowsOutside: run.allowsOutside === true,
        scoped: scopedCallId,
        context,
        cache,
        snapshots: generation.agentToolState,
        chatStateMutex: run.chatStateMutex,
        onWaiting: waitingChanged,
        claim: (id) => claimCall(callIds, id),
        over: runOver,
        authorize: run.subagent?.authorize,
        // A script's calls are compared with its journal as they are issued. This is the rest: a
        // direct call with the scripts' actions, and a script's with the direct ones.
        ...(guards
          ? {
              repeated: ({ tool, id, args, nested }) =>
                nested
                  ? Effect.sync(() =>
                      !secretsKnown
                        ? REPEAT_UNCHECKED
                        : uncertain.has(tool.id, takenArgs(tool.id, args), recordedDigest)
                          ? REPEATED_ACTION
                          : !leftOpenRead || uncertain.unchecked(tool.id)
                            ? REPEAT_UNCHECKED
                            : undefined
                    )
                  : readSecrets.pipe(
                      Effect.flatMap((known) => {
                        if (known) {
                          madeUnread.delete(id)
                          return Effect.map(
                            journal.uncertain(tool.id, recordedArgs(tool.id, takenArgs(tool.id, args))),
                            (found) => (found === null ? undefined : REPEATED_ACTION)
                          )
                        }
                        // The journal has its calls without their secrets: one that may still have one
                        // in it would look like another action. Only one of the same tool can be it.
                        madeUnread.add(id)
                        return Effect.map(journal.uncertainTool(tool.id), (found) =>
                          found === null ? undefined : REPEAT_UNCHECKED
                        )
                      }),
                      // A shipped chat-state change is one write with its receipt, so none is in doubt.
                      Effect.catchCause(() =>
                        Effect.succeed(scriptRecovery(tool) === "receipted" ? undefined : REPEAT_UNCHECKED)
                      )
                    )
            }
          : {}),
        irreversible: (parent) => {
          refusalAttemptIndex = 0
          if (parent !== undefined) irreversibleInside.add(parent)
        },
        onState: run.onState,
        onLibraryChanged: run.onLibraryChanged
      })
      let resuming = false
      const receipts = new Map<string, { readonly text: string; readonly isError: boolean }>()
      /**
       * Remembers a direct action that may have happened though its result can't say so, and marks
       * the result with it, so a script is refused the same one, also after a Resume.
       */
      const uncertainMark = async (
        tool: RolloutTool<never>,
        id: string,
        args: unknown,
        ended: {
          /** Absent: it was cut off, or its tool failed without one. */
          readonly own?: ToolOutput
          readonly state?: ReturnType<typeof callState>
          /** Made before a stop, so it may have run then, whatever became of it now. */
          readonly again?: boolean
        }
      ) => {
        const { own, state, again } = ended
        // A stage's steps can be kept by a later run of the turn whose stages do have scripts.
        if (!(guards || receiptScope) || !mayAct(tool)) return null
        const open = state?.refused
          ? state.refused.uncertain === true
          : own
            ? // Any other tool's own error is its answer. A server's may only say that the app stopped waiting.
              own.isError === true && tool.mcp !== undefined && (await runPromise(executor.mcpUncertain(id)))
            : // A chat-state change is one write with its receipt: without a result it wasn't made.
              (state?.dispatched === true || again === true) && tool.effect !== "chat_state"
        if (!guards) return open ? { uncertain: openAction(tool.id) } : null
        const action = { toolCallId: scopedCallId(id), tool: tool.id, args: takenArgs(tool.id, args) }
        if (!open) {
          uncertain.settle(action)
          return null
        }
        // The digest is stored, so it is never taken of arguments that may still have a secret.
        const digest =
          (await runPromise(readSecrets)) && !madeUnread.has(id)
            ? recordedDigest(action.tool, action.args)
            : uncheckedAction(action.tool)
        uncertain.add(action, digest)
        return { uncertain: digest }
      }
      // In Only the work tools aren't here at all: only scripts call them.
      const directTools = (scriptTool ? [...tools, scriptTool] : tools).filter(
        (tool) => directRefusal(offer, tool.id) === undefined
      )
      const sessionTools: Array<SessionTool> = directTools.map((tool) => ({
        independent: isIndependent(tool),
        name: tool.id,
        label: tool.label,
        description: tool.description,
        // A script's code is checked against the frozen definition exactly, never coerced.
        parameters: dispatch || awaited.has(tool.id) || tool === scriptTool ? Type.Any() : tool.parameters,
        executionMode: "sequential",
        execute: async (toolCallId, rawParams, signal) => {
          const call =
            dispatch || tool.validateArguments
              ? agent.state.messages
                  .flatMap((m) =>
                    m.role === "assistant" ? m.content.filter((p) => p.type === "toolCall" && p.id === toolCallId) : []
                  )
                  .at(-1)
              : undefined
          const script = tool === scriptTool
          const offered = dispatch || script ? definitions.find((t) => t.name === tool.id) : undefined
          const refusal = dispatch && call?.type === "toolCall" ? dispatchRefusal(call) : undefined
          if (dispatch && (!offered || (refusal && refusal !== BAD_ARGS)))
            return { content: [{ type: "text", text: refusal ?? BAD_ARGS }], details: null, isError: true }
          // Dangling calls on resume execute directly, without pi-agent's beforeToolCall hook.
          if (!admits(tool.effect))
            return {
              content: [{ type: "text", text: "This chat does not allow tools with outside effects." }],
              details: null,
              isError: true
            }
          // A deferred tool called before any loading call loaded it loads itself: its result is
          // the load point, so the model has its definition from there on, also when these
          // arguments don't fit. Loading grants nothing, so everything below applies to it exactly
          // as to a tool sent from the start.
          const autoLoad = () => awaited.has(tool.id) && !loadedSet(agent.state.messages, awaited).has(tool.id)
          // A call left without a result comes straight from the transcript, past the provider library.
          let params = resuming && !dispatch && !script ? takenArgs(tool.id, rawParams) : rawParams
          // Without the dispatcher a deferred tool's arguments are checked here, not by pi-agent,
          // so a call the model made without the definition still reaches its load point.
          if (!dispatch && awaited.has(tool.id)) {
            try {
              params = validateToolArguments(
                { name: tool.id, description: tool.description, parameters: tool.parameters as Tool["parameters"] },
                { type: "toolCall", id: toolCallId, name: tool.id, arguments: rawParams as ToolCall["arguments"] }
              )
            } catch (error) {
              return {
                content: [
                  {
                    type: "text",
                    text: `${error instanceof Error ? error.message : BAD_ARGS}${autoLoad() ? `\n\n${selfLoaded(tool.id)}` : ""}`
                  }
                ],
                details: autoLoad() ? { loaded: [tool.id] } : null,
                isError: true
              }
            }
          }
          const dangling = resuming
          const edited = toolCallId === run.resume?.edited
          const validate = () => {
            if (offered && (refusal === BAD_ARGS || !fitsTool(offered, params))) return BAD_ARGS
            // The provider validator clones and coerces direct calls. The transcript still has the original.
            if (tool.validateArguments)
              return call?.type === "toolCall" ? tool.validateArguments(call.arguments) : BAD_ARGS
          }
          const state = callState()
          const attempt = executor.attempt({
            tool,
            id: toolCallId,
            args: params,
            dangling,
            edited,
            ...(dispatch ? { unavailableText: missingTool(tool.id) } : {}),
            ...(dispatch || script || tool.validateArguments ? { validate } : {}),
            ...(workshop && tool.id === "ask_user"
              ? { extra: { clarify: (question: Omit<Clarification, "id">) => clarify(toolCallId, question) } }
              : {}),
            state
          })
          // A stop interrupts the tool; its result says so, and a resume runs the call again.
          const exit = await runPromise(Effect.exit(attempt), { signal }).catch(() => undefined)
          const inside = insideMark(toolCallId)
          if (signal?.aborted || exit === undefined || Exit.isFailure(exit)) {
            // A Resume drops the result of one a stop cut off and decides about it then. The mark is
            // for one from an earlier step, which drops the call too.
            const mark = await uncertainMark(tool, toolCallId, params, {
              state,
              again: dangling && !edited && !signal?.aborted
            })
            return {
              content: [{ type: "text", text: signal?.aborted ? "Stopped." : "The tool failed." }],
              details: signal?.aborted
                ? { ...INTERRUPTED, ...inside, ...mark }
                : mark
                  ? { ...inside, ...mark }
                  : inside,
              isError: true
            }
          }
          // Only the read itself overlaps. Publish and charge results in provider order.
          return async () => {
            const own = exit.value
            // A capability turned Off answers as an unknown tool: that call loads nothing.
            const missing = missingTool(tool.id)
            const open = state.refused?.uncertain === true
            const selfLoads = autoLoad() && own.text !== missing && !(open && own.text.endsWith(missing))
            const raw = selfLoads && own.isError ? { ...own, text: `${own.text}\n\n${selfLoaded(tool.id)}` } : own
            const { result, serverData, quote } = await runPromise(
              executor.settle({ tool, id: toolCallId, own, raw, uncertain: open })
            )
            // Whatever became of the script. Only its host can say what its calls loaded.
            const loads = scriptLoadDetails(script ? (raw.scriptCallLoads ?? []) : [])
            const mark = await uncertainMark(tool, toolCallId, params, { own, state })
            // Keep the complete original in the transcript. Only its model projection is bounded.
            const fullText = serverData ? result.text : budgetResult(result.text)
            const resultRef = workshopData ? newResultRef(rolloutId) : undefined
            const recovery = resultRef ? resultRecovery(resultRef) : "[Result shortened.]"
            const source =
              workshopData && result === raw ? toolDataParts(fullText) : { text: raw.text, frame: raw.frame }
            const page = (limit: number) =>
              toolDataPage(source.text, { limit, frame: source.frame, more: () => recovery }).text
            const quoted = quote || (workshopData && raw.replayed)
            const initial =
              quoted && fullText.length > TOOL_RESULT_CHARS
                ? workshopData
                  ? page(TOOL_RESULT_CHARS) || recovery
                  : storyPage(
                      source.text,
                      nameOfCall(agent.state.messages, toolCallId, servingModel(activeTarget)),
                      source.frame
                    )
                : fullText
            const sentText = await fitResult(
              initial,
              recovery,
              raw.renderPage ?? (quoted ? page : (limit, marker) => fullText.slice(0, limit) + marker)
            )
            // Preserve all images for Resume and project them for each provider request.
            const content = [
              { type: "text" as const, text: fullText },
              ...(result.images ?? []).map((image) => ({ type: "image" as const, ...image }))
            ]
            deliveredContent.add(content)
            return {
              content,
              // What a loading call loaded is part of the transcript: replay derives the loaded set from it.
              details:
                resultRef ||
                sentText !== fullText ||
                selfLoads ||
                inside ||
                mark ||
                loads.scriptLoads ||
                (!script && result.loaded?.length) ||
                result.presentation ||
                result.subagent ||
                result.background
                  ? {
                      ...(resultRef ? { resultRef } : {}),
                      ...(sentText !== fullText ? { sentText } : {}),
                      ...(selfLoads
                        ? { loaded: [tool.id] }
                        : !script && result.loaded?.length && !result.isError
                          ? { loaded: [...result.loaded] }
                          : {}),
                      ...loads,
                      ...inside,
                      ...mark,
                      ...(result.presentation ? { presentation: result.presentation } : {}),
                      // The subagent this call started, kept with its result (never sent to a model).
                      ...(result.subagent ? { subagent: result.subagent } : {}),
                      // Its work goes on and reports later: a resumed run carries it on (§8).
                      ...(result.background && !result.isError ? { background: true } : {})
                    }
                  : null,
              ...(result.isError ? { isError: true } : {})
            }
          }
        }
      }))
      const { tools: agentTools, drain: drainReads } = orderedTools(
        sessionTools,
        () => agent.state.messages,
        (id) => receipts.has(id)
      )

      // Invalid envelopes have no executor. Kept only to return the same refusal as an unknown tool.
      if (dispatch)
        agentTools.push({
          ...dispatcherDefinition,
          parameters: Type.Any(),
          label: CALL_TOOL,
          execute: async () => ({
            content: [{ type: "text", text: missingTool(CALL_TOOL) }],
            details: null,
            isError: true
          })
        })
      if (passTool)
        agentTools.push(
          dispatch
            ? {
                ...passTool,
                parameters: Type.Any(),
                execute: async (id, params, signal) => {
                  const call = agent.state.messages
                    .flatMap((m) =>
                      m.role === "assistant" ? m.content.filter((p) => p.type === "toolCall" && p.id === id) : []
                    )
                    .at(-1)
                  const refusal = call?.type === "toolCall" ? dispatchRefusal(call) : undefined
                  if (refusal || !fitsTool(passTool, params))
                    return {
                      content: [{ type: "text" as const, text: refusal ?? BAD_ARGS }],
                      details: null,
                      isError: true
                    }
                  return passTool.execute(id, params as never, signal)
                }
              }
            : passTool
        )
      if (finishStageTool) agentTools.push(finishStageTool)
      if (finishPrepTool) agentTools.push(finishPrepTool)
      if (finishPostTool) agentTools.push(finishPostTool)
      if (finishSidecarTool) agentTools.push(finishSidecarTool)
      if (sends)
        agentTools.push(
          dispatch
            ? {
                ...sendTool,
                parameters: Type.Any(),
                execute: async (id, params, signal) => {
                  const call = agent.state.messages
                    .flatMap((m) =>
                      m.role === "assistant" ? m.content.filter((p) => p.type === "toolCall" && p.id === id) : []
                    )
                    .at(-1)
                  const refusal = call?.type === "toolCall" ? dispatchRefusal(call) : undefined
                  if (refusal || !fitsTool(sendTool, params))
                    return {
                      content: [{ type: "text" as const, text: refusal ?? BAD_ARGS }],
                      details: null,
                      isError: true
                    }
                  return sendTool.execute(id, params as never, signal)
                }
              }
            : sendTool
        )
      const trackTasks = !run.subagent && frozen.some((t) => t.name === UPDATE_TASKS)
      /** The asks to send so far: counted from the transcript, so a resumed run goes on with the count (§3.3). */
      let nudges = nudgesIn(seed?.slice(historical) ?? [])
      const terminalRefusal = () => {
        if (stageHandoff !== undefined || prepHandoff !== undefined || postDone || sidecarDone)
          return "This stage has already finished."
        if (!several && (sent !== undefined || passed)) return "The reply has already been sent."
      }
      const agent: Agent = new Agent({
        initialState: {
          model: {
            id: model.key,
            name: model.key,
            api: model.api,
            provider: model.kind,
            baseUrl: "",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: model.context ?? 0,
            maxTokens: 0
          } as unknown as Model<Api>,
          thinkingLevel: "off",
          tools: agentTools,
          messages: seed
            ? sendOnly
              ? sendOnlyTranscript(seed)
              : seed.slice()
            : [
                kickoff(),
                ...(cap <= 1
                  ? [
                      {
                        role: "rpApp" as const,
                        content: run.subagent?.writeNow ?? WRITE_NOW,
                        timestamp: Date.now()
                      }
                    ]
                  : [])
              ]
        },
        prepareRequest: async ({ context }, signal) => {
          if (run.subagent?.authorize && !(await runPromise(run.subagent.authorize, { signal }))) {
            failure = new GenerationFailed({ class: "unavailable", message: "Detached work is no longer allowed." })
            throw failure
          }
          // No open call group here, including on the first request after a Resume.
          // The same append goes to the live request, compactor and saved transcript.
          if (workshop && run.kind === "workshop") {
            const due = answersDue(context.messages.slice(historical))
            const inputs = await runPromise(inputFor(due), { signal })
            if (inputs.length && !signal?.aborted) {
              const messages = [...context.messages, ...inputs.map(humanMessage)]
              agent.state.messages = messages.slice()
              context.messages = messages
              if (!(await flush())) throw new Error("Could not save your input.")
              showSteps(false)
            }
          }
          const tools = javaScript
            ? countedOffer(offer, context.messages)
            : declaredTools(
                countedTools(
                  frozen,
                  deferred,
                  context.messages,
                  dispatch
                    ? (run.offered?.find((t) => t.name === CALL_TOOL) ?? {
                        ...dispatcherDefinition,
                        label: "Called a loaded tool",
                        effect: "read"
                      })
                    : null
                ),
                [
                  sends ? sendTool : undefined,
                  passTool,
                  finishStageTool && !frozen.some((t) => t.name === finishStageTool.name) ? finishStageTool : undefined,
                  finishPostTool,
                  finishSidecarTool
                ]
              )
          // A workshop's summaries keep its run within the room for the reply (workshopCompactor.ts),
          // and a persistent story stage's keep its own.
          if (story) {
            if (countedRequest !== generation.request)
              context.messages = validatedStageTranscript(context.messages, undefined)
            const reply = generation.request.samplers.max_tokens
            const stageCompactor = run.persistentStage && execution.runCompactors.get("workshop")
            let changed = false
            // After a failure it's only tried again once the steps no longer fit beside the whole reply.
            if (run.persistentStage && stageCompactor && (!summaryFailed || replyRoom !== undefined)) {
              try {
                const compacted = await runPromise(
                  stageCompactor.compact({
                    ...(continuation ? { continuation } : {}),
                    reader: run.reader,
                    providers,
                    request,
                    rolloutId,
                    model: activeModel,
                    prefix: countedRequest,
                    recentPrefix: run.recentPrefix,
                    messages: context.messages,
                    tools,
                    reserve: reply,
                    window: windowFor(activeModel, reply),
                    stage: { ...run.persistentStage, noteInputs: generation.noteInputs },
                    stagePrefix: countedRequest === generation.request ? stagePrefix : undefined,
                    leafSlotId: generation.leafSlotId as import("@dreamspan/shared/chat.ts").SlotId | null
                  }),
                  { signal }
                )
                if (compacted.length !== context.messages.length) {
                  context.messages = [...compacted]
                  agent.state.messages = [...compacted]
                  changed = true
                  summaryFailed = false
                  // The summary is saved before anything is sent that rests on it.
                  if (!(await flush()))
                    throw new GenerationFailed({
                      class: "server",
                      message: `"${run.persistentStage.stageName}" couldn't save its summary. Try again.`
                    })
                }
              } catch (error) {
                // Unsaved, it can't go on. Otherwise nothing was shortened, and the request still
                // goes out as it is where it fits, below.
                if (changed || signal?.aborted) {
                  if (error instanceof GenerationFailed) failure = error
                  throw error
                }
                summaryFailed = true
                if (!(error instanceof GenerationFailed && error.class === "budget"))
                  request.onNotice?.(`"${run.persistentStage.stageName}" couldn't shorten its earlier steps.`)
              }
            }
            try {
              replyRoom = await runPromise(
                replyRoomFor({
                  reader: run.reader,
                  model: activeModel,
                  request: countedRequest,
                  messages: context.messages,
                  tools,
                  // The carried text goes out with the next request (`streamFn`).
                  continuation
                }),
                { signal }
              )
            } catch (error) {
              if (error instanceof GenerationFailed)
                failure =
                  stageRun?.role === "stage"
                    ? new GenerationFailed({
                        class: error.class,
                        message: `Stage "${stageRun.stage.stageName}": ${error.message}`
                      })
                    : error
              throw failure ?? error
            }
            return changed ? { context: { ...context, messages: agent.state.messages.slice() } } : undefined
          }
          const compactor = execution.runCompactors.get("workshop")
          if (!compactor) throw new Error("Workshop summaries are unavailable.")
          try {
            // Count the live text as fixed overhead only. Revalidate it after
            // compaction, which may take a long time or involve another model.
            const instructions = projectSources ? await runPromise(projectSources, { signal }) : null
            countedInstructions = instructions
            // Freeze one view per request. Measure the same reminder that will be restored
            // after compaction, including on Resume before any carried assistant text.
            const state = trackTasks
              ? foldState(
                  await runPromise(
                    run.reader.StateEventsAt({
                      userId: request.userId,
                      chatId: request.chatId,
                      forkId: request.forkId ?? null,
                      slotId: working.slotId,
                      reply: working.versionId
                    }),
                    { signal }
                  )
                )
              : undefined
            if (state) cache.set(UPDATE_TASKS, taskSnapshot(state.workshopTasks ?? []))
            const taskTail =
              state?.workshopTasks === undefined
                ? undefined
                : (history: ReadonlyArray<AgentMessage>) =>
                    taskListMessage(state, history, generation.request, compactionScopeForModel(activeModel))
            const beforeCompaction = requests
            const compacted = await runPromise(
              compactor.compact({
                ...(taskTail ? { taskTail } : {}),
                ...(continuation ? { continuation } : {}),
                ...(instructions ? { instructions } : {}),
                reader: run.reader,
                providers,
                request,
                rolloutId,
                model: activeModel,
                prefix: generation.request,
                recentPrefix: run.recentPrefix,
                messages: context.messages,
                tools,
                reserve: generation.request.samplers.max_tokens,
                leafSlotId: generation.leafSlotId as import("@dreamspan/shared/chat.ts").SlotId | null,
                // A subagent's summary requests count toward its request cap, leaving this
                // request and its report's, and its limits are checked before each (§6.2).
                ...(run.subagent
                  ? {
                      beforeSummary: () =>
                        Effect.promise(async () => {
                          if (requests + 2 >= cap) return false
                          if (run.subagent?.beforeSummary && !(await run.subagent.beforeSummary(signal))) return false
                          requests++
                          return true
                        })
                    }
                  : {})
              }),
              { signal }
            )
            // The final summary itself can exhaust the child's budget.
            if (
              requests > beforeCompaction &&
              run.subagent?.beforeSummary &&
              !(await run.subagent.beforeSummary(signal))
            )
              throw new Error("Subagent budget exhausted.")
            const tasks = taskTail?.(compacted)
            if (tasks || JSON.stringify(compacted) !== JSON.stringify(context.messages)) {
              const next = tasks ? [...compacted, tasks] : [...compacted]
              agent.state.messages = next
              if (!(await flush())) throw new Error("The summary could not be saved.")
              run.onState?.()
              return { context: { ...context, messages: [...next] } }
            }
          } catch (error) {
            failure =
              error instanceof GenerationFailed
                ? error
                : new GenerationFailed({
                    class: "server",
                    message: "The workshop couldn't save its summary. Resume to try again."
                  })
            throw error
          }
        },
        convertToLlm: async (messages) => {
          if (!messages.some((m) => m.role === "rpUser"))
            return projection.convert(messages, compactionScopeForModel(activeModel))
          const hydrated: Array<AgentMessage> = []
          for (const message of messages) {
            if (message.role !== "rpUser") {
              hydrated.push(message)
              continue
            }
            const resolved = await runPromise(
              input.resolveImages({ ...generation.request, prefill: null, messages: [message.message] })
            )
            if (model.api === "openai-completions") {
              const user = resolved.messages[0]!
              const images = (user.images ?? []).flatMap((image) =>
                image.data && image.mimeType
                  ? [{ type: "image" as const, data: image.data, mimeType: image.mimeType }]
                  : []
              )
              hydrated.push({
                role: "user",
                content: images.length ? [{ type: "text", text: user.content }, ...images] : user.content,
                timestamp: message.timestamp,
                ...(user.name ? { name: user.name } : {})
              } as AgentMessage)
            } else hydrated.push(providerRequest(resolved, model).context.messages[0]!)
          }
          return projection.convert(hydrated, compactionScopeForModel(activeModel))
        },
        streamFn,
        toolExecution: "sequential",
        beforeToolCall: async ({ assistantMessage, toolCall }) => {
          const indirect = directRefusal(offer, toolCall.name)
          if (indirect) return { block: true, reason: indirect }
          const blocked = workshop && questionBatchRefusal(assistantMessage, toolCall)
          if (blocked) return { block: true, reason: blocked }
          const refusal = dispatchRefusal(toolCall)
          if (refusal && (!dispatch || refusal !== BAD_ARGS || toolCall.name === SEND_MESSAGE))
            return { block: true, reason: refusal }
          const tool = tools.find((entry) => entry.id === toolCall.name)
          if (tool && !admits(tool.effect))
            return { block: true, reason: "This chat does not allow tools with outside effects." }
          if (requests >= cap) return { block: true, reason: "The last model request of this reply can't use tools." }
          if (workshop && toolCall.name === SEND_MESSAGE && (mailbox.waitingFor > 0 || mailbox.hasMail))
            return { block: true, reason: "Wait for your subagents to report before sending the reply." }
          const terminal = terminalRefusal()
          if (terminal) return { block: true, reason: terminal }
          // A process kill after an effect commits must leave its call ID durable,
          // so recovery can replay the receipt instead of sampling a duplicate call.
          const saved = await flush()
          if (!saved) return { block: true, reason: "The tool call could not be saved. Go on without it." }
          // An irreversible non-send tool call advances the fork point and resets the per-point retry budget.
          if (toolCall.name !== SEND_MESSAGE && isIrreversibleTool(toolCall.name, runTools)) refusalAttemptIndex = 0
          return undefined
        },
        // One message a turn (DESIGN §7.2): a sent message, or a pass, ends the loop. Under
        // `send_message` alone, a turn ending in plain text is nudged to send it
        // (spec/REPLY-CONTRACT.md §3.3), at most SEND_NUDGES times a run. Then the
        // reply fails (§3.4). A failed or stopped turn is never nudged: it fails or stops the reply.
        finishTurn: ({ message }, signal) => {
          // A held outgoing send triggered a Mikuswarm refusal redo: finish this turn so siblings settle, then fork.
          if (pendingRedo !== null) return { action: "end" }
          // The cap's request is the last, whatever it asked for; a stop ends the loop here.
          if (
            sent !== undefined ||
            passed ||
            stageHandoff !== undefined ||
            prepHandoff !== undefined ||
            postDone ||
            sidecarDone ||
            requests >= cap ||
            signal?.aborted
          )
            return { action: "end" }
          const plain = !message.content.some((p) => p.type === "toolCall")
          const failed = message.stopReason === "error" || message.stopReason === "aborted"
          if (workshop && plain && !failed && (mailbox.waitingFor > 0 || mailbox.hasMail)) return { action: "end" }
          if (plain && !failed && sendOnly) {
            if (body.text) emit({ restart: true })
            // The cap's "write now" takes precedence, even over running out: its answer is the reply (§3.5).
            if (requests >= cap - 1) return { action: "continue" }
            if (nudges >= SEND_NUDGES) {
              // Every plain turn of the reply: one before each nudge, this one, and those Resume cut.
              exhausted = contractFailure(
                nudges + 1 + cutAnswersIn(agent.state.messages.slice(historical)),
                lastUnsent([...agent.state.messages.slice(historical), message])
              )
              return { action: "end" }
            }
            pendingNudge = ++nudges
            return { action: "continue" }
          }
          return undefined
        },
        // The last request is made without tools, after the app's "write now".
        prepareNextTurnWithContext: async (_context, signal) => {
          // A subagent's limits are checked first: at one, it stops before anything is sent.
          const limitNote = run.subagent?.beforeNextRequest ? await run.subagent.beforeNextRequest(signal) : undefined
          // Stopped at one: its request is never sent, so its mail stays where its sender learns of it.
          if (run.subagent?.stopping?.()) return undefined
          // What arrived meanwhile (reports, progress, the parent's messages) goes in first (§3.2, §4).
          commandSession.deliver()
          const mail = mailbox.drain()
          const withMail = (messages: Array<AgentMessage>) =>
            mail.length + messages.length === 0 ? undefined : { messages: [...mail, ...messages] }
          if (requests === cap - 1) {
            pendingNudge = undefined
            const capNote =
              stageRun?.role === "stage"
                ? `Finish the "${stageRun.stage.stageName}" stage now and call ${FINISH_STAGE}.`
                : splitPhase?.kind === "prep"
                  ? `Finish preparation now and call ${FINISH_PREP}.`
                  : splitPhase?.kind === "post"
                    ? `Finish syncing notes now and call ${FINISH_POST}.`
                    : splitPhase?.kind === "sidecar"
                      ? `Finish sidecar work now and call ${FINISH_SIDECAR}.`
                      : (run.subagent?.writeNow ?? WRITE_NOW)
            return withMail([{ role: "rpApp", content: capNote, timestamp: Date.now() }])
          }
          if (pendingNudge === undefined)
            return withMail(
              limitNote === undefined ? [] : [{ role: "rpApp", content: limitNote, timestamp: Date.now() }]
            )
          const nudge = pendingNudge
          pendingNudge = undefined
          return withMail([{ role: "rpApp", content: nudgeText, nudge, timestamp: Date.now() }])
        }
      })

      // The transcript is the agent's whole state, flushed in order after each turn and at the
      // end. A failed write is logged, never fatal.
      let flushing: Promise<void> = Promise.resolve()
      // Whether the loop reached its own end; a scope closed before that was stopped (the user's
      // Stop interrupts the run, and the finalizer aborts the agent).
      let settled = false
      let stopped = false
      /** How the run ended, for its contract record: the transcript alone can't tell a stop. */
      const runEnd = (messages: ReadonlyArray<AgentMessage>) => {
        const last = messages.findLast((m) => m.role === "assistant")
        return {
          exhausted: exhausted !== undefined,
          stopped: stopped || (last?.role === "assistant" && last.stopReason === "aborted"),
          failed: failure !== undefined || (last?.role === "assistant" && last.stopReason === "error"),
          capped: requests >= cap
        }
      }
      /**
       * `final`: the run ended, so a story reply under the send tool records how it met the
       * contract, for the per-model metrics (spec/REPLY-CONTRACT.md §3.6).
       */
      const markFinalWriteIfPlain = (ownMessages: ReadonlyArray<AgentMessage>): Array<AgentMessage> => {
        if (stageRun?.role !== "reply") return [...ownMessages]
        const tagged = ownMessages.slice()
        const lastIdx = tagged.findLastIndex((m) => m.role === "assistant")
        if (lastIdx >= 0) {
          const last = tagged[lastIdx]!
          if (last.role === "assistant" && !last.content.some((p) => p.type === "toolCall")) {
            tagged[lastIdx] = { ...last, splitPhase: "write" } as AgentMessage
          }
        }
        return tagged
      }
      const combineMessages = (ownMessages: ReadonlyArray<AgentMessage>): Array<AgentMessage> => {
        if (stageRun) {
          if (stageRun.role === "stage" && (stageRun.background || stageRun.deferTranscriptSave)) {
            return [...ownMessages]
          }
          const tagged = markFinalWriteIfPlain(ownMessages)
          const taggedOwn = stageRun.role === "reply" && sendOnly ? tagged : withoutRunRequests(tagged)
          const boundary = stageBoundaryMessage({
            stageId: stageRun.stage.stageId,
            stageName: stageRun.stage.stageName,
            kind: stageRun.stage.stageKind
          })
          return [...(stageRun.priorMessages ?? []), boundary, ...taggedOwn]
        }
        return splitPhase?.kind === "post"
          ? [
              ...splitPhase.priorMessages,
              { role: "rpSplitPhase", phase: "post", timestamp: Date.now() } as unknown as AgentMessage,
              ...ownMessages.filter((m) => m.role !== "rpRequest")
            ]
          : splitPhase?.kind === "write" && splitPhase.priorMessages.length > 0
            ? [
                ...splitPhase.priorMessages,
                { role: "rpSplitPhase", phase: "write", timestamp: Date.now() } as unknown as AgentMessage,
                ...ownMessages.filter((m) => m.role !== "rpRequest")
              ]
            : [...ownMessages]
      }
      // A failed delivery write can be followed by an agent_end, partial or finalizer save.
      // Every snapshot that persists the append must settle the same inputs atomically.
      const deliveries = (messages: ReadonlyArray<AgentMessage>) => {
        if (!workshop) return {}
        const deliveredInputs = messages
          .slice(historical)
          .flatMap((m) => (m.role === "rpApp" && m.humanInput ? [m.humanInput.id] : []))
        return deliveredInputs.length ? { deliveredInputs } : {}
      }
      const flush = (final = false) => {
        if (stageRun?.role === "stage" && stageRun.deferTranscriptSave) {
          const saved = stageRun.saveTranscript?.(agent.state.messages.slice()) ?? Promise.resolve(true)
          flushing = saved.then(() => undefined)
          return saved
        }
        const ownMessages = agent.state.messages.slice()
        const messages = combineMessages(ownMessages)
        const record =
          final && sendOnly && (input.purpose ?? "generation") === "generation"
            ? contractAttempts(messages, [])
            : undefined
        const outcome = record ? runOutcome(record, runEnd(messages)) : undefined
        const saving = flushing.then(() =>
          runPromise(
            writer
              .SaveRolloutTranscript({
                userId: request.userId,
                rolloutId,
                transcript: JSON.stringify(messages),
                ...deliveries(messages),
                steps: countSteps(messages),
                ...(final && workshop
                  ? {
                      detachedEvents: messages.some(
                        (m) => detachedLaunch(m) || (m.role === "rpApp" && m.detachedReport)
                      )
                    }
                  : {}),
                ...(record && outcome ? { contract: { outcome, nudges: record.nudges } } : {})
              })
              .pipe(
                Effect.as(true),
                Effect.catchCause((cause) =>
                  Effect.logWarning(`saving rollout ${rolloutId}'s transcript failed`, cause).pipe(Effect.as(false))
                )
              )
          )
        )
        flushing = saving.then(() => undefined)
        return saving
      }
      /** The turn being streamed, saved after the turns before it, as a stop would leave it. */
      const savePartial = (turn: AssistantMessage) => {
        const partial = [
          ...agent.state.messages,
          { ...turn, stopReason: "aborted" as const, errorMessage: "The app stopped while this turn was written." }
        ]
        if (stageRun?.role === "stage" && stageRun.deferTranscriptSave) {
          void stageRun.saveTranscript?.(partial)
          return
        }
        const messages = combineMessages(partial)
        flushing = flushing.then(() =>
          runPromise(
            writer
              .SaveRolloutTranscript({
                userId: request.userId,
                rolloutId,
                transcript: JSON.stringify(messages),
                ...deliveries(messages),
                steps: countSteps(agent.state.messages)
              })
              .pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning(`saving rollout ${rolloutId}'s turn so far failed`, cause)
                )
              )
          )
        )
      }
      const shown = new Map<string, string>()
      let latestSteps: ReadonlyArray<RolloutStep> = []
      let lastOwnSteps: ReadonlyArray<RolloutStep> = []
      const showSteps = (final: boolean, partial?: AssistantMessage, showLastPlain = false) => {
        if (final) stepsFinal = true
        const posted = several
          ? agent.state.messages
              .slice(historical)
              .flatMap((m) =>
                m.role === "toolResult" &&
                m.toolName === SEND_MESSAGE &&
                !m.isError &&
                (m.details as { versionId?: string } | null)?.versionId
                  ? [(m.details as { versionId: typeof request.versionId }).versionId]
                  : m.role === "rpPosted"
                    ? [m.versionId as typeof request.versionId]
                    : []
              )
          : []
        for (const id of [...new Set([...posted, working.versionId])]) {
          // A call waiting for the user shows as waiting, with what it asks.
          const waits = id === working.versionId ? waitingFor : 0
          const transcript = partial ? [...agent.state.messages, partial] : agent.state.messages
          const placed = placedSteps(
            transcript,
            definitions,
            final,
            workshop || several ? id : undefined,
            showLastPlain ||
              waits > 0 ||
              partial !== undefined ||
              (workshop && (mailbox.hasMail || mailbox.waitingFor > 0))
          )
          const blocks = workshop ? workshopBlocks(transcript, definitions, false, id, placed) : undefined
          const stageTag = stageRun
            ? {
                id: stageRun.stage.stageId,
                name: stageRun.stage.stageName,
                kind: stageRun.stage.stageKind,
                position: (stageRun.role === "reply"
                  ? "reply"
                  : stageRun.background
                    ? "background"
                    : stageRun.stage.phase === "post"
                      ? "downstream"
                      : "upstream") as "upstream" | "reply" | "downstream" | "background"
              }
            : undefined
          const ownSteps = placed.map(({ step }) => {
            const clarification =
              step.kind === "tool" && step.status === "running" ? clarifications.get(step.id) : undefined
            if (clarification && step.kind === "tool") return { ...step, status: "waiting" as const, clarification }
            const approval = step.kind === "tool" ? liveOf(waiting, step.id) : undefined
            const child =
              step.kind === "tool" ? liveOf(children, step.id, (row) => row.status === "waiting") : undefined
            const progress = step.kind === "tool" && step.status === "running" ? liveOf(progressOf, step.id) : undefined
            const withChild = child && step.kind === "tool" ? { ...step, subagent: child } : step
            const named = step.kind === "tool" && step.status === "running" ? knownStepTitle(cache, step.id) : undefined
            const titled = named !== undefined && withChild.kind === "tool" ? { ...withChild, title: named } : withChild
            const shown = progress !== undefined && titled.kind === "tool" ? { ...titled, progress } : titled
            const enriched =
              approval && shown.kind === "tool"
                ? { ...shown, ...approval.presentation, status: "waiting" as const, approval }
                : shown
            return stageTag ? { ...enriched, stage: stageTag } : enriched
          })
          const latestOwnSteps: ReadonlyArray<RolloutStep> = ownSteps
          const steps =
            stageRun && !(stageRun.role === "stage" && (stageRun.background || stageRun.deferTranscriptSave))
              ? [...(stageRun.priorSteps ?? []), ...ownSteps]
              : splitPhase?.kind === "post" || splitPhase?.kind === "write"
                ? [...splitPhase.priorSteps, ...ownSteps]
                : ownSteps
          if (id === working.versionId) {
            latestSteps = steps
            lastOwnSteps = latestOwnSteps
          }
          if (
            (stageRun?.role === "stage" && (stageRun.background || stageRun.deferTranscriptSave)) ||
            splitPhase?.kind === "sidecar"
          ) {
            const json = JSON.stringify([ownSteps, partial !== undefined])
            if (json === shown.get(id)) continue
            shown.set(id, json)
            if (stageRun?.role === "stage") stageRun.onSteps?.(ownSteps)
            else if (splitPhase?.kind === "sidecar") splitPhase.onSteps?.(ownSteps)
            continue
          }
          const stages = stageRun?.liveStages?.(ownSteps)
          // The working message says how many background subagents the run waits for (§3.2).
          const json = JSON.stringify([steps, stages, waits, blocks, partial !== undefined])
          if (json === shown.get(id)) continue
          shown.set(id, json)
          emit({
            steps,
            ...(stages === undefined ? {} : { stages }),
            ...(blocks === undefined ? {} : { blocks, ...(partial ? { blockBoundary: true } : {}) }),
            ...(several ? { versionId: id } : {}),
            ...(waits > 0 ? { waitingFor: waits } : {})
          })
        }
      }
      agent.subscribe((event) => {
        if (event.type === "tool_execution_end") {
          // The engine answers a tool it doesn't have by itself. Said the same way for every name.
          const indirect = directRefusal(offer, event.toolName)
          if (indirect) (event.result as AgentToolResult<unknown>).content = [{ type: "text", text: indirect }]
          quoteRuntimeFailure(event.result, event.isError)
        }
        if (event.type === "turn_end" || event.type === "agent_end")
          void flush(event.type === "agent_end").then(() =>
            showSteps(event.type === "agent_end" && (!background || (mailbox.waitingFor === 0 && !mailbox.hasMail)))
          )
        if (event.type === "message_end" || event.type === "tool_execution_end" || event.type === "turn_end")
          showSteps(false)
      })

      if (javaScript) {
        // Acquired before the finalizer below, so the last script has ended before it's released.
        const actors = Option.getOrUndefined(yield* Effect.serviceOption(ScratchActors))
        // The workshop's assistant, whose own “Allow always” counts for the library.
        const position = run.sight?.(baseContext("scratch"), () => undefined).position
        const card = position
          ? yield* position.pipe(
              Effect.map((at) => at.card),
              Effect.orElseSucceed(() => null)
            )
          : null
        const lostScratch =
          seed &&
          scratchAfter(seed, {
            own: run.subagent ? forkStart(seed) : 0,
            receiptStart,
            restarted: run.resume?.restarted === true
          })
        const acquired = actors
          ? yield* actors
              .acquire({
                permit: access,
                scope: receiptScope ?? null,
                tools: runTools.filter((t) => callable.has(t.id)),
                card,
                // Every script the model can see may have kept something that this run hasn't.
                ...(lostScratch ? { after: lostScratch } : {}),
                onReset: journal.scratchReset
              })
              .pipe(Effect.option)
          : Option.none()
        if (Option.isNone(acquired))
          return yield* Queue.fail(
            queue,
            new GenerationFailed({
              class: "unavailable",
              message: actors
                ? "Another run of this reply still has its scripts open. Try again."
                : "JavaScript couldn't be set up for this reply."
            })
          )
        scratch = acquired.value
      }
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (!settled) stopped = true
          if (progressTimer !== null) clearTimeout(progressTimer)
          progressTimer = null
          // A message sent after this is refused, so its sender knows it never arrived (§4).
          mailbox.close()
          agent.abort()
          await agent.waitForIdle()
          await drainReads()
          await flush(true)
        })
      )
      // A resumed run first runs the calls it had made without results (receipts make a
      // chat-state call already written answer as it did), then goes on as the loop would.
      // A terminal send may have been flushed before the process died, while the version's
      // completion was not. Restore it through the ordinary output pipeline without a new turn.
      if (sends && seed && !several) {
        const delivered = new Set(
          seed
            .slice(historical)
            .flatMap((m) =>
              m.role === "toolResult" && m.toolName === SEND_MESSAGE && !m.isError ? [m.toolCallId] : []
            )
        )
        for (const message of seed.slice(historical)) {
          if (message.role !== "assistant") continue
          for (const part of message.content)
            if (
              part.type === "toolCall" &&
              part.name === SEND_MESSAGE &&
              !(workshop && questionBatchRefusal(message, part)) &&
              delivered.has(part.id) &&
              typeof part.arguments.message === "string"
            )
              send(part.arguments.message)
        }
        // A pass saved before the process died is the reply's ending too.
        if (
          sent === undefined &&
          passTool &&
          seed.slice(historical).some((m) => m.role === "toolResult" && m.toolName === NO_REPLY && !m.isError)
        )
          pass()
      }
      // Background work this run started that hadn't reported when it stopped carries on with it
      // (spec/SUBAGENTS.md §8): each such call's tool picks it up, and its report arrives as before.
      // First, so a dangling message to one of them reaches the run that carries it on.
      if (seed) {
        const own = seed.slice(historical)
        const reported = new Set(
          own.flatMap((m) =>
            m.role === "rpApp" && !m.detachedReport && (m as { report?: { callId: string } }).report
              ? [(m as { report: { callId: string } }).report.callId]
              : []
          )
        )
        for (const message of own) {
          if (
            message.role !== "toolResult" ||
            message.isError ||
            (message.details as { background?: unknown } | null)?.background !== true ||
            directRefusal(offer, message.toolName) !== undefined ||
            reported.has(message.toolCallId)
          )
            continue
          const tool = tools.find((t) => t.id === message.toolName)
          const call = own
            .flatMap((m) =>
              m.role === "assistant"
                ? m.content.filter((p) => p.type === "toolCall" && p.id === message.toolCallId)
                : []
            )
            .at(-1)
          if (tool?.resumeBackground && call?.type === "toolCall")
            yield* tool.resumeBackground(context(message.toolCallId), call.arguments as never)
        }
        // The same for what its scripts started, also in one the stop cut off: nothing of it is made
        // again. One whose answer was lost counts too, if its subagent was in fact started.
        const outer = new Set(
          own.flatMap((m) =>
            m.role === "assistant" ? m.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) : []
          )
        )
        if (background && outer.size > 0)
          for (const call of (yield* scriptCalls) ?? []) {
            if (!outer.has(call.outerCallId) || reported.has(call.callId)) continue
            if (call.status !== "completed" && call.status !== "unknown") continue
            const tool = runTools.find((t) => t.id === call.tool)
            if (tool?.resumeBackground)
              // Undefined where the journal had no room for them: the tool must not take that for none.
              yield* tool.resumeBackground(context(call.callId, call.outerCallId), call.args as never)
          }
      }
      const dangling = sent === undefined && !passed ? danglingCalls(agent.state.messages) : []
      if (dangling.length > 0) {
        resuming = true
        const turn = agent.state.messages.findLast((m) => m.role === "assistant")
        for (const call of dangling) {
          // Not this run's to make directly, so nothing about it is looked up either.
          if (directRefusal(offer, call.name) !== undefined) continue
          // Resolve receipts before scheduling any read peers, even if a replacement
          // now classifies a former write as an independent read.
          const blocked = workshop && turn?.role === "assistant" && questionBatchRefusal(turn, call)
          // A completed write is evidence even after its tool was removed. Reading its
          // receipt never grants permission to execute a new call.
          const receipt =
            blocked || call.name === SEND_MESSAGE || call.name === "ask_user"
              ? null
              : yield* run.reader
                  .RolloutToolReceipt({
                    userId: request.userId,
                    rolloutId,
                    toolCallId: scopedCallId(call.id)
                  })
                  .pipe(
                    Effect.mapError(
                      () =>
                        new GenerationFailed({
                          class: "server",
                          message: "The app couldn't check whether this tool already finished. Resume to try again."
                        })
                    )
                  )
          if (receipt) receipts.set(call.id, receipt)
          // What it did before the stop isn't in the transcript, and the mark its result had went with
          // that result. So a refusal's redo keeps it, however it is answered now.
          if (runTools.find((t) => t.id === call.name)?.[nestedCaller]) irreversibleInside.add(call.id)
        }
        for (const call of dangling) {
          const tool = agentTools.find((t) => t.name === call.name)
          const receipt = receipts.get(call.id) ?? null
          const script = scriptTool !== undefined && call.name === scriptTool.id
          // Kept whole and quoted, so it's paged as it was when it was made.
          const pagedReceipt =
            receipt !== null && !workshopData && (script || frozen.some((t) => t.name === call.name && t.mcp))
          const called = receipt && !script ? tools.find((t) => t.id === call.name) : undefined
          const mark =
            receipt && called
              ? yield* Effect.promise(() =>
                  uncertainMark(called, call.id, call.arguments, { own: { ...receipt, replayed: true } })
                )
              : null
          const blocked = workshop && turn?.role === "assistant" && questionBatchRefusal(turn, call)
          const indirect = directRefusal(offer, call.name)
          const refusal = indirect ?? (blocked || (terminalRefusal() ?? dispatchRefusal(call)))
          // A script's comes back as `run_js` itself would give it again: with the images it chose, where
          // they may still be seen, and otherwise with the reason in its frame.
          const again =
            receipt && script
              ? yield* recoverScriptResult({
                  reader: run.reader,
                  media: run.media,
                  userId: request.userId,
                  rolloutId,
                  scope: receiptScope ?? null,
                  outerCallId: call.id,
                  recorded: receipt,
                  vision: seesImages(),
                  allowed: imageAllowed,
                  resolve: (name) => runTools.find((t) => t.id === name),
                  context: baseContext(call.id)
                })
              : undefined
          const receiptText = again ? toolData(again.text, again.frame) : (receipt?.text ?? "")
          const result = receipt
            ? {
                content: [
                  {
                    type: "text" as const,
                    text: workshopData || pagedReceipt ? receiptText : budgetResult(receiptText)
                  },
                  ...(again?.images ?? []).map((image) => ({ type: "image" as const, ...image }))
                ],
                details: withDetails(
                  yield* Effect.promise(() => receiptDetails(receiptText, call.id, pagedReceipt)),
                  script ? yield* recordedScriptLoads(call.id) : {},
                  mark
                ),
                isError: receipt.isError
              }
            : refusal && (!dispatch || refusal !== BAD_ARGS)
              ? { content: [{ type: "text" as const, text: refusal }], details: null, isError: true }
              : tool
                ? yield* Effect.promise((signal) =>
                    tool.execute(call.id, call.arguments as never, signal).catch((error: unknown) => ({
                      content: [
                        { type: "text" as const, text: error instanceof Error ? error.message : String(error) }
                      ],
                      details: null,
                      isError: true
                    }))
                  )
                : {
                    content: [{ type: "text" as const, text: `There's no tool “${call.name}”.` }],
                    details: null,
                    isError: true
                  }
          if (!receipt) quoteRuntimeFailure(result, result.isError === true)
          agent.state.messages = [
            ...agent.state.messages,
            {
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: result.content,
              details: insideMark(call.id) ? { ...result.details, ...insideMark(call.id) } : result.details,
              isError: result.isError === true,
              timestamp: Date.now()
            }
          ]
        }
        resuming = false
        receipts.clear()
        yield* Effect.promise(() => flush())
      }
      Deferred.doneUnsafe(dangled, Effect.void)
      showSteps(false)
      // A restored ending must publish the same transcript and steps to the workflow as a new one.
      const finishStage = () => {
        if (stageRun?.role === "stage") {
          let handoff: StageHandoffPayload
          const given = stageHandoff ?? returnedHandoff
          if (given !== undefined) {
            handoff = given
          } else {
            const fallbackText = lastUnsent(agent.state.messages).trim()
            const singleTarget =
              stageRun.plannedStage.outboundHandoffs.length === 1 ? stageRun.plannedStage.outboundHandoffs[0]! : null
            handoff = singleTarget && fallbackText ? { briefs: { [singleTarget.to]: fallbackText } } : { briefs: {} }
          }
          stageRun.onDone?.({
            handoff,
            messages: agent.state.messages.slice(),
            steps: lastOwnSteps,
            wireTools: offer.tools
          })
        } else if (stageRun?.role === "reply") {
          stageRun.onDone?.({
            messages: combineMessages(agent.state.messages.slice()),
            steps: latestSteps,
            wireTools: offer.tools
          })
        } else if (splitPhase?.kind === "prep") {
          const handoff: PrepHandoff = prepHandoff ?? { brief: lastUnsent(agent.state.messages) }
          splitPhase.onDone({
            handoff,
            messages: agent.state.messages.slice(),
            steps: latestSteps,
            wireTools: offer.tools
          })
        } else if (splitPhase?.kind === "write") {
          splitPhase.onDone({
            messages: combineMessages(agent.state.messages.slice()),
            steps: latestSteps,
            wireTools: offer.tools
          })
        }
      }
      // The call carried on was the message itself (or the pass).
      if (sent !== undefined || passed) {
        settled = true
        yield* Effect.promise(() => flushing)
        mailbox.close()
        showSteps(true)
        finishStage()
        return yield* Queue.end(queue)
      }
      /** What arrived for the run: into its transcript, before the next request. */
      const deliver = () => {
        commandSession.deliver()
        const mail = mailbox.drain()
        if (mail.length > 0) agent.state.messages = [...agent.state.messages, ...mail]
        return mail.length > 0
      }
      if (workshop && !seed && run.kind === "workshop" && run.detachedScope) {
        for (const message of yield* detachedReports(run.reader, request.userId, rolloutId)) mailbox.post(message)
      }
      if (deliver()) yield* Effect.promise(() => flush())
      // A run stopped while it waited for its subagents' reports (§3.2) waits again first.
      const tail = agent.state.messages.at(-1)
      let ended =
        // A dangling finish_stage can have ended the run while restoring the last exchange.
        stageHandoff !== undefined ||
        tail?.role === "rpPosted" ||
        (tail?.role === "assistant" &&
          !tail.content.some((p) => p.type === "toolCall") &&
          tail.stopReason !== "error" &&
          tail.stopReason !== "aborted")
      while (true) {
        if (!ended) {
          // The tail is the frozen request (or the kept transcript): the loop sends it, with no user turn of its own.
          const started = yield* Effect.tryPromise(() => agent.continue()).pipe(Effect.option)
          settled = true
          if (Option.isNone(started) && !failure)
            failure = new GenerationFailed({ class: "server", message: "The agent couldn't start." })
          if (Option.isNone(started)) return yield* Queue.fail(queue, failure!)
          yield* Effect.promise(() => flushing)
          // Mikuswarm soft-refusal / empty-body / ending check + discard-and-fork redo
          // (spec/REFUSAL-RETRY.md §3.3; Mikuswarm REFUSAL-HANDLING.md §8.4).
          if (!stopped && canAdvanceRefusal()) {
            const lastAssistant = agent.state.messages.findLast((m) => m.role === "assistant") as
              AssistantMessage | undefined
            const lastFailed =
              lastAssistant !== undefined &&
              (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted")
            if (pendingRedo === null && !lastFailed) {
              if (exhausted) {
                const verdict = exhausted.unsent
                  ? yield* Effect.promise(() =>
                      evaluateRefusalText(exhausted!.unsent!, { at: "ending", allowEmpty: true, timeoutMs: 15_000 })
                    )
                  : null
                if (verdict) pendingRedo = verdict
              } else if (passed) {
                const aroundText =
                  lastAssistant?.content
                    .flatMap((p) => (p.type === "text" ? [p.text] : []))
                    .join("\n")
                    .trim() ?? ""
                if (aroundText) {
                  const verdict = yield* Effect.promise(() =>
                    evaluateRefusalText(aroundText, { at: "ending", allowEmpty: true, timeoutMs: 15_000 })
                  )
                  if (verdict) pendingRedo = verdict
                }
              } else if (sent !== undefined) {
                const sendCall = lastAssistant?.content.find(
                  (p): p is ToolCall => p.type === "toolCall" && p.name === SEND_MESSAGE
                )
                const sendCallId = sendCall?.id
                const verdict = yield* Effect.promise(() => evaluateRefusalText(sent!, { timeoutMs: 5_000 }))
                if (verdict) pendingRedo = { ...verdict, ...(sendCallId ? { refusedToolCallId: sendCallId } : {}) }
              } else if (
                lastAssistant &&
                !lastAssistant.content.some((p) => p.type === "toolCall") &&
                !(several && (mailbox.waitingFor > 0 || mailbox.hasMail))
              ) {
                const plainText = lastAssistant.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
                const verdict = yield* Effect.promise(() => evaluateRefusalText(plainText, { timeoutMs: 5_000 }))
                if (verdict) pendingRedo = verdict
              }
            }
            if (pendingRedo !== null && canAdvanceRefusal()) {
              const redo = pendingRedo
              pendingRedo = null
              const { keep, discarded } = findRefusalForkPoint(
                agent.state.messages,
                historical,
                runTools,
                redo.refusedToolCallId
              )
              const discardedSteps = projectDiscardedSteps(discarded, definitions)
              const fromModel = activeModelLabel
              refusalAttemptIndex++
              const nextAttempt = refusalPlan[refusalAttemptIndex]!
              const toModel = yield* Effect.promise(() => switchToRefusalAttempt(nextAttempt))
              const branchMsg = makeRefusalBranchMessage({
                reason: redo.reason,
                method: redo.method,
                ...(redo.probability !== undefined ? { probability: redo.probability } : {}),
                fromModel,
                toModel,
                discardedSteps
              })
              agent.state.messages = [...keep, branchMsg]
              sent = undefined
              passed = false
              exhausted = undefined
              nudges = 0
              pendingNudge = undefined
              failure = undefined
              body.text = false
              emit({ restart: true })
              showSteps(false)
              request.onNotice?.(`Refusal detected (${fromModel}); retrying on ${toModel}…`)
              yield* Effect.promise(() => flush())
              ended = false
              continue
            }
          }
          // The nudges ran out: the reply fails visibly, its stray text kept in its steps (§3.4).
          if (exhausted) return yield* Queue.fail(queue, exhausted)
          const final = agent.state.messages.at(-1)
          if (final?.role === "assistant" && (final.stopReason === "error" || final.stopReason === "aborted")) {
            return yield* Queue.fail(
              queue,
              failure ?? new GenerationFailed({ class: "server", message: final.errorMessage ?? "The reply failed." })
            )
          }
        }
        ended = false
        // A run doesn't end while its background subagents run, nor with a message unread
        // (spec/SUBAGENTS.md §3.2, §4). A sent message or a pass ends it whatever comes.
        // A subagent at its turn cap ends with its report: a message after it stays undelivered,
        // and its parent is told with the report.
        if (
          sent !== undefined ||
          passed ||
          (mailbox.waitingFor === 0 && !mailbox.hasMail) ||
          (run.subagent !== undefined && requests >= cap)
        )
          break
        // Pi skips prepareNextTurnWithContext on the first request of every continue().
        // Check before clearing the partial report or taking the child's unread mail.
        const limitNote = run.subagent?.beforeNextRequest
          ? yield* Effect.promise(run.subagent.beforeNextRequest)
          : undefined
        if (run.subagent?.stopping?.()) return yield* Effect.interrupt
        // The text its model ended with is a message of its own, and the run goes on in a new
        // one; under the other contracts it becomes a step, and the reply is what comes next.
        if (body.text) {
          if (several) {
            const next = yield* Effect.tryPromise(
              () =>
                new Promise<{
                  slotId: typeof request.slotId
                  versionId: typeof request.versionId
                  postedVersionId: typeof request.versionId
                }>((resolve, reject) =>
                  emit({ post: { rolloutId, toolCallId: `posted-${uuidv7()}`, resolve, reject } })
                )
            ).pipe(Effect.option)
            if (Option.isNone(next))
              return yield* Queue.fail(
                queue,
                new GenerationFailed({ class: "server", message: "The server couldn't post the message." })
              )
            working = { slotId: next.value.slotId, versionId: next.value.versionId }
            agent.state.messages = [
              ...agent.state.messages,
              { role: "rpPosted", versionId: next.value.postedVersionId, timestamp: Date.now() }
            ]
            yield* Effect.promise(() => flush())
          } else {
            showSteps(false, undefined, true)
            emit({ restart: true })
          }
          body.text = false
        }
        // Waiting, with no request open: the working message says for how many.
        while (!mailbox.hasMail && mailbox.waitingFor > 0) {
          waitingFor = mailbox.waitingFor
          showSteps(false)
          yield* Effect.promise(() => mailbox.next())
        }
        waitingFor = 0
        if (!deliver()) {
          showSteps(false)
          break
        }
        if (limitNote !== undefined)
          agent.state.messages = [...agent.state.messages, { role: "rpApp", content: limitNote, timestamp: Date.now() }]
        yield* Effect.promise(() => flush())
        showSteps(false)
      }
      settled = true
      mailbox.close()
      yield* Effect.promise(() => flushing)
      showSteps(true)
      finishStage()
      yield* Queue.end(queue)
    })
  )
