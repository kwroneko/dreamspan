// Automatic provider-native ephemeral tail routing:
// - Anthropic Claude 4.8 & 5.x (`anthropic-messages`): emits turn-scoped volatile tail prompts
//   as `{ role: "system", clear_at: "next_user_message" }` immediately after a `user` turn, with
//   an explicit `cache_control` breakpoint on that preceding `user` turn for 100% KV cache hits.
// - OpenAI GPT-6.2+ (`openai-responses`): keeps the reusable static system prompt in `input[0]`
//   (`role: "developer"`) and sends turn-scoped volatile tail prompts in top-level `instructions`.
import { isOpenRouterTarget } from "@dreamspan/shared/openrouterRouting.ts"

/** Anthropic beta header for `clear_at: "next_user_message"` mid-conversation system messages. */
export const ANTHROPIC_CLEAR_AT_BETA = "mid-conversation-system-clear-at-2026-08-21"

/**
 * Private-use sentinel prefix used internally when carrying an Anthropic `clear_at` message
 * through `pi-ai`'s `Context.messages` before `applyAnthropicEphemeralClearAt` splits it back
 * into `{ role: "system", clear_at: "next_user_message" }` on the wire payload.
 */
export const CLEAR_AT_SENTINEL = "\uE000__ds_clear_at_next_user__\uE001"

const isClaudeClearAtKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower
  // Claude Opus 4.8 (`claude-opus-4-8` / `claude-opus-4.8`) including Bedrock/proxy prefixes (`us.anthropic.`, `or-`, `uno.`)
  if (/(?:^|[-./:_])claude-opus-4[.-]8(?:$|[-.@:_])/.test(bare)) return true
  // Claude 5.x+ (Opus 5/5.5, Sonnet 5/5.5, Haiku 5.5, Fable 5/5.1/5.2, Mythos 5/5.1/5.2, etc.)
  if (/(?:^|[-./:_])claude-(?:opus|sonnet|haiku|fable|mythos)-[5-9](?:$|[-.@:_])/.test(bare)) return true
  if (/(?:^|[-./:_])claude-[5-9](?:$|[-.@:_])/.test(bare)) return true
  return false
}

const isGpt62PlusKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower
  return /(?:^|[-./:_])gpt-(?:6\.[2-9]|[7-9](?:\.\d+)?)(?:$|[-.@:_])/.test(bare)
}

/**
 * Whether this model/wire supports Anthropic mid-conversation ephemeral system messages
 * (`{ role: "system", clear_at: "next_user_message" }`).
 */
export const supportsAnthropicClearAt = (
  model: { readonly api: string; readonly key: string; readonly catalogKey?: string } | null | undefined
): boolean =>
  model !== null &&
  model !== undefined &&
  model.api === "anthropic-messages" &&
  (isClaudeClearAtKey(model.key) || (model.catalogKey !== undefined && isClaudeClearAtKey(model.catalogKey)))

/**
 * Whether this model/wire supports OpenAI GPT-6.2+ (or any prefix-locked Responses model)
 * top-level `instructions` as a turn-scoped ephemeral tail slot (while the static system prompt
 * stays cached in `input[0]` as `developer`).
 */
export const supportsOpenAIEphemeralInstructions = (
  model: {
    readonly api: string
    readonly key: string
    readonly catalogKey?: string
    readonly thinkingBinding?: "prefix_bound" | "unbound"
  } | null | undefined
): boolean =>
  model !== null &&
  model !== undefined &&
  model.api === "openai-responses" &&
  (model.thinkingBinding === "prefix_bound" ||
    isGpt62PlusKey(model.key) ||
    (model.catalogKey !== undefined && isGpt62PlusKey(model.catalogKey)))

/** Whether this model/wire natively routes turn-scoped volatile tails without mutating history. */
export const supportsNativeEphemeralTail = (
  model: {
    readonly api: string
    readonly key: string
    readonly catalogKey?: string
    readonly thinkingBinding?: "prefix_bound" | "unbound"
  } | null | undefined
): boolean => supportsAnthropicClearAt(model) || supportsOpenAIEphemeralInstructions(model)

const asObj = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const stripSentinel = (text: string): string | null =>
  text.startsWith(CLEAR_AT_SENTINEL) ? text.slice(CLEAR_AT_SENTINEL.length) : null

/** Strips internal `CLEAR_AT_SENTINEL` if present (used by Request Inspector display). */
export const cleanClearAtText = (text: string): string =>
  text.startsWith(CLEAR_AT_SENTINEL) ? text.slice(CLEAR_AT_SENTINEL.length) : text

/**
 * Splits any `CLEAR_AT_SENTINEL`-tagged text blocks out of Anthropic Messages `user` turns into
 * dedicated `{ role: "system", clear_at: "next_user_message", content: [{ type: "text", text }] }`
 * messages immediately following their preceding `user` turn.
 *
 * Also enforces Anthropic's live-verified constraints:
 * 1. Never leaves `cache_control` on a `clear_at` system message (returns 400).
 * 2. Places an explicit `cache_control` marker on the final preceding `user` turn (unless caching
 *    is disabled via `cacheRetention === "none"`), ensuring 100% KV cache reuse across turns.
 * 3. Adds `mid-conversation-system-clear-at-2026-08-21` to `payload.betas` on direct / Bedrock /
 *    Vertex endpoints (OpenRouter auto-attaches it).
 */
export const applyAnthropicEphemeralClearAt = (
  payload: Record<string, unknown>,
  options: {
    readonly target: { readonly kind: string; readonly provider?: string | undefined; readonly api: string }
    readonly cacheRetention?: "none" | "short" | "long" | undefined
  }
): Record<string, unknown> => {
  if (!Array.isArray(payload.messages)) return payload
  const out: Array<Record<string, unknown>> = []
  let hasClearAt = false
  let foundMarker: unknown = undefined

  const harvestMarker = (value: unknown) => {
    if (foundMarker !== undefined) return
    if (Array.isArray(value)) {
      for (const item of value) harvestMarker(item)
      return
    }
    const obj = asObj(value)
    if (!obj) return
    if (obj.cache_control !== undefined) {
      foundMarker = obj.cache_control
      return
    }
    for (const v of Object.values(obj)) harvestMarker(v)
  }
  harvestMarker(payload)
  const fallbackMarker =
    foundMarker ?? (options.cacheRetention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" })

  for (const raw of payload.messages) {
    const msg = asObj(raw)
    if (!msg) {
      out.push(raw as Record<string, unknown>)
      continue
    }
    if (msg.role !== "user") {
      out.push(msg)
      continue
    }
    const content = msg.content
    if (typeof content === "string") {
      const stripped = stripSentinel(content)
      if (stripped !== null) {
        const prev = out.at(-1)
        if (prev?.role === "user") {
          hasClearAt = true
          out.push({
            role: "system",
            clear_at: "next_user_message",
            content: [{ type: "text", text: stripped }]
          })
        } else {
          out.push({ ...msg, content: [{ type: "text", text: stripped }] })
        }
      } else {
        out.push(msg)
      }
      continue
    }
    if (!Array.isArray(content)) {
      out.push(msg)
      continue
    }
    // Split contiguous blocks inside this `user` message into alternating normal user blocks
    // and extracted `clear_at` system messages (preserving exact order even when pi-ai merged
    // consecutive user turns).
    let pendingUserBlocks: Array<Record<string, unknown>> = []
    let hadMarkerOnClearAt = false
    const flushUser = () => {
      if (pendingUserBlocks.length === 0) return
      out.push({ ...msg, content: pendingUserBlocks })
      pendingUserBlocks = []
    }
    for (const rawBlock of content) {
      const block = asObj(rawBlock)
      const textVal = block?.type === "text" && typeof block.text === "string" ? block.text : null
      const stripped = textVal !== null ? stripSentinel(textVal) : null
      if (stripped !== null) {
        if (block?.cache_control !== undefined) hadMarkerOnClearAt = true
        flushUser()
        const prev = out.at(-1)
        if (prev?.role === "user") {
          hasClearAt = true
          out.push({
            role: "system",
            clear_at: "next_user_message",
            content: [{ type: "text", text: stripped }]
          })
        } else {
          // Defensive fallback: never emit `clear_at` without a preceding `user` turn.
          pendingUserBlocks.push({ type: "text", text: stripped })
        }
      } else {
        pendingUserBlocks.push(rawBlock as Record<string, unknown>)
      }
    }
    flushUser()
    // If pi-ai had placed its trailing cache_control marker onto the clear_at block (or if the
    // final message of this request is a clear_at system message and caching is enabled), move
    // the cache breakpoint onto the immediately preceding user message.
    if (hadMarkerOnClearAt && options.cacheRetention !== "none") {
      const lastClearIdx = out.length - 1
      if (lastClearIdx >= 1 && out[lastClearIdx]?.clear_at === "next_user_message") {
        const prevUser = out[lastClearIdx - 1]
        if (prevUser?.role === "user" && Array.isArray(prevUser.content) && prevUser.content.length > 0) {
          const lastBlock = asObj(prevUser.content.at(-1))
          if (lastBlock && lastBlock.cache_control === undefined) {
            prevUser.content[prevUser.content.length - 1] = { ...lastBlock, cache_control: fallbackMarker }
          }
        }
      }
    }
  }

  if (!hasClearAt) return payload

  // Ensure the final preceding `user` turn right before a trailing `clear_at` message has an
  // explicit `cache_control` breakpoint whenever caching is enabled (live-verified: automatic
  // top-level cache_control alone misses the final turn's cache on Anthropic).
  if (options.cacheRetention !== "none" && out.length >= 2 && out.at(-1)?.clear_at === "next_user_message") {
    const prevUser = out[out.length - 2]
    if (prevUser?.role === "user") {
      const blocks =
        typeof prevUser.content === "string"
          ? [{ type: "text", text: prevUser.content }]
          : Array.isArray(prevUser.content)
            ? [...(prevUser.content as Array<Record<string, unknown>>)]
            : []
      const last = blocks.findLast((b) => !String(asObj(b)?.type ?? "").includes("thinking"))
      const lastObj = asObj(last)
      if (lastObj && lastObj.cache_control === undefined) {
        const idx = blocks.lastIndexOf(last!)
        blocks[idx] = { ...lastObj, cache_control: fallbackMarker }
        out[out.length - 2] = { ...prevUser, content: blocks }
      }
    }
  }

  const isOpenRouter = isOpenRouterTarget(options.target)
  const existingBetas = Array.isArray(payload.betas)
    ? payload.betas.filter((b): b is string => typeof b === "string" && b !== ANTHROPIC_CLEAR_AT_BETA)
    : []
  return {
    ...payload,
    messages: out,
    ...(!isOpenRouter ? { betas: [...existingBetas, ANTHROPIC_CLEAR_AT_BETA] } : {})
  }
}
