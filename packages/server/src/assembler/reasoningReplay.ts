// Earlier replies' own reasoning sent back in a plain chat request (owner, 2026-11-23: "it cannot
// be fixed that native thinking is never sent back. That SHOULD be the default setting"). The
// preset's `reasoning_send_back` names how many recent replies send theirs (0, the default:
// none). A reply keeps what the provider sent (`NativeReasoning`, saved with its final text);
// this stage decides, per reply, whether the provider takes it back and records why not, and
// the request carries the ones it sends (`AssembledRequest.replay`), which `wire.ts` puts on
// the wire. The thinking panels' "Sent to the model" reads the same decision (`ThinkingSends`),
// so it can't disagree with the request. The provider layer's final check (providers/
// thinkingBinding.ts) still runs on the payload as it goes out.
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import { effectiveProviderCompaction } from "@dreamspan/shared/lcmSettings.ts"
import { reasoningSendBack, replySectionsOf } from "@dreamspan/shared/replySections.ts"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import type {
  DepthNoteRef,
  ThinkingHealth,
  ThinkingHealthBlocker,
  ThinkingSend,
  ThinkingSendReason
} from "@dreamspan/shared/thinkingSends.ts"
import { inferHubUpstreamPrefix } from "@dreamspan/shared/inferhubRouting.ts"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import type { ModelId } from "@dreamspan/shared/providers.ts"
import { ANTHROPIC_INLINE_MIN_THRESHOLD, nativeCompactionStrategy } from "../providers/compaction.ts"
import { claudeAlwaysOnThinking } from "../providers/claudeThinking.ts"
import { supportsNativeEphemeralTail } from "../providers/ephemeralTail.ts"
import {
  acceptsUnsignedThinkingTarget,
  isSignedSummaryModelKey,
  isUnsignedThinkingSignature,
  keyOf,
  replayTerms
} from "../providers/thinkingBinding.ts"
import { isOtherSpeakerEntry, speakerIsolatesThinking } from "./knowledge.ts"
import { AssemblySources, need, type AssemblerStage, type Assembly } from "./pipeline.ts"
import type { ModelInput, RequestMessage } from "./types.ts"

/** One reasoning part as pi-ai returned it: its text, and its signature (or the field it came in). */
const NativeReasoningPart = Schema.Struct({
  text: Schema.String,
  signature: Schema.optionalKey(Schema.String),
  redacted: Schema.optionalKey(Schema.Boolean)
})

/** A plain reply's reasoning as the provider sent it, and what it was written after (`version_texts.native_reasoning`). */
export const NativeReasoning = Schema.Struct({
  api: Schema.String,
  kind: Schema.String,
  key: Schema.String,
  connectionId: Schema.String,
  modelId: Schema.String,
  connectionRevision: Schema.optionalKey(Schema.Number),
  /** `requestDigest` of the request the reply answered (without its prefill). */
  prefix: Schema.String,
  /** The same without its last message, when that was the end-of-request message; absent: it wasn't. */
  bare: Schema.optionalKey(Schema.String),
  /** The effort pi-ai recorded it was written at (`providerThinkingLevel`), part of its prefix where sent. */
  level: Schema.optionalKey(Schema.String),
  parts: Schema.Array(NativeReasoningPart),
  /** Google Gemini `thoughtSignature` attached to the assistant's text part (B6). */
  textSignature: Schema.optionalKey(Schema.String),
  /** Plain-text OpenAI-compatible field name (`reasoning_content` vs `reasoning`) recorded from the reply (B8). */
  field: Schema.optionalKey(Schema.String),
  /** The provider layer's record of the payload it answered (thinkingBinding.ts `ThinkingRecord`). */
  record: Schema.optionalKey(Schema.Unknown)
})
export type NativeReasoning = typeof NativeReasoning.Type

const decodeNative = Schema.decodeUnknownOption(Schema.fromJsonString(NativeReasoning))

/** Reasoning a request sends back on one of its messages (an index into `messages`). */
export interface ReplayedReasoning {
  readonly message: number
  /** `signed`: as the provider's own blocks; `text`: in the field the provider takes plain reasoning in. */
  readonly form: "signed" | "text"
  readonly native: NativeReasoning
}

/** What a message contributes to a prefix: role, name, text, images, and any `clearAt` marker. */
const row = (message: RequestMessage) =>
  JSON.stringify([
    message.role,
    message.name ?? null,
    message.content,
    (message.images ?? []).filter((image) => image.estimate?.sent !== false).map((i) => i.sha256 ?? i.mediaId),
    ...(message.clearAt !== undefined ? [message.clearAt] : [])
  ])

/** The digest of a request's messages, all of them: what a reply to it was written after. */
export const requestDigest = (messages: ReadonlyArray<RequestMessage>) => {
  const hash = createHash("sha256")
  for (const message of messages) hash.update(row(message)).update("\n")
  return hash.digest("hex")
}

/** `digests[i]`: the digest of messages before `i`, as `requestDigest` of `messages.slice(0, i)`. */
const prefixDigests = (messages: ReadonlyArray<RequestMessage>, wanted: ReadonlySet<number>) => {
  const hash = createHash("sha256")
  const out = new Map<number, string>()
  for (let i = 0; i <= messages.length; i++) {
    if (wanted.has(i)) out.set(i, hash.copy().digest("hex"))
    if (i < messages.length) hash.update(row(messages[i]!)).update("\n")
  }
  return out
}

/** A provider's terms for earlier replies' reasoning. */
export interface ReasoningReplayRule {
  readonly id: string
  readonly appliesTo: (model: ModelInput) => boolean
  /**
   * How it takes this reasoning, going to `model`: as signed blocks (`bound`: only while what
   * preceded the reply is what it was written after, and as an unbroken run, checked against the
   * request), as plain text, or not, and why. Only what the provider itself checks.
   */
  readonly accepts: (
    native: NativeReasoning,
    model: ModelInput
  ) =>
    | { readonly form: "signed"; readonly bound: boolean }
    | { readonly form: "text" }
    | { readonly form: "none"; readonly reason: ThinkingSendReason }
}

/** Written by the model it goes to, on that connection: a signature is the account's and model's. */
const sameWriter = (native: NativeReasoning, model: ModelInput) =>
  native.connectionId === model.connectionId &&
  native.api === model.api &&
  native.modelId === model.modelId &&
  native.key === model.key

/** Signed reasoning from the same writer, bound to its prefix where the provider binds it. */
const signedTerms = (native: NativeReasoning, model: ModelInput) =>
  sameWriter(native, model)
    ? { form: "signed" as const, bound: replayTerms(model).prefix }
    : { form: "none" as const, reason: "model" as const }

/** Real unsigned chain-of-thought (never cryptographically signed or summarized thinking). */
const isUnsignedThinking = (native: NativeReasoning): boolean =>
  native.api === "openai-completions" &&
  !isSignedSummaryModelKey(native.key) &&
  native.textSignature === undefined &&
  native.parts.some((part) => part.text.trim() !== "") &&
  native.parts.every((part) => !part.redacted && isUnsignedThinkingSignature(part.signature))

const signed = (native: NativeReasoning) =>
  native.parts.length > 0 && native.parts.every((part) => (part.signature ?? "").trim() !== "")

const responsesItem = (signature: string | undefined) => {
  try {
    const item: unknown = JSON.parse(signature ?? "")
    return (
      typeof item === "object" &&
      item !== null &&
      (item as Record<string, unknown>).type === "reasoning" &&
      typeof (item as Record<string, unknown>).encrypted_content === "string" &&
      // The provider checks the item under its own id.
      typeof (item as Record<string, unknown>).id === "string"
    )
  } catch {
    return false
  }
}

/** OpenRouter's structured `reasoning_details`, when the reply came with them. */
export const reasoningDetails = (native: NativeReasoning): ReadonlyArray<unknown> | undefined => {
  for (const part of native.parts) {
    try {
      const parsed: unknown = JSON.parse(part.signature ?? "")
      if (Array.isArray(parsed) && parsed.length > 0) return parsed
    } catch {
      // Not details: the name of the field the text came in.
    }
  }
  return undefined
}

/**
 * Sources (2026-11-23; thinkingBinding.ts `replayTerms`): Anthropic Messages takes earlier
 * thinking blocks back from the model that wrote them; bound-thinking models (claudeThinking.ts
 * `claudeBoundThinking`) only with everything before each unchanged and as an unbroken run,
 * earlier models with any history before them while the signature is intact. OpenAI Responses
 * takes its encrypted reasoning items with any history, intact under their own item ids, and
 * another model ignores them. OpenRouter documents `reasoning` (plain text, `reasoning_content`
 * an alias) and `reasoning_details` on assistant messages (taken as bound). DeepSeek ignores
 * `reasoning_content` in a request without tools; Google documents no way to send thought
 * summaries back. Others: not sent.
 */
const builtinReplayRules: ReadonlyArray<ReasoningReplayRule> = [
  {
    id: "anthropic-messages",
    appliesTo: (model) => model.api === "anthropic-messages",
    accepts: (native, model) => (signed(native) ? signedTerms(native, model) : { form: "none", reason: "provider" })
  },
  {
    id: "openai-responses",
    appliesTo: (model) => model.api === "openai-responses",
    accepts: (native, model) =>
      native.parts.length > 0 && native.parts.every((part) => responsesItem(part.signature))
        ? signedTerms(native, model)
        : { form: "none", reason: "provider" }
  },
  {
    id: "openrouter",
    appliesTo: (model) =>
      (model.kind === "openrouter" ||
        model.kind === "unorouter" ||
        model.kind === "inferhub" ||
        model.kind === "naga") &&
      model.api === "openai-completions",
    accepts: (native, model) => {
      if (sameWriter(native, model)) {
        if (reasoningDetails(native)) return { form: "signed", bound: replayTerms(model).prefix }
        return native.parts.some((part) => part.text.trim() !== "")
          ? { form: "text" }
          : { form: "none", reason: "provider" }
      }
      if (acceptsUnsignedThinkingTarget(model) && isUnsignedThinking(native)) return { form: "text" }
      return { form: "none", reason: "model" }
    }
  },
  {
    id: "google-generative-ai",
    appliesTo: (model) => model.api === "google-generative-ai",
    accepts: (native, model) =>
      signed(native) || (native.textSignature !== undefined && native.textSignature.trim() !== "")
        ? signedTerms(native, model)
        : { form: "none", reason: "provider" }
  },
  {
    id: "deepseek",
    appliesTo: (model) => model.kind === "deepseek",
    accepts: (native, model) => {
      if (sameWriter(native, model)) {
        return native.parts.some((part) => part.text.trim() !== "")
          ? { form: "text" }
          : { form: "none", reason: "provider" }
      }
      if (isUnsignedThinking(native)) return { form: "text" }
      return { form: "none", reason: "model" }
    }
  },
  {
    id: "openai-compatible",
    appliesTo: (model) =>
      model.kind === "openai-chat" && model.provider !== "openai" && model.api === "openai-completions",
    accepts: (native, model) => {
      if (sameWriter(native, model)) {
        return native.parts.some((part) => part.text.trim() !== "")
          ? { form: "text" }
          : { form: "none", reason: "provider" }
      }
      if (acceptsUnsignedThinkingTarget(model) && isUnsignedThinking(native)) return { form: "text" }
      return { form: "none", reason: "model" }
    }
  }
]

/** Each version's message in the request, when it's a standalone assistant message. */
const messageOf = (assembly: Assembly) => {
  const messages = need(assembly, "messages")
  const at = new Map<string, number | "merged" | "user_role">()
  messages.forEach((message, i) => {
    const versions = new Set<string>()
    let other = false
    for (const p of message.pieces) {
      const source = assembly.pieces[p]?.source
      if (source?.kind === "message") versions.add(source.version)
      else other = true
    }
    for (const version of versions) {
      const multi = at.has(version) || versions.size > 1
      at.set(version, multi ? "merged" : message.role !== "assistant" ? "user_role" : other ? "merged" : i)
    }
  })
  return at
}

/** How many versions a read asks about at once, newest first, until the last N are found. */
const BATCH = 64

/** Extract the provider-canonical key for a stored signature (matching `thinkingBinding.ts`). */
const signatureKeyOf = (signature: string, api: string): string => {
  if (api === "openai-responses") {
    try {
      const parsed = JSON.parse(signature) as { readonly encrypted_content?: unknown }
      if (typeof parsed?.encrypted_content === "string" && parsed.encrypted_content.length > 0) {
        return keyOf(parsed.encrypted_content)
      }
    } catch {
      // Fall through to raw signature hashing.
    }
  }
  return keyOf(signature)
}

/**
 * A reply's last signed block as the provider layer keys it (thinkingBinding.ts `signed`), and
 * the last one its request carried (its record's `prev`): the block it followed.
 */
const chainOf = (native: NativeReasoning) => {
  const details = native.api === "openai-completions" ? reasoningDetails(native) : undefined
  const last = details
    ? keyOf(JSON.stringify(details))
    : native.parts.flatMap((part) => (part.signature ? [signatureKeyOf(part.signature, native.api)] : [])).at(-1)
  const prev = (native.record as { readonly prev?: unknown } | undefined)?.prev
  return { last, prev: typeof prev === "string" ? prev : null }
}

const LEFT_OUT: Partial<Record<ThinkingSendReason, (n: number) => string>> = {
  changed: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: the request before it changed since it was written, so the provider would refuse it.`,
  end: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: this model takes it only with everything before it unchanged, and the end-of-request text it was written after isn't kept in the history.`,
  chain: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: this model takes earlier reasoning only as an unbroken run, and a later reply's reasoning it was followed by isn't sent.`,
  model: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: another model or connection wrote it.`,
  provider: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: this provider doesn't take it.`,
  ignored: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: this provider ignores it.`,
  unrecorded: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: it was edited, continued, imported or written in a tool run.`,
  merged: (n) =>
    `Reasoning from ${n === 1 ? "an earlier reply" : `${n} earlier replies`} wasn't sent back: its message is joined with others in this request.`
}

/**
 * The `reasoning-replay` stage, after `request` and `images`: the last N replies of the card
 * being written that have reasoning (as the tagged-thinking send-back counts, ST's
 * `max_additions`), each sent back when the user didn't hide it and the provider takes it, on
 * the terms the provider itself checks (the rules). Signed reasoning a provider binds also needs
 * everything before its reply unchanged, and the bound ones sent must be an unbroken run: from
 * the newest that fits, each older one only while it is the block the next one followed. A tool
 * run starts from the replies' text, and a summary sees their text only. Records the
 * tagged-thinking decisions of `reply-sections` beside its own.
 */
const MULTI_UPSTREAM_ROUTERS = new Set([
  "openrouter",
  "openrouter-responses",
  "unorouter",
  "unorouter-anthropic",
  "inferhub",
  "inferhub-anthropic",
  "inferhub-responses",
  "inferhub-google",
  "naga",
  "naga-anthropic",
  "naga-responses"
])

const unpinnedRouterMessage = (model: ModelInput): string | null => {
  if (!MULTI_UPSTREAM_ROUTERS.has(model.kind)) return null
  if (model.kind === "openrouter" || model.kind === "openrouter-responses") {
    const routing = model.settings?.routing as
      { readonly only?: ReadonlyArray<string>; readonly allow_fallbacks?: boolean } | undefined
    if (routing?.only?.length === 1 && routing.allow_fallbacks === false) return null
    return "Unpinned OpenRouter routing can hop upstream providers between turns and drop signed thinking blocks. Pin a single upstream provider with fallbacks disabled in Model Settings for consistent preservation."
  }
  if (model.kind === "unorouter" || model.kind === "unorouter-anthropic") {
    const uno = model.settings?.unorouter as
      { readonly routingMode?: string; readonly only?: ReadonlyArray<string> } | undefined
    if (uno?.routingMode !== "auto" && uno?.only?.length === 1) return null
    return "Unpinned UnoRouter routing can hop upstream groups between turns and drop signed thinking blocks. Pin a single group in Model Settings for consistent preservation."
  }
  if (
    model.kind === "inferhub" ||
    model.kind === "inferhub-anthropic" ||
    model.kind === "inferhub-responses" ||
    model.kind === "inferhub-google"
  ) {
    if (inferHubUpstreamPrefix(model.key) !== null) return null
    return "This bare InferHub alias routes dynamically across marketplace upstreams and may drop signed thinking when providers switch. Use a prefixed upstream model ID (e.g. `cc/...`) to pin a single upstream."
  }
  return "This multi-upstream router selects providers dynamically and cannot hard-pin a single upstream; signed thinking may be dropped if requests hop providers between turns."
}

/**
 * Partitions non-hidden thinking decisions (newest-first) around the newest unbroken preserved run
 * at the tail so a clean post-reset chain resets the Thinking Health reference point instead of
 * permanently nagging about older pre-reset turns.
 */
const partitionThinkingDecisions = (
  newestFirst: ReadonlyArray<{ readonly versionId: string; readonly sent: boolean }>,
  msgNumberByVersion: ReadonlyMap<string, number>
): {
  readonly preservedCount: number
  readonly totalCount: number
  readonly activeDroppedCount: number
  readonly historicalDroppedCount: number
  readonly preservedSinceNumber: number | null
} => {
  const totalCount = newestFirst.length
  const preservedCount = newestFirst.filter((d) => d.sent).length
  if (totalCount === 0) {
    return {
      preservedCount: 0,
      totalCount: 0,
      activeDroppedCount: 0,
      historicalDroppedCount: 0,
      preservedSinceNumber: null
    }
  }
  let leadingPreserved = 0
  while (leadingPreserved < newestFirst.length && newestFirst[leadingPreserved]!.sent) {
    leadingPreserved++
  }
  if (leadingPreserved > 0) {
    const historicalDroppedCount = newestFirst.slice(leadingPreserved).filter((d) => !d.sent).length
    const oldestActive = newestFirst[leadingPreserved - 1]!
    const preservedSinceNumber =
      historicalDroppedCount > 0 ? (msgNumberByVersion.get(oldestActive.versionId) ?? null) : null
    return {
      preservedCount,
      totalCount,
      activeDroppedCount: 0,
      historicalDroppedCount,
      preservedSinceNumber
    }
  }
  const activeDroppedCount = newestFirst.filter((d) => !d.sent).length
  return {
    preservedCount,
    totalCount,
    activeDroppedCount,
    historicalDroppedCount: 0,
    preservedSinceNumber: null
  }
}

const buildThinkingHealth = (input: {
  readonly assembly: Assembly
  readonly isWorkshop: boolean
  readonly resolved: ReturnType<typeof resolveThinkingPreservation>
  readonly model: ModelInput | null
  readonly preservedCount: number
  readonly totalCount: number
  readonly activeDroppedCount: number
  readonly historicalDroppedCount: number
  readonly preservedSinceNumber: number | null
}): ThinkingHealth => {
  const {
    assembly,
    isWorkshop,
    resolved,
    model,
    preservedCount,
    totalCount,
    activeDroppedCount,
    historicalDroppedCount,
    preservedSinceNumber
  } = input
  const binding = model?.thinkingBinding ?? "unbound"
  const bindingSource = model?.thinkingBindingSource ?? "unknown"
  const blockers: Array<ThinkingHealthBlocker> = []
  const summariesEnabled = Boolean(assembly.state?.lcm?.enabled)
  const loreBelowHistory = assembly.mode?.loreBelowHistory ?? assembly.state?.loreBelowHistory ?? true
  const depthNotes: Array<DepthNoteRef> = (assembly.notes ?? [])
    .filter(
      (
        n
      ): n is typeof n & {
        readonly doc: typeof n.doc & {
          readonly placement: {
            readonly mode: "depth"
            readonly depth: number
            readonly role?: "system" | "user" | "assistant"
          }
        }
      } => n.doc.placement.mode === "depth" && n.doc.placement.depth > 0
    )
    .map((n) => ({
      entity: n.entity as EntityId,
      title: n.doc.title.trim() || "Note",
      depth: n.doc.placement.depth,
      role: n.doc.placement.role ?? "system"
    }))

  if (resolved.mode !== "off" && model) {
    const presetEffort = assembly.preset?.doc?.samplers?.reasoning_effort?.trim().toLowerCase()
    const modelEffort = model.settings?.samplers?.reasoning_effort?.trim().toLowerCase()
    const effectiveEffort = modelEffort ?? presetEffort
    const alwaysOn = model.api === "anthropic-messages" && claudeAlwaysOnThinking(model.key, model.catalogKey)
    if (
      model.mapping?.reasoning === false ||
      (!alwaysOn && (effectiveEffort === "off" || effectiveEffort === "none"))
    ) {
      blockers.push({
        code: "reasoning_disabled",
        severity: "warning",
        message:
          model.mapping?.reasoning === false
            ? alwaysOn
              ? `Reasoning is disabled in settings for ${model.key}, so thinking effort and display controls are skipped.`
              : `Reasoning is disabled or unsupported for ${model.key}, so no thinking blocks will be generated.`
            : `Reasoning effort is turned off (${effectiveEffort}) on the active preset or model, so no thinking blocks will be generated.`
      })
    }
    if (binding === "prefix_bound") {
      // Only `depth > 0` notes slide across prior assistant turns (`depth: 0` rides in the ephemeral tail).
      if (depthNotes.length > 0) {
        blockers.push({
          code: "sliding_note",
          severity: "warning",
          message:
            depthNotes.length === 1
              ? `Note “${depthNotes[0]!.title}” is placed at depth ${depthNotes[0]!.depth} and slides past earlier replies each turn, breaking prefix-locked thinking.`
              : `${depthNotes.length} notes are placed at depth > 0 and slide past earlier replies each turn, breaking prefix-locked thinking.`
        })
      }
      if (!loreBelowHistory && (assembly.lorebooks?.length ?? 0) > 0) {
        blockers.push({
          code: "lore_above_history",
          severity: "warning",
          message:
            "Lorebooks are placed above history, so newly triggered entries shift the prefix and drop signed thinking."
        })
      }
      // Volatile tail warnings apply only on prefix-bound models that lack native ephemeral tail routing
      // (Anthropic Claude 4.8/5.x `clear_at` and OpenAI GPT-6.2+ `instructions` handle tails natively).
      const placedMessages = assembly.messages ?? []
      const hasVolatileTail = placedMessages.some(
        (m) =>
          m.kind === "volatile" &&
          m.clearAt === undefined &&
          m.pieces.some((p) => {
            const src = assembly.pieces[p]?.source
            return src?.kind === "preset"
          })
      )
      if (hasVolatileTail && !supportsNativeEphemeralTail(model)) {
        blockers.push({
          code: "volatile_tail",
          severity: "warning",
          message:
            "This preset appends a disappearing end-of-request prompt after history, which breaks prefix-locked thinking on models without native ephemeral tail support."
        })
      }
      const routerWarning = unpinnedRouterMessage(model)
      if (routerWarning) {
        blockers.push({
          code: "unpinned_router",
          severity: "warning",
          message: routerWarning
        })
      }
    }
    const strategy = nativeCompactionStrategy(model)
    if (!isWorkshop && !summariesEnabled) {
      blockers.push({
        code: "summaries_off",
        severity: "warning",
        message:
          "Summaries are off. Without compaction, long chats drop older turns or elide tool results, resetting signed thinking."
      })
    } else if (summariesEnabled && assembly.lcmSettings) {
      if (assembly.lcmSettings.providerCompaction === "lcm" && strategy !== null && binding === "prefix_bound") {
        blockers.push({
          code: "lcm_forced",
          severity: "info",
          message:
            "Compaction is forced to Dreamspan LCM. Switch Compaction mode to Auto or Provider-native in Summaries to preserve signed thinking across compaction."
        })
      }
      const useNative = effectiveProviderCompaction(assembly.lcmSettings.providerCompaction, resolved.mode)
      const rawThreshold = assembly.lcmRecent?.maximum ?? assembly.lcmSettings.recentMax
      if (
        useNative &&
        strategy?.mode === "inline_threshold" &&
        strategy.format === "anthropic_compaction" &&
        rawThreshold < ANTHROPIC_INLINE_MIN_THRESHOLD
      ) {
        blockers.push({
          code: "threshold_clamped_50k",
          severity: "info",
          message: `Anthropic threshold compaction on OpenRouter enforces a 50,000-token minimum trigger (your Recent maximum is ${rawThreshold.toLocaleString("en-US")}).`
        })
      }
    }
    if (assembly.elidedToolResults) {
      blockers.push({
        code: "non_lcm_elision",
        severity: "warning",
        message: "Older tool results were elided in place because Summaries are off, resetting earlier signed thinking."
      })
    }
    if (activeDroppedCount > 0) {
      blockers.push({
        code: "thinking_dropped",
        severity: "warning",
        message: `${activeDroppedCount === 1 ? "1 earlier reply's" : `${activeDroppedCount} earlier replies'`} thinking cannot be sent to this model. Undo the edit, fix the setting and swipe, or fork from before the break to recover.`
      })
    } else if (historicalDroppedCount > 0 && preservedCount > 0) {
      blockers.push({
        code: "thinking_reset_history",
        severity: "info",
        message: `${historicalDroppedCount === 1 ? "1 older turn" : `${historicalDroppedCount} older turns`} before a reset${preservedSinceNumber !== null ? ` at #${preservedSinceNumber}` : ""} ${historicalDroppedCount === 1 ? "is" : "are"} excluded.`
      })
    }
  }

  let compactionActive: ThinkingHealth["compactionActive"] = "none"
  let compactionNote: string | null = null
  if (assembly.providerCompaction) {
    if (assembly.providerCompaction.degraded) {
      compactionActive = "degraded"
      compactionNote = `Using readable text from an earlier ${assembly.providerCompaction.providerKind} compaction on ${model?.key ?? "this model"}.`
      blockers.push({
        code: "compaction_handoff",
        severity: "info",
        message: compactionNote
      })
    } else {
      compactionActive = "native"
      compactionNote =
        assembly.providerCompaction.format === "anthropic_compaction"
          ? "Anthropic signed compaction active — kept-turn thinking stays valid."
          : "OpenAI encrypted compaction active."
    }
  } else if ((assembly.lcm?.summaries.length ?? 0) > 0) {
    compactionActive = "lcm"
    compactionNote = "Dreamspan LCM summaries active."
  }

  return {
    mode: resolved.mode,
    lastN: resolved.lastN,
    continuity: resolved.continuity,
    preservedCount,
    totalCount,
    ...(preservedSinceNumber !== null ? { preservedSinceNumber } : {}),
    ...(historicalDroppedCount > 0 ? { historicalDroppedCount } : {}),
    binding,
    bindingSource,
    modelId: (model?.modelId as ModelId | undefined) ?? null,
    modelKey: model?.key ?? null,
    providerKind: model?.kind ?? null,
    compactionActive,
    compactionNote,
    summariesEnabled,
    loreBelowHistory,
    ...(depthNotes.length > 0 ? { depthNotes } : {}),
    blockers
  }
}

export const reasoningReplayStage = (
  rules: ReadonlyArray<ReasoningReplayRule> = builtinReplayRules
): AssemblerStage => ({
  id: "reasoning-replay",
  run: (assembly) =>
    Effect.gen(function* () {
      const settings = replySectionsOf(need(assembly, "preset").doc)
      const summary = !!assembly.request.summaryJob || !!assembly.request.summarizing
      const isWorkshop = Boolean(assembly.request.agent?.workshop || assembly.request.summaryJob?.workshop)
      const baseResolved = resolveThinkingPreservation(
        isWorkshop,
        assembly.state?.thinkingSettings,
        assembly.thinkingDefaults,
        reasoningSendBack(settings)
      )
      const stageAgent = assembly.request.agent
      const plainOverrides = assembly.request.thinkingOverrides
      const resolved = {
        ...baseResolved,
        ...(plainOverrides?.continuity !== undefined ? { continuity: plainOverrides.continuity } : {}),
        ...(plainOverrides?.mode !== undefined ? { mode: plainOverrides.mode } : {}),
        ...(plainOverrides?.lastN !== undefined ? { lastN: plainOverrides.lastN } : {}),
        ...(stageAgent?.stageContinuity !== undefined ? { continuity: stageAgent.stageContinuity } : {}),
        ...(stageAgent?.stageThinkingMode !== undefined ? { mode: stageAgent.stageThinkingMode } : {}),
        ...(stageAgent?.stageThinkingLastN !== undefined ? { lastN: stageAgent.stageThinkingLastN } : {})
      }
      const persistentTrace = isWorkshop || resolved.continuity === "persistent"
      const toolRun = !!assembly.request.agent && assembly.request.agent.allowPrefill !== true && !persistentTrace
      const n = summary
        ? 0
        : resolved.mode === "off"
          ? 0
          : resolved.mode === "all"
            ? 10_000
            : Math.max(0, resolved.lastN)
      const sections = summary ? 0 : settings.send_back
      const items: Array<ThinkingSend> = [...(assembly.thinkingSent ?? [])]
      const model = assembly.model
      const msgNumberByVersion = new Map<string, number>(
        (assembly.resolved ?? []).map(({ entry }) => [entry.versionId, entry.depth + 1])
      )

      // Workshop / persistent rollout thinking evaluation: thinking blocks for tool-run turns live
      // inside each assistant message's replayed `workshopHistory` trace rather than `version_texts.native_reasoning`.
      const workshopAssistantHasThinking = (m: {
        readonly role: string
        readonly api?: string
        readonly content:
          | string
          | ReadonlyArray<{
              readonly type: string
              readonly textSignature?: string
              readonly thoughtSignature?: string
            }>
      }): boolean =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some(
          (p) =>
            p.type === "thinking" ||
            (m.api === "google-generative-ai" &&
              ((p.type === "text" && typeof p.textSignature === "string" && p.textSignature.trim() !== "") ||
                (p.type === "toolCall" && typeof p.thoughtSignature === "string" && p.thoughtSignature.trim() !== "")))
        )
      const hasStoredReasoning = (
        found: { readonly reasoning: boolean; readonly native: string | null } | undefined
      ): boolean => {
        if (!found) return false
        if (found.reasoning) return true
        if (found.native === null) return false
        const decoded = decodeNative(found.native)
        if (decoded._tag !== "Some") return true
        return (
          decoded.value.parts.length > 0 ||
          (model?.api === "google-generative-ai" &&
            decoded.value.textSignature !== undefined &&
            decoded.value.textSignature.trim() !== "")
        )
      }
      const traceDecisionsOldestFirst: Array<{ readonly versionId: string; readonly sent: boolean }> = []
      const traceVersions = new Set<string>()
      const sources = yield* AssemblySources
      const isolateSpeaker = speakerIsolatesThinking(assembly)
      if (persistentTrace && !summary) {
        const result = need(assembly, "result")
        const placedMessages = need(assembly, "messages")
        const resolvedEntries = need(assembly, "resolved")
        const entryByVersion = new Map(resolvedEntries.map(({ entry }) => [entry.versionId, entry]))
        const placedVersionIds = new Set<string>()
        const assistantPlacedVersionIds = new Set<string>()
        const orderedAssistantVersions: Array<string> = []
        const seenOrder = new Set<string>()
        for (const msg of placedMessages) {
          for (const p of msg.pieces) {
            const s = assembly.pieces[p]?.source
            if (s?.kind !== "message") continue
            placedVersionIds.add(s.version)
            if (msg.role === "assistant") {
              assistantPlacedVersionIds.add(s.version)
              const entry = entryByVersion.get(s.version)
              const otherSpeaker = isolateSpeaker && entry !== undefined && isOtherSpeakerEntry(assembly, entry)
              if (!otherSpeaker && !seenOrder.has(s.version)) {
                seenOrder.add(s.version)
                orderedAssistantVersions.push(s.version)
              }
            }
          }
        }
        const rankFromEndByVersion = new Map<string, number>()
        orderedAssistantVersions.forEach((vid, idx) =>
          rankFromEndByVersion.set(vid, orderedAssistantVersions.length - 1 - idx)
        )
        for (const { entry } of resolvedEntries) {
          const versionId = entry.versionId
          if (!placedVersionIds.has(versionId)) continue
          if (!entry.workshopHistory?.length) continue
          const rawHadThinking = entry.workshopHistory.some((m) => workshopAssistantHasThinking(m))
          if (!rawHadThinking) continue
          traceVersions.add(versionId)
          const otherSpeaker = isolateSpeaker && isOtherSpeakerEntry(assembly, entry)
          const rankFromEnd = rankFromEndByVersion.get(versionId)
          const omittedByLastN =
            !otherSpeaker && resolved.mode === "last_n" && rankFromEnd !== undefined && rankFromEnd >= resolved.lastN
          if (omittedByLastN) continue
          const hidden = Boolean(entry.thinkingHidden?.includes("reasoning"))
          const isAssistantPlaced = assistantPlacedVersionIds.has(versionId)
          const keptThinking =
            isAssistantPlaced &&
            !otherSpeaker &&
            placedMessages.some((m) => {
              if (m.role !== "assistant" || m.workshopMessage?.role !== "assistant") return false
              if (!workshopAssistantHasThinking(m.workshopMessage)) return false
              const matchesVersion = m.pieces.some((p) => {
                const s = assembly.pieces[p]?.source
                return s?.kind === "message" && s.version === versionId
              })
              if (!matchesVersion) return false
              // Verify signed thinkingRecord belongs to the active model & connection so model/connection
              // switches accurately report dropped thinking in Thinking Health & thinkingStatus.
              const rec = (
                m.workshopMessage as {
                  readonly thinkingRecord?: { readonly connectionId?: string; readonly modelId?: string }
                }
              ).thinkingRecord
              if (rec && model && (rec.connectionId !== model.connectionId || rec.modelId !== model.modelId)) {
                return false
              }
              return true
            })
          if (hidden) {
            items.push({
              versionId: versionId as ThinkingSend["versionId"],
              part: "reasoning",
              sent: false,
              reason: "hidden"
            })
          } else if (keptThinking && n > 0) {
            traceDecisionsOldestFirst.push({ versionId, sent: true })
            items.push({
              versionId: versionId as ThinkingSend["versionId"],
              part: "reasoning",
              sent: true,
              reason: "sent"
            })
          } else if (n > 0) {
            const reason: ThinkingSendReason = !isAssistantPlaced
              ? "user_role"
              : otherSpeaker
                ? "speaker"
                : entry.workshopEdited && assembly.request.agent?.stageKind !== "stage"
                  ? "unrecorded"
                  : "model"
            if (reason !== "user_role" && reason !== "speaker")
              traceDecisionsOldestFirst.push({ versionId, sent: false })
            items.push({ versionId: versionId as ThinkingSend["versionId"], part: "reasoning", sent: false, reason })
          }
        }
        if (isWorkshop) {
          // Workshop replies inside the active history window whose visible reasoning has no replayable
          // thinking block in `workshopHistory` (e.g. stopped/aborted turns without signatures, nudged
          // turns, unsigned non-completions thinking, or plain/continued turns) still belong in `items`
          // so the UI reports `unrecorded`/`hidden` instead of falsely claiming they are outside the window.
          if (n > 0 && sources.nativeReasoning) {
            const uncategorized = resolvedEntries
              .map(({ entry }) => entry)
              .filter((entry) => placedVersionIds.has(entry.versionId) && !traceVersions.has(entry.versionId))
            for (let from = 0; from < uncategorized.length; from += BATCH) {
              const batch = uncategorized.slice(from, from + BATCH)
              const read = new Map(
                (yield* sources.nativeReasoning(batch.map((entry) => entry.versionId))).map((row) => [
                  row.versionId,
                  row
                ])
              )
              for (const entry of batch) {
                const found = read.get(entry.versionId)
                if (!hasStoredReasoning(found)) continue
                const rankFromEnd = rankFromEndByVersion.get(entry.versionId)
                if (resolved.mode === "last_n" && rankFromEnd !== undefined && rankFromEnd >= resolved.lastN) continue
                if (entry.thinkingHidden?.includes("reasoning")) {
                  items.push({
                    versionId: entry.versionId as ThinkingSend["versionId"],
                    part: "reasoning",
                    sent: false,
                    reason: "hidden"
                  })
                } else {
                  if (entry.side === "assistant")
                    traceDecisionsOldestFirst.push({ versionId: entry.versionId, sent: false })
                  items.push({
                    versionId: entry.versionId as ThinkingSend["versionId"],
                    part: "reasoning",
                    sent: false,
                    reason: "unrecorded"
                  })
                }
              }
            }
          }
          const stats = partitionThinkingDecisions([...traceDecisionsOldestFirst].reverse(), msgNumberByVersion)
          const health = buildThinkingHealth({
            assembly,
            isWorkshop,
            resolved,
            model: model ?? null,
            ...stats
          })
          assembly.thinkingSends = {
            sections,
            reasoning: n,
            mode: resolved.mode,
            items,
            health
          }
          if (n > 0) assembly.result = { ...result, replayReasoning: true }
          return assembly
        }
      }

      const explicitThinking = Boolean(assembly.state?.thinkingSettings) || Boolean(assembly.providerCompaction)
      const finish = (plainNewestFirst: ReadonlyArray<{ readonly versionId: string; readonly sent: boolean }> = []) => {
        // Combine plain RP and persistent trace decisions ordered newest-first by path depth.
        const combined = [...plainNewestFirst, ...[...traceDecisionsOldestFirst].reverse()].sort(
          (a, b) => (msgNumberByVersion.get(b.versionId) ?? 0) - (msgNumberByVersion.get(a.versionId) ?? 0)
        )
        const stats = partitionThinkingDecisions(combined, msgNumberByVersion)
        if (n > 0 || sections > 0 || explicitThinking || traceVersions.size > 0) {
          const health = !summary
            ? buildThinkingHealth({
                assembly,
                isWorkshop,
                resolved,
                model: model ?? null,
                ...stats
              })
            : undefined
          assembly.thinkingSends = {
            sections,
            reasoning: n,
            mode: resolved.mode,
            ...(toolRun && n > 0 ? { toolRun: true } : {}),
            items,
            ...(health ? { health } : {})
          }
        }
      }
      // Every request of a chat that sends reasoning back is built so a later one can repeat it.
      if (n > 0 && !toolRun) assembly.result = { ...need(assembly, "result"), replayReasoning: true }
      // Non-reply workflow stages never read `version_texts.native_reasoning` (which belongs to Writer).
      if (n === 0 || toolRun || !model || !sources.nativeReasoning || assembly.request.agent?.stageKind === "stage")
        return (finish(), assembly)
      const at = messageOf(assembly)
      const placedPlain = need(assembly, "resolved")
        .map(({ entry }) => entry)
        .filter((entry) => !traceVersions.has(entry.versionId) && at.has(entry.versionId))
      const userRoleEntries = placedPlain.filter((entry) => at.get(entry.versionId) === "user_role")
      const otherSpeakerEntries = isolateSpeaker
        ? placedPlain.filter((entry) => at.get(entry.versionId) !== "user_role" && isOtherSpeakerEntry(assembly, entry))
        : []
      const otherSpeakerIds = new Set(otherSpeakerEntries.map((entry) => entry.versionId))
      // Newest first across eligible assistant-role messages: in shared contexts, all speakers share
      // one continuous prefix-bound chain; in separate contexts or card-swap, isolate to the speaking
      // character so private thoughts never leak across characters or trigger false prefix breaks.
      const candidates = placedPlain
        .filter((entry) => at.get(entry.versionId) !== "user_role" && !otherSpeakerIds.has(entry.versionId))
        .reverse()
      const chosen: Array<{ entry: (typeof candidates)[number]; native: string | null }> = []
      for (let from = 0; from < candidates.length && chosen.length < n; from += BATCH) {
        const batch = candidates.slice(from, from + BATCH)
        const read = new Map(
          (yield* sources.nativeReasoning(batch.map((entry) => entry.versionId))).map((row) => [row.versionId, row])
        )
        for (const entry of batch) {
          const found = read.get(entry.versionId)
          if (!found || (!found.reasoning && found.native === null)) continue
          // Ignore legacy/non-Google native rows that recorded only a non-reasoning `textSignature`
          // with empty `parts` and empty visible reasoning text so they don't eat a `last_n` slot
          // or emit a false "this provider doesn't take it" warning.
          if (!found.reasoning && found.native !== null) {
            const decoded = decodeNative(found.native)
            if (
              decoded._tag === "Some" &&
              decoded.value.parts.length === 0 &&
              !(
                model.api === "google-generative-ai" &&
                decoded.value.textSignature !== undefined &&
                decoded.value.textSignature.trim() !== ""
              )
            )
              continue
          }
          chosen.push({ entry, native: found.native })
          if (chosen.length === n) break
        }
      }
      // Messages projected as `user` / non-assistant (e.g. generated persona turns under `by_writer`,
      // or other speakers under `perspective`) cannot carry provider thinking on any LLM API. Record
      // `user_role` without consuming `last_n` slots or inflating Thinking Health drop counts.
      for (let from = 0; from < userRoleEntries.length; from += BATCH) {
        const batch = userRoleEntries.slice(from, from + BATCH)
        const read = new Map(
          (yield* sources.nativeReasoning(batch.map((entry) => entry.versionId))).map((row) => [row.versionId, row])
        )
        for (const entry of batch) {
          const found = read.get(entry.versionId)
          if (!hasStoredReasoning(found)) continue
          items.push({
            versionId: entry.versionId as ThinkingSend["versionId"],
            part: "reasoning",
            sent: false,
            reason: entry.thinkingHidden?.includes("reasoning") ? "hidden" : "user_role"
          })
        }
      }
      // Under Separate contexts or Card-swap, other characters' turns stay out of this character's
      // thinking replay (`speaker`) without consuming `last_n` slots or inflating Thinking Health drops.
      for (let from = 0; from < otherSpeakerEntries.length; from += BATCH) {
        const batch = otherSpeakerEntries.slice(from, from + BATCH)
        const read = new Map(
          (yield* sources.nativeReasoning(batch.map((entry) => entry.versionId))).map((row) => [row.versionId, row])
        )
        for (const entry of batch) {
          const found = read.get(entry.versionId)
          if (!hasStoredReasoning(found)) continue
          items.push({
            versionId: entry.versionId as ThinkingSend["versionId"],
            part: "reasoning",
            sent: false,
            reason: entry.thinkingHidden?.includes("reasoning") ? "hidden" : "speaker"
          })
        }
      }
      const rule = rules.find((r) => r.appliesTo(model))
      const decided: Array<{
        versionId: string
        reason: ThinkingSendReason
        replay?: ReplayedReasoning
        bound?: boolean
      }> = []
      for (const { entry, native: json } of chosen) {
        const versionId = entry.versionId
        if (entry.thinkingHidden?.includes("reasoning")) {
          decided.push({ versionId, reason: "hidden" })
          continue
        }
        const native = json === null ? undefined : decodeNative(json)
        if (native === undefined || native._tag === "None") {
          decided.push({ versionId, reason: "unrecorded" })
          continue
        }
        const value = native.value
        const terms = rule?.accepts(value, model) ?? { form: "none" as const, reason: "provider" as const }
        if (terms.form === "none") {
          decided.push({ versionId, reason: terms.reason })
          continue
        }
        const message = at.get(versionId)
        if (message === undefined || message === "merged" || message === "user_role") {
          decided.push({ versionId, reason: message === "user_role" ? "user_role" : "merged" })
          continue
        }
        decided.push({
          versionId,
          reason: "sent",
          replay: { message, form: terms.form, native: value },
          bound: terms.form === "signed" && terms.bound
        })
      }
      // Bound reasoning: each kept only while what precedes its reply is what it was written after.
      const boundReplays = decided
        .filter((d) => d.replay && d.bound)
        .toSorted((a, b) => b.replay!.message - a.replay!.message)
      const result = need(assembly, "result")
      const digests = prefixDigests(result.messages, new Set(boundReplays.map((d) => d.replay!.message)))
      const leave = (d: (typeof decided)[number], reason: ThinkingSendReason) => {
        d.reason = reason
        delete d.replay
      }
      const activeNativeCompaction = assembly.providerCompaction !== undefined && !assembly.providerCompaction.degraded
      for (const d of boundReplays) {
        const before = digests.get(d.replay!.message)
        // Written with pi-ai's effort messages (before the chat sent reasoning back), which this
        // request doesn't have (Providers.ts `replayReasoning`): its prefix can't match.
        if (d.replay!.native.level !== undefined) {
          leave(d, "changed")
          continue
        }
        if (before === d.replay!.native.prefix) continue
        // When a native compaction (Anthropic signed/inline or OpenAI encrypted) replaced earlier
        // turns, `result.messages` does not yet contain the injected compaction block (`Providers.ts`
        // injects it before `bindThinking`, which authoritatively verifies `headDigest` + `compChain`).
        // Keep the block unless only the disappearing end-of-request tail differed.
        if (activeNativeCompaction && !(before !== undefined && before === d.replay!.native.bare)) continue
        // Only the end-of-request message it was written before is missing: the history never has it.
        leave(d, before !== undefined && before === d.replay!.native.bare ? "end" : "changed")
      }
      // Then an unbroken run, newest first: leaving out older ones is allowed, one in between not.
      let next: string | null | undefined
      for (const d of boundReplays) {
        if (!d.replay) continue
        const chain = chainOf(d.replay.native)
        if (next !== undefined && (next === null || chain.last !== next)) leave(d, "chain")
        else next = chain.prev
      }
      for (const d of decided)
        items.push({
          versionId: d.versionId as ThinkingSend["versionId"],
          part: "reasoning",
          sent: !!d.replay,
          reason: d.reason
        })
      const replay = decided.flatMap((d) => (d.replay ? [d.replay] : [])).toSorted((a, b) => a.message - b.message)
      if (replay.length > 0) assembly.result = { ...result, replay }
      // Why the others were left out, for the request inspector only (no note under the reply).
      const counts = new Map<ThinkingSendReason, number>()
      for (const d of decided)
        if (!d.replay && d.reason !== "hidden") counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1)
      for (const [reason, count] of counts) {
        const message = LEFT_OUT[reason]?.(count)
        if (message) assembly.issues.push({ kind: "reasoning_left_out", message })
      }
      const plainNonHidden = decided
        .filter((d) => d.reason !== "hidden")
        .map((d) => ({ versionId: d.versionId, sent: !!d.replay }))
      finish(plainNonHidden)
      return assembly
    })
})
