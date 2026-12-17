import { assert, describe, it } from "@effect/vitest"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { Connection, ConnectionId, Model, ModelId } from "@dreamspan/shared/providers.ts"
import { mergeInferHubRouting } from "@dreamspan/shared/inferhubRouting.ts"
import { mergeNagaRouting } from "@dreamspan/shared/nagaRouting.ts"
import { emptyPassiveStats, type RouteGuardEntry, type RouteGuardSpend } from "@dreamspan/shared/routeGuard.ts"
import { builtinProviders, providerBaseUrl } from "@dreamspan/shared/providerDefinitions.ts"
import { mergeUnoRouterRouting } from "@dreamspan/shared/unorouterRouting.ts"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { inspectRouterBlockState, routerOfConnection } from "../src/api/routerBlocks.ts"
import type { Reader, Writer } from "../src/db/Database.ts"
import { bestEffortCache, documentedCacheMinimum, documentedCachePolicy } from "../src/providers/cachePolicy.ts"
import { googleRequest } from "../src/providers/googleRequest.ts"
import {
  fetchInferHubUsage,
  listInferHubModels,
  parseInferHubErrorPayload,
  wrapInferHubFetch
} from "../src/providers/inferhub.ts"
import {
  applyNagaRoutingPayload,
  fetchNagaBalance,
  listNagaModels,
  parseNagaModelPricing,
  wrapNagaFetch
} from "../src/providers/naga.ts"
import { makeRouteGuardService, type UnoRouterConnectionContext } from "../src/providers/routeGuard.ts"
import { isUnoRouterErrorEvent } from "../src/providers/unorouter.ts"
import { captureUsageHeaders, emptyCapture, finalCounts, usageObservers } from "../src/providers/usage.ts"

const USER_ID = "user-1" as UserId
const CONN_ID = "conn-1" as ConnectionId
const NOW = 1_750_000_000_000

const makeStubDb = () => {
  const entries = new Map<string, RouteGuardEntry>()
  const spend = new Map<string, RouteGuardSpend>()
  const keyOf = (modelKey: string, routeId: string) => `${modelKey}|${routeId}`

  const reader = {
    ListRouteGuardEntries: ({ modelKey }: { modelKey?: string | null }) =>
      Effect.succeed([...entries.values()].filter((e) => (modelKey ? e.modelKey === modelKey : true))),
    GetRouteGuardSpend: ({ dayUtc }: { dayUtc: string }) =>
      Effect.succeed(spend.get(dayUtc) ?? { dayUtc, smallProbes: 0, fullProbes: 0, spendUsdMicros: 0 }),
    ListConnectionRecentModels: () => Effect.succeed<ReadonlyArray<string>>([]),
    GetLastChatUpstream: () => Effect.succeed(null)
  } as unknown as Reader["Service"]

  const writer = {
    UpsertRouteGuardEntry: ({ entry }: { entry: RouteGuardEntry }) =>
      Effect.sync(() => {
        entries.set(keyOf(entry.modelKey, entry.routeId), entry)
      }),
    DeleteRouteGuardEntries: ({ modelKey, routeId }: { modelKey: string; routeId?: string | null }) =>
      Effect.sync(() => {
        for (const [k, v] of entries) {
          if (v.modelKey === modelKey && (!routeId || v.routeId === routeId)) entries.delete(k)
        }
      }),
    AddRouteGuardSpend: ({
      dayUtc,
      smallProbes,
      fullProbes,
      spendUsdMicros
    }: {
      dayUtc: string
      smallProbes: number
      fullProbes: number
      spendUsdMicros: number
    }) =>
      Effect.sync(() => {
        const cur = spend.get(dayUtc) ?? { dayUtc, smallProbes: 0, fullProbes: 0, spendUsdMicros: 0 }
        const next = {
          dayUtc,
          smallProbes: cur.smallProbes + smallProbes,
          fullProbes: cur.fullProbes + fullProbes,
          spendUsdMicros: cur.spendUsdMicros + spendUsdMicros
        }
        spend.set(dayUtc, next)
        return next
      }),
    ReconcileLlmRequestCost: () => Effect.succeed(true)
  } as unknown as Writer["Service"]

  return { reader, writer, entries, spend }
}

describe("InferHub protocol, listing, usage, and fetch wrapper", () => {
  it.effect("lists InferHub models with live ask prices, official originalPrice, and synthesized alias pricing", () =>
    Effect.gen(function* () {
      const fetchMock: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "cc/claude-sonnet-5-5",
                object: "model",
                created: 1790000000,
                owned_by: "cc",
                pricing: {
                  official_in: 2,
                  official_out: 10,
                  asks_in: [0.27, 0.6],
                  asks_out: [1.35, 3.0],
                  min_ask_in: 0.27,
                  min_ask_out: 1.35
                },
                supports_cache: true,
                input_token_limit: 1000000,
                max_output_tokens: 128000,
                modality: "text,image",
                reasoning_levels: ["low", "medium", "high"],
                upstream_label: "Claude Sonnet 5.5"
              },
              {
                id: "ag/claude-sonnet-5-5",
                object: "model",
                created: 1790000000,
                owned_by: "ag",
                pricing: {
                  official_in: 2,
                  official_out: 10,
                  asks_in: [0.36],
                  asks_out: [1.8],
                  min_ask_in: 0.36,
                  min_ask_out: 1.8
                },
                supports_cache: true,
                input_token_limit: 1000000,
                max_output_tokens: 128000,
                modality: "text,image",
                reasoning_levels: ["low", "medium", "high"],
                upstream_label: "Claude Sonnet 5.5"
              },
              {
                id: "claude-sonnet-5.5",
                object: "model",
                created: 1790000000,
                owned_by: "alias",
                supports_cache: false
              },
              {
                id: "grok/grok-imagine-image",
                object: "model",
                created: 1790000000,
                owned_by: "grok",
                output_modality: "image",
                supports_cache: false
              },
              {
                id: "gemini-2.5-flash-image",
                object: "model",
                created: 1790000000,
                owned_by: "alias",
                supports_cache: false
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )

      const models = yield* listInferHubModels({
        baseUrl: "https://api.inferhub.dev/v1",
        apiKey: "sk-airo-test",
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      })

      // Image-output models are retained as imageOnly (excluded from text chat pickers, available to image pickers);
      // unbacked aliases remain excluded.
      const imgModel = models.find((m) => m.key === "grok/grok-imagine-image")
      assert.isTrue(imgModel?.upstream.imageGen === true && imgModel?.upstream.imageOnly === true)
      assert.isUndefined(models.find((m) => m.key === "gemini-2.5-flash-image"))

      const cc = models.find((m) => m.key === "cc/claude-sonnet-5-5")!
      assert.strictEqual(cc.upstream.price?.input, 0.27)
      assert.strictEqual(cc.upstream.price?.output, 1.35)
      assert.strictEqual(cc.upstream.originalPrice?.input, 2)
      assert.strictEqual(cc.upstream.context, 1000000)
      assert.strictEqual(cc.upstream.maxOutput, 128000)
      assert.isTrue(cc.upstream.vision)
      assert.isTrue(cc.upstream.reasoning)
      assert.strictEqual(cc.upstream.thinkingLevels?.high, "high")
      assert.isNull(cc.upstream.thinkingLevels?.max)

      // Bare alias inherits cheapest ask (0.27 from cc) & capabilities
      const alias = models.find((m) => m.key === "claude-sonnet-5.5")!
      assert.strictEqual(alias.upstream.price?.input, 0.27)
      assert.strictEqual(alias.upstream.price?.output, 1.35)
      assert.strictEqual(alias.upstream.originalPrice?.input, 2)
      assert.isTrue(alias.upstream.vision)
    })
  )

  it.effect("reads InferHub /v1/me/usage and injects routing headers in wrapInferHubFetch", () =>
    Effect.gen(function* () {
      const fetchMock: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            object: "account.usage",
            currency: "USDC",
            balance: { amount_usdc: "14.250000", updated_at: "2026-12-16T00:00:00Z" },
            window: { spend_usdc: "1.100000" },
            all_time: { spend_usdc: "25.500000", saved_usdc: "110.000000" },
            cache: { hit_rate: 0.78 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )

      const usage = yield* fetchInferHubUsage({
        baseUrl: "https://api.inferhub.dev/v1",
        apiKey: "sk-airo-test",
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      })
      assert.closeTo(usage.availableUsd!, 14.25, 1e-6)
      assert.closeTo(usage.windowSpendUsd!, 1.1, 1e-6)
      assert.closeTo(usage.allTimeSavedUsd!, 110, 1e-6)
      assert.closeTo(usage.cacheHitRate!, 0.78, 1e-6)

      let capturedHeaders: Headers | null = null
      let capturedError: ReturnType<typeof parseInferHubErrorPayload> = null
      const wrapped = wrapInferHubFetch(
        async (_url, init) => {
          capturedHeaders = new Headers(init?.headers)
          return new Response(
            JSON.stringify({
              error: {
                code: "no_provider_under_bid",
                error_class: "price_cap_unmet",
                source: "inferhub",
                message: "No provider under your bid",
                min_input_per_mtok: 0.36,
                min_output_per_mtok: 1.8
              }
            }),
            { status: 422, headers: { "content-type": "application/json" } }
          )
        },
        {
          routing: mergeInferHubRouting(
            {
              ignore: ["kiro"],
              maxPrice: { input: 0.25, output: 1.2 },
              stickyWaitSeconds: 30,
              noQueue: true,
              strictStatus: true,
              reasoningMode: "strict"
            },
            undefined
          ).effective,
          sessionId: "sess-123",
          extraExcludePrefixes: ["cmc"],
          onError: (e) => {
            capturedError = e
          }
        }
      )

      yield* Effect.promise(() => wrapped("https://api.inferhub.dev/v1/chat/completions", { method: "POST" }))
      assert.strictEqual(capturedHeaders!.get("x-session-id"), "sess-123")
      assert.strictEqual(capturedHeaders!.get("x-ignore-upstream"), "kiro,cmc")
      assert.strictEqual(capturedHeaders!.get("x-max-input-price"), "0.25")
      assert.strictEqual(capturedHeaders!.get("x-max-output-price"), "1.2")
      assert.strictEqual(capturedHeaders!.get("x-inferhub-sticky-wait"), "30")
      assert.strictEqual(capturedHeaders!.get("x-inferhub-no-queue"), "1")
      assert.strictEqual(capturedHeaders!.get("x-inferhub-strict-status"), "1")
      assert.strictEqual(capturedHeaders!.get("x-inferhub-reasoning-mode"), "strict")
      assert.strictEqual(capturedError!.errorClass, "price_cap_unmet")
      assert.strictEqual(capturedError!.minInputPerMtok, 0.36)
    })
  )
})

describe("NagaAI protocol, listing, balance, inline usage.charge.cost, and routing payload", () => {
  it.effect("parses NagaAI models, pricing meters, balance/activity, and injects routing payload + headers", () =>
    Effect.gen(function* () {
      const parsedPrice = parseNagaModelPricing([
        { meter: "input_token", unit: "token", price: "0.000001", conditions: {}, max_price: "0.000002321" },
        { meter: "cached_input_token", unit: "token", price: "0.00000005", conditions: {} },
        { meter: "output_token", unit: "token", price: "0.000005", conditions: {}, max_price: "0.000011605" },
        { meter: "cache_write_input_token", unit: "token", price: "0.00000125", conditions: {} },
        { meter: "cache_write_1h_input_token", unit: "token", price: "0.000002", conditions: {} }
      ])
      assert.strictEqual(parsedPrice.price?.input, 1)
      assert.strictEqual(parsedPrice.price?.cacheRead, 0.05)
      assert.strictEqual(parsedPrice.price?.output, 5)
      assert.strictEqual(parsedPrice.price?.cacheWrite, 1.25)
      assert.strictEqual(parsedPrice.price?.cacheWriteLong, 2)
      assert.strictEqual(parsedPrice.maxPrice?.input, 2.321)

      let seenEndpointHeader: string | null = null
      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.endsWith("/v1/models")) {
          seenEndpointHeader = new Headers(init?.headers).get("x-naga-supported-endpoint")
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "anthropic/claude-sonnet-5.5",
                  display_name: "Claude Sonnet 5.5",
                  kinds: ["chat"],
                  availability: { status: "served" },
                  operations: [
                    {
                      operation: "chat",
                      kind: "chat",
                      limits: { context_window: 1000000 },
                      parameters: { tools: { "x-support": "native" }, reasoning_effort: { "x-support": "native" } }
                    }
                  ],
                  architecture: { input_modalities: ["text", "image"] },
                  pricing: [
                    { meter: "input_token", unit: "token", price: "0.000001", conditions: {}, max_price: "0.000002" },
                    { meter: "output_token", unit: "token", price: "0.000005", conditions: {}, max_price: "0.00001" }
                  ]
                },
                {
                  id: "google/gemini-4-carbon",
                  kinds: ["chat"],
                  availability: { status: "served" },
                  pricing: { prompt: "0.0000005", completion: "0.0000025" },
                  naga_pricing: [
                    { meter: "input_token", unit: "token", price: "0.0000005", conditions: {} },
                    { meter: "output_token", unit: "token", price: "0.0000025", conditions: {} }
                  ]
                },
                {
                  id: "google/gemini-nano-banana-3",
                  kinds: ["chat", "image"],
                  availability: { status: "served" },
                  architecture: { input_modalities: ["text", "image"], output_modalities: ["text", "image"] }
                },
                {
                  id: "openai/gpt-5.4-image-2",
                  kinds: ["chat"],
                  availability: { status: "served" },
                  architecture: { input_modalities: ["text", "image"], output_modalities: ["text", "image"] }
                },
                {
                  id: "future/not-ready",
                  kinds: ["chat"],
                  availability: { status: "not_yet_served" }
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        if (url.endsWith("/v1/account/balance")) {
          return new Response(JSON.stringify({ balance: "42.75" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        }
        return new Response(JSON.stringify({ total_stats: { total_cost: "3.20", total_requests: 18 } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }

      const listed = yield* listNagaModels(
        {
          baseUrl: "https://api.naga.ac/v1",
          apiKey: "ng-test",
          headers: {},
          fetch: fetchMock,
          scrub: (s) => s
        },
        "chat.completions"
      )
      assert.strictEqual(seenEndpointHeader, "chat.completions")
      const chatListed = listed.filter((m) => !m.upstream.imageOnly)
      const imageListed = listed.filter((m) => m.upstream.imageGen === true)
      assert.strictEqual(chatListed.length, 2)
      assert.isAtLeast(imageListed.length, 1)
      assert.strictEqual(chatListed[0]!.key, "anthropic/claude-sonnet-5.5")
      assert.strictEqual(chatListed[0]!.upstream.price?.input, 1)
      assert.strictEqual(chatListed[0]!.upstream.originalPrice?.input, 2)
      assert.isTrue(chatListed[0]!.upstream.vision)
      assert.isTrue(chatListed[0]!.upstream.tools)
      assert.isTrue(chatListed[0]!.upstream.reasoning)
      assert.strictEqual(chatListed[1]!.key, "google/gemini-4-carbon")
      assert.strictEqual(chatListed[1]!.upstream.price?.input, 0.5)

      const bal = yield* fetchNagaBalance(
        {
          baseUrl: "https://api.naga.ac/v1",
          apiKey: "ng-test",
          headers: {},
          fetch: fetchMock,
          scrub: (s) => s
        },
        "ng-prov-key"
      )
      assert.closeTo(bal.availableUsd!, 42.75, 1e-6)
      assert.closeTo(bal.recentSpendUsd!, 3.2, 1e-6)
      assert.strictEqual(bal.recentRequests, 18)

      const routing = mergeNagaRouting(
        { strategy: "cache", precision: ["bf16"], maxPrice: { input: 1.5, output: 6 } },
        undefined
      ).effective
      const wireBody = applyNagaRoutingPayload({ model: "anthropic/claude-sonnet-5.5", messages: [] }, routing)
      assert.deepEqual(wireBody.routing, {
        strategy: "cache",
        precision: ["bf16"],
        max_price: { input_token: "0.0000015", output_token: "0.000006" }
      })

      let droppedTools: ReadonlyArray<string> = []
      let rid: string | null = null
      const wrapped = wrapNagaFetch(
        async () =>
          new Response("{}", {
            status: 200,
            headers: { "x-request-id": "naga-req-1", "x-naga-dropped-tools": "web_search" }
          }),
        {
          routing,
          onRequestId: (id) => {
            rid = id
          },
          onDroppedTools: (tools) => {
            droppedTools = tools
          }
        }
      )
      yield* Effect.promise(() => wrapped("https://api.naga.ac/v1/chat/completions", { method: "POST" }))
      assert.strictEqual(rid, "naga-req-1")
      assert.deepEqual(droppedTools, ["web_search"])
    })
  )

  it("captures NagaAI inline usage.charge.cost across Chat, Responses, and Anthropic Messages + cache_creation 1h", () => {
    const captureChat = emptyCapture()
    captureUsageHeaders(new Headers({ "x-request-id": "req-naga-9" }), captureChat)
    assert.strictEqual(captureChat.upstreamRequestId, "req-naga-9")
    usageObservers["openai-completions"]!(
      {
        usage: {
          prompt_tokens: 5000,
          completion_tokens: 100,
          prompt_tokens_details: { cached_tokens: 3000, cache_write_tokens: 500 },
          charge: { cost: "0.001234", lines: [] }
        }
      },
      captureChat
    )
    assert.closeTo(captureChat.reportedCost!, 0.001234, 1e-9)

    const captureResp = emptyCapture()
    usageObservers["openai-responses"]!(
      {
        response: {
          usage: {
            input_tokens: 4000,
            output_tokens: 200,
            input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 1000 },
            charge: { cost: "0.0025", lines: [] }
          }
        }
      },
      captureResp
    )
    assert.closeTo(captureResp.reportedCost!, 0.0025, 1e-9)

    const captureAnth = emptyCapture()
    usageObservers["anthropic-messages"]!(
      {
        type: "message_delta",
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 4000,
          cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 800 },
          charge: { cost: "0.0031", lines: [] }
        }
      },
      captureAnth
    )
    assert.closeTo(captureAnth.reportedCost!, 0.0031, 1e-9)
    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "anthropic/claude-sonnet-5.5",
      usage: {
        input: 100,
        output: 50,
        cacheRead: 4000,
        cacheWrite: 0,
        totalTokens: 4150,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      stopReason: "stop",
      timestamp: NOW
    }
    const final = finalCounts(msg, captureAnth, [])
    assert.strictEqual(final.counts.cacheWriteLong, 800)
    assert.strictEqual(final.counts.cacheWrite, 1000)
  })
})

describe("UnoRouter fixes, multi-turn passive RouteGuard, cachePolicy, and InferHub routerBlocks", () => {
  it("resolves per-API default baseUrls and validates prefixed InferHub Google model names", () => {
    const byId = new Map(builtinProviders.map((p) => [p.id, p]))
    assert.strictEqual(providerBaseUrl(byId.get("unorouter")!, {}, "unorouter"), "https://api.unorouter.com/v1")
    assert.strictEqual(providerBaseUrl(byId.get("unorouter")!, {}, "unorouter-anthropic"), "https://api.unorouter.com")
    assert.strictEqual(providerBaseUrl(byId.get("inferhub")!, {}, "inferhub"), "https://api.inferhub.dev/v1")
    assert.strictEqual(providerBaseUrl(byId.get("inferhub")!, {}, "inferhub-anthropic"), "https://api.inferhub.dev")
    assert.strictEqual(providerBaseUrl(byId.get("inferhub")!, {}, "inferhub-google"), "https://api.inferhub.dev/v1beta")
    assert.strictEqual(providerBaseUrl(byId.get("naga")!, {}, "naga"), "https://api.naga.ac/v1")
    assert.strictEqual(providerBaseUrl(byId.get("naga")!, {}, "naga-anthropic"), "https://api.naga.ac")

    const req = googleRequest({ model: "ag/gemini-4-argon", contents: [{ role: "user", parts: [{ text: "hi" }] }] })
    assert.strictEqual(req.model, "models/ag/gemini-4-argon")
    assert.throws(() =>
      googleRequest({ model: "allowed/../blocked", contents: [{ role: "user", parts: [{ text: "hi" }] }] })
    )
  })

  it("classifies UnoRouter SSE errors by refused, auth, unusable, rate_limited, context_length, bad_request, and overloaded", () => {
    assert.strictEqual(
      isUnoRouterErrorEvent({ error: { code: "content_filter", message: "blocked" } })?.reason,
      "refused"
    )
    assert.strictEqual(
      isUnoRouterErrorEvent({ error: { code: "invalid_api_key", message: "bad key" } })?.reason,
      "auth"
    )
    assert.strictEqual(isUnoRouterErrorEvent({ error: { message: "insufficient_quota" } })?.reason, "unusable")
    assert.strictEqual(isUnoRouterErrorEvent({ error: { message: "rate_limit exceeded" } })?.reason, "rate_limited")
    assert.strictEqual(
      isUnoRouterErrorEvent({ error: { code: "context_length_exceeded", message: "too long" } })?.reason,
      "context_overflow"
    )
    assert.strictEqual(
      isUnoRouterErrorEvent({ error: { code: "model_not_found", message: "unknown" } })?.reason,
      "bad_request"
    )
    assert.strictEqual(isUnoRouterErrorEvent({ error: { message: "upstream 503" } })?.reason, "overloaded")
  })

  it.live("sends cache_control markers in runCacheProbe on Claude and handles growing multi-turn chats passively", () =>
    Effect.gen(function* () {
      const db = makeStubDb()
      const service = makeRouteGuardService({ reader: db.reader, writer: db.writer, now: () => NOW })

      const seenPayloads: Array<Record<string, unknown>> = []
      const fetchMock: typeof fetch = async (url, init) => {
        if (String(url).includes("/api/pricing/catalog/model")) {
          return new Response(
            JSON.stringify({
              model_name: "claude-sonnet-5-5",
              model_ratio: 1,
              completion_ratio: 5,
              enable_groups: ["vertex-global"],
              group_ratio: { "vertex-global": 0.5 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        seenPayloads.push(parsed)
        const isFirst = seenPayloads.length === 1
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "BANANA" } }] })}`,
          `data: ${JSON.stringify({
            usage: {
              prompt_tokens: 10_000,
              completion_tokens: 10,
              prompt_tokens_details: {
                cached_tokens: isFirst ? 0 : 9_500,
                cached_creation_tokens: isFirst ? 9_500 : 0
              }
            }
          })}`,
          "data: [DONE]"
        ].join("\n\n")
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
      }

      const ctx: UnoRouterConnectionContext = {
        userId: USER_ID,
        connectionId: CONN_ID,
        baseUrl: "https://api.unorouter.com/v1",
        wire: "chat",
        apiKey: "sk-test",
        accessToken: null,
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      }

      // Full cache probe on Claude must include cache_control on system prompt and generous max_tokens
      yield* service.verifyGroup({
        ctx,
        modelKey: "claude-sonnet-5-5",
        group: "vertex-global",
        mode: "full",
        isReasoning: true
      })
      assert.isAtLeast(seenPayloads.length, 2)
      const firstBody = seenPayloads[0]!
      assert.strictEqual(firstBody.max_tokens, 512)
      const sysMsg = (firstBody.messages as Array<{ role: string; content: unknown }>)[0]!
      assert.isTrue(Array.isArray(sysMsg.content))
      const sysBlock = (sysMsg.content as Array<Record<string, unknown>>)[0]!
      assert.deepEqual(sysBlock.cache_control, { type: "ephemeral" })

      // Growing multi-turn passive observation: Turn 1 cold clean -> Turn 2 growing with moving breakpoint
      // (prefixWasWarm: false) must NOT trigger fake_cache suspicion and MUST promote to good!
      const routing = mergeUnoRouterRouting(undefined, undefined).effective
      db.entries.set("claude-opus-5-5|grp-a", {
        modelKey: "claude-opus-5-5",
        routeId: "grp-a",
        supplierKey: "grp",
        verdict: "unknown",
        reason: null,
        obedience: { obeys: true, fails: 0, reason: "ok", promptTokens: 150, probedAt: NOW, costUsdMicros: 100 },
        cacheProbe: null,
        passive: emptyPassiveStats(),
        updatedAt: NOW
      })

      // Turn 1: fresh 10,000t prompt, 0 cached
      yield* service.observeCompletedRequest({
        ctx,
        modelKey: "claude-opus-5-5",
        group: "grp-a",
        routing,
        counts: { inputUncached: 10_000, cacheRead: 0, cacheWrite: 0 },
        textEstimate: { tokens: 10_000, exact: true },
        warmExpectedTokens: 0,
        seenPrefixTokens: 0,
        sameGroupAsLastTurn: false,
        isReasoning: false,
        succeeded: true,
        sessionKey: "chat-1",
        firstPrefixHash: "hash-abc",
        prefixWasWarm: false
      })
      const afterTurn1 = db.entries.get("claude-opus-5-5|grp-a")!
      assert.strictEqual(afterTurn1.passive.coldCleanCount, 1)
      assert.strictEqual(afterTurn1.passive.impossibleCacheHits, 0)

      // Turn 2: prompt grew to 10,800t, breakpoint moved so prefixWasWarm=false, supplier cached 9,800t!
      yield* service.observeCompletedRequest({
        ctx,
        modelKey: "claude-opus-5-5",
        group: "grp-a",
        routing,
        counts: { inputUncached: 1_000, cacheRead: 9_800, cacheWrite: 0 },
        textEstimate: { tokens: 10_800, exact: true },
        warmExpectedTokens: 0,
        seenPrefixTokens: 0,
        sameGroupAsLastTurn: true,
        isReasoning: false,
        succeeded: true,
        sessionKey: "chat-1",
        firstPrefixHash: "hash-abc",
        prefixWasWarm: false
      })
      const afterTurn2 = db.entries.get("claude-opus-5-5|grp-a")!
      assert.strictEqual(afterTurn2.passive.impossibleCacheHits, 0)
      assert.strictEqual(afterTurn2.passive.warmHits, 1)
      assert.strictEqual(afterTurn2.verdict, "good")
    })
  )

  it("resolves InferHub and NagaAI cache policies and InferHub router block state", () => {
    const ihClaude = documentedCachePolicy(
      { provider: "inferhub", api: "openai-completions", model: "cc/claude-sonnet-5-5" },
      { messages: [{ role: "system", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] }
    )
    assert.strictEqual(ihClaude?.ttlS, 300)
    assert.strictEqual(
      documentedCacheMinimum({ provider: "inferhub", api: "openai-completions", model: "cc/claude-sonnet-5-5" }),
      512
    )
    assert.isTrue(bestEffortCache({ provider: "inferhub", api: "openai-completions", model: "cx/gpt-5.6-luna" }))

    const nagaGemini = documentedCachePolicy(
      { provider: "naga", api: "openai-completions", model: "google/gemini-4-carbon" },
      { messages: [] }
    )
    assert.strictEqual(nagaGemini?.ttlS, 180)
    assert.strictEqual(
      documentedCacheMinimum({ provider: "naga", api: "openai-completions", model: "openai/gpt-5.6-luna" }),
      1024
    )

    const conn = {
      id: CONN_ID,
      name: "InferHub",
      provider: "inferhub",
      kind: "inferhub",
      baseUrl: "https://api.inferhub.dev/v1",
      providerSettings: { inferhub: { ignore: ["kiro"] } }
    } as unknown as Connection
    assert.strictEqual(routerOfConnection(conn), "inferhub")
    const model = {
      id: "model-1" as ModelId,
      key: "cc/claude-sonnet-5-5",
      overrides: {}
    } as unknown as Model
    const blockState = inspectRouterBlockState({
      router: "inferhub",
      connection: conn,
      model,
      modelKey: "cc/claude-sonnet-5-5",
      route: "cc"
    })
    assert.strictEqual(blockState.router, "inferhub")
    assert.strictEqual(blockState.modelEntry, "cc")
    assert.isAbove(blockState.modelWarnings.length, 0)
  })
})
