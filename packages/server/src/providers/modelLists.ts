// Fetching a connection's model list from its upstream (spec/PROVIDERS.md §3.3). Each
// kind's API is used as that upstream defines it; the base URL moves the whole API.
// What a list reports beats pi-ai's catalog, because it describes the endpoint in use.
import { OpenRouterProviderCatalogEntry } from "@dreamspan/shared/openrouterRouting.ts"
import type { ModelEndpoint, ModelUpstream, Price } from "@dreamspan/shared/providers.ts"
import { Effect, Schema } from "effect"
import { listInferHubModels } from "./inferhub.ts"
import { listNagaModels } from "./naga.ts"
import { listUnoRouterModels } from "./unorouter.ts"

export class ModelListError extends Schema.TaggedError<ModelListError>()("ModelListError", {
  reason: Schema.Literals(["auth", "not_found", "http", "network", "parse"]),
  status: Schema.NullOr(Schema.Int),
  message: Schema.String
}) {}

export interface ListedModel {
  readonly key: string
  readonly upstream: ModelUpstream
}

// --- Response shapes. Only what we read; everything else is ignored. -----------------

const OptionalNumber = Schema.optionalKey(Schema.NullOr(Schema.Number))
/** OpenRouter reports prices as decimal strings in USD per token. */
const PerToken = Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])))

const OpenAiModel = Schema.Struct({
  id: Schema.String,
  // OpenRouter
  name: Schema.optionalKey(Schema.String),
  context_length: OptionalNumber,
  top_provider: Schema.optionalKey(Schema.NullOr(Schema.Struct({ max_completion_tokens: OptionalNumber }))),
  architecture: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        input_modalities: Schema.optionalKey(Schema.Array(Schema.String)),
        output_modalities: Schema.optionalKey(Schema.Array(Schema.String))
      })
    )
  ),
  supported_parameters: Schema.optionalKey(Schema.Array(Schema.String)),
  pricing: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        prompt: PerToken,
        completion: PerToken,
        input_cache_read: PerToken,
        input_cache_write: PerToken,
        image: PerToken,
        image_output: PerToken
      })
    )
  ),
  // vLLM: the context the server was started with.
  max_model_len: OptionalNumber,
  // Groq and Requesty (`context_window`), Requesty (`max_output_tokens`), xAI's language-models
  // list (`input_modalities` / `output_modalities`): each documents the field in its models-list response.
  context_window: OptionalNumber,
  max_output_tokens: OptionalNumber,
  input_modalities: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  output_modalities: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)))
})
const OpenAiList = Schema.Struct({ data: Schema.Array(OpenAiModel) })
const OpenRouterImageModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String))
})
const OpenRouterImageModelList = Schema.Struct({ data: Schema.Array(OpenRouterImageModel) })

// OpenRouter's `GET /models/{author}/{slug}/endpoints` (https://openrouter.ai/docs/api-reference):
// `data.endpoints[]`, each with `tag` (the routing slug), `provider_name`, `context_length` and
// `pricing` as decimal strings in USD per token, a fractional `discount`, and `overrides` that
// apply under conditions (a prompt length, a UTC window).
const EndpointPricing = Schema.Struct({
  prompt: PerToken,
  completion: PerToken,
  input_cache_read: PerToken,
  input_cache_write: PerToken,
  input_cache_write_1h: PerToken,
  discount: OptionalNumber,
  overrides: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          prompt: PerToken,
          completion: PerToken,
          input_cache_read: PerToken,
          input_cache_write: PerToken,
          input_cache_write_1h: PerToken,
          min_prompt_tokens: OptionalNumber,
          utc_days: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
          utc_start: OptionalNumber,
          utc_end: OptionalNumber
        })
      )
    )
  )
})
const PercentileMetric = Schema.optionalKey(
  Schema.NullOr(
    Schema.Struct({
      p50: OptionalNumber
    })
  )
)
const EndpointsResponse = Schema.Struct({
  data: Schema.Struct({
    endpoints: Schema.Array(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        provider_name: Schema.optionalKey(Schema.String),
        tag: Schema.optionalKey(Schema.NullOr(Schema.String)),
        context_length: OptionalNumber,
        max_prompt_tokens: OptionalNumber,
        max_completion_tokens: OptionalNumber,
        quantization: Schema.optionalKey(Schema.NullOr(Schema.String)),
        service_tier: Schema.optionalKey(Schema.NullOr(Schema.String)),
        status: OptionalNumber,
        uptime_last_30m: OptionalNumber,
        uptime_last_1d: OptionalNumber,
        supports_implicit_caching: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
        supported_parameters: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        latency_last_30m: PercentileMetric,
        throughput_last_30m: PercentileMetric,
        pricing: Schema.optionalKey(Schema.NullOr(EndpointPricing))
      })
    )
  })
})

const OpenRouterProvidersResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      name: Schema.String,
      privacy_policy_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
      terms_of_service_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
      status_page_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
      headquarters: Schema.optionalKey(Schema.NullOr(Schema.String)),
      datacenters: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)))
    })
  )
})

const OpenRouterZdrResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      model_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      tag: Schema.optionalKey(Schema.NullOr(Schema.String)),
      provider_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      safety_retention: Schema.optionalKey(Schema.NullOr(Schema.Boolean))
    })
  )
})

const AnthropicModel = Schema.Struct({
  id: Schema.String,
  display_name: Schema.optionalKey(Schema.String),
  max_input_tokens: OptionalNumber,
  max_tokens: OptionalNumber
})
const AnthropicList = Schema.Struct({
  data: Schema.Array(AnthropicModel),
  has_more: Schema.optionalKey(Schema.Boolean),
  last_id: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const GoogleModel = Schema.Struct({
  name: Schema.String,
  displayName: Schema.optionalKey(Schema.String),
  inputTokenLimit: OptionalNumber,
  outputTokenLimit: OptionalNumber,
  supportedGenerationMethods: Schema.optionalKey(Schema.Array(Schema.String)),
  thinking: Schema.optionalKey(Schema.Boolean)
})
const GoogleList = Schema.Struct({
  models: Schema.optionalKey(Schema.Array(GoogleModel)),
  nextPageToken: Schema.optionalKey(Schema.String)
})

// --- Mapping to what users see ------------------------------------------------------

const perMillion = (value: string | number | null | undefined) => {
  if (value === null || value === undefined) return undefined
  const n = typeof value === "number" ? value : Number(value)
  // OpenRouter uses -1 for "varies" (its router models). Rounded: 0.0000008 per token times a
  // million is not 0.7999999999999999.
  return Number.isFinite(n) && n >= 0 ? Number((n * 1e6).toPrecision(12)) : undefined
}

const defined = <A extends Record<string, unknown>>(record: A) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== null)) as {
    [K in keyof A]?: NonNullable<A[K]>
  }

const OPENAI_IMAGE_ONLY_RE = /(?:^|\/)(?:gpt-image-|dall-e-|chatgpt-image-)/i

const fromOpenAi = (model: typeof OpenAiModel.Type, isOpenRouter = false): ModelUpstream => {
  const input = perMillion(model.pricing?.prompt)
  const output = perMillion(model.pricing?.completion)
  const modalities = model.architecture?.input_modalities ?? model.input_modalities ?? undefined
  const outModalities = (model.architecture?.output_modalities ?? model.output_modalities ?? undefined)?.map((m) =>
    m.toLowerCase()
  )
  const hasImageOut = outModalities?.includes("image") === true
  const openAiImageOnly = OPENAI_IMAGE_ONLY_RE.test(model.id)
  const imageGen = hasImageOut || openAiImageOnly || undefined
  const imageOnly =
    openAiImageOnly || (hasImageOut && outModalities !== undefined && !outModalities.includes("text")) || undefined
  const imageWire = imageGen ? (isOpenRouter ? ("openrouter" as const) : ("openai-images" as const)) : undefined
  // OpenRouter's `pricing.image` is the per-INPUT-image vision charge on text models, NOT a
  // per-request surcharge. Only `pricing.image_output` (or `pricing.image` on pure image-only
  // models that have no token pricing) represents an output image generation price.
  const parseNonNeg = (raw: string | number | null | undefined) =>
    raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : undefined
  const perImageOut = parseNonNeg(model.pricing?.image_output)
  const perImageFallback =
    imageOnly === true && input === undefined && output === undefined ? parseNonNeg(model.pricing?.image) : undefined
  const perImage = imageGen ? (perImageOut ?? perImageFallback) : undefined
  const parameters = model.supported_parameters
  return defined({
    name: model.name,
    context: model.context_length ?? model.context_window ?? model.max_model_len ?? undefined,
    maxOutput: model.top_provider?.max_completion_tokens ?? model.max_output_tokens ?? undefined,
    vision: modalities ? modalities.includes("image") : undefined,
    tools: parameters ? parameters.includes("tools") : undefined,
    reasoning: parameters ? parameters.includes("reasoning") : undefined,
    compat: parameters?.includes("verbosity") ? { supportsVerbosity: true } : undefined,
    imageGen,
    imageOnly,
    imageWire,
    price:
      input !== undefined && output !== undefined
        ? defined({
            input,
            output,
            cacheRead: perMillion(model.pricing?.input_cache_read),
            cacheWrite: perMillion(model.pricing?.input_cache_write),
            ...(imageOnly === true && perImage !== undefined ? { perRequest: perImage } : {})
          })
        : perImage !== undefined
          ? { input: 0, output: 0, perRequest: perImage }
          : undefined
  }) as ModelUpstream
}

/** An endpoint's price per million tokens, its discount applied; conditional overrides on prompt length become tiers. */
const endpointPrice = (pricing: typeof EndpointPricing.Type | null | undefined): Price | undefined => {
  const keep = 1 - Math.min(Math.max(pricing?.discount ?? 0, 0), 1)
  const scaled = (value: string | number | null | undefined) => {
    const n = perMillion(value)
    // Rounded: 0.0000002 per token times a million is not 0.19999999999999998.
    return n === undefined ? undefined : Number((n * keep).toPrecision(12))
  }
  const input = scaled(pricing?.prompt)
  const output = scaled(pricing?.completion)
  if (input === undefined || output === undefined) return undefined
  const cacheRead = scaled(pricing?.input_cache_read)
  const cacheWrite = scaled(pricing?.input_cache_write)
  const cacheWriteLong = scaled(pricing?.input_cache_write_1h)
  const tiers = (pricing?.overrides ?? [])
    .filter(
      (o) =>
        typeof o.min_prompt_tokens === "number" &&
        o.min_prompt_tokens >= 0 &&
        (o.utc_days === undefined || o.utc_days === null) &&
        o.utc_start == null &&
        o.utc_end == null
    )
    .map((o) =>
      defined({
        inputTokensAbove: o.min_prompt_tokens,
        input: scaled(o.prompt) ?? input,
        output: scaled(o.completion) ?? output,
        cacheRead: scaled(o.input_cache_read) ?? cacheRead,
        cacheWrite: scaled(o.input_cache_write) ?? cacheWrite,
        cacheWriteLong: scaled(o.input_cache_write_1h) ?? cacheWriteLong
      })
    )
    .sort((a, b) => a.inputTokensAbove! - b.inputTokensAbove!) as NonNullable<Price["tiers"]>
  return defined({
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWriteLong,
    tiers: tiers.length > 0 ? tiers : undefined
  }) as Price
}

/** The endpoints a decoded response lists; one without a tag or a name is left out. */
const endpointsOf = (response: typeof EndpointsResponse.Type): Array<ModelEndpoint> =>
  response.data.endpoints.flatMap((e) => {
    const tag = e.tag?.trim()
    const name = (e.provider_name ?? e.name)?.trim()
    if (!tag && !name) return []
    const price = endpointPrice(e.pricing)
    const quantization = e.quantization?.trim() || undefined
    const serviceTier = e.service_tier?.trim() || undefined
    const latencyP50Ms = typeof e.latency_last_30m?.p50 === "number" ? e.latency_last_30m.p50 : undefined
    const throughputP50 = typeof e.throughput_last_30m?.p50 === "number" ? e.throughput_last_30m.p50 : undefined
    return [
      {
        tag: tag || name!,
        name: name || tag!,
        ...(typeof e.context_length === "number" ? { context: e.context_length } : {}),
        ...(typeof e.max_prompt_tokens === "number" ? { maxPrompt: e.max_prompt_tokens } : {}),
        ...(typeof e.max_completion_tokens === "number" ? { maxOutput: e.max_completion_tokens } : {}),
        ...(price ? { price } : {}),
        ...(quantization ? { quantization } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(typeof e.supports_implicit_caching === "boolean" ? { implicitCaching: e.supports_implicit_caching } : {}),
        ...(typeof e.status === "number" ? { status: e.status } : {}),
        ...(typeof e.uptime_last_30m === "number" ? { uptime30m: e.uptime_last_30m } : {}),
        ...(typeof e.uptime_last_1d === "number" ? { uptime1d: e.uptime_last_1d } : {}),
        ...(latencyP50Ms !== undefined ? { latencyP50Ms } : {}),
        ...(throughputP50 !== undefined ? { throughputP50 } : {}),
        ...(e.supported_parameters && e.supported_parameters.length > 0
          ? { supportedParameters: [...e.supported_parameters] }
          : {})
      }
    ]
  })

const fromAnthropic = (model: typeof AnthropicModel.Type): ModelUpstream =>
  defined({
    name: model.display_name,
    context: model.max_input_tokens ?? undefined,
    maxOutput: model.max_tokens ?? undefined
  }) as ModelUpstream

const fromGoogle = (model: typeof GoogleModel.Type): ModelUpstream => {
  const key = model.name.replace(/^models\//, "")
  const methods = model.supportedGenerationMethods ?? []
  const isImagen = /^imagen-/i.test(key) && methods.includes("predict")
  const isGeminiImage = /image/i.test(key) && methods.includes("generateContent")
  return defined({
    name: model.displayName,
    context: model.inputTokenLimit ?? undefined,
    maxOutput: model.outputTokenLimit ?? undefined,
    reasoning: model.thinking,
    ...(isImagen ? { imageGen: true, imageOnly: true, imageWire: "google-imagen" as const } : {}),
    ...(isGeminiImage ? { imageGen: true, imageWire: "google-gemini" as const } : {})
  }) as ModelUpstream
}

// --- Fetching -----------------------------------------------------------------------

export interface ListRequest {
  readonly baseUrl: string
  readonly apiKey: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly fetch: typeof fetch
  /** Removes the connection's secrets; applied before error bodies are shortened. */
  readonly scrub: (text: string) => string
}

const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`

const getJson = (request: ListRequest, url: string, auth: Record<string, string>) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        request.fetch(url, { headers: { accept: "application/json", ...auth, ...request.headers }, signal }),
      catch: (error) => new ModelListError({ reason: "network", status: null, message: String(error) })
    })
    if (!response.ok) {
      const body = yield* Effect.promise(() => response.text().catch(() => ""))
      return yield* new ModelListError({
        reason:
          response.status === 401 || response.status === 403 ? "auth" : response.status === 404 ? "not_found" : "http",
        status: response.status,
        // Scrub first: a key straddling the cut would otherwise survive in part.
        message: `${response.status} ${response.statusText}${body ? `: ${request.scrub(body).slice(0, 300)}` : ""}`
      })
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: () => new ModelListError({ reason: "parse", status: response.status, message: "the list isn't JSON" })
    })
  })

const decode =
  <S extends Schema.Top>(schema: S) =>
  (raw: unknown) =>
    Schema.decodeUnknownEffect(schema)(raw).pipe(
      Effect.mapError(
        (error) =>
          new ModelListError({ reason: "parse", status: null, message: `unexpected list format: ${error.message}` })
      )
    ) as Effect.Effect<S["Type"], ModelListError>

/** OpenRouter's `author/slug` for a model key, including `:free` and routing variants like `:nitro`. */
export const endpointsPath = (key: string) => {
  const [author, slug, ...rest] = key.split("/")
  return author && slug && rest.length === 0 && !author.includes(":")
    ? `models/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/endpoints`
    : null
}

/** Fetches OpenRouter's endpoint list for a model, with the models list's authentication and transport. */
export const fetchEndpoints = (request: ListRequest, key: string) =>
  Effect.gen(function* () {
    const path = endpointsPath(key)
    if (path === null)
      return yield* new ModelListError({ reason: "not_found", status: null, message: "no endpoint list for this id" })
    const raw = yield* getJson(
      request,
      joinUrl(request.baseUrl, path),
      request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    )
    return endpointsOf(yield* decode(EndpointsResponse)(raw))
  })

/** Global OpenRouter ZDR lookup: `model_id (lowercase)` → `tag (lowercase)` → `safety_retention`. */
export type OpenRouterZdrIndex = ReadonlyMap<string, ReadonlyMap<string, boolean>>

/** Fetches OpenRouter's ZDR/Safety-Retention endpoint directory (`GET /endpoints/zdr`). */
export const fetchOpenRouterZdrEndpoints = (request: ListRequest): Effect.Effect<OpenRouterZdrIndex, ModelListError> =>
  Effect.gen(function* () {
    const raw = yield* getJson(
      request,
      joinUrl(request.baseUrl, "endpoints/zdr"),
      request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    )
    const decoded = yield* decode(OpenRouterZdrResponse)(raw)
    const index = new Map<string, Map<string, boolean>>()
    for (const entry of decoded.data) {
      const modelId = entry.model_id?.trim().toLowerCase()
      const tag = entry.tag?.trim().toLowerCase()
      if (!modelId || !tag) continue
      let tags = index.get(modelId)
      if (!tags) {
        tags = new Map<string, boolean>()
        index.set(modelId, tags)
      }
      tags.set(tag, entry.safety_retention === true)
    }
    return index
  })

/** Annotates a model's endpoints with ZDR status by joining against `/endpoints/zdr`. */
export const applyZdrToEndpoints = (
  modelKey: string,
  endpoints: ReadonlyArray<ModelEndpoint>,
  zdrIndex: OpenRouterZdrIndex
): Array<ModelEndpoint> => {
  const lower = modelKey.trim().toLowerCase()
  const base = lower.split(":", 1)[0]!
  const tags = zdrIndex.get(lower) ?? (base !== lower ? zdrIndex.get(base) : undefined)
  return endpoints.map((endpoint) => {
    const safety = tags?.get(endpoint.tag.trim().toLowerCase())
    const zdr: "zdr" | "safety_retention" | "none" = safety === undefined ? "none" : safety ? "safety_retention" : "zdr"
    return { ...endpoint, zdr }
  })
}

/** Fetches OpenRouter's global provider directory (`GET /providers`). */
export const fetchOpenRouterProviders = (
  request: ListRequest
): Effect.Effect<Array<OpenRouterProviderCatalogEntry>, ModelListError> =>
  Effect.gen(function* () {
    const raw = yield* getJson(
      request,
      joinUrl(request.baseUrl, "providers"),
      request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    )
    const decoded = yield* decode(OpenRouterProvidersResponse)(raw)
    return decoded.data
      .filter((entry) => entry.slug.trim() !== "" && entry.name.trim() !== "")
      .map(
        (entry) =>
          new OpenRouterProviderCatalogEntry({
            slug: entry.slug.trim(),
            name: entry.name.trim(),
            ...(entry.privacy_policy_url !== undefined ? { privacyPolicyUrl: entry.privacy_policy_url } : {}),
            ...(entry.terms_of_service_url !== undefined ? { termsOfServiceUrl: entry.terms_of_service_url } : {}),
            ...(entry.status_page_url !== undefined ? { statusPageUrl: entry.status_page_url } : {}),
            ...(entry.headquarters !== undefined ? { headquarters: entry.headquarters } : {}),
            ...(entry.datacenters && entry.datacenters.length > 0 ? { datacenters: [...entry.datacenters] } : {})
          })
      )
      .sort((a, b) => a.name.localeCompare(b.name))
  })

const MAX_PAGES = 20

/** The list formats the built-in kinds use; a plugin kind brings its own lister. */
export const modelListers: Record<
  | "openai"
  | "openrouter"
  | "anthropic"
  | "google"
  | "openrouterDecisions"
  | "unorouter"
  | "inferhub"
  | "naga"
  | "nagaMessages"
  | "nagaResponses",
  (request: ListRequest) => Effect.Effect<Array<ListedModel>, ModelListError>
> = {
  unorouter: (request) => listUnoRouterModels(request),
  inferhub: (request) => listInferHubModels(request),
  naga: (request) => listNagaModels(request, "chat.completions"),
  nagaMessages: (request) => listNagaModels(request, "messages"),
  nagaResponses: (request) => listNagaModels(request, "responses"),

  openrouter: (request) =>
    Effect.gen(function* () {
      const auth = request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
      const modelsUrl = joinUrl(request.baseUrl, "models")
      const imageModalitiesUrl = `${modelsUrl}?output_modalities=image`
      const imageCatalogUrl = joinUrl(request.baseUrl, "images/models")

      // Fetch the standard catalog alongside OpenRouter's image-output & dedicated `/images/models` catalogs.
      const [mainList, imageModalityList, dedicatedImageList] = yield* Effect.all([
        getJson(request, modelsUrl, auth).pipe(Effect.flatMap(decode(OpenAiList))),
        getJson(request, imageModalitiesUrl, auth).pipe(
          Effect.flatMap(decode(OpenAiList)),
          Effect.orElseSucceed(() => ({ data: [] as ReadonlyArray<typeof OpenAiModel.Type> }))
        ),
        getJson(request, imageCatalogUrl, auth).pipe(
          Effect.flatMap(decode(OpenRouterImageModelList)),
          Effect.orElseSucceed(() => ({ data: [] as ReadonlyArray<typeof OpenRouterImageModel.Type> }))
        )
      ])

      const byKey = new Map<string, ListedModel>()
      for (const model of mainList.data) {
        byKey.set(model.id, { key: model.id, upstream: fromOpenAi(model, true) })
      }
      for (const model of imageModalityList.data) {
        const parsed = fromOpenAi(model, true)
        const outModalities = (model.architecture?.output_modalities ?? model.output_modalities ?? undefined)?.map(
          (m) => m.toLowerCase()
        )
        const existing = byKey.get(model.id)
        if (existing) {
          byKey.set(model.id, {
            key: model.id,
            upstream: {
              ...existing.upstream,
              imageGen: true,
              imageWire: "openrouter"
            }
          })
        } else {
          const outputsText = outModalities?.includes("text") === true
          byKey.set(model.id, {
            key: model.id,
            upstream: {
              ...parsed,
              imageGen: true,
              imageWire: "openrouter",
              ...(!outputsText ? { imageOnly: true } : {})
            }
          })
        }
      }
      for (const item of dedicatedImageList.data) {
        const existing = byKey.get(item.id)
        if (existing) {
          byKey.set(item.id, {
            key: item.id,
            upstream: {
              ...existing.upstream,
              ...(existing.upstream.name === undefined && item.name ? { name: item.name } : {}),
              imageGen: true,
              imageWire: "openrouter"
            }
          })
        } else {
          byKey.set(item.id, {
            key: item.id,
            upstream: {
              ...(item.name ? { name: item.name } : {}),
              imageGen: true,
              imageOnly: true,
              imageWire: "openrouter"
            }
          })
        }
      }
      return [...byKey.values()]
    }),

  openai: (request) => {
    const isOpenRouter = URL.canParse(request.baseUrl) && new URL(request.baseUrl).hostname === "openrouter.ai"
    return getJson(
      request,
      joinUrl(request.baseUrl, "models"),
      request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    ).pipe(
      Effect.flatMap(decode(OpenAiList)),
      Effect.map((list) => list.data.map((model) => ({ key: model.id, upstream: fromOpenAi(model, isOpenRouter) })))
    )
  },

  openrouterDecisions: (request) => {
    const parsed = URL.canParse(request.baseUrl) ? new URL(request.baseUrl) : null
    const listUrl = parsed
      ? `${parsed.origin}/api/v1/models?output_modalities=decisions`
      : "https://openrouter.ai/api/v1/models?output_modalities=decisions"
    return getJson(request, listUrl, request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}).pipe(
      Effect.flatMap(decode(OpenAiList)),
      Effect.map((list) => list.data.map((model) => ({ key: model.id, upstream: fromOpenAi(model) })))
    )
  },

  anthropic: (request) =>
    Effect.gen(function* () {
      const auth = { "x-api-key": request.apiKey ?? "", "anthropic-version": "2023-06-01" }
      const models: Array<ListedModel> = []
      let after: string | null = null
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = joinUrl(
          request.baseUrl,
          `v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`
        )
        const list = yield* getJson(request, url, auth).pipe(Effect.flatMap(decode(AnthropicList)))
        models.push(...list.data.map((model) => ({ key: model.id, upstream: fromAnthropic(model) })))
        if (!list.has_more || !list.last_id) break
        after = list.last_id
      }
      return models
    }),

  google: (request) =>
    Effect.gen(function* () {
      const auth = request.apiKey ? { "x-goog-api-key": request.apiKey } : {}
      const models: Array<ListedModel> = []
      let token: string | undefined
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = joinUrl(
          request.baseUrl,
          `models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`
        )
        const list = yield* getJson(request, url, auth).pipe(Effect.flatMap(decode(GoogleList)))
        for (const model of list.models ?? []) {
          const methods = model.supportedGenerationMethods
          const key = model.name.replace(/^models\//, "")
          const isGenerate = !methods || methods.includes("generateContent")
          const isImagen = /^imagen-/i.test(key) && methods?.includes("predict") === true
          // Embedding and other non-chat/non-image models can't be used for generation.
          if (!isGenerate && !isImagen) continue
          models.push({ key, upstream: fromGoogle(model) })
        }
        token = list.nextPageToken
        if (!token) break
      }
      return models
    })
}
