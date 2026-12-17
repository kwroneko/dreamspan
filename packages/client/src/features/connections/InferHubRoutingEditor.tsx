// InferHub (inferhub.dev) balance & usage card, connection-level routing defaults,
// and per-model live upstream asks & RouteGuard editor.
import type { InferHubBalance, InferHubModelHealth } from "@dreamspan/shared/discountRouterApi.ts"
import {
  isInferHubTarget,
  mergeInferHubRouting,
  type InferHubIgnoreMode,
  type InferHubMaxPrice,
  type InferHubReasoningMode,
  type InferHubRouting,
  type InferHubUpstreamStatus,
  type ModelInferHubRouting
} from "@dreamspan/shared/inferhubRouting.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode, RouteVerdict } from "@dreamspan/shared/routeGuard.ts"
import { useCallback, useEffect, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, Input } from "../../ui/Field.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Card, CardHeader, Disclosure } from "../../ui/Surface.tsx"
import { formatCost, formatRate } from "../chat/versionMetrics.tsx"
import type { ConnectionSectionProps } from "./detail.tsx"

const VERDICT_META: Record<
  RouteVerdict,
  { readonly label: string; readonly tone: "success" | "neutral" | "warning" | "danger" }
> = {
  good: { label: "Verified", tone: "success" },
  unknown: { label: "Untested", tone: "neutral" },
  extra_tokens: { label: "Extra tokens", tone: "warning" },
  no_cache: { label: "No cache", tone: "warning" },
  ignores_system: { label: "Ignores system", tone: "danger" },
  fake_cache: { label: "Fake cache", tone: "danger" },
  billing: { label: "Overbilling", tone: "danger" },
  error: { label: "Error", tone: "danger" }
}

const PROTECTION_OPTIONS: ReadonlyArray<{
  readonly value: RouteProtectionMode
  readonly label: string
  readonly description: string
}> = [
  {
    value: "passive_obedience",
    label: "Passive + obedience",
    description: "Recommended. Passive cache/billing monitoring + contextual fake-cache confirmation."
  },
  {
    value: "strict_cache",
    label: "Strict cache",
    description: "Passive monitoring with contextual confirmation and on-demand full cache probes."
  },
  {
    value: "passive_only",
    label: "Passive only",
    description: "Zero probe spend. Judges cache, billing, and refusals strictly from your real traffic."
  },
  {
    value: "off",
    label: "Off",
    description: "Disables RouteGuard monitoring (upstream exclusions and price bids still apply)."
  }
]

const parseOptionalNonNeg = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

const parseOptionalInt = (text: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined
}

const parseCommaList = (text: string): Array<string> => [
  ...new Set(
    text
      .split(/[,\n]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
]

const cleanMaxPriceObj = (
  current: InferHubMaxPrice | null | undefined,
  patch: { readonly input?: number | undefined; readonly output?: number | undefined }
): InferHubMaxPrice | undefined => {
  const merged = { ...(current ?? {}), ...patch }
  const out: { input?: number; output?: number } = {}
  if (merged.input !== undefined) out.input = merged.input
  if (merged.output !== undefined) out.output = merged.output
  return Object.keys(out).length > 0 ? out : undefined
}

const cleanObject = <T extends Record<string, unknown>>(obj: T): T | undefined => {
  const entries = Object.entries(obj).filter(([, value]) => {
    if (value === undefined) return false
    if (Array.isArray(value) && value.length === 0) return false
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0) {
      return false
    }
    return true
  })
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined
}

/** Comma-separated input that keeps raw typing until blur so commas aren't stripped mid-keystroke. */
function CommaListInput({
  values,
  onCommit,
  placeholder
}: {
  values: ReadonlyArray<string>
  onCommit: (next: Array<string>) => void
  placeholder: string
}) {
  const serialized = values.join(", ")
  const [draft, setDraft] = useState(serialized)
  const [focused, setFocused] = useState(false)
  const displayed = focused ? draft : serialized

  return (
    <Input
      value={displayed}
      onFocus={() => {
        setDraft(serialized)
        setFocused(true)
      }}
      onValueChange={(next) => {
        setDraft(next)
        onCommit(parseCommaList(next))
      }}
      onBlur={() => {
        setFocused(false)
        onCommit(parseCommaList(draft))
      }}
      placeholder={placeholder}
      autoCapitalize="none"
      spellCheck={false}
    />
  )
}

// --- 1. Balance & Usage Section on Connection Detail Page ---------------------------

export function InferHubBalanceSection({ connection, providers }: ConnectionSectionProps) {
  const provider = providers.find((p) => p.id === connection.provider)
  const isIh = isInferHubTarget({
    provider: provider?.id ?? connection.provider,
    kind: connection.kind,
    baseUrl: connection.baseUrl
  })
  const balanceAction = useAction()
  const [balance, setBalance] = useState<InferHubBalance | null>(null)

  const loadBalance = useCallback(
    async (refresh = false) => {
      const res = await balanceAction.run((client) =>
        client("GetInferHubBalance", { connectionId: connection.id, refresh })
      )
      if (res.ok) setBalance(res.value)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connection.id]
  )

  useEffect(() => {
    if (!isIh || !connection.hasKey) return
    let cancelled = false
    void balanceAction
      .run((client) => client("GetInferHubBalance", { connectionId: connection.id, refresh: false }))
      .then((res) => {
        if (!cancelled && res.ok) setBalance(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isIh, connection.id, connection.hasKey])

  if (!isIh) return null

  return (
    <Card>
      <CardHeader
        title="InferHub balance & marketplace usage"
        description="Live USDC balance, 24h & all-time spend, savings vs. official rates, and measured cache hit rate via /v1/me/usage."
        actions={
          connection.hasKey ? (
            <Button
              hint="Fetches your current InferHub USDC balance and usage summary."
              pending={balanceAction.pending}
              onClick={() => void loadBalance(true)}
            >
              Refresh balance
            </Button>
          ) : undefined
        }
      />

      {balance && (
        <div className="grid gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm sm:grid-cols-5">
          <div>
            <div className="text-xs text-muted">Available USDC</div>
            <div className="font-semibold tabular-nums">
              {balance.availableUsd !== null ? formatCost({ amount: balance.availableUsd, currency: "USD" }) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">Last 24h spend</div>
            <div className="tabular-nums">
              {balance.windowSpendUsd !== null ? formatCost({ amount: balance.windowSpendUsd, currency: "USD" }) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">All-time spend</div>
            <div className="tabular-nums">
              {balance.allTimeSpendUsd !== null
                ? formatCost({ amount: balance.allTimeSpendUsd, currency: "USD" })
                : "—"}
              {balance.allTimeSavedUsd !== null && balance.allTimeSavedUsd > 0 && (
                <span className="ml-1 text-xs text-success">
                  (saved {formatCost({ amount: balance.allTimeSavedUsd, currency: "USD" })})
                </span>
              )}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">Cache hit rate</div>
            <div className="tabular-nums">
              {balance.cacheHitRate !== null ? `${Math.round(balance.cacheHitRate * 100)}%` : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">Probes today</div>
            <div className="tabular-nums">
              {formatCost({ amount: balance.spendToday.spendUsdMicros / 1_000_000, currency: "USD" })}{" "}
              <span className="text-xs text-muted">
                ({balance.spendToday.smallProbes}s · {balance.spendToday.fullProbes}f)
              </span>
            </div>
          </div>
        </div>
      )}

      {balance?.error && (
        <div className="mt-3">
          <Alert tone="warning" title="Could not refresh InferHub usage">
            {balance.error}
          </Alert>
        </div>
      )}
    </Card>
  )
}

// --- 2. Connection-Level InferHub Routing & Bidding Settings ------------------------

export function InferHubConnectionRouting({
  value,
  onChange
}: {
  value: InferHubRouting | undefined
  onChange: (next: InferHubRouting | undefined) => void
}) {
  const current = value ?? {}
  const merged = mergeInferHubRouting(value, undefined).effective

  const update = (patch: Partial<Record<keyof InferHubRouting, unknown>>) => {
    onChange(cleanObject({ ...current, ...patch }) as InferHubRouting | undefined)
  }

  return (
    <Fieldset
      legend="InferHub bidding, caching & upstream routing"
      about="Controls per-request bid caps (x-max-input/output-price), upstream exclusions (x-ignore-upstream), session sticky wait, strict error status, and RouteGuard monitoring."
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Max input bid ($/1M)" about="Sent via x-max-input-price. Empty allows any marketplace ask.">
            <Input
              value={current.maxPrice?.input !== undefined ? String(current.maxPrice.input) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { input: parseOptionalNonNeg(t) }) })
              }
              placeholder="No bid cap"
              inputMode="decimal"
            />
          </Field>
          <Field label="Max output bid ($/1M)" about="Sent via x-max-output-price. Empty allows any marketplace ask.">
            <Input
              value={current.maxPrice?.output !== undefined ? String(current.maxPrice.output) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { output: parseOptionalNonNeg(t) }) })
              }
              placeholder="No bid cap"
              inputMode="decimal"
            />
          </Field>
          <Field
            label="Sticky cache wait (s)"
            about="0–60s via X-InferHub-Sticky-Wait. Waits for the warm provider instead of cold-rerouting after ~2s."
          >
            <Input
              value={current.stickyWaitSeconds !== undefined ? String(current.stickyWaitSeconds) : ""}
              onValueChange={(t) => update({ stickyWaitSeconds: parseOptionalInt(t, 0, 60) })}
              placeholder="Key default (~2s)"
              inputMode="numeric"
            />
          </Field>
          <Field
            label="Reasoning effort mode"
            about="X-InferHub-Reasoning-Mode: map snaps unsupported efforts to nearest tier; strict returns 400."
          >
            <Select
              items={[
                { value: "map", label: "Map (default)" },
                { value: "passthrough", label: "Passthrough" },
                { value: "strict", label: "Strict" }
              ]}
              value={current.reasoningMode ?? "map"}
              onValueChange={(v) => update({ reasoningMode: v === "map" ? undefined : (v as InferHubReasoningMode) })}
            />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Excluded upstream prefixes (x-ignore-upstream)"
            about="Comma-separated InferHub upstream prefixes to skip across all aliases (e.g. kiro, cmc, cx)."
          >
            <CommaListInput
              values={current.ignore ?? []}
              onCommit={(ignore) => update({ ignore })}
              placeholder="e.g. kiro, cmc, cx"
            />
          </Field>
          <Field label="Protection level" about="How RouteGuard passively monitors cache, billing, and refusals.">
            <Select
              items={PROTECTION_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))}
              value={current.protection ?? "passive_obedience"}
              onValueChange={(v) => update({ protection: v as RouteProtectionMode })}
            />
          </Field>
        </div>

        <div className="flex flex-wrap gap-6">
          <Switch
            checked={current.strictStatus !== false}
            onCheckedChange={(checked) => update({ strictStatus: checked ? undefined : false })}
          >
            Strict HTTP status (X-InferHub-Strict-Status)
          </Switch>
          <Switch
            checked={current.noQueue === true}
            onCheckedChange={(checked) => update({ noQueue: checked ? true : undefined })}
          >
            Fail fast instead of queuing (X-InferHub-No-Queue)
          </Switch>
          <Switch
            checked={current.confirmSuspectedFakeCache !== false}
            onCheckedChange={(checked) => update({ confirmSuspectedFakeCache: checked ? undefined : false })}
          >
            Confirm suspected fake cache
          </Switch>
        </div>

        <Disclosure title="Daily probe budgets" hint="Caps on on-demand verification probes (zero idle spend).">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Max small checks / day" about="Default 40.">
              <Input
                value={current.maxSmallProbesPerDay !== undefined ? String(current.maxSmallProbesPerDay) : ""}
                onValueChange={(t) => update({ maxSmallProbesPerDay: parseOptionalInt(t, 0) })}
                placeholder={String(merged.maxSmallProbesPerDay)}
                inputMode="numeric"
              />
            </Field>
            <Field label="Max full cache probes / day" about="Default 15.">
              <Input
                value={current.maxFullProbesPerDay !== undefined ? String(current.maxFullProbesPerDay) : ""}
                onValueChange={(t) => update({ maxFullProbesPerDay: parseOptionalInt(t, 0) })}
                placeholder={String(merged.maxFullProbesPerDay)}
                inputMode="numeric"
              />
            </Field>
            <Field label="Max probe USD / day" about="Default $0.25 hard daily cap.">
              <Input
                value={current.maxProbeUsdPerDay !== undefined ? String(current.maxProbeUsdPerDay) : ""}
                onValueChange={(t) => update({ maxProbeUsdPerDay: parseOptionalNonNeg(t) })}
                placeholder={String(merged.maxProbeUsdPerDay)}
                inputMode="decimal"
              />
            </Field>
          </div>
        </Disclosure>
      </div>
    </Fieldset>
  )
}

// --- 3. Per-Model InferHub Routing & Upstream Health Editor -------------------------

export function InferHubModelRouting({
  model,
  connectionId,
  connectionRouting,
  value,
  many = false,
  onChange
}: {
  model: Model | null
  connectionId: ConnectionId | undefined
  connectionRouting: InferHubRouting | undefined
  value: ModelInferHubRouting | undefined
  many?: boolean
  onChange: (next: ModelInferHubRouting | undefined) => void
}) {
  const action = useAction()
  const [health, setHealth] = useState<InferHubModelHealth | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const current = value ?? {}
  const merged = mergeInferHubRouting(connectionRouting, value).effective

  const loadHealth = useCallback(
    async (refresh = false) => {
      if (!connectionId || !model || many) return
      const res = await action.run((client) =>
        client("GetInferHubModelHealth", { connectionId, modelKey: model.key, refresh })
      )
      if (res.ok) setHealth(res.value)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connectionId, model?.key, many]
  )

  useEffect(() => {
    if (!connectionId || !model || many) return
    let cancelled = false
    void action
      .run((client) => client("GetInferHubModelHealth", { connectionId, modelKey: model.key, refresh: false }))
      .then((res) => {
        if (!cancelled && res.ok) setHealth(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, model?.key, many])

  const update = (patch: Partial<Record<keyof ModelInferHubRouting, unknown>>) => {
    onChange(cleanObject({ ...current, ...patch }) as ModelInferHubRouting | undefined)
  }

  const runVerify = async (routeModelKey: string, mode: "obedience" | "full") => {
    if (!connectionId || !model) return
    setBusyKey(`verify:${routeModelKey}:${mode}`)
    const res = await action.run((client) =>
      client("VerifyInferHubRoute", { connectionId, modelKey: model.key, routeModelKey, mode })
    )
    setBusyKey(null)
    if (res.ok) setHealth(res.value)
  }

  const runReset = async (routeId: string) => {
    if (!connectionId || !model) return
    setBusyKey(`reset:${routeId}`)
    const res = await action.run((client) => client("ResetRouteGuard", { connectionId, modelKey: model.key, routeId }))
    if (res.ok) await loadHealth(false)
    setBusyKey(null)
  }

  const togglePrefixIgnore = (prefix: string) => {
    const lower = prefix.toLowerCase()
    const list = current.ignore ?? []
    const exists = list.some((s) => s.toLowerCase() === lower)
    const next = exists ? list.filter((s) => s.toLowerCase() !== lower) : [...list, lower]
    update({ ignore: next })
  }

  return (
    <div className="flex flex-col gap-4">
      {!many && model && connectionId && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-muted">
              {health?.isAlias
                ? `Live InferHub upstreams behind alias "${model.key}"`
                : `Live InferHub marketplace asks for "${model.key}"`}
            </span>
            <Button
              size="chip"
              hint="Re-fetches live InferHub marketplace asks and RouteGuard verdicts."
              pending={action.pending}
              onClick={() => void loadHealth(true)}
            >
              Refresh upstreams
            </Button>
          </div>

          <ErrorAlert error={action.error} title="Could not load InferHub upstreams" />

          {health && health.issues.length > 0 && (
            <Alert tone={health.issues.some((i) => i.level === "error") ? "danger" : "warning"} title="Routing notices">
              <ul className="flex flex-col gap-0.5 text-xs">
                {health.issues.map((issue, idx) => (
                  <li key={idx}>• {issue.text}</li>
                ))}
              </ul>
            </Alert>
          )}

          {health && health.upstreams.length > 0 && (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-surface-raised text-muted">
                    <th className="px-2.5 py-2 font-medium">Upstream</th>
                    <th className="px-2.5 py-2 font-medium">Min ask / 1M (in / out)</th>
                    <th className="px-2.5 py-2 font-medium">Status & telemetry</th>
                    <th className="px-2.5 py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {health.upstreams.map((row: InferHubUpstreamStatus) => {
                    const v = VERDICT_META[row.verdict]
                    const isIgnoredHere = (current.ignore ?? []).some(
                      (s) => s.toLowerCase() === row.info.prefix.toLowerCase()
                    )
                    return (
                      <tr key={row.info.modelId} className={row.excluded ? "opacity-70" : ""}>
                        <td className="px-2.5 py-2 align-top">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="font-mono font-medium text-text">{row.info.modelId}</span>
                            <Badge size="sm">{row.info.prefix}</Badge>
                            {row.info.supportsCache && (
                              <Badge tone="success" size="sm">
                                cache
                              </Badge>
                            )}
                            {row.excluded && (
                              <Badge tone="danger" size="sm">
                                excluded
                              </Badge>
                            )}
                          </div>
                          {row.info.askCount > 0 && (
                            <div className="mt-0.5 text-[11px] text-muted">{row.info.askCount} active ask tiers</div>
                          )}
                        </td>
                        <td className="px-2.5 py-2 align-top whitespace-nowrap tabular-nums">
                          {row.info.minAskIn !== null && row.info.minAskOut !== null ? (
                            <>
                              <div>
                                {row.info.officialIn !== null && row.info.officialOut !== null && (
                                  <span className="mr-1.5 text-muted line-through">
                                    {formatRate({ amount: row.info.officialIn, currency: "USD" })} /{" "}
                                    {formatRate({ amount: row.info.officialOut, currency: "USD" })}
                                  </span>
                                )}
                                <span className="font-medium text-text">
                                  {formatRate({ amount: row.info.minAskIn, currency: "USD" })} /{" "}
                                  {formatRate({ amount: row.info.minAskOut, currency: "USD" })}
                                </span>
                              </div>
                              {row.info.discountPct !== null && row.info.discountPct > 0 && (
                                <div className="mt-0.5 text-[11px] text-success">-{row.info.discountPct}% off list</div>
                              )}
                            </>
                          ) : (
                            <span className="text-muted">No live asks</span>
                          )}
                        </td>
                        <td className="px-2.5 py-2 align-top">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge tone={v.tone} size="sm">
                              {v.label}
                            </Badge>
                            {row.obeysSystem === true && (
                              <Badge tone="success" size="sm">
                                obeys system
                              </Badge>
                            )}
                            {row.obeysSystem === false && (
                              <Badge tone="danger" size="sm">
                                ignores system
                              </Badge>
                            )}
                          </div>
                          {row.guard?.reason && <p className="mt-1 text-[11px] text-muted">{row.guard.reason}</p>}
                          {row.reasons.length > 0 && (
                            <p className="mt-0.5 text-[11px] text-warning">{row.reasons.join(" · ")}</p>
                          )}
                        </td>
                        <td className="px-2.5 py-2 align-top text-right">
                          <div className="flex flex-wrap justify-end gap-1">
                            <Button
                              size="chip"
                              variant="ghost"
                              hint="Runs a tiny ~150t system-prompt obedience check against this upstream."
                              pending={busyKey === `verify:${row.info.modelId}:obedience`}
                              disabled={busyKey !== null}
                              onClick={() => void runVerify(row.info.modelId, "obedience")}
                            >
                              Check
                            </Button>
                            <Button
                              size="chip"
                              variant="ghost"
                              hint="Runs a full cold + repeat cache verification probe against this upstream."
                              pending={busyKey === `verify:${row.info.modelId}:full`}
                              disabled={busyKey !== null}
                              onClick={() => void runVerify(row.info.modelId, "full")}
                            >
                              Full probe
                            </Button>
                            {health.isAlias && (
                              <Button
                                size="chip"
                                variant={isIgnoredHere ? "secondary" : "ghost"}
                                hint={
                                  isIgnoredHere
                                    ? `Re-allow upstream prefix "${row.info.prefix}" for this model.`
                                    : `Exclude upstream prefix "${row.info.prefix}" via x-ignore-upstream.`
                                }
                                onClick={() => togglePrefixIgnore(row.info.prefix)}
                              >
                                {isIgnoredHere ? "Unblock" : `Exclude ${row.info.prefix}`}
                              </Button>
                            )}
                            {row.guard && (
                              <Button
                                size="chip"
                                variant="ghost"
                                hint="Clears stored RouteGuard verdict and telemetry for this upstream."
                                pending={busyKey === `reset:${row.info.modelId}`}
                                disabled={busyKey !== null}
                                onClick={() => void runReset(row.info.modelId)}
                              >
                                Reset
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <Field
          label="Excluded upstream prefixes (model)"
          about="Comma-separated prefixes sent in x-ignore-upstream (e.g. kiro, cmc). Extend adds to connection exclusions."
        >
          <CommaListInput
            values={current.ignore ?? []}
            onCommit={(ignore) => update({ ignore })}
            placeholder={
              connectionRouting?.ignore?.length ? `Connection excludes: ${connectionRouting.ignore.join(", ")}` : "None"
            }
          />
        </Field>
        <Field label="Exclusion mode">
          <Segmented<InferHubIgnoreMode>
            label="Model exclusion mode"
            value={current.ignoreMode ?? "extend"}
            onValueChange={(ignoreMode) => update({ ignoreMode: ignoreMode === "extend" ? undefined : ignoreMode })}
            options={[
              { value: "extend", label: "Extend", description: "Combines with connection exclusions." },
              { value: "replace", label: "Replace", description: "Replaces connection exclusions for this model." }
            ]}
          />
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Max input bid ($/1M)">
          <Input
            value={current.maxPrice?.input !== undefined ? String(current.maxPrice.input) : ""}
            onValueChange={(t) =>
              update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { input: parseOptionalNonNeg(t) }) })
            }
            placeholder={
              connectionRouting?.maxPrice?.input !== undefined
                ? `Inherit ($${connectionRouting.maxPrice.input})`
                : "No cap"
            }
            inputMode="decimal"
          />
        </Field>
        <Field label="Max output bid ($/1M)">
          <Input
            value={current.maxPrice?.output !== undefined ? String(current.maxPrice.output) : ""}
            onValueChange={(t) =>
              update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { output: parseOptionalNonNeg(t) }) })
            }
            placeholder={
              connectionRouting?.maxPrice?.output !== undefined
                ? `Inherit ($${connectionRouting.maxPrice.output})`
                : "No cap"
            }
            inputMode="decimal"
          />
        </Field>
        <Field label="Sticky cache wait (s)">
          <Input
            value={
              current.stickyWaitSeconds !== undefined && current.stickyWaitSeconds !== null
                ? String(current.stickyWaitSeconds)
                : ""
            }
            onValueChange={(t) => update({ stickyWaitSeconds: parseOptionalInt(t, 0, 60) })}
            placeholder={
              connectionRouting?.stickyWaitSeconds !== undefined
                ? `Inherit (${connectionRouting.stickyWaitSeconds}s)`
                : "Default"
            }
            inputMode="numeric"
          />
        </Field>
        <Field label="Reasoning mode">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.reasoningMode})` },
              { value: "map", label: "Map" },
              { value: "passthrough", label: "Passthrough" },
              { value: "strict", label: "Strict" }
            ]}
            value={current.reasoningMode ?? "inherit"}
            onValueChange={(v) => update({ reasoningMode: v === "inherit" ? undefined : (v as InferHubReasoningMode) })}
          />
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Protection override">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.protection})` },
              ...PROTECTION_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))
            ]}
            value={current.protection ?? "inherit"}
            onValueChange={(v) => update({ protection: v === "inherit" ? undefined : (v as RouteProtectionMode) })}
          />
        </Field>
        <Field label="Fail fast (No-Queue)">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.noQueue ? "On" : "Off"})` },
              { value: "on", label: "Fail fast (429)" },
              { value: "off", label: "Allow queue wait" }
            ]}
            value={
              current.noQueue === undefined || current.noQueue === null ? "inherit" : current.noQueue ? "on" : "off"
            }
            onValueChange={(v) => update({ noQueue: v === "inherit" ? undefined : v === "on" })}
          />
        </Field>
        <Field label="Strict HTTP status">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.strictStatus ? "On" : "Off"})` },
              { value: "on", label: "Strict status" },
              { value: "off", label: "Stream heartbeats" }
            ]}
            value={
              current.strictStatus === undefined || current.strictStatus === null
                ? "inherit"
                : current.strictStatus
                  ? "on"
                  : "off"
            }
            onValueChange={(v) => update({ strictStatus: v === "inherit" ? undefined : v === "on" })}
          />
        </Field>
      </div>
    </div>
  )
}
