import { assert, describe, it } from "@effect/vitest"
import { OPENROUTER_BUILTIN_PROVIDERS } from "../src/openrouterProviders.ts"
import {
  evaluateEndpoints,
  hasModelRoutingOverride,
  isOpenRouterTarget,
  mergeOpenRouterRouting,
  normalizeStOpenRouterProvider,
  quantizationMatches,
  slugMatchesEndpoint,
  summarizeRouting
} from "../src/openrouterRouting.ts"
import { builtinProviders, providerChanges } from "../src/providerDefinitions.ts"
import { modelPrice, type ModelEndpoints, type ModelUpstream, resolveModel } from "../src/providers.ts"

describe("OpenRouter two-layer routing merge", () => {
  it("inherits connection defaults when model sets nothing", () => {
    const merged = mergeOpenRouterRouting(
      {
        zdr: true,
        data_collection: "deny",
        sort: "price",
        only: ["anthropic", "amazon-bedrock"],
        ignore: ["chutes"],
        allow_fallbacks: false,
        quantizations: ["fp8", "bf16"],
        max_price: { prompt: 2, completion: 10 },
        preferred_min_throughput: { p90: 40 },
        preferred_max_latency: 2.5,
        require_parameters: true,
        enforce_distillable_text: true
      },
      undefined
    )
    assert.deepEqual(merged.wire, {
      only: ["anthropic", "amazon-bedrock"],
      ignore: ["chutes"],
      allow_fallbacks: false,
      sort: "price",
      zdr: true,
      data_collection: "deny",
      quantizations: ["fp8", "bf16"],
      max_price: { prompt: 2, completion: 10 },
      preferred_min_throughput: { p90: 40 },
      preferred_max_latency: 2.5,
      require_parameters: true,
      enforce_distillable_text: true
    })
    assert.strictEqual(merged.provenance.zdr, "connection")
    assert.strictEqual(merged.provenance.only, "connection")
    assert.strictEqual(merged.provenance.ignore, "connection")
    assert.deepEqual(merged.conflicts, [])
  })

  it("lets a model opt out of connection ZDR, allowlist, sort, and constraints cleanly", () => {
    const merged = mergeOpenRouterRouting(
      {
        zdr: true,
        data_collection: "deny",
        sort: "price",
        only: ["anthropic", "deepinfra"],
        quantizations: ["fp8"],
        max_price: { prompt: 1, completion: 3 },
        preferred_min_throughput: 60
      },
      {
        zdr: false,
        data_collection: "allow",
        sort: "default",
        only: null,
        quantizations: null,
        max_price: null,
        preferred_min_throughput: null
      }
    )
    assert.isUndefined(merged.wire)
    assert.strictEqual(merged.provenance.zdr, "model")
    assert.strictEqual(merged.provenance.only, "model")
    assert.strictEqual(merged.provenance.sort, "model")
    assert.strictEqual(merged.provenance.max_price, "model")
  })

  it("uses explicit Extend vs Replace semantics for ignore and never emits ignoreMode", () => {
    const extended = mergeOpenRouterRouting({ ignore: ["chutes", "targon"] }, { ignore: ["deepinfra"] })
    assert.deepEqual(extended.wire, { ignore: ["chutes", "targon", "deepinfra"] })
    assert.notProperty(extended.wire, "ignoreMode")

    const replaced = mergeOpenRouterRouting(
      { ignore: ["chutes", "targon"] },
      { ignoreMode: "replace", ignore: ["deepinfra"] }
    )
    assert.deepEqual(replaced.wire, { ignore: ["deepinfra"] })
    assert.notProperty(replaced.wire, "ignoreMode")

    const cleared = mergeOpenRouterRouting({ ignore: ["chutes", "targon"] }, { ignoreMode: "replace" })
    assert.isUndefined(cleared.wire)
  })

  it("reports explicit conflicts when only/order hits a blocked provider without mutating ignore", () => {
    const merged = mergeOpenRouterRouting({ ignore: ["chutes"] }, { only: ["chutes/fp8"] })
    assert.deepEqual(merged.wire, { only: ["chutes/fp8"], ignore: ["chutes"] })
    assert.deepEqual(merged.conflicts, [
      { list: "only", slug: "chutes/fp8", ignoredBy: "connection", ignoredSlug: "chutes" }
    ])

    const resolved = mergeOpenRouterRouting({ ignore: ["chutes"] }, { only: ["chutes/fp8"], ignoreMode: "replace" })
    assert.deepEqual(resolved.wire, { only: ["chutes/fp8"] })
    assert.deepEqual(resolved.conflicts, [])
  })

  it("preserves unknown legacy extra keys across connection and model layers", () => {
    const merged = mergeOpenRouterRouting(
      { extra: { future_flag: true, shared: "conn" } },
      { shared: "model", other: 42 }
    )
    assert.deepEqual(merged.wire, { future_flag: true, shared: "model", other: 42 })
  })
})

describe("OpenRouter endpoint evaluation and matching", () => {
  const endpoints = [
    {
      tag: "deepinfra/fp4",
      name: "DeepInfra",
      quantization: "mxfp4",
      zdr: "zdr" as const,
      status: 0,
      price: { input: 0.26, output: 0.38 }
    },
    {
      tag: "deepinfra/fp4/priority",
      name: "DeepInfra",
      quantization: "mxfp4",
      serviceTier: "priority",
      zdr: "zdr" as const,
      status: 0,
      price: { input: 0.5, output: 0.9 }
    },
    {
      tag: "venice",
      name: "Venice",
      quantization: "unknown",
      zdr: "zdr" as const,
      status: 0,
      price: { input: 0.26, output: 0.38 }
    },
    {
      tag: "siliconflow/fp8",
      name: "SiliconFlow",
      quantization: "mxfp8",
      zdr: "none" as const,
      status: 0,
      price: { input: 0.25, output: 0.8 }
    },
    {
      tag: "google-vertex/us-east5",
      name: "Google Vertex",
      quantization: "bf16",
      zdr: "safety_retention" as const,
      status: 1,
      price: { input: 3, output: 15 }
    }
  ]

  it("matches base slugs without opting into service tiers and groups fp4/fp8 quantizations", () => {
    assert.isTrue(slugMatchesEndpoint("deepinfra", "deepinfra/fp4", "DeepInfra", null))
    assert.isFalse(slugMatchesEndpoint("deepinfra", "deepinfra/fp4/priority", "DeepInfra", "priority"))
    assert.isTrue(slugMatchesEndpoint("deepinfra/fp4/priority", "deepinfra/fp4/priority", "DeepInfra", "priority"))
    assert.isTrue(quantizationMatches(["fp4"], "mxfp4"))
    assert.isTrue(quantizationMatches(["fp4"], "nvfp4"))
    assert.isTrue(quantizationMatches(["fp8"], "mxfp8"))
    assert.isFalse(quantizationMatches(["fp8"], "fp4"))
  })

  it("evaluates ZDR, quantizations, max_price, and surfaces zero-match blocking reasons", () => {
    const merged = mergeOpenRouterRouting(
      { zdr: true, max_price: { prompt: 1, completion: 1 } },
      { quantizations: ["fp4"] }
    )
    const summary = evaluateEndpoints(endpoints, merged)
    assert.strictEqual(summary.eligibleCount, 2)
    assert.isTrue(summary.byTag["deepinfra/fp4"]!.eligible)
    assert.isFalse(summary.byTag["siliconflow/fp8"]!.eligible)
    assert.isFalse(summary.byTag["google-vertex/us-east5"]!.eligible)
    assert.isTrue(summary.byTag["google-vertex/us-east5"]!.degraded)

    const impossible = mergeOpenRouterRouting({ zdr: true }, { only: ["siliconflow/fp8"] })
    const zero = evaluateEndpoints(endpoints, impossible)
    assert.strictEqual(zero.eligibleCount, 0)
    assert.include(zero.blockingReasons, "connection ZDR")
  })

  it("resolves connection-pinned pricing and route rules through resolveModel and modelPrice", () => {
    const epList: ModelEndpoints = {
      fetchedAt: 1,
      list: [
        { tag: "together", name: "Together", price: { input: 0.2, output: 0.6 } },
        { tag: "deepinfra/fp8", name: "DeepInfra", price: { input: 0.1, output: 0.3 } }
      ]
    }
    const upstream: ModelUpstream = { price: { input: 5, output: 15 }, endpoints: epList }
    const connPinned = resolveModel("deepseek/deepseek-v3", upstream, {}, {}, { routing: { only: ["together"] } })
    assert.deepEqual(connPinned.price, { input: 0.2, output: 0.6 })
    assert.strictEqual(connPinned.priceSource?.state, "pinned")
    assert.deepEqual(modelPrice({ upstream, overrides: {} }, { only: ["together"] }), { input: 0.2, output: 0.6 })

    // Model opts out of connection allowlist -> back to headline price.
    const modelCleared = resolveModel(
      "deepseek/deepseek-v3",
      upstream,
      { settings: { routing: { only: null } } },
      {},
      { routing: { only: ["together"] } }
    )
    assert.deepEqual(modelCleared.price, { input: 5, output: 15 })
    assert.isNull(modelCleared.priceSource)
    assert.isUndefined(modelCleared.settings.routing)
  })
})

describe("OpenRouter helpers and deep providerChanges diffing", () => {
  it("recognizes OpenRouter Chat, Responses, and custom openrouter.ai targets", () => {
    assert.isTrue(isOpenRouterTarget({ kind: "openrouter" }))
    assert.isTrue(isOpenRouterTarget({ kind: "openrouter-responses" }))
    assert.isTrue(isOpenRouterTarget({ provider: "openrouter", kind: "openai-responses" }))
    assert.isTrue(isOpenRouterTarget({ kind: "openai-responses", baseUrl: "https://openrouter.ai/api/v1" }))
    assert.isFalse(isOpenRouterTarget({ kind: "openai-responses", baseUrl: "https://api.openai.com/v1" }))
  })

  it("normalizes SillyTavern OpenRouter provider display names to slugs", () => {
    assert.strictEqual(normalizeStOpenRouterProvider("Amazon Bedrock"), "amazon-bedrock")
    assert.strictEqual(normalizeStOpenRouterProvider("Google Vertex"), "google-vertex")
    assert.strictEqual(normalizeStOpenRouterProvider("DeepInfra"), "deepinfra")
    assert.strictEqual(normalizeStOpenRouterProvider("NovitaAI"), "novita")
    assert.strictEqual(normalizeStOpenRouterProvider("deepinfra/fp8"), "deepinfra/fp8")
  })

  it("diffs nested ProviderSettings.routing with deep equality in providerChanges", () => {
    const openrouter = builtinProviders.find((p) => p.id === "openrouter")!
    assert.lengthOf(openrouter.apis, 1)
    assert.strictEqual(openrouter.apis[0]!.id, "openrouter")
    const changes = providerChanges(openrouter, {
      ...openrouter.defaults,
      routing: { zdr: true, ignore: ["chutes"], max_price: { prompt: 2 } }
    })
    assert.deepEqual(changes, { routing: { zdr: true, ignore: ["chutes"], max_price: { prompt: 2 } } })
    assert.isTrue(hasModelRoutingOverride({ zdr: false }))
    assert.isFalse(hasModelRoutingOverride({ ignoreMode: "extend" }))
    assert.strictEqual(
      summarizeRouting(mergeOpenRouterRouting({ zdr: true, sort: "price" }, undefined)),
      "ZDR · Sort: price"
    )
  })

  it("ships a non-empty deduplicated built-in OpenRouter provider catalog", () => {
    assert.isAbove(OPENROUTER_BUILTIN_PROVIDERS.length, 50)
    const slugs = new Set(OPENROUTER_BUILTIN_PROVIDERS.map((entry) => entry.slug.toLowerCase()))
    assert.strictEqual(slugs.size, OPENROUTER_BUILTIN_PROVIDERS.length)
    for (const expected of ["amazon-bedrock", "anthropic", "deepinfra", "google-vertex", "together"]) {
      assert.isTrue(slugs.has(expected), `expected ${expected} in built-in catalog`)
    }
  })
})
