import type { RolloutEffectRecord } from "@dreamspan/shared/workshopApi.ts"
import type { ApprovalPrompt, SubagentRow } from "@dreamspan/shared/agent.ts"
// The tools a rollout may offer (spec/AGENTIC.md §4.1): a registered catalog, each tool with
// its effect class (DESIGN §7.3). Tools run on the main thread and reach storage only through
// the reader and writer operations, owner-scoped and causal: nothing at or after the slot
// being generated is visible to them.
import { Type, type TSchema } from "@earendil-works/pi-ai"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect, type Scope } from "effect"
import type { Reader, Writer } from "../db/Database.ts"
import type { SecretScrubber } from "../redacted.ts"
import type { ImageSource } from "../db/imageSource.ts"
import type { LibrarySight } from "./librarySight.ts"

/**
 * `read`: lookups, freely re-run. `chat_state`: state events attached to the generating
 * version, so a swipe reverses them. `external`: the library, settings, plugins, which an RP
 * turn never offers (DESIGN §7.3).
 */
type EffectClass = "read" | "chat_state" | "external" | "library" | "setup" | "outside" | "mcp" | "files"

/** One bound image model exposed to a workflow stage's `generate_image` tool (spec/WORKFLOWS.md §4.1). */
export interface BoundImageModel {
  readonly connection: import("@dreamspan/shared/providers.ts").ConnectionId
  readonly model: import("@dreamspan/shared/providers.ts").ModelId
  readonly modelKey?: string
  readonly label?: string
  readonly note?: string
}

/**
 * The images a script chose that its tool gave without saving them (spec/JAVASCRIPT.md §§4, 7). Kept
 * for giving that script's recorded result again: no list, tool or user reaches them by their id.
 */
interface ScriptImageStore {
  /** Saves one for the run, a subagent's own and not the one that started it, and answers its media id. */
  readonly keep: (rolloutId: string, bytes: Uint8Array) => Effect.Effect<string, Error>
  /**
   * Reads one that the script behind this call chose, however it is kept. Null where it is gone or
   * the user may not see it any more; a failure is one that may be there but couldn't be read.
   */
  readonly read: (
    script: { readonly rolloutId: string; readonly scope: string | null; readonly outerCallId: string },
    mediaId: string,
    maxBytes: number
  ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly mime: string } | null, Error>
}

export interface ToolContext {
  readonly commandSession?: import("./commandSession.ts").CommandSession
  readonly clarify?: (
    question: Omit<import("@dreamspan/shared/agent.ts").Clarification, "id">
  ) => Effect.Effect<ToolOutput>
  readonly userId: UserId
  readonly chatId: ChatId
  readonly forkId: ForkId | null
  readonly slotId: SlotId
  readonly versionId: VersionId
  readonly rolloutId: string
  readonly toolCallId: string
  /**
   * In a workflow stage: this call's id with the stage before it, as the run's receipts, its MCP
   * ledger and its questions keep it, since stages share a run and can reuse a provider's ids.
   */
  readonly scopedCallId?: string
  /** A nested call's: the call in the transcript it is made inside. Absent: `toolCallId` is the transcript's own. */
  readonly parentCallId?: string
  /**
   * A nested call's: why the code that made it can't have it go on, or undefined while it may. A tool
   * asks it right before a question of its own to the user and again once that was allowed, and
   * nowhere else (`askUser` and `sight.gate` do). Once it has answered, the tool does nothing more.
   */
  readonly callerEnded?: () => string | undefined
  /**
   * A nested call's: told when the user declined making a subagent's copy, or withdrew a permission it
   * needs meanwhile. That ends the caller, whatever the tool makes of it. `sight.gate` tells it by
   * itself.
   */
  readonly userDenied?: (reason: "declined" | "revoked") => void
  /** Makes calls of this one's own (`nestedCaller` tools only), through the run's executor. */
  readonly nested?: import("./toolExecutor.ts").NestedCalls
  /** Active workflow's working-context token budget, if set (spec/WORKFLOWS.md §5.2). */
  readonly workingBudget?: number
  /** The current run only, for recovering compacted steps. */
  readonly transcript?: () => ReadonlyArray<import("@earendil-works/pi-agent-core").AgentMessage>
  /** The message before the one being generated: nothing after it is visible. */
  readonly leafSlotId: SlotId | null
  /**
   * A separate context's viewer as its identities: the card, and those it replaced on this fork
   * (`card.swap`; spec/CHARACTER-CONTEXT.md §9.2 C5). The read tools leave out what it wasn't
   * present for; null: nothing left out.
   */
  readonly viewers: ReadonlyArray<string> | null
  /** Own-turn notes follow the speaker even in shared history. */
  readonly speaker?: string | null
  /**
   * The workflow stage the run is, by `stage.id`; absent or "": the reply. The summary tools read
   * its history alone, whatever id a call gives (spec/PERSISTENT-AGENTS.md §7).
   */
  readonly stageId?: string
  /** The workflow stage running (spec/NOTE-AUDIENCES.md); absent, notes for chosen agents aren't there. */
  readonly noteAgent?: string
  readonly reader: Reader["Service"]
  /** The run's model accepts images. */
  readonly vision?: boolean
  /**
   * Counts text in the run's model's own tokens (paged library reads, spec/WORKSHOP-CARDS.md
   * §4.3). Absent outside an agent run: callers estimate at four characters a token.
   */
  readonly countTokens?: (text: string) => Effect.Effect<number, unknown>
  /** The run's model's context window, where it reports one. */
  readonly window?: number
  /** The writer, without what only the user may do: grants and approvals (`toolWriter`). */
  readonly writer: ToolWriter
  /** Reads a card portrait from a path the agent can read (agent/portraits.ts); absent: none can be set. */
  readonly portraits?: import("./portraits.ts").PortraitSource
  /** Rollout media & image-generation host (spec/IMAGE-MODELS-AND-SIDECAR.md); absent outside story/agent runs. */
  readonly media?: {
    readonly dataDir: string
    readonly defaultImageModel?: {
      readonly connection: import("@dreamspan/shared/providers.ts").ConnectionId
      readonly model: import("@dreamspan/shared/providers.ts").ModelId
    } | null
    /** Bound image models from a workflow stage's tool slots (strictly confines `generate_image` when non-empty). */
    readonly availableImageModels?: ReadonlyArray<BoundImageModel>
    readonly generateImage?: (input: {
      readonly connectionId: import("@dreamspan/shared/providers.ts").ConnectionId
      readonly modelId: import("@dreamspan/shared/providers.ts").ModelId
      readonly request: Omit<import("../providers/imageGen.ts").ImageGenRequest, "modelKey">
    }) => Effect.Effect<
      import("../providers/imageGen.ts").ImageGenResult,
      import("../providers/errors.ts").ProviderError | import("@dreamspan/shared/errors.ts").ServerError
    >
    readonly saveRolloutImage: (
      bytes: Uint8Array,
      fallbackMime?: string,
      generation?: import("../db/ops.ts").ImageGenerationMeta,
      opts?: { readonly hint?: string; readonly toolCallId?: string; readonly workspaceRoot?: string }
    ) => Effect.Effect<
      {
        readonly mediaId: string
        readonly mime: string
        readonly width: number | null
        readonly height: number | null
        readonly filePath?: string
        readonly fileEffects?: ReadonlyArray<RolloutEffectRecord>
      },
      Error
    >
    readonly readOwnedMedia: (
      mediaId: string,
      opts?: { readonly maxBytes?: number }
    ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly mime: string }, Error>
    /**
     * The story maps' heavy work, in the format workers: a picture of a map, already without what its
     * viewer may not see, and a measurement on one. Absent where the server has no format workers.
     */
    readonly boards?: {
      readonly render: (
        board: import("@dreamspan/shared/board.ts").Board,
        options: { readonly size: number; readonly grid: boolean }
      ) => Effect.Effect<import("../importer/ops.ts").BoardImageResult, Error>
      readonly query: import("../importer/Formats.ts").Formats["Service"]["queryBoard"]
    }
    /** For `run_js` alone: the images its scripts' recorded results are given again with (javascript/recordedResult.ts). */
    readonly scriptImages: ScriptImageStore
  }
  /** Values a tool works out once per rollout (the path, the summaries), by key. */
  readonly cache: Map<string, unknown>
  /**
   * What the library tools may look at (spec/WORKSHOP-CARDS.md §2): what's in view, and a class's
   * question for the rest. Absent outside a workshop run: nothing is gated.
   */
  readonly sight?: LibrarySight
  /** A one-call approval, checked again in the change's transaction. */
  readonly approvalDigest?: string
  /** New workshop results only; receipt producers use this before saving their final text. */
  readonly formatResult?: (text: string, frame?: string) => string
  readonly onDisplayChanged?: () => void
  readonly onChanged?: (chatId: ChatId) => void
  /**
   * A side chat's request: where its story tools read the story (spec/WORKSHOP.md §4), as the
   * browser tab the request came from showed it. Absent: nothing says where, so they don't read.
   */
  /** Workshop replay consults the live catalog without freezing metadata into model definitions. */
  readonly storyReadOf?: (id: string) => WorkshopStoryRead | undefined
  readonly storyAt?: import("@dreamspan/shared/chat.ts").StoryAt
  /**
   * The run's frozen offer and what of it is loaded at this call (spec/TOOL-LOADING.md), for the
   * loading tools. Absent outside an agent run.
   */
  readonly offer?: {
    readonly kind: string
    readonly tools: ReadonlyArray<FrozenTool>
    readonly loaded: ReadonlySet<string>
    /** The offered skills, registered or card-carried, frozen with the run. */
    readonly cardSkills: ReadonlyArray<import("./toolLoading.ts").Skill>
  }
  /** The run a subagent would be a child of (spec/SUBAGENTS.md); absent in a subagent's own run. */
  readonly subagentHost?: SubagentHost
  /**
   * Shows how far the call got in its step's row while it runs (spec/MCP.md §7.3); null clears
   * it. Live only: never stored, never sent to the model.
   */
  readonly progress?: (text: string | null) => void
  /** A subagent's own run: shows a one-line status in its row (`report_progress`, spec/SUBAGENTS.md §4). */
  readonly reportProgress?: (text: string) => void
  /**
   * A subagent's working folder (spec/SUBAGENTS.md §3.3), a path under /files: where its file
   * tools and commands start (`start`), and, for an isolated copy, the folder its file tools stay
   * inside (`root`). The file tools check both with the no-follow walk; commands see the same
   * Files as the reply's, only starting elsewhere.
   */
  readonly workspace?: { readonly start: string; readonly root?: string }
}

/** Where a new run starts, for a tool's `offerFor`: reads at the run's position only. */
export interface OfferContext {
  /** A real reply uses current settings even when its history ends earlier. Absent for previews. */
  readonly replySlotId?: SlotId
  readonly reader: Reader["Service"]
  readonly userId: UserId
  readonly chatId: ChatId
  readonly forkId: ForkId | null
  readonly leafSlotId: SlotId | null
  /** The run's reply contract: `several` lets it go on after its subagents report (spec/SUBAGENTS.md §3.2). */
  readonly contract?: string
  /** The chat's kind, and the registries in effect: which subagent types it offers (§10). */
  readonly kind?: string
  readonly execution?: import("../execution.ts").ExecutionRegistry["Service"]
  /** Workflow stage's resolved `subagentModelSlot` picks (`"<connectionId> <modelId>"` or `"same"`). */
  readonly subagentModelPicks?: ReadonlyArray<string>
  /** Workflow stage's bound image models from `image_model` tool-slot items. */
  readonly availableImageModels?: ReadonlyArray<BoundImageModel>
  /** The ids of all the tools considered for the run (`offeredFor` gives them). */
  readonly tools?: ReadonlySet<string>
}

/** The tools a new run offers, each as its `offerFor` makes it for this chat (absent: as registered). */
export const offeredFor = (tools: ReadonlyArray<RolloutTool<never>>, context: OfferContext) => {
  const at: OfferContext = { ...context, tools: new Set(tools.map((tool) => tool.id)) }
  return Effect.forEach(tools, (tool) => (tool.offerFor ? tool.offerFor(at) : Effect.succeed(tool))).pipe(
    Effect.map((offered) => offered.flatMap((tool) => (tool ? [tool] : [])))
  )
}

/** What the `agent` tool needs of the run whose call starts a subagent (agent/subagents.ts). */
interface SubagentHost {
  readonly children: ReadonlyMap<string, SubagentRow>
  readonly join?: (callId: string) => Effect.Effect<void>
  readonly replaying?: boolean
  readonly input: import("./session.ts").AgentStrategyInput
  readonly run: import("./session.ts").AgentRun
  /** The definitions the run was offered, as frozen: a child never gets more. */
  readonly offered: ReadonlyArray<FrozenTool>
  /**
   * The tool definitions the run's requests send, exactly as sent: a fork subagent (spec/SUBAGENTS.md
   * §2.3) sends the same, so its request starts with the run's cached prefix.
   */
  readonly wireTools: ReadonlyArray<import("@earendil-works/pi-ai").Tool>
  /** Shows the child in the call's step as it runs; null takes it out. */
  readonly show: (row: SubagentRow | null) => void
  /** Shows the call waiting for the user's answer (a subagent that couldn't be resumed); null: no longer. */
  readonly wait: (prompt: import("@dreamspan/shared/agent.ts").ApprovalPrompt | null) => void
  /**
   * Runs a subagent in the background (spec/SUBAGENTS.md §3.2), in the run's own scope: the run
   * doesn't end before it does, and what it returns reaches the run's model at its next request
   * boundary as an app message. Absent where the run can't wait for one (a contract other than
   * `several`).
   */
  readonly background?: (
    callId: string,
    child: Effect.Effect<import("@earendil-works/pi-agent-core").AgentMessage | null, never, Scope.Scope>
  ) => void
  /** A background subagent's progress note, delivered with the run's next request (§4). */
  readonly note?: (handle: string, message: import("@earendil-works/pi-agent-core").AgentMessage) => void
  /**
   * Resolves once a resumed run has run its dangling calls (at once when it has none): a
   * background subagent it carries on sends nothing before, so a dangling message to it is in its
   * mailbox for its first request (§8).
   */
  readonly dangled?: Effect.Effect<void>
  /**
   * The memory of the script this call is made in, while the call runs: a run the call waits for
   * goes before other scripts (javascript/admission.ts). Undefined for the model's own calls.
   */
  readonly invocation?: () => import("./javascript/runtime.ts").JavaScriptInvocation | undefined
  /**
   * What the scripts this run kept did, from their journal: their calls aren't in its transcript.
   * In order, each with the model's call its script was. Null: the journal couldn't be read.
   */
  readonly scriptCalls?: Effect.Effect<ReadonlyArray<KeptScriptCall> | null>
}

/** A script's call as its journal has it. `text`: what it answered, where it completed. */
export interface KeptScriptCall {
  readonly outerCallId: string
  readonly callId: string
  readonly tool: string
  readonly status: string
  /** Undefined where they were too large to keep. */
  readonly args: unknown
  readonly text: string | null
}

/** What the app knows of a result's image besides its bytes. */
export interface ToolImageInfo {
  /** Where it is saved, for the tools that take a `media_id`. */
  readonly mediaId?: string
  readonly width?: number
  readonly height?: number
  /** The file it was read from. Host-only: never given to a script or a model (`imageSourceCheck`). */
  readonly source?: ImageSource
}

/** Where a run stands, for `imageSourceCheck`: reads only, and nothing it may have cached. */
export type ImageSourceContext = Pick<
  ToolContext,
  "reader" | "userId" | "chatId" | "forkId" | "slotId" | "leafSlotId" | "workspace"
>

/** Arguments that read on from a page, given over those of the call that returned it. */
export type NextArguments = Readonly<Record<string, string | number>>

/** What a tool returns to the model: text, or a failure the model can correct. */
export interface ToolOutput {
  /**
   * The same result as plain JSON, for scripts (spec/JAVASCRIPT.md §4; agent/javascript/results.ts):
   * never sent to a model, stored or parsed back out of `text`, and holding nothing a call of the
   * tool wouldn't show. Its shape is the tool's `returns`. A replayed receipt has none.
   */
  readonly data?: unknown
  /** The result had structured data that couldn't be passed on whole, so none of it is. */
  readonly dataOmitted?: import("./structuredData.ts").DataOmission
  /** A limit of the tool's own left something out; `plain.next` asks for the rest where it can be. */
  readonly truncated?: true
  /** What is known of each of `images`, by index; apart from them, since the session sends those as they are. */
  readonly imageInfo?: ReadonlyArray<ToolImageInfo>
  /**
   * For scripts, `text` as it was before its producer paged and quoted it, where the app couldn't
   * take the quote off again: a page followed by its More line, several steps, a story excerpt. `next`: the
   * arguments that read on, over the same call's. Never sent to a model or stored.
   */
  readonly plain?: { readonly text: string; readonly next?: NextArguments }
  /** App-owned assertion from a result builder, never inferred from returned text. */
  readonly dataOnly?: true
  /** Re-page the original result so shortening preserves its continuation. */
  readonly renderPage?: (limit: number) => string
  /** Mechanical metadata prepared by a structured result builder. */
  readonly frame?: string
  /** Already committed bytes: do not reformat on replay. */
  readonly replayed?: true
  /** Display metadata only, kept in the transcript but never sent to a model. */
  readonly presentation?: NonNullable<ApprovalPrompt["presentation"]>
  /** Non-atomic tools may record their already-applied changes with their result. */
  readonly effects?: ReadonlyArray<RolloutEffectRecord>
  readonly text: string
  readonly isError?: boolean
  /** Deferred tools this call loaded (spec/TOOL-LOADING.md): stored as the result's `details.loaded`. */
  readonly loaded?: ReadonlyArray<string>
  /**
   * A `run_js` result's, however its script ended: what its own calls loaded, from the script
   * journal. The run makes the outer result's load point of it (`scriptLoadDetails`), and only for a
   * `nestedCaller` tool. Any other tool's is ignored.
   */
  readonly scriptCallLoads?: ReadonlyArray<{
    readonly tool: string
    readonly status: string
    readonly loads: ReadonlyArray<string>
  }>
  /** Images for a model that accepts them, after the text (an MCP server's, spec/MCP.md §9). */
  readonly images?: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>
  /** The subagent an `agent` call started: kept with the result as `details.subagent`, never sent. */
  readonly subagent?: SubagentRow
  /**
   * The call started work that reports later (a background subagent, spec/SUBAGENTS.md §3.2):
   * stored as `details.background`, so a resumed run carries it on (`resumeBackground`).
   */
  readonly background?: true
}

export type WorkshopStoryRead = "positioned" | "conversation" | "library" | "account" | "refused"

/** Host-only opt-in. Plugin descriptors and frozen model offers cannot supply symbol keys. */
export const parallelRead = Symbol("parallelRead")
/** Host-only, as `parallelRead`: the tool is given `ToolContext.nested`. No nested call can reach it. */
export const nestedCaller = Symbol("nestedCaller")
/** Host-only, as `parallelRead`: the tool gives images from files, each with its `source`. */
export const imageSourceCheck = Symbol("imageSourceCheck")

export interface RolloutTool<A = never> {
  /** Independent, repeatable, no metered work or dependency on sibling results.
   * Snapshot and permit run serially. The body must not ask for approval. */
  readonly [parallelRead]?: boolean
  readonly [nestedCaller]?: boolean
  /**
   * Whether this run may still open the file an image of this tool came from, and it is the same one:
   * asked of storage and the disk as they are now. Fails where that can't be told. An image of a tool
   * that has this, without a source, is never shown by a script.
   */
  readonly [imageSourceCheck]?: (context: ImageSourceContext, source: ImageSource) => Effect.Effect<boolean, unknown>
  /** Shipped implementation, used only by the authenticated editable-copy catalog. */
  readonly source?: string
  /** Declares how a workshop tool reads story facts; deliberately not sent to the model. */
  readonly storyRead?: WorkshopStoryRead
  /** Kinds that must resolve this name through kindTools, including a disabled variant. */
  readonly kindOverrides?: ReadonlyArray<string>
  /** The name the model sees. */
  readonly id: string
  /** Short and user-facing, for the step's row: "Searched the chat". */
  readonly label: string
  /** User-facing, the chat settings' tools list: what it lets the model do, as a checkbox label. */
  readonly explanation?: string
  readonly capability?: string
  /** Additional grants that must be on to offer this tool. The tool checks them when it runs. */
  readonly requiredCapabilities?: ReadonlyArray<string>
  /**
   * The library classes this tool asks for what's outside view (spec/WORKSHOP-CARDS.md §2.2),
   * through `ToolContext.sight`: shown in the capability chip wherever the tool is offered. They
   * never take the tool out of the offer, since what's in view is read with it whatever they say.
   */
  readonly gatedBy?: ReadonlyArray<string>
  /**
   * A capability that applies to this call only, from its arguments and the run's offer: the
   * permit then decides as for a tool with that capability (`load_skill` for a card's own skill).
   */
  readonly capabilityFor?: (context: ToolContext, args: A) => string | undefined
  /**
   * What exactly this call would let in, as a digest, where "Allow in this workshop" must mean
   * that content and nothing else (a card's own skill, as written now). The answer is then
   * remembered for this digest only: changed content asks again. Absent: the capability's standing.
   */
  readonly approvalTarget?: (context: ToolContext, args: A) => string | undefined
  /** Argument used as the plain step title, frozen with setup-tool metadata. */
  readonly titleField?: string
  readonly effect: EffectClass
  /** Mandatory consent, or a separately validated reversible rollback. Off still refuses. */
  readonly approval?: "always" | "rollback"
  /**
   * These arguments always ask, whatever the capability's mode, and only this one call can be
   * allowed (no "Allow in this workshop"): a commit of a server plugin's working copy.
   */
  readonly alwaysAsk?: (args: A) => boolean
  /** As `alwaysAsk`, where telling needs a read: what the arguments would change, say. */
  readonly mustAsk?: (context: ToolContext, args: A) => Effect.Effect<boolean, unknown>
  readonly adminOnly?: true
  /** A tool of an MCP server (spec/MCP.md §4.2): which, frozen with the offer. */
  readonly mcp?: McpToolRef
  /**
   * Takes what the tool keeps secret (its server's key, headers and sign-in) out of a text that is
   * recorded outside its own calls, as they are now. A script's arguments and logs go through it.
   * It fails when they can't be read: then what to take out isn't known, and nothing is recorded.
   */
  readonly secrets?: (userId: UserId) => Effect.Effect<SecretScrubber, unknown>
  /** False: never one of a story's reply tools (This chat's Tools list leaves it out), only a planner's. */
  readonly replyTool?: false
  /**
   * Its calls start subagents on the chat's subagent models (the story helper, spec/SUBAGENTS.md
   * §9): This chat's Tools list says where it may send, and the subagent model chip shows while
   * it's allowed.
   */
  readonly subagents?: true
  /** Model-facing, with its usage guidance: when to call it and when not to. */
  readonly description: string
  readonly parameters: TSchema
  /**
   * The shape of `ToolOutput.data`, in the notation of a script's help: "{total:number}". Not part
   * of the definition a model is sent. Absent: the tool gives text alone, or an MCP server's data.
   */
  readonly returns?: string
  /** Additional checks on the original arguments, before asking for approval or running the tool. */
  readonly validateArguments?: (args: unknown) => string | undefined
  /**
   * A definition that depends on the chat where a new run starts (the `agent` tool's model list,
   * spec/SUBAGENTS.md §5.1): what this run offers in its place, frozen with the run like any
   * definition; null leaves the tool out of this run. Absent: the tool as registered. Resume and
   * step edits offer the frozen definition, never this again.
   */
  readonly offerFor?: (context: OfferContext) => Effect.Effect<RolloutTool<never> | null>
  /**
   * A call of this tool whose work went on in the background (`ToolOutput.background`) and hadn't
   * reported when its run stopped: the resumed run carries it on (spec/SUBAGENTS.md §8).
   * `args` is undefined for a script's call whose arguments its journal had no room for.
   */
  readonly resumeBackground?: (ctx: ToolContext, args: A | undefined) => Effect.Effect<void>
  /** The step's one-line title from its arguments: “lighthouse”. */
  readonly summarize?: (args: A) => string
  /** The step's title once the call has found what its arguments name by id; undefined before. */
  readonly stepTitle?: (context: ToolContext) => string | undefined
  /** Optional state frozen before a result is returned; shared keys prepare once per run.
   * The generator persists it in the existing snapshot and the session restores it on Resume/step edit.
   * undefined means this tool needs no frozen state for this view. */
  readonly snapshot?: {
    readonly key: string
    /** The state, or (Resume, step edit, replay) what `freeze` kept of it, made ready for this run. */
    readonly prepare: (context: ToolContext, frozen: unknown) => Effect.Effect<unknown, unknown>
    /** What the snapshot stores of a prepared state (absent: the state itself). */
    readonly freeze?: (state: unknown) => unknown
  }
  /**
   * What the call will do, for its approval (spec/WORKSHOP.md §3.4), worked out by the server from
   * the real arguments and the items they name: the target's own name, an edit's fields before
   * and after. Absent: the arguments as they are. `storyAt`: the call reads or changes the story
   * at the request's position, so only a tab still showing it may allow it.
   */
  readonly describe?: (
    context: ToolContext,
    args: A
  ) => Effect.Effect<
    Pick<
      ApprovalPrompt,
      "title" | "rows" | "changes" | "storyAt" | "storyScope" | "plugin" | "presentation" | "rerun" | "once"
    >,
    unknown
  >
  readonly execute: (context: ToolContext, args: A) => Effect.Effect<ToolOutput>
}

const stepTitleKey = (toolCallId: string) => `step:title:${toolCallId}`
/** Lets a call's open step and its library questions ask what its tool names (`stepTitle`). */
export const keepStepTitle = (tool: Pick<RolloutTool<never>, "stepTitle">, context: ToolContext) => {
  const key = stepTitleKey(context.toolCallId)
  if (!tool.stepTitle || context.cache.has(key)) return
  let last: string | undefined
  // A call checked again knows no name for a moment: the one found before stands.
  context.cache.set(key, () => (last = tool.stepTitle!(context) ?? last))
}
export const knownStepTitle = (cache: ToolContext["cache"], toolCallId: string) =>
  (cache.get(stepTitleKey(toolCallId)) as (() => string | undefined) | undefined)?.()

/**
 * Prepare registered projections before StartRollout freezes its snapshot: `state` for this
 * run, `frozen` (each hook's `freeze` of it) for the snapshot.
 */
export const prepareToolSnapshots = (tools: ReadonlyArray<RolloutTool<never>>, context: ToolContext) =>
  Effect.gen(function* () {
    const state: Record<string, unknown> = {}
    const frozen: Record<string, unknown> = {}
    const seen = new Set<string>()
    for (const tool of tools) {
      const hook = tool.snapshot
      if (!hook || seen.has(hook.key)) continue
      seen.add(hook.key)
      const value = yield* hook.prepare(context, undefined)
      if (value === undefined) continue
      state[hook.key] = value
      const kept = hook.freeze ? hook.freeze(value) : value
      if (kept !== undefined) frozen[hook.key] = kept
    }
    return { state, frozen }
  })

/**
 * Operations only the user may run (spec/WORKSHOP.md §3.2: the agent can't give itself
 * anything): what the assistant may do, and answers to its requests.
 */
export const USER_ONLY_WRITES = [
  "SetPluginPins",
  "CompletePluginUndo",
  "SetWorkshopGrant",
  "WriteInstructionTrust",
  "ClearCapabilityGrants",
  "SubmitWorkshopInput",
  "DismissWorkshopInput",
  "AnswerToolApproval",
  "RequestToolApproval",
  "SettleToolApproval",
  "RemoveLibraryGrant",
  "SetNoteAudience",
  "ChangeBranchFunction",
  "ChangeLibraryFunction",
  "ChangeBoard"
] as const
export type ToolWriter = Omit<Writer["Service"], (typeof USER_ONLY_WRITES)[number]>

/** The writer a tool is given: the same client, without the user-only operations. */
export const toolWriter = (writer: Writer["Service"]): ToolWriter => {
  const hidden = new Set<string | symbol>(USER_ONLY_WRITES)
  return new Proxy(writer, {
    get: (target, key, receiver) => (hidden.has(key) ? undefined : Reflect.get(target, key, receiver)),
    has: (target, key) => !hidden.has(key) && Reflect.has(target, key)
  })
}

/** The definition frozen into a rollout's snapshot: exactly what the model was offered. */
export interface FrozenTool {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly capability?: string
  readonly titleField?: string
  readonly effect: EffectClass
  readonly label: string
  /** Declared but not loaded from the start: a loading tool makes it callable (spec/TOOL-LOADING.md). */
  readonly deferred?: true
  /** An MCP server's tool: app metadata, never part of the definition the model is sent. */
  readonly mcp?: McpToolRef
}

/** Which server and tool an offered MCP tool is (spec/MCP.md §4.2). */
export interface McpToolRef {
  readonly connection: string
  /** The server's name for the connection, when the run was planned. */
  readonly connectionName: string
  readonly host: string
  /** The key its tools are offered under: `mcp_<key>_<tool>`. */
  readonly key: string
  readonly catalogRevision: number
  /** The server's own name for the tool, sent in `tools/call`. */
  readonly tool: string
  /** When the server's tools were last listed, as the run was planned (for the inspector). */
  readonly listedAt?: number | null
}

export const frozenTool = (tool: RolloutTool<never>): FrozenTool => ({
  name: tool.id,
  description: tool.description,
  parameters: tool.parameters,
  effect: tool.effect,
  ...(tool.capability ? { capability: tool.capability } : {}),
  ...(tool.titleField ? { titleField: tool.titleField } : {}),
  label: tool.label,
  ...(tool.mcp ? { mcp: tool.mcp } : {})
})

/** The output contract is part of the offered toolset and its frozen snapshot too. */
export const sendMessageDefinition = {
  name: "send_message",
  label: "Sent the message",
  description: "Send your final story reply and end your turn.",
  parameters: Type.Object({ message: Type.String({ description: "Exact reply text." }) }),
  effect: "read"
} satisfies FrozenTool

/**
 * A story reply's pass (spec/REPLY-CONTRACT.md §3.1 [D]): the replying character says nothing
 * this turn. Offered beside `send_message` under the send contract; it ends the turn like a send,
 * and the chat shows "<Name> stays silent" as a version of the reply.
 */
export const noReplyDefinition = {
  name: "no_reply",
  label: "Stayed silent",
  description: "Stay silent this turn instead of calling send_message; ends your turn.",
  parameters: Type.Object({}),
  effect: "read"
} satisfies FrozenTool

/** What `present` tells the model: the argument's whole contract, since nothing else explains it. */
const PRESENT_DESCRIPTION = "Names of characters present in the scene (yours included); omitted ones are marked away."

/**
 * The send tool of a chat whose replies say who is present (`agent.send_presence`; DESIGN §3.5
 * [D]: "by a required `send_message` argument"). The names aren't listed in the schema, so the
 * definition is the same for every cast and stays cached.
 */
export const sendMessageWithPresence = (mode: "optional" | "required"): FrozenTool => {
  const present = Type.Array(Type.String(), { description: PRESENT_DESCRIPTION })
  return {
    ...sendMessageDefinition,
    description: `${sendMessageDefinition.description} Say who is in the scene in \`present\`.`,
    parameters: Type.Object({
      message: Type.String({ description: "Exact reply text." }),
      present: mode === "required" ? present : Type.Optional(present)
    })
  }
}

/** Whether a frozen send tool takes `present`, and whether it must: read from what was offered. */
export const sendPresenceOf = (definition: Pick<FrozenTool, "parameters">): "optional" | "required" | null => {
  const schema = definition.parameters as {
    readonly properties?: Readonly<Record<string, unknown>>
    readonly required?: ReadonlyArray<string>
  } | null
  if (!schema?.properties || !("present" in schema.properties)) return null
  return schema.required?.includes("present") ? "required" : "optional"
}

/**
 * Terminal tool for split-model Phase 1 (Prep): hands off a concise brief and optional verbatim
 * tool call outputs to the Writer model without writing story prose.
 */
export const finishPrepDefinition = (noReply: boolean): FrozenTool => ({
  name: "finish_prep",
  label: "Prepared handoff",
  description: noReply
    ? "Finish preparation and hand off to the writer model. Pass a concise brief and any tool call IDs whose full results the writer should see verbatim, or pass=true if the character says nothing this turn."
    : "Finish preparation and hand off to the writer model. Pass a concise brief and any tool call IDs whose full results the writer should see verbatim.",
  parameters: Type.Object({
    brief: Type.Optional(
      Type.String({
        description:
          "Terse factual bullets for the writer (established lore/rules, exact roll outcomes, relevant continuity). Prefer include_call_ids over copying tool text; do NOT write story prose, plot outlines, scene beats, or scripted NPC dialogue/reactions."
      })
    ),
    include_call_ids: Type.Optional(
      Type.Array(Type.String(), {
        description: "Tool call IDs from this prep phase whose full outputs should be passed verbatim to the writer."
      })
    ),
    ...(noReply
      ? {
          pass: Type.Optional(
            Type.Boolean({
              description: "Set true if the character stays silent this turn and no reply should be written."
            })
          )
        }
      : {})
  }),
  effect: "read"
})

/** Terminal tool for split-model Phase 3 (Post-reply sync): ends state synchronization. */
export const finishPostDefinition: FrozenTool = {
  name: "finish_post",
  label: "Finished post-reply sync",
  description: "Finish post-reply note/state sync and end the turn.",
  parameters: Type.Object({}),
  effect: "read"
}

/** Terminal tool for the 4th role (Sidecar phase): ends sidecar work cleanly. */
export const finishSidecarDefinition: FrozenTool = {
  name: "finish_sidecar",
  label: "Finished sidecar",
  description: "Finish sidecar work for this turn (call with no other tools if nothing needed to be done).",
  parameters: Type.Object({
    note: Type.Optional(Type.String({ description: "Optional brief status note for the run inspector." }))
  }),
  effect: "read"
}

/** Several-message contracts share the tool shape, with instructions matching their loop. */
export const severalMessageDefinition: FrozenTool = {
  ...sendMessageDefinition,
  description:
    "Posts a message exactly as it should appear, then carries on working. You may call it several times. End the turn with a plain-text answer, which is posted as the last message."
}

/** Per-result cap on what a tool sends back, with the marker telling the model to narrow it. */
const RESULT_CHARS = 16_000
export const budgetResult = (text: string, limit = RESULT_CHARS) =>
  text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n[Result cut at ${limit} characters: ask for less, or narrow the search.]`

/** A failed server preparation is a tool result, before any approval is requested. */
export class ToolInputRefused extends Error {}
