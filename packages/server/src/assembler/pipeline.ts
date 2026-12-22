import type { LoreReceipt, LoreTimingState } from "./loreTiming.ts"
// The assembler's stage pipeline and its sources (PLUGINS §8; ARCHITECTURE §15).
import type { SourceActivation } from "@dreamspan/shared/inspectorApi.ts"
import type { FoldableEvent, ChatState, HtmlDepth } from "@dreamspan/shared/state.ts"
import { presenceOf } from "@dreamspan/shared/knowledge.ts"
import type { FrozenValues, MacroLookup } from "@dreamspan/shared/macros/expand.ts"
import type { VariableEffect } from "@dreamspan/shared/macros/variables.ts"
import type { NoteDoc } from "@dreamspan/shared/docs/note.ts"
import type { NotFound } from "@dreamspan/shared/errors.ts"
import {
  resolveThinkingPreservation,
  type ThinkingPreservationDefaults
} from "@dreamspan/shared/thinkingPreservation.ts"
import { Context, Effect } from "effect"
import type { SqlError } from "effect/sql"
import { makeRegistry, type Registry } from "../registry.ts"
import type { MacroEnvironment } from "./macros.ts"
import type { ScriptRunner } from "./regex.ts"
import type { RewriteOptions, ScriptSource } from "./scriptSources.ts"
import type { Knowledge } from "./knowledge.ts"
import type { RegexScript } from "@dreamspan/shared/docs/regexScript.ts"
import type { ScriptRef } from "@dreamspan/shared/regexScripts.ts"
import type { Composition, Stability, StMessage } from "./st.ts"
import type {
  AssembledRequest,
  CardInput,
  CardOverride,
  ContextSnapshot,
  GenerationType,
  HistoryStart,
  HistoryEntry,
  HistoryWindow,
  Issue,
  MergeRow,
  ModelInput,
  LorebookInput,
  NoteInput,
  NoteReplacement,
  Piece,
  PresetInput,
  RequestMessage,
  Source,
  SummaryLayer,
  Target,
  AgentAssembly,
  DecisionAssembly,
  LoreDecisionInput
} from "./types.ts"
import { replySectionsOf } from "@dreamspan/shared/replySections.ts"
import { fillGuidance, type JavaScriptAssembly } from "./javaScriptPrompt.ts"
import { ASSEMBLER_VERSION, AssemblyFailed, historyLeafOf } from "./types.ts"
import { effectiveProviderCompaction, type LcmDefaults, type ResolvedLcm } from "@dreamspan/shared/lcmSettings.ts"
import { nativeCompactionStrategy } from "../providers/compaction.ts"
import type { CalibrationSample, ImageTokenRule } from "@dreamspan/shared/imageTokens.ts"

export type SourceError = AssemblyFailed | NotFound | SqlError.SqlError

/** A state event and the depth of the message it's on; null for the chat's initial state. */
export interface PositionedEvent {
  readonly depth: number | null
  readonly event: FoldableEvent
}

interface Binding {
  readonly ref?: string | undefined
  readonly revision?: string | undefined
}

/** The settings scope chain's levels above the chat (DATA-MODEL §5.4), as refs to presets. */
export interface PresetChain {
  /** A summary request's specific preset; unavailable refs fall back to the account preset. */
  readonly summary?: string | undefined
  /** `preset.binding` scoped to the role, then the chat's own. */
  readonly role: Binding | null
  readonly chat: Binding | null
  /** The connection's one-way preset override (DESIGN §9). */
  readonly connection: string | null
}

/**
 * Where the pipeline's data comes from: the database in the reader worker
 * (`db/assemblySources.ts`), fixtures in tests and the ST harness. Everything is the acting
 * user's: another user's ids are NotFound.
 */
export class AssemblySources extends Context.Service<
  AssemblySources,
  {
    /**
     * The summary layer through `leaf`. With a separate context's identities, that view's layer
     * (spec/CHARACTER-CONTEXT.md §2.3): the shared summaries before its first missed message, then
     * its own. Only a source that sets `viewLayers` reads them; others give the shared layer.
     */
    readonly summaryLayer: (
      leaf: string | null,
      identities?: ReadonlyArray<string>,
      compactionScope?: string | null,
      noteAudiences?: ChatState["noteAudiences"]
    ) => Effect.Effect<SummaryLayer, SourceError>
    /** The source reads each view's own summaries (`summaryLayer` with identities). */
    readonly viewLayers?: true
    readonly target: Effect.Effect<Target, SourceError>
    readonly historyRevision: (leaf: string | null, before: number) => Effect.Effect<number, SourceError>
    readonly historyStart: (
      leaf: string | null,
      scope?: { readonly separate: boolean; readonly identities: ReadonlyArray<string> | null }
    ) => Effect.Effect<HistoryStart | null, SourceError>
    /** The events that apply at `slotId` (null: the chat's initial state), in fold order. */
    readonly events: (slotId: string | null) => Effect.Effect<ReadonlyArray<PositionedEvent>, SourceError>
    /** The window of at most `limit` messages ending at `leaf`. */
    readonly history: (
      leaf: string,
      limit: number,
      after?: string,
      nativeScopeKey?: string | null,
      /** Restrict private stage records before pinning this window. Null is the unfiltered narrator view. */
      stageView?: { readonly identities: ReadonlyArray<string> | null; readonly stretch?: true },
      recordPins?: boolean,
      /** Check saved preset text before it becomes part of the frozen history. */
      allowReminder?: (notes: readonly string[]) => boolean
    ) => Effect.Effect<HistoryWindow, SourceError>
    /** Each card as a participant uses it: its binding, else this chat's override, else its upstream. */
    readonly cards: (
      entities: ReadonlyArray<string>,
      bindings: Readonly<Record<string, Binding>>
    ) => Effect.Effect<ReadonlyArray<CardInput>, SourceError>
    readonly loreState?: (
      leaf: string | null,
      identities: ReadonlyArray<string>,
      continuing?: string
    ) => Effect.Effect<LoreTimingState, SourceError>
    readonly messageCount: (leaf: string | null) => Effect.Effect<number, SourceError>
    readonly lorebooks: (refs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<LorebookInput>, SourceError>
    /** The account's global regex scripts (ST's "Global scripts"); fixtures without it have none. */
    readonly globalRegex?: Effect.Effect<ReadonlyArray<RegexScript>, SourceError>
    /** The notes these cards own, at the revision `bound` pins or their head. */
    readonly notes: (
      cards: ReadonlyArray<string>,
      bound: Readonly<Record<string, string>>
    ) => Effect.Effect<ReadonlyArray<NoteInput>, SourceError>
    /** A note's revisions from `revision` back along its first parents, newest first, at most `limit`. */
    readonly noteHistory: (
      entity: string,
      revision: string,
      limit: number
    ) => Effect.Effect<ReadonlyArray<{ readonly revision: string; readonly doc: NoteDoc }>, SourceError>
    /** Which of `slots` are on the path from the chat's first message to `leaf`. */
    readonly onPath: (
      leaf: string | null,
      slots: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlySet<string>, SourceError>
    /** The model `binding` names, else the user's default; null when there's neither. */
    readonly model: (
      binding: { readonly connection: string; readonly model: string } | null
    ) => Effect.Effect<ModelInput | null, SourceError>
    /** The preset the chain picks, else the user's default, else ST's default preset. */
    readonly preset: (chain: PresetChain) => Effect.Effect<PresetInput, SourceError>
    /** The account's summarization defaults (DESIGN §8), which a chat's settings fall back to; none: built-ins. */
    readonly lcmDefaults?: () => Effect.Effect<LcmDefaults | null, SourceError>
    /** The account's thinking-preservation defaults (new RP & Workshop defaults). */
    readonly thinkingDefaults?: () => Effect.Effect<ThinkingPreservationDefaults | null, SourceError>
    readonly inlineStageStamp?: (leaf: string, token: string) => Effect.Effect<string | undefined, SourceError>
    /** Active valid provider-native compactions on the branch path up to `leaf`, plus slot depths. */
    readonly providerCompactions?: (
      leaf: string | null,
      stageId?: string,
      noteAgent?: string,
      noteAudiences?: ChatState["noteAudiences"]
    ) => Effect.Effect<
      {
        readonly compactions: ReadonlyArray<import("../providers/compaction.ts").CompactionCandidate>
        readonly slotDepths: ReadonlyMap<string, number>
        readonly firstVisibleDepth?: number
      },
      SourceError
    >
    /**
     * What the ledger and the counting endpoints know about these images for this model
     * (ARCHITECTURE §15, image tokens). Fixtures without it estimate by formula alone.
     */
    readonly imageTokenFacts?: (
      model: { readonly connectionId: string; readonly kind: string; readonly modelKey: string },
      sha256s: ReadonlyArray<string>
    ) => Effect.Effect<ImageTokenFacts, SourceError>
    /**
     * Who knew each of these versions (spec/CHARACTER-CONTEXT.md §9.1): card ids, or null for
     * everyone (nothing recorded). A merge's join is known to its source's cast. Fixtures
     * without it: everyone knew everything.
     */
    readonly stretches?: (
      leaf?: string | null,
      /** The character's identities: only the stretches that apply to it (db/threadStretches.ts). */
      viewers?: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlyArray<{ readonly chain: string; readonly lo: number; readonly hi: number }>, SourceError>
    readonly knowers?: (versionIds: ReadonlyArray<string>) => Effect.Effect<
      ReadonlyArray<{
        readonly versionId: string
        readonly knowers: ReadonlyArray<string> | null
        /** Those the fork read counts not present for it (spec/THREADS.md §5.2), its speaker apart. */
        readonly away?: ReadonlyArray<string>
        /** In a separate join's parallel stretch (spec/THREADS.md §7.3): what a stretch view filters. */
        readonly stretched?: boolean
      }>,
      SourceError
    >
    /**
     * The rows of these merges' joins, each merge's in order, for a separate context to lay out
     * per viewer (unit C6); summarized rows are left out. Fixtures without it: joins as written.
     */
    readonly mergeRows?: (
      mergeIds: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlyArray<{ readonly mergeId: string; readonly rows: ReadonlyArray<MergeRow> }>, SourceError>
    /**
     * Whether each of these versions has the provider's reasoning, and what the provider sent to
     * send it back (`version_texts.native_reasoning`, JSON; null without one): the
     * `reasoning-replay` stage's read. Fixtures without it send no reasoning back.
     */
    readonly nativeReasoning?: (
      versionIds: ReadonlyArray<string>
    ) => Effect.Effect<
      ReadonlyArray<{ readonly versionId: string; readonly reasoning: boolean; readonly native: string | null }>,
      SourceError
    >
    /** Whether `viewer` knew every message on the path to `leaf` up to position `through`. */
    readonly knewThrough?: (
      leaf: string,
      viewer: string,
      through: number,
      aliases?: ReadonlyArray<string>
    ) => Effect.Effect<boolean, SourceError>
  }
>()("rp/assembler/AssemblySources") {}

/** What a caller asks for, beyond what the sources say. */
export interface AssemblyRequest {
  /**
   * The workflow stage it's for (spec/NOTE-AUDIENCES.md; `noteAgentId`). Left out (a summary the
   * whole story shares), notes for chosen agents stay out.
   */
  readonly noteAgent?: string
  readonly summaryJob?: ContextSnapshot["summaryJob"]
  /** Instruction parameters frozen for replay; earlier snapshots use their frozen job tail. */
  readonly summaryInstruction?: NonNullable<ContextSnapshot["summaryAssembly"]>["instruction"]
  /** Frozen sampler inputs when rebuilding. Applied before registered transforms. */
  readonly summarySamplers?: AssembledRequest["samplers"]
  readonly summarizing?: boolean
  /** A summary can start before this agent was bound. Use the job's settings, retaining historical cast and events. */
  readonly stageSummaryState?: Pick<ChatState, "workflowBinding" | "modelBindings" | "lcm" | "thinkingSettings">
  readonly summaryClipTokens?: number
  readonly now: number
  readonly timeZone: string
  /** Values drawn by an earlier assembly of this context, per piece: rebuilds it identically. */
  readonly frozen: Readonly<Record<string, FrozenValues>>
  /** Where new random draws come from, in [0, 1). */
  readonly random: () => number
  readonly loreFallback?: ContextSnapshot["loreFallback"]
  /** An agent reply's assembly (spec/AGENTIC.md §6): frozen in the snapshot, so a rebuild matches. */
  readonly agent?: AgentAssembly
  /**
   * An earlier run's JavaScript, for a request that must begin as that run's did: its live
   * compaction, or an estimate of what the cache still holds. A run's own is its `agent`'s.
   */
  readonly javaScript?: JavaScriptAssembly
  /** Stage-level thinking-preservation overrides for plain replies without an agent run. */
  readonly thinkingOverrides?: {
    readonly continuity?: "per_turn" | "persistent"
    readonly mode?: "off" | "last_n" | "all"
    readonly lastN?: number
  }
  /** What decision models decided (spec/AGENTIC.md §7): frozen in the snapshot, so a rebuild matches. */
  readonly decisions?: DecisionAssembly
  readonly macros: MacroLookup
  /** The role projections in effect, by id (`roles` stage). */
  readonly projections: ProjectionRegistry
  /** The merge layouts in effect (`merge-layout` stage); absent: the built-ins. */
  readonly mergeLayouts?: import("./merges.ts").MergeLayoutRegistry
  /** The context views in effect (`knowledge` stage); absent: the built-ins. */
  readonly contextViews?: import("./knowledge.ts").ContextViewRegistry
  /** The image token rules in effect (`image-tokens` stage); none: every image is unknown. */
  readonly imageTokens?: Registry<ImageTokenRule>
  readonly textCounters?: Registry<import("../providers/textCounters.ts").TextTokenCounter>
  /** The regex script lists in effect (`scripts` stage), in order; absent: the built-ins. */
  readonly scriptSources?: Registry<ScriptSource>
  /**
   * Not a context: text being written goes through the scripts (`RewriteText`). The `scripts`
   * stage then compiles the scripts with neither flag instead of the prompt-only ones.
   */
  readonly rewrite?: RewriteOptions
}

/** Exact counts by content hash and detail, and the model's calibration samples, newest first. */
export interface ImageTokenFacts {
  readonly counts: ReadonlyArray<{ readonly sha256: string; readonly detail: string; readonly tokens: number }>
  readonly samples: ReadonlyArray<CalibrationSample>
}

/** The cast of a chat at the position being generated. */
export interface Cast {
  /** Participants the user doesn't play, in join order. */
  readonly characters: ReadonlyArray<CardInput>
  /** The selected persona, zero or one; the array type is retained for stage compatibility. */
  readonly personas: ReadonlyArray<CardInput>
  readonly absent: ReadonlySet<string>
  /** Whose turn it is. Null only in a chat without characters. */
  readonly speaker: CardInput | null
  readonly type: GenerationType
  /**
   * A summary over a persona switch (`summaryJob.cast.persona`): the persona each message, by
   * version id, was written with. A card in `personas` is on the user's side only in its own
   * messages; absent, every persona's messages are.
   */
  readonly personaAt?: ReadonlyMap<string, string>
}

/**
 * How the chat's history takes roles (DATA-MODEL §5.3: `roles.projection`). Card layout is the
 * preset's (DESIGN §5.0): `layout.cards` events are ignored.
 */
export interface Mode {
  /** A registered projection's id; the chat's choice, resolved by the `roles` stage. */
  readonly projection: string
  /** Lorebook entries only below the history (DESIGN §1.3): the chat's setting, on unless turned off. */
  readonly loreBelowHistory: boolean
  /** Card-swap (`cards.rotation`, DESIGN §5.2): only the speaker's card where the preset puts cards; off unless turned on. */
  readonly cardsRotation: boolean
  /** HTML in older messages sent to the model (`context.html_depth`); as written unless chosen. */
  readonly htmlDepth: HtmlDepth
}

/** A message's text after the regex scripts, at the depth they ran at. */
export interface Scripted {
  readonly text: string
  readonly volatile: boolean
  readonly depth: number
  /** The scripts that changed it, in the order they ran; absent: none. */
  readonly applied?: ReadonlyArray<ScriptRef>
}

/** Layouts can expand one stored version into several independently scripted pieces. */
export const projectedScriptKey = (entry: Pick<ProjectedEntry, "piece">) => `projected:${entry.piece}`
export const projectedScript = (scripted: ReadonlyMap<string, Scripted> | undefined, entry: ProjectedEntry) =>
  scripted?.get(projectedScriptKey(entry)) ?? scripted?.get(entry.entry.versionId)

/** A message of the path with its role and name in this context. */
export interface ProjectedEntry {
  readonly entry: HistoryEntry
  readonly role: "user" | "assistant"
  /** The speaker's in-chat name, and whether the user plays them. */
  readonly name: string
  readonly persona: boolean
  readonly piece: number
  /** Rendered library attachments bypass prose scripts and HTML filtering. */
  readonly libraryText?: string
  /** Sent as a system message without a name: a merged chat's section and join (`merge-layout`). */
  readonly system?: true
}

export const withLibraryText = (entry: ProjectedEntry, text: string) =>
  entry.libraryText ? (text ? `${text}\n${entry.libraryText}` : entry.libraryText) : text

/**
 * One assembly, filled in by the stages in turn. Each stage may read what earlier stages
 * wrote; `need` fails loudly when a stage runs before what it needs, which only a
 * misregistered plugin stage can cause.
 */
export interface Assembly {
  contextBudget?: ContextSnapshot["contextBudget"]
  /** The chat's context view and whose knowledge filters the history (`knowledge` stage). */
  knowledge?: Knowledge
  /**
   * The parallel stretches of the separate joins read so far (spec/THREADS.md §7.3), newest
   * first: from the destination message the span starts at (its position once read; null
   * until then) to the join. The history is read newest window first, so a join opens its
   * stretch before the messages in it are read.
   */
  parallelStretches?: Array<{ readonly start: string | null; from: number | null; readonly to: number }>
  lcm?: SummaryLayer
  lcmPieces?: ReadonlyArray<number>
  lcmFailurePieces?: ReadonlyArray<{ readonly from: number; readonly to: number; readonly piece: number }>
  lcmFailures?: ReadonlyArray<{ readonly from: number; readonly to: number }>
  lcmVerbatim?: { readonly from: number; readonly to: number } | null
  lcmOmitted?: ReadonlyArray<{ readonly from: number; readonly to: number }>
  lcmBudget?: { readonly target: number; readonly maximum: number }
  /** The chat's summarization settings as they resolve (DESIGN §8), read by the lcm stage. */
  lcmSettings?: ResolvedLcm
  /** Active provider-native compaction selected for this turn (same-scope or Anthropic handoff). */
  providerCompaction?: import("../providers/compaction.ts").ActiveProviderCompaction
  /**
   * The persistent workflow stage this context is for (its Writer included), as the audience of its
   * summaries names it (`agentToken`, db/lcmAudience.ts). Absent: it reads the story's history.
   */
  agentScope?: string
  /** Newly computed append-only reminders (lore, note updates, turn cues, direction) to persist. */
  pendingPersistReminders?: Array<import("./types.ts").PendingPersistReminder>
  /** True when non-LCM tool-result elision ran during budget fitting (Summaries off). */
  elidedToolResults?: boolean
  summaryFill?: ContextSnapshot["summaryFill"]
  lcmRecent?: { readonly target: number; readonly maximum: number }
  lcmMeasure?: NonNullable<ContextSnapshot["lcm"]>["measure"]
  readonly request: AssemblyRequest
  target?: Target
  events?: ReadonlyArray<PositionedEvent>
  state?: ChatState
  thinkingDefaults?: ThinkingPreservationDefaults | null | undefined
  cast?: Cast
  model?: ModelInput | null
  preset?: PresetInput
  loreFallback?: ContextSnapshot["loreFallback"]
  lorebooks?: ReadonlyArray<LorebookInput>
  loreScanDepth?: number
  loreAudience?: string
  loreState?: LoreTimingState
  loreTiming?: ReadonlyArray<LoreReceipt>
  loreMessageCount?: number
  /** The `lore` decision point's input, when an entry the keys left out has a question. */
  loreDecision?: LoreDecisionInput
  lore?: ReadonlyArray<{
    readonly entry: import("@dreamspan/shared/docs/lorebook.ts").LorebookEntry
    readonly piece: number
    readonly book: string
    readonly revision: string
    /** Kept from the previous context's pins without matching this turn. */
    readonly pinnedOnly?: true
  }>
  /** What the history's cut state is valid for (preset, model, cards, notes, books, settings). */
  configuration?: string
  cardOverrides?: Array<CardOverride>
  /**
   * The notes on this turn that replace a prompt or card field, by target key (`replaceKey`), and
   * every such note with its outcome (the `replacements` stage; DESIGN §4.2).
   */
  replacements?: ReadonlyMap<string, { readonly note: NoteInput; readonly record: NoteReplacement }>
  noteReplacements?: Array<NoteReplacement>
  /** Absent when the `notes` stage is disabled: downstream stages read that as no notes (ARCHITECTURE §15). */
  notes?: ReadonlyArray<NoteInput>
  skippedNotes?: ReadonlyArray<NoteInput>
  /** Notes for other agents, by entity, on or off: nothing of them is in the context. */
  notesWithheld?: ReadonlyArray<string>
  noteInputs?: Set<string>
  omitNotes?: boolean
  /** Notes on for other agents only, enabled preset prompts left out by their condition, and cards card-swap left out, this turn, for the request inspector. */
  skippedPrompts?: Array<Source>
  noteDecisions?: ReadonlyMap<string, Extract<SourceActivation, { kind: "note" }>>
  sendIfEmpty?: boolean
  mode?: Mode
  macros?: MacroEnvironment
  /** The preset's prompt regex scripts, with the time and output they have left. */
  scripts?: ScriptRunner
  /** The verbatim messages the history stage read, by version, as the scripts left them. */
  scripted?: ReadonlyMap<string, Scripted>
  /** The path, root first, as far back as the context could use (`history` stage). */
  history?: ReadonlyArray<HistoryEntry>
  /** Messages of the path not read, older than `history`. */
  historyOmitted?: number
  previousHistoryStart?: HistoryStart | null
  historyRevision?: number
  historyStart?: HistoryStart
  cacheHistoryCandidate?: AssembledRequest["cacheHistoryCandidate"]
  historyCut?: ContextSnapshot["historyCut"]
  historyMove?: ContextSnapshot["historyMove"]
  /** The path's images the request leaves out and why (`images` stage); later stages may add their own. */
  imagesLeftOut?: {
    images: Array<import("@dreamspan/shared/inspectorApi.ts").ImageLeftOut>
    ranges: Array<import("@dreamspan/shared/inspectorApi.ts").ImagesLeftOut["ranges"][number]>
  }
  /** The tagged thinking `reply-sections` sent back or left out, for `reasoning-replay` to record. */
  thinkingSent?: Array<import("@dreamspan/shared/thinkingSends.ts").ThinkingSend>
  /** Which replies' thinking this request sends back (`reasoning-replay`); absent when the preset sends none. */
  thinkingSends?: import("@dreamspan/shared/thinkingSends.ts").ThinkingSends
  /** The messages of `history` that enter the context, with the pieces recording their text. */
  resolved?: ReadonlyArray<{ readonly entry: HistoryEntry; readonly piece: number }>
  /** Speakers of those messages who have left the cast, by entity: their messages keep their names. */
  departed?: ReadonlyMap<string, CardInput>
  projected?: ReadonlyArray<ProjectedEntry>
  /**
   * How a history line gets its speaker's name in its content (the preset's names behavior),
   * installed by the `names.label` stage; absent: the plain label, always added.
   */
  nameLabel?: (name: string, text: string) => string
  /** Installed by the registered end stage; compose expands it after other text, before prefill. */
  renderEndOfRequest?: () => StMessage | undefined
  /** The end-of-request message (DESIGN §2.2), the request's last; absent: none this turn. */
  endOfRequest?: StMessage
  /** The request's last message is the end-of-request message or its fallback (`messages`). */
  endsWithEnd?: boolean
  /** Turn-scoped ephemeral tail text routed to OpenAI GPT-6.2+ top-level `instructions`. */
  ephemeralTail?: string
  /** Inspector pieces folded into `ephemeralTail`. */
  ephemeralTailPieces?: ReadonlyArray<number>
  /** Local tokenizer prepared for this assembly, with a bounded fragment cache. */
  countText?: (text: string) => number
  composition?: Composition
  messages?: Array<RequestMessage & { readonly pieces: ReadonlyArray<number>; readonly kind: Stability }>
  /** The names ST folds into the text where a provider has no `name` field. */
  postNames?: AssembledRequest["names"]
  /** The prefill to send, when the model takes one. */
  prefill?: string
  /** Untrimmed expanded prefill to prepend onto the saved reply when `prefill.include_in_reply` is on. */
  replyPrefix?: string
  /**
   * Continue on a model that takes no prefill (owner, 2026-10-31): the reply so far, sent as the
   * model's own message just before the end-of-request instruction, its piece, and what goes
   * between it and the new text (the preset's `continue_postfix`, ST's, when it doesn't end in a space).
   */
  continuation?: { readonly text: string; readonly piece: number; readonly join: string }
  breakpoints?: AssembledRequest["breakpoints"]
  result?: AssembledRequest
  readonly pieces: Array<Piece>
  readonly frozen: Record<string, FrozenValues>
  readonly effects: Array<VariableEffect>
  /** The variable writes of template messages expanded for the first time, by version. */
  readonly templateWrites: Array<{ readonly version: string; readonly writes: ReadonlyArray<VariableEffect> }>
  readonly issues: Array<Issue>
}

export const need = <K extends keyof Assembly>(assembly: Assembly, key: K): NonNullable<Assembly[K]> => {
  const value = assembly[key]
  if (value === undefined) throw new Error(`assembler: "${String(key)}" isn't set; a stage runs out of order`)
  return value as NonNullable<Assembly[K]>
}

/**
 * Whose native compactions a context reads and writes (`provider_compactions.stage_id`): a persistent
 * stage's own, or the story's `""`, which every reply without a persistent Writer shares. A per-turn
 * stage has its bare id, so what it triggers inline never becomes the Writer's or a persistent stage's.
 */
export const nativeStageId = (assembly: Pick<Assembly, "agentScope" | "request">): string => {
  const agent = assembly.request.agent
  return assembly.agentScope ?? (agent?.stageKind === "stage" ? (agent.stageId ?? "") : "")
}

export interface AssemblerStage {
  readonly id: string
  readonly run: (assembly: Assembly) => Effect.Effect<Assembly, SourceError, AssemblySources>
}

/** Final request shaping, inside assembly, after stages have produced source-indexed messages. */
export interface AssemblyTransform {
  readonly id: string
  readonly run: (
    snapshot: ContextSnapshot,
    request: AssemblyRequest
  ) => Effect.Effect<ContextSnapshot, SourceError, AssemblySources>
}

export type TransformRegistry = Registry<AssemblyTransform>
export type StageRegistry = Registry<AssemblerStage>

/**
 * How a message takes its role. The `roles` stage dispatches to the projection the chat names
 * (`roles.projection`, an open id); the built-ins are registered with the stages, and a plugin
 * registers others the same way. Naming a projection nothing registers falls back to
 * `by_writer` with a `role_projection_missing` issue.
 */
export interface RoleProjection {
  readonly id: string
  /** Shown where the chat's projection is chosen. */
  readonly label: string
  readonly description?: string
  readonly role: (message: {
    readonly entry: HistoryEntry
    readonly cast: Cast
    /** The message's card, if it has one. */
    readonly speaker: CardInput | undefined
    /** The side the message is on (its writer's, as ST takes it). */
    readonly side: "user" | "assistant"
  }) => "user" | "assistant"
}

export type ProjectionRegistry = Registry<RoleProjection>

export const makeProjectionRegistry = (): ProjectionRegistry => makeRegistry<RoleProjection>()

export const makeStageRegistry = (): StageRegistry => makeRegistry<AssemblerStage>()

/**
 * The stages in effect, in order, through the one named `last` (all of them when nothing has
 * that id): what a rewrite needs of a context, without composing one.
 */
export const assembleThrough = (
  stages: StageRegistry,
  request: AssemblyRequest,
  last: string,
  skip?: ReadonlySet<string>
) =>
  Effect.gen(function* () {
    let assembly: Assembly = { request, pieces: [], frozen: {}, effects: [], templateWrites: [], issues: [] }
    for (const stage of stages.list()) {
      if (skip?.has(stage.id)) continue
      assembly = yield* stage.run(assembly)
      if (stage.id === last) break
    }
    return assembly
  })

/** Runs every stage in effect, in order, and returns the context as built. */
export const assemble = (stages: StageRegistry, request: AssemblyRequest, transforms: TransformRegistry) =>
  Effect.gen(function* () {
    let assembly: Assembly = { request, pieces: [], frozen: {}, effects: [], templateWrites: [], issues: [] }
    for (const stage of stages.list()) assembly = yield* stage.run(assembly)
    const target = need(assembly, "target")
    const preset = need(assembly, "preset")
    const cast = need(assembly, "cast")
    const historyStart = need(assembly, "historyStart")
    const sources = yield* AssemblySources
    const revision = yield* sources.historyRevision(historyLeafOf(target), historyStart.depth)
    const cards = [...cast.characters, ...cast.personas].map(({ entity, ref, revision }) => ({ entity, ref, revision }))
    // Who of the cast was away or narrated, recorded with the version (spec/CHARACTER-CONTEXT.md §9.1).
    const presence = assembly.state
      ? presenceOf(
          assembly.state,
          cards.map((c) => c.entity)
        )
      : null
    const viewer = assembly.knowledge?.viewer ?? null
    const stretch = assembly.knowledge?.stretch
    const hasRestrictedView =
      viewer !== null ||
      Boolean(stretch && (stretch.stored || (stretch.ranges !== undefined && stretch.ranges.length > 0)))
    let inlineCompaction: AssembledRequest["inlineCompaction"]
    if (
      !request.summarizing &&
      !request.rewrite &&
      !hasRestrictedView &&
      assembly.lcmSettings?.enabled &&
      assembly.model &&
      assembly.target
    ) {
      const leaf = historyLeafOf(assembly.target)
      // The stage's own choice decides (Auto is native only with thinking kept), as `reasoning-replay` reads it.
      const thinkingMode =
        request.agent?.stageThinkingMode ??
        request.thinkingOverrides?.mode ??
        resolveThinkingPreservation(
          Boolean(request.agent?.workshop),
          assembly.state?.thinkingSettings,
          assembly.thinkingDefaults
        ).mode
      const useNative = effectiveProviderCompaction(assembly.lcmSettings.providerCompaction, thinkingMode)
      const strategy = useNative ? nativeCompactionStrategy(assembly.model) : null
      if (strategy?.mode === "inline_threshold" && leaf !== null) {
        const stamp =
          assembly.agentScope && sources.inlineStageStamp
            ? yield* sources.inlineStageStamp(leaf, assembly.agentScope)
            : undefined
        const handoff = assembly.providerCompaction?.degraded ? assembly.providerCompaction.id : undefined
        const rawThreshold = assembly.lcmRecent?.maximum ?? assembly.lcmSettings.recentMax
        const threshold = Math.max(strategy.minThreshold, rawThreshold)
        inlineCompaction = {
          format: strategy.format,
          threshold,
          ...(rawThreshold < strategy.minThreshold ? { clampedFrom: rawThreshold } : {}),
          ...(stamp
            ? {
                stagePrefix: {
                  stamp,
                  prior: assembly.pieces.flatMap(({ messages, source }) =>
                    messages.length && source.kind === "summary" && source.id !== handoff
                      ? [{ id: source.id, revision: source.revision }]
                      : []
                  ),
                  ...(handoff ? { handoff } : {})
                }
              }
            : {}),
          beforeSlotId: leaf,
          noteSources: {
            notes: [...(assembly.noteInputs ?? [])],
            summaries: assembly.pieces.flatMap(({ messages, source }) =>
              messages.length && source.kind === "summary" && source.id !== handoff ? [source.id] : []
            ),
            ...(assembly.providerCompaction ? { compaction: assembly.providerCompaction.id } : {})
          },
          stageId: nativeStageId(assembly),
          ...(assembly.providerCompaction && !assembly.providerCompaction.degraded
            ? { parentCompactionId: assembly.providerCompaction.id }
            : {})
        }
      }
    }
    let snapshot: ContextSnapshot = {
      schema: 1,
      ...(assembly.contextBudget ? { contextBudget: assembly.contextBudget } : {}),
      ...(assembly.summaryFill ? { summaryFill: assembly.summaryFill } : {}),
      historyStart: { ...historyStart, ...(historyStart.state ? { state: { ...historyStart.state, revision } } : {}) },
      ...(assembly.historyCut ? { historyCut: assembly.historyCut } : {}),
      historyMove: need(assembly, "historyMove"),
      ...(assembly.lcm ? { historyBudget: need(assembly, "composition").historyBudget } : {}),
      assemblerVersion: ASSEMBLER_VERSION,
      // How the reply's leading tagged sections are parsed (spec/REPLY-SECTIONS.md).
      ...(request.summaryJob ? {} : { replySections: replySectionsOf(preset.doc) }),
      ...(request.noteAgent === undefined ? {} : { noteAgent: request.noteAgent }),
      ...(assembly.noteInputs ? { noteInputs: [...assembly.noteInputs].sort() } : {}),
      ...(assembly.notesWithheld?.length ? { notesWithheld: assembly.notesWithheld } : {}),
      ...(request.agent ? { agentAssembly: request.agent } : {}),
      ...(request.javaScript ? { javaScriptAssembly: request.javaScript } : {}),
      // The workflow Reply stage's own nudge (spec/WORKFLOWS.md §6.1), macros expanded.
      ...(request.agent && !request.agent.workshop && request.agent.sendNudge?.trim()
        ? { sendNudge: need(assembly, "macros").preview("workflow:sendNudge", request.agent.sendNudge.trim()) }
        : {}),
      // The books an agent's lookup_lore reads: those this context's lore came from (AGENTIC §4.5).
      ...(request.agent && assembly.lorebooks?.length
        ? { agentLore: assembly.lorebooks.map(({ id, entity, revision }) => ({ id, entity, revision })) }
        : {}),
      ...(request.decisions ? { decisionAssembly: request.decisions } : {}),
      ...(assembly.loreDecision ? { loreDecision: assembly.loreDecision } : {}),
      inputs: {
        chatId: target.chatId,
        slotId: target.slotId,
        versionId: target.versionId,
        leafSlotId: historyLeafOf(target),
        now: request.now,
        timeZone: request.timeZone,
        type: cast.type,
        speaker: cast.speaker?.entity ?? null,
        mode: "layouts",
        preset: { ref: preset.ref, revision: preset.revision, scope: preset.scope },
        cards,
        ...(presence ? { presence } : {}),
        ...(assembly.knowledge ? { contextView: assembly.knowledge.view } : {}),
        // Keep the character identity even when the request's history ends before a join.
        ...(assembly.knowledge?.viewer
          ? {
              viewer: assembly.knowledge.viewer,
              ...(assembly.knowledge.aliases ? { viewerAliases: assembly.knowledge.aliases } : {})
            }
          : assembly.knowledge?.stretch && !assembly.knowledge.stretch.stored
            ? { stretchViewers: assembly.knowledge.stretch.aliases ?? [assembly.knowledge.stretch.viewer] }
            : {}),
        model: assembly.model ?? null
      },
      ...(request.summaryJob
        ? {
            summaryJob: request.summaryJob,
            summaryAssembly: {
              job: request.summaryJob,
              ...(request.summaryInstruction ? { instruction: request.summaryInstruction } : {}),
              samplers: request.summarySamplers ?? need(assembly, "result").samplers
            }
          }
        : {}),
      request: {
        ...(request.summarySamplers
          ? { ...need(assembly, "result"), samplers: request.summarySamplers }
          : need(assembly, "result")),
        ...(assembly.providerCompaction ? { providerCompaction: assembly.providerCompaction } : {}),
        ...(inlineCompaction ? { inlineCompaction } : {})
      },
      pieces: assembly.pieces,
      issues: assembly.issues,
      frozen: assembly.frozen,
      effects: assembly.effects,
      ...(assembly.loreTiming ? { loreTiming: assembly.loreTiming } : {}),
      ...(assembly.loreFallback ? { loreFallback: assembly.loreFallback } : {}),
      ...(assembly.cardOverrides?.length ? { cardOverrides: assembly.cardOverrides } : {}),
      ...(assembly.noteReplacements?.length ? { noteReplacements: assembly.noteReplacements } : {}),
      ...(assembly.skippedPrompts?.length ? { skippedPrompts: assembly.skippedPrompts } : {}),
      ...(assembly.imagesLeftOut ? { imagesLeftOut: assembly.imagesLeftOut } : {}),
      ...(assembly.thinkingSends ? { thinkingSends: assembly.thinkingSends } : {}),
      ...(assembly.pendingPersistReminders?.length
        ? { pendingPersistReminders: assembly.pendingPersistReminders }
        : {}),
      templateWrites: assembly.templateWrites,
      ...(assembly.lcm
        ? {
            lcm: {
              cursor: assembly.lcm.cursor,
              selected: assembly.lcm.summaries.map((s) => ({
                id: s.id,
                revision: s.revisionId,
                stale: !s.fresh,
                from: s.from,
                to: s.to,
                level: s.level
              })),
              failures: assembly.lcmFailures ?? [],
              omitted: assembly.lcmOmitted ?? [],
              ...(assembly.lcmBudget ? { layerBudget: assembly.lcmBudget } : {}),
              ...(assembly.lcmRecent ? { recentBudget: assembly.lcmRecent } : {}),
              ...(assembly.lcmMeasure ? { measure: assembly.lcmMeasure } : {}),
              verbatim: assembly.lcmVerbatim ?? null
            }
          }
        : {})
    }
    for (const transform of transforms.list()) snapshot = yield* transform.run(snapshot, request)
    // Known already in a rebuild or beside an earlier run; a new run's planner fills it (`projectJavaScript`).
    const guidance = (request.javaScript ?? request.agent?.javaScript)?.guidance
    return guidance === undefined ? snapshot : fillGuidance(snapshot, guidance)
  })
