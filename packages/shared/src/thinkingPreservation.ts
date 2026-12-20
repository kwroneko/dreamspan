// Thinking preservation, context discipline, continuity, turn reminders, and provider-native
// compaction contracts (spec/THINKING-PRESERVATION.md).
import { Schema } from "effect"
import { ChatId, SlotId, VersionId } from "./chat.ts"

/** Axis 1: whether a chat/stage resets each turn or preserves its rollout/tool history across turns. */
export const ContinuityMode = Schema.Literals(["per_turn", "persistent"])
export type ContinuityMode = typeof ContinuityMode.Type

/** Axis 2: ST-style rebuilt context vs append-only prefix-preserving context. */
export const ContextDiscipline = Schema.Literals(["constructed", "append_only"])
export type ContextDiscipline = typeof ContextDiscipline.Type

/** Axis 3: how many earlier turns' thinking/reasoning blocks are sent back. */
export const ThinkingPreservationMode = Schema.Literals(["off", "last_n", "all"])
export type ThinkingPreservationMode = typeof ThinkingPreservationMode.Type

/** Whether one-turn OOC direction is kept ephemerally (current turn only) or persisted inline. */
export const DirectionMode = Schema.Literals(["ephemeral", "persisted"])
export type DirectionMode = typeof DirectionMode.Type

/** Per-stage thinking preservation override (Phase 3 workflows). */
export const StageThinkingPreservation = Schema.Literals(["inherit", "off", "last_n", "all"])
export type StageThinkingPreservation = typeof StageThinkingPreservation.Type

/** Chat-level or default settings for thinking preservation & context discipline. */
export const ThinkingPreservationSettings = Schema.Struct({
  continuity: Schema.optionalKey(ContinuityMode),
  contextMode: Schema.optionalKey(ContextDiscipline),
  mode: Schema.optionalKey(ThinkingPreservationMode),
  /** Number of recent turns to keep when `mode === "last_n"`. */
  lastN: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  direction: Schema.optionalKey(DirectionMode)
})
export type ThinkingPreservationSettings = typeof ThinkingPreservationSettings.Type

/** Field-by-field patch for chat-level thinking preservation settings (null reverts to default). */
export const ThinkingPreservationChange = Schema.Struct({
  continuity: Schema.optionalKey(Schema.NullOr(ContinuityMode)),
  contextMode: Schema.optionalKey(Schema.NullOr(ContextDiscipline)),
  mode: Schema.optionalKey(Schema.NullOr(ThinkingPreservationMode)),
  lastN: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  direction: Schema.optionalKey(Schema.NullOr(DirectionMode))
})
export type ThinkingPreservationChange = typeof ThinkingPreservationChange.Type

/** Account defaults for new chats, split between RP chats and Workshops. */
export const ThinkingPreservationDefaults = Schema.Struct({
  rp: Schema.optionalKey(ThinkingPreservationSettings),
  workshop: Schema.optionalKey(ThinkingPreservationSettings)
})
export type ThinkingPreservationDefaults = typeof ThinkingPreservationDefaults.Type

export interface ResolvedThinkingPreservation {
  readonly continuity: ContinuityMode
  readonly contextMode: ContextDiscipline
  readonly mode: ThinkingPreservationMode
  readonly lastN: number
  readonly direction: DirectionMode
  readonly from: {
    readonly continuity: "chat" | "account" | "builtin"
    readonly contextMode: "chat" | "account" | "builtin"
    readonly mode: "chat" | "account" | "builtin"
    readonly lastN: "chat" | "account" | "builtin"
    readonly direction: "chat" | "account" | "builtin"
  }
}

export const WORKSHOP_THINKING_BUILTIN: Omit<ResolvedThinkingPreservation, "from"> = {
  continuity: "persistent",
  contextMode: "append_only",
  mode: "all",
  lastN: 0,
  direction: "ephemeral"
}

export const RP_THINKING_BUILTIN: Omit<ResolvedThinkingPreservation, "from"> = {
  continuity: "per_turn",
  contextMode: "constructed",
  mode: "off",
  lastN: 0,
  direction: "ephemeral"
}

/**
 * Resolve effective thinking-preservation settings for a chat kind (workshop vs RP).
 * When a legacy preset sets `reasoning_replay > 0` and no explicit `thinking.settings` mode is set,
 * callers can map that into `last_n` with `lastN = reasoning_replay`.
 */
export const resolveThinkingPreservation = (
  isWorkshop: boolean,
  chat: ThinkingPreservationSettings | null | undefined,
  defaults?: ThinkingPreservationDefaults | null,
  legacyPresetReplay?: number | null
): ResolvedThinkingPreservation => {
  const builtin = isWorkshop ? WORKSHOP_THINKING_BUILTIN : RP_THINKING_BUILTIN
  const account = isWorkshop ? defaults?.workshop : defaults?.rp
  const pick = <K extends keyof Omit<ResolvedThinkingPreservation, "from">>(
    key: K
  ): {
    readonly value: Omit<ResolvedThinkingPreservation, "from">[K]
    readonly source: "chat" | "account" | "builtin"
  } => {
    const own = chat?.[key] as Omit<ResolvedThinkingPreservation, "from">[K] | undefined
    if (own !== undefined) return { value: own, source: "chat" }
    const def = account?.[key] as Omit<ResolvedThinkingPreservation, "from">[K] | undefined
    if (def !== undefined) return { value: def, source: "account" }
    return { value: builtin[key], source: "builtin" }
  }
  const continuity = pick("continuity")
  const contextMode = pick("contextMode")
  let mode = pick("mode")
  let lastN = pick("lastN")
  const direction = pick("direction")
  // Preserve legacy preset `reasoning_replay` when neither chat nor account set an explicit mode.
  if (
    !isWorkshop &&
    mode.source === "builtin" &&
    legacyPresetReplay !== undefined &&
    legacyPresetReplay !== null &&
    legacyPresetReplay > 0
  ) {
    mode = { value: "last_n", source: "builtin" }
    lastN = { value: legacyPresetReplay, source: "builtin" }
  }
  return {
    continuity: continuity.value,
    contextMode: contextMode.value,
    mode: mode.value,
    lastN: lastN.value,
    direction: direction.value,
    from: {
      continuity: continuity.source,
      contextMode: contextMode.source,
      mode: mode.source,
      lastN: lastN.source,
      direction: direction.source
    }
  }
}

/** Effective turn-count window for reasoning replay (`Infinity` for `all`, `0` for `off`, `lastN` for `last_n`). */
export const reasoningReplayWindow = (resolved: Pick<ResolvedThinkingPreservation, "mode" | "lastN">): number =>
  resolved.mode === "all" ? Number.MAX_SAFE_INTEGER : resolved.mode === "last_n" ? resolved.lastN : 0

/** Kinds of immutable per-turn reminders persisted in `turn_reminders`. */
export const TurnReminderKind = Schema.Literals([
  "working_folder",
  "changed_in_view",
  "reversal",
  "lore",
  "note_snapshot",
  "stage_handoff",
  "turn_cue",
  "direction",
  "custom"
])
export type TurnReminderKind = typeof TurnReminderKind.Type

export const TurnReminder = Schema.Struct({
  id: Schema.String,
  chatId: ChatId,
  slotId: SlotId,
  versionId: VersionId,
  /** `""` for main chat/writer thread; workflow `stageId` for stage-scoped reminders. */
  stageId: Schema.String,
  kind: TurnReminderKind,
  dedupeKey: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  content: Schema.String,
  metaJson: Schema.NullOr(Schema.String),
  createdAt: Schema.Number
})
export type TurnReminder = typeof TurnReminder.Type

export const ProviderCompactionFormat = Schema.Literals(["anthropic_compaction", "openai_encrypted"])
export type ProviderCompactionFormat = typeof ProviderCompactionFormat.Type

export const ProviderCompactionStatus = Schema.Literals(["active", "converted", "superseded"])
export type ProviderCompactionStatus = typeof ProviderCompactionStatus.Type

export const ProviderCompactionView = Schema.Struct({
  id: Schema.String,
  chatId: ChatId,
  scopeKey: Schema.String,
  providerKind: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  firstSlotId: SlotId,
  lastSlotId: SlotId,
  slotCount: Schema.Int,
  parentCompactionId: Schema.NullOr(Schema.String),
  format: ProviderCompactionFormat,
  contentText: Schema.NullOr(Schema.String),
  tokenCount: Schema.NullOr(Schema.Int),
  inputTokens: Schema.NullOr(Schema.Int),
  stageId: Schema.String,
  status: ProviderCompactionStatus,
  createdAt: Schema.Number
})
export type ProviderCompactionView = typeof ProviderCompactionView.Type

/**
 * Plain-English explanation + concrete model list for the `thinkingBinding` UI ("What's this?").
 * Shared between Model Settings and Thinking Health so the wording never drifts.
 */
export const THINKING_BINDING_HELP = {
  title: "Prefix-locked thinking",
  summary:
    "Some frontier providers cryptographically bind each turn's thinking signature to the exact text before it. Editing earlier messages, moving notes, or swapping summaries in-place breaks those signatures, causing the provider to drop or reject earlier thinking.",
  knownLocked: [
    "Anthropic Claude 5.5+ (Opus/Sonnet 5.5+) and Claude Fable / Mythos 5.1+ (direct, Bedrock, Vertex, routed)",
    "OpenAI GPT-6.2+ on Responses API"
  ],
  knownUnrestricted: [
    "Open-weight reasoning models (DeepSeek, GLM, Qwen, Kimi, MiniMax, local vLLM / SGLang / llama.cpp)",
    "Google Gemini 2.5 / 3 / 4",
    "Older Claude (4.x–5.4) and older OpenAI (GPT-4.x–6.1, o1 / o3 / o4)"
  ],
  ambiguousNote:
    "When Dreamspan hasn't verified a model yet, it leans safe and assumes prefix-locked behavior until you override it or the provider tells us otherwise."
} as const
