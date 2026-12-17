// NagaAI (naga.ac) balance & optional Provisioning Key card, connection-level routing defaults,
// and per-model pricing, precision, strategy & RouteGuard editor.
import type { NagaBalance, NagaModelHealth } from "@dreamspan/shared/discountRouterApi.ts"
import {
  isNagaTarget,
  mergeNagaRouting,
  NAGA_PRECISIONS,
  type ModelNagaRouting,
  type NagaMaxPrice,
  type NagaPrecision,
  type NagaRouting,
  type NagaRoutingStrategy
} from "@dreamspan/shared/nagaRouting.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode, RouteVerdict } from "@dreamspan/shared/routeGuard.ts"
import { type FormEvent, useCallback, useEffect, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, formText, Input, SecretInput } from "../../ui/Field.tsx"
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

const STRATEGY_OPTIONS: ReadonlyArray<{
  readonly value: NagaRoutingStrategy
  readonly label: string
  readonly description: string
}> = [
  {
    value: "cache",
    label: "Cache (recommended)",
    description: "Prefers providers that read a cached prefix at the same price."
  },
  {
    value: "reliability",
    label: "Reliability",
    description: "Prefers providers with the best recent success rate."
  },
  {
    value: "balanced",
    label: "Balanced",
    description: "Balances speed among near-best reliability providers."
  },
  {
    value: "latency",
    label: "Latency",
    description: "Prefers the fastest time to first token."
  },
  {
    value: "throughput",
    label: "Throughput",
    description: "Prefers the highest tokens per second."
  }
]

const PROTECTION_OPTIONS: ReadonlyArray<{
  readonly value: RouteProtectionMode
  readonly label: string
  readonly description: string
}> = [
  {
    value: "passive_only",
    label: "Passive only (recommended)",
    description: "Zero probe spend. Watches cache hit rates, billing sanity, and refusals on real turns."
  },
  {
    value: "passive_obedience",
    label: "Passive + fake-cache confirm",
    description: "Passive monitoring plus contextual cold-nonce probe if fake caching is suspected."
  },
  {
    value: "off",
    label: "Off",
    description: "Disables RouteGuard passive monitoring."
  }
]

const parseOptionalNonNeg = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

const parseOptionalInt = (text: string, min = 0): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= min ? n : undefined
}

const cleanMaxPriceObj = (
  current: NagaMaxPrice | null | undefined,
  patch: Partial<Record<keyof NagaMaxPrice, number | undefined>>
): NagaMaxPrice | undefined => {
  const merged = { ...(current ?? {}), ...patch }
  const out: Partial<Record<keyof NagaMaxPrice, number>> = {}
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWriteLong"] as const) {
    if (merged[key] !== undefined) out[key] = merged[key]
  }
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

// --- 1. Balance & Optional Provisioning Key Card ------------------------------------

export function NagaBalanceSection({ connection, providers }: ConnectionSectionProps) {
  const provider = providers.find((p) => p.id === connection.provider)
  const isNaga = isNagaTarget({
    provider: provider?.id ?? connection.provider,
    kind: connection.kind,
    baseUrl: connection.baseUrl
  })
  const tokenAction = useAction()
  const balanceAction = useAction()
  const [balance, setBalance] = useState<NagaBalance | null>(null)
  const [empty, setEmpty] = useState(true)
  const [resetKey, setResetKey] = useState(0)

  const loadBalance = useCallback(
    async (refresh = false) => {
      const res = await balanceAction.run((client) =>
        client("GetNagaBalance", { connectionId: connection.id, refresh })
      )
      if (res.ok) setBalance(res.value)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connection.id]
  )

  useEffect(() => {
    if (!isNaga || !connection.hasAccessToken) return
    let cancelled = false
    void balanceAction
      .run((client) => client("GetNagaBalance", { connectionId: connection.id, refresh: false }))
      .then((res) => {
        if (!cancelled && res.ok) setBalance(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNaga, connection.id, connection.hasAccessToken])

  if (!isNaga) return null

  const saveToken = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = formText(event.currentTarget, "accessToken").trim()
    if (!value) return
    const res = await tokenAction.run(
      (client) =>
        client("SetConnectionAccessToken", {
          connectionId: connection.id,
          accessToken: value,
          expectedRowVersion: connection.rowVersion
        }),
      ["connections"]
    )
    if (res.ok) {
      setEmpty(true)
      setResetKey((k) => k + 1)
    }
  }

  const copyApiKeyAsToken = async () => {
    const res = await tokenAction.run(
      (client) =>
        client("SetConnectionAccessToken", {
          connectionId: connection.id,
          accessToken: null,
          useApiKey: true,
          expectedRowVersion: connection.rowVersion
        }),
      ["connections"]
    )
    if (res.ok) {
      setEmpty(true)
      setResetKey((k) => k + 1)
    }
  }

  const clearToken = async () => {
    const res = await tokenAction.run(
      (client) =>
        client("SetConnectionAccessToken", {
          connectionId: connection.id,
          accessToken: null,
          expectedRowVersion: connection.rowVersion
        }),
      ["connections"]
    )
    if (res.ok) setBalance(null)
  }

  return (
    <Card>
      <CardHeader
        title="NagaAI balance & Provisioning Key"
        description={
          connection.hasAccessToken
            ? `Provisioning Key saved${connection.accessTokenHint ? ` (···${connection.accessTokenHint})` : ""}.`
            : "Optional — inference and exact inline billing (usage.charge.cost) already work with your regular API key."
        }
        actions={
          connection.hasAccessToken ? (
            <Button
              hint="Fetches your current NagaAI credit balance and 7-day activity."
              pending={balanceAction.pending}
              onClick={() => void loadBalance(true)}
            >
              Refresh balance
            </Button>
          ) : undefined
        }
      />

      {connection.hasAccessToken && balance && balance.hasProvisioningKey && (
        <div className="mb-4 grid gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm sm:grid-cols-4">
          <div>
            <div className="text-xs text-muted">Available credits</div>
            <div className="font-semibold tabular-nums">
              {balance.availableUsd !== null ? formatCost({ amount: balance.availableUsd, currency: "USD" }) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">7-day spend</div>
            <div className="tabular-nums">
              {balance.recentSpendUsd !== null ? formatCost({ amount: balance.recentSpendUsd, currency: "USD" }) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">7-day requests</div>
            <div className="tabular-nums">
              {balance.recentRequests !== null ? balance.recentRequests.toLocaleString() : "—"}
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
        <div className="mb-4">
          <Alert tone="warning" title="Could not refresh NagaAI balance">
            {balance.error}
          </Alert>
        </div>
      )}

      <p className="mb-4 text-xs text-muted">
        NagaAI separates regular inference API keys (<code className="font-mono">ng-…</code>) from account{" "}
        <strong className="font-medium text-text">Provisioning Keys</strong>. Adding a Provisioning Key is optional and
        unlocks <code className="font-mono">/v1/account/balance</code> and{" "}
        <code className="font-mono">/v1/account/activity</code>. If you connect through a transparent gateway proxy,
        click <strong className="font-medium text-text">Use same as API key</strong>. Encrypted at rest.
      </p>

      <form onSubmit={saveToken} className="flex flex-col gap-3">
        <Field
          label="Provisioning Key (optional)"
          description={
            connection.hasAccessToken
              ? `Saved${connection.accessTokenHint ? ` (ending in ${connection.accessTokenHint})` : ""}. Paste a new key to replace it.`
              : "Paste your NagaAI Provisioning Key."
          }
        >
          <SecretInput
            key={resetKey}
            name="accessToken"
            onEmptyChange={setEmpty}
            placeholder="NagaAI Provisioning Key"
          />
        </Field>
        <ErrorAlert error={tokenAction.error} title="Could not save Provisioning Key" />
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            variant="primary"
            hint="Encrypts and saves the NagaAI Provisioning Key."
            pending={tokenAction.pending}
            disabled={empty}
          >
            {connection.hasAccessToken ? "Replace key" : "Save key"}
          </Button>
          {connection.hasKey && (
            <Button
              hint="Copies this connection's API key into the Provisioning Key slot (for transparent gateway proxies)."
              pending={tokenAction.pending}
              onClick={() => void copyApiKeyAsToken()}
            >
              Use same as API key
            </Button>
          )}
          {connection.hasAccessToken && (
            <Button
              hint="Removes the stored Provisioning Key."
              pending={tokenAction.pending}
              onClick={() => void clearToken()}
            >
              Remove key
            </Button>
          )}
        </div>
      </form>
    </Card>
  )
}

// --- Precision Multi-Toggle Helper --------------------------------------------------

function PrecisionChips({
  selected,
  onChange
}: {
  selected: ReadonlyArray<NagaPrecision>
  onChange: (next: Array<NagaPrecision>) => void
}) {
  const toggle = (p: NagaPrecision) => {
    const exists = selected.includes(p)
    onChange(exists ? selected.filter((x) => x !== p) : [...selected, p])
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {NAGA_PRECISIONS.map((p) => {
        const active = selected.includes(p)
        return (
          <Button
            key={p}
            size="chip"
            variant={active ? "primary" : "ghost"}
            hint={active ? `Remove ${p} precision filter.` : `Allow ${p} weight precision.`}
            onClick={() => toggle(p)}
          >
            {p}
          </Button>
        )
      })}
    </div>
  )
}

// --- 2. Connection-Level NagaAI Routing Settings ------------------------------------

export function NagaConnectionRouting({
  value,
  onChange
}: {
  value: NagaRouting | undefined
  onChange: (next: NagaRouting | undefined) => void
}) {
  const current = value ?? {}
  const merged = mergeNagaRouting(value, undefined).effective

  const update = (patch: Partial<Record<keyof NagaRouting, unknown>>) => {
    onChange(cleanObject({ ...current, ...patch }) as NagaRouting | undefined)
  }

  return (
    <Fieldset
      legend="NagaAI routing & precision defaults"
      about="Controls NagaAI’s provider tie-break strategy, per-meter price ceilings (routing.max_price), weight-precision filter, and passive RouteGuard monitoring."
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Routing strategy"
            about="Which provider NagaAI tries first among those at the same price. Cache is recommended for RP."
          >
            <Select
              items={STRATEGY_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))}
              value={current.strategy ?? "cache"}
              onValueChange={(v) => update({ strategy: v as NagaRoutingStrategy })}
            />
          </Field>
          <Field
            label="Protection level"
            about="Passive monitoring for prompt-cache hits, billing sanity, and refusals."
          >
            <Select
              items={PROTECTION_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))}
              value={current.protection ?? "passive_only"}
              onValueChange={(v) => update({ protection: v as RouteProtectionMode })}
            />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Max input ($/1M)" about="Sent in routing.max_price.input_token.">
            <Input
              value={current.maxPrice?.input !== undefined ? String(current.maxPrice.input) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { input: parseOptionalNonNeg(t) }) })
              }
              placeholder="No cap"
              inputMode="decimal"
            />
          </Field>
          <Field label="Max output ($/1M)" about="Sent in routing.max_price.output_token.">
            <Input
              value={current.maxPrice?.output !== undefined ? String(current.maxPrice.output) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { output: parseOptionalNonNeg(t) }) })
              }
              placeholder="No cap"
              inputMode="decimal"
            />
          </Field>
          <Field label="Max cached in ($/1M)" about="Sent in routing.max_price.cached_input_token.">
            <Input
              value={current.maxPrice?.cacheRead !== undefined ? String(current.maxPrice.cacheRead) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { cacheRead: parseOptionalNonNeg(t) }) })
              }
              placeholder="No cap"
              inputMode="decimal"
            />
          </Field>
          <Field label="Max cache write ($/1M)" about="Sent in routing.max_price.cache_write_input_token.">
            <Input
              value={current.maxPrice?.cacheWrite !== undefined ? String(current.maxPrice.cacheWrite) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { cacheWrite: parseOptionalNonNeg(t) }) })
              }
              placeholder="No cap"
              inputMode="decimal"
            />
          </Field>
        </div>

        <Field
          label="Allowed weight precisions (optional)"
          about="Leave all unchecked to accept any precision, or pick e.g. fp8, bf16, fp16 to avoid heavily quantized providers."
        >
          <PrecisionChips selected={current.precision ?? []} onChange={(precision) => update({ precision })} />
        </Field>

        <div className="flex flex-wrap gap-6">
          <Switch
            checked={current.confirmSuspectedFakeCache !== false}
            onCheckedChange={(checked) => update({ confirmSuspectedFakeCache: checked ? undefined : false })}
          >
            Confirm suspected fake cache
          </Switch>
        </div>

        <Disclosure title="Daily probe budgets" hint="Caps on on-demand verification probes (zero idle spend).">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Max small checks / day">
              <Input
                value={current.maxSmallProbesPerDay !== undefined ? String(current.maxSmallProbesPerDay) : ""}
                onValueChange={(t) => update({ maxSmallProbesPerDay: parseOptionalInt(t, 0) })}
                placeholder={String(merged.maxSmallProbesPerDay)}
                inputMode="numeric"
              />
            </Field>
            <Field label="Max full cache probes / day">
              <Input
                value={current.maxFullProbesPerDay !== undefined ? String(current.maxFullProbesPerDay) : ""}
                onValueChange={(t) => update({ maxFullProbesPerDay: parseOptionalInt(t, 0) })}
                placeholder={String(merged.maxFullProbesPerDay)}
                inputMode="numeric"
              />
            </Field>
            <Field label="Max probe USD / day">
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

// --- 3. Per-Model NagaAI Routing & Health Editor ------------------------------------

export function NagaModelRouting({
  model,
  connectionId,
  connectionRouting,
  value,
  many = false,
  onChange
}: {
  model: Model | null
  connectionId: ConnectionId | undefined
  connectionRouting: NagaRouting | undefined
  value: ModelNagaRouting | undefined
  many?: boolean
  onChange: (next: ModelNagaRouting | undefined) => void
}) {
  const action = useAction()
  const [health, setHealth] = useState<NagaModelHealth | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const current = value ?? {}
  const merged = mergeNagaRouting(connectionRouting, value).effective

  const loadHealth = useCallback(
    async (refresh = false) => {
      if (!connectionId || !model || many) return
      const res = await action.run((client) =>
        client("GetNagaModelHealth", { connectionId, modelKey: model.key, refresh })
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
      .run((client) => client("GetNagaModelHealth", { connectionId, modelKey: model.key, refresh: false }))
      .then((res) => {
        if (!cancelled && res.ok) setHealth(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, model?.key, many])

  const update = (patch: Partial<Record<keyof ModelNagaRouting, unknown>>) => {
    onChange(cleanObject({ ...current, ...patch }) as ModelNagaRouting | undefined)
  }

  const runVerify = async (mode: "obedience" | "full") => {
    if (!connectionId || !model) return
    setBusyKey(`verify:${mode}`)
    const res = await action.run((client) => client("VerifyNagaModel", { connectionId, modelKey: model.key, mode }))
    setBusyKey(null)
    if (res.ok) setHealth(res.value)
  }

  const runReset = async () => {
    if (!connectionId || !model) return
    setBusyKey("reset")
    const res = await action.run((client) =>
      client("ResetRouteGuard", { connectionId, modelKey: model.key, routeId: null })
    )
    if (res.ok) await loadHealth(false)
    setBusyKey(null)
  }

  const v = health ? VERDICT_META[health.verdict] : null

  return (
    <div className="flex flex-col gap-4">
      {!many && model && connectionId && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {health?.availability && (
                <Badge tone={health.availability === "served" ? "success" : "warning"} size="sm">
                  {health.availability}
                </Badge>
              )}
              {v && (
                <Badge tone={v.tone} size="sm">
                  {v.label}
                </Badge>
              )}
              {health?.obeysSystem === true && (
                <Badge tone="success" size="sm">
                  obeys system
                </Badge>
              )}
              {health?.obeysSystem === false && (
                <Badge tone="danger" size="sm">
                  ignores system
                </Badge>
              )}
              {health?.price && (
                <span className="tabular-nums text-text">
                  {formatRate({ amount: health.price.input, currency: "USD" })} in ·{" "}
                  {formatRate({ amount: health.price.cacheRead, currency: "USD" })} cached ·{" "}
                  {formatRate({ amount: health.price.output, currency: "USD" })} out
                  {health.maxPrice && health.maxPrice.input > health.price.input && (
                    <span className="ml-1.5 text-muted">
                      (up to {formatRate({ amount: health.maxPrice.input, currency: "USD" })}/
                      {formatRate({ amount: health.maxPrice.output, currency: "USD" })})
                    </span>
                  )}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                size="chip"
                variant="ghost"
                hint="Runs a tiny ~150t system-prompt obedience check."
                pending={busyKey === "verify:obedience"}
                disabled={busyKey !== null}
                onClick={() => void runVerify("obedience")}
              >
                Check
              </Button>
              <Button
                size="chip"
                variant="ghost"
                hint="Runs a full cold + repeat prompt-cache verification probe."
                pending={busyKey === "verify:full"}
                disabled={busyKey !== null}
                onClick={() => void runVerify("full")}
              >
                Full probe
              </Button>
              {health?.guard && (
                <Button
                  size="chip"
                  variant="ghost"
                  hint="Clears stored RouteGuard verdict and telemetry for this model."
                  pending={busyKey === "reset"}
                  disabled={busyKey !== null}
                  onClick={() => void runReset()}
                >
                  Reset
                </Button>
              )}
              <Button
                size="chip"
                hint="Refreshes live NagaAI catalog pricing and status."
                pending={action.pending}
                onClick={() => void loadHealth(true)}
              >
                Refresh
              </Button>
            </div>
          </div>

          {health?.guard?.reason && <p className="text-xs text-muted">{health.guard.reason}</p>}
          {health?.guard && (health.guard.passive.totalRequests > 0 || health.guard.passive.warmExpected > 0) && (
            <p className="text-[11px] text-muted tabular-nums">
              Traffic: {health.guard.passive.totalRequests} req
              {health.guard.passive.warmExpected > 0
                ? ` · cache ${health.guard.passive.warmHits}/${health.guard.passive.warmExpected}`
                : ""}
            </p>
          )}
          {health && health.issues.length > 0 && (
            <ul className="flex flex-col gap-0.5 text-xs text-warning">
              {health.issues.map((issue, idx) => (
                <li key={idx}>• {issue.text}</li>
              ))}
            </ul>
          )}
          <ErrorAlert error={action.error} title="Could not load NagaAI model status" />
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Routing strategy override">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.strategy})` },
              ...STRATEGY_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))
            ]}
            value={current.strategy ?? "inherit"}
            onValueChange={(v) => update({ strategy: v === "inherit" ? undefined : (v as NagaRoutingStrategy) })}
          />
        </Field>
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
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Max input ($/1M)">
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
        <Field label="Max output ($/1M)">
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
        <Field label="Max cached in ($/1M)">
          <Input
            value={current.maxPrice?.cacheRead !== undefined ? String(current.maxPrice.cacheRead) : ""}
            onValueChange={(t) =>
              update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { cacheRead: parseOptionalNonNeg(t) }) })
            }
            placeholder={
              connectionRouting?.maxPrice?.cacheRead !== undefined
                ? `Inherit ($${connectionRouting.maxPrice.cacheRead})`
                : "No cap"
            }
            inputMode="decimal"
          />
        </Field>
        <Field label="Max cache write ($/1M)">
          <Input
            value={current.maxPrice?.cacheWrite !== undefined ? String(current.maxPrice.cacheWrite) : ""}
            onValueChange={(t) =>
              update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { cacheWrite: parseOptionalNonNeg(t) }) })
            }
            placeholder={
              connectionRouting?.maxPrice?.cacheWrite !== undefined
                ? `Inherit ($${connectionRouting.maxPrice.cacheWrite})`
                : "No cap"
            }
            inputMode="decimal"
          />
        </Field>
      </div>

      <Field
        label="Allowed weight precisions (override)"
        about={
          connectionRouting?.precision?.length
            ? `Connection default: ${connectionRouting.precision.join(", ")}. Select chips here to override.`
            : "Leave unchecked to inherit connection setting (any precision)."
        }
      >
        <PrecisionChips selected={current.precision ?? []} onChange={(precision) => update({ precision })} />
      </Field>
    </div>
  )
}
