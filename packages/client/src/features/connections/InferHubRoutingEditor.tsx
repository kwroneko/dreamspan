// InferHub (inferhub.dev) balance & usage card, connection-level routing defaults,
// and per-model live upstream asks & RouteGuard editor.
import {
  isInferHubTarget,
  mergeInferHubRouting,
  type InferHubReasoningMode,
  type InferHubRouting,
  type InferHubUpstreamStatus,
  type ModelInferHubRouting
} from "@dreamspan/shared/inferhubRouting.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode } from "@dreamspan/shared/routeGuard.ts"
import { useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, Input } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Card, CardHeader } from "../../ui/Surface.tsx"
import { formatCost, formatRate } from "../chat/versionMetrics.tsx"
import type { ConnectionSectionProps } from "./connectionSections.ts"
import {
  BalanceMetricsGrid,
  BooleanOverrideSelect,
  cleanObject,
  CommaListInput,
  formatUsdOrDash,
  IgnoreModeSegmented,
  MaxPriceGrid,
  parseOptionalInt,
  ProbeActionButtons,
  ProbeBudgetDisclosure,
  ProbesTodayMetric,
  type ProtectionOption,
  RoutingIssuesAlert,
  useRouterHealth,
  VerdictBadges
} from "./routingShared.tsx"

const PROTECTION_OPTIONS: ReadonlyArray<ProtectionOption> = [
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

// --- 1. Balance & Usage Section on Connection Detail Page ---------------------------

export function InferHubBalanceSection({ connection, providers }: ConnectionSectionProps) {
  const provider = providers.find((p) => p.id === connection.provider)
  const isIh = isInferHubTarget({
    provider: provider?.id ?? connection.provider,
    kind: connection.kind,
    baseUrl: connection.baseUrl
  })
  const {
    data: balance,
    load: loadBalance,
    action: balanceAction
  } = useRouterHealth(isIh && connection.hasKey ? connection.id : null, (client, refresh) =>
    client("GetInferHubBalance", { connectionId: connection.id, refresh })
  )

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
        <BalanceMetricsGrid
          className="grid gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm sm:grid-cols-5"
          items={[
            { label: "Available USDC", value: formatUsdOrDash(balance.availableUsd), strong: true },
            { label: "Last 24h spend", value: formatUsdOrDash(balance.windowSpendUsd) },
            {
              label: "All-time spend",
              value: (
                <>
                  {formatUsdOrDash(balance.allTimeSpendUsd)}
                  {balance.allTimeSavedUsd !== null && balance.allTimeSavedUsd > 0 && (
                    <span className="ml-1 text-xs text-success">
                      (saved {formatCost({ amount: balance.allTimeSavedUsd, currency: "USD" })})
                    </span>
                  )}
                </>
              )
            },
            {
              label: "Cache hit rate",
              value: balance.cacheHitRate !== null ? `${Math.round(balance.cacheHitRate * 100)}%` : "—"
            },
            { label: "Probes today", value: <ProbesTodayMetric spendToday={balance.spendToday} shortUnits /> }
          ]}
        />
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
          <MaxPriceGrid
            value={current.maxPrice}
            onChange={(maxPrice) => update({ maxPrice })}
            fields={[
              {
                key: "input",
                label: "Max input bid ($/1M)",
                about: "Sent via x-max-input-price. Empty allows any marketplace ask.",
                placeholder: "No bid cap"
              },
              {
                key: "output",
                label: "Max output bid ($/1M)",
                about: "Sent via x-max-output-price. Empty allows any marketplace ask.",
                placeholder: "No bid cap"
              }
            ]}
          />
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
              lowercase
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

        <ProbeBudgetDisclosure
          smallAbout="Default 40."
          fullAbout="Default 15."
          usdAbout="Default $0.25 hard daily cap."
          current={current}
          defaults={merged}
          onPatch={update}
        />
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
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const current = value ?? {}
  const merged = mergeInferHubRouting(connectionRouting, value).effective

  const {
    data: health,
    setData: setHealth,
    load: loadHealth,
    action
  } = useRouterHealth(!many && model && connectionId ? `${connectionId}:${model.key}` : null, (client, refresh) =>
    client("GetInferHubModelHealth", { connectionId: connectionId!, modelKey: model!.key, refresh })
  )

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

          {health && <RoutingIssuesAlert issues={health.issues} />}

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
                            <VerdictBadges verdict={row.verdict} obeysSystem={row.obeysSystem} />
                          </div>
                          {row.guard?.reason && <p className="mt-1 text-[11px] text-muted">{row.guard.reason}</p>}
                          {row.reasons.length > 0 && (
                            <p className="mt-0.5 text-[11px] text-warning">{row.reasons.join(" · ")}</p>
                          )}
                        </td>
                        <td className="px-2.5 py-2 align-top text-right">
                          <div className="flex flex-wrap justify-end gap-1">
                            <ProbeActionButtons
                              checkHint="Runs a tiny ~150t system-prompt obedience check against this upstream."
                              fullProbeHint="Runs a full cold + repeat cache verification probe against this upstream."
                              resetHint="Clears stored RouteGuard verdict and telemetry for this upstream."
                              checkPending={busyKey === `verify:${row.info.modelId}:obedience`}
                              fullProbePending={busyKey === `verify:${row.info.modelId}:full`}
                              resetPending={busyKey === `reset:${row.info.modelId}`}
                              disabled={busyKey !== null}
                              showReset={Boolean(row.guard)}
                              onCheck={() => void runVerify(row.info.modelId, "obedience")}
                              onFullProbe={() => void runVerify(row.info.modelId, "full")}
                              onReset={() => void runReset(row.info.modelId)}
                              beforeReset={
                                health.isAlias ? (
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
                                ) : undefined
                              }
                            />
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
            lowercase
          />
        </Field>
        <IgnoreModeSegmented
          fieldLabel="Exclusion mode"
          segmentedLabel="Model exclusion mode"
          extendDescription="Combines with connection exclusions."
          replaceDescription="Replaces connection exclusions for this model."
          value={current.ignoreMode}
          onChange={(ignoreMode) => update({ ignoreMode })}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <MaxPriceGrid
          value={current.maxPrice}
          onChange={(maxPrice) => update({ maxPrice })}
          fields={[
            {
              key: "input",
              label: "Max input bid ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.input !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.input})`
                  : "No cap"
            },
            {
              key: "output",
              label: "Max output bid ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.output !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.output})`
                  : "No cap"
            }
          ]}
        />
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
        <BooleanOverrideSelect
          label="Fail fast (No-Queue)"
          inheritLabel={`Inherit (${merged.noQueue ? "On" : "Off"})`}
          trueLabel="Fail fast (429)"
          falseLabel="Allow queue wait"
          value={current.noQueue}
          onChange={(noQueue) => update({ noQueue })}
        />
        <BooleanOverrideSelect
          label="Strict HTTP status"
          inheritLabel={`Inherit (${merged.strictStatus ? "On" : "Off"})`}
          trueLabel="Strict status"
          falseLabel="Stream heartbeats"
          value={current.strictStatus}
          onChange={(strictStatus) => update({ strictStatus })}
        />
      </div>
    </div>
  )
}
