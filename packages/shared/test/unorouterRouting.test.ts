import { assert, describe, it } from "@effect/vitest"
import { emptyPassiveStats, type RouteGuardEntry } from "../src/routeGuard.ts"
import {
  computeUnoRouterGroupPrice,
  discountPercent,
  evaluateUnoRouterGroups,
  isUnoRouterTarget,
  mergeUnoRouterRouting,
  unoRouterApiOrigin,
  unoRouterBuiltInBlocks,
  type UnoRouterRouting,
  unoRouterCatalogName,
  unoRouterSupplierKey,
  type UnoRouterGroupInfo
} from "../src/unorouterRouting.ts"

const NOW = 1_750_000_000_000

const makeGroup = (overrides: Partial<UnoRouterGroupInfo> = {}): UnoRouterGroupInfo => ({
  group: "vertex-global",
  supplierKey: "vertex",
  ratio: 0.5,
  price: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875, cacheWriteLong: 3.0 },
  discountPct: 50,
  inAutoChain: true,
  providerMeta: { seatCountry: "US", prompts: "Not logged" },
  ...overrides
})

describe("UnoRouter pricing & helpers", () => {
  it("computes per-1M group prices from model_ratio, group_ratio, completion_ratio, and cache_ratio", () => {
    const price = computeUnoRouterGroupPrice({
      modelRatio: 1.5,
      groupRatio: 0.5,
      completionRatio: 5,
      cacheRatio: 0.1
    })
    assert.strictEqual(price.input, 1.5)
    assert.strictEqual(price.output, 7.5)
    assert.strictEqual(price.cacheRead, 0.15)
    assert.strictEqual(price.cacheWrite, 1.875)
    assert.strictEqual(price.cacheWriteLong, 3.0)
    assert.strictEqual(discountPercent(1.5, 3.0), 50)
  })

  it("normalizes origins, [1m] catalog aliases, supplier keys, and target detection", () => {
    assert.strictEqual(unoRouterApiOrigin("https://api.unorouter.com/v1"), "https://api.unorouter.com")
    assert.strictEqual(unoRouterCatalogName("claude-opus-4-6[1m]"), "claude-opus-4-6")
    assert.strictEqual(unoRouterSupplierKey("a7-supplier-id-883-6915-glm-5.4", "glm-5.4"), "a7-supplier-id-883-6915")
    assert.isTrue(isUnoRouterTarget({ provider: "unorouter" }))
    assert.isTrue(isUnoRouterTarget({ kind: "unorouter-anthropic" }))
    assert.isTrue(isUnoRouterTarget({ baseUrl: "https://api.unorouter.com/v1" }))
    assert.isFalse(isUnoRouterTarget({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" }))
  })
})

describe("UnoRouter routing merge & evaluation", () => {
  it("defaults minDiscountPct to 0 (off) and merges extend vs replace blocklists", () => {
    const extended = mergeUnoRouterRouting(
      { ignore: ["zenith"], minDiscountPct: 25 },
      { ignore: ["bad-group"], ignoreMode: "extend" }
    )
    assert.deepEqual(extended.effective.ignore, ["zenith", "bad-group"])
    assert.strictEqual(extended.effective.minDiscountPct, 25)

    const replaced = mergeUnoRouterRouting({ ignore: ["zenith"] }, { ignore: ["only-this"], ignoreMode: "replace" })
    assert.deepEqual(replaced.effective.ignore, ["only-this"])

    const defaults = mergeUnoRouterRouting(undefined, undefined)
    assert.strictEqual(defaults.effective.routingMode, "managed")
    assert.strictEqual(defaults.effective.protection, "passive_obedience")
    assert.strictEqual(defaults.effective.minDiscountPct, 0)
  })

  it("ranks cheapest vetted group first, quarantines hard-bad verdicts, and respects spread", () => {
    const gCheapBad = makeGroup({
      group: "bad-cheap",
      supplierKey: "bad",
      ratio: 0.2,
      price: { input: 0.6, output: 3.0, cacheRead: 0.06, cacheWrite: 0.75, cacheWriteLong: 1.2 },
      discountPct: 80
    })
    const gGood = makeGroup({
      group: "vertex-global",
      supplierKey: "vertex",
      ratio: 0.5,
      price: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875, cacheWriteLong: 3.0 },
      discountPct: 50
    })
    const gExpensive = makeGroup({
      group: "official-full",
      supplierKey: "official",
      ratio: 1.17,
      price: { input: 3.5, output: 17.5, cacheRead: 0.35, cacheWrite: 4.375, cacheWriteLong: 7.0 },
      discountPct: -17
    })

    const badGuard: RouteGuardEntry = {
      modelKey: "claude-sonnet-4-6",
      routeId: "bad-cheap",
      supplierKey: "bad",
      verdict: "fake_cache",
      reason: "confirmed fake cache",
      obedience: null,
      cacheProbe: null,
      passive: emptyPassiveStats(),
      updatedAt: NOW
    }
    const goodGuard: RouteGuardEntry = {
      modelKey: "claude-sonnet-4-6",
      routeId: "vertex-global",
      supplierKey: "vertex",
      verdict: "good",
      reason: "verified",
      obedience: null,
      cacheProbe: null,
      passive: emptyPassiveStats(),
      updatedAt: NOW
    }

    const res = evaluateUnoRouterGroups({
      modelKey: "example",
      groups: [gCheapBad, gGood, gExpensive],
      routing: mergeUnoRouterRouting({ maxPriceFactor: 2.0 }, undefined).effective,
      guards: new Map([
        ["bad-cheap", badGuard],
        ["vertex-global", goodGuard]
      ]),
      now: NOW
    })

    assert.strictEqual(res.serving?.info.group, "vertex-global")
    assert.deepEqual(
      res.orderedCandidates.map((c) => c.info.group),
      ["vertex-global"]
    )
  })

  it("demotes elevated-refusal groups softly without banning them", () => {
    const gA = makeGroup({
      group: "alpha",
      supplierKey: "alpha",
      price: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875, cacheWriteLong: 3.0 }
    })
    const gB = makeGroup({
      group: "beta",
      supplierKey: "beta",
      price: { input: 1.6, output: 8.0, cacheRead: 0.16, cacheWrite: 2.0, cacheWriteLong: 3.2 }
    })
    const refusalGuard: RouteGuardEntry = {
      modelKey: "claude-sonnet-4-6",
      routeId: "alpha",
      supplierKey: "alpha",
      verdict: "good",
      reason: null,
      obedience: null,
      cacheProbe: null,
      passive: { ...emptyPassiveStats(), totalRequests: 5, hardRefusals: 2, differentialRefusals: 2 },
      updatedAt: NOW
    }
    const cleanGuard: RouteGuardEntry = {
      modelKey: "claude-sonnet-4-6",
      routeId: "beta",
      supplierKey: "beta",
      verdict: "good",
      reason: null,
      obedience: null,
      cacheProbe: null,
      passive: { ...emptyPassiveStats(), totalRequests: 5 },
      updatedAt: NOW
    }
    const res = evaluateUnoRouterGroups({
      modelKey: "example",
      groups: [gA, gB],
      routing: mergeUnoRouterRouting(undefined, undefined).effective,
      guards: new Map([
        ["alpha", refusalGuard],
        ["beta", cleanGuard]
      ]),
      now: NOW
    })
    assert.deepEqual(
      res.orderedCandidates.map((c) => c.info.group),
      ["beta", "alpha"]
    )
  })

  it("respects excludeGroups for same-model refusal rotation and Regenerate elsewhere", () => {
    const gA = makeGroup({
      group: "alpha",
      supplierKey: "alpha",
      price: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875, cacheWriteLong: 3.0 }
    })
    const gB = makeGroup({
      group: "beta",
      supplierKey: "beta",
      price: { input: 1.7, output: 8.5, cacheRead: 0.17, cacheWrite: 2.125, cacheWriteLong: 3.4 }
    })
    const res = evaluateUnoRouterGroups({
      modelKey: "example",
      groups: [gA, gB],
      routing: mergeUnoRouterRouting(undefined, undefined).effective,
      guards: new Map(),
      excludeGroups: new Set(["alpha"]),
      now: NOW
    })
    assert.deepEqual(
      res.orderedCandidates.map((c) => c.info.group),
      ["beta"]
    )
  })
})

describe("UnoRouter built-in blocklist", () => {
  const modelKey = "uno.gemini-4-neon[1m]"
  const group = "a7-supplier-id-2687-7904-gemini-4-neon"
  const supplierKey = "a7-supplier-id-2687-7904"
  const input = {
    modelKey,
    groups: [makeGroup({ group, supplierKey, ratio: 0.1 }), makeGroup()],
    stickyGroup: group,
    guards: new Map<string, RouteGuardEntry>(),
    now: NOW
  }
  const evaluate = (settings: UnoRouterRouting = {}) =>
    evaluateUnoRouterGroups({ ...input, routing: mergeUnoRouterRouting(settings, undefined).effective })
  it("applies only the exact listed model/group pairs, before pricing, stickiness, pins and failover", () => {
    assert.strictEqual(new Set(unoRouterBuiltInBlocks.map((r) => r.group)).size, 22)
    assert.isTrue(
      unoRouterBuiltInBlocks.some((r) => r.supplier === "a7-supplier-id-1997-7334" && r.model === "gemini-4-neon")
    )
    for (const unblocked of ["Gemini-pol-3", "key-pol"]) {
      assert.isFalse(unoRouterBuiltInBlocks.some((r) => r.supplier === unblocked && r.model === "gemini-4-neon"))
    }
    const neonRules = unoRouterBuiltInBlocks.filter((r) => r.model === "gemini-4-neon")
    assert.strictEqual(neonRules.length, 14)
    const routing = mergeUnoRouterRouting(
      { protection: "off", ignore: ["vertex-global"] },
      { ignoreMode: "replace" }
    ).effective
    const result = evaluateUnoRouterGroups({
      ...input,
      routing,
      groups: [...neonRules.map((r) => makeGroup({ group: r.group, supplierKey: r.supplier, ratio: 0.1 })), makeGroup()]
    })
    assert.deepEqual(
      result.orderedCandidates.map((r) => r.info.group),
      ["vertex-global"]
    )
    assert.isEmpty(result.issues)
    assert.isEmpty(routing.ignore)
    assert.strictEqual(evaluate({ only: [group] }).serving, null)
    assert.isTrue(evaluate({ order: [group] }).issues.some((i) => i.text.includes("preferred")))
    for (const changes of [
      { modelKey: "gemini-4-argon" },
      { groups: [makeGroup({ group: group + "-other", supplierKey })] }
    ]) {
      assert.isNull(evaluateUnoRouterGroups({ ...input, ...changes, routing }).groups[0]!.builtInStatus)
    }

    // Claude 5.x built-in blocks match exact hyphenated/dotted catalog group IDs and respect connection exceptions
    assert.strictEqual(unoRouterSupplierKey("claude-fish-claude-opus-5-6", "claude-opus-5.6"), "claude-fish")
    const claudeOpusEval = evaluateUnoRouterGroups({
      modelKey: "claude-opus-5.6[1m]",
      groups: [
        makeGroup({ group: "claude-fish-claude-opus-5-6", supplierKey: "claude-fish", ratio: 0.5 }),
        makeGroup({ group: "claudemax-fish-claude-opus-5-6", supplierKey: "claudemax-fish", ratio: 0.8 }),
        makeGroup({ group: "CC-pol-claude-opus-5-6", supplierKey: "CC-pol", ratio: 0.63 })
      ],
      routing: mergeUnoRouterRouting(undefined, undefined).effective,
      guards: new Map(),
      now: NOW
    })
    assert.deepEqual(
      claudeOpusEval.orderedCandidates.map((r) => r.info.group),
      ["CC-pol-claude-opus-5-6"]
    )
    const opusStatus = (g: string) => claudeOpusEval.groups.find((r) => r.info.group === g)?.builtInStatus
    assert.strictEqual(opusStatus("claude-fish-claude-opus-5-6"), "blocked")
    assert.strictEqual(opusStatus("claudemax-fish-claude-opus-5-6"), "blocked")
    assert.isNull(opusStatus("CC-pol-claude-opus-5-6"))
    // Connection-level exception on claude-fish unblocks both claude-opus-5.6 and claude-sonnet-5-6
    const connExc = mergeUnoRouterRouting({ builtInExceptions: ["claude-fish"] }, undefined).effective
    const sonnetEval = evaluateUnoRouterGroups({
      modelKey: "claude-sonnet-5-6",
      groups: [
        makeGroup({ group: "claude-fish-claude-sonnet-5-6", supplierKey: "claude-fish", ratio: 0.5 }),
        makeGroup({ group: "default-fish-claude-sonnet-5-6", supplierKey: "default-fish", ratio: 0.99 })
      ],
      routing: connExc,
      guards: new Map(),
      now: NOW
    })
    assert.strictEqual(
      sonnetEval.groups.find((r) => r.info.group === "claude-fish-claude-sonnet-5-6")?.builtInStatus,
      "connection"
    )
    assert.strictEqual(
      sonnetEval.groups.find((r) => r.info.group === "default-fish-claude-sonnet-5-6")?.builtInStatus,
      "blocked"
    )
  })
  it("preserves user rules and quarantine when exceptions lift the default", () => {
    assert.strictEqual(evaluate().groups[0]!.builtInStatus, "blocked")
    assert.strictEqual(evaluate({ builtInExceptions: [group] }).serving?.builtInStatus, "model")
    assert.strictEqual(evaluate({ builtInExceptions: [supplierKey] }).serving?.builtInStatus, "connection")
    assert.strictEqual(evaluate({ disableBuiltInBlocks: true }).serving?.builtInStatus, "disabled")
    assert.strictEqual(evaluate({ routingMode: "auto" }).serving?.builtInStatus, "auto")
    assert.isFalse(evaluate({ builtInExceptions: [group], ignore: [supplierKey] }).groups[0]!.eligible)
    const guard: RouteGuardEntry = {
      modelKey,
      routeId: group,
      supplierKey,
      verdict: "ignores_system",
      reason: null,
      obedience: null,
      cacheProbe: null,
      passive: emptyPassiveStats(),
      updatedAt: NOW
    }
    const result = evaluateUnoRouterGroups({
      ...input,
      guards: new Map([[group, guard]]),
      routing: mergeUnoRouterRouting({ builtInExceptions: [group] }, undefined).effective
    })
    assert.deepEqual(result.groups[0]!.reasons, ["Quarantined: ignores system prompt"])
  })
})
