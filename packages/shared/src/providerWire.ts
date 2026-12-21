// Per-model wire protocol selection for multi-dialect router connections (OpenRouter, UnoRouter,
// InferHub, NagaAI). One connection per router automatically dispatches each model over its best
// native wire API (e.g. Anthropic Messages for Claude, OpenAI Responses for GPT-5/6+/o-series),
// with an optional per-model `wireApi` override in Model Settings.
import { Schema } from "effect"

export const RouterWireApi = Schema.Literals([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai"
])
export type RouterWireApi = typeof RouterWireApi.Type

export const WIRE_API_LABELS: Readonly<Record<RouterWireApi, string>> = {
  "openai-completions": "Chat Completions",
  "openai-responses": "Responses (OpenAI)",
  "anthropic-messages": "Messages (Anthropic)",
  "google-generative-ai": "Gemini API"
}

const ROUTER_WIRE_OPTIONS: Readonly<Record<string, ReadonlyArray<RouterWireApi>>> = {
  openrouter: ["anthropic-messages", "openai-responses", "openai-completions"],
  unorouter: ["anthropic-messages", "openai-responses", "openai-completions"],
  inferhub: ["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"],
  naga: ["anthropic-messages", "openai-responses", "openai-completions"]
}

/** Legacy multi-API router kinds folded into a single unified router connection. */
export const LEGACY_ROUTER_KIND_MAP: Readonly<
  Record<string, { readonly kind: string; readonly provider: string; readonly wireApi: RouterWireApi }>
> = {
  "openrouter-responses": { kind: "openrouter", provider: "openrouter", wireApi: "openai-responses" },
  "unorouter-anthropic": { kind: "unorouter", provider: "unorouter", wireApi: "anthropic-messages" },
  "inferhub-responses": { kind: "inferhub", provider: "inferhub", wireApi: "openai-responses" },
  "inferhub-anthropic": { kind: "inferhub", provider: "inferhub", wireApi: "anthropic-messages" },
  "inferhub-google": { kind: "inferhub", provider: "inferhub", wireApi: "google-generative-ai" },
  "naga-responses": { kind: "naga", provider: "naga", wireApi: "openai-responses" },
  "naga-anthropic": { kind: "naga", provider: "naga", wireApi: "anthropic-messages" }
}

const routerIdFor = (provider?: string | null, kind?: string | null): string | null => {
  if (provider && Object.hasOwn(ROUTER_WIRE_OPTIONS, provider)) return provider
  if (kind && Object.hasOwn(ROUTER_WIRE_OPTIONS, kind)) return kind
  if (kind && Object.hasOwn(LEGACY_ROUTER_KIND_MAP, kind)) return LEGACY_ROUTER_KIND_MAP[kind]!.provider
  return null
}

/**
 * Supported wire APIs for a multi-dialect router connection, or `null` for single-API connections
 * (such as direct Anthropic, OpenAI, Google, or a custom OpenAI-compatible server).
 */
export const routerWireOptions = (
  provider?: string | null,
  kind?: string | null
): ReadonlyArray<RouterWireApi> | null => {
  const id = routerIdFor(provider, kind)
  return id ? ROUTER_WIRE_OPTIONS[id]! : null
}

const isClaudeRouterKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower
  return (
    /^~?anthropic\/claude/.test(lower) ||
    /^claude-(?:opus|sonnet|haiku|fable|mythos|[3-9])/.test(bare) ||
    /^uno\.claude/.test(lower)
  )
}

const stripRouterModelPrefix = (key: string): string => {
  const lower = key.trim().toLowerCase()
  const afterSlash = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower
  return afterSlash.replace(/^(?:uno\.|or-)/, "")
}

const isOpenAIResponsesRouterKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  const bare = stripRouterModelPrefix(key)
  const isOpenAI =
    /^~?openai\//.test(lower) ||
    /^(?:gpt-[5-9](?:[-.:]|$)|o[134](?:[-.:]|$)|codex)/.test(bare)
  if (!isOpenAI) return false
  // GPT-5+, GPT-6+, o1/o3/o4, and Codex models use Responses API natively on routers.
  return /^(?:gpt-[5-9](?:[-.:]|$)|o[134](?:[-.:]|$)|codex)/i.test(bare)
}

const isGeminiRouterKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower
  return /^~?google\/gemini/.test(lower) || /^gemini-/.test(bare)
}

/**
 * Automatic wire dialect for a model on a unified multi-API router connection.
 * Legacy dedicated kinds (e.g. `openrouter-responses`, `unorouter-anthropic`) keep their own
 * declared wire unless overridden per model so existing explicit connections never shift unexpectedly.
 */
export const defaultRouterWireApi = (input: {
  readonly provider?: string | null | undefined
  readonly kind?: string | null | undefined
  readonly api: string
  readonly key: string
}): string => {
  // Dedicated legacy kinds keep their explicit wire when not yet migrated.
  if (input.kind && Object.hasOwn(LEGACY_ROUTER_KIND_MAP, input.kind)) {
    return input.api
  }
  const router = routerIdFor(input.provider, input.kind)
  if (!router) return input.api
  if (router === "openrouter") {
    if (isClaudeRouterKey(input.key)) return "anthropic-messages"
    if (isOpenAIResponsesRouterKey(input.key)) return "openai-responses"
    return "openai-completions"
  }
  if (router === "inferhub" || router === "naga") {
    if (isClaudeRouterKey(input.key)) return "anthropic-messages"
    if (isOpenAIResponsesRouterKey(input.key)) return "openai-responses"
    if (router === "inferhub" && isGeminiRouterKey(input.key)) return "google-generative-ai"
    return "openai-completions"
  }
  // UnoRouter omits inline cache-write counts on Messages without an Account Access Token, so
  // Auto keeps Claude/other models on Chat Completions (per-model `anthropic-messages` override
  // still available), while OpenAI GPT-5/6+/o-series/Codex models automatically use Responses
  // for encrypted reasoning replay and GPT-6.2+ ephemeral `instructions`.
  if (router === "unorouter") {
    if (isOpenAIResponsesRouterKey(input.key)) return "openai-responses"
    return "openai-completions"
  }
  return input.api
}

/**
 * Effective wire API for a `(connection, model)` pair: explicit per-model `wireApi` override
 * (validated against the router's supported dialects), otherwise automatic router dispatch.
 */
export const resolveEffectiveWireApi = (input: {
  readonly provider?: string | null | undefined
  readonly kind?: string | null | undefined
  readonly api: string
  readonly key: string
  readonly wireApi?: RouterWireApi | null | undefined
}): string => {
  const options = routerWireOptions(input.provider, input.kind)
  if (options && input.wireApi && options.includes(input.wireApi)) return input.wireApi
  return defaultRouterWireApi(input)
}

/**
 * Adapts a router connection's base URL (normally `.../v1`) to the target wire SDK's expected root:
 * - `anthropic-messages`: Anthropic SDK appends `/v1/messages`, so strip trailing `/v1` or `/v1beta`.
 * - `openai-completions` / `openai-responses`: OpenAI SDK appends `/chat/completions` or `/responses`
 *   to `.../v1`, so ensure trailing `/v1` when switching from an Anthropic or Gemini base URL.
 * - `google-generative-ai`: Google SDK expects `.../v1beta`.
 */
export const wireBaseUrl = (baseUrl: string, targetApi: string, connectionApi: string): string => {
  if (targetApi === connectionApi) return baseUrl
  const trimmed = baseUrl.replace(/\/+$/, "")
  if (targetApi === "anthropic-messages") {
    if (trimmed.endsWith("/v1beta")) return trimmed.slice(0, -"/v1beta".length)
    if (trimmed.endsWith("/v1")) return trimmed.slice(0, -"/v1".length)
    return trimmed
  }
  if (targetApi === "google-generative-ai") {
    if (trimmed.endsWith("/v1beta")) return trimmed
    if (trimmed.endsWith("/v1")) return `${trimmed.slice(0, -"/v1".length)}/v1beta`
    return `${trimmed}/v1beta`
  }
  if (targetApi === "openai-completions" || targetApi === "openai-responses") {
    if (trimmed.endsWith("/v1beta")) return `${trimmed.slice(0, -"/v1beta".length)}/v1`
    if (trimmed.endsWith("/v1")) return trimmed
    return `${trimmed}/v1`
  }
  return baseUrl
}
