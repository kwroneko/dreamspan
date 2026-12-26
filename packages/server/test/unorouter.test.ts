import { assert, describe, it } from "@effect/vitest"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionId } from "@dreamspan/shared/providers.ts"
import type { RouteGuardEntry, RouteGuardSpend } from "@dreamspan/shared/routeGuard.ts"
import { mergeUnoRouterRouting } from "@dreamspan/shared/unorouterRouting.ts"
import type { LlmRequestId } from "@dreamspan/shared/usage.ts"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { Reader, Writer } from "../src/db/Database.ts"
import { makeRouteGuardService, type UnoRouterConnectionContext } from "../src/providers/routeGuard.ts"
import {
  classifyUnoRouterHttp200Error,
  fetchUnoRouterBalance,
  isUnoRouterErrorEvent,
  listUnoRouterModels,
  parseUnoRouterCatalog,
  parseUnoRouterConsentError,
  parseUnoRouterGroupMapping,
  parseUnoRouterLogPage,
  parseUnoRouterModelGroups,
  wrapUnoRouterFetch
} from "../src/providers/unorouter.ts"
import { captureUsageHeaders, emptyCapture, finalCounts, usageObservers } from "../src/providers/usage.ts"

const USER_ID = "user-1" as UserId
const CONN_ID = "conn-1" as ConnectionId
const NOW = 1_750_000_000_000

const makeStubDb = () => {
  const entries = new Map<string, RouteGuardEntry>()
  const spend = new Map<string, RouteGuardSpend>()
  const reconciled: Array<{ requestId: LlmRequestId; cost: number; upstream: string | null }> = []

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
    ReconcileLlmRequestCost: ({
      requestId,
      reportedCost,
      upstream
    }: {
      requestId: LlmRequestId
      reportedCost: number
      upstream?: string | null
    }) =>
      Effect.sync(() => {
        reconciled.push({ requestId, cost: reportedCost, upstream: upstream ?? null })
        return true
      })
  } as unknown as Writer["Service"]

  return { reader, writer, entries, spend, reconciled }
}

describe("UnoRouter catalog, group pricing, balance, logs, and protocol quirks", () => {
  it("parses /api/pricing/catalog and /api/pricing/catalog/model with list vs group discounts", () => {
    const catalog = parseUnoRouterCatalog({
      models: [
        {
          model_name: "claude-sonnet-4-6",
          vendor: "Anthropic",
          input_price: 1.5,
          output_price: 7.5,
          original_input_price: 3.0,
          original_output_price: 15.0,
          is_free: false,
          online: true,
          tags: ["reasoning", "vision"]
        }
      ]
    })
    const entry = catalog.get("claude-sonnet-4-6")
    assert.isDefined(entry)
    assert.strictEqual(entry!.inputPrice, 1.5)
    assert.strictEqual(entry!.originalInputPrice, 3.0)

    const snapshot = parseUnoRouterModelGroups(
      "claude-sonnet-4-6",
      {
        model_name: "claude-sonnet-4-6",
        model_ratio: 1.5,
        completion_ratio: 5,
        cache_ratio: 0.1,
        original_input_price: 3.0,
        original_output_price: 15.0,
        enable_groups: ["vertex-global", "official-us"],
        auto_chain: ["vertex-global"],
        group_ratio: { "vertex-global": 0.5, "official-us": 1.0 },
        group_providers: {
          "vertex-global": { seat_country: "US", prompts: "Not logged" },
          "official-us": { seat_country: "US" }
        }
      },
      NOW
    )
    assert.isNotNull(snapshot)
    assert.strictEqual(snapshot!.groups.length, 2)
    assert.strictEqual(snapshot!.listPrice?.input, 3.0)
    assert.strictEqual(snapshot!.groups[0]!.group, "vertex-global")
    assert.strictEqual(snapshot!.groups[0]!.price.input, 1.5)
    assert.strictEqual(snapshot!.groups[0]!.price.output, 7.5)
    assert.strictEqual(snapshot!.groups[0]!.price.cacheRead, 0.15)
    assert.strictEqual(snapshot!.groups[0]!.discountPct, 50)
    assert.strictEqual(snapshot!.groups[0]!.providerMeta?.seatCountry, "US")
  })

  it("classifies HTTP-200 error bodies, SSE error chunks, and 403 consent_required payloads", () => {
    assert.isNotNull(
      classifyUnoRouterHttp200Error({ error: { message: "No available channel for model", type: "new_api_error" } })
    )
    assert.isNull(classifyUnoRouterHttp200Error({ choices: [{ message: { content: "hi" } }] }))
    assert.isNotNull(isUnoRouterErrorEvent({ error: { message: "upstream 503 overloaded" } }))
    assert.isNotNull(isUnoRouterErrorEvent({ choices: [{ finish_reason: "error", delta: {} }] }))
    assert.isNull(isUnoRouterErrorEvent({ choices: [{ finish_reason: "stop", delta: { content: "ok" } }] }))

    const consent = parseUnoRouterConsentError(
      403,
      JSON.stringify({
        error: {
          code: "consent_required",
          param: "google-vertex",
          message: "Provider consent required before using this supplier"
        }
      }),
      "claude-sonnet-4-6",
      NOW
    )
    assert.isNotNull(consent)
    assert.strictEqual(consent!.code, "consent_required")
    assert.strictEqual(consent!.info.param, "google-vertex")
    assert.include(consent!.info.url, "https://unorouter.com/consents?model=claude-sonnet-4-6")
  })

  it("parses UnoRouter key group_mapping and /api/log/self rows", () => {
    const pins = parseUnoRouterGroupMapping(JSON.stringify({ "claude-sonnet-4-6": ["vertex-global"] }))
    assert.deepEqual(pins.get("claude-sonnet-4-6"), ["vertex-global"])

    const logs = parseUnoRouterLogPage({
      success: true,
      data: {
        items: [
          {
            type: 2,
            request_id: "req-123",
            model_name: "claude-sonnet-4-6",
            group: "vertex-global",
            quota: 25_000, // $0.05 at 500,000 quota/USD
            prompt_tokens: 1000,
            completion_tokens: 200,
            created_at: 1750000000
          }
        ]
      }
    })
    assert.strictEqual(logs.length, 1)
    assert.strictEqual(logs[0]!.requestId, "req-123")
    assert.strictEqual(logs[0]!.group, "vertex-global")
    assert.closeTo(logs[0]!.costUsd, 0.05, 1e-6)
  })

  it("captures x-oneapi-request-id and cached_creation_tokens in usage.ts", () => {
    const capture = emptyCapture()
    const headers = new Headers({ "x-oneapi-request-id": "oneapi-req-99" })
    captureUsageHeaders(headers, capture)
    assert.strictEqual(capture.upstreamRequestId, "oneapi-req-99")

    usageObservers["openai-completions"]!(
      {
        usage: {
          prompt_tokens: 10_000,
          completion_tokens: 200,
          prompt_tokens_details: {
            cached_tokens: 4_000,
            cached_creation_tokens: 2_500
          }
        }
      },
      capture
    )
    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Hello" }],
      api: "openai-completions",
      provider: "openai",
      model: "claude-sonnet-4-6",
      usage: {
        input: 0,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 10_200,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      stopReason: "stop",
      timestamp: NOW
    }
    const final = finalCounts(msg, capture, [])
    assert.strictEqual(final.counts.cacheRead, 4_000)
    assert.strictEqual(final.counts.cacheWrite, 2_500)
    assert.strictEqual(final.counts.inputUncached, 3_500)
  })

  it("injects X-Group and converts HTTP-200 error bodies in wrapUnoRouterFetch", async () => {
    let seenGroup: string | null = null
    let seenRid: string | null = null
    const baseFetch: typeof fetch = async (_input, init) => {
      seenGroup = new Headers(init?.headers).get("x-group")
      return new Response(JSON.stringify({ error: { message: "channel overloaded", code: "503" } }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-oneapi-request-id": "rid-abc"
        }
      })
    }
    const wrapped = wrapUnoRouterFetch(baseFetch, {
      group: "vertex-global",
      modelKey: "claude-sonnet-4-6",
      onRequestId: (id) => {
        seenRid = id
      }
    })
    const res = await wrapped("https://api.unorouter.com/v1/chat/completions", { method: "POST", body: "{}" })
    assert.strictEqual(seenGroup, "vertex-global")
    assert.strictEqual(seenRid, "rid-abc")
    assert.strictEqual(res.status, 502)
  })
})

describe("UnoRouter listing, balance, and RouteGuard runtime", () => {
  it.effect("lists models with effective cheapest price and originalPrice list rate", () =>
    Effect.gen(function* () {
      const fetchMock: typeof fetch = async (input) => {
        const url = String(input)
        if (url.endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [
                { id: "claude-sonnet-4-6" },
                { id: "gemini-nano-banana-2.1" },
                { id: "flux.2-pro" },
                { id: "text-embedding-3-large:free" }
              ]
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          )
        }
        if (url.endsWith("/api/pricing/catalog")) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  model_name: "claude-sonnet-4-6",
                  input_price: 1.5,
                  output_price: 7.5,
                  original_input_price: 3.0,
                  original_output_price: 15.0,
                  is_free: false,
                  online: true,
                  tags: ["Text", "Vision", "Audio", "Video"],
                  supported_endpoint_types: ["openai"]
                },
                {
                  model_name: "gemini-nano-banana-2.1",
                  input_price: 0,
                  output_price: 0,
                  is_free: false,
                  online: true,
                  tags: ["Image", "Vision"],
                  supported_endpoint_types: ["gemini", "openai"]
                },
                {
                  model_name: "flux.2-pro",
                  input_price: 0,
                  output_price: 0,
                  is_free: false,
                  online: true,
                  tags: ["Image"],
                  supported_endpoint_types: ["image-generation"]
                },
                {
                  model_name: "text-embedding-3-large:free",
                  input_price: 0,
                  output_price: 0,
                  is_free: true,
                  online: true,
                  tags: ["Embedding"],
                  supported_endpoint_types: ["openai", "embedding"]
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        return new Response(JSON.stringify({ data: [{ model_name: "claude-sonnet-4-6", cache_ratio: 0.1 }] }), {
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
      const chatListed = listed.filter((m) => !m.upstream.imageOnly)
      const imageListed = listed.filter((m) => m.upstream.imageGen === true)
      assert.strictEqual(chatListed.length, 1)
      assert.isAtLeast(imageListed.length, 1)
      assert.strictEqual(chatListed[0]!.upstream.price?.input, 1.5)
      assert.strictEqual(chatListed[0]!.upstream.originalPrice?.input, 3.0)
    })
  )

  it.effect("fetches balance using 500,000 quota units per USD", () =>
    Effect.gen(function* () {
      const fetchMock: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            code: true,
            data: {
              total_available: 5_000_000, // $10.00
              total_used: 1_250_000, // $2.50
              name: "my-key",
              unlimited_quota: false
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      const bal = yield* fetchUnoRouterBalance({
        baseUrl: "https://api.unorouter.com/v1",
        apiKey: "sk-test",
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      })
      assert.closeTo(bal.availableUsd!, 10.0, 1e-6)
      assert.closeTo(bal.accountUsedUsd!, 2.5, 1e-6)
      assert.strictEqual(bal.keyName, "my-key")
    })
  )

  it.effect("fails closed on a missing supplier catalog for managed models with built-in blocks", () =>
    Effect.gen(function* () {
      const db = makeStubDb()
      const guard = makeRouteGuardService({ reader: db.reader, writer: db.writer, now: () => NOW })
      const ctx: UnoRouterConnectionContext = {
        userId: USER_ID,
        connectionId: CONN_ID,
        baseUrl: "https://api.unorouter.com/v1",
        apiKey: "synthetic",
        accessToken: null,
        headers: {},
        fetch: async () => new Response("{}", { status: 404 }),
        scrub: (s) => s
      }
      const request = {
        ctx,
        modelKey: "gemini-4-neon",
        routing: mergeUnoRouterRouting(undefined, undefined).effective,
        chatId: null,
        sessionId: null,
        promptTokensEstimate: 300,
        isReasoning: false
      }
      assert.include((yield* guard.selectCandidates(request)).error!, "built-in blocklist")
      assert.isNull((yield* guard.selectCandidates({ ...request, modelKey: "other" })).error)
      assert.isNull(
        (yield* guard.selectCandidates({ ...request, routing: { ...request.routing, disableBuiltInBlocks: true } }))
          .error
      )
    })
  )
  it.effect("runs JIT obedience with reasoning max_tokens=1024 and promotes passively after 2 warm hits", () =>
    Effect.gen(function* () {
      const db = makeStubDb()
      let seenProbeMaxTokens: number | null = null
      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.includes("/api/pricing/catalog/model")) {
          return new Response(
            JSON.stringify({
              model_name: "glm-5.4",
              model_ratio: 0.5,
              completion_ratio: 2,
              cache_ratio: 0.1,
              tags: ["reasoning"],
              enable_groups: ["zenith-glm"],
              auto_chain: ["zenith-glm"],
              group_ratio: { "zenith-glm": 0.5 },
              group_providers: { "zenith-glm": { seat_country: "US" } }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        if (url.endsWith("/v1/chat/completions")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            max_tokens?: number
            messages?: Array<{ role: string; content: string }>
          }
          seenProbeMaxTokens = parsed.max_tokens ?? null
          const sys = parsed.messages?.[0]?.content ?? ""
          const tokenMatch = /Output only:\s*([A-Z]+)/.exec(sys)
          const reply = tokenMatch ? tokenMatch[1]! : "OK"
          const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }], usage: { prompt_tokens: 120, completion_tokens: 8 } })}\n\ndata: [DONE]\n`
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
        }
        return new Response("{}", { status: 404 })
      }

      const guard = makeRouteGuardService({ reader: db.reader, writer: db.writer, now: () => NOW })
      const ctx: UnoRouterConnectionContext = {
        userId: USER_ID,
        connectionId: CONN_ID,
        baseUrl: "https://api.unorouter.com/v1",
        apiKey: "sk-test",
        accessToken: null,
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      }
      const routing = mergeUnoRouterRouting(undefined, undefined).effective

      const sel = yield* guard.selectCandidates({
        ctx,
        modelKey: "glm-5.4",
        routing,
        chatId: null,
        sessionId: "sess-1",
        promptTokensEstimate: 500,
        isReasoning: true
      })
      assert.strictEqual(sel.serving?.info.group, "zenith-glm")
      assert.strictEqual(seenProbeMaxTokens, 512)
      const afterProbe = db.entries.get("glm-5.4|zenith-glm")
      assert.strictEqual(afterProbe?.obedience?.obeys, true)

      // One clean cold turn (500 uncached + 9,500 cacheWrite = 10,000 total) + one warm passive hit promote verdict -> good
      yield* guard.observeCompletedRequest({
        ctx,
        modelKey: "glm-5.4",
        group: "zenith-glm",
        routing,
        counts: { inputUncached: 500, cacheRead: 0, cacheWrite: 9_500 },
        textEstimate: { tokens: 10_000, exact: true },
        warmExpectedTokens: 0,
        seenPrefixTokens: 0,
        sameGroupAsLastTurn: false,
        isReasoning: true,
        succeeded: true
      })
      yield* guard.observeCompletedRequest({
        ctx,
        modelKey: "glm-5.4",
        group: "zenith-glm",
        routing,
        counts: { inputUncached: 1_000, cacheRead: 9_000, cacheWrite: 0 },
        textEstimate: { tokens: 10_000, exact: true },
        warmExpectedTokens: 9_500,
        seenPrefixTokens: 9_500,
        sameGroupAsLastTurn: true,
        isReasoning: true,
        succeeded: true
      })
      const promoted = db.entries.get("glm-5.4|zenith-glm")
      assert.strictEqual(promoted?.verdict, "good")
      assert.strictEqual(promoted?.passive.coldCleanCount, 1)
      assert.strictEqual(promoted?.passive.warmHits, 1)
    })
  )

  it.live("quarantines >500-token injected preambles and cold-nonce fake cache during obedience probes", () =>
    Effect.gen(function* () {
      const db = makeStubDb()
      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.includes("/api/pricing/catalog/model")) {
          return new Response(
            JSON.stringify({
              model_name: "gemini-4-neon",
              model_ratio: 1,
              completion_ratio: 5,
              enable_groups: ["preamble-group", "fakecache-group"],
              group_ratio: { "preamble-group": 0.4, "fakecache-group": 0.4 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        }
        const headers = new Headers(init?.headers)
        const group = headers.get("x-group")
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>
        }
        const sys = parsed.messages?.[0]?.content ?? ""
        const codeWord = /Output only:\s*([A-Z]+)/.exec(sys)?.[1] ?? "OK"
        const usage =
          group === "preamble-group"
            ? { prompt_tokens: 826, completion_tokens: 4 }
            : { prompt_tokens: 240, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 180 } }
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: codeWord } }], usage })}\n\ndata: [DONE]\n`
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
      }

      const guard = makeRouteGuardService({ reader: db.reader, writer: db.writer, now: () => NOW })
      const ctx: UnoRouterConnectionContext = {
        userId: USER_ID,
        connectionId: CONN_ID,
        baseUrl: "https://api.unorouter.com/v1",
        apiKey: "sk-test",
        accessToken: null,
        headers: {},
        fetch: fetchMock,
        scrub: (s) => s
      }

      const preamble = yield* guard.verifyGroup({
        ctx,
        modelKey: "gemini-4-neon",
        group: "preamble-group",
        mode: "obedience",
        isReasoning: true
      })
      assert.strictEqual(preamble.verdict, "ignores_system")
      assert.strictEqual(preamble.obedience?.obeys, false)
      assert.strictEqual(preamble.obedience?.fails, 2)
      assert.include(preamble.reason ?? "", "826")

      const fakeCache = yield* guard.verifyGroup({
        ctx,
        modelKey: "gemini-4-neon",
        group: "fakecache-group",
        mode: "obedience",
        isReasoning: true
      })
      assert.strictEqual(fakeCache.verdict, "fake_cache")
      assert.strictEqual(fakeCache.obedience?.obeys, false)
      assert.strictEqual(fakeCache.obedience?.fails, 2)
      assert.include(fakeCache.reason ?? "", "180 of 240")
    })
  )

  it.live(
    "runs inline base64 vision probes on Chat and Gemini /v1beta, allowing low-res Neon while catching inflated vision billing and mixed-channel drift",
    () =>
      Effect.gen(function* () {
        const db = makeStubDb()
        let seenGoogleInlinePng = false
        const callCounts = new Map<string, number>()

        const fetchMock: typeof fetch = async (input, init) => {
          const url = String(input)
          if (url.includes("/api/pricing/catalog/model")) {
            return new Response(
              JSON.stringify({
                model_name: "gemini-4-neon",
                model_ratio: 1,
                completion_ratio: 5,
                enable_groups: ["honest-neon", "lowres-258", "inflated-vis", "roulette-drift"],
                group_ratio: { "honest-neon": 1, "lowres-258": 0.9, "inflated-vis": 0.5, "roulette-drift": 0.5 },
                metadata: { supportsVision: true, isReasoning: true }
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          }
          const headers = new Headers(init?.headers)
          const group = headers.get("x-group") ?? "unknown"
          const n = (callCounts.get(group) ?? 0) + 1
          callCounts.set(group, n)
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>

          if (url.includes("/v1beta/")) {
            const contents = (parsed.contents as Array<{ parts?: Array<Record<string, unknown>> }>) ?? []
            const allParts = contents.flatMap((c) => c.parts ?? [])
            const hasInlinePng = allParts.some(
              (p) =>
                p.inlineData != null &&
                (p.inlineData as Record<string, unknown>).mimeType === "image/png" &&
                typeof (p.inlineData as Record<string, unknown>).data === "string"
            )
            if (hasInlinePng) seenGoogleInlinePng = true
            const sysText =
              (parsed.systemInstruction as { parts?: Array<{ text?: string }> } | undefined)?.parts?.[0]?.text ?? ""
            const isCacheCall = sysText.length > 500
            const word = /exactly one word:\s*([A-Z]+)/.exec(sysText)?.[1] ?? "Red"
            const promptTokenCount = isCacheCall ? 12_000 : hasInlinePng ? 1138 : 47
            const cachedContentTokenCount = isCacheCall && n === 2 ? 11_000 : 0
            const chunk = {
              candidates: [{ content: { parts: [{ text: isCacheCall ? word : hasInlinePng ? "Red" : "None" }] } }],
              usageMetadata: { promptTokenCount, cachedContentTokenCount, candidatesTokenCount: 2 }
            }
            return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
              status: 200,
              headers: { "content-type": "text/event-stream" }
            })
          }

          const messages = (parsed.messages as Array<{ role: string; content: unknown }>) ?? []
          const sysMsg = messages.find((m) => m.role === "system")
          const sysText =
            typeof sysMsg?.content === "string"
              ? sysMsg.content
              : Array.isArray(sysMsg?.content)
                ? String((sysMsg.content[0] as Record<string, unknown>)?.text ?? "")
                : ""
          const isCacheCall = sysText.length > 500
          const word = /exactly one word:\s*([A-Z]+)/.exec(sysText)?.[1] ?? "OK"
          const userContent = messages.find((m) => m.role === "user")?.content
          const hasImage =
            Array.isArray(userContent) && userContent.some((b) => (b as Record<string, unknown>)?.type === "image_url")

          let promptTokens = 12_000
          let cachedTokens = 0
          const reply = isCacheCall ? word : hasImage ? "Red" : "No image"

          if (group === "roulette-drift") {
            // Cold=12000, Repeat=11963 (-37 token channel roulette shift!)
            promptTokens = n === 1 ? 12_000 : 11_963
            cachedTokens = 0
          } else if (group === "lowres-258") {
            if (isCacheCall) {
              promptTokens = 12_000
              cachedTokens = n === 2 ? 11_000 : 0
            } else {
              // Legitimate low-res / proxy Neon channel: 14 text -> 272 image (+258)
              promptTokens = hasImage ? 272 : 14
            }
          } else if (group === "inflated-vis") {
            if (isCacheCall) {
              promptTokens = 12_000
              cachedTokens = n === 2 ? 11_000 : 0
            } else {
              // Inflated image billing: 42 text -> 2866 image (+2824 for a 64x64 PNG)
              promptTokens = hasImage ? 2866 : 42
            }
          }

          const sse = `data: ${JSON.stringify({
            choices: [{ delta: { content: reply } }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: 4,
              prompt_tokens_details: { cached_tokens: cachedTokens }
            }
          })}\n\ndata: [DONE]\n`
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
        }

        const guard = makeRouteGuardService({ reader: db.reader, writer: db.writer, now: () => NOW })
        const googleCtx: UnoRouterConnectionContext = {
          userId: USER_ID,
          connectionId: CONN_ID,
          baseUrl: "https://api.unorouter.com/v1beta",
          wire: "google",
          apiKey: "sk-test",
          accessToken: null,
          headers: {},
          fetch: fetchMock,
          scrub: (s) => s
        }
        const chatCtx: UnoRouterConnectionContext = {
          ...googleCtx,
          baseUrl: "https://api.unorouter.com/v1",
          wire: "chat"
        }

        // 1. Honest Neon over native Gemini /v1beta sends inlineData PNG and passes with +1091 image delta
        const honest = yield* guard.verifyGroup({
          ctx: googleCtx,
          modelKey: "gemini-4-neon",
          group: "honest-neon",
          mode: "full",
          isReasoning: true
        })
        assert.isTrue(seenGoogleInlinePng)
        assert.strictEqual(honest.verdict, "good")
        assert.isTrue(honest.cacheProbe?.visionProbe?.ok)
        assert.strictEqual(honest.cacheProbe?.visionProbe?.imageDelta, 1091)

        // 2. Legitimate low-res Neon channel (14 -> 272, +258) passes without false substitution quarantine
        const lowRes = yield* guard.verifyGroup({
          ctx: chatCtx,
          modelKey: "gemini-4-neon",
          group: "lowres-258",
          mode: "full",
          isReasoning: true
        })
        assert.strictEqual(lowRes.verdict, "good")
        assert.isTrue(lowRes.cacheProbe?.visionProbe?.ok)
        assert.strictEqual(lowRes.cacheProbe?.visionProbe?.imageDelta, 258)

        // 3. Inflated image billing (+2824 for a 64x64 PNG) is quarantined as billing
        const inflated = yield* guard.verifyGroup({
          ctx: chatCtx,
          modelKey: "gemini-4-neon",
          group: "inflated-vis",
          mode: "full",
          isReasoning: true
        })
        assert.strictEqual(inflated.verdict, "billing")
        assert.isFalse(inflated.cacheProbe?.visionProbe?.ok)
        assert.include(inflated.reason ?? "", "inflated image billing")

        // 4. Mixed-channel 37-token drift on identical repeat is caught as billing without running vision calls
        const drift = yield* guard.verifyGroup({
          ctx: chatCtx,
          modelKey: "gemini-4-neon",
          group: "roulette-drift",
          mode: "full",
          isReasoning: true
        })
        assert.strictEqual(drift.verdict, "billing")
        assert.include(drift.reason ?? "", "12000 then 11963")
        assert.isUndefined(drift.cacheProbe?.visionProbe)
      })
  )
})
