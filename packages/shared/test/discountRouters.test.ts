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
