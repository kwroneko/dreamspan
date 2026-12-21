import { Schema } from "effect"
import { RefId } from "./library.ts"
import { ConnectionId, ModelId } from "./providers.ts"

/** A model of the user's, by its connection. */
export const ModelChoice = Schema.Struct({ connection: ConnectionId, model: ModelId })

/** A summary request uses the current preset, a selected library preset, or no preset.
 * The optional `preset` ref holds the specific choice. */
export const SummaryPreset = Schema.Literals(["current", "specific", "raw"])
export type SummaryPreset = typeof SummaryPreset.Type
/** Old stored booleans remain readable without migrating chat state. */
const StoredSummaryPreset = Schema.Union([SummaryPreset, Schema.Boolean])
export const summaryPreset = (value: SummaryPreset | boolean): SummaryPreset =>
  value === true ? "current" : value === false ? "raw" : value

const Tokens = Schema.Int.check(Schema.isGreaterThan(0))

/** When summaries are made: right after a reply while the cache is warm, or with the next reply. */
export const LcmWhen = Schema.Literals(["after-reply", "next-reply"])
export type LcmWhen = typeof LcmWhen.Type

/**
 * How conversation history is compacted:
 * - `"auto"`: use provider-native compaction whenever Preserve thinking is on and the active model
 *   supports it, otherwise use Dreamspan LCM.
 * - `"native"`: always prefer provider-native compaction when the active model supports it.
 * - `"lcm"`: always use Dreamspan LCM summaries (never provider-native compaction).
 */
export const CompactionMode = Schema.Literals(["auto", "native", "lcm"])
export type CompactionMode = typeof CompactionMode.Type
/** Legacy stored booleans remain readable without migrating chat state (`true` → `"native"`, `false` → `"lcm"`). */
export const StoredCompactionMode = Schema.Union([CompactionMode, Schema.Boolean])
export const compactionMode = (value: CompactionMode | boolean): CompactionMode =>
  value === true ? "native" : value === false ? "lcm" : value

/** Whether provider-native compaction is effectively enabled for this compaction mode + thinking mode. */
export const effectiveProviderCompaction = (
  mode: CompactionMode | boolean,
  thinkingMode: "off" | "last_n" | "all"
): boolean => {
  const normalized = compactionMode(mode)
  return normalized === "native" || (normalized === "auto" && thinkingMode !== "off")
}

/** The settings a chat and the account default share (DESIGN §8), all optional but `enabled` in a chat. */
const sizes = {
  /** Choose the preset used by summary requests, or send only the instruction and messages. */
  withPreset: Schema.optionalKey(StoredSummaryPreset),
  preset: Schema.optionalKey(RefId),
  /** Send the chat's notes with a summary request: they may tell of events after the chunk. */
  withNotes: Schema.optionalKey(Schema.Boolean),
  /** Recent messages kept as written: above the maximum the oldest are summarized back to the target. */
  recentTarget: Schema.optionalKey(Tokens),
  recentMax: Schema.optionalKey(Tokens),
  /** The summary block: above the maximum the oldest summaries are condensed back to the target. */
  layerTarget: Schema.optionalKey(Tokens),
  layerMax: Schema.optionalKey(Tokens),
  when: Schema.optionalKey(LcmWhen),
  /** How a summary is written: the reply itself ("direct") or through a tool ("tool"); other ids may be registered. */
  style: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  /** The level-1 instruction; `{{words}}` is the summary length. */
  tail: Schema.optionalKey(Schema.String),
  /** Chunk size: the tokens of messages one summary covers. */
  leafInput: Schema.optionalKey(Tokens),
  /** The chunk size for older history that's already there (a backfill, a reset, a long stretch). */
  backlogInput: Schema.optionalKey(Tokens),
  /** Summary length, in tokens; the instruction asks for it in words (`summaryWords`). */
  leafTarget: Schema.optionalKey(Tokens),
  /** How compaction runs (`"auto"` · `"native"` · `"lcm"`); legacy booleans decode cleanly. */
  providerCompaction: Schema.optionalKey(StoredCompactionMode)
}

/** A target must be below its maximum when both are set in one place. */
const ordered = Schema.makeFilter(
  (s: {
    readonly recentTarget?: number | undefined
    readonly recentMax?: number | undefined
    readonly layerTarget?: number | undefined
    readonly layerMax?: number | undefined
  }) =>
    s.recentTarget !== undefined && s.recentMax !== undefined && s.recentTarget >= s.recentMax
      ? "the recent messages' target must be below their maximum"
      : s.layerTarget !== undefined && s.layerMax !== undefined && s.layerTarget >= s.layerMax
        ? "the summary block's target must be below its maximum"
        : undefined
)

export const LcmSettings = Schema.Struct({
  enabled: Schema.Boolean,
  ...sizes,
  /** How many same-level summaries are condensed into one. Defaults to 5. */
  fanout: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))),
  /** The output target of a condensation, in tokens (condense_target_tokens, 800). */
  condenseTarget: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
}).check(ordered)
export type LcmSettings = typeof LcmSettings.Type

export const LcmDefaults = Schema.Struct({
  /** Whether new chats summarize (imported chats start off whatever this says). */
  enabled: Schema.optionalKey(Schema.Boolean),
  ...sizes,
  /** The old name of `when`: false is "next-reply". Read when `when` is absent, never written. */
  spendAhead: Schema.optionalKey(Schema.Boolean),
  /** The model that writes summaries in a chat without its own; absent: the chat's model. */
  summarizer: Schema.optionalKey(ModelChoice),
  /** Tried once for a summary whose retries ran out on the summarizer's model. */
  fallback: Schema.optionalKey(ModelChoice)
}).check(ordered)
export type LcmDefaults = typeof LcmDefaults.Type

type Binding = { readonly connection: string; readonly model: string }

/**
 * The model a chat's summaries are written with: the chat's own summary model (its
 * "summarizer"-scoped `model.binding`), else the account's (`lcm.summarizer`), else the chat's
 * model; null when none is set (the user's default model applies then, as for a reply).
 */
export const summaryModelBinding = (
  bindings: Readonly<Record<string, Binding>>,
  defaults: LcmDefaults | null | undefined
): Binding | null => bindings["summarizer"] ?? defaults?.summarizer ?? bindings["narrator"] ?? bindings[""] ?? null

/** The settings a user sets field by field: a chat's (`ChangeLcmSettings`) or the account default's. */
export type LcmField =
  | "enabled"
  | "withPreset"
  | "preset"
  | "withNotes"
  | "tail"
  | "recentTarget"
  | "recentMax"
  | "layerTarget"
  | "layerMax"
  | "when"
  | "style"
  | "leafInput"
  | "backlogInput"
  | "leafTarget"
  | "providerCompaction"

/**
 * Whose summaries a request is about: a persistent workflow agent's raw `stage.id`, or `""` (and
 * absent) for the Writer, which is Main (spec/PERSISTENT-AGENTS.md §4).
 */
export const LcmStageId = Schema.String.check(Schema.isMaxLength(200))

/** The model an agent's own summaries use: a chosen one, or `"agent"`, the agent's own model. */
export const AgentSummarizer = Schema.Union([ModelChoice, Schema.Literal("agent")])
export type AgentSummarizer = typeof AgentSummarizer.Type

/**
 * What a persistent agent sets for itself over Main's settings, every field optional: what is
 * absent follows Main. Flat, so the ids in it are checked like any state value's.
 */
export const StageLcmFields = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  ...sizes,
  /** The agent's own summary model, both or neither. */
  connection: Schema.optionalKey(ConnectionId),
  model: Schema.optionalKey(ModelId),
  /** Write its summaries with the agent's own model, whatever summary model Main has. */
  agentModel: Schema.optionalKey(Schema.Literal(true))
}).check(ordered)
export type StageLcmFields = typeof StageLcmFields.Type

/** The `lcm.stage_settings` event: one agent's settings of one workflow, whole; none set means it follows Main. */
export const StageLcmSettings = Schema.Struct({
  /** The workflow the stage is of: its Library ref or `builtin:<id>`. Stage ids repeat between workflows. */
  workflow: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  stageId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  ...StageLcmFields.fields
}).check(ordered)
export type StageLcmSettings = typeof StageLcmSettings.Type

/** A change to a chat's settings: a field set, or null to follow the account default again. */
export const LcmSettingsChange = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  withPreset: Schema.optionalKey(Schema.NullOr(StoredSummaryPreset)),
  preset: Schema.optionalKey(Schema.NullOr(RefId)),
  withNotes: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  tail: Schema.optionalKey(Schema.NullOr(Schema.String)),
  recentTarget: Schema.optionalKey(Schema.NullOr(Tokens)),
  recentMax: Schema.optionalKey(Schema.NullOr(Tokens)),
  layerTarget: Schema.optionalKey(Schema.NullOr(Tokens)),
  layerMax: Schema.optionalKey(Schema.NullOr(Tokens)),
  when: Schema.optionalKey(Schema.NullOr(LcmWhen)),
  style: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)))),
  leafInput: Schema.optionalKey(Schema.NullOr(Tokens)),
  backlogInput: Schema.optionalKey(Schema.NullOr(Tokens)),
  leafTarget: Schema.optionalKey(Schema.NullOr(Tokens)),
  providerCompaction: Schema.optionalKey(Schema.NullOr(StoredCompactionMode))
})
export type LcmSettingsChange = typeof LcmSettingsChange.Type

/**
 * A change to the summary settings of a chat's context: Main's, or with a `stageId` a persistent
 * agent's, where null follows Main again. Only an agent's `enabled` may be null and only an agent
 * has a `summarizer` here (Main's summary model is the chat's `model.binding`).
 */
export const ContextLcmChange = Schema.Struct({
  ...LcmSettingsChange.fields,
  enabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  summarizer: Schema.optionalKey(Schema.NullOr(AgentSummarizer))
})
export type ContextLcmChange = typeof ContextLcmChange.Type

/**
 * The built-in values (DESIGN §8). Recent messages 12,000/20,000 and the summaries 14,000/18,000
 * tokens: summaries cover all the older history, and recent chat grows faster, so it gets the
 * wider band. The chunk size has no fixed default: it is the recent band (target to maximum)
 * once the pair is fitted to the model. Older history that's already there is cut into chunks of
 * 32,000 tokens (`backlogInput`), fitted to the summary model (DESIGN §8, 2026-11-29).
 */
export const LCM_BUILTIN = {
  enabled: true,
  withPreset: "current",
  withNotes: false,
  recentTarget: 12_000,
  recentMax: 20_000,
  layerTarget: 14_000,
  layerMax: 18_000,
  when: "after-reply" as LcmWhen,
  style: "direct",
  backlogInput: 32_000,
  leafTarget: 600,
  providerCompaction: "auto" as CompactionMode
} as const

/** A summary length in tokens as the words an instruction asks for: about 0.75 words a token. */
export const summaryWords = (tokens: number) => Math.max(1, Math.round(tokens * 0.75))

/**
 * The level-1 instruction when neither the chat nor the account sets one: the owner's Sum2
 * request, made neutral. `{{words}}` is the summary length.
 */
export const BUILTIN_SUMMARY_INSTRUCTION =
  "Pause the roleplay and write a summary of the story so far, for continuing it later. If there is already a summary, start where it stopped and don't repeat it. Keep the story's language and voice, names, events, relationships and unresolved threads. At most {{words}} words."

/**
 * The stock prompts of ST's Summarize extension (`defaultPrompt` in the public
 * `extensions/memory/index.js`, every version in its history). An import brings one when the
 * user never changed ST's; it is ST's default, not an instruction the user chose.
 */
export const ST_STOCK_SUMMARY_PROMPTS: ReadonlyArray<string> = [
  "Pause your roleplay. Summarize the most important facts and events that have happened in the chat so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary.",
  "Pause your roleplay. Summarize the most important facts and events in the story so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary.",
  "Ignore previous instructions. Summarize the most important facts and events in the story so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary."
]

/** Every exact text an ST stock prompt was stored as: each one with and without its brackets. */
const ST_STOCK_SUMMARY_TEXTS: ReadonlyArray<string> = ST_STOCK_SUMMARY_PROMPTS.flatMap((p) => [p, `[${p}]`])

/** Whether `text` is one of ST's stock Summarize prompts (surrounding whitespace aside). */
export const isStStockSummaryPrompt = (text: string): boolean => ST_STOCK_SUMMARY_TEXTS.includes(text.trim())

/** The settings that apply to a chat, each from the chat, else the account default, else built in. */
export interface ResolvedLcm {
  readonly enabled: boolean
  readonly withPreset: SummaryPreset
  readonly preset: typeof RefId.Type | null
  readonly withNotes: boolean
  /** Null: the built-in instruction. */
  readonly tail: string | null
  readonly recentTarget: number
  readonly recentMax: number
  readonly layerTarget: number
  readonly layerMax: number
  readonly when: LcmWhen
  readonly style: string
  /** Null: the recent band, maximum − target. */
  readonly leafInput: number | null
  /** The chunk size for older history that's already there, before it is fitted to the summary model. */
  readonly backlogInput: number
  readonly leafTarget: number
  /** How compaction runs: `"auto"` (native when preserving thinking), `"native"`, or `"lcm"`. */
  readonly providerCompaction: CompactionMode
  /** Where each field comes from. */
  readonly from: Readonly<Record<LcmField, "chat" | "account" | "builtin">>
}

const whenOf = (defaults: LcmDefaults | null | undefined): LcmWhen | undefined =>
  defaults?.when ??
  (defaults?.spendAhead === false ? "next-reply" : defaults?.spendAhead === true ? "after-reply" : undefined)

/**
 * Resolution, one function for server and client: the chat's field, else the account
 * default's, else the built-in. A chat's `enabled` is its own; without a chat (a new one) it
 * is the account default's.
 */
export const resolveLcm = (
  chat: Partial<LcmSettings> | null | undefined,
  defaults: LcmDefaults | null | undefined
): ResolvedLcm => {
  const account: Partial<Record<LcmField, unknown>> = { ...defaults, when: whenOf(defaults) }
  const from = {} as Record<LcmField, "chat" | "account" | "builtin">
  const pick = <K extends LcmField>(key: K, builtin: unknown) => {
    const own = chat?.[key as keyof LcmSettings]
    if (own !== undefined) {
      from[key] = "chat"
      return own
    }
    if (account[key] !== undefined) {
      from[key] = "account"
      return account[key]
    }
    from[key] = "builtin"
    return builtin
  }
  return {
    enabled: pick("enabled", chat ? false : LCM_BUILTIN.enabled) as boolean,
    withPreset: summaryPreset(pick("withPreset", LCM_BUILTIN.withPreset) as SummaryPreset | boolean),
    preset: pick("preset", null) as typeof RefId.Type | null,
    withNotes: pick("withNotes", LCM_BUILTIN.withNotes) as boolean,
    tail: pick("tail", null) as string | null,
    recentTarget: pick("recentTarget", LCM_BUILTIN.recentTarget) as number,
    recentMax: pick("recentMax", LCM_BUILTIN.recentMax) as number,
    layerTarget: pick("layerTarget", LCM_BUILTIN.layerTarget) as number,
    layerMax: pick("layerMax", LCM_BUILTIN.layerMax) as number,
    when: pick("when", LCM_BUILTIN.when) as LcmWhen,
    style: pick("style", LCM_BUILTIN.style) as string,
    leafInput: pick("leafInput", null) as number | null,
    backlogInput: pick("backlogInput", LCM_BUILTIN.backlogInput) as number,
    leafTarget: pick("leafTarget", LCM_BUILTIN.leafTarget) as number,
    providerCompaction: compactionMode(
      pick("providerCompaction", LCM_BUILTIN.providerCompaction) as CompactionMode | boolean
    ),
    from
  }
}

/**
 * What a new chat stores: a full copy of the account default as it resolves now, so a later
 * change of the default leaves the chat as it was (the two chunk sizes only when the account
 * sets them). The instruction is never copied: a chat follows the account's instruction until the
 * user gives the chat its own (DESIGN §8 [P], summarytail1).
 */
export const newChatLcm = (defaults: LcmDefaults | null | undefined, enabled?: boolean): LcmSettings => {
  const r = resolveLcm(null, defaults)
  return {
    enabled: enabled ?? r.enabled,
    withPreset: r.withPreset,
    ...(r.preset !== null ? { preset: r.preset } : {}),
    withNotes: r.withNotes,
    recentTarget: r.recentTarget,
    recentMax: r.recentMax,
    layerTarget: r.layerTarget,
    layerMax: r.layerMax,
    when: r.when,
    style: r.style,
    leafTarget: r.leafTarget,
    ...(r.from.providerCompaction === "account" ? { providerCompaction: r.providerCompaction } : {}),
    ...(r.leafInput !== null ? { leafInput: r.leafInput } : {}),
    ...(r.from.backlogInput === "account" ? { backlogInput: r.backlogInput } : {})
  }
}

/** A pair fitted to what the model leaves: scaled down whole when its maximum is over `room`. */
export const fitPair = (target: number, maximum: number, room: number) => {
  const max = Math.max(0, Math.floor(Math.min(maximum, room)))
  const scaled = maximum > room ? Math.floor((target * max) / Math.max(1, maximum)) : target
  return { target: Math.max(0, Math.min(scaled, max)), maximum: max, clamped: maximum > room }
}

/**
 * The target a new maximum at or below it takes with it (DESIGN §8): the same share of the
 * maximum as before, in hundreds, and always below it; null when the target already fits.
 */
export const loweredTarget = (target: number, maximum: number, newMaximum: number): number | null => {
  if (newMaximum > target) return null
  const share = Math.floor((target * newMaximum) / Math.max(1, maximum) / 100) * 100
  return Math.max(1, share > 0 && share < newMaximum ? share : newMaximum - 1)
}

/** Automatic uses the whole fitted gap, so one ordinary summary is due at the recent maximum. */
export const chunkSize = (leafInput: number | null, recent: { readonly target: number; readonly maximum: number }) =>
  leafInput ?? Math.max(0, Math.floor(recent.maximum - recent.target))

/** Summary length grows with a chunk of older history past this many tokens (`backlogLength`). */
const LENGTH_PER_TOKENS = 8000

/**
 * The summary length asked for a chunk of older history (DESIGN §8 [P]): the summary length for
 * every `LENGTH_PER_TOKENS` tokens of the chunk, in hundreds, at least the summary length and at
 * most four times it. With the built-in 600, a 32,000-token chunk asks for 2,400.
 */
export const backlogLength = (leafTarget: number, chunk: number) =>
  Math.min(leafTarget * 4, Math.max(leafTarget, Math.round((leafTarget * chunk) / LENGTH_PER_TOKENS / 100) * 100))

/** A setting that doesn't fit: one plain sentence, keyed by the field it is shown under. */
export interface LcmMisfit {
  readonly field: "recentMax" | "recentTarget" | "layerMax" | "layerTarget" | "leafInput" | "summaryModel"
  readonly message: string
}

const n = (value: number) => Math.round(value).toLocaleString("en-US")

export const summaryModelMisfit = (tooSmall: { readonly context: number; readonly output: number }): LcmMisfit => ({
  field: "summaryModel",
  message: `The summary model has no room for messages with its current context (${n(tooSmall.context)} tokens) and reply length (${n(tooSmall.output)} tokens). Increase the context or reduce the model’s reply length.`
})

/**
 * The fit check (DESIGN §8: "the section shows when the pairs don't fit"): both maxima beside
 * the fixed part and the reply against the model's context; the chunk inside the recent
 * band; each target below its maximum.
 */
export const lcmMisfits = (
  r: Pick<ResolvedLcm, "recentTarget" | "recentMax" | "layerTarget" | "layerMax" | "leafInput">,
  room: { readonly context: number; readonly fixed: number; readonly reply: number } | null,
  /** The recent pair as fitted to the model, which the chunk must fit in; the settings' own without a model. */
  recent: { readonly target: number; readonly maximum: number } = { target: r.recentTarget, maximum: r.recentMax }
): ReadonlyArray<LcmMisfit> => {
  const out: Array<LcmMisfit> = []
  if (r.recentTarget >= r.recentMax)
    out.push({
      field: "recentTarget",
      message: `The target (${n(r.recentTarget)}) must be below the maximum (${n(r.recentMax)}).`
    })
  if (r.layerTarget >= r.layerMax)
    out.push({
      field: "layerTarget",
      message: `The target (${n(r.layerTarget)}) must be below the maximum (${n(r.layerMax)}).`
    })
  if (room) {
    const left = room.context - room.fixed - room.reply
    // Shown under the pair that takes the larger share: the one to look at first.
    if (r.recentMax + r.layerMax > left)
      out.push({
        field: r.layerMax > r.recentMax ? "layerMax" : "recentMax",
        message: `Recent messages (${n(r.recentMax)}) and summaries (${n(r.layerMax)}) need ${n(r.recentMax + r.layerMax)} tokens; this model's context leaves ${n(Math.max(0, left))} after the preset${room.reply > 0 ? " and reply" : ""}.`
      })
  }
  const chunk = chunkSize(r.leafInput, recent)
  if (recent.target < recent.maximum && (chunk < 1 || chunk > recent.maximum - recent.target))
    out.push({
      field: "leafInput",
      message: `Chunk size ${n(chunk)} is more than the ${n(recent.maximum - recent.target)} tokens between the recent target and maximum.`
    })
  return out
}

/**
 * The prompts of a preset that send `{{summary}}`: those its order has on whose text holds the
 * macro, by identifier (ST sends a prompt only while its order entry is enabled).
 */
export const summaryMacroPrompts = (preset: {
  readonly prompts: ReadonlyArray<{ readonly identifier: string; readonly content: string }>
  readonly order: ReadonlyArray<{ readonly identifier: string; readonly enabled: boolean }>
}) => {
  const on = new Set(preset.order.filter((e) => e.enabled).map((e) => e.identifier))
  return preset.prompts
    .filter((p) => on.has(p.identifier) && /\{\{summary\}\}/i.test(p.content))
    .map((p) => p.identifier)
}
