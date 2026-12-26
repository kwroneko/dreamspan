import { assert, describe, it } from "@effect/vitest"
import {
  buildFullCacheProbePrompt,
  buildSmallObediencePrompt,
  canPromotePassively,
  DEFAULT_OBEDIENCE_TTL_MS,
  effectiveVerdict,
  emptyPassiveStats,
  hasElevatedRefusals,
  isPassivelyNoCache,
  judgeFullCacheProbe,
  judgeObedienceProbeObs,
  judgePassiveBilling,
  judgePassiveColdCache,
  judgePassiveWarmCache,
  judgeVisionProbe,
  routeFollowsSystem,
  type ProbeCallObs,
  type RouteGuardEntry
} from "../src/routeGuard.ts"

const NOW = 1_750_000_000_000

const baseEntry = (overrides: Partial<RouteGuardEntry> = {}): RouteGuardEntry => ({
  modelKey: "claude-sonnet-4-6",
  routeId: "vertex-global",
  supplierKey: "vertex",
  verdict: "unknown",
  reason: null,
  obedience: null,
  cacheProbe: null,
  passive: emptyPassiveStats(),
  updatedAt: NOW,
  ...overrides
})

describe("RouteGuard obedience & effective verdict", () => {
  it("requires 2-strike confirmation before marking routeFollowsSystem as false", () => {
    const firstStrike = baseEntry({
      obedience: {
        obeys: false,
        fails: 1,
        reason: "expected token missing",
        promptTokens: 120,
        probedAt: NOW,
        costUsdMicros: 50
      }
    })
    assert.strictEqual(routeFollowsSystem(firstStrike, NOW, DEFAULT_OBEDIENCE_TTL_MS), null)
    assert.strictEqual(effectiveVerdict(firstStrike, NOW), "unknown")

    const confirmed = baseEntry({
      verdict: "ignores_system",
      obedience: {
        obeys: false,
        fails: 2,
        reason: "still ignoring system",
        promptTokens: 120,
        probedAt: NOW,
        costUsdMicros: 100
      }
    })
    assert.strictEqual(routeFollowsSystem(confirmed, NOW, DEFAULT_OBEDIENCE_TTL_MS), false)
    assert.strictEqual(effectiveVerdict(confirmed, NOW), "ignores_system")
  })

  it("expires obedience checks after TTL", () => {
    const fresh = baseEntry({
      obedience: {
        obeys: true,
        fails: 0,
        reason: "obeyed",
        promptTokens: 120,
        probedAt: NOW - 1000,
        costUsdMicros: 50
      }
    })
    assert.strictEqual(routeFollowsSystem(fresh, NOW, DEFAULT_OBEDIENCE_TTL_MS), true)
    assert.strictEqual(
      routeFollowsSystem(fresh, NOW + DEFAULT_OBEDIENCE_TTL_MS + 10_000, DEFAULT_OBEDIENCE_TTL_MS),
      null
    )
  })
})

describe("RouteGuard passive cache, billing, and refusal judging", () => {
  it("detects fake cache on cold prompts when cacheRead > max(1024, 5% of totalInput)", () => {
    assert.isNull(judgePassiveColdCache({ totalInput: 10_000, cacheRead: 400, seenPrefixTokens: 0 }))
    assert.isNotNull(judgePassiveColdCache({ totalInput: 10_000, cacheRead: 3_000, seenPrefixTokens: 0 }))
    // Does not fire if the prefix was already seen warm
    assert.isNull(judgePassiveColdCache({ totalInput: 10_000, cacheRead: 3_000, seenPrefixTokens: 4_000 }))
  })

  it("judges passive warm cache hits vs misses", () => {
    assert.strictEqual(judgePassiveWarmCache({ warmPrefixTokens: 1_500, cacheRead: 0 }), "skip")
    assert.strictEqual(judgePassiveWarmCache({ warmPrefixTokens: 10_000, cacheRead: 6_000 }), "hit")
    assert.strictEqual(judgePassiveWarmCache({ warmPrefixTokens: 10_000, cacheRead: 500 }), "miss")
  })

  it("judges passive overbilling with tighter bounds on exact tokenizers than approximate", () => {
    // 1.7x inflation: passes approximate (1.85 ceiling), caught by exact (1.55 ceiling)
    assert.isNull(judgePassiveBilling({ billedInput: 8_500, localEstimate: 5_000, exactTokenizer: false })?.anomaly)
    assert.isNotNull(judgePassiveBilling({ billedInput: 8_500, localEstimate: 5_000, exactTokenizer: true })?.anomaly)
    assert.isNull(judgePassiveBilling({ billedInput: 6_500, localEstimate: 5_000, exactTokenizer: true })?.anomaly)
  })

  it("promotes to good after obedience + cold clean + warm hit and demotes to no_cache after 3 misses", () => {
    const obeyed = {
      obeys: true,
      fails: 0,
      reason: "ok",
      promptTokens: 120,
      probedAt: NOW,
      costUsdMicros: 50
    }
    assert.isFalse(
      canPromotePassively(
        baseEntry({ obedience: obeyed, passive: { ...emptyPassiveStats(), coldCleanCount: 1, warmHits: 0 } }),
        NOW
      )
    )
    assert.isTrue(
      canPromotePassively(
        baseEntry({ obedience: obeyed, passive: { ...emptyPassiveStats(), coldCleanCount: 1, warmHits: 1 } }),
        NOW
      )
    )
    assert.isFalse(
      canPromotePassively(
        baseEntry({
          obedience: obeyed,
          passive: {
            ...emptyPassiveStats(),
            coldCleanCount: 1,
            warmHits: 2,
            suspectedReason: "fake_cache",
            suspectedAt: NOW
          }
        }),
        NOW
      )
    )
    assert.isTrue(
      isPassivelyNoCache({ ...emptyPassiveStats(), consecutiveWarmMisses: 3, warmHits: 0, warmExpected: 3 })
    )
    assert.isFalse(
      isPassivelyNoCache({ ...emptyPassiveStats(), consecutiveWarmMisses: 2, warmHits: 0, warmExpected: 2 })
    )
  })

  it("tracks elevated refusals conservatively (never on a single flake)", () => {
    assert.isFalse(hasElevatedRefusals({ ...emptyPassiveStats(), totalRequests: 1, hardRefusals: 1 }))
    assert.isFalse(hasElevatedRefusals({ ...emptyPassiveStats(), totalRequests: 4, hardRefusals: 1 }))
    assert.isTrue(hasElevatedRefusals({ ...emptyPassiveStats(), totalRequests: 5, hardRefusals: 3 }))
    assert.isTrue(hasElevatedRefusals({ ...emptyPassiveStats(), totalRequests: 2, differentialRefusals: 2 }))
  })
})

describe("RouteGuard full cache probe judge & prompt builders", () => {
  it("classifies good, fake_cache, no_cache, extra_tokens, and billing", () => {
    const ok = judgeFullCacheProbe({
      cold: { total: 4000, cached: 0, written: 3800, costUsdMicros: 100, servedGroup: "g1", error: null, reply: "OK" },
      repeats: [
        { total: 4000, cached: 3600, written: 0, costUsdMicros: 20, servedGroup: "g1", error: null, reply: "OK" }
      ],
      requestedGroup: "g1",
      promptChars: 14_000,
      expectedCodeWord: "OK",
      peerTotals: [3950, 4050]
    })
    assert.strictEqual(ok.verdict, "good")

    const fake = judgeFullCacheProbe({
      cold: { total: 4000, cached: 3500, written: 0, costUsdMicros: 50, servedGroup: "g1", error: null, reply: "OK" },
      repeats: [],
      requestedGroup: "g1",
      promptChars: 14_000,
      expectedCodeWord: "OK",
      peerTotals: []
    })
    assert.strictEqual(fake.verdict, "fake_cache")

    const noCache = judgeFullCacheProbe({
      cold: { total: 4000, cached: 0, written: 0, costUsdMicros: 100, servedGroup: "g1", error: null, reply: "OK" },
      repeats: [
        { total: 4000, cached: 0, written: 0, costUsdMicros: 100, servedGroup: "g1", error: null, reply: "OK" }
      ],
      requestedGroup: "g1",
      promptChars: 14_000,
      expectedCodeWord: "OK",
      peerTotals: []
    })
    assert.strictEqual(noCache.verdict, "no_cache")

    const extra = judgeFullCacheProbe({
      cold: { total: 6000, cached: 0, written: 0, costUsdMicros: 150, servedGroup: "g1", error: null, reply: "OK" },
      repeats: [
        { total: 6000, cached: 5400, written: 0, costUsdMicros: 30, servedGroup: "g1", error: null, reply: "OK" }
      ],
      requestedGroup: "g1",
      promptChars: 14_000,
      expectedCodeWord: "OK",
      peerTotals: [4000, 4100]
    })
    assert.strictEqual(extra.verdict, "extra_tokens")

    const billing = judgeFullCacheProbe({
      cold: { total: 12_000, cached: 0, written: 0, costUsdMicros: 300, servedGroup: "g1", error: null, reply: "OK" },
      repeats: [
        { total: 12_000, cached: 10_000, written: 0, costUsdMicros: 40, servedGroup: "g1", error: null, reply: "OK" }
      ],
      requestedGroup: "g1",
      promptChars: 14_000,
      expectedCodeWord: "OK",
      peerTotals: [4000, 4100]
    })
    assert.strictEqual(billing.verdict, "billing")

    // Mixed-channel rotation causing a 37-token prompt shift on an identical repeat is caught as billing
    const mixedChannel = judgeFullCacheProbe({
      cold: { total: 4865, cached: 0, written: 0, costUsdMicros: 100, servedGroup: "g1", error: null, reply: "MARBLE" },
      repeats: [
        { total: 4828, cached: 0, written: 0, costUsdMicros: 100, servedGroup: "g1", error: null, reply: "MARBLE" }
      ],
      requestedGroup: "g1",
      promptChars: 16_000,
      expectedCodeWord: "MARBLE",
      peerTotals: []
    })
    assert.strictEqual(mixedChannel.verdict, "billing")
    assert.include(mixedChannel.reason, "4865 then 4828")
  })

  it("judges obedience probes for tightened injected preambles, stripped prompts, and cold-nonce fake cache", () => {
    const obs = (overrides: Partial<ProbeCallObs>): ProbeCallObs => ({
      total: 245,
      cached: 0,
      written: 0,
      costUsdMicros: 20,
      servedGroup: "g1",
      error: null,
      reply: "PELICAN",
      ...overrides
    })
    assert.isTrue(judgeObedienceProbeObs({ obs: obs({ total: 249 }), expectedCodeWord: "PELICAN" }).obeys)
    const injected = judgeObedienceProbeObs({ obs: obs({ total: 826 }), expectedCodeWord: "PELICAN" })
    assert.isFalse(injected.obeys)
    assert.strictEqual(injected.verdict, "ignores_system")
    const stripped = judgeObedienceProbeObs({ obs: obs({ total: 47 }), expectedCodeWord: "PELICAN" })
    assert.isFalse(stripped.obeys)
    assert.strictEqual(stripped.verdict, "ignores_system")
    const fakeCache = judgeObedienceProbeObs({ obs: obs({ total: 245, cached: 180 }), expectedCodeWord: "PELICAN" })
    assert.isFalse(fakeCache.obeys)
    assert.strictEqual(fakeCache.verdict, "fake_cache")
    const empty = judgeObedienceProbeObs({ obs: obs({ reply: "" }), expectedCodeWord: "PELICAN" })
    assert.isTrue(empty.inconclusive)
  })

  it("judges inline vision probes for dropped images, hidden preambles, broken accounting, and inflated image billing", () => {
    const obs = (overrides: Partial<ProbeCallObs>): ProbeCallObs => ({
      total: 47,
      cached: 0,
      written: 0,
      costUsdMicros: 10,
      servedGroup: "g1",
      error: null,
      reply: "Red",
      ...overrides
    })
    // Genuine Gemini 4 Neon: 47 text -> 1138 with image (+1091)
    const goodNeon = judgeVisionProbe({
      modelKey: "gemini-4-neon",
      textObs: obs({ total: 47, reply: "No image" }),
      imageObs: obs({ total: 1138, reply: "Red" })
    })
    assert.isTrue(goodNeon?.ok)
    assert.strictEqual(goodNeon?.imageDelta, 1091)

    // Genuine low-res / proxy Neon (14 -> 272, +258) passes even alongside +1091 high-res peers
    const lowResNeon = judgeVisionProbe({
      modelKey: "uno.gemini-4-neon[1m]",
      textObs: obs({ total: 14, reply: "No image" }),
      imageObs: obs({ total: 272, reply: "Red" }),
      peerDeltas: [1091, 1091]
    })
    assert.isTrue(lowResNeon?.ok)
    assert.strictEqual(lowResNeon?.imageDelta, 258)

    // Broken / negative image-token delta (e.g. mixed-backend roulette or zero-delta wrapper)
    const zeroDelta = judgeVisionProbe({
      modelKey: "claude-opus-5-5",
      textObs: obs({ total: 13, reply: "No image" }),
      imageObs: obs({ total: 13, reply: "Red" })
    })
    assert.isFalse(zeroDelta?.ok)
    assert.include(zeroDelta?.reason ?? "", "0 image tokens")

    const negDelta = judgeVisionProbe({
      modelKey: "claude-opus-5-5",
      textObs: obs({ total: 24, reply: "No image" }),
      imageObs: obs({ total: 17, reply: "Red" })
    })
    assert.isFalse(negDelta?.ok)
    assert.include(negDelta?.reason ?? "", "-7 image tokens")

    // Grossly inflated image billing (e.g. +2824 or +16833 tokens for a 64x64 PNG)
    const inflated = judgeVisionProbe({
      modelKey: "claude-opus-5-6",
      textObs: obs({ total: 42, reply: "No image" }),
      imageObs: obs({ total: 2866, reply: "Red" })
    })
    assert.isFalse(inflated?.ok)
    assert.include(inflated?.reason ?? "", "inflated image billing")

    // Dropped or misread vision ("No image was attached" / "White")
    const dropped = judgeVisionProbe({
      modelKey: "claude-sonnet-5-6",
      textObs: obs({ total: 24, reply: "No image" }),
      imageObs: obs({ total: 36, reply: "White" })
    })
    assert.isFalse(dropped?.ok)
    assert.include(dropped?.reason ?? "", "expected RED")

    // Injected preamble on bare 12-word user prompt
    const preamble = judgeVisionProbe({
      modelKey: "claude-sonnet-5-6",
      textObs: obs({ total: 826, reply: "No image" }),
      imageObs: obs({ total: 1946, reply: "Red" })
    })
    assert.isFalse(preamble?.ok)
    assert.include(preamble?.reason ?? "", "injected preamble")

    // Peer-relative upward image overbilling (e.g. +250 where peer Claude groups bill ~12)
    const peerOverbill = judgeVisionProbe({
      modelKey: "claude-sonnet-5-6",
      textObs: obs({ total: 24, reply: "No image" }),
      imageObs: obs({ total: 274, reply: "Red" }),
      peerDeltas: [12, 12]
    })
    assert.isFalse(peerOverbill?.ok)
    assert.include(peerOverbill?.reason ?? "", "peer groups")

    // Transient error is inconclusive (never quarantines)
    assert.isNull(
      judgeVisionProbe({
        modelKey: "gemini-4-neon",
        textObs: obs({ total: 47 }),
        imageObs: obs({ error: "HTTP 503", reply: null })
      })
    )
  })

  it("builds deterministic non-empty obedience and cache probe prompts", () => {
    const small = buildSmallObediencePrompt("abc12345")
    assert.include(small.system, small.codeWord)
    const full = buildFullCacheProbePrompt("nonce-xyz", 450)
    assert.isAbove(full.chars, 20_000)
    assert.include(full.system, "nonce-xyz")
  })
})
