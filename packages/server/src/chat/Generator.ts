import type { StageJavaScript } from "../agent/javaScript.ts"
import type { ResumedStage } from "../agent/stageResume.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Effect } from "effect"
import type { ChatId, ForkId, SlotId, VersionBlock, VersionId, VersionStage } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import type { PlannedRefusalAttempt, RefusalChatKind, SoftRefusalConfig } from "@dreamspan/shared/refusalRetry.ts"
import type { ReplySections } from "@dreamspan/shared/replySections.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { Context, Layer, Option, Schema, type Stream } from "effect"

/** Transient authorization inherited by decision calls and tool rounds of this reply. */
export const AutoRequestGuard = Context.Reference<string | null>("rp/chat/AutoRequestGuard", {
  defaultValue: () => null
})

interface RefusalRetryPrior {
  readonly versionId: VersionId
  readonly swipeNumber: number
  readonly model: string
  readonly reason: string
}

interface RefusalRetryState {
  readonly enabled: boolean
  readonly kind: RefusalChatKind
  readonly plan: ReadonlyArray<PlannedRefusalAttempt>
  readonly attemptIndex: number
  readonly prior: ReadonlyArray<RefusalRetryPrior>
  readonly softRefusal: SoftRefusalConfig
  /** Discount-router routes that already refused on earlier attempts of this retry chain. */
  readonly refusedRoutes?: ReadonlyArray<string> | undefined
}

/** A position in a chat to generate at: a new version of `slotId`, on the path through it. */
export interface GenerationRequest {
  readonly userId: UserId
  readonly chatId: ChatId
  readonly slotId: SlotId
  readonly versionId: VersionId
  /**
   * The fork it's generated in, whose choices the context is read with. Absent: the fork
   * through the slot when it's read (the current one if its path holds the slot).
   */
  readonly forkId?: ForkId
  /** "Retry with…": generates with this model instead of the chat's. */
  readonly model?: { readonly connection: ConnectionId; readonly model: ModelId }
  /** Refusal auto-retry plan and running attempt state (spec/REFUSAL-RETRY.md). */
  readonly refusalRetry?: RefusalRetryState
  /** An approved workshop send permits this reply only, without auxiliary provider workflows. */
  readonly autoGuard?: string
  readonly outputBudget?: { remaining: number }
  readonly replyOnly?: boolean
  readonly workshopSwipe?: Effect.Effect<void, GenerationFailed>
  /**
   * A side chat's request (spec/WORKSHOP.md §4): where its story tools read the story, as the
   * browser tab it was sent from showed it. Absent: the story can't be read for this reply.
   */
  readonly storyAt?: import("@dreamspan/shared/chat.ts").StoryAt
  readonly onNotice?: (message: string) => void
  readonly onWaitingCache?: (waiting: boolean) => void
  /** Serving upstream route / group reported by the provider (e.g. UnoRouter supplier group). */
  readonly onUpstream?: (upstream: string) => void
  /** Discount-router route ids (e.g. UnoRouter groups) to exclude for this generation attempt. */
  readonly excludeRoutes?: ReadonlyArray<string> | undefined
  /**
   * Continue: the version starts with this text and reasoning (the version it continues),
   * and what's generated is appended. The generator itself reads what it continues from the
   * version (its source), as the context assembler does.
   */
  readonly initial?: {
    readonly text: string
    readonly reasoning: string
    /** Its reply sections: one left open (a cutoff inside it) is where the text goes on. */
    readonly sections?: ReplySections
  }
  /**
   * An agent reply carried on (spec/AGENTIC.md §4.2): its rollout is made already
   * (`StartResumedVersion`), with the stopped one's frozen snapshot; the run goes on from the
   * kept transcript (pi-agent-core messages), the cut-off text first when there's one.
   */
  readonly resume?: {
    readonly rolloutId: string
    readonly snapshot: string
    readonly transcript: ReadonlyArray<unknown>
    readonly continuation?: string
    /** The call the user gave new arguments (`ResumePlan.edited`). */
    readonly edited?: string
    /** The server had stopped under the run. */
    readonly restarted?: boolean
  }
  /**
   * Partial multi-stage workflow swipe (`rewrite_keep_upstream`, `rerun_stage`, or `rerun_upstream`),
   * or a stopped turn of several stages carried on from where each had got (`resume`):
   * its rollout is already created (`PrepareSplitSwipe`) with kept stages' transcript, sent context,
   * and filtered state events.
   */
  readonly splitSwipe?: {
    readonly mode: "rewrite_keep_upstream" | "rerun_stage" | "rerun_upstream" | "resume"
    readonly targetStageId?: string
    readonly keptStageIds?: ReadonlyArray<string>
    readonly rolloutId: string
    readonly keptMessages: ReadonlyArray<unknown>
    readonly keptTools: ReadonlyArray<unknown>
    readonly keptSteps: ReadonlyArray<RolloutStep>
    /** A sibling's resume must not replay a rejected stage's actions. */
    readonly staleBackground?: ReadonlyArray<string>
    /** Background stages it keeps the finished runs of. */
    readonly keptBackground?: ReadonlyArray<{
      readonly rolloutId: string
      readonly stageId: string
      readonly stageName: string
      readonly messages: ReadonlyArray<unknown>
    }>
    readonly workflow?: {
      readonly key: string
      readonly stages: ReadonlyArray<ResumedStage>
      /** How each stage called its tools, as the source turn saved it (agent/javaScript.ts). */
      readonly javaScript?: StageJavaScript
    }
    readonly backgrounds?: ReadonlyArray<{
      readonly stageId: string
      readonly rolloutId: string
      readonly transcript: ReadonlyArray<AgentMessage>
      /** How it called its tools, as frozen with it. */
      readonly javaScript?: unknown
      /** The server had stopped under it. */
      readonly restarted?: boolean
    }>
    /** `resume`: what each stage that hadn't finished had done, by stage id. */
    readonly unfinished?: Readonly<Record<string, ReadonlyArray<unknown>>>
    /** `resume`: the server had stopped under the turn. */
    readonly restarted?: boolean
  }
}

/**
 * What a generator streams: text as plain strings, the model's reasoning ("thinking") apart
 * from it, kept on the version and sent back only where the preset asks (DESIGN §7.4), and the
 * reply sections.
 */
export type GenerationChunk =
  | string
  | { readonly agentic: true }
  | { readonly several: true }
  /** The replying character passed (`no_reply`, spec/REPLY-CONTRACT.md §3.1): the version is the silent line. */
  | { readonly silent: true }
  /** Finish this message through the ordinary parse/rewrite pipeline before the tool returns. */
  | {
      readonly post: {
        readonly rolloutId: string
        readonly toolCallId: string
        readonly resolve: (next: {
          readonly slotId: SlotId
          readonly versionId: VersionId
          readonly postedVersionId: VersionId
        }) => void
        readonly reject: (error: unknown) => void
      }
    }
  | { readonly thinking: boolean }
  | { readonly thinkingTokens: number }
  | { readonly reasoning: string }
  /**
   * A plain reply's reasoning as the provider sent it (`NativeReasoning` JSON, assembler/
   * reasoningReplay.ts), once it ended: saved with its final text, to send back where the
   * preset asks. Not shown.
   */
  | { readonly native: string }
  /**
   * The reply's leading tagged sections as parsed so far (a reply parser's, replySections.ts),
   * and the text this adds to their panel.
   */
  | { readonly sections: ReplySections; readonly text: string }
  /**
   * The text a reply parser holds back for now (a tag may be starting), where it goes if
   * the reply ends here: a stop, a crash or a failure keeps it. Replaces the last one held.
   */
  | { readonly held: string; readonly into: "body" | "section" }
  /**
   * What streamed so far wasn't the reply: the text, reasoning and sections start over from
   * where the generation began (an agent turn's text that turned out to precede a tool call,
   * spec/AGENTIC.md §2).
   */
  | { readonly restart: true }
  /** An agent reply's steps so far, all of them (spec/AGENTIC.md §5.1). */
  | {
      readonly blocks?: ReadonlyArray<VersionBlock>
      readonly blockBoundary?: boolean
      readonly steps: ReadonlyArray<RolloutStep>
      readonly stages?: ReadonlyArray<VersionStage>
      readonly versionId?: VersionId
      /** Background subagents the run waits for (spec/SUBAGENTS.md §3.2); absent: none. */
      readonly waitingFor?: number
    }

/** Why a generation failed, as its failed version records it (DESIGN §3.1). */
export class GenerationFailed extends Schema.TaggedError<GenerationFailed>()("GenerationFailed", {
  class: Schema.String,
  message: Schema.String,
  /** A context-length error's stated limit and the model it applies to (`VersionError.contextLimit`). */
  contextLimit: Schema.optionalKey(Schema.Struct({ tokens: Schema.Int, modelId: Schema.String })),
  /** An output-limit error's stated limit and the model it applies to (`VersionError.outputLimit`). */
  outputLimit: Schema.optionalKey(Schema.Struct({ tokens: Schema.Int, modelId: Schema.String })),
  /**
   * A reply that was never sent (class `contract`): the text the model wrote instead, for the
   * ending check (spec/REPLY-CONTRACT.md §3.6). Never stored with the version.
   */
  unsent: Schema.optionalKey(Schema.String)
}) {}

export interface GeneratorShape {
  /** Provider-backed generation needs a model; local or plugin generators may not. */
  readonly requiresModel?: boolean

  /** Non-sensitive runtime identity for the production image smoke check. */
  readonly kind?: "provider" | "fake"

  /** The text as it's produced. Interrupting the stream stops the generation. */
  readonly generate: (request: GenerationRequest) => Stream.Stream<GenerationChunk, GenerationFailed>
}

/** The generator, if this server has one. Without one, generating is refused up front. */
export class Generator extends Context.Service<Generator, Option.Option<GeneratorShape>>()("rp/chat/Generator") {
  static readonly none = Layer.succeed(Generator)(Option.none())
}
