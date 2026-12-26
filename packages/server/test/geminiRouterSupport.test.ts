// End-to-end and unit tests for native Google Gemini API (`google-generative-ai` / `/v1beta`)
// support across multi-dialect routers (UnoRouter and InferHub), including model resource validation,
// router auth headers, Gemini 4 shims & thinking levels, remote counter scoping, cache policy &
// identity, RouteGuard Gemini SSE probing, and full server reply generation.
import { assert, describe, it } from "@effect/vitest"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionId } from "@dreamspan/shared/providers.ts"
import type { RouteGuardEntry, RouteGuardSpend } from "@dreamspan/shared/routeGuard.ts"
import { mergeInferHubRouting } from "@dreamspan/shared/inferhubRouting.ts"
import type { Context, Model } from "@earendil-works/pi-ai"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import { Effect } from "effect"
import type { Reader, Writer } from "../src/db/Database.ts"
import { markWireSources } from "../src/assembler/wire.ts"
import { cacheIdentity } from "../src/providers/cacheIdentity.ts"
import { documentedCacheMinimum, documentedCachePolicy } from "../src/providers/cachePolicy.ts"
import { countingModelKey } from "../src/providers/countingModel.ts"
import { streamSimple } from "../src/providers/google.ts"
import {
  encodeGoogleModelResource,
  googleRequest,
  validateGoogleModelResource
} from "../src/providers/googleRequest.ts"
import { canonicalGeminiId, gemini4, googleBudget } from "../src/providers/googleThinking.ts"
import { builtinImageCounters } from "../src/providers/imageCounters.ts"
import { parseInferHubErrorPayload, wrapInferHubFetch } from "../src/providers/inferhub.ts"
import {
  makeRouteGuardService,
  parseSseProbeResponse,
  type UnoRouterConnectionContext
} from "../src/providers/routeGuard.ts"
import { applyShims, builtinShims, shimmedUpstream } from "../src/providers/shims.ts"
import { builtinTextCounters } from "../src/providers/textCounters.ts"
import {
  classifyUnoRouterHttp200Error,
  isUnoRouterErrorEvent,
  listUnoRouterModels
} from "../src/providers/unorouter.ts"
import { captureUsageHeaders, emptyCapture, usageObservers } from "../src/providers/usage.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { generateReply } from "./support/generation.ts"
import { json, sse, startMockProvider, type Handler } from "./support/mockProvider.ts"

const USER_ID = "user-1" as UserId
const CONN_ID = "conn-1" as ConnectionId
const NOW = 1_750_000_000_000

const resource = (handler: Handler) =>
  Effect.acquireRelease(
    Effect.promise(() => startMockProvider(handler)),
    (m) => Effect.promise(() => m.close())
  )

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

describe("Google REST model ID validation, canonicalization & thinking on routed models", () => {
  it("validates and safely encodes router model IDs with [1m], :free, and prefixes while rejecting unsafe paths", () => {
    for (const [input, expectedResource, expectedEncoded] of [
      ["gemini-4-neon[1m]", "models/gemini-4-neon[1m]", "models/gemini-4-neon%5B1m%5D"],
      ["uno.gemini-4-neon[1m]", "models/uno.gemini-4-neon[1m]", "models/uno.gemini-4-neon%5B1m%5D"],
      ["gemini-3-flash:free", "models/gemini-3-flash:free", "models/gemini-3-flash:free"],
      ["gemini-4-neon[1m]:free", "models/gemini-4-neon[1m]:free", "models/gemini-4-neon%5B1m%5D:free"],
      ["ag/gemini-4-hydrogen", "models/ag/gemini-4-hydrogen", "models/ag/gemini-4-hydrogen"],
      ["free/google/gemini-3-flash", "models/free/google/gemini-3-flash", "models/free/google/gemini-3-flash"],
      ["models/gemini-4-neon[1m]", "models/gemini-4-neon[1m]", "models/gemini-4-neon%5B1m%5D"],
      ["tunedModels/synthetic-123", "tunedModels/synthetic-123", "tunedModels/synthetic-123"]
    ] as const) {
      const resourceName = validateGoogleModelResource(input)
      assert.strictEqual(resourceName, expectedResource, input)
      assert.strictEqual(encodeGoogleModelResource(resourceName), expectedEncoded, input)
      const req = googleRequest({ model: input, contents: [{ role: "user", parts: [{ text: "hi" }] }] })
      assert.strictEqual(req.model, expectedResource)
    }

    for (const bad of [
      "",
      "models/",
      "../escape",
      "allowed/../blocked",
      "models/%2e%2e/escape",
      "https://example.invalid/model",
      "models/test?key=other",
      "models/test#frag",
      "models/test space",
      "models/test\nline",
      "models/gemini-4-neon[]",
      "models/gemini-4-neon[1m",
      "models/gemini-4-neon:",
      ".hidden",
      "a/b/c/d/e"
    ]) {
      assert.throws(() => validateGoogleModelResource(bad), /Invalid Google model resource name/, bad)
    }
  })

  it("recognizes prefixed router Gemini 4 & 2.5 IDs in googleThinking.ts", () => {
    assert.strictEqual(canonicalGeminiId("ag/gemini-4-hydrogen"), "gemini-4-hydrogen")
    assert.strictEqual(canonicalGeminiId("uno.gemini-4-neon[1m]"), "gemini-4-neon[1m]")
    assert.strictEqual(canonicalGeminiId("free/google/gemini-3-flash"), "gemini-3-flash")
    assert.isTrue(gemini4("ag/gemini-4-hydrogen"))
    assert.isTrue(gemini4("uno.gemini-4-neon[1m]"))
    assert.isTrue(gemini4("models/gemini-4-carbon"))
    assert.isFalse(gemini4("ag/gemini-3.8-flash"))
    assert.strictEqual(googleBudget("uno.gemini-2.5-pro[1m]", "high"), 32768)
    assert.strictEqual(googleBudget("ag/gemini-2.5-flash", "medium"), 8192)
  })

  it("handles prefixed Gemini 4 tool call IDs, strict VALIDATED mode, encoded [1m] path, and SSE error events in google.ts", async () => {
    const sseEvents: Array<unknown> = []
    const mock = await startMockProvider((req, res) => {
      if (req.path.includes("error-model")) {
        sse(res, [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } }], { done: false })
        return
      }
      sse(
        res,
        [
          {
            candidates: [{ content: { parts: [{ text: "Ready." }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 5 }
          }
        ],
        { done: false }
      )
    })
    try {
      const baseModel: Model<"google-generative-ai"> = {
        id: "ag/gemini-4-hydrogen",
        name: "Hydrogen",
        api: "google-generative-ai",
        provider: "google",
        baseUrl: `${mock.url}/v1beta`,
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: null
        },
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 8192,
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }
      }
      const ctx: Context = {
        tools: [
          {
            name: "lookup",
            description: "Lookup",
            constrainedSampling: { type: "json_schema", strict: "require" },
            parameters: {
              type: "object",
              properties: { q: { type: "string" } },
              required: ["q"],
              additionalProperties: false
            } as never
          }
        ],
        messages: [
          { role: "user", content: "Check", timestamp: 0 },
          {
            role: "assistant",
            api: "google-generative-ai",
            provider: "google",
            model: "ag/gemini-4-hydrogen",
            content: [
              { type: "thinking", thinking: "plan", thinkingSignature: "QUJDRA==" },
              { type: "toolCall", id: "call_1", name: "lookup", arguments: { q: "tide" }, thoughtSignature: "QUJDRA==" }
            ],
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: "toolUse",
            timestamp: 1
          },
          {
            role: "toolResult",
            toolCallId: "call_1",
            toolName: "lookup",
            content: [{ type: "text", text: "low tide" }],
            isError: false,
            timestamp: 2
          }
        ]
      }
      const events = streamSimple(baseModel, normalizeContext(ctx), {
        apiKey: "synthetic-key",
        reasoning: "xhigh",
        fetch
      })
      const result = await events.result()
      assert.strictEqual(result.stopReason, "stop")
      const req = mock.requests()[0]!
      assert.strictEqual(req.path, "/v1beta/models/ag/gemini-4-hydrogen:streamGenerateContent?alt=sse")
      const body = req.body!
      const genConfig = body.generationConfig as { thinkingConfig?: Record<string, unknown> }
      assert.deepEqual(genConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "XHIGH" })
      const toolConfig = body.toolConfig as { functionCallingConfig?: { mode?: string } }
      assert.strictEqual(toolConfig.functionCallingConfig?.mode, "VALIDATED")
      // Gemini 3/4 functionCall and functionResponse preserve `id` and base64 `thoughtSignature` even with `ag/` prefix
      const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
      const modelTurn = contents.find((c) => c.role === "model")!
      assert.strictEqual(modelTurn.parts[0]!.thought, true)
      assert.strictEqual(modelTurn.parts[0]!.thoughtSignature, "QUJDRA==")
      assert.strictEqual((modelTurn.parts[1]!.functionCall as { id?: string }).id, "call_1")
      const respTurn = contents.find((c) => c.parts.some((p) => p.functionResponse))!
      assert.strictEqual((respTurn.parts[0]!.functionResponse as { id?: string }).id, "call_1")

      // Encoded [1m] path + SSE error event forwarded to onProviderStreamEvent before throwing
      const errEvents = streamSimple(
        { ...baseModel, id: "uno.gemini-4-error-model[1m]" },
        normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 0 }] }),
        {
          apiKey: "synthetic-key",
          fetch,
          onProviderStreamEvent: (data) => {
            sseEvents.push(data)
          }
        }
      )
      const errRes = await errEvents.result()
      assert.strictEqual(errRes.stopReason, "error")
      assert.strictEqual(
        mock.requests()[1]!.path,
        "/v1beta/models/uno.gemini-4-error-model%5B1m%5D:streamGenerateContent?alt=sse"
      )
      assert.lengthOf(sseEvents, 1)
      assert.strictEqual(isUnoRouterErrorEvent(sseEvents[0])?.reason, "rate_limited")
    } finally {
      await mock.close()
    }
  })
})

describe("Gemini 4 & 2.5 Pro shims across direct Google, InferHub, and UnoRouter", () => {
  it("applies Gemini 4 xhigh/standard and 2.5 Pro shims on google, inferhub, and unorouter google-generative-ai", () => {
    for (const [provider, key] of [
      ["google", "gemini-4-neon"],
      ["inferhub", "ag/gemini-4-hydrogen"],
      ["inferhub", "gemini-4-neon"],
      ["unorouter", "gemini-4-neon"],
      ["unorouter", "uno.gemini-4-neon[1m]"],
      ["unorouter", "gemini-4-hydrogen:free"]
    ] as const) {
      const up = shimmedUpstream(builtinShims, { provider, api: "google-generative-ai" }, key, {})
      assert.deepInclude(
        up.shims?.map((s) => s.id) ?? [],
        "google-gemini-4-xhigh-thinking-levels",
        `${provider}:${key}`
      )
      assert.strictEqual(up.thinkingLevels?.xhigh, "xhigh", `${provider}:${key}`)
      assert.isNull(up.thinkingLevels?.off, `${provider}:${key}`)
      assert.deepEqual(up.fixed, ["reasoning", "thinkingLevels"])
    }

    for (const [provider, key] of [
      ["google", "gemini-4-helium"],
      ["inferhub", "ag/gemini-4-carbon"],
      ["unorouter", "uno.gemini-4-argon[1m]"]
    ] as const) {
      const up = shimmedUpstream(builtinShims, { provider, api: "google-generative-ai" }, key, {})
      assert.deepEqual(
        up.shims?.map((s) => s.id),
        ["google-gemini-4-thinking-levels"],
        `${provider}:${key}`
      )
      assert.isNull(up.thinkingLevels?.xhigh, `${provider}:${key}`)
    }

    // Payload rewrite for Gemini 2.5 Pro on UnoRouter / InferHub prevents thinkingBudget: 0
    for (const [provider, key] of [
      ["inferhub", "ag/gemini-2.5-pro"],
      ["unorouter", "uno.gemini-2.5-pro[1m]"]
    ] as const) {
      const shimmed = applyShims(
        builtinShims,
        { config: { thinkingConfig: { thinkingBudget: 0 } } },
        { kind: provider, provider, api: "google-generative-ai", model: key }
      )
      assert.deepEqual(shimmed.applied, ["google-gemini-2.5-pro-thinking-on"])
      assert.strictEqual(
        ((shimmed.payload.config as Record<string, unknown>).thinkingConfig as Record<string, unknown>).thinkingBudget,
        128
      )
    }

    // Never fires on Chat Completions
    const chatUp = shimmedUpstream(
      builtinShims,
      { provider: "unorouter", api: "openai-completions" },
      "gemini-4-neon",
      {}
    )
    assert.isUndefined(chatUp.shims)
  })
})

describe("UnoRouter/InferHub catalog endpoints, Google error classification, headers, counters & caching", () => {
  it.effect("persists supported_endpoint_types in UnoRouter listed model upstream metadata", () =>
    Effect.gen(function* () {
      const fetchMock: typeof fetch = async (input) => {
        const url = String(input)
        if (url.endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "gemini-4-neon" }, { id: "or-gemini-4-neon" }, { id: "gemini-3-flash:free" }]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        if (url.endsWith("/api/pricing/catalog")) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  model_name: "gemini-4-neon",
                  input_price: 1,
                  output_price: 4,
                  supported_endpoint_types: ["openai", "gemini"]
                },
                {
                  model_name: "or-gemini-4-neon",
                  input_price: 1,
                  output_price: 4,
                  supported_endpoint_types: ["openai"]
                },
                {
                  model_name: "gemini-3-flash:free",
                  input_price: 0,
                  output_price: 0,
                  is_free: true,
                  supported_endpoint_types: ["openai"]
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      const listed = yield* listUnoRouterModels({
        baseUrl: "https://api.unorouter.com/v1",
        apiKey: "sk-test",
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      })
      assert.deepEqual(listed.find((m) => m.key === "gemini-4-neon")?.upstream.supportedEndpoints, ["gemini", "openai"])
      assert.deepEqual(listed.find((m) => m.key === "or-gemini-4-neon")?.upstream.supportedEndpoints, ["openai"])
      assert.deepEqual(listed.find((m) => m.key === "gemini-3-flash:free")?.upstream.supportedEndpoints, ["openai"])
    })
  )

  it("classifies Google REST error shapes in UnoRouter and InferHub helpers and captures InferHub headers/usage", async () => {
    assert.deepInclude(
      classifyUnoRouterHttp200Error({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota" } }),
      { status: 429, code: "RESOURCE_EXHAUSTED" }
    )
    assert.deepInclude(
      classifyUnoRouterHttp200Error({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Bad field" } }),
      { status: 400, code: "INVALID_ARGUMENT" }
    )
    assert.strictEqual(
      isUnoRouterErrorEvent({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Too many" } })?.reason,
      "rate_limited"
    )
    assert.strictEqual(
      isUnoRouterErrorEvent({ error: { code: 401, status: "UNAUTHENTICATED", message: "Invalid key" } })?.reason,
      "auth"
    )
    assert.strictEqual(
      isUnoRouterErrorEvent({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "The input token count exceeds the maximum number of tokens"
        }
      })?.reason,
      "context_overflow"
    )
    assert.strictEqual(
      parseInferHubErrorPayload(null, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Busy" } })?.status,
      429
    )

    // wrapInferHubFetch captures x-inferhub-model / x-inferhub-publisher on /v1beta
    let capturedUpstream: string | null = null
    const wrapped = wrapInferHubFetch(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "x-inferhub-model": "ag/gemini-4-hydrogen", "x-inferhub-publisher": "ag" }
        }),
      {
        routing: mergeInferHubRouting(undefined, undefined).effective,
        sessionId: "sess-ih",
        onUpstream: (u) => {
          capturedUpstream = u
        }
      }
    )
    await wrapped("https://api.inferhub.dev/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse", {
      method: "POST"
    })
    assert.strictEqual(capturedUpstream, "ag/gemini-4-hydrogen")

    const cap = emptyCapture()
    captureUsageHeaders(new Headers({ "x-inferhub-model": "ag/gemini-4-hydrogen", "x-inferhub-publisher": "ag" }), cap)
    assert.strictEqual(cap.upstream, "ag/gemini-4-hydrogen")
    usageObservers["google-generative-ai"]!(
      { usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 1500, cost: 0.0042 } },
      cap
    )
    usageObservers["google-generative-ai"]!(
      { usageMetadata: { candidatesTokenCount: 30, thoughtsTokenCount: 120 } },
      cap
    )
    assert.strictEqual(cap.rawUsage?.promptTokenCount, 2000)
    assert.strictEqual(cap.rawUsage?.cachedContentTokenCount, 1500)
    assert.strictEqual(cap.rawUsage?.thoughtsTokenCount, 120)
    assert.closeTo(cap.reportedCost!, 0.0042, 1e-9)
  })

  it("restricts remote google-count-tokens counters to direct Google AI Studio connections", () => {
    const textCounter = builtinTextCounters.find((c) => c.id === "google-count-tokens")!
    const imageCounter = builtinImageCounters.find((c) => c.id === "google-count-tokens")!

    const directTarget = {
      kind: "google",
      provider: "google",
      api: "google-generative-ai" as const,
      model: "gemini-4-neon",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta"
    }
    assert.isTrue(textCounter.appliesTo(directTarget))
    assert.isTrue(imageCounter.appliesTo(directTarget))

    for (const routed of [
      { kind: "unorouter", provider: "unorouter", baseUrl: "https://api.unorouter.com/v1beta", model: "gemini-4-neon" },
      {
        kind: "inferhub",
        provider: "inferhub",
        baseUrl: "https://api.inferhub.dev/v1beta",
        model: "ag/gemini-4-hydrogen"
      },
      {
        kind: "inferhub-google",
        provider: "inferhub",
        baseUrl: "https://api.inferhub.dev/v1beta",
        model: "ag/gemini-4-hydrogen"
      }
    ]) {
      const target = { ...routed, api: "google-generative-ai" as const }
      assert.isFalse(textCounter.appliesTo(target), `${routed.kind} text counter`)
      assert.isFalse(imageCounter.appliesTo(target), `${routed.kind} image counter`)
    }

    // Separate direct Google connection counting a routed UnoRouter/InferHub model maps cleanly
    assert.strictEqual(countingModelKey("uno.gemini-2.5-pro[1m]", ["gemini-2.5-pro"]), "gemini-2.5-pro")
    assert.strictEqual(countingModelKey("ag/gemini-2.5-pro", ["gemini-2.5-pro"]), "gemini-2.5-pro")
  })

  it("computes Gemini 4 & routed /v1beta cache policies, minimums, and implicit cacheIdentity", () => {
    for (const [provider, model] of [
      ["google", "gemini-4-neon"],
      ["google", "gemini-4-hydrogen"],
      ["google", "gemini-4-helium"],
      ["unorouter", "uno.gemini-4-neon[1m]"],
      ["unorouter", "gemini-4-helium"],
      ["unorouter", "gemini-3.8-flash"],
      ["inferhub", "ag/gemini-4-hydrogen"],
      ["inferhub", "ag/gemini-4-argon"]
    ] as const) {
      assert.strictEqual(
        documentedCacheMinimum({ provider, api: "google-generative-ai", model }),
        4096,
        `${provider}/${model}`
      )
    }
    assert.strictEqual(
      documentedCacheMinimum({ provider: "unorouter", api: "google-generative-ai", model: "gemini-2.5-flash" }),
      2048
    )
    assert.strictEqual(
      documentedCachePolicy({ provider: "unorouter", api: "google-generative-ai", model: "uno.gemini-4-neon[1m]" })
        ?.ttlS,
      180
    )
    assert.strictEqual(
      documentedCachePolicy({ provider: "inferhub", api: "google-generative-ai", model: "ag/gemini-4-hydrogen" })?.ttlS,
      180
    )

    // Implicit Gemini prefix hashing still produces prefix digests even when connection mode is `explicit`
    const payload = {
      model: "models/gemini-4-neon",
      config: { systemInstruction: "System" },
      contents: [{ role: "user", parts: [{ text: "Hello" }] }]
    }
    const sources = {
      messages: [
        { role: "system" as const, content: "System", inputs: [0] },
        { role: "user" as const, content: "Hello", inputs: [1] }
      ],
      samplers: {}
    }
    markWireSources(payload, sources)
    const id = cacheIdentity({
      payload,
      api: "google-generative-ai",
      mode: "explicit",
      retention: "short",
      scope: ["conn-1", "gemini-4-neon"],
      sources,
      end: 1
    })
    assert.isNotNull(id.requested)
    assert.isAbove(id.prefixes.length, 0)
  })
})

describe("RouteGuard native Gemini /v1beta SSE probing", () => {
  it("parses Gemini SSE chunks (ignoring thought parts), usageMetadata, blockReason, errors, and JSON fallback", () => {
    const geminiSse = [
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Reasoning about BANANA", thought: true }] } }]
      })}`,
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "WAL" }] } }]
      })}`,
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "RUS" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 10500,
          cachedContentTokenCount: 9800,
          candidatesTokenCount: 2,
          thoughtsTokenCount: 40
        }
      })}`
    ].join("\n\n")
    const parsed = parseSseProbeResponse(geminiSse)
    assert.isNull(parsed.error)
    assert.strictEqual(parsed.reply, "WALRUS")
    assert.strictEqual(parsed.total, 10500)
    assert.strictEqual(parsed.cached, 9800)

    const blocked = parseSseProbeResponse(`data: ${JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } })}\n\n`)
    assert.strictEqual(blocked.error, "blocked: SAFETY")

    const sseErr = parseSseProbeResponse(
      `data: ${JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota hit" } })}\n\n`
    )
    assert.strictEqual(sseErr.error, "Quota hit")

    const plainJson = parseSseProbeResponse(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: "COBALT" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 160, cachedContentTokenCount: 0 }
      })
    )
    assert.isNull(plainJson.error)
    assert.strictEqual(plainJson.reply, "COBALT")
    assert.strictEqual(plainJson.total, 160)
  })

  it.live(
    "executes UnoRouter and InferHub probes over /v1beta with Bearer + x-goog-api-key and handles 403 consent",
    () =>
      Effect.gen(function* () {
        const db = makeStubDb()
        const service = makeRouteGuardService({ reader: db.reader, writer: db.writer, now: () => NOW })

        const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
        let consentMode = false
        const fetchMock: typeof fetch = async (input, init) => {
          const url = String(input)
          if (url.includes("/api/pricing/catalog/model")) {
            return new Response(
              JSON.stringify({
                model_name: "gemini-4-neon",
                model_ratio: 1,
                completion_ratio: 4,
                enable_groups: ["vertex-us"],
                group_ratio: { "vertex-us": 0.5 }
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          }
          if (url.endsWith("/v1/models")) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: "ag/gemini-4-hydrogen",
                    owned_by: "ag",
                    supports_cache: true,
                    pricing: { min_ask_in: 0.5, min_ask_out: 2.0 },
                    reasoning_levels: ["low", "medium", "high", "xhigh"]
                  }
                ]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          }
          const headers = new Headers(init?.headers)
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
          seen.push({ url, headers, body })

          if (consentMode) {
            return new Response(
              JSON.stringify({ error: { code: "consent_required", param: "vertex-us", message: "Consent needed" } }),
              { status: 403, headers: { "content-type": "application/json" } }
            )
          }

          // Extract requested codeword from Gemini systemInstruction
          const sysText = String(
            ((body.systemInstruction as { parts?: Array<{ text?: string }> })?.parts ?? [])[0]?.text ?? ""
          )
          const match = /Output only:\s*([A-Z]+)|reply with exactly one word:\s*([A-Z]+)/i.exec(sysText)
          const word = match?.[1] ?? match?.[2] ?? "OK"
          const isRepeat = seen.filter((s) => s.url === url).length > 1
          const isLarge = sysText.length > 5000
          const promptTokens = isLarge ? 10_000 : 155
          const cachedTokens = isLarge && isRepeat ? 9_400 : 0
          const payload = [
            `data: ${JSON.stringify({
              candidates: [
                { content: { parts: [{ text: "internal", thought: true }, { text: word }] }, finishReason: "STOP" }
              ],
              usageMetadata: {
                promptTokenCount: promptTokens,
                cachedContentTokenCount: cachedTokens,
                candidatesTokenCount: 2
              }
            })}`
          ].join("\n\n")
          return new Response(payload, {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              ...(url.includes("inferhub.dev") ? { "x-inferhub-model": "ag/gemini-4-hydrogen" } : {})
            }
          })
        }

        // 1. UnoRouter native Gemini full cache probe
        const unoCtx: UnoRouterConnectionContext = {
          userId: USER_ID,
          connectionId: CONN_ID,
          baseUrl: "https://api.unorouter.com/v1beta",
          wire: "google",
          apiKey: "sk-uno-synthetic",
          accessToken: null,
          headers: {},
          fetch: fetchMock,
          scrub: (s) => s
        }
        const unoEntry = yield* service.verifyGroup({
          ctx: unoCtx,
          modelKey: "uno.gemini-4-neon[1m]",
          group: "vertex-us",
          mode: "full",
          isReasoning: true
        })
        assert.strictEqual(unoEntry.verdict, "good")
        const firstUno = seen[0]!
        assert.strictEqual(
          firstUno.url,
          "https://api.unorouter.com/v1beta/models/uno.gemini-4-neon%5B1m%5D:streamGenerateContent?alt=sse"
        )
        assert.strictEqual(firstUno.headers.get("authorization"), "Bearer sk-uno-synthetic")
        assert.strictEqual(firstUno.headers.get("x-goog-api-key"), "sk-uno-synthetic")
        assert.strictEqual(firstUno.headers.get("x-group"), "vertex-us")
        assert.notInclude(JSON.stringify(firstUno.body), "cache_control")
        assert.deepEqual((firstUno.body.generationConfig as { thinkingConfig?: unknown }).thinkingConfig, {
          thinkingLevel: "LOW"
        })

        // 2. UnoRouter 403 consent_required on /v1beta records consent link
        consentMode = true
        const consentEntry = yield* service.verifyGroup({
          ctx: unoCtx,
          modelKey: "uno.gemini-4-neon[1m]",
          group: "vertex-us",
          mode: "obedience",
          isReasoning: true
        })
        assert.isNotNull(consentEntry.passive.consentRequired)
        assert.include(consentEntry.passive.consentRequired!.url, "unorouter.com/consents")
        consentMode = false

        // 3. InferHub native Gemini obedience probe
        const ihCtx: UnoRouterConnectionContext = {
          userId: USER_ID,
          connectionId: "conn-ih" as ConnectionId,
          baseUrl: "https://api.inferhub.dev/v1beta",
          wire: "google",
          apiKey: "sk-ih-synthetic",
          accessToken: null,
          headers: {},
          fetch: fetchMock,
          scrub: (s) => s
        }
        const ihEntry = yield* service.verifyInferHubRoute({
          ctx: ihCtx,
          modelKey: "gemini-4-hydrogen",
          routeModelKey: "ag/gemini-4-hydrogen",
          mode: "obedience",
          isReasoning: true
        })
        assert.isTrue(ihEntry.obedience?.obeys)
        const lastIh = seen.at(-1)!
        assert.strictEqual(
          lastIh.url,
          "https://api.inferhub.dev/v1beta/models/ag/gemini-4-hydrogen:streamGenerateContent?alt=sse"
        )
        assert.strictEqual(lastIh.headers.get("authorization"), "Bearer sk-ih-synthetic")
        assert.strictEqual(lastIh.headers.get("x-goog-api-key"), "sk-ih-synthetic")
        assert.strictEqual(lastIh.headers.get("x-inferhub-strict-status"), "1")
      })
  )
})

describe("End-to-end routed Gemini generation, shims, auth headers & counter fallback", () => {
  it.live(
    "routes UnoRouter Gemini /v1beta with Bearer + x-goog-api-key + X-Group + XHIGH thinking, while custom baseUrl defaults to Chat",
    () => {
      const config = testConfig()
      return Effect.gen(function* () {
        const mock = yield* resource((req, res) => {
          if (req.path.startsWith("/api/pricing/catalog/model")) {
            return json(res, 200, {
              model_name: "gemini-4-neon",
              model_ratio: 1,
              completion_ratio: 4,
              enable_groups: ["vertex-us"],
              group_ratio: { "vertex-us": 0.5 }
            })
          }
          if (req.path.startsWith("/v1beta/models/")) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "x-oneapi-request-id": "oneapi-gem-42"
            })
            res.end(
              `data: ${JSON.stringify({
                candidates: [{ content: { parts: [{ text: "UnoRouter Gemini reply." }] }, finishReason: "STOP" }],
                usageMetadata: {
                  promptTokenCount: 1200,
                  cachedContentTokenCount: 800,
                  candidatesTokenCount: 12,
                  thoughtsTokenCount: 30,
                  totalTokenCount: 1242
                }
              })}\n\n`
            )
            return
          }
          if (req.path === "/v1/chat/completions") {
            sse(res, [
              {
                choices: [{ delta: { content: "Chat fallback." }, finish_reason: "stop" }],
                usage: { prompt_tokens: 50, completion_tokens: 4 }
              }
            ])
            return
          }
          return json(res, 404, { error: { message: `unexpected path ${req.path}` } })
        })

        const api = yield* client()
        // 1. Explicit per-model wireApi: "google-generative-ai" over custom loopback baseUrl -> /v1beta
        const reply = yield* generateReply(api, {
          connection: {
            provider: "unorouter",
            kind: "unorouter",
            baseUrl: `${mock.url}/v1`,
            apiKey: "sk-uno-live-test",
            providerSettings: { unorouter: { protection: "passive_only" } }
          },
          modelKey: "uno.gemini-4-neon[1m]",
          model: {
            settings: { wireApi: "google-generative-ai", samplers: { reasoning_effort: "xhigh" } }
          }
        })
        assert.strictEqual(reply.version.status, "complete", JSON.stringify(reply.version.error))
        const geminiReq = mock.requests().find((r) => r.path.startsWith("/v1beta/"))!
        assert.isDefined(geminiReq)
        assert.strictEqual(geminiReq.path, "/v1beta/models/uno.gemini-4-neon%5B1m%5D:streamGenerateContent?alt=sse")
        assert.strictEqual(geminiReq.headers["authorization"], "Bearer sk-uno-live-test")
        assert.strictEqual(geminiReq.headers["x-goog-api-key"], "sk-uno-live-test")
        assert.strictEqual(geminiReq.headers["x-group"], "vertex-us")
        assert.notInclude(JSON.stringify(geminiReq.body), "cache_control")
        assert.deepEqual((geminiReq.body!.generationConfig as { thinkingConfig?: unknown }).thinkingConfig, {
          includeThoughts: true,
          thinkingLevel: "XHIGH"
        })
        const rows = yield* api.ListLlmRequests({ limit: 5, before: null })
        const row = rows.find((r) => r.versionId === reply.version.id)!
        assert.strictEqual(row.api, "google-generative-ai")
        assert.strictEqual(row.counts.inputUncached, 400)
        assert.strictEqual(row.counts.cacheRead, 800)
        assert.strictEqual(row.counts.output, 42)
        assert.strictEqual(row.counts.reasoning, 30)

        // 2. Without wireApi override on a non-api.unorouter.com custom baseUrl, Auto stays on /v1/chat/completions
        const chatReply = yield* generateReply(api, {
          connection: {
            provider: "unorouter",
            kind: "unorouter",
            baseUrl: `${mock.url}/v1`,
            apiKey: "sk-uno-live-test",
            providerSettings: { unorouter: { protection: "passive_only" } }
          },
          modelKey: "gemini-4-neon",
          model: {}
        })
        assert.strictEqual(chatReply.version.status, "complete", JSON.stringify(chatReply.version.error))
        assert.isTrue(mock.requests().some((r) => r.path === "/v1/chat/completions"))
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )

  it.live(
    "refreshes & streams InferHub Gemini 4 on /v1beta with XHIGH shim, InferHub headers, upstream capture, and no remote countTokens",
    () => {
      const config = testConfig()
      return Effect.gen(function* () {
        const mock = yield* resource((req, res) => {
          if (req.path === "/v1/models") {
            return json(res, 200, {
              object: "list",
              data: [
                {
                  id: "ag/gemini-4-hydrogen",
                  object: "model",
                  owned_by: "ag",
                  supports_cache: true,
                  input_token_limit: 1_000_000,
                  max_output_tokens: 65536,
                  modality: "text,image",
                  pricing: { official_in: 2, official_out: 10, min_ask_in: 0.6, min_ask_out: 3.0 }
                }
              ]
            })
          }
          if (req.path.startsWith("/v1beta/models/")) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "x-inferhub-model": "ag/gemini-4-hydrogen",
              "x-inferhub-publisher": "ag"
            })
            res.end(
              `data: ${JSON.stringify({
                candidates: [{ content: { parts: [{ text: "InferHub Gemini reply." }] }, finishReason: "STOP" }],
                usageMetadata: {
                  promptTokenCount: 500,
                  cachedContentTokenCount: 250,
                  candidatesTokenCount: 10,
                  thoughtsTokenCount: 20,
                  totalTokenCount: 530
                }
              })}\n\n`
            )
            return
          }
          return json(res, 404, { error: { message: `unexpected ${req.path}` } })
        })

        const api = yield* client()
        const conn = yield* api.CreateConnection({
          provider: "inferhub",
          kind: "inferhub",
          settings: {
            name: "InferHub",
            baseUrl: `${mock.url}/v1`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null,
            providerSettings: { inferhub: { protection: "passive_only" } }
          },
          apiKey: "sk-ih-live-test"
        })
        yield* api.RefreshModels({ connectionId: conn.id })
        const models = yield* api.ListModels({ connectionId: conn.id, includeHidden: true })
        const hydrogen = models.find((m) => m.key === "ag/gemini-4-hydrogen")!
        assert.isDefined(hydrogen)
        // describeModels resolved per-model google-generative-ai wire and attached the Gemini 4 XHIGH shim
        assert.strictEqual(hydrogen.upstream.thinkingLevels?.xhigh, "xhigh")
        assert.deepInclude(hydrogen.upstream.shims?.map((s) => s.id) ?? [], "google-gemini-4-xhigh-thinking-levels")

        // Token counting on InferHub Gemini falls back locally without sending :countTokens to the router
        const defaults = yield* api.GetGenerationDefaults()
        yield* api.SetGenerationDefaults({
          defaults: { ...defaults, model: { connection: conn.id, model: hydrogen.id } }
        })
        yield* api.SetTokenCounting({ connectionId: conn.id, via: conn.id })
        const counted = yield* api.CountTokens({ texts: ["Hello world"] })
        assert.isFalse(counted.tokenizer.exact)
        assert.isFalse(mock.requests().some((r) => r.path.includes("countTokens")))

        // Generate reply over /v1beta
        const reply = yield* generateReply(api, {
          connection: {
            provider: "inferhub",
            kind: "inferhub",
            baseUrl: `${mock.url}/v1`,
            apiKey: "sk-ih-live-test",
            providerSettings: { inferhub: { protection: "passive_only" } }
          },
          modelKey: "ag/gemini-4-hydrogen",
          model: { settings: { samplers: { reasoning_effort: "xhigh" } } }
        })
        assert.strictEqual(reply.version.status, "complete", JSON.stringify(reply.version.error))
        const req = mock.requests().find((r) => r.path.startsWith("/v1beta/"))!
        assert.strictEqual(req.path, "/v1beta/models/ag/gemini-4-hydrogen:streamGenerateContent?alt=sse")
        assert.strictEqual(req.headers["authorization"], "Bearer sk-ih-live-test")
        assert.strictEqual(req.headers["x-goog-api-key"], "sk-ih-live-test")
        assert.strictEqual(req.headers["x-inferhub-strict-status"], "1")
        assert.isString(req.headers["x-session-id"])
        assert.deepEqual((req.body!.generationConfig as { thinkingConfig?: unknown }).thinkingConfig, {
          includeThoughts: true,
          thinkingLevel: "XHIGH"
        })
        const rows = yield* api.ListLlmRequests({ limit: 5, before: null })
        const row = rows.find((r) => r.versionId === reply.version.id)!
        assert.strictEqual(row.api, "google-generative-ai")
        assert.strictEqual(row.upstream, "ag")
        assert.strictEqual(row.counts.inputUncached, 250)
        assert.strictEqual(row.counts.cacheRead, 250)
        assert.strictEqual(row.counts.reasoning, 20)

        // Bare alias on InferHub /v1beta captures serving upstream from x-inferhub-model header
        const aliasReply = yield* generateReply(api, {
          connection: {
            provider: "inferhub",
            kind: "inferhub",
            baseUrl: `${mock.url}/v1`,
            apiKey: "sk-ih-live-test",
            providerSettings: { inferhub: { protection: "passive_only" } }
          },
          modelKey: "gemini-4-hydrogen",
          model: {}
        })
        assert.strictEqual(aliasReply.version.status, "complete", JSON.stringify(aliasReply.version.error))
        const aliasRows = yield* api.ListLlmRequests({ limit: 5, before: null })
        const aliasRow = aliasRows.find((r) => r.versionId === aliasReply.version.id)!
        assert.strictEqual(aliasRow.api, "google-generative-ai")
        assert.strictEqual(aliasRow.upstream, "ag/gemini-4-hydrogen")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )
})
