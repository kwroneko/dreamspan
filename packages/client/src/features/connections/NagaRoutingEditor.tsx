// NagaAI (naga.ac) balance & optional Provisioning Key card, connection-level routing defaults,
// and per-model pricing, precision, strategy & RouteGuard editor.
import {
  isNagaTarget,
  mergeNagaRouting,
  NAGA_PRECISIONS,
  type ModelNagaRouting,
  type NagaPrecision,
  type NagaRouting,
  type NagaRoutingStrategy
} from "@dreamspan/shared/nagaRouting.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode } from "@dreamspan/shared/routeGuard.ts"
import { type FormEvent, useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, formText, SecretInput } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Card, CardHeader } from "../../ui/Surface.tsx"
import { formatRate } from "../chat/versionMetrics.tsx"
import type { ConnectionSectionProps } from "./connectionSections.ts"
import {
  BalanceMetricsGrid,
  cleanObject,
  formatUsdOrDash,
  MaxPriceGrid,
  ProbeActionButtons,
  ProbeBudgetDisclosure,
  ProbesTodayMetric,
  type ProtectionOption,
  useAccessTokenUpdate,
  useRouterHealth,
  VerdictBadges
} from "./routingShared.tsx"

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

const PROTECTION_OPTIONS: ReadonlyArray<ProtectionOption> = [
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

// --- 1. Balance & Optional Provisioning Key Card ------------------------------------

export function NagaBalanceSection({ connection, providers }: ConnectionSectionProps) {
  const provider = providers.find((p) => p.id === connection.provider)
  const isNaga = isNagaTarget({
    provider: provider?.id ?? connection.provider,
    kind: connection.kind,
    baseUrl: connection.baseUrl
  })
  const { action: tokenAction, updateToken } = useAccessTokenUpdate(connection)
  const [empty, setEmpty] = useState(true)
  const [resetKey, setResetKey] = useState(0)

  const {
    data: balance,
    setData: setBalance,
    load: loadBalance,
    action: balanceAction
  } = useRouterHealth(isNaga && connection.hasAccessToken ? connection.id : null, (client, refresh) =>
    client("GetNagaBalance", { connectionId: connection.id, refresh })
  )

  if (!isNaga) return null

  const saveToken = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = formText(event.currentTarget, "accessToken").trim()
    if (!value) return
    const res = await updateToken(value)
    if (res.ok) {
      setEmpty(true)
      setResetKey((k) => k + 1)
    }
  }

  const copyApiKeyAsToken = async () => {
    const res = await updateToken(null, true)
    if (res.ok) {
      setEmpty(true)
      setResetKey((k) => k + 1)
    }
  }

  const clearToken = async () => {
    const res = await updateToken(null)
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
        <BalanceMetricsGrid
          className="mb-4 grid gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm sm:grid-cols-4"
          items={[
            { label: "Available credits", value: formatUsdOrDash(balance.availableUsd), strong: true },
            { label: "7-day spend", value: formatUsdOrDash(balance.recentSpendUsd) },
            {
              label: "7-day requests",
              value: balance.recentRequests !== null ? balance.recentRequests.toLocaleString() : "—"
            },
            { label: "Probes today", value: <ProbesTodayMetric spendToday={balance.spendToday} shortUnits /> }
          ]}
        />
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
          <MaxPriceGrid
            value={current.maxPrice}
            onChange={(maxPrice) => update({ maxPrice })}
            fields={[
              {
                key: "input",
                label: "Max input ($/1M)",
                about: "Sent in routing.max_price.input_token.",
                placeholder: "No cap"
              },
              {
                key: "output",
                label: "Max output ($/1M)",
                about: "Sent in routing.max_price.output_token.",
                placeholder: "No cap"
              },
              {
                key: "cacheRead",
                label: "Max cached in ($/1M)",
                about: "Sent in routing.max_price.cached_input_token.",
                placeholder: "No cap"
              },
              {
                key: "cacheWrite",
                label: "Max cache write ($/1M)",
                about: "Sent in routing.max_price.cache_write_input_token.",
                placeholder: "No cap"
              }
            ]}
          />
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

        <ProbeBudgetDisclosure current={current} defaults={merged} onPatch={update} />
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
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const current = value ?? {}
  const merged = mergeNagaRouting(connectionRouting, value).effective

  const {
    data: health,
    setData: setHealth,
    load: loadHealth,
    action
  } = useRouterHealth(!many && model && connectionId ? `${connectionId}:${model.key}` : null, (client, refresh) =>
    client("GetNagaModelHealth", { connectionId: connectionId!, modelKey: model!.key, refresh })
  )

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
              <VerdictBadges verdict={health?.verdict} obeysSystem={health?.obeysSystem} />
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
              <ProbeActionButtons
                checkHint="Runs a tiny ~150t system-prompt obedience check."
                fullProbeHint="Runs a full cold + repeat prompt-cache verification probe."
                resetHint="Clears stored RouteGuard verdict and telemetry for this model."
                checkPending={busyKey === "verify:obedience"}
                fullProbePending={busyKey === "verify:full"}
                resetPending={busyKey === "reset"}
                disabled={busyKey !== null}
                showReset={Boolean(health?.guard)}
                onCheck={() => void runVerify("obedience")}
                onFullProbe={() => void runVerify("full")}
                onReset={() => void runReset()}
              />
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
        <MaxPriceGrid
          value={current.maxPrice}
          onChange={(maxPrice) => update({ maxPrice })}
          fields={[
            {
              key: "input",
              label: "Max input ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.input !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.input})`
                  : "No cap"
            },
            {
              key: "output",
              label: "Max output ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.output !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.output})`
                  : "No cap"
            },
            {
              key: "cacheRead",
              label: "Max cached in ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.cacheRead !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.cacheRead})`
                  : "No cap"
            },
            {
              key: "cacheWrite",
              label: "Max cache write ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.cacheWrite !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.cacheWrite})`
                  : "No cap"
            }
          ]}
        />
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
