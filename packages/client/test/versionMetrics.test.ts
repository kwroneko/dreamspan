import { encodeScopedExcludeRoute, excludeRoutesForTarget, type VersionId } from "@dreamspan/shared/chat.ts"
import { versionMetricsOf, type RequestFigures } from "@dreamspan/shared/inspectorApi.ts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_DISPLAY_PREFS } from "@dreamspan/shared/chatApi.ts"

vi.mock("../src/ui/viewPrefs.ts", () => ({ useViewPrefs: () => ({ prefs: DEFAULT_DISPLAY_PREFS }) }))
import { messageDetails } from "../src/features/chat/messageDetails.tsx"
import {
  metricsDetails,
  metricsSummary,
  costDetails,
  formatCost,
  formatRate,
  formatRefusalRetriesShort,
  recordedFigures,
  refusalRetriesDetails,
  registerVersionMetrics,
  shortCost
} from "../src/features/chat/versionMetrics.tsx"
import { reasoningLengthLabel } from "../src/features/chat/Reasoning.tsx"
import { summarizeUsage } from "../src/features/chat/ContextPage.tsx"

const id = "01900000-0000-7000-8000-000000000001" as VersionId
const request = (overrides: Partial<RequestFigures> = {}): RequestFigures => ({
  status: "complete",
  startedAt: 0,
  firstTokenAt: 800,
  endedAt: 12_300,
  output: 345,
  reasoning: null,
  usageSource: "reported",
  inputUncached: null,
  cacheRead: null,
  cacheWrite: null,
  cacheWriteLong: null,
  cost: null,
  reportedCost: null,
  ...overrides
})
const details = (metrics: ReturnType<typeof versionMetricsOf>, reasoning = false) =>
  Object.fromEntries(metricsDetails(metrics, reasoning))

describe("version metrics display", () => {
  let dispose: Array<() => void> = []
  afterEach(() => {
    for (const close of dispose) close()
    dispose = []
  })

  it("registers the cost in the header and two details under the portrait, all replaceable", () => {
    dispose = registerVersionMetrics()
    expect([...messageDetails.snapshot().entries].map((entry) => [entry.id, entry.place])).toEqual([
      ["message.cost", "header"],
      ["message.timer", "portrait"],
      ["message.tokens", "portrait"]
    ])
  })

  it("shows what SillyTavern recorded for an imported version, as ST writes it", () => {
    const figures = recordedFigures({ startedAt: 0, finishedAt: 12_400, tokens: 384, firstTokenMs: 900 })
    expect([figures.time, figures.tokens, figures.summary]).toEqual(["12.4s", "384t", "12.4 s · 384 tokens"])
    expect(Object.fromEntries(figures.rows)).toMatchObject({
      "Generation time": "12.4 s",
      "Time to first token": "0.9 s",
      Speed: "31.0 tokens/s"
    })
    // A user's message: only ST's count; no time is made up.
    const counted = recordedFigures({ tokens: 4 })
    expect([counted.time, counted.tokens]).toEqual([null, "4t"])
  })

  it("shows elapsed seconds and output tokens, details in the tooltip", () => {
    const metrics = versionMetricsOf(id, [request({ reasoning: 120 })])
    expect(metricsSummary(metrics)).toBe("12.3 s · 345 tokens")
    // An older request: one first token, reasoning text on the swipe.
    expect(details(metrics, true)).toEqual({
      "Generation time": "12.3 s",
      "Time to first token": "0.8 s",
      "Output tokens": "345 (120 reasoning, 225 reply)",
      Reasoning: "120 tokens, shown above the reply",
      Speed: "30.0 tokens/s",
      Cost: "unknown (no price for this model)",
      "Input tokens": "unknown"
    })
  })

  it("times streamed reasoning and the reply apart, speed over the streaming only", () => {
    const shown = versionMetricsOf(id, [
      request({ reasoning: 512, output: 778, firstTokenAt: 1_200, firstReasoningAt: 1_200, firstReplyAt: 9_400 })
    ])
    expect(details(shown, true)).toEqual({
      "Generation time": "12.3 s",
      "Time to first reasoning token": "1.2 s",
      "Time to first reply token": "9.4 s",
      "Reasoning time": "8.2 s",
      "Output tokens": "778 (512 reasoning, 266 reply)",
      Reasoning: "512 tokens, shown above the reply",
      Speed: "70.1 tokens/s",
      Cost: "unknown (no price for this model)",
      "Input tokens": "unknown"
    })
  })

  it("says when the provider kept the reasoning back, and counts only the reply's speed", () => {
    const hidden = versionMetricsOf(id, [
      request({ reasoning: 512, output: 778, firstTokenAt: 9_800, firstReasoningAt: null, firstReplyAt: 9_800 })
    ])
    expect(details(hidden, false)).toMatchObject({
      "Time to first token": "9.8 s",
      "Output tokens": "778 (512 reasoning, 266 reply)",
      Reasoning: "512 tokens, not returned by the provider",
      Speed: "106.4 tokens/s (reply only)"
    })
    // An older request with no times: the swipe's missing text says it wasn't streamed.
    expect(details(versionMetricsOf(id, [request({ reasoning: 100 })]), false).Speed).toBe("21.3 tokens/s (reply only)")
  })

  it("marks the app's reasoning estimate, and says none or unknown", () => {
    const estimated = versionMetricsOf(id, [request({ reasoning: 120, reasoningEstimated: true })])
    expect(details(estimated, true)).toMatchObject({
      "Output tokens": "345 (~120 reasoning, ~225 reply)",
      Reasoning: "~120 tokens, shown above the reply"
    })
    const none = versionMetricsOf(id, [request({ reasoning: 0, firstReasoningAt: null, firstReplyAt: 800 })])
    expect(details(none, false)).toMatchObject({ "Output tokens": "345", Reasoning: "none" })
    const unknown = versionMetricsOf(id, [request()])
    expect(details(unknown, false)).toMatchObject({
      "Output tokens": "345, reasoning count unknown",
      Reasoning: "none returned, count unknown"
    })
  })

  it("labels estimates and unknowns instead of showing zero", () => {
    const estimated = versionMetricsOf(id, [request({ usageSource: "estimated" })])
    expect(metricsSummary(estimated)).toBe("12.3 s · ~345 tokens")
    expect(details(estimated)["Output tokens"]).toContain("estimated")
    const unknown = versionMetricsOf(id, [request({ output: null, usageSource: "none", firstTokenAt: null })])
    expect(metricsSummary(unknown)).toBe("12.3 s · tokens unknown")
    expect(details(unknown, true)).toMatchObject({
      "Time to first token": "unknown",
      Speed: "unknown",
      Reasoning: "shown above the reply, count unknown"
    })
  })

  it("sums a continuation with the reply it continued, the last request apart", () => {
    const metrics = versionMetricsOf(id, [
      request(),
      request({ startedAt: 20_000, firstTokenAt: 20_500, endedAt: 24_000, output: 100 })
    ])
    expect(metricsSummary(metrics)).toBe("16.3 s · 445 tokens")
    expect(details(metrics)).toMatchObject({
      "Time to first token": "0.5 s (last request)",
      Requests: "2 (includes original generation, retries and continuations)",
      "Last request": "4.0 s, 100 tokens"
    })
    const partly = versionMetricsOf(id, [request(), request({ output: null, usageSource: "none" })])
    expect(metricsSummary(partly)).toBe("24.6 s · 345+ tokens")
  })
  it("labels a partial estimate and an estimated last request, and keeps unknown speed unknown", () => {
    const metrics = versionMetricsOf(id, [
      request({ output: null, firstTokenAt: null, usageSource: "none" }),
      request({ usageSource: "estimated" })
    ])
    expect(details(metrics)["Output tokens"]).toContain("estimated")
    expect(details(metrics)["Last request"]).toContain("estimated")
    expect(details(metrics).Speed).toBe("unknown")
    expect(details(versionMetricsOf(id, [request({ output: null, usageSource: "none" })]))["Output tokens"]).toMatch(
      /^unknown/
    )
  })
  it("does not show zero tokens while a finished version's ledger is still closing", () => {
    const pending = versionMetricsOf(id, [
      request({ status: "running", endedAt: null, output: null, usageSource: "none" })
    ])
    expect(metricsSummary(pending)).toBe("time unknown · tokens unknown")
    expect(details(pending)["Output tokens"]).toMatch(/^unknown/)
  })

  it("writes a rate per million tokens with at most four significant digits and no trailing zeros", () => {
    const usd = (amount: number) => formatRate({ amount, currency: "USD" })
    expect([
      usd(0.0000008 * 1e6),
      usd(3),
      usd(0.0315),
      usd(1.0126),
      usd(0.000123),
      usd(15),
      usd(1234.5),
      usd(0),
      usd(1e-9)
    ]).toEqual(["$0.8", "$3", "$0.0315", "$1.013", "$0.000123", "$15", "$1235", "$0", "$0.000000001"])
    expect(formatRate({ amount: 2.5, currency: "EUR" })).toBe("2.5 EUR")
  })

  it("writes a cost short: three decimals, two significant digits under a cent, the currency's label", () => {
    const usd = (amount: number) => formatCost({ amount, currency: "USD" })
    expect([usd(0.0123), usd(0.15), usd(0.0041), usd(0.000047), usd(1.234), usd(0)]).toEqual([
      "$0.012",
      "$0.150",
      "$0.0041",
      "$0.000047",
      "$1.23",
      "$0"
    ])
    expect(formatCost({ amount: 0.0123, currency: "EUR" })).toBe("0.012 EUR")
    // Rounding into the next band takes that band's digits.
    expect([usd(0.00999), usd(0.000999), usd(0.9996), usd(0.0099999), usd(1e-15)]).toEqual([
      "$0.010",
      "$0.0010",
      "$1.00",
      "$0.010",
      "$0"
    ])
  })

  it("marks an estimated cost with ~ and a request without one, or in another currency, with +", () => {
    const priced = (amount: number, formula = "builtin", currency = "USD") => ({ cost: { amount, currency, formula } })
    expect(shortCost(versionMetricsOf(id, [request(priced(0.0123))]))).toBe("$0.012")
    expect(shortCost(versionMetricsOf(id, [request({ ...priced(0.0041), usageSource: "estimated" })]))).toBe("~$0.0041")
    expect(shortCost(versionMetricsOf(id, [request(priced(0.01)), request()]))).toBe("$0.010+")
    expect(shortCost(versionMetricsOf(id, [request(priced(0.01)), request(priced(1, "user:a:1", "EUR"))]))).toBe(
      "$0.010+"
    )
    // No cost at all, or still running: nothing in the header.
    expect(shortCost(versionMetricsOf(id, [request()]))).toBeNull()
    expect(shortCost(versionMetricsOf(id, [request({ status: "running", endedAt: null, ...priced(1) })]))).toBeNull()
  })

  it("lists the cost, how it was priced, the provider's differing charge and the input split", () => {
    const counts = { inputUncached: 200, cacheRead: 1_000, cacheWrite: 300, cacheWriteLong: 100 }
    const rows = Object.fromEntries(
      costDetails(
        versionMetricsOf(id, [
          request({ ...counts, cost: { amount: 0.0123, currency: "USD", formula: "builtin" }, reportedCost: 0.015 })
        ])
      )
    )
    expect(rows).toEqual({
      Cost: "$0.012",
      "Priced by": "the model's price list",
      "Provider charged": "$0.015",
      "Input tokens": "1,500 (200 uncached, 1,000 cache read, 300 cache write, 100 of it long-lived)",
      Cached: "67% of input"
    })
    // The provider's own charge isn't repeated.
    const reported = Object.fromEntries(
      costDetails(
        versionMetricsOf(id, [
          request({ ...counts, cost: { amount: 0.015, currency: "USD", formula: "reported" }, reportedCost: 0.015 })
        ])
      )
    )
    expect(reported["Priced by"]).toBe("the provider's charge")
    expect(reported["Provider charged"]).toBeUndefined()
    // Partial and mixed costs say so.
    const mixed = Object.fromEntries(
      costDetails(
        versionMetricsOf(id, [
          request({ cost: { amount: 0.01, currency: "USD", formula: "builtin" } }),
          request({ cost: { amount: 0.4, currency: "EUR", formula: "user:r:2" } }),
          request()
        ])
      )
    )
    expect(mixed.Cost).toBe("$0.010 + 0.400 EUR; 1 request had none")
    expect(mixed["Priced by"]).toBe("the model's price list, your cost formula")
    expect(mixed.Cached).toBeUndefined()
    // A price endpoint's cost names when its prices were fetched, and the route it was for.
    const fetched = Date.UTC(2026, 10, 16, 18, 0)
    const served = Object.fromEntries(
      costDetails(
        versionMetricsOf(id, [
          request({ cost: { amount: 0.01, currency: "USD", formula: `endpoint:${fetched}:route-b` } })
        ])
      )
    )
    expect(served["Priced by"]).toMatch(/^this server's price list, fetched .+ \(route route-b\)$/)
  })

  it("puts the last request's cost beside its time and tokens", () => {
    const metrics = versionMetricsOf(id, [
      request(),
      request({
        startedAt: 20_000,
        endedAt: 24_000,
        output: 100,
        cost: { amount: 0.002, currency: "USD", formula: "builtin" }
      })
    ])
    expect(details(metrics)["Last request"]).toBe("4.0 s, 100 tokens, $0.0020")
  })

  it("formats refusal-retry cost pill and per-swipe popover breakdown", () => {
    const summary = {
      attempts: 2,
      costs: [{ amount: 0.2, currency: "USD" }],
      costUnknown: 0,
      costEstimated: false,
      breakdown: [
        {
          versionId: "01900000-0000-7000-8000-000000000002" as VersionId,
          swipeNumber: 1,
          model: "Claude Sonnet",
          reason: "refusal",
          costs: [{ amount: 0.12, currency: "USD" }],
          costUnknown: 0,
          detectorCosts: []
        },
        {
          versionId: "01900000-0000-7000-8000-000000000003" as VersionId,
          swipeNumber: 2,
          model: "Claude Sonnet",
          reason: "soft refusal (92%)",
          costs: [{ amount: 0.075, currency: "USD" }],
          costUnknown: 0,
          detectorCosts: [{ amount: 0.005, currency: "USD" }]
        }
      ]
    }
    expect(formatRefusalRetriesShort(summary)).toBe("(+$0.200)")
    const rows = Object.fromEntries(refusalRetriesDetails(summary, [{ amount: 0.01, currency: "USD" }]))
    expect(rows["Swipe 1"]).toBe("Claude Sonnet · refusal · $0.120")
    expect(rows["Swipe 2"]).toBe("Claude Sonnet · soft refusal (92%) · $0.075 + detector $0.0050")
    expect(rows["Refusal retries (2)"]).toBe("$0.200")
    expect(rows["Reply total (final + retries)"]).toBe("$0.210")
  })

  it("shows live word count while streaming, then API tokens for native reasoning and tokenizer tokens for extracted sections", () => {
    const sample = "Mira weighs the ledger against the rain."
    // While streaming, uses live provider-estimated thinking tokens when available, else words without tokenizing.
    expect(reasoningLengthLabel("reasoning", sample, true, { reasoning: 1288, reasoningEstimated: false }, 640)).toBe(
      "~640 tokens"
    )
    expect(reasoningLengthLabel("reasoning", sample, true, { reasoning: 1288, reasoningEstimated: false })).toBe(
      "7 words"
    )
    expect(
      reasoningLengthLabel(
        "sections",
        sample,
        true,
        {
          reasoning: 0,
          reasoningEstimated: false,
          replySectionsTokens: 42
        },
        640
      )
    ).toBe("7 words")
    // Finished native reasoning: exact API tokens (no tilde) or server-estimated tokens (tilde).
    expect(reasoningLengthLabel("reasoning", sample, false, { reasoning: 1288, reasoningEstimated: false })).toBe(
      "1,288 tokens"
    )
    expect(reasoningLengthLabel("reasoning", sample, false, { reasoning: 412, reasoningEstimated: true })).toBe(
      "~412 tokens"
    )
    // Finished in-output extracted reasoning: server tokenizer count.
    expect(
      reasoningLengthLabel("sections", sample, false, {
        reasoning: 0,
        reasoningEstimated: false,
        replySectionsTokens: 380
      })
    ).toBe("~380 tokens")
    // Fallback to words when no metrics are available yet.
    expect(reasoningLengthLabel("reasoning", sample, false, null)).toBe("7 words")
    expect(reasoningLengthLabel("sections", sample, false, { reasoning: 0, reasoningEstimated: false })).toBe("7 words")
  })

  it("groups metrics by model when requests span multiple models (split-model Prep -> Write)", () => {
    const prepReqs = Array.from({ length: 8 }, (_, i) =>
      request({
        connectionId: "conn-openrouter",
        connectionName: "OpenRouter",
        modelKey: "deepseek/deepseek-v4.1-flash",
        startedAt: 1000 + i * 3000,
        firstTokenAt: 1500 + i * 3000,
        endedAt: 3250 + i * 3000,
        inputUncached: 4_000,
        cacheRead: 25_000,
        cacheWrite: 0,
        output: 800,
        cost: { amount: 0.002, currency: "USD", formula: "reported" },
        reportedCost: 0.002
      })
    )
    const writeReq = request({
      connectionId: "conn-uno",
      connectionName: "Unorouter",
      modelKey: "gemini-4-neon",
      startedAt: 30_000,
      firstTokenAt: 40_100,
      endedAt: 102_500,
      inputUncached: 26_796,
      cacheRead: 0,
      cacheWrite: 0,
      output: 16_205,
      cost: { amount: 0.197, currency: "USD", formula: "builtin" },
      reportedCost: null
    })
    const metrics = versionMetricsOf(id, [...prepReqs, writeReq])
    expect(metrics.byModel).toHaveLength(2)
    expect(metrics.byModel![0]!.role).toBe("prep")
    expect(metrics.byModel![1]!.role).toBe("write")
    expect(metrics.byModel![1]!.streamingMs).toBe(62_400)
    const rows = details(metrics)
    expect(rows.Requests).toBe("9 across 2 models")
    expect(rows["deepseek/deepseek-v4.1-flash"]).toBe("8 requests, 18.0 s, 6,400 out, 86% cached, $0.016")
    expect(rows["gemini-4-neon"]).toBe("1 request, 72.5 s, 16,205 out, $0.197")

    // Single-model multi-request runs do not emit byModel.
    const singleModel = versionMetricsOf(id, prepReqs.slice(0, 2))
    expect(singleModel.byModel).toBeUndefined()
    expect(details(singleModel).Requests).toBe("2 (includes original generation, retries and continuations)")

    // Same modelKey across two different connections disambiguates with connectionName.
    const sameKeyDifferentConn = versionMetricsOf(id, [
      request({ connectionId: "conn-a", connectionName: "Alpha", modelKey: "shared-model", output: 100 }),
      request({ connectionId: "conn-b", connectionName: "Beta", modelKey: "shared-model", output: 200 })
    ])
    const disambiguated = details(sameKeyDifferentConn)
    expect(disambiguated["Alpha · shared-model"]).toContain("1 request")
    expect(disambiguated["Beta · shared-model"]).toContain("1 request")
  })

  it("sums inspector Usage attempts into totals and a collapsed summary line", () => {
    const totals = summarizeUsage([
      {
        id: "req-1" as import("@dreamspan/shared/inspectorApi.ts").InspectorUsage["id"],
        status: "complete",
        startedAt: 1000,
        firstTokenAt: 2000,
        endedAt: 3000,
        usageSource: "reported",
        counts: { inputUncached: 10_000, cacheRead: 0, cacheWrite: 0, output: 500 },
        cost: { amount: 0.005, currency: "USD" }
      },
      {
        id: "req-2" as import("@dreamspan/shared/inspectorApi.ts").InspectorUsage["id"],
        status: "complete",
        startedAt: 4000,
        firstTokenAt: 4500,
        endedAt: 5500,
        usageSource: "reported",
        counts: { inputUncached: 2_000, cacheRead: 18_000, cacheWrite: 0, output: 500 },
        cost: { amount: 0.001, currency: "USD" }
      }
    ])
    expect(totals).not.toBeNull()
    expect(totals!.requests).toBe(2)
    expect(totals!.input).toBe(30_000)
    expect(totals!.cacheRead).toBe(18_000)
    expect(totals!.cachePct).toBe(60)
    expect(totals!.output).toBe(1_000)
    expect(totals!.costText).toBe("0.0060 USD")
    expect(totals!.elapsedMs).toBe(3_500)
    expect(totals!.speedText).toBe("500.0/s")
    expect(totals!.summaryLine).toBe("2 requests · 30,000 in (60% cached) · 1,000 out · 0.0060 USD · 3.5 s")
    expect(summarizeUsage([])).toBeNull()
  })

  it("scopes one-off excludeRoutes per (connectionId, modelKey) while preserving plain entries", () => {
    const prepExclusion = encodeScopedExcludeRoute(
      { connectionId: "conn-or", modelKey: "deepseek/deepseek-r1:free" },
      "DeepInfra"
    )
    const writeExclusion = encodeScopedExcludeRoute(
      { connectionId: "conn-uno", modelKey: "gemini-4-neon" },
      "a7-supplier-2051-gemini-4-neon"
    )
    const list = [prepExclusion, writeExclusion, "GlobalFallback"]
    expect(excludeRoutesForTarget(list, "conn-or", "deepseek/deepseek-r1:free")).toEqual([
      "DeepInfra",
      "GlobalFallback"
    ])
    expect(excludeRoutesForTarget(list, "conn-uno", "gemini-4-neon")).toEqual([
      "a7-supplier-2051-gemini-4-neon",
      "GlobalFallback"
    ])
    expect(excludeRoutesForTarget(list, "conn-or", "other-model")).toEqual(["GlobalFallback"])
  })
})
