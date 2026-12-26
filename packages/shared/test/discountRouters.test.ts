import { assert, describe, it } from "@effect/vitest"
import {
  evaluateInferHubUpstreams,
  inferHubApiOrigin,
  inferHubBareModel,
  inferHubNormalizeModelName,
  inferHubUpstreamPrefix,
  isInferHubTarget,
  mergeInferHubRouting,
  type InferHubUpstreamInfo
} from "../src/inferhubRouting.ts"
import { buildNagaRoutingPayload, isNagaTarget, mergeNagaRouting, nagaApiOrigin } from "../src/nagaRouting.ts"
import { emptyPassiveStats, type RouteGuardEntry } from "../src/routeGuard.ts"
import { defaultRouterWireApi, resolveEffectiveWireApi, routerWireOptions, wireBaseUrl } from "../src/providerWire.ts"
import { imageWireOf, resolveModel } from "../src/providers.ts"
import { unoRouterCatalogName } from "../src/unorouterRouting.ts"

const NOW = 1_750_000_000_000

describe("InferHub routing & upstream evaluation", () => {
  it("recognizes built-in and custom InferHub targets and normalizes model names", () => {
    assert.isTrue(isInferHubTarget({ provider: "inferhub" }))
    assert.isTrue(isInferHubTarget({ kind: "inferhub-anthropic" }))
    assert.isTrue(isInferHubTarget({ kind: "inferhub-responses" }))
    assert.isTrue(isInferHubTarget({ kind: "inferhub-google" }))
    assert.isTrue(isInferHubTarget({ baseUrl: "https://api.inferhub.dev/v1" }))
    assert.isFalse(isInferHubTarget({ baseUrl: "https://api.openai.com/v1" }))

    assert.strictEqual(inferHubApiOrigin("https://api.inferhub.dev/v1/"), "https://api.inferhub.dev")
    assert.strictEqual(inferHubApiOrigin("https://api.inferhub.dev/v1beta"), "https://api.inferhub.dev")
    assert.strictEqual(inferHubUpstreamPrefix("cc/claude-sonnet-5-5"), "cc")
    assert.isNull(inferHubUpstreamPrefix("claude-sonnet-5-5"))
    assert.isNull(inferHubUpstreamPrefix("combo/fast"))
    assert.isNull(inferHubUpstreamPrefix("free/grok/grok-4.5"))
    assert.strictEqual(inferHubBareModel("ag/claude-opus-5-5"), "claude-opus-5-5")
    assert.strictEqual(inferHubBareModel("free/grok/grok-4.5"), "grok-4.5")
    assert.strictEqual(inferHubNormalizeModelName("cc/claude-sonnet-5.5"), "claude-sonnet-5-5")
    assert.strictEqual(inferHubNormalizeModelName("claude_sonnet_5_5"), "claude-sonnet-5-5")
  })

  it("merges connection defaults with model overrides using Extend vs Replace blocklist", () => {
    const extended = mergeInferHubRouting(
      { ignore: ["kiro", "cmc"], maxPrice: { input: 1.5, output: 6 }, stickyWaitSeconds: 20, strictStatus: true },
      { ignore: ["cx"], maxPrice: { input: 1.0 } }
    ).effective
    assert.deepEqual(extended.ignore, ["kiro", "cmc", "cx"])
    assert.deepEqual(extended.maxPrice, { input: 1.0 })
    assert.strictEqual(extended.stickyWaitSeconds, 20)
    assert.isTrue(extended.strictStatus)

    const replaced = mergeInferHubRouting(
      { ignore: ["kiro", "cmc"], strictStatus: true },
      { ignore: ["ag"], ignoreMode: "replace", strictStatus: false, noQueue: true, reasoningMode: "strict" }
    ).effective
    assert.deepEqual(replaced.ignore, ["ag"])
    assert.isFalse(replaced.strictStatus)
    assert.isTrue(replaced.noQueue)
    assert.strictEqual(replaced.reasoningMode, "strict")
  })

  it("evaluates upstreams against x-ignore-upstream, maxPrice bids, and RouteGuard verdicts", () => {
    const upstreams: ReadonlyArray<InferHubUpstreamInfo> = [
      {
        modelId: "cc/claude-sonnet-5-5",
        prefix: "cc",
        label: "Claude Sonnet 5.5",
        officialIn: 2,
        officialOut: 10,
        minAskIn: 0.27,
        minAskOut: 1.35,
        askCount: 12,
        discountPct: 87,
        supportsCache: true
      },
      {
        modelId: "kiro/claude-sonnet-5-5",
        prefix: "kiro",
        label: "Claude Sonnet 5.5",
        officialIn: 2,
        officialOut: 10,
        minAskIn: 0.2,
        minAskOut: 1.0,
        askCount: 4,
        discountPct: 90,
        supportsCache: true
      },
      {
        modelId: "ant/claude-sonnet-5-5",
        prefix: "ant",
        label: "Claude Sonnet 5.5",
        officialIn: 2,
        officialOut: 10,
        minAskIn: 0.8,
        minAskOut: 4.0,
        askCount: 1,
        discountPct: 60,
        supportsCache: true
      }
    ]
    const guards = new Map<string, RouteGuardEntry>([
      [
        "cc/claude-sonnet-5-5",
        {
          modelKey: "claude-sonnet-5-5",
          routeId: "cc/claude-sonnet-5-5",
          supplierKey: "cc",
          verdict: "good",
          reason: "verified",
          obedience: null,
          cacheProbe: null,
          passive: emptyPassiveStats(),
          updatedAt: NOW
        }
      ]
    ])
    const routing = mergeInferHubRouting({ ignore: ["kiro"], maxPrice: { input: 0.5 } }, undefined).effective
    const rows = evaluateInferHubUpstreams({ upstreams, routing, guards, now: NOW })
    assert.strictEqual(rows.length, 3)
    const kiro = rows.find((r) => r.info.prefix === "kiro")!
    const cc = rows.find((r) => r.info.prefix === "cc")!
    const ant = rows.find((r) => r.info.prefix === "ant")!
    assert.isTrue(kiro.excluded)
    assert.isFalse(cc.excluded)
    assert.strictEqual(cc.verdict, "good")
    assert.isTrue(ant.excluded)
  })
})

describe("NagaAI routing & wire payload formatting", () => {
  it("recognizes built-in and custom NagaAI targets", () => {
    assert.isTrue(isNagaTarget({ provider: "naga" }))
    assert.isTrue(isNagaTarget({ kind: "naga-responses" }))
    assert.isTrue(isNagaTarget({ kind: "naga-anthropic" }))
    assert.isTrue(isNagaTarget({ baseUrl: "https://api.naga.ac/v1" }))
    assert.isFalse(isNagaTarget({ baseUrl: "https://api.unorouter.com/v1" }))
    assert.strictEqual(nagaApiOrigin("https://api.naga.ac/v1/"), "https://api.naga.ac")
  })

  it("merges NagaAI strategy, precision, and max_price and formats per-token decimal strings", () => {
    const merged = mergeNagaRouting(
      { strategy: "reliability", precision: ["fp8", "bf16"], maxPrice: { input: 2, output: 10 } },
      { strategy: "cache", maxPrice: { input: 1.5, output: 7.5, cacheRead: 0.05 } }
    ).effective
    assert.strictEqual(merged.strategy, "cache")
    assert.deepEqual(merged.precision, ["fp8", "bf16"])

    const wire = buildNagaRoutingPayload(merged)
    assert.strictEqual(wire.strategy, "cache")
    assert.deepEqual(wire.precision, ["fp8", "bf16"])
    assert.deepEqual(wire.max_price, {
      input_token: "0.0000015",
      output_token: "0.0000075",
      cached_input_token: "0.00000005"
    })
  })
})

describe("UnoRouter catalog name normalization", () => {
  it("strips both uno. prefix and [1m] suffix", () => {
    assert.strictEqual(unoRouterCatalogName("uno.claude-sonnet-5-5[1m]"), "claude-sonnet-5-5")
    assert.strictEqual(unoRouterCatalogName("uno.gemini-4-carbon"), "gemini-4-carbon")
    assert.strictEqual(unoRouterCatalogName("claude-opus-5-5[1m]"), "claude-opus-5-5")
  })
})

describe("Multi-dialect router native Google Gemini wire selection & model resolution", () => {
  it("exposes google-generative-ai on UnoRouter and InferHub, excluding OpenRouter and NagaAI", () => {
    assert.include(routerWireOptions("unorouter", "unorouter") ?? [], "google-generative-ai")
    assert.include(routerWireOptions("inferhub", "inferhub") ?? [], "google-generative-ai")
    assert.notInclude(routerWireOptions("openrouter", "openrouter") ?? [], "google-generative-ai")
    assert.notInclude(routerWireOptions("naga", "naga") ?? [], "google-generative-ai")
  })

  it("auto-selects google-generative-ai for direct UnoRouter native Gemini models and excludes aliases, OpenAI-only :free, and custom proxy baseUrls", () => {
    const uno = (
      key: string,
      extra?: { readonly baseUrl?: string | null; readonly supportedEndpoints?: ReadonlyArray<string> }
    ) =>
      defaultRouterWireApi({
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        key,
        ...extra
      })

    // Direct UnoRouter host (null / undefined / api.unorouter.com / unorouter.com)
    for (const key of [
      "gemini-4-neon",
      "gemini-4-helium",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-4-argon",
      "gemini-4-neon[1m]",
      "uno.gemini-4-neon",
      "uno.gemini-4-neon[1m]",
      "gemini-3.8-flash",
      "gemini-3.5-flash",
      "gemini-3.1-pro",
      "gemini-2.5-flash"
    ]) {
      assert.strictEqual(uno(key), "google-generative-ai", key)
      assert.strictEqual(uno(key, { baseUrl: "https://api.unorouter.com/v1" }), "google-generative-ai", key)
      assert.strictEqual(
        uno(key, { baseUrl: "https://unorouter.com/v1", supportedEndpoints: ["gemini", "openai"] }),
        "google-generative-ai",
        key
      )
    }

    // OpenRouter aliases, supplier-prefixed aliases, and OpenAI-only :free models stay on openai-completions
    assert.strictEqual(uno("or-gemini-4-neon"), "openai-completions")
    assert.strictEqual(uno("or-gemini-3.1-pro", { supportedEndpoints: ["openai"] }), "openai-completions")
    assert.strictEqual(uno("uno.or-gemini-4-neon"), "openai-completions")
    assert.strictEqual(uno("si-gemini-4-neon"), "openai-completions")
    assert.strictEqual(uno("gemini-3-flash:free"), "openai-completions")
    assert.strictEqual(uno("gemini-3-flash:free", { supportedEndpoints: ["openai"] }), "openai-completions")
    assert.strictEqual(uno("gemini-3-flash:free", { supportedEndpoints: ["gemini", "openai"] }), "google-generative-ai")
    // Catalog explicitly marking a model OpenAI-only prevents native /v1beta auto-dispatch
    assert.strictEqual(uno("gemini-2.5-flash", { supportedEndpoints: ["openai"] }), "openai-completions")

    // Custom proxy/gateway baseUrl keeps Auto on openai-completions, while explicit wireApi override still works
    assert.strictEqual(
      uno("gemini-4-neon", { baseUrl: "https://proxy.example.com/v1", supportedEndpoints: ["gemini", "openai"] }),
      "openai-completions"
    )
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        key: "gemini-4-neon",
        baseUrl: "https://proxy.example.com/v1",
        wireApi: "google-generative-ai"
      }),
      "google-generative-ai"
    )
    // OpenRouter stays on openai-completions even if google-generative-ai is requested
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "openrouter",
        kind: "openrouter",
        api: "openai-completions",
        key: "google/gemini-4-neon",
        wireApi: "google-generative-ai"
      }),
      "openai-completions"
    )
  })

  it("adapts router base URLs across /v1, /v1beta, root, trailing slashes, and subpaths", () => {
    assert.strictEqual(
      wireBaseUrl("https://api.unorouter.com/v1", "google-generative-ai", "openai-completions"),
      "https://api.unorouter.com/v1beta"
    )
    assert.strictEqual(
      wireBaseUrl("https://api.unorouter.com/v1/", "google-generative-ai", "openai-completions"),
      "https://api.unorouter.com/v1beta"
    )
    assert.strictEqual(
      wireBaseUrl("https://api.unorouter.com", "google-generative-ai", "openai-completions"),
      "https://api.unorouter.com/v1beta"
    )
    assert.strictEqual(
      wireBaseUrl("https://api.inferhub.dev/v1beta", "openai-completions", "google-generative-ai"),
      "https://api.inferhub.dev/v1"
    )
    assert.strictEqual(
      wireBaseUrl("https://api.inferhub.dev/v1beta/", "anthropic-messages", "google-generative-ai"),
      "https://api.inferhub.dev"
    )
    assert.strictEqual(
      wireBaseUrl("https://proxy.example.com/uno/v1", "google-generative-ai", "openai-completions"),
      "https://proxy.example.com/uno/v1beta"
    )
    assert.strictEqual(
      wireBaseUrl("https://proxy.example.com/uno/V1BETA", "openai-responses", "google-generative-ai"),
      "https://proxy.example.com/uno/v1"
    )
  })

  it("applies Gemini capabilities (maxImages, vision, thinkingBinding) and imageWireOf on unified UnoRouter & InferHub", () => {
    const unoModel = resolveModel(
      "uno.gemini-4-helium[1m]",
      { supportedEndpoints: ["gemini", "openai"] },
      {},
      {},
      {},
      { provider: "unorouter", kind: "unorouter", api: "openai-completions", baseUrl: "https://api.unorouter.com/v1" }
    )
    assert.strictEqual(unoModel.maxImages.value, 500)
    assert.strictEqual(unoModel.maxImages.source, "provider")
    assert.deepEqual(unoModel.vision, { value: true, source: "provider" })
    assert.deepEqual(unoModel.thinkingBinding, { value: "unbound", source: "catalog" })

    const ihModel = resolveModel(
      "ag/gemini-4-hydrogen",
      {},
      {},
      {},
      {},
      { provider: "inferhub", kind: "inferhub", api: "openai-completions", baseUrl: "https://api.inferhub.dev/v1" }
    )
    assert.strictEqual(ihModel.maxImages.value, 500)
    assert.deepEqual(ihModel.vision, { value: true, source: "provider" })
    assert.deepEqual(ihModel.thinkingBinding, { value: "unbound", source: "catalog" })

    // Explicit openai-images stays respected; unset imageWire follows effective google-generative-ai wire
    assert.strictEqual(
      imageWireOf(
        { key: "gemini-nano-banana-2.1", upstream: { imageWire: "openai-images" }, overrides: {} },
        "unorouter",
        "google-generative-ai"
      ),
      "openai-images"
    )
    assert.strictEqual(
      imageWireOf({ key: "gemini-nano-banana-2.1", upstream: {}, overrides: {} }, "inferhub", "google-generative-ai"),
      "google-gemini"
    )
    assert.strictEqual(
      imageWireOf({ key: "ag/imagen-4", upstream: {}, overrides: {} }, "inferhub", "google-generative-ai"),
      "google-imagen"
    )
  })
})
