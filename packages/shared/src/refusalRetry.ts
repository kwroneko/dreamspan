// Refusal auto-retry, ordered fallback chains, and soft-refusal detection settings
// (spec/REFUSAL-RETRY.md). Kept completely separate between Story (RP) and Workshop chats,
// with optional per-model overrides (scoped per kind) and an optional per-chat lock.
import { Schema } from "effect"
import { ModelChoice } from "./lcmSettings.ts"
import { ConnectionId, ModelId } from "./providers.ts"

/** Settings are always separate between Stories (`rp`) and Workshops (`workshop`). */
export const RefusalChatKind = Schema.Literals(["rp", "workshop"])
export type RefusalChatKind = typeof RefusalChatKind.Type

/** Map any chat kind id to its refusal-retry bucket (`workshop` vs `rp`). */
export const refusalKindOf = (kind: string | null | undefined): RefusalChatKind =>
  kind === "workshop" ? "workshop" : "rp"

export const MAX_REFUSAL_RETRIES = 10
export const MAX_REFUSAL_FALLBACKS = 16
const DEFAULT_REFUSAL_PRIMARY_RETRIES = 2
const DEFAULT_SOFT_REFUSAL_THRESHOLD = 0.75

/** One fallback model entry in an ordered fallback chain. */
export const RefusalFallbackEntry = Schema.Struct({
  connection: ConnectionId,
  model: ModelId,
  attempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_REFUSAL_RETRIES }))
})
export type RefusalFallbackEntry = typeof RefusalFallbackEntry.Type

/** The retry + fallback chain (shared by kind defaults, per-model overrides, and chat locks). */
export const RefusalRetryChain = Schema.Struct({
  enabled: Schema.Boolean,
  /** Retries on the active model (0 = try once, then fall back immediately on refusal). */
  primaryRetries: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_REFUSAL_RETRIES })),
  fallbacks: Schema.Array(RefusalFallbackEntry).check(Schema.isMaxLength(MAX_REFUSAL_FALLBACKS))
})
export type RefusalRetryChain = typeof RefusalRetryChain.Type

/** Soft-refusal detection settings: System-One (Jev) or chat-model judge + optional token cap. */
export const SoftRefusalConfig = Schema.Struct({
  enabled: Schema.Boolean,
  /** Any System-One decision model or chat model; null means provider stop reasons + empty body only. */
  detector: Schema.NullOr(ModelChoice),
  /** Confidence threshold (0.5..1.0) when `detector` is a System-One decision model. */
  threshold: Schema.Number.check(Schema.isBetween({ minimum: 0.5, maximum: 1 })),
  /**
   * Optional token-length heuristic on the stripped visible body (local tokenizer).
   * `null` checks every reply; a positive integer skips replies longer than this many tokens.
   */
  maxTokens: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })))
})
export type SoftRefusalConfig = typeof SoftRefusalConfig.Type

/** One chat kind's complete refusal-retry configuration (also used for per-chat locks). */
export const RefusalRetryKindConfig = Schema.Struct({
  enabled: Schema.Boolean,
  primaryRetries: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_REFUSAL_RETRIES })),
  fallbacks: Schema.Array(RefusalFallbackEntry).check(Schema.isMaxLength(MAX_REFUSAL_FALLBACKS)),
  softRefusal: SoftRefusalConfig
})
export type RefusalRetryKindConfig = typeof RefusalRetryKindConfig.Type

/** Key for a per-model override (`"<connectionId> <modelId>"`). */
export const refusalModelKey = (choice: { readonly connection: string; readonly model: string }): string =>
  `${choice.connection} ${choice.model}`

export const parseRefusalModelKey = (
  key: string
): { readonly connection: ConnectionId; readonly model: ModelId } | null => {
  const cut = key.indexOf(" ")
  if (cut <= 0 || cut === key.length - 1) return null
  return { connection: key.slice(0, cut) as ConnectionId, model: key.slice(cut + 1) as ModelId }
}

const RefusalRetryModelOverrides = Schema.Record(Schema.String, RefusalRetryChain)

/** Stored account setting (`refusal.retry`): independent Stories & Workshops configs + per-model overrides. */
export const RefusalRetrySettings = Schema.Struct({
  rp: RefusalRetryKindConfig,
  workshop: RefusalRetryKindConfig,
  modelOverrides: Schema.Struct({
    rp: RefusalRetryModelOverrides,
    workshop: RefusalRetryModelOverrides
  })
})
export type RefusalRetrySettings = typeof RefusalRetrySettings.Type

const DEFAULT_SOFT_REFUSAL: SoftRefusalConfig = {
  enabled: false,
  detector: null,
  threshold: DEFAULT_SOFT_REFUSAL_THRESHOLD,
  maxTokens: null
}

const DEFAULT_REFUSAL_RETRY_KIND: RefusalRetryKindConfig = {
  enabled: false,
  primaryRetries: DEFAULT_REFUSAL_PRIMARY_RETRIES,
  fallbacks: [],
  softRefusal: DEFAULT_SOFT_REFUSAL
}

export const DEFAULT_REFUSAL_RETRY_SETTINGS: RefusalRetrySettings = {
  rp: DEFAULT_REFUSAL_RETRY_KIND,
  workshop: DEFAULT_REFUSAL_RETRY_KIND,
  modelOverrides: { rp: {}, workshop: {} }
}

/** Extract the chain portion of a kind config. */
export const chainOf = (config: RefusalRetryKindConfig): RefusalRetryChain => ({
  enabled: config.enabled,
  primaryRetries: config.primaryRetries,
  fallbacks: config.fallbacks
})

type RefusalRetrySource = "chat" | "model" | "default"

export interface EffectiveRefusalRetry {
  readonly source: RefusalRetrySource
  readonly config: RefusalRetryKindConfig
  /** True when the active model has a per-model override for this kind (even if chat-locked). */
  readonly hasModelOverride: boolean
}

/**
 * Resolve the refusal-retry config in effect for a chat:
 * 1. Chat lock (if locked on this branch)
 * 2. Active model's per-model override for this chat kind (overrides `enabled`, `primaryRetries`, `fallbacks`)
 * 3. Kind default (`rp` or `workshop`)
 */
export const resolveEffectiveRefusalRetry = (input: {
  readonly kind: RefusalChatKind
  readonly settings: RefusalRetrySettings
  readonly activeModel: { readonly connection: string; readonly model: string } | null
  readonly chatLock?: RefusalRetryKindConfig | null | undefined
}): EffectiveRefusalRetry => {
  const kindDefault = input.settings[input.kind]
  const key = input.activeModel ? refusalModelKey(input.activeModel) : null
  const modelOverride = key ? input.settings.modelOverrides[input.kind][key] : undefined
  const hasModelOverride = modelOverride !== undefined
  if (input.chatLock) {
    return { source: "chat", config: input.chatLock, hasModelOverride }
  }
  if (modelOverride) {
    return {
      source: "model",
      config: {
        ...kindDefault,
        enabled: modelOverride.enabled,
        primaryRetries: modelOverride.primaryRetries,
        fallbacks: modelOverride.fallbacks
      },
      hasModelOverride: true
    }
  }
  return { source: "default", config: kindDefault, hasModelOverride: false }
}

export interface PlannedRefusalAttempt {
  readonly connection: ConnectionId
  readonly model: ModelId
  readonly stage: "primary" | "fallback"
  /** Zero-based index in the full plan (0 = initial try). */
  readonly index: number
  /** One-based attempt within this stage (primary or this fallback entry). */
  readonly stageAttempt: number
  readonly stageTotal: number
  /** One-based fallback index (1..M) when `stage === "fallback"`. */
  readonly fallbackIndex?: number
}

/**
 * Build the ordered attempt plan starting from the initial attempt (index 0) on `primary`.
 * - When `config.enabled` is false, returns only the single initial attempt `[primary]`.
 * - When enabled, includes `1 + primaryRetries` attempts on `primary`, then each fallback entry's
 *   `attempts`, automatically skipping any fallback matching `primary` or an earlier fallback entry.
 */
export const buildAttemptPlan = (
  primary: { readonly connection: ConnectionId; readonly model: ModelId },
  config: RefusalRetryChain
): ReadonlyArray<PlannedRefusalAttempt> => {
  const attempts: Array<PlannedRefusalAttempt> = []
  const primaryTotal = config.enabled ? 1 + config.primaryRetries : 1
  for (let i = 0; i < primaryTotal; i++) {
    attempts.push({
      connection: primary.connection,
      model: primary.model,
      stage: "primary",
      index: attempts.length,
      stageAttempt: i + 1,
      stageTotal: primaryTotal
    })
  }
  if (!config.enabled) return attempts

  const seen = new Set<string>([refusalModelKey(primary)])
  let fallbackIndex = 0
  for (const entry of config.fallbacks) {
    const key = refusalModelKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    fallbackIndex++
    for (let i = 0; i < entry.attempts; i++) {
      attempts.push({
        connection: entry.connection,
        model: entry.model,
        stage: "fallback",
        index: attempts.length,
        stageAttempt: i + 1,
        stageTotal: entry.attempts,
        fallbackIndex
      })
    }
  }
  return attempts
}

/** Normalize a partial/stored setting into a complete `RefusalRetrySettings`. */
export const resolveRefusalRetrySettings = (
  stored: Partial<RefusalRetrySettings> | null | undefined
): RefusalRetrySettings => ({
  rp: stored?.rp ?? DEFAULT_REFUSAL_RETRY_KIND,
  workshop: stored?.workshop ?? DEFAULT_REFUSAL_RETRY_KIND,
  modelOverrides: {
    rp: stored?.modelOverrides?.rp ?? {},
    workshop: stored?.modelOverrides?.workshop ?? {}
  }
})
