import { Link } from "@tanstack/react-router"
import { runStages } from "./runStages.ts"
// A reply's generation time and tokens under its portrait, as ST shows them ("12.4s",
// "384t"; parity finding 5, msgmeta): two message details (messageDetails.tsx). For a reply
// generated here, elapsed seconds and output tokens summed over the requests behind its text
// (retries, and the versions it continued), from the usage ledger (`GetVersionMetrics`); for
// an imported one, what SillyTavern recorded (`Version.recorded`: its own token count of the
// text and reasoning). Each one's tooltip, and the panel a click opens, give time to first
// token, reasoning time, tokens per second and the last request apart. Unknown figures say so;
// one not recorded at all isn't shown. In the header, after the time, what the reply cost
// (msgcost1, the ledger's cost; none for an import or a user's turn), opening the same panel.
import { encodeScopedExcludeRoute, type RecordedGeneration, type Version } from "@dreamspan/shared/chat.ts"
import { sectionsDisplay } from "@dreamspan/shared/replySections.ts"
import type {
  CostAmount,
  ModelMetricsGroup,
  RefusalRetryCostSummary,
  VersionMetrics
} from "@dreamspan/shared/inspectorApi.ts"
import { isInferHubTarget } from "@dreamspan/shared/inferhubRouting.ts"
import { isOpenRouterTarget } from "@dreamspan/shared/openrouterRouting.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { isUnoRouterTarget } from "@dreamspan/shared/unorouterRouting.ts"
import { useEffect, useState, useSyncExternalStore } from "react"
import { Button } from "../../ui/Button.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { showToast } from "../../ui/Toast.tsx"
import {
  BlockProviderDialog,
  type BlockProviderTarget,
  RegenerateElsewhereDialog,
  servedRouteLabel,
  servedTargetsOf
} from "./BlockProviderDialog.tsx"
import { formatFullTime, type MessageDetailProps, messageDetails } from "./messageDetails.tsx"
import { MetricsLoader } from "./metricsLoader.ts"
import type { ChatSession, Outcome } from "./session.ts"

const loaders = new WeakMap<ChatSession, MetricsLoader>()
const loaderOf = (session: ChatSession) => {
  let loader = loaders.get(session)
  if (!loader) loaders.set(session, (loader = new MetricsLoader(session)))
  return loader
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
const count = (n: number) => n.toLocaleString()

/** The header's short form: "12.3 s · 340 tokens". */
export const metricsSummary = (m: VersionMetrics) => {
  const time = m.elapsedMs === null ? "time unknown" : seconds(m.elapsedMs)
  const ended = m.requests - (m.running ? 1 : 0)
  const tokens =
    ended === 0 || m.outputUnknown === ended
      ? "tokens unknown"
      : `${m.estimated ? "~" : ""}${count(m.output)}${m.outputUnknown > 0 ? "+" : ""} tokens`
  return `${time} · ${tokens}`
}

/**
 * An amount as the header shows it: "$0.012" ("$1.23" from a dollar up), with two significant
 * digits under a cent ("$0.0041"); another currency's label after the number ("0.012 EUR").
 */
export const formatCost = ({ amount, currency }: CostAmount) => {
  const digitsOf = (a: number) =>
    a <= 0 ? 0 : a >= 1 ? 2 : a >= 0.01 ? 3 : Math.min(12, 1 - Math.floor(Math.log10(a)))
  // Rounding can carry it into the next band ($0.00999 is "$0.010", $0.9996 is "$1.00").
  const first = digitsOf(Math.abs(amount))
  const digits = digitsOf(Number(Math.abs(amount).toFixed(first)))
  const n = (Math.abs(amount) < 10 ** -digits / 2 ? 0 : amount).toFixed(digits)
  return currency === "USD" ? `$${n}` : `${n} ${currency}`
}

/**
 * A rate in dollars (or `currency`) per million tokens, as prices show it: at most four
 * significant digits, no trailing zeros ("$0.8", "$3", "$0.0315", "$1.013", "$0.000123"), so
 * float noise such as 0.7999999999999999 never reaches the screen.
 */
export const formatRate = ({ amount, currency }: CostAmount) => {
  const rounded = Number.isFinite(amount) ? Number(amount.toPrecision(4)) : 0
  const digits = rounded === 0 ? 0 : Math.min(20, Math.max(0, 3 - Math.floor(Math.log10(Math.abs(rounded)))))
  const fixed = rounded.toFixed(digits)
  const n = fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed
  return currency === "USD" ? `$${n}` : `${n} ${currency}`
}

/**
 * The header's cost: "$0.012", "~" first when it was priced from estimated counts, "+" after
 * when some request had no cost or was priced in another currency; null when none had one.
 */
export const shortCost = (m: VersionMetrics) => {
  const first = m.costs[0]
  if (first === undefined) return null
  return `${m.costEstimated ? "~" : ""}${formatCost(first)}${m.costUnknown > 0 || m.costs.length > 1 ? "+" : ""}`
}

const fetchedFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit"
})

/** `endpoint:<fetched at>[:<route>]`: when the server's prices were fetched, and the route they were for. */
const endpointSource = (formula: string) => {
  const [, at, ...route] = formula.split(":")
  const time = Number(at)
  return `this server's price list${Number.isFinite(time) && time > 0 ? `, fetched ${fetchedFormat.format(time)}` : ""}${
    route.length ? ` (route ${route.join(":")})` : ""
  }`
}

const sourceName = (formula: string) =>
  formula === "reported"
    ? "the provider's charge"
    : formula === "builtin"
      ? // Costs recorded before sources were told apart: the catalog or the model list's price.
        "the model's price list"
      : formula.startsWith("builtin:")
        ? "the app's built-in prices"
        : formula === "list" || formula.startsWith("list:")
          ? "the provider's price list"
          : formula.startsWith("endpoint:")
            ? endpointSource(formula)
            : formula.startsWith("user:")
              ? "your cost formula"
              : formula

const requestsText = (n: number) => (n === 1 ? "1 request" : `${n} requests`)

/** The cost rows: the total and how it was priced, the provider's charge when it differs, and the input split. */
export const costDetails = (m: VersionMetrics): ReadonlyArray<[string, string]> => {
  const rows: Array<[string, string]> = []
  const ended = m.requests - (m.running ? 1 : 0)
  if (ended === 0) return rows
  if (m.costs.length === 0) rows.push(["Cost", "unknown (no price for this model)"])
  else {
    rows.push([
      "Cost",
      `${m.costs.map(formatCost).join(" + ")}${m.costEstimated ? " (estimated)" : ""}${
        m.costUnknown > 0 ? `; ${requestsText(m.costUnknown)} had none` : ""
      }`
    ])
    rows.push(["Priced by", m.costSources.map(sourceName).join(", ")])
    if (m.reasoningRates.length > 0 && (m.reasoning ?? 0) > 0)
      rows.push([
        "Reasoning priced at",
        `${m.reasoningRates.map((r) => `${formatRate(r)} per million tokens`).join(", ")} (its own rate, not the output rate)`
      ])
  }
  const usd = m.costs.find((c) => c.currency === "USD")
  const same =
    m.costSources.length === 1 &&
    m.costSources[0] === "reported" &&
    m.costUnknown === 0 &&
    m.reportedRequests === ended &&
    usd !== undefined &&
    m.reportedCost !== null &&
    Math.abs(usd.amount - m.reportedCost) < 1e-9
  if (m.reportedCost !== null && !same)
    rows.push([
      "Provider charged",
      `${formatCost({ amount: m.reportedCost, currency: "USD" })}${
        m.reportedRequests < ended ? ` (${m.reportedRequests} of ${requestsText(ended)})` : ""
      }`
    ])
  const { inputUncached: uncached, cacheRead: read, cacheWrite: write, cacheWriteLong: long } = m
  if (uncached === null || read === null || write === null) rows.push(["Input tokens", "unknown"])
  else {
    const all = m.inputTotal ?? uncached + read + write
    rows.push([
      "Input tokens",
      `${count(all)} (${count(uncached)} uncached, ${count(read)} cache read, ${count(write)} cache write${
        long !== null && long > 0 ? `, ${count(long)} of it long-lived` : ""
      })`
    ])
    rows.push(["Cached", all === 0 ? "none" : `${Math.round((read / all) * 100)}% of input`])
  }
  return rows
}

/**
 * What came of the reasoning: its tokens (the provider's count, "~" when the app counted them),
 * and whether its text came with the reply (`hasReasoning`: the swipe has some) or the provider
 * kept it back. Null when no request ended.
 */
const reasoningRow = (m: VersionMetrics, hasReasoning: boolean): string | null => {
  const ended = m.requests - (m.running ? 1 : 0)
  if (ended === 0) return null
  const where = hasReasoning ? "shown above the reply" : "not returned by the provider"
  if (m.reasoning === null) return hasReasoning ? `${where}, count unknown` : "none returned, count unknown"
  if (m.reasoning === 0) return hasReasoning ? `${where}, counted as 0 tokens` : "none"
  return `${m.reasoningEstimated ? "~" : ""}${count(m.reasoning)} tokens, ${where}`
}

/** The output count with its reasoning and reply apart: "778 (512 reasoning, 266 reply)". */
const outputText = (m: VersionMetrics) => {
  const ended = m.requests - (m.running ? 1 : 0)
  if (ended === 0 || m.outputUnknown === ended) return "unknown (no request reported a count)"
  if (m.outputUnknown > 0)
    return `${count(m.output)} counted${m.estimated ? " (estimated)" : ""}; ${m.outputUnknown === 1 ? "1 request" : `${m.outputUnknown} requests`} reported none`
  const total = `${count(m.output)}${m.estimated ? " (estimated)" : ""}`
  if (m.reasoning === null) return `${total}, reasoning count unknown`
  if (m.reasoning === 0) return total
  const reasoning = Math.min(m.reasoning, m.output)
  const mark = m.reasoningEstimated ? "~" : ""
  return `${total} (${mark}${count(reasoning)} reasoning, ${mark}${count(m.output - reasoning)} reply)`
}

/** The full figures, one per line. */
export const metricsDetails = (m: VersionMetrics, hasReasoning: boolean): ReadonlyArray<[string, string]> => {
  const last = m.last
  const several = m.requests > 1 ? " (last request)" : ""
  const since = (at: number | null | undefined) =>
    at == null ? (m.running ? "waiting" : "none") : seconds(at - last.startedAt)
  const firstToken =
    last.firstTokenAt === null ? (m.running ? "waiting" : "unknown") : seconds(last.firstTokenAt - last.startedAt)
  // Reasoning that streamed before the reply has its own first token; otherwise one first token.
  const timing: Array<[string, string]> =
    last.firstReasoningAt != null
      ? [
          ["Time to first reasoning token", `${since(last.firstReasoningAt)}${several}`],
          ["Time to first reply token", `${since(last.firstReplyAt)}${several}`],
          ...(last.firstReplyAt != null && last.firstReplyAt >= last.firstReasoningAt
            ? [["Reasoning time", seconds(last.firstReplyAt - last.firstReasoningAt)] as [string, string]]
            : [])
        ]
      : [["Time to first token", `${firstToken}${several}`]]
  // Speed over the streaming phase only. Reasoning the provider didn't stream was written in the
  // wait before the first token, so only the reply's tokens count against the streaming time.
  const streamed = m.reasoningStreamed ?? hasReasoning
  const hidden = !streamed && (m.reasoning ?? 0) > 0
  const streamedTokens = hidden ? m.output - Math.min(m.reasoning!, m.output) : m.output
  const rate =
    m.streamingMs !== null && m.streamingMs > 0 && streamedTokens > 0 && m.outputUnknown === 0
      ? `${(streamedTokens / (m.streamingMs / 1000)).toFixed(1)} tokens/s${hidden ? " (reply only)" : ""}${
          m.estimated || (hidden && m.reasoningEstimated) ? " (estimated count)" : ""
        }`
      : "unknown"
  const reasoning = reasoningRow(m, hasReasoning)
  const rows: Array<[string, string]> = [
    ...(last.upstream ? [["Served by", last.upstream] as [string, string]] : []),
    ["Generation time", m.elapsedMs === null ? "unknown" : seconds(m.elapsedMs)],
    ...timing,
    ["Output tokens", outputText(m)],
    ...(reasoning === null ? [] : [["Reasoning", reasoning] as [string, string]]),
    ["Speed", rate],
    ...costDetails(m)
  ]
  if (m.requests > 1) {
    if (m.byModel && m.byModel.length > 1) {
      rows.push(["Requests", `${m.requests} across ${m.byModel.length} models`])
      const keyCounts = new Map<string, number>()
      for (const group of m.byModel) keyCounts.set(group.modelKey, (keyCounts.get(group.modelKey) ?? 0) + 1)
      for (const group of m.byModel) {
        const parts: Array<string> = [requestsText(group.requests)]
        if (group.elapsedMs !== null) parts.push(seconds(group.elapsedMs))
        if (group.output > 0) parts.push(`${count(group.output)} out`)
        if (group.inputTotal !== null && group.inputTotal > 0 && group.cacheRead !== null && group.cacheRead > 0) {
          parts.push(`${Math.round((group.cacheRead / group.inputTotal) * 100)}% cached`)
        }
        if (group.costs.length > 0) parts.push(group.costs.map(formatCost).join(" + "))
        else if (group.costUnknown > 0) parts.push("cost unknown")
        const label =
          (keyCounts.get(group.modelKey) ?? 0) > 1 && group.connectionName
            ? `${group.connectionName} · ${group.modelKey}`
            : group.modelKey
        rows.push([label, parts.join(", ")])
      }
    } else {
      rows.push(["Requests", `${m.requests} (includes original generation, retries and continuations)`])
    }
    rows.push([
      "Last request",
      `${last.endedAt === null ? "running" : seconds(last.endedAt - last.startedAt)}, ${
        last.output === null
          ? "tokens unknown"
          : `${count(last.output)} tokens${last.usageSource === "estimated" ? " (estimated)" : ""}`
      }${last.cost === null ? "" : `, ${formatCost(last.cost)}`}`
    ])
  }
  return rows
}

/** The short forms under the portrait, as ST writes them: "12.4s", "384t". */
const shortTime = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const shortTokens = (n: number, estimated = false, partial = false) =>
  `${estimated ? "~" : ""}${n}${partial ? "+" : ""}t`

/** The short refusal-retry cost pill beside the final swipe's cost: "(+$0.20)", "(+~$0.20+)". */
export const formatRefusalRetriesShort = (summary: RefusalRetryCostSummary): string => {
  const first = summary.costs[0]
  if (first === undefined) {
    return `(+${summary.attempts} ${summary.attempts === 1 ? "retry" : "retries"})`
  }
  return `(+${summary.costEstimated ? "~" : ""}${formatCost(first)}${summary.costUnknown > 0 || summary.costs.length > 1 ? "+" : ""})`
}

/** Combine two currency-keyed cost lists (own final swipe + refusal retries) when currencies align. */
const combinedCosts = (
  own: ReadonlyArray<CostAmount>,
  retries: ReadonlyArray<CostAmount>
): ReadonlyArray<CostAmount> => {
  const totals = new Map<string, number>()
  for (const list of [own, retries]) {
    for (const c of list) totals.set(c.currency, (totals.get(c.currency) ?? 0) + c.amount)
  }
  return [...totals.entries()].map(([currency, amount]) => ({ currency, amount }))
}

/** Per-swipe breakdown rows for the refusal-retry cost hover tooltip and popover. */
export const refusalRetriesDetails = (
  summary: RefusalRetryCostSummary,
  ownCosts: ReadonlyArray<CostAmount>
): ReadonlyArray<readonly [string, string]> => {
  const rows: Array<readonly [string, string]> = []
  for (const item of summary.breakdown) {
    const genStr =
      item.costs.length > 0 ? item.costs.map(formatCost).join(" + ") : item.costUnknown > 0 ? "cost unknown" : "$0"
    const detStr = item.detectorCosts.length > 0 ? ` + detector ${item.detectorCosts.map(formatCost).join(" + ")}` : ""
    rows.push([`Swipe ${item.swipeNumber}`, `${item.model} · ${item.reason} · ${genStr}${detStr}`])
  }
  const retriesTotal =
    summary.costs.length > 0
      ? `${summary.costs.map(formatCost).join(" + ")}${summary.costEstimated ? " (estimated)" : ""}${
          summary.costUnknown > 0 ? `; ${requestsText(summary.costUnknown)} unknown` : ""
        }`
      : "unknown"
  rows.push([`Refusal retries (${summary.attempts})`, retriesTotal])
  if (ownCosts.length > 0 && summary.costs.length > 0) {
    rows.push(["Reply total (final + retries)", combinedCosts(ownCosts, summary.costs).map(formatCost).join(" + ")])
  }
  return rows
}

/** One version's figures as the details show them: the short forms (null: unknown) and the full rows. */
export interface Figures {
  readonly time: string | null
  readonly tokens: string | null
  /** The header's cost ("$0.012"); null for none, and always for an import. */
  readonly cost: string | null
  /** "12.3 s · 340 tokens", the panel trigger's name. */
  readonly summary: string
  readonly rows: ReadonlyArray<readonly [string, string]>
  readonly ownCosts: ReadonlyArray<CostAmount>
  readonly metrics?: VersionMetrics
  readonly byModel?: ReadonlyArray<ModelMetricsGroup>
  readonly refusalRetries?: RefusalRetryCostSummary
  /** Serving multi-provider router metadata (UnoRouter / OpenRouter) for quick retry/block actions. */
  readonly routerTarget?: BlockProviderTarget | null
}

const ownFigures = (m: VersionMetrics, reasoning: boolean): Figures => {
  const ended = m.requests - (m.running ? 1 : 0)
  const counted = ended > 0 && m.outputUnknown < ended
  const last = m.last
  const router =
    last.router ??
    (isUnoRouterTarget({ kind: last.connectionKind })
      ? "unorouter"
      : isInferHubTarget({ kind: last.connectionKind })
        ? "inferhub"
        : isOpenRouterTarget({ kind: last.connectionKind })
          ? "openrouter"
          : null)
  const routerTarget: BlockProviderTarget | null =
    router && last.upstream && last.connectionId && last.modelKey
      ? {
          router,
          connectionId: last.connectionId as ConnectionId,
          connectionName:
            last.connectionName ??
            (router === "unorouter" ? "UnoRouter" : router === "inferhub" ? "InferHub" : "OpenRouter"),
          modelId: (last.modelId as ModelId | null) ?? null,
          modelKey: last.modelKey,
          route: last.upstream
        }
      : null
  return {
    time: m.elapsedMs === null ? null : shortTime(m.elapsedMs),
    tokens: counted ? shortTokens(m.output, m.estimated, m.outputUnknown > 0) : null,
    cost: shortCost(m),
    summary: metricsSummary(m),
    rows: metricsDetails(m, reasoning),
    ownCosts: m.costs,
    metrics: m,
    ...(m.byModel && m.byModel.length > 1 ? { byModel: m.byModel } : {}),
    routerTarget,
    ...(m.refusalRetries ? { refusalRetries: m.refusalRetries } : {})
  }
}

/** What SillyTavern recorded for an imported version, in the same rows (ST's own timer tooltip's). */
export const recordedFigures = (r: RecordedGeneration): Figures => {
  const span = r.startedAt !== undefined && r.finishedAt !== undefined ? r.finishedAt - r.startedAt : null
  const rows: Array<[string, string]> = []
  if (span !== null) {
    rows.push(["Started", formatFullTime(r.startedAt!)])
    rows.push(["Finished", formatFullTime(r.finishedAt!)])
    rows.push(["Generation time", seconds(span)])
  }
  if (r.firstTokenMs !== undefined) rows.push(["Time to first token", seconds(r.firstTokenMs)])
  if (r.reasoningMs !== undefined) rows.push(["Reasoning time", seconds(r.reasoningMs)])
  if (r.tokens !== undefined) {
    rows.push(["Tokens", `${count(r.tokens)} (as imported: the text and its reasoning)`])
    if (span !== null && span > 0) rows.push(["Speed", `${(r.tokens / (span / 1000)).toFixed(1)} tokens/s`])
  }
  rows.push(["Recorded by", "The imported chat"])
  return {
    time: span === null ? null : shortTime(span),
    tokens: r.tokens === undefined ? null : shortTokens(r.tokens),
    cost: null,
    summary: `${span === null ? "time unknown" : seconds(span)} · ${
      r.tokens === undefined ? "tokens unknown" : `${count(r.tokens)} tokens`
    }`,
    rows,
    ownCosts: []
  }
}

const metricsKey = (version: Pick<Version, "status" | "replySections">) =>
  `${version.status}:${sectionsDisplay(version.replySections).length}`

/** Shared batched metrics lookup for one finished model version; null while streaming, loading, or absent. */
export function useVersionMetrics(
  session: ChatSession,
  version: Pick<Version, "id" | "status" | "writer" | "recorded" | "replySections">,
  enabled: boolean
): VersionMetrics | null {
  const loader = loaderOf(session)
  const key = metricsKey(version)
  const active = enabled && version.recorded === undefined && version.writer === "model"
  const metrics = useSyncExternalStore(loader.subscribe, () => (active ? loader.peek(version.id, key) : undefined))
  useEffect(() => {
    if (active) loader.want(version.id, key)
  }, [loader, active, version.id, key])
  return active ? (metrics ?? null) : null
}

/** A version's figures: what its import recorded, else its requests here once it's finished; null for none. */
function useFigures({ entry, session, generating }: MessageDetailProps): Figures | null {
  const { version } = entry
  const metrics = useVersionMetrics(session, version, !generating)
  if (version.recorded !== undefined) return recordedFigures(version.recorded)
  return metrics ? ownFigures(metrics, Boolean(version.reasoning)) : null
}

const triggerNames = { time: "Generation", tokens: "Tokens", cost: "Cost" } as const
const costClass =
  "shrink-0 overflow-hidden text-xs whitespace-nowrap text-muted max-sm:min-w-0 max-sm:shrink max-sm:basis-0 max-sm:grow-[100] max-sm:max-w-max @max-[30rem]/chat:min-w-0 @max-[30rem]/chat:shrink @max-[30rem]/chat:basis-0 @max-[30rem]/chat:grow-[100] @max-[30rem]/chat:max-w-max"
const focusRing = "rounded-sm tabular-nums outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus"

const roleLabelOf = (role?: ModelMetricsGroup["role"]) =>
  role === "write" ? "Write" : role === "prep" ? "Prep" : role === "prep_post" ? "Prep & Post" : null

const groupCostText = (g: ModelMetricsGroup): string =>
  g.costs.length > 0 ? g.costs.map(formatCost).join(" + ") : g.costUnknown > 0 ? "cost unknown" : ""

const groupSpeedText = (g: ModelMetricsGroup): string | null => {
  if (g.streamingMs == null || g.streamingMs <= 0 || g.output <= 0 || (g.outputUnknown ?? 0) > 0) return null
  return `${(g.output / (g.streamingMs / 1000)).toFixed(1)} tok/s`
}

/** Compact, scannable hover tooltip with the essential metrics up front. */
function MetricsHoverHint({ figures }: { figures: Figures }) {
  const m = figures.metrics
  if (figures.byModel && figures.byModel.length > 1 && m) {
    const groups = figures.byModel
    const totalCost = m.costs.length > 0 ? m.costs.map(formatCost).join(" + ") : null
    const totalTime = m.elapsedMs === null ? null : seconds(m.elapsedMs)
    return (
      <div className="flex min-w-[16rem] flex-col gap-1.5 py-0.5 text-xs tabular-nums">
        <div className="flex items-baseline justify-between gap-3 font-medium">
          <span>
            {totalCost ?? "Total"}
            {totalTime ? ` · ${totalTime}` : ""}
          </span>
          <span className="opacity-75">{requestsText(m.requests)}</span>
        </div>
        <div className="flex flex-col gap-1.5 border-t border-current/15 pt-1.5">
          {groups.map((g, i) => {
            const role = roleLabelOf(g.role)
            const cost = groupCostText(g)
            const speed = groupSpeedText(g)
            const cachePct =
              g.inputTotal !== null && g.inputTotal > 0 && g.cacheRead !== null
                ? Math.round((g.cacheRead / g.inputTotal) * 100)
                : null
            const stats = [
              g.requests > 1 ? `${g.requests} req` : null,
              g.inputTotal !== null
                ? `${count(g.inputTotal)} in${cachePct !== null ? ` (${cachePct}% cached)` : ""}`
                : null,
              g.output > 0 ? `${count(g.output)} out` : null,
              g.elapsedMs !== null ? seconds(g.elapsedMs) : null,
              speed
            ].filter(Boolean)
            const timing: Array<string> = []
            if (g.requests === 1) {
              if (g.firstReasoningMs != null) timing.push(`TTFT ${seconds(g.firstReasoningMs)}`)
              else if (g.firstTokenMs != null) timing.push(`TTFT ${seconds(g.firstTokenMs)}`)
            }
            if (g.reasoning != null && g.reasoning > 0) {
              const rTok = `${g.reasoningEstimated ? "~" : ""}${count(g.reasoning)}`
              timing.push(g.reasoningMs != null ? `reasoning ${seconds(g.reasoningMs)} (${rTok})` : `reasoning ${rTok}`)
            }
            return (
              <div key={`${g.modelKey}-${i}`} className="flex flex-col gap-0.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                    {role ? `${role} · ` : ""}
                    {g.modelKey}
                  </span>
                  {cost && <span className="shrink-0 font-medium">{cost}</span>}
                </div>
                {stats.length > 0 && <div className="text-[11px] opacity-85">{stats.join(" · ")}</div>}
                {timing.length > 0 && <div className="text-[11px] opacity-75">{timing.join(" · ")}</div>}
                {g.upstream && <div className="truncate text-[11px] opacity-75">Route: {g.upstream}</div>}
              </div>
            )
          })}
        </div>
        <div className="border-t border-current/15 pt-1 text-[11px] opacity-70">Click for full details</div>
      </div>
    )
  }
  if (!m) {
    return (
      <div className="flex flex-col gap-1 py-0.5 text-xs tabular-nums">
        <div className="font-medium">{figures.summary}</div>
        <div className="text-[11px] opacity-70">Click for full details</div>
      </div>
    )
  }
  const last = m.last
  const headline = [
    figures.cost,
    m.elapsedMs === null ? null : seconds(m.elapsedMs),
    m.requests > 1 ? requestsText(m.requests) : null
  ]
    .filter(Boolean)
    .join(" · ")
  const rows: Array<[string, string]> = []
  if (m.inputUncached !== null && m.cacheRead !== null && m.cacheWrite !== null) {
    const all = m.inputTotal ?? m.inputUncached + m.cacheRead + m.cacheWrite
    const pct = all > 0 ? Math.round((m.cacheRead / all) * 100) : null
    const cacheBits = [pct !== null ? `${pct}% cached` : null, m.cacheWrite > 0 ? `${count(m.cacheWrite)} write` : null]
      .filter(Boolean)
      .join(", ")
    rows.push(["Input", cacheBits ? `${count(all)} (${cacheBits})` : count(all)])
  }
  const streamed = m.reasoningStreamed ?? false
  const hidden = !streamed && (m.reasoning ?? 0) > 0
  const streamedTokens = hidden ? m.output - Math.min(m.reasoning!, m.output) : m.output
  const speed =
    m.streamingMs !== null && m.streamingMs > 0 && streamedTokens > 0 && m.outputUnknown === 0
      ? `${(streamedTokens / (m.streamingMs / 1000)).toFixed(1)}/s`
      : null
  if (m.output > 0) {
    const outLabel = `${count(m.output)}${m.estimated ? " est." : ""} tokens`
    rows.push(["Output", speed ? `${outLabel} · ${speed}` : outLabel])
  }
  if (m.reasoning != null && m.reasoning > 0) {
    const rMs =
      last.firstReasoningAt != null && last.firstReplyAt != null && last.firstReplyAt >= last.firstReasoningAt
        ? seconds(last.firstReplyAt - last.firstReasoningAt)
        : null
    const rTok = `${m.reasoningEstimated ? "~" : ""}${count(m.reasoning)} tokens`
    rows.push(["Reasoning", rMs ? `${rMs} · ${rTok}` : rTok])
  }
  if (last.firstReasoningAt != null) {
    const bits = [
      seconds(last.firstReasoningAt - last.startedAt),
      last.firstReplyAt != null ? `reply ${seconds(last.firstReplyAt - last.startedAt)}` : null
    ].filter(Boolean)
    rows.push(["TTFT", bits.join(" · ")])
  } else if (last.firstTokenAt !== null) {
    rows.push(["TTFT", seconds(last.firstTokenAt - last.startedAt)])
  }
  if (last.upstream) rows.push(["Route", last.upstream])
  return (
    <div className="flex min-w-[15rem] flex-col gap-1.5 py-0.5 text-xs tabular-nums">
      <div className="font-medium">{headline || figures.summary}</div>
      {rows.length > 0 && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 border-t border-current/15 pt-1 text-[11px]">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="whitespace-nowrap opacity-75">{label}</dt>
              <dd className="text-right [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="border-t border-current/15 pt-1 text-[11px] opacity-70">Click for full details</div>
    </div>
  )
}

/** One per-model card in the click popover for multi-model (Prep → Write) generations. */
function ModelMetricsCard({ group, disambiguate }: { group: ModelMetricsGroup; disambiguate: boolean }) {
  const role = roleLabelOf(group.role)
  const title = disambiguate && group.connectionName ? `${group.connectionName} · ${group.modelKey}` : group.modelKey
  const cost = groupCostText(group)
  const speed = groupSpeedText(group)
  const cachePct =
    group.inputTotal !== null && group.inputTotal > 0 && group.cacheRead !== null
      ? Math.round((group.cacheRead / group.inputTotal) * 100)
      : null
  const rows: Array<[string, string]> = []
  if (group.upstream) rows.push(["Route", group.upstream])
  if (group.requests > 1) rows.push(["Requests", requestsText(group.requests)])
  if (group.elapsedMs !== null) {
    const timingBits: Array<string> = []
    if (group.requests === 1) {
      if (group.firstReasoningMs != null) timingBits.push(`TTFT ${seconds(group.firstReasoningMs)}`)
      else if (group.firstTokenMs != null) timingBits.push(`TTFT ${seconds(group.firstTokenMs)}`)
      if (group.firstReplyMs != null && group.firstReasoningMs != null) {
        timingBits.push(`reply ${seconds(group.firstReplyMs)}`)
      }
    }
    rows.push([
      "Time",
      timingBits.length > 0 ? `${seconds(group.elapsedMs)} (${timingBits.join(" · ")})` : seconds(group.elapsedMs)
    ])
  }
  if (group.reasoning != null && group.reasoning > 0) {
    const rTok = `${group.reasoningEstimated ? "~" : ""}${count(group.reasoning)} tokens`
    rows.push(["Reasoning", group.reasoningMs != null ? `${seconds(group.reasoningMs)} · ${rTok}` : rTok])
  }
  if (group.output > 0) {
    rows.push(["Output", speed ? `${count(group.output)} tokens · ${speed}` : `${count(group.output)} tokens`])
  }
  if (group.inputTotal !== null) {
    rows.push([
      "Input",
      cachePct !== null ? `${count(group.inputTotal)} (${cachePct}% cached)` : count(group.inputTotal)
    ])
  }
  if (group.costSources && group.costSources.length > 0) {
    const sourceLabel = group.costSources
      .map((s) =>
        s === "reported" ? "provider charge" : s === "provider" || s === "builtin" ? "price list" : sourceName(s)
      )
      .filter((v, i, a) => a.indexOf(v) === i)
      .join(", ")
    rows.push(["Priced by", sourceLabel])
  }
  return (
    <section className="rounded-md border border-border bg-surface px-2.5 py-2">
      <header className="mb-1.5 flex items-baseline justify-between gap-2 border-b border-border pb-1 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          {role && (
            <span className="shrink-0 rounded bg-surface-raised px-1.5 py-0.5 text-[11px] font-medium text-text">
              {role}
            </span>
          )}
          <span className="truncate font-medium text-text" title={title}>
            {title}
          </span>
        </div>
        {cost && <span className="shrink-0 font-medium tabular-nums text-text">{cost}</span>}
      </header>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs tabular-nums">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="whitespace-nowrap text-muted">{label}</dt>
            <dd className="text-right text-text [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

// Request details are large. Only fetch them while this popover is open.
function StageMetrics({ entry, session }: MessageDetailProps) {
  const [rows, setRows] = useState<ReturnType<typeof runStages>>([])
  const versionId = entry.version.id
  useEffect(() => {
    let live = true
    void session
      .call((client) => client("GetRunContext", { versionId }))
      .then((result) => {
        if (!live || !result.ok) return
        session.rememberRunStages(result.value)
        setRows(runStages(result.value))
      })
    return () => {
      live = false
    }
  }, [session, versionId])
  if (rows.length < 2) return null
  const fork = session.snapshot().forkId
  return (
    <nav
      aria-label="Requests by stage"
      className="flex max-h-36 shrink-0 flex-col overflow-y-auto border-b border-border pb-1 text-xs"
    >
      {rows.map((row) => (
        <Link
          key={row.key}
          to="/chats/$chatId/context/$versionId"
          params={{ chatId: session.id, versionId: entry.version.id }}
          search={{ ...(fork ? { fork } : {}), ...row.search }}
          className="flex items-baseline gap-2 rounded-md p-1 outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus"
        >
          <span className="min-w-0 flex-1 truncate text-accent">{row.label}</span>
          <span className="max-w-1/2 truncate text-muted">{row.model}</span>
          <span className="tabular-nums">{requestsText(row.requests)}</span>
        </Link>
      ))}
    </nav>
  )
}

function Figure({ which, ...props }: MessageDetailProps & { which: "time" | "tokens" | "cost" }) {
  const figures = useFigures(props)
  const [open, setOpen] = useState(false)
  const [blockOpen, setBlockOpen] = useState(false)
  const [regenOpen, setRegenOpen] = useState(false)
  const shown = figures === null ? null : figures[which]
  const report = (outcome: Outcome<unknown>) => {
    if (!outcome.ok) showToast({ title: outcome.error.message })
  }
  const versionTargets = servedTargetsOf(props.entry.version)
  const routerTargets: ReadonlyArray<BlockProviderTarget> =
    versionTargets.length > 0 ? versionTargets : figures?.routerTarget ? [figures.routerTarget] : []
  if (figures === null || shown === null) return null
  const rows = figures.rows
  const singleTarget = routerTargets.length === 1 ? routerTargets[0]! : null
  const providerName = singleTarget ? servedRouteLabel(singleTarget) : null
  const multiModel = figures.byModel && figures.byModel.length > 1
  const groups = multiModel ? figures.byModel! : null
  const keyCounts = new Map<string, number>()
  if (groups) for (const g of groups) keyCounts.set(g.modelKey, (keyCounts.get(g.modelKey) ?? 0) + 1)
  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        title="Generation"
        wide={Boolean(multiModel)}
        triggerLabel={`${triggerNames[which]}: ${which === "cost" ? `${shown} · ` : ""}${figures.summary}`}
        // In the header it keeps its width, as the time does: the model's label gives way instead.
        // Where the header wraps, it never starts a line: it takes its width from what the line
        // leaves, ahead of the model's label, so showing it can't make the header taller.
        triggerClassName={which === "cost" ? `${costClass} ${focusRing}` : focusRing}
        trigger={shown}
        align="start"
        hint={<MetricsHoverHint figures={figures} />}
      >
        {open &&
          props.session.snapshot().chat?.kind === "rp" &&
          props.entry.version.writer === "model" &&
          !props.entry.version.recorded &&
          props.entry.version.context !== null && <StageMetrics key={props.entry.version.id} {...props} />}
        {groups && figures.metrics ? (
          <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
            <div className="flex items-baseline justify-between gap-3 rounded-md border border-border bg-surface-raised px-2.5 py-1.5 text-xs tabular-nums">
              <span className="text-muted">
                Total · {requestsText(figures.metrics.requests)}
                {figures.metrics.elapsedMs !== null ? ` · ${seconds(figures.metrics.elapsedMs)}` : ""}
              </span>
              <span className="font-semibold text-text">
                {figures.metrics.costs.length > 0 ? figures.metrics.costs.map(formatCost).join(" + ") : "—"}
              </span>
            </div>
            {groups.map((group, i) => (
              <ModelMetricsCard
                key={`${group.modelKey}-${i}`}
                group={group}
                disambiguate={(keyCounts.get(group.modelKey) ?? 0) > 1}
              />
            ))}
          </div>
        ) : (
          <dl className="grid min-h-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 overflow-y-auto text-xs">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="whitespace-nowrap text-muted">{label}</dt>
                <dd className="text-right tabular-nums [overflow-wrap:anywhere]">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {routerTargets.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5 border-t border-border pt-2">
            <Button
              size="chip"
              variant="ghost"
              hint={
                singleTarget
                  ? `Generates a new swipe excluding ${providerName} for this retry, without blocking it permanently.`
                  : "Choose which model’s upstream provider(s) to exclude for this retry, without blocking permanently."
              }
              onClick={() => {
                setOpen(false)
                if (singleTarget) {
                  void props.session
                    .regenerate(props.entry, {
                      excludeRoutes: [encodeScopedExcludeRoute(singleTarget, singleTarget.route)]
                    })
                    .then(report)
                } else {
                  setRegenOpen(true)
                }
              }}
            >
              {singleTarget ? "Regenerate elsewhere" : "Regenerate elsewhere…"}
            </Button>
            <Button
              size="chip"
              variant="ghost"
              hint={
                singleTarget
                  ? `Choose whether to block ${providerName} for ${singleTarget.modelKey} or across all of ${singleTarget.connectionName}.`
                  : "Choose which model’s upstream provider to block."
              }
              onClick={() => {
                setOpen(false)
                setBlockOpen(true)
              }}
            >
              Block provider…
            </Button>
          </div>
        )}
      </Popover>
      {blockOpen && routerTargets.length > 0 && (
        <BlockProviderDialog
          targets={routerTargets}
          entry={props.entry}
          session={props.session}
          report={report}
          closeDialog={() => setBlockOpen(false)}
        />
      )}
      {regenOpen && routerTargets.length > 1 && (
        <RegenerateElsewhereDialog
          targets={routerTargets}
          entry={props.entry}
          session={props.session}
          report={report}
          closeDialog={() => setRegenOpen(false)}
        />
      )}
    </>
  )
}

function RefusalRetriesCost({
  summary,
  ownCosts
}: {
  summary: RefusalRetryCostSummary
  ownCosts: ReadonlyArray<CostAmount>
}) {
  const [open, setOpen] = useState(false)
  const short = formatRefusalRetriesShort(summary)
  const rows = refusalRetriesDetails(summary, ownCosts)
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title="Refusal retry costs"
      triggerLabel={`Refusal retry costs: ${short}`}
      triggerClassName={`${costClass} ${focusRing}`}
      trigger={short}
      align="start"
      hint={rows.map(([label, value]) => (
        <div key={label}>
          {label}: {value}
        </div>
      ))}
    >
      <dl className="grid min-h-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 overflow-y-auto text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="whitespace-nowrap text-muted">{label}</dt>
            <dd className="tabular-nums [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </Popover>
  )
}

function GenerationTime(props: MessageDetailProps) {
  return <Figure which="time" {...props} />
}
function TokenCount(props: MessageDetailProps) {
  return <Figure which="tokens" {...props} />
}
function Cost(props: MessageDetailProps) {
  const figures = useFigures(props)
  const retries = figures?.refusalRetries
  if (figures === null || (figures.cost === null && !retries)) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {figures.cost !== null && <Figure which="cost" {...props} />}
      {retries && <RefusalRetriesCost summary={retries} ownCosts={figures.ownCosts} />}
    </span>
  )
}

export const registerVersionMetrics = () => [
  messageDetails.register({
    id: "message.cost",
    place: "header",
    order: 15,
    label: "Cost",
    description:
      "What a reply written here cost, retries and continuations included. Click it for the input, cache and output tokens.",
    component: Cost
  }),
  messageDetails.register({
    id: "message.timer",
    place: "portrait",
    order: 20,
    label: "Generation time",
    description: "How long the model took to write a reply. Click it for time to first token and speed.",
    component: GenerationTime
  }),
  messageDetails.register({
    id: "message.tokens",
    place: "portrait",
    order: 30,
    label: "Token count",
    description:
      "How many tokens a message came to: the provider's count for replies written here, the imported count for imported messages.",
    component: TokenCount
  })
]
