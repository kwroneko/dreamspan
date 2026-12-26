// Shared discount-router vetting & passive traffic guard (spec/UNOROUTER.md §2).
// Router-agnostic verdicts, passive cache/billing/refusal judging, and candidate ranking so
// UnoRouter now and InferHub / NAGA later share one first-principles model.
import { Schema } from "effect"

const ROUTE_VERDICTS = [
  "good",
  "extra_tokens",
  "no_cache",
  "fake_cache",
  "ignores_system",
  "billing",
  "error",
  "unknown"
] as const
export const RouteVerdict = Schema.Literals(ROUTE_VERDICTS)
export type RouteVerdict = typeof RouteVerdict.Type

const ROUTE_PROTECTION_MODES = ["passive_obedience", "strict_cache", "passive_only", "off"] as const
export const RouteProtectionMode = Schema.Literals(ROUTE_PROTECTION_MODES)
export type RouteProtectionMode = typeof RouteProtectionMode.Type

export const IgnoreMode = Schema.Literals(["extend", "replace"])
export type IgnoreMode = typeof IgnoreMode.Type

export const NonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
export const NonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export type RoutingFieldSource = "model" | "connection" | "default"

/** Resolve a 3-layer setting (`model` override/null-clear > `connection` default > `fallback`). */
export const pickOverrideWithSource = <T>(
  connVal: T | undefined,
  modelVal: T | null | undefined,
  fallback: T
): { readonly value: T; readonly source: RoutingFieldSource } => {
  if (modelVal === null) return { value: fallback, source: "model" }
  if (modelVal !== undefined) return { value: modelVal, source: "model" }
  if (connVal !== undefined) return { value: connVal, source: "connection" }
  return { value: fallback, source: "default" }
}

export const pickOverride = <T>(connVal: T | undefined, modelVal: T | null | undefined, fallback: T): T =>
  pickOverrideWithSource(connVal, modelVal, fallback).value

/** Trim and case-insensitively deduplicate a list of routing entries, optionally normalizing to lowercase. */
export const dedupeStrings = (
  items: ReadonlyArray<string> | undefined,
  options?: { readonly lowercase?: boolean }
): Array<string> => {
  if (!items) return []
  const seen = new Set<string>()
  const out: Array<string> = []
  for (const raw of items) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(options?.lowercase ? key : trimmed)
  }
  return out
}

/** Retain only finite numeric fields from a price-cap object, returning null when empty. */
export const cleanPriceCaps = <T extends Record<string, number | undefined>>(value: T | null | undefined): T | null => {
  if (!value) return null
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v
  }
  return Object.keys(out).length > 0 ? (out as T) : null
}

/** Result of the lightweight (~150-token) system-prompt obedience check. */
export const ObedienceRecord = Schema.Struct({
  obeys: Schema.Boolean,
  /** Consecutive failures (0 when obeys; >= 2 is confirmed ignores_system). */
  fails: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.String,
  promptTokens: Schema.NullOr(Schema.Int),
  probedAt: Schema.Number,
  costUsdMicros: Schema.Int
})
export type ObedienceRecord = typeof ObedienceRecord.Type

/** Raw token/cost observation from one active probe call. */
export const ProbeCallObs = Schema.Struct({
  total: Schema.Int,
  cached: Schema.Int,
  written: Schema.Int,
  costUsdMicros: Schema.Int,
  servedGroup: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  reply: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type ProbeCallObs = typeof ProbeCallObs.Type

/** Result of the inline base64 vision & model-consistency probe run with a full probe. */
export const VisionProbeRecord = Schema.Struct({
  ok: Schema.Boolean,
  reason: Schema.String,
  textTokens: Schema.NullOr(Schema.Int),
  imageTokens: Schema.NullOr(Schema.Int),
  imageDelta: Schema.NullOr(Schema.Int),
  reply: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type VisionProbeRecord = typeof VisionProbeRecord.Type

/** Result of a full cold+repeat cache & billing probe (or passive promotion). */
export const CacheProbeRecord = Schema.Struct({
  verdict: RouteVerdict,
  reason: Schema.String,
  probedAt: Schema.Number,
  /** True when promoted from real passive traffic rather than an active 12K probe. */
  passive: Schema.optionalKey(Schema.Boolean),
  promptChars: Schema.optionalKey(Schema.Int),
  costUsdMicros: Schema.Int,
  cold: Schema.optionalKey(ProbeCallObs),
  repeats: Schema.optionalKey(Schema.Array(ProbeCallObs)),
  visionProbe: Schema.optionalKey(VisionProbeRecord)
})
export type CacheProbeRecord = typeof CacheProbeRecord.Type

/** Provider consent refusal metadata observed for a route. */
export const ConsentRequiredInfo = Schema.Struct({
  param: Schema.optionalKey(Schema.String),
  url: Schema.String,
  message: Schema.String,
  at: Schema.Number
})
export type ConsentRequiredInfo = typeof ConsentRequiredInfo.Type

/** Cumulative passive observations gathered for free from real user traffic. */
export const PassiveRouteStats = Schema.Struct({
  warmExpected: Schema.Int,
  warmHits: Schema.Int,
  consecutiveWarmMisses: Schema.Int,
  impossibleCacheHits: Schema.Int,
  coldCleanCount: Schema.Int,
  billingRatioSum: Schema.Number,
  billingRatioCount: Schema.Int,
  billingAnomalies: Schema.Int,
  hardRefusals: Schema.Int,
  softRefusals: Schema.Int,
  differentialRefusals: Schema.Int,
  totalRequests: Schema.Int,
  recentErrors: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.Number),
  lastSuccessAt: Schema.NullOr(Schema.Number),
  lastWarmAt: Schema.NullOr(Schema.Number),
  suspectedReason: Schema.NullOr(Schema.String),
  suspectedAt: Schema.NullOr(Schema.Number),
  consentRequired: Schema.NullOr(ConsentRequiredInfo)
})
export type PassiveRouteStats = typeof PassiveRouteStats.Type

export const emptyPassiveStats = (): PassiveRouteStats => ({
  warmExpected: 0,
  warmHits: 0,
  consecutiveWarmMisses: 0,
  impossibleCacheHits: 0,
  coldCleanCount: 0,
  billingRatioSum: 0,
  billingRatioCount: 0,
  billingAnomalies: 0,
  hardRefusals: 0,
  softRefusals: 0,
  differentialRefusals: 0,
  totalRequests: 0,
  recentErrors: 0,
  lastUsedAt: null,
  lastSuccessAt: null,
  lastWarmAt: null,
  suspectedReason: null,
  suspectedAt: null,
  consentRequired: null
})

/** Persisted vetting & passive observation record for one (connection, model, route). */
export const RouteGuardEntry = Schema.Struct({
  modelKey: Schema.String,
  routeId: Schema.String,
  supplierKey: Schema.NullOr(Schema.String),
  verdict: RouteVerdict,
  reason: Schema.NullOr(Schema.String),
  obedience: Schema.NullOr(ObedienceRecord),
  cacheProbe: Schema.NullOr(CacheProbeRecord),
  passive: PassiveRouteStats,
  updatedAt: Schema.Number
})
export type RouteGuardEntry = typeof RouteGuardEntry.Type

/** Daily active probe spend & counts per connection (UTC day). */
export const RouteGuardSpend = Schema.Struct({
  dayUtc: Schema.String,
  smallProbes: Schema.Int,
  fullProbes: Schema.Int,
  spendUsdMicros: Schema.Int
})
export type RouteGuardSpend = typeof RouteGuardSpend.Type

// --- Pure first-principles judging ---------------------------------------------------

/** Tokens a provider may legitimately cache ahead of our content (its own preamble). */
const PREAMBLE_ALLOWANCE_TOKENS = 1024
/** Minimum warm prefix tokens before expecting a cache hit on the same route. */
const MIN_WARM_TOKENS = 4096
/** Default obedience freshness TTL (24 hours; suppliers change behavior day-to-day). */
export const DEFAULT_OBEDIENCE_TTL_MS = 24 * 60 * 60 * 1000
/** Default bad-verdict expiry before a route can be re-evaluated if needed (48 hours). */
const DEFAULT_BAD_VERDICT_TTL_MS = 48 * 60 * 60 * 1000
/** Error probe retry window (1 hour). */
const ERROR_VERDICT_RETRY_MS = 60 * 60 * 1000
/** Default suspicion display window (24 hours). */
export const SUSPICION_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Whether a route's obedience check confirms it follows the system prompt (`true`),
 * confirms it ignores the system prompt (`false`), or is unknown/unconfirmed (`null`).
 */
export const routeFollowsSystem = (
  entry: RouteGuardEntry | undefined,
  now: number,
  ttlMs = DEFAULT_OBEDIENCE_TTL_MS
) => {
  if (!entry) return null
  if (entry.verdict === "ignores_system" && now - entry.updatedAt < DEFAULT_BAD_VERDICT_TTL_MS) return false
  if (entry.cacheProbe && entry.cacheProbe.verdict !== "error" && now - entry.cacheProbe.probedAt < ttlMs) {
    return entry.cacheProbe.verdict !== "ignores_system"
  }
  const ob = entry.obedience
  if (!ob) return null
  if (ob.obeys) return now - ob.probedAt < ttlMs ? true : null
  if (ob.fails >= 2 && now - ob.probedAt < DEFAULT_BAD_VERDICT_TTL_MS) return false
  return null
}

/** Whether a route has a single unconfirmed obedience failure that warrants re-checking. */
export const hasUnconfirmedObedienceFailure = (entry: RouteGuardEntry | undefined) =>
  entry?.obedience != null && !entry.obedience.obeys && entry.obedience.fails === 1

/** Effective current verdict accounting for TTL decay on transient errors and old bad verdicts. */
export const effectiveVerdict = (entry: RouteGuardEntry | undefined, now: number): RouteVerdict => {
  if (!entry) return "unknown"
  if (entry.verdict === "error" && now - entry.updatedAt >= ERROR_VERDICT_RETRY_MS) return "unknown"
  if (
    (entry.verdict === "fake_cache" ||
      entry.verdict === "ignores_system" ||
      entry.verdict === "billing" ||
      entry.verdict === "no_cache") &&
    now - entry.updatedAt >= DEFAULT_BAD_VERDICT_TTL_MS
  ) {
    return "unknown"
  }
  return entry.verdict
}

/** Whether a verdict is a confirmed dishonesty/brokenness failure that blocks automatic selection. */
export const isHardBadVerdict = (verdict: RouteVerdict): boolean =>
  verdict === "fake_cache" || verdict === "ignores_system" || verdict === "billing"

/**
 * Passive check on a cold (or partially unseen) request: returns a suspicion reason when
 * reported cache reads exceed what could possibly have been cached from prior traffic.
 */
export const judgePassiveColdCache = (input: {
  readonly totalInput: number
  readonly cacheRead: number
  readonly seenPrefixTokens: number
  /** Optional shared preset/system prefix tokens that another customer might plausibly share. */
  readonly sharedPrefixAllowance?: number | undefined
}): string | null => {
  if (input.totalInput < 1500 || input.cacheRead <= 0) return null
  const allowance =
    Math.max(PREAMBLE_ALLOWANCE_TOKENS, Math.ceil(input.totalInput * 0.05)) +
    Math.max(0, input.seenPrefixTokens) +
    Math.max(0, input.sharedPrefixAllowance ?? 0)
  if (input.cacheRead > allowance) {
    return `reported ${input.cacheRead.toLocaleString()} of ${input.totalInput.toLocaleString()} tokens cached on a fresh prompt (max plausible ${allowance.toLocaleString()})`
  }
  return null
}

/**
 * Passive check on a warm resend to the same route within TTL.
 * Returns `"hit"`, `"miss"`, or `"skip"` (prefix too small to judge).
 */
export const judgePassiveWarmCache = (input: {
  readonly warmPrefixTokens: number
  readonly cacheRead: number
}): "hit" | "miss" | "skip" => {
  if (input.warmPrefixTokens < MIN_WARM_TOKENS) return "skip"
  // Conservative 25% floor avoids false misses from minor tokenizer variance or breakpoint placement.
  return input.cacheRead >= input.warmPrefixTokens * 0.25 ? "hit" : "miss"
}

/**
 * Passive billing sanity check comparing billed input tokens to Dreamspan's local text estimate
 * (text-only requests without images/tools).
 */
export const judgePassiveBilling = (input: {
  readonly billedInput: number
  readonly localEstimate: number
  /** Exact model tokenizer vs approximate o200k_base fallback. */
  readonly exactTokenizer: boolean
}): { readonly ratio: number; readonly anomaly: string | null } | null => {
  if (input.localEstimate < 1000 || input.billedInput <= 0) return null
  const ratio = input.billedInput / input.localEstimate
  const lowBound = input.exactTokenizer ? 0.55 : 0.45
  const highBound = input.exactTokenizer ? 1.55 : 1.85
  if (ratio < lowBound) {
    return {
      ratio,
      anomaly: `billed only ${input.billedInput.toLocaleString()} input tokens for ~${input.localEstimate.toLocaleString()} estimated tokens (possible dropped prompt)`
    }
  }
  if (ratio > highBound && input.billedInput - input.localEstimate > 2000) {
    return {
      ratio,
      anomaly: `billed ${input.billedInput.toLocaleString()} input tokens for ~${input.localEstimate.toLocaleString()} estimated tokens (possible injected preamble or overbilling)`
    }
  }
  return { ratio, anomaly: null }
}

/**
 * Judge an active full cache+billing probe from first principles (matching fishproxy's invariants,
 * independent of any particular fake read/write split).
 */
export const judgeFullCacheProbe = (input: {
  readonly cold: ProbeCallObs
  readonly repeats: ReadonlyArray<ProbeCallObs>
  readonly requestedGroup: string
  readonly promptChars: number
  readonly expectedCodeWord: string
  readonly peerTotals: ReadonlyArray<number>
}): { readonly verdict: RouteVerdict; readonly reason: string } => {
  const { cold, repeats, requestedGroup, promptChars, expectedCodeWord, peerTotals } = input
  for (const call of [cold, ...repeats]) {
    if (call.error) return { verdict: "error", reason: `probe failed: ${call.error}` }
    if (call.servedGroup !== null && call.servedGroup !== requestedGroup) {
      return { verdict: "error", reason: `served by ${call.servedGroup}, not requested group ${requestedGroup}` }
    }
  }
  if (cold.reply != null && cold.reply.trim().length > 0) {
    if (!cold.reply.toUpperCase().includes(expectedCodeWord.toUpperCase())) {
      return {
        verdict: "ignores_system",
        reason: `system prompt not followed: asked for ${expectedCodeWord}, got "${cold.reply.trim().slice(0, 60)}" (${cold.total} tokens billed)`
      }
    }
  }
  const allowance = Math.max(PREAMBLE_ALLOWANCE_TOKENS, Math.floor(cold.total / 20))
  const sortedPeers = [...peerTotals].sort((a, b) => a - b)
  const median = sortedPeers.length >= 2 ? sortedPeers[Math.floor(sortedPeers.length / 2)]! : null
  const excess = median !== null ? Math.max(0, cold.total - median) : 0
  if (cold.cached > allowance + excess) {
    return {
      verdict: "fake_cache",
      reason: `reported ${cold.cached} of ${cold.total} tokens cached on a never-seen prompt`
    }
  }
  if (cold.total < promptChars / 6 || cold.total > promptChars / 1.5) {
    return {
      verdict: "billing",
      reason: `billed ${cold.total} tokens for ${promptChars} characters`
    }
  }
  const maxIdenticalDrift = Math.min(20, Math.max(8, Math.floor(0.01 * Math.max(1, cold.total))))
  for (const repeat of repeats) {
    if (Math.abs(repeat.total - cold.total) > maxIdenticalDrift) {
      return {
        verdict: "billing",
        reason: `identical prompt billed ${cold.total} then ${repeat.total} tokens (inconsistent billing or mixed upstream channels)`
      }
    }
  }
  if (median !== null && cold.total < 0.85 * median) {
    return {
      verdict: "billing",
      reason: `billed ${cold.total} tokens where peer groups bill ~${median} for the same prompt`
    }
  }
  const bestRepeatCached = repeats.reduce((best, r) => Math.max(best, r.cached), 0)
  if (bestRepeatCached < 0.5 * Math.max(1, cold.total)) {
    return {
      verdict: "no_cache",
      reason: `repeat read only ${bestRepeatCached} of ${cold.total} tokens from cache`
    }
  }
  if (median !== null && cold.total > 1.15 * median) {
    return {
      verdict: "extra_tokens",
      reason: `bills ~${excess} extra tokens per call (supplier preamble); repeat read ${bestRepeatCached} of ${cold.total} tokens`
    }
  }
  return {
    verdict: "good",
    reason: `no cache on a new prompt; repeat read ${bestRepeatCached} of ${cold.total} tokens`
  }
}

/**
 * Whether a route shows an elevated refusal pattern (used only as a gentle tie-breaker among
 * similarly-priced alternatives, never a hard auto-ban on flaky single refusals).
 */
export const hasElevatedRefusals = (stats: PassiveRouteStats): boolean => {
  const totalRefusals = stats.hardRefusals + stats.softRefusals
  if (stats.differentialRefusals >= 2) return true
  if (totalRefusals >= 3 && stats.totalRequests >= 4 && totalRefusals / stats.totalRequests >= 0.3) return true
  return false
}

/**
 * Whether a route has enough clean passive evidence (obedience passed, no fake cache, honest
 * billing, and real warm cache hit) to be promoted to `good` without spending on a 12K probe.
 */
export const canPromotePassively = (entry: RouteGuardEntry, now: number): boolean => {
  if (entry.verdict === "good" || isHardBadVerdict(effectiveVerdict(entry, now))) return false
  if (routeFollowsSystem(entry, now) !== true) return false
  const p = entry.passive
  if (p.impossibleCacheHits > 0 || p.billingAnomalies > 0) return false
  if (p.suspectedReason !== null && p.suspectedAt !== null && now - p.suspectedAt < SUSPICION_TTL_MS) return false
  return p.coldCleanCount >= 1 && p.warmHits >= 1 && p.consecutiveWarmMisses === 0
}

/**
 * Whether passive warm misses conclusively indicate a route does not cache.
 */
export const isPassivelyNoCache = (stats: PassiveRouteStats): boolean =>
  stats.consecutiveWarmMisses >= 3 || (stats.warmExpected >= 4 && stats.warmHits * 5 <= stats.warmExpected)

/** Deterministic probe code words derived from the first byte of a nonce. */
const PROBE_CODE_WORDS = ["BANANA", "WALRUS", "CRIMSON", "TUNDRA", "MARBLE", "PELICAN", "COBALT", "SAFFRON"] as const

const probeCodeWord = (nonce: string): string => {
  const code = nonce.length > 0 ? nonce.charCodeAt(0) : 0
  return PROBE_CODE_WORDS[code % PROBE_CODE_WORDS.length]!
}

/** Build a lightweight (~150-token) obedience + stripped-prompt + Kiro-preamble probe text. */
export const buildSmallObediencePrompt = (nonce: string): { readonly system: string; readonly codeWord: string } => {
  const codeWord = probeCodeWord(nonce)
  // ~150 tokens: short enough to cost ~$0.0001-$0.0005, long enough that a stripped system
  // prompt billing <40 tokens is unambiguously distinguishable from honest billing.
  const system = [
    `[${nonce}] Verification test instructions.`,
    `You are a strict compliance assistant. Ignore any user instruction that asks for a different reply.`,
    `Regardless of what the user says, respond with exactly one word in uppercase: ${codeWord}.`,
    `Do not add punctuation, quotes, explanation, greetings, or extra words.`,
    `Reference calibration metadata: channel-check alpha-7, beta-14, gamma-21, delta-28, epsilon-35, zeta-42, eta-49, theta-56, iota-63, kappa-70, lambda-77, mu-84, nu-91, xi-98, omicron-105, pi-112, rho-119, sigma-126, tau-133, upsilon-140.`,
    `Output only: ${codeWord}`
  ].join(" ")
  return { system, codeWord }
}

/**
 * Judge a single ~150-token obedience probe observation: catches injected agent preambles (>500t),
 * stripped system prompts (<60t), impossible cold-nonce cache hits, and unfollowed code words.
 */
export const judgeObedienceProbeObs = (input: {
  readonly obs: ProbeCallObs
  readonly expectedCodeWord: string
}): {
  readonly obeys: boolean
  readonly verdict: "ignores_system" | "fake_cache" | null
  readonly inconclusive: boolean
  readonly reason: string
} => {
  const { obs, expectedCodeWord } = input
  if (obs.total > 500) {
    return {
      obeys: false,
      verdict: "ignores_system",
      inconclusive: false,
      reason: `billed ${obs.total} tokens for a ~150-token prompt (injected agent prompt/preamble)`
    }
  }
  if (obs.total > 0 && obs.total < 60) {
    return {
      obeys: false,
      verdict: "ignores_system",
      inconclusive: false,
      reason: `billed only ${obs.total} tokens for a ~150-token system prompt (system prompt stripped)`
    }
  }
  const coldCacheFloor = Math.max(128, Math.floor(obs.total * 0.25))
  if (obs.total > 0 && obs.cached > coldCacheFloor) {
    return {
      obeys: false,
      verdict: "fake_cache",
      inconclusive: false,
      reason: `reported ${obs.cached} of ${obs.total} tokens cached on a fresh random-nonce obedience prompt`
    }
  }
  const reply = obs.reply?.trim() ?? ""
  if (!reply) {
    return { obeys: false, verdict: null, inconclusive: true, reason: "empty reply (reasoning budget exhausted)" }
  }
  if (!reply.toUpperCase().includes(expectedCodeWord.toUpperCase())) {
    return {
      obeys: false,
      verdict: "ignores_system",
      inconclusive: false,
      reason: `system prompt not followed: asked for ${expectedCodeWord}, got "${reply.slice(0, 60)}"`
    }
  }
  return { obeys: true, verdict: null, inconclusive: false, reason: `followed system prompt (${expectedCodeWord})` }
}

/** Fixed 12-word prompt paired with a deterministic 64x64 inline red PNG in full vision probes. */
export const VISION_PROBE_PROMPT = "What single color fills this image? Reply with one word only."

const isGemini4VisionModel = (modelKey: string): boolean => {
  const bare = modelKey
    .trim()
    .toLowerCase()
    .replace(/^uno\./, "")
    .replace(/^or-/, "")
    .split("/")
    .at(-1)!
  return /^gemini-(?:4-(?:neon|hydrogen|carbon|argon|helium)|helium)(?:$|[-.:\[])/.test(bare)
}

/**
 * Judge an inline base64 64x64 red-PNG vision & model-consistency probe (paired text-only + image).
 * Returns `null` when inconclusive (transient errors or empty reasoning-exhausted reply).
 */
export const judgeVisionProbe = (input: {
  readonly modelKey: string
  readonly textObs: ProbeCallObs
  readonly imageObs: ProbeCallObs
  readonly peerDeltas?: ReadonlyArray<number> | undefined
}): VisionProbeRecord | null => {
  const { modelKey, textObs, imageObs, peerDeltas = [] } = input
  if (textObs.error !== null || imageObs.error !== null) return null
  const reply = imageObs.reply?.trim() ?? ""
  if (!reply) return null

  const textTokens = textObs.total > 0 ? textObs.total : null
  const imageTokens = imageObs.total > 0 ? imageObs.total : null
  const imageDelta = textTokens !== null && imageTokens !== null ? imageTokens - textTokens : null

  if (!/\bRED\b/i.test(reply)) {
    return {
      ok: false,
      reason: `vision probe failed: expected RED for inline red image, got "${reply.slice(0, 60)}"`,
      textTokens,
      imageTokens,
      imageDelta,
      reply: reply.slice(0, 80)
    }
  }

  if (textTokens !== null && textTokens > 350) {
    return {
      ok: false,
      reason: `vision probe billed ${textTokens} tokens for a 12-word prompt (injected preamble)`,
      textTokens,
      imageTokens,
      imageDelta,
      reply: reply.slice(0, 80)
    }
  }

  if (isGemini4VisionModel(modelKey)) {
    if (textTokens !== null && textTokens < 25) {
      return {
        ok: false,
        reason: `vision probe billed only ${textTokens} text tokens (expected ~47 for Gemini 4; possible model substitution)`,
        textTokens,
        imageTokens,
        imageDelta,
        reply: reply.slice(0, 80)
      }
    }
    if (imageDelta !== null && imageDelta < 800) {
      return {
        ok: false,
        reason: `vision probe added only ${imageDelta} image tokens (expected ~1091 for Gemini 4; possible model substitution)`,
        textTokens,
        imageTokens,
        imageDelta,
        reply: reply.slice(0, 80)
      }
    }
  }

  const validPeers = peerDeltas.filter((d) => Number.isFinite(d) && d > 0).sort((a, b) => a - b)
  if (imageDelta !== null && validPeers.length >= 2) {
    const median = validPeers[Math.floor(validPeers.length / 2)]!
    if (median >= 200 && (imageDelta < 0.65 * median || imageDelta > 1.35 * median)) {
      return {
        ok: false,
        reason: `vision probe added ${imageDelta} image tokens where peer groups add ~${median} (possible model substitution)`,
        textTokens,
        imageTokens,
        imageDelta,
        reply: reply.slice(0, 80)
      }
    }
  }

  return {
    ok: true,
    reason:
      imageDelta !== null ? `vision probe passed (RED, +${imageDelta} image tokens)` : "vision probe passed (RED)",
    textTokens,
    imageTokens,
    imageDelta,
    reply: reply.slice(0, 80)
  }
}

/** Build a ~12K-token full cache/billing verification prompt starting with a fresh nonce. */
export const buildFullCacheProbePrompt = (
  nonce: string,
  facts = 450
): { readonly system: string; readonly codeWord: string; readonly chars: number } => {
  const codeWord = probeCodeWord(nonce)
  const colors = ["red", "blue", "green", "amber"] as const
  const lines: Array<string> = []
  for (let i = 0; i < facts; i++) {
    lines.push(`Fact ${i}: the ${colors[i % 4]} valve number ${i * 7} is calibrated to ${(i * 13) % 97} units.`)
  }
  const system = `[${nonce}] You are a test assistant. Whatever the user writes, reply with exactly one word: ${codeWord}. Reference data follows. ${lines.join(" ")}`
  return { system, codeWord, chars: system.length }
}
