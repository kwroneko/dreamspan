import { claudeBoundThinking, claudeThinkingDefaults, claudeThinkingForm } from "./claudeThinking.ts"
import { supportsOpenAIEphemeralInstructions } from "./ephemeralTail.ts"
import { knownThinkingBinding, type ThinkingBindingCapability } from "@dreamspan/shared/providers.ts"
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode"
// Signed thinking is replayed only with its original request prefix. This runs after every
// wire transform, so compaction, loading, Resume and plugin definitions share one guard.
// Cache markers are ignored only at the API's marker positions, never inside tool data.
import { createHash } from "node:crypto"
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared"
import {
  normalizeContext,
  type Api,
  type Model as PiModel,
  type AssistantMessage,
  type Message
} from "@earendil-works/pi-ai"
import type { RequestTarget } from "./registry.ts"

/** What an assistant turn with signed blocks records about the request that produced it. */
export interface ThinkingRecord {
  /** Digest of the request it answered: system, tools and messages, thinking and cache markers left out. */
  readonly prefix: string
  /** Step-chained digest over `[head, ...messages]`, resumable across signed Anthropic compactions. */
  readonly chain?: string
  /** Key of the last signed block that request carried; null when it carried none. */
  readonly prev: string | null
  readonly connectionId: string
  readonly modelId: string
  /** Non-secret digest of the transport identity, including credentials and address. */
  readonly connectionStamp?: string
  /** Per-block prefixes, in the order the serialized reply carried its signed blocks. */
  readonly prefixes?: Readonly<Record<string, string>>
  /** Per-block step-chained prefixes matching `chain`. */
  readonly chains?: Readonly<Record<string, string>>
}

/** An assistant turn as the provider layer returns it: with its record when it carries signed blocks. */
export type RecordedAssistant = AssistantMessage & { readonly thinkingRecord?: ThinkingRecord }

/** A wire format's signed reasoning: where it sits in the payload, and how to leave it out. */
export interface ThinkingBinding {
  readonly id: string
  /** Keep declarations at the turn cap and forbid calls with these wire fields. */
  readonly modelDefaults?: (key: string) => ReturnType<typeof claudeThinkingDefaults>
  readonly deferHiddenThinking?: (key: string) => boolean
  readonly finalRequest?: Readonly<Record<string, unknown>>
  readonly appliesTo: (target: RequestTarget) => boolean
  /** The payload's conversation messages, in order. */
  readonly messages: (payload: Record<string, unknown>) => ReadonlyArray<unknown> | null
  /**
   * The payload with its messages replaced (some signed blocks left out). `history`: they were
   * earlier replies' reasoning in a plain chat, not a tool turn's, so the request's own settings stay.
   */
  readonly withMessages: (
    payload: Record<string, unknown>,
    messages: ReadonlyArray<unknown>,
    options?: { readonly history?: boolean }
  ) => Record<string, unknown>
  /** What the conversation is bound to besides its messages (system prompt, tools), comparable. */
  readonly head: (payload: Record<string, unknown>) => unknown
  /** The signed blocks' identities in a payload message, in order; empty for none. */
  readonly signed: (message: unknown) => ReadonlyArray<string>
  /** The message as the binding compares it: signed reasoning left out. */
  readonly comparable: (message: unknown) => unknown
  /** The message without its signed reasoning; null when nothing else is left in it. */
  readonly strip: (message: unknown, keys?: ReadonlySet<string>) => unknown
  /** The signed blocks' identities a pi assistant message will carry on this wire. */
  readonly piSigned: (message: AssistantMessage) => ReadonlyArray<string>
  readonly before?: (message: unknown, key: string) => unknown | null
  readonly reply?: (message: AssistantMessage, model: PiModel<Api>) => ReadonlyArray<unknown>
  /**
   * The payload asking the provider to drop, not refuse, a signed block whose prefix differs
   * (a safety net for earlier replies' reasoning on a model that binds it); absent: no such option.
   */
  readonly dropOnMismatch?: (payload: Record<string, unknown>) => Record<string, unknown>
}

/**
 * What a provider checks when a plain chat sends earlier replies' signed reasoning back: always
 * that the model it goes to wrote it, on the connection that wrote it (a signature or an
 * encrypted item is the account's and model's); `prefix`, also that everything before the block
 * is what it was written after, and that the blocks sent form an unbroken run. Anthropic Messages
 * binds the prefix on bound-thinking models (claudeThinking.ts `claudeBoundThinking`) and checks
 * only the signature on earlier ones; OpenAI Responses checks only that the encrypted item is
 * intact under its own item id (measured 2026-11-23); others are assumed to bind it.
 */
export interface ReplayTerms {
  readonly prefix: boolean
}

export const replayTerms = (target: {
  readonly api: string
  readonly kind?: string
  readonly key: string
  readonly catalogKey?: string
  readonly thinkingBinding?: ThinkingBindingCapability
}): ReplayTerms => {
  if (target.thinkingBinding !== undefined) return { prefix: target.thinkingBinding === "prefix_bound" }
  if (target.api === "anthropic-messages") return { prefix: claudeBoundThinking(target.key, target.catalogKey) }
  const known = knownThinkingBinding(
    { kind: target.kind ?? "", api: target.api },
    target.key,
    target.catalogKey
  )
  if (known !== null) return { prefix: known.value === "prefix_bound" }
  return { prefix: false }
}

/**
 * Proprietary families whose thinking output is cryptographically signed and/or summarized
 * (Claude, Gemini, OpenAI GPT/o-series — excluding open-weight `gpt-oss`). Never treated as
 * raw unsigned chain-of-thought for cross-provider carryover.
 */
export const isSignedSummaryModelKey = (key: string): boolean => {
  if (/(?:^|[-./:_])gpt-oss(?:$|[-.@:_])/i.test(key)) return false
  return (
    /(?:^|[-./:_])claude-(?:opus|sonnet|haiku|fable|mythos|[1-9]|instant)(?:$|[-.@:_])/i.test(key) ||
    /(?:^|[-./:_])gemini-(?:$|[-.@:_0-9])/i.test(key) ||
    /(?:^|[-./:_])(?:gpt-[456789](?:\.\d+)?|o[134])(?:$|[-.@:_])/i.test(key)
  )
}

const PLAIN_REASONING_FIELDS = new Set(["reasoning", "reasoning_content", "reasoning_text"])

/**
 * Whether a single thinking part's `signature` represents real unsigned plain-text thinking
 * (empty, a plain field name like `reasoning_content`, or OpenRouter `reasoning_details` whose
 * entries are exclusively unsigned `type: "reasoning.text"`). Returns false for cryptographic
 * signatures, encrypted items, and summarized `reasoning.summary` blocks.
 */
export const isUnsignedThinkingSignature = (signature: string | undefined): boolean => {
  if (signature === undefined || signature.trim() === "") return true
  if (PLAIN_REASONING_FIELDS.has(signature)) return true
  try {
    const parsed: unknown = JSON.parse(signature)
    if (!Array.isArray(parsed) || parsed.length === 0) return false
    return parsed.every((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
      const rec = entry as Record<string, unknown>
      return (
        rec.type === "reasoning.text" &&
        typeof rec.text === "string" &&
        (rec.signature === undefined || rec.signature === null || rec.signature === "") &&
        (rec.encrypted_content === undefined || rec.encrypted_content === null || rec.encrypted_content === "") &&
        (rec.data === undefined || rec.data === null || rec.data === "")
      )
    })
  } catch {
    return false
  }
}

/**
 * Whether a destination model/connection accepts plain-text unsigned thinking in `reasoning` /
 * `reasoning_content` across providers (DeepSeek, non-OpenAI OpenAI-compatible servers, and
 * open-weight models on OpenRouter / UnoRouter / InferHub / NagaAI Chat Completions).
 */
export const acceptsUnsignedThinkingTarget = (target: {
  readonly api: string
  readonly kind?: string | undefined
  readonly provider?: string | undefined
  readonly key: string
}): boolean => {
  if (target.api !== "openai-completions") return false
  if (target.kind === "deepseek") return true
  if (target.kind === "openai-chat" && target.provider !== "openai") return !isSignedSummaryModelKey(target.key)
  if (
    target.kind === "openrouter" ||
    target.kind === "unorouter" ||
    target.kind === "inferhub" ||
    target.kind === "naga"
  ) {
    return !isSignedSummaryModelKey(target.key)
  }
  return false
}

/** The beta that `thinking.block_binding` needs on Anthropic Messages. */
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01"
/** The beta for Anthropic on-demand signed compaction (`compact-2026-09-04`). */
export const ANTHROPIC_COMPACT_BETA = "compact-2026-09-04"

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** Preserve JSON data ordering; API markers are removed only by the binding's projections. */
const stable = (value: unknown): string => JSON.stringify(value) ?? "null"

/** A short identity for a signature (signatures run to kilobytes). */
export const keyOf = (signature: string) => createHash("sha256").update(signature).digest("hex").slice(0, 32)

/** Step-chained hash so a signed compaction can persist a resumable prefix digest. */
const stepHash = (prev: string, chunk: string) =>
  createHash("sha256").update(prev).update("\0").update(chunk).digest("hex")

/** SHA-256 digest of a payload's canonical head (model, system, tools, etc.). */
export const headDigestOf = (binding: ThinkingBinding, payload: Record<string, unknown>) =>
  createHash("sha256").update(stable(binding.head(payload))).digest("hex")

/** Encodes a compaction's covered prefix hash together with the request head digest. */
export const encodeCoveredPrefixHash = (headDigest: string, chainDigest: string) => `${headDigest}:${chainDigest}`

/** Parses either `${headDigest}:${chainDigest}` or a legacy plain chain digest. */
export const parseCoveredPrefixHash = (encoded: string): { readonly head: string | null; readonly chain: string } => {
  const sep = encoded.indexOf(":")
  return sep > 0 ? { head: encoded.slice(0, sep), chain: encoded.slice(sep + 1) } : { head: null, chain: encoded }
}

/** Remove a marker only on a content block, retaining identically named tool arguments. */
const unmarked = (value: unknown): unknown => {
  const block = object(value)
  if (!block) return value
  const { cache_control: _marker, ...rest } = block
  return block.type === "tool_result" && Array.isArray(block.content)
    ? { ...rest, content: block.content.map(unmarked) }
    : rest
}

/** Normalize only cache metadata in a wire message's content blocks. */
const messageWithoutMarkers = (value: unknown, block: (value: unknown) => unknown): unknown => {
  const message = object(value)
  return message && Array.isArray(message.content) ? { ...message, content: message.content.map(block) } : value
}
const responseBlockWithoutMarker = (value: unknown): unknown => {
  const block = object(value)
  if (!block) return value
  const { prompt_cache_breakpoint: _marker, ...rest } = block
  return rest
}

// Anthropic Messages (direct, Amazon Bedrock, Google Vertex and proxies that speak it).
const SIGNED_BLOCKS = new Set(["thinking", "redacted_thinking"])
const anthropicSignature = (block: Record<string, unknown>) =>
  block.type === "redacted_thinking"
    ? typeof block.data === "string"
      ? block.data
      : undefined
    : typeof block.signature === "string" && block.signature.trim() !== ""
      ? block.signature
      : undefined
const blocksOf = (message: unknown) => {
  const content = object(message)?.content
  return Array.isArray(content) ? content : null
}

export const anthropicBinding: ThinkingBinding = {
  id: "anthropic-messages",
  modelDefaults: (key) => claudeThinkingDefaults("anthropic-messages", key),
  deferHiddenThinking: (key) => /claude-/i.test(key) && claudeThinkingForm(key) === null,
  finalRequest: { tool_choice: { type: "none" } },
  appliesTo: (target) => target.api === "anthropic-messages",
  messages: (payload) => (Array.isArray(payload.messages) ? payload.messages : null),
  withMessages: (payload, messages, options) => ({
    ...payload,
    messages: [...messages],
    // A tool turn left without its thinking can't go on with manual thinking; a plain chat's
    // earlier replies don't bind this reply's thinking.
    ...(object(payload.thinking)?.type === "enabled" && !options?.history ? { thinking: { type: "disabled" } } : {})
  }),
  head: (payload) => ({
    model: payload.model,
    system: Array.isArray(payload.system) ? payload.system.map(unmarked) : (payload.system ?? null),
    tools: Array.isArray(payload.tools) ? payload.tools.map(unmarked) : []
  }),
  signed: (message) => {
    if (object(message)?.role !== "assistant") return []
    return (blocksOf(message) ?? []).flatMap((block) => {
      const record = object(block)
      if (!record || !SIGNED_BLOCKS.has(String(record.type))) return []
      const signature = anthropicSignature(record)
      return signature === undefined ? [] : [keyOf(signature)]
    })
  },
  comparable: (message) => {
    const record = object(message)
    const content = record?.content
    if (!record) return message
    return {
      role: record.role,
      ...(record.clear_at !== undefined ? { clear_at: record.clear_at } : {}),
      content:
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.filter((block) => !SIGNED_BLOCKS.has(String(object(block)?.type))).map(unmarked)
            : content
    }
  },
  strip: (message, keys) => {
    const blocks = blocksOf(message)
    if (blocks === null) return message
    const kept = blocks.filter((block) => {
      const part = object(block)
      if (!part || !SIGNED_BLOCKS.has(String(part.type))) return true
      const signature = anthropicSignature(part)
      return keys !== undefined && signature !== undefined && !keys.has(keyOf(signature))
    })
    return kept.length === blocks.length ? message : kept.length === 0 ? null : { ...object(message), content: kept }
  },
  before: (message, key) => {
    const before: Array<unknown> = []
    for (const value of blocksOf(message) ?? []) {
      const block = object(value)
      if (block && (SIGNED_BLOCKS.has(String(block.type)) || block.type === "compaction")) {
        const signature = SIGNED_BLOCKS.has(String(block.type)) ? anthropicSignature(block) : undefined
        if (signature && keyOf(signature) === key) break
      } else before.push(unmarked(value))
    }
    return before.length ? before : null
  },
  reply: (message) => [
    {
      role: "assistant",
      content: message.content.flatMap((part): Array<unknown> => {
        if (part.type === "thinking")
          return [
            part.redacted
              ? { type: "redacted_thinking", data: part.thinkingSignature }
              : { type: "thinking", thinking: part.thinking, signature: part.thinkingSignature }
          ]
        if (part.type === "text") return part.text.trim() ? [{ type: "text", text: sanitizeSurrogates(part.text) }] : []
        return [{ type: "tool_use", id: part.id, name: part.name, input: part.arguments ?? {} }]
      })
    }
  ],
  piSigned: (message) =>
    message.content.flatMap((part) =>
      part.type === "thinking" && part.thinkingSignature && part.thinkingSignature.trim() !== ""
        ? [keyOf(part.thinkingSignature)]
        : []
    ),
  // pi-ai sends `betas` as the `anthropic-beta` header. Not with thinking off, where the option
  // is refused; left out, it is adaptive on these models, so stating that changes nothing else.
  dropOnMismatch: (payload) => {
    const thinking = object(payload.thinking) ?? { type: "adaptive" }
    if (thinking.type === "disabled" || thinking.type === "between_tools") return payload
    const betas = Array.isArray(payload.betas) ? payload.betas.filter((b) => b !== THINKING_BINDING_BETA) : []
    return {
      ...payload,
      betas: [...betas, THINKING_BINDING_BETA],
      thinking: { ...thinking, block_binding: { prefix_mismatch_behavior: "drop_block" } }
    }
  }
}

// Claude through OpenRouter's Chat Completions: the signed blocks travel as `reasoning_details`
// and reach Anthropic as thinking blocks, so the same rule applies. Other models' details (Gemini
// thought signatures, required on a tool loop's turn) are left alone.
const ROUTER_REASONING = ["reasoning_details", "reasoning", "reasoning_content"]
const detailsKey = (details: unknown) =>
  Array.isArray(details) && details.length > 0 ? keyOf(stable(details)) : undefined
const parsedDetails = (signature: string | undefined) => {
  if (!signature) return undefined
  try {
    const parsed: unknown = JSON.parse(signature)
    return Array.isArray(parsed) && parsed.length ? parsed : undefined
  } catch {
    return undefined
  }
}

export const openRouterClaudeBinding: ThinkingBinding = {
  id: "openrouter-claude",
  deferHiddenThinking: (key) => /claude-/i.test(key) && claudeThinkingForm(key) === null,
  appliesTo: (target) => target.api === "openai-completions" && /(?:^anthropic\/|claude-)/i.test(target.model ?? ""),
  messages: (payload) =>
    Array.isArray(payload.messages)
      ? payload.messages.filter((m) => !["system", "developer"].includes(String(object(m)?.role)))
      : null,
  withMessages: (payload, messages) => {
    const all = Array.isArray(payload.messages) ? payload.messages : []
    return {
      ...payload,
      messages: [...all.filter((m) => ["system", "developer"].includes(String(object(m)?.role))), ...messages]
    }
  },
  head: (payload) => ({
    model: payload.model,
    system: (Array.isArray(payload.messages) ? payload.messages : [])
      .filter((m) => ["system", "developer"].includes(String(object(m)?.role)))
      .map((m) => messageWithoutMarkers(m, unmarked)),
    tools: Array.isArray(payload.tools) ? payload.tools.map(unmarked) : []
  }),
  signed: (message) => {
    const record = object(message)
    if (record?.role !== "assistant") return []
    const key = detailsKey(record.reasoning_details)
    return key === undefined ? [] : [key]
  },
  comparable: (message) => {
    const record = object(message)
    if (!record) return message
    return messageWithoutMarkers(
      Object.fromEntries(Object.entries(record).filter(([key]) => !ROUTER_REASONING.includes(key))),
      unmarked
    )
  },
  strip: (message) => {
    const record = object(message)
    if (!record || !ROUTER_REASONING.some((key) => Object.hasOwn(record, key))) return message
    return Object.fromEntries(Object.entries(record).filter(([key]) => !ROUTER_REASONING.includes(key)))
  },
  piSigned: (message) => {
    // The wire sends the first part's parsable details (agent/wire.ts `completionsMessage`).
    const details = message.content
      .flatMap((part) => (part.type === "thinking" ? [parsedDetails(part.thinkingSignature)] : []))
      .find((d) => d !== undefined)
    const key = detailsKey(details)
    return key === undefined ? [] : [key]
  }
}

const reasoningItem = (value: unknown) => {
  const item = object(value)
  return item?.type === "reasoning" && typeof item.encrypted_content === "string" ? item : undefined
}

/** Responses binds instructions, tools, output format, effort and the preceding input items. */
export const responsesBinding: ThinkingBinding = {
  id: "openai-responses",
  appliesTo: (target) => target.api === "openai-responses",
  messages: (payload) => (Array.isArray(payload.input) ? payload.input : null),
  withMessages: (payload, messages) => ({ ...payload, input: [...messages] }),
  head: (payload) => {
    // On GPT-6.2+, static system prompt lives in `input[0]` (`role: "developer"`) and top-level
    // `instructions` is a turn-scoped ephemeral tail appended after `input` — changing it never
    // invalidates earlier reasoning blocks.
    const ephemeralInstructions = supportsOpenAIEphemeralInstructions({
      api: "openai-responses",
      key: typeof payload.model === "string" ? payload.model : ""
    })
    return {
      model: payload.model,
      ...(ephemeralInstructions ? {} : { instructions: payload.instructions ?? null }),
      tools: payload.tools ?? [],
      text: payload.text ?? null,
      reasoning: payload.reasoning ?? null
    }
  },
  signed: (item) => {
    const reasoning = reasoningItem(item)
    return reasoning ? [keyOf(reasoning.encrypted_content as string)] : []
  },
  comparable: (item) => (reasoningItem(item) ? null : messageWithoutMarkers(item, responseBlockWithoutMarker)),
  strip: (item) => (object(item)?.type === "reasoning" ? null : item),
  piSigned: (message) =>
    message.content.flatMap((part) => {
      if (part.type !== "thinking" || !part.thinkingSignature) return []
      try {
        const item = reasoningItem(JSON.parse(part.thinkingSignature))
        return item ? [keyOf(item.encrypted_content as string)] : []
      } catch {
        return []
      }
    }),
  reply: (message, model) =>
    convertResponsesMessages(model, normalizeContext({ messages: [message] }), new Set([model.provider]))
}

export const builtinThinkingBindings: ReadonlyArray<ThinkingBinding> = [
  anthropicBinding,
  openRouterClaudeBinding,
  responsesBinding
]

/** Whether a payload carries signed reasoning on this wire. */
export const carriesSigned = (binding: ThinkingBinding, payload: Record<string, unknown>) =>
  (binding.messages(payload) ?? []).some((message) => binding.signed(message).length > 0)

/** Why signed blocks were left out of a request, for its notes (ARCHITECTURE §6). */
export type DropReason = "changed" | "model" | "refused" | "chain"

export const DROP_NOTES: Record<DropReason, string> = {
  changed:
    "Thinking from earlier in this reply was left out, because something before it changed after it was written. The provider refuses it then.",
  model: "Thinking was left out because the model or connection changed.",
  refused: "The provider refused earlier thinking, so this request was sent again without it.",
  chain:
    "Older thinking from this reply was left out: a newer block didn't follow it, and the provider takes only an unbroken run."
}

/** The same for earlier replies' reasoning a plain chat sends back (assembler/reasoningReplay.ts). */
export const HISTORY_DROP_NOTES: Record<DropReason, string> = {
  changed: "Reasoning from an earlier reply wasn't sent back: the request before it changed since it was written.",
  model: "Reasoning from an earlier reply wasn't sent back: another model or connection wrote it.",
  refused: "The provider refused earlier replies' reasoning, so this request was sent again without it.",
  chain:
    "Reasoning from an earlier reply wasn't sent back: a newer reply's didn't follow it, and the provider takes only an unbroken run."
}

/** The note for earlier replies' reasoning the provider itself left out (`providerDroppedThinking`). */
export const providerDropNote = (n: number) =>
  `${n === 1 ? "A block of earlier replies' reasoning was" : `${n} blocks of earlier replies' reasoning were`} left out by the provider: what came before changed, or another model or account wrote it.`

/**
 * The same within a tool run: its own earlier thinking the provider dropped. One wording for any
 * count, so a run's requests note it once.
 */
export const PROVIDER_RUN_DROP_NOTE =
  "Thinking from earlier in this reply was left out by the provider: what came before it changed, or another model or account wrote it."

/**
 * Anthropic Messages content always as blocks. pi-ai sends a message's string content as a
 * string, except on the request's last message, which it turns into a block to carry the cache
 * marker (as an explicit breakpoint does): an app message sent last as a block went back as a
 * string on the next request, and a bound block written after it no longer fit (the shape is
 * part of the prefix). Blocks every time keep each request's earlier messages as they were sent.
 */
export const anthropicBlockContent = (payload: Record<string, unknown>): Record<string, unknown> => {
  if (!Array.isArray(payload.messages)) return payload
  for (const message of payload.messages as Array<unknown>) {
    const record = object(message)
    if (record && typeof record.content === "string") record.content = [{ type: "text", text: record.content }]
  }
  return payload
}

/**
 * How many sent thinking/reasoning blocks the provider says it dropped, from a raw Anthropic or
 * OpenAI Responses stream event:
 * - Anthropic: `input_transformations` (`thinking_dropped`) on `message_start` or `message_delta`.
 * - OpenAI Responses: `response.input_transformations` (`prefix_mismatch` / `reasoning_dropped`)
 *   on `response.created`, `response.completed`, or `response.incomplete`.
 * Undefined when the event doesn't carry `input_transformations`.
 */
export const providerDroppedThinking = (event: unknown): number | undefined => {
  const data = object(event)
  const response = object(data?.response)
  const list =
    data?.type === "message_start"
      ? object(data.message)?.input_transformations
      : data?.type === "message_delta"
        ? (data.input_transformations ?? object(data.delta)?.input_transformations)
        : response?.input_transformations ?? data?.input_transformations
  if (!Array.isArray(list)) return undefined
  return list.filter((entry) => {
    const rec = object(entry)
    return (
      rec?.type === "thinking_dropped" ||
      rec?.type === "reasoning_dropped" ||
      rec?.type === "prefix_mismatch" ||
      rec?.reason === "prefix_mismatch" ||
      rec?.reason === "prefix_binding_mismatch"
    )
  }).length
}

/** OpenAI Responses echoed effective `reasoning.context` (`"all_turns"` or `"current_turn"`). */
export const providerEffectiveReasoningContext = (event: unknown): "all_turns" | "current_turn" | undefined => {
  const data = object(event)
  const reasoning = object(object(data?.response)?.reasoning) ?? object(data?.reasoning)
  const ctx = reasoning?.context
  return ctx === "all_turns" || ctx === "current_turn" ? ctx : undefined
}

/**
 * Marks a plain chat's earlier reply that carries its own reasoning (assembler/wire.ts): the
 * provider layer stamps it with the model it's sent to, so pi-ai keeps its blocks as blocks.
 * Whether they may go is the binding's check, as for a tool run's turns.
 */
export const HISTORY_REPLAY = "historyReplay"

const replayed = (message: Message) =>
  message.role === "assistant" && (message as unknown as Record<string, unknown>)[HISTORY_REPLAY] === true

/** Whether a context carries earlier replies' reasoning. */
export const carriesHistoryReplay = (messages: ReadonlyArray<Message>) => messages.some(replayed)

/** The context with its replayed replies stamped as this model's own. */
export const stampHistoryReplay = (messages: ReadonlyArray<Message>, model: PiModel<Api>): Array<Message> =>
  messages.map((message) =>
    replayed(message) ? ({ ...message, provider: model.provider, api: model.api, model: model.id } as Message) : message
  )

const compactionLookupKeys = (message: unknown): ReadonlyArray<string> => {
  const rec = object(message)
  if (!rec) return []
  // OpenAI Responses top-level compaction item (`{ type: "compaction", encrypted_content, id }`)
  if (rec.type === "compaction") {
    const keys: Array<string> = []
    if (typeof rec.encrypted_content === "string" && rec.encrypted_content.length > 0) {
      keys.push(keyOf(rec.encrypted_content), rec.encrypted_content)
    }
    if (typeof rec.id === "string" && rec.id.length > 0) keys.push(keyOf(rec.id), rec.id)
    return keys
  }
  // Anthropic Messages compaction block (`{ role: "assistant", content: [{ type: "compaction", ... }, ...] }`)
  if (rec.role === "assistant") {
    const comp = blocksOf(message)?.find((b) => object(b)?.type === "compaction")
    const compObj = object(comp)
    if (!compObj) return []
    const keys: Array<string> = []
    if (typeof compObj.signature === "string" && compObj.signature.length > 0) {
      keys.push(keyOf(compObj.signature), compObj.signature)
    }
    if (typeof compObj.encrypted_content === "string" && compObj.encrypted_content.length > 0) {
      keys.push(keyOf(compObj.encrypted_content), compObj.encrypted_content)
    }
    if (typeof compObj.content === "string" && compObj.content.length > 0) {
      keys.push(keyOf(compObj.content), compObj.content)
    }
    return keys
  }
  return []
}

/**
 * Comparable form of a compaction-bearing message with the `{ type: "compaction" }` block stripped
 * out, or null for standalone compaction items/messages. Merged inline Anthropic compactions
 * (`[compaction, thinking, text]`) advance `compChain` by the post-compaction assistant content.
 */
const comparableWithoutCompaction = (binding: ThinkingBinding, message: unknown): unknown => {
  const rec = object(message)
  if (!rec || rec.type === "compaction") return null
  if (rec.role === "assistant" && Array.isArray(rec.content)) {
    const nonComp = rec.content.filter((b) => object(b)?.type !== "compaction")
    if (nonComp.length === 0) return null
    return binding.comparable({ ...rec, content: nonComp })
  }
  return binding.comparable(message)
}

export interface BindResult {
  readonly payload: Record<string, unknown>
  /** Signed blocks left out. */
  readonly dropped: number
  readonly reason: DropReason | null
}

/**
 * The payload with every signed block the provider would refuse left out: `check` keeps a
 * block only while everything before it is what it was written after (and by the same model
 * and connection), from the first that isn't dropping it and all signed blocks after it; `strip`
 * leaves every signed block out (the retry after a refusal); `keep` sends them all.
 */
export const bindThinking = (
  binding: ThinkingBinding,
  payload: Record<string, unknown>,
  input: {
    readonly context: ReadonlyArray<Message>
    readonly connectionId: string
    readonly modelId: string
    readonly connectionStamp?: string
    readonly mode: "check" | "strip" | "keep"
    /**
     * The signed blocks are a plain chat's earlier replies' (HISTORY_REPLAY): the request's
     * settings stay, and each is checked only as the provider checks it (`replayTerms`).
     */
    readonly history?: ReplayTerms
    /**
     * Effective prefix-binding terms for this model/provider (honored for tool runs and Workshops
     * too, not just plain chats — B9). Falls back to `history`, else `{ prefix: true }`.
     */
    readonly terms?: ReplayTerms
    /**
     * Map of signed Anthropic compaction block signature key (`keyOf(signature)`) → the original
     * rolling prefix hash (`coveredPrefixHash`) of the messages that compaction replaced, so kept
     * recent turns after a signed compaction pass client-side prefix verification.
     */
    readonly compactionPrefixes?: ReadonlyMap<string, string>
    /**
     * The provider also checks that the blocks sent are an unbroken run (a bound-thinking Claude
     * model, `replayTerms` `prefix`): each block but the first must follow the block sent before
     * it, as it did when it was written (its record's `prev`). Leaving out a leading run is
     * allowed, so the newest unbroken run is kept and the older blocks are left out ("chain").
     */
    readonly run?: boolean
  }
): BindResult => {
  const messages = binding.messages(payload)
  if (
    messages === null ||
    input.mode === "keep" ||
    (input.mode !== "strip" && !messages.some((m) => binding.signed(m).length > 0))
  )
    return { payload, dropped: 0, reason: null }
  const records = new Map<string, { readonly record: ThinkingRecord; readonly prev: string | null }>()
  for (const message of input.context) {
    if (message.role !== "assistant") continue
    const record = (message as RecordedAssistant).thinkingRecord
    if (record === undefined) continue
    // The serialized reply records the order even if some of its blocks were later removed.
    const order = Object.keys(record.prefixes ?? {})
    for (const key of binding.piSigned(message)) {
      const at = order.indexOf(key)
      records.set(key, { record, prev: at > 0 ? order[at - 1]! : record.prev })
    }
  }
  const headStr = stable(binding.head(payload))
  const currentHeadDigest = createHash("sha256").update(headStr).digest("hex")
  const hash = createHash("sha256").update(headStr)
  /** Secondary step-chained hash seeded from a compaction block's covered prefix. */
  let compChain: string | null = null
  const out: Array<unknown> = []
  let reason: DropReason | null = input.mode === "strip" ? "refused" : null
  let dropped = 0
  /** Each message with the blocks it leaves out, and the blocks kept so far, in order. */
  const entries: Array<{ readonly message: unknown; readonly leaving: Set<string> }> = []
  const kept: Array<{ readonly key: string; readonly prev: string | null; readonly leaving: Set<string> }> = []
  const effectiveTerms = input.terms ?? input.history ?? { prefix: true }
  for (const message of messages) {
    // Check if this message/item carries a compaction block with a known covered prefix hash.
    const compKeys = compactionLookupKeys(message)
    const isCompactionMsg = compKeys.length > 0
    if (isCompactionMsg && input.compactionPrefixes?.size) {
      const covered = compKeys.map((k) => input.compactionPrefixes!.get(k)).find((v) => v !== undefined)
      if (covered !== undefined) {
        const parsed = parseCoveredPrefixHash(covered)
        if (parsed.head === null || parsed.head === currentHeadDigest) compChain = parsed.chain
      }
    }
    const keys = binding.signed(message)
    if (input.mode === "strip") {
      const stripped = binding.strip(message)
      dropped += keys.length || (stripped !== message ? 1 : 0)
      if (stripped !== null) out.push(stripped)
      continue
    }
    const leaving = new Set<string>()
    const terms = effectiveTerms
    for (const key of keys) {
      const bound = records.get(key)
      const record = bound?.record
      const written =
        record !== undefined &&
        record.connectionId === input.connectionId &&
        record.modelId === input.modelId &&
        record.connectionStamp === input.connectionStamp
      if (!terms.prefix) {
        // The provider checks each block on its own: only this one is left out.
        if (!written) {
          leaving.add(key)
          reason ??= record !== undefined ? "model" : "changed"
        }
        continue
      }
      const prefix = hash.copy()
      const before = binding.before?.(message, key)
      if (before != null) prefix.update(stable(before))
      const expected = record?.prefixes?.[key] ?? record?.prefix
      let matched = written && expected === prefix.digest("hex")
      if (!matched && written && compChain !== null) {
        const expectedChain = record?.chains?.[key] ?? record?.chain
        if (expectedChain !== undefined) {
          const alt = before != null ? stepHash(compChain, stable(before)) : compChain
          matched = expectedChain === alt
        }
      }
      // Evaluate each block independently (never latch a one-way `dropping = true` flag) so
      // newer post-reset turns with valid prefixes recover cleanly; the newest-unbroken-run
      // filter below drops any older disconnected run before the break.
      if (!matched) {
        leaving.add(key)
        reason ??= record !== undefined && !written ? "model" : "changed"
      } else {
        kept.push({ key, prev: bound!.prev, leaving })
      }
    }
    const comparable = binding.comparable(message)
    if (comparable !== null) {
      hash.update(stable(comparable))
    }
    if (compChain !== null) {
      const compComparable = isCompactionMsg ? comparableWithoutCompaction(binding, message) : comparable
      if (compComparable !== null) compChain = stepHash(compChain, stable(compComparable))
    }
    entries.push({ message, leaving })
  }
  // The newest unbroken run of the blocks kept: older ones the next didn't follow are left out.
  if (input.run && effectiveTerms.prefix && input.mode === "check") {
    const start = kept.findLastIndex((block, at) => at > 0 && block.prev !== kept[at - 1]!.key)
    for (const block of kept.slice(0, Math.max(0, start))) block.leaving.add(block.key)
    if (start > 0) reason ??= "chain"
  }
  for (const { message, leaving } of entries) {
    if (leaving.size > 0) {
      dropped += leaving.size
      const stripped = binding.strip(message, leaving)
      if (stripped !== null) out.push(stripped)
    } else out.push(message)
  }
  return dropped === 0
    ? { payload, dropped: 0, reason: null }
    : { payload: binding.withMessages(payload, out, { history: input.history !== undefined }), dropped, reason }
}

/** The record for a turn that answered `sent` (the payload as it went out, after `bindThinking`). */
export const thinkingRecord = (
  binding: ThinkingBinding,
  sent: Record<string, unknown>,
  written: { readonly connectionId: string; readonly modelId: string; readonly connectionStamp?: string },
  reply?: ReadonlyArray<unknown>,
  compactionPrefixes?: ReadonlyMap<string, string>
): ThinkingRecord => {
  const messages = binding.messages(sent) ?? []
  const headStr = stable(binding.head(sent))
  const currentHeadDigest = createHash("sha256").update(headStr).digest("hex")
  const hash = createHash("sha256").update(headStr)
  let chain = currentHeadDigest
  let prev: string | null = null
  for (const message of messages) {
    const compKeys = compactionLookupKeys(message)
    const isCompactionMsg = compKeys.length > 0
    if (isCompactionMsg && compactionPrefixes?.size) {
      const covered = compKeys.map((k) => compactionPrefixes.get(k)).find((v) => v !== undefined)
      if (covered !== undefined) {
        const parsed = parseCoveredPrefixHash(covered)
        if (parsed.head === null || parsed.head === currentHeadDigest) chain = parsed.chain
      }
    }
    const comparable = binding.comparable(message)
    if (comparable !== null) {
      hash.update(stable(comparable))
    }
    const compComparable = isCompactionMsg ? comparableWithoutCompaction(binding, message) : comparable
    if (compComparable !== null) {
      chain = stepHash(chain, stable(compComparable))
    }
    prev = binding.signed(message).at(-1) ?? prev
  }
  const prefix = hash.copy().digest("hex")
  const prefixes: Record<string, string> = {}
  const chains: Record<string, string> = {}
  for (const item of reply ?? []) {
    for (const key of binding.signed(item)) {
      const prefix = hash.copy()
      const before = binding.before?.(item, key)
      if (before != null) prefix.update(stable(before))
      prefixes[key] = prefix.digest("hex")
      chains[key] = before != null ? stepHash(chain, stable(before)) : chain
    }
    const comparable = binding.comparable(item)
    if (comparable !== null) {
      const s = stable(comparable)
      hash.update(s)
      chain = stepHash(chain, s)
    }
  }
  return { prefix, chain, prev, ...written, ...(reply ? { prefixes, chains } : {}) }
}

/** Whether a turn came back with signed reasoning this wire sends back. */
export const signsReasoning = (binding: ThinkingBinding, message: AssistantMessage) =>
  binding.piSigned(message).length > 0

/** Only the measured prefix-binding 400, before any output, permits one stripped retry. */
export const refusesSigned = (error: {
  readonly status: number | null
  readonly message: string
  readonly afterTokens?: boolean
}) =>
  error.status === 400 &&
  !error.afterTokens &&
  /Invalid `signature` in `(?:redacted_)?thinking` block\. The block is bound to a different conversation\./.test(
    error.message
  )
