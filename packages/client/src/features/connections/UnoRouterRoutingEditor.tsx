// UnoRouter connection console, Account Access Token card, connection-level routing defaults,
// and per-model supplier group inspector & override editor (spec/UNOROUTER.md §5).
import type {
  UnoRouterBalance,
  UnoRouterGroupStatus,
  UnoRouterModelHealth,
  UnoRouterOverview
} from "@dreamspan/shared/discountRouterApi.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode, RouteVerdict } from "@dreamspan/shared/routeGuard.ts"
import {
  isUnoRouterTarget,
  mergeUnoRouterRouting,
  shortUnoRouterGroup,
  unoRouterSupplierKey,
  type ModelUnoRouterRouting,
  type UnoRouterIgnoreMode,
  type UnoRouterMaxPrice,
  type UnoRouterRouting,
  type UnoRouterRoutingMode
} from "@dreamspan/shared/unorouterRouting.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, formText, Input, SecretInput } from "../../ui/Field.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Card, CardHeader, Disclosure } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { formatCost, formatRate } from "../chat/versionMetrics.tsx"
import { modelsAtom } from "./data.ts"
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
    description:
      "Recommended. Cheap on-demand system-prompt check (~150t) before first use + free passive cache/billing watch."
  },
  {
    value: "strict_cache",
    label: "Strict cache",
    description: "Also runs a full cold+repeat cache probe (~12k tokens) on untested groups before sending."
  },
  {
    value: "passive_only",
    label: "Passive only",
    description: "Zero probe spend. Judges cache, billing, and refusals strictly from your real traffic."
  },
  {
    value: "off",
    label: "Off",
    description: "Disables RouteGuard vetting and passive quarantine (explicit blocklists and price caps still apply)."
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

const parseCommaList = (text: string): Array<string> => [
  ...new Set(
    text
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  )
]

const formatRelative = (ms: number | null | undefined): string => {
  if (!ms) return ""
  const diffS = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (diffS < 60) return `${diffS}s ago`
  const diffM = Math.round(diffS / 60)
  if (diffM < 60) return `${diffM}m ago`
  const diffH = Math.round(diffM / 60)
  if (diffH < 48) return `${diffH}h ago`
  return `${Math.round(diffH / 24)}d ago`
}

const safeConsentUrl = (url: string | null | undefined): string | null => {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === "https:" && parsed.hostname.endsWith("unorouter.com") ? parsed.toString() : null
  } catch {
    return null
  }
}

const cleanMaxPriceObj = (
  current: UnoRouterMaxPrice | null | undefined,
  patch: { readonly input?: number | undefined; readonly output?: number | undefined }
): UnoRouterMaxPrice | undefined => {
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

/** Comma-separated text input that preserves trailing commas while typing. */
function CommaListInput({
  values,
  onCommit,
  placeholder,
  uppercase = false
}: {
  values: ReadonlyArray<string>
  onCommit: (next: Array<string>) => void
  placeholder: string
  uppercase?: boolean
}) {
  const serialized = values.join(", ")
  const [draft, setDraft] = useState(serialized)
  const [focused, setFocused] = useState(false)
  const displayed = focused ? draft : serialized
  const parse = (raw: string) => {
    const list = parseCommaList(raw)
    return uppercase ? list.map((s) => s.toUpperCase()) : list
  }
  return (
    <Input
      value={displayed}
      onFocus={() => {
        setDraft(serialized)
        setFocused(true)
      }}
      onValueChange={(next) => {
        setDraft(next)
        onCommit(parse(next))
      }}
      onBlur={() => {
        setFocused(false)
        onCommit(parse(draft))
      }}
      placeholder={placeholder}
      autoCapitalize={uppercase ? "characters" : "none"}
      spellCheck={false}
    />
  )
}

// --- 1. Visible Top-Level Account Access Token & Balance Card -----------------------

export function UnoRouterAccessTokenSection({ connection, providers }: ConnectionSectionProps) {
  const provider = providers.find((p) => p.id === connection.provider)
  const isUno = isUnoRouterTarget({
    provider: provider?.id ?? connection.provider,
    kind: connection.kind,
    baseUrl: connection.baseUrl
  })
  const tokenAction = useAction()
  const balanceAction = useAction()
  const [balance, setBalance] = useState<UnoRouterBalance | null>(null)
  const [empty, setEmpty] = useState(true)
  const [resetKey, setResetKey] = useState(0)

  const loadBalance = useCallback(
    async (refresh = false) => {
      const res = await balanceAction.run((client) =>
        client("GetUnoRouterBalance", { connectionId: connection.id, refresh })
      )
      if (res.ok) setBalance(res.value)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connection.id]
  )

  useEffect(() => {
    if (!isUno || !connection.hasKey) return
    let cancelled = false
    void balanceAction
      .run((client) => client("GetUnoRouterBalance", { connectionId: connection.id, refresh: false }))
      .then((res) => {
        if (!cancelled && res.ok) setBalance(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUno, connection.id, connection.hasKey])

  if (!isUno) return null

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
    await tokenAction.run(
      (client) =>
        client("SetConnectionAccessToken", {
          connectionId: connection.id,
          accessToken: null,
          expectedRowVersion: connection.rowVersion
        }),
      ["connections"]
    )
  }

  return (
    <Card>
      <CardHeader
        title="UnoRouter balance & Account Access Token"
        description={
          connection.hasAccessToken
            ? `Account Access Token saved${connection.accessTokenHint ? ` (···${connection.accessTokenHint})` : ""}.`
            : "Optional — routing, failover, and vetting already work with your API key alone."
        }
        actions={
          connection.hasKey ? (
            <Button
              hint="Fetches your current UnoRouter balance and probe spend."
              pending={balanceAction.pending}
              onClick={() => void loadBalance(true)}
            >
              Refresh balance
            </Button>
          ) : undefined
        }
      />

      {balance && (
        <div className="mb-4 grid gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm sm:grid-cols-4">
          <div>
            <div className="text-xs text-muted">Available balance</div>
            <div className="font-semibold tabular-nums">
              {balance.availableUsd !== null ? formatCost({ amount: balance.availableUsd, currency: "USD" }) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">Account spend</div>
            <div className="tabular-nums">
              {balance.accountUsedUsd !== null ? formatCost({ amount: balance.accountUsedUsd, currency: "USD" }) : "—"}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">This key spend</div>
            <div className="tabular-nums">
              {balance.keyUsedUsd !== null ? formatCost({ amount: balance.keyUsedUsd, currency: "USD" }) : "—"}
              {balance.keyName ? <span className="ml-1 text-xs text-muted">({balance.keyName})</span> : null}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">Probes today</div>
            <div className="tabular-nums">
              {formatCost({ amount: balance.spendToday.spendUsdMicros / 1_000_000, currency: "USD" })}{" "}
              <span className="text-xs text-muted">
                ({balance.spendToday.smallProbes} small · {balance.spendToday.fullProbes} full)
              </span>
            </div>
          </div>
        </div>
      )}
      {balance?.error && (
        <div className="mb-4">
          <Alert tone="warning" title="Could not refresh UnoRouter balance">
            {balance.error}
          </Alert>
        </div>
      )}

      <div className="mb-4 flex flex-col gap-2 text-sm text-muted">
        <p>
          Adding your <strong className="font-medium text-text">Account Access Token</strong> is completely optional,
          and unlocks three extra capabilities:
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong className="font-medium text-text">Exact billed USD cost</strong> reconciled from{" "}
            <code className="font-mono text-xs">/api/log/self</code> (matching UnoRouter’s actual ledger charge and
            billed tokens).
          </li>
          <li>
            <strong className="font-medium text-text">Serving group attribution</strong> even when using{" "}
            <code className="font-mono text-xs">Auto</code> routing mode.
          </li>
          <li>
            <strong className="font-medium text-text">Key pin visibility</strong> showing any{" "}
            <code className="font-mono text-xs">group_mapping</code> pins configured on your API key in UnoRouter.
          </li>
        </ul>
        <p className="text-xs">
          How to get it: open{" "}
          <strong className="font-medium text-text">unorouter.com → Settings → Security → API access</strong> (System
          Access Token). Note that UnoRouter allows only <strong className="font-medium text-text">one</strong> active
          Account Access Token per account — generating a new token invalidates any previous one. If you connect through
          a transparent gateway proxy, enter the same gateway API key here. Your token is encrypted at rest.
        </p>
      </div>

      <form onSubmit={saveToken} className="flex flex-col gap-3">
        <Field
          label="Account Access Token (optional)"
          description={
            connection.hasAccessToken
              ? `Saved${connection.accessTokenHint ? ` (ending in ${connection.accessTokenHint})` : ""}. Paste a new token to replace it.`
              : "Paste your UnoRouter System Access Token."
          }
        >
          <SecretInput
            key={resetKey}
            name="accessToken"
            onEmptyChange={setEmpty}
            placeholder="UnoRouter System Access Token"
          />
        </Field>
        <ErrorAlert error={tokenAction.error} title="Could not save Account Access Token" />
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            variant="primary"
            hint="Encrypts and saves the UnoRouter Account Access Token."
            pending={tokenAction.pending}
            disabled={empty}
          >
            {connection.hasAccessToken ? "Replace token" : "Save token"}
          </Button>
          {connection.hasKey && (
            <Button
              hint="Copies this connection's API key into the Account Access Token slot (for transparent gateway proxies)."
              pending={tokenAction.pending}
              onClick={() => void copyApiKeyAsToken()}
            >
              Use same as API key
            </Button>
          )}
          {connection.hasAccessToken && (
            <Button
              hint="Removes the stored Account Access Token."
              pending={tokenAction.pending}
              onClick={() => void clearToken()}
            >
              Remove token
            </Button>
          )}
        </div>
      </form>
    </Card>
  )
}

// --- Shared Group Table (used in both Console & Model Editor) -----------------------

function PricePair({
  input,
  output,
  listInput,
  listOutput,
  discountPct,
  isFree
}: {
  input: number
  output: number
  listInput?: number | null | undefined
  listOutput?: number | null | undefined
  discountPct?: number | null | undefined
  isFree?: boolean | undefined
}) {
  if (isFree || (input === 0 && output === 0)) {
    return (
      <Badge tone="success" size="sm">
        Free
      </Badge>
    )
  }
  const hasDiscount =
    listInput != null && listOutput != null && listInput > 0 && (input < listInput - 1e-6 || output < listOutput - 1e-6)
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
      {hasDiscount && (
        <span className="text-xs text-muted line-through">
          {formatRate({ amount: listInput, currency: "USD" })} / {formatRate({ amount: listOutput, currency: "USD" })}
        </span>
      )}
      <span className="font-medium text-text">
        {formatRate({ amount: input, currency: "USD" })} / {formatRate({ amount: output, currency: "USD" })}
      </span>
      {discountPct != null && discountPct > 0 && (
        <Badge tone="success" size="sm">
          -{discountPct}%
        </Badge>
      )}
      {discountPct != null && discountPct < 0 && (
        <Badge tone="warning" size="sm">
          +{Math.abs(discountPct)}%
        </Badge>
      )}
    </span>
  )
}

function SupplierGroupsTable({
  health,
  connectionId,
  onHealthUpdated,
  modelActions
}: {
  health: UnoRouterModelHealth
  connectionId: ConnectionId
  onHealthUpdated: (next: UnoRouterModelHealth) => void
  /** Optional pin/prefer callbacks when rendered inside ModelSettingsEditor. */
  modelActions?: {
    readonly pinnedGroup: string | null
    readonly preferredGroups: ReadonlyArray<string>
    readonly onPin: (group: string | null) => void
    readonly onPrefer: (group: string) => void
  }
}) {
  const action = useAction()
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const runVerify = async (group: string, mode: "obedience" | "full") => {
    setBusyKey(`verify:${group}:${mode}`)
    const res = await action.run((client) =>
      client("VerifyUnoRouterGroup", { connectionId, modelKey: health.modelKey, group, mode })
    )
    setBusyKey(null)
    if (res.ok) onHealthUpdated(res.value)
  }

  const runReset = async (group: string) => {
    setBusyKey(`reset:${group}`)
    const res = await action.run((client) =>
      client("ResetRouteGuard", { connectionId, modelKey: health.modelKey, routeId: group })
    )
    if (res.ok) {
      const fresh = await action.run((client) =>
        client("GetUnoRouterModelHealth", { connectionId, modelKey: health.modelKey, refresh: false })
      )
      if (fresh.ok) onHealthUpdated(fresh.value)
    }
    setBusyKey(null)
  }

  const runBlock = async (group: string, scope: "group" | "supplier") => {
    setBusyKey(`block:${scope}:${group}`)
    const res = await action.run(
      (client) =>
        client("BlockUnoRouterRoute", {
          connectionId,
          modelId: health.modelId,
          modelKey: health.modelKey,
          group,
          scope
        }),
      ["connections", "models"]
    )
    if (res.ok) {
      const fresh = await action.run((client) =>
        client("GetUnoRouterModelHealth", { connectionId, modelKey: health.modelKey, refresh: false })
      )
      if (fresh.ok) onHealthUpdated(fresh.value)
    }
    setBusyKey(null)
  }

  const runUnblock = async (group: string, blockedEntry: string) => {
    setBusyKey(`unblock:${group}`)
    // Unblock from both model and connection blocklists if present.
    await action.run(
      (client) =>
        client("SetProviderRouteBlock", {
          connectionId,
          modelId: health.modelId,
          modelKey: health.modelKey,
          route: group,
          scope: "model",
          action: "unblock",
          entry: blockedEntry
        }),
      ["connections", "models"]
    )
    await action.run(
      (client) =>
        client("SetProviderRouteBlock", {
          connectionId,
          modelId: health.modelId,
          modelKey: health.modelKey,
          route: group,
          scope: "connection",
          action: "unblock",
          entry: blockedEntry
        }),
      ["connections", "models"]
    )
    const fresh = await action.run((client) =>
      client("GetUnoRouterModelHealth", { connectionId, modelKey: health.modelKey, refresh: false })
    )
    if (fresh.ok) onHealthUpdated(fresh.value)
    setBusyKey(null)
  }

  if (health.groups.length === 0) {
    return <p className="text-sm text-muted">No supplier groups currently listed for this model on UnoRouter.</p>
  }

  return (
    <div className="flex flex-col gap-2">
      <ErrorAlert error={action.error} title="Action failed" />
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-border bg-surface-raised text-muted">
              <th className="px-2.5 py-2 font-medium">Supplier group</th>
              <th className="px-2.5 py-2 font-medium">Price / 1M (in / cached / out)</th>
              <th className="px-2.5 py-2 font-medium">Status & telemetry</th>
              <th className="px-2.5 py-2 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {health.groups.map((row: UnoRouterGroupStatus) => {
              const v = VERDICT_META[row.verdict]
              const guard = row.guard
              const passive = guard?.passive
              const meta = row.info.providerMeta
              const consentUrl = safeConsentUrl(passive?.consentRequired?.url)
              const supplier =
                row.info.supplierKey ?? unoRouterSupplierKey(row.info.group, health.modelKey) ?? row.info.group
              const isPinned = modelActions?.pinnedGroup === row.info.group
              const isPreferred = modelActions?.preferredGroups.includes(row.info.group) ?? false
              const blockedReason = row.reasons.find((r) => r.startsWith('Blocked by "'))
              const blockedMatch = blockedReason ? (/^Blocked by "(.+)"$/.exec(blockedReason)?.[1] ?? null) : null
              return (
                <tr key={row.info.group} className={row.eligible ? "" : "opacity-70"}>
                  <td className="px-2.5 py-2 align-top">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="font-mono font-medium text-text">{shortUnoRouterGroup(row.info.group)}</span>
                      {row.serving && (
                        <Badge tone="accent" size="sm">
                          serving
                        </Badge>
                      )}
                      {row.sticky && (
                        <Badge tone="neutral" size="sm">
                          sticky
                        </Badge>
                      )}
                      {row.pinnedOnKey && (
                        <Badge tone="accent" size="sm">
                          key-pinned
                        </Badge>
                      )}
                      {row.coolingDown && (
                        <Badge tone="warning" size="sm">
                          cooldown
                        </Badge>
                      )}
                      {!row.eligible && (
                        <Badge tone="danger" size="sm">
                          excluded
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted">
                      <span>{row.info.group}</span>
                      {meta?.seatCountry && <Badge size="sm">{meta.seatCountry}</Badge>}
                      {meta?.prompts && (
                        <Badge tone={meta.prompts.toLowerCase().includes("not") ? "success" : "neutral"} size="sm">
                          {meta.prompts}
                        </Badge>
                      )}
                      {meta?.unsafeThirdCountry && (
                        <Badge tone="warning" size="sm">
                          third-country
                        </Badge>
                      )}
                      {passive?.consentRequired && (
                        <Badge tone="warning" size="sm">
                          consent
                        </Badge>
                      )}
                    </div>
                  </td>

                  <td className="px-2.5 py-2 align-top whitespace-nowrap tabular-nums">
                    <div>
                      <span className="font-medium text-text">
                        {formatRate({ amount: row.info.price.input, currency: "USD" })}
                      </span>
                      <span className="text-muted"> / </span>
                      <span>{formatRate({ amount: row.info.price.cacheRead, currency: "USD" })}</span>
                      <span className="text-muted"> / </span>
                      <span className="font-medium text-text">
                        {formatRate({ amount: row.info.price.output, currency: "USD" })}
                      </span>
                    </div>
                    {row.info.discountPct !== null && (
                      <div className="mt-0.5 text-[11px] text-muted">
                        {row.info.discountPct > 0
                          ? `${row.info.discountPct}% off list`
                          : row.info.discountPct < 0
                            ? `${Math.abs(row.info.discountPct)}% above list`
                            : "At list price"}
                      </div>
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
                      {row.unconfirmedObedienceFailure && (
                        <Badge tone="warning" size="sm">
                          1st check failed
                        </Badge>
                      )}
                      {row.elevatedRefusals && (
                        <Badge tone="warning" size="sm">
                          elevated refusals
                        </Badge>
                      )}
                      {row.supplierWarned && (
                        <Tooltip label={row.supplierWarned}>
                          <span>
                            <Badge tone="warning" size="sm">
                              supplier warned
                            </Badge>
                          </span>
                        </Tooltip>
                      )}
                    </div>
                    {guard?.reason && <p className="mt-1 text-[11px] text-muted">{guard.reason}</p>}
                    {row.reasons.length > 0 && (
                      <p className="mt-0.5 text-[11px] text-warning">{row.reasons.join(" · ")}</p>
                    )}
                    {passive && (passive.totalRequests > 0 || passive.warmExpected > 0) && (
                      <p className="mt-0.5 text-[11px] text-muted tabular-nums">
                        Traffic: {passive.totalRequests} req
                        {passive.warmExpected > 0 ? ` · cache ${passive.warmHits}/${passive.warmExpected}` : ""}
                        {passive.hardRefusals + passive.softRefusals > 0
                          ? ` · refusals ${passive.hardRefusals}h/${passive.softRefusals}s${passive.differentialRefusals > 0 ? ` (${passive.differentialRefusals} diff)` : ""}`
                          : ""}
                        {guard?.updatedAt ? ` · ${formatRelative(guard.updatedAt)}` : ""}
                      </p>
                    )}
                    {consentUrl && (
                      <p className="mt-0.5 text-[11px]">
                        <a
                          href={consentUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-accent underline underline-offset-2"
                        >
                          Grant provider consent on UnoRouter ↗
                        </a>
                      </p>
                    )}
                  </td>

                  <td className="px-2.5 py-2 align-top text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      {modelActions && (
                        <>
                          <Button
                            size="chip"
                            variant={isPinned ? "primary" : "ghost"}
                            hint={isPinned ? "Unpin this group." : "Pin this model exclusively to this supplier group."}
                            onClick={() => modelActions.onPin(isPinned ? null : row.info.group)}
                          >
                            {isPinned ? "Pinned" : "Pin"}
                          </Button>
                          {!isPinned && (
                            <Button
                              size="chip"
                              variant={isPreferred ? "secondary" : "ghost"}
                              hint="Put this group first in preferred order."
                              onClick={() => modelActions.onPrefer(row.info.group)}
                            >
                              {isPreferred ? "Preferred" : "Prefer"}
                            </Button>
                          )}
                        </>
                      )}
                      <Button
                        size="chip"
                        variant="ghost"
                        hint="Runs a tiny ~150t system-prompt obedience check (~$0.0002)."
                        pending={busyKey === `verify:${row.info.group}:obedience`}
                        disabled={busyKey !== null}
                        onClick={() => void runVerify(row.info.group, "obedience")}
                      >
                        Check
                      </Button>
                      <Button
                        size="chip"
                        variant="ghost"
                        hint="Runs a full cold + repeat cache verification probe (~12k tokens)."
                        pending={busyKey === `verify:${row.info.group}:full`}
                        disabled={busyKey !== null}
                        onClick={() => void runVerify(row.info.group, "full")}
                      >
                        Full probe
                      </Button>
                      {blockedMatch ? (
                        <Button
                          size="chip"
                          variant="secondary"
                          hint={`Removes "${blockedMatch}" from your blocklist.`}
                          pending={busyKey === `unblock:${row.info.group}`}
                          disabled={busyKey !== null}
                          onClick={() => void runUnblock(row.info.group, blockedMatch)}
                        >
                          Unblock
                        </Button>
                      ) : (
                        <>
                          <Button
                            size="chip"
                            variant="ghost"
                            hint={`Blocks ${row.info.group} for ${health.modelKey}.`}
                            pending={busyKey === `block:group:${row.info.group}`}
                            disabled={busyKey !== null}
                            onClick={() => void runBlock(row.info.group, "group")}
                          >
                            Block
                          </Button>
                          <Button
                            size="chip"
                            variant="ghost"
                            hint={`Blocks supplier "${supplier}" across all models on this connection.`}
                            pending={busyKey === `block:supplier:${row.info.group}`}
                            disabled={busyKey !== null}
                            onClick={() => void runBlock(row.info.group, "supplier")}
                          >
                            Block {shortUnoRouterGroup(supplier)}
                          </Button>
                        </>
                      )}
                      {guard && (
                        <Button
                          size="chip"
                          variant="ghost"
                          hint="Clears stored verdict, cooldown, and telemetry for this group."
                          pending={busyKey === `reset:${row.info.group}`}
                          disabled={busyKey !== null}
                          onClick={() => void runReset(row.info.group)}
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
    </div>
  )
}

// --- 2. Dynamic UnoRouter Console on Connection Detail Page -------------------------

export function UnoRouterHealthPanel({ connection, providers }: ConnectionSectionProps) {
  const provider = providers.find((p) => p.id === connection.provider)
  const isUno = isUnoRouterTarget({
    provider: provider?.id ?? connection.provider,
    kind: connection.kind,
    baseUrl: connection.baseUrl
  })
  const action = useAction()
  const modelsRes = useAtomValue(modelsAtom(connection.id, true))
  const listedModels: ReadonlyArray<Model> = AsyncResult.isSuccess(modelsRes) ? modelsRes.value : []

  const [overview, setOverview] = useState<UnoRouterOverview | null>(null)
  const [extraModels, setExtraModels] = useState<ReadonlyArray<string>>([])
  const [inspectInput, setInspectInput] = useState("")
  const [filter, setFilter] = useState<"all" | "issues">("all")
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({})

  const load = useCallback(
    async (refresh = false, extras: ReadonlyArray<string> = extraModels) => {
      const res = await action.run((client) =>
        client("GetUnoRouterOverview", {
          connectionId: connection.id,
          refresh,
          extraModels: [...extras]
        })
      )
      if (res.ok) setOverview(res.value)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connection.id, extraModels]
  )

  useEffect(() => {
    if (!isUno || !connection.hasKey) return
    let cancelled = false
    void action
      .run((client) =>
        client("GetUnoRouterOverview", {
          connectionId: connection.id,
          refresh: false,
          extraModels: []
        })
      )
      .then((res) => {
        if (!cancelled && res.ok) setOverview(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUno, connection.id, connection.hasKey])

  const inspectModel = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const key = inspectInput.trim()
    if (!key) return
    const nextExtras = extraModels.includes(key) ? extraModels : [key, ...extraModels]
    setExtraModels(nextExtras)
    setExpanded((prev) => ({ ...prev, [key]: true }))
    setInspectInput("")
    await load(false, nextExtras)
  }

  const updateOne = (next: UnoRouterModelHealth) => {
    setOverview((prev) => {
      if (!prev) return prev
      const exists = prev.models.some((m) => m.modelKey === next.modelKey)
      return {
        ...prev,
        models: exists ? prev.models.map((m) => (m.modelKey === next.modelKey ? next : m)) : [next, ...prev.models]
      }
    })
  }

  const visibleModels = useMemo(() => {
    const list = overview?.models ?? []
    if (filter === "issues") return list.filter((m) => m.issues.length > 0 || !m.online)
    return list
  }, [overview, filter])

  if (!isUno) return null

  return (
    <Card>
      <CardHeader
        title="UnoRouter supplier health & pricing"
        description={
          overview
            ? `${overview.models.length} model${overview.models.length === 1 ? "" : "s"} inspected · probes today: ${overview.spendToday.smallProbes}/${overview.maxSmallProbesPerDay} small, ${overview.spendToday.fullProbes}/${overview.maxFullProbesPerDay} full (${formatCost({ amount: overview.spendToday.spendUsdMicros / 1_000_000, currency: "USD" })} / ${formatCost({ amount: overview.maxProbeUsdPerDay, currency: "USD" })})`
            : "Live supplier groups, effective discounts vs. list price, vetting status, and detected issues for any model."
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<"all" | "issues">
              label="Filter models"
              size="compact"
              value={filter}
              onValueChange={setFilter}
              options={[
                { value: "all", label: "All" },
                { value: "issues", label: "With issues" }
              ]}
            />
            <Button
              hint="Re-fetches live UnoRouter catalog & supplier groups for all shown models."
              pending={action.pending}
              onClick={() => void load(true)}
            >
              Refresh
            </Button>
          </div>
        }
      />

      <form onSubmit={inspectModel} className="mb-4 flex flex-wrap items-end gap-2">
        <div className="min-w-56 flex-1">
          <Field
            label="Inspect any model"
            description="Type or select any model key on UnoRouter to inspect its supplier groups."
          >
            <Input
              value={inspectInput}
              onValueChange={setInspectInput}
              placeholder="e.g. claude-sonnet-4-6, glm-5.4, deepseek-r1"
              list={`unorouter-models-${connection.id}`}
              autoCapitalize="none"
              spellCheck={false}
            />
            <datalist id={`unorouter-models-${connection.id}`}>
              {listedModels.map((m) => (
                <option key={m.id} value={m.key} />
              ))}
            </datalist>
          </Field>
        </div>
        <Button
          type="submit"
          hint="Inspects this model’s UnoRouter supplier groups and pricing."
          disabled={!inspectInput.trim()}
          pending={action.pending}
        >
          Inspect
        </Button>
      </form>

      <ErrorAlert error={action.error} title="Could not load UnoRouter health" />

      {overview && visibleModels.length === 0 && (
        <p className="text-sm text-muted">
          {filter === "issues"
            ? "No issues detected on inspected models."
            : "No recently used or inspected models yet. Use a UnoRouter model in chat or type any model key above to inspect its live supplier groups."}
        </p>
      )}

      <div className="flex flex-col gap-3">
        {visibleModels.map((model) => {
          const isOpen = expanded[model.modelKey] ?? model.issues.length > 0
          return (
            <div key={model.modelKey} className="rounded-md border border-border bg-surface-raised p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-text">{model.modelName ?? model.modelKey}</span>
                    {model.modelName && model.modelName !== model.modelKey && (
                      <span className="font-mono text-xs text-muted">{model.modelKey}</span>
                    )}
                    <Badge tone={model.online ? "success" : "danger"} size="sm">
                      {model.online ? `${model.groups.length} groups` : "offline"}
                    </Badge>
                    {model.currentGroup && (
                      <Badge tone="accent" size="sm">
                        {shortUnoRouterGroup(model.currentGroup)}
                      </Badge>
                    )}
                    <Badge size="sm">{model.routingMode}</Badge>
                  </div>
                  <div className="text-xs">
                    {model.currentPrice ? (
                      <PricePair
                        input={model.currentPrice.input}
                        output={model.currentPrice.output}
                        listInput={model.listPrice?.input}
                        listOutput={model.listPrice?.output}
                        discountPct={model.discountPct}
                        isFree={model.isFree}
                      />
                    ) : model.listPrice ? (
                      <PricePair input={model.listPrice.input} output={model.listPrice.output} isFree={model.isFree} />
                    ) : (
                      <span className="text-muted">No active price</span>
                    )}
                  </div>
                </div>
                <Button
                  size="chip"
                  variant="ghost"
                  hint={isOpen ? "Hide supplier groups table." : "Show supplier groups table."}
                  onClick={() => setExpanded((prev) => ({ ...prev, [model.modelKey]: !isOpen }))}
                >
                  {isOpen ? "Hide groups" : `Groups (${model.groups.length})`}
                </Button>
              </div>

              {model.issues.length > 0 && (
                <ul className="mt-2 flex flex-col gap-1">
                  {model.issues.map((issue, idx) => (
                    <li
                      key={idx}
                      className={`text-xs ${
                        issue.level === "error"
                          ? "text-danger"
                          : issue.level === "warning"
                            ? "text-warning"
                            : "text-muted"
                      }`}
                    >
                      • {issue.text}
                    </li>
                  ))}
                </ul>
              )}

              {isOpen && (
                <div className="mt-3">
                  <SupplierGroupsTable health={model} connectionId={connection.id} onHealthUpdated={updateOne} />
                </div>
              )}
            </div>
          )
        })}
      </div>
    </Card>
  )
}

// --- 3. Connection-Level UnoRouter Routing & RouteGuard Settings --------------------

// A narrow editor can sit inside a wide window. Keep inputs aligned even when a label wraps.
const limitGrid = "grid items-end gap-3 @min-[19rem]:grid-cols-2 @2xl:grid-cols-4"

export function UnoRouterConnectionRouting({
  value,
  onChange
}: {
  value: UnoRouterRouting | undefined
  onChange: (next: UnoRouterRouting | undefined) => void
}) {
  const current = value ?? {}
  const merged = mergeUnoRouterRouting(value, undefined).effective

  const update = (patch: Partial<Record<keyof UnoRouterRouting, unknown>>) => {
    onChange(cleanObject({ ...current, ...patch }) as UnoRouterRouting | undefined)
  }

  return (
    <Fieldset
      legend="UnoRouter routing & RouteGuard"
      about="Controls supplier-group pinning (X-Group), price caps, client-side failover, and zero-idle-spend quality protection."
    >
      <div className="@container flex flex-col gap-4">
        <div className="grid gap-3 @md:grid-cols-2">
          <Field
            label="Routing mode"
            about="Managed pins each request to the best eligible supplier group via X-Group with client-side failover. Auto lets UnoRouter pick."
          >
            <Segmented<UnoRouterRoutingMode>
              label="UnoRouter routing mode"
              className="w-full! [&>button]:h-7.5! [&>button]:flex-auto [&>button]:justify-center"
              value={current.routingMode ?? "managed"}
              onValueChange={(routingMode) => update({ routingMode })}
              options={[
                {
                  value: "managed",
                  label: "Managed (X-Group)",
                  description: "Pins each request to the cheapest vetted group and fails over pre-first-token."
                },
                {
                  value: "auto",
                  label: "Auto",
                  description: "Omits X-Group and lets UnoRouter route using your account/key defaults."
                }
              ]}
            />
          </Field>

          <Field label="Protection level" about="How RouteGuard vets supplier groups before and during traffic.">
            <Select
              items={PROTECTION_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))}
              value={current.protection ?? "passive_obedience"}
              onValueChange={(v) => update({ protection: v as RouteProtectionMode })}
            />
          </Field>
        </div>

        <div className={limitGrid}>
          <Field
            label="Min discount (%)"
            about="Optional. Leave empty (Off) to allow all prices, or set e.g. 20 to refuse groups less than 20% below vendor list price."
          >
            <Input
              fullWidth
              value={current.minDiscountPct !== undefined ? String(current.minDiscountPct) : ""}
              onValueChange={(t) => update({ minDiscountPct: parseOptionalNonNeg(t) })}
              placeholder="Off"
              inputMode="decimal"
            />
          </Field>
          <Field label="Max input ($/1M)" about="Optional hard ceiling on input price per million tokens.">
            <Input
              fullWidth
              value={current.maxPrice?.input !== undefined ? String(current.maxPrice.input) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { input: parseOptionalNonNeg(t) }) })
              }
              placeholder="No limit"
              inputMode="decimal"
            />
          </Field>
          <Field label="Max output ($/1M)" about="Optional hard ceiling on output price per million tokens.">
            <Input
              fullWidth
              value={current.maxPrice?.output !== undefined ? String(current.maxPrice.output) : ""}
              onValueChange={(t) =>
                update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { output: parseOptionalNonNeg(t) }) })
              }
              placeholder="No limit"
              inputMode="decimal"
            />
          </Field>
          <Field
            label="Max failover (×)"
            about="Maximum price multiple over the cheapest eligible group that failover may pick (default 1.5×)."
          >
            <Input
              fullWidth
              value={current.maxPriceFactor !== undefined ? String(current.maxPriceFactor) : ""}
              onValueChange={(t) => update({ maxPriceFactor: parseOptionalNonNeg(t) })}
              placeholder={String(merged.maxPriceFactor)}
              inputMode="decimal"
            />
          </Field>
        </div>

        <div className="grid items-end gap-3 @md:grid-cols-2">
          <Field
            label="Blocked groups or suppliers"
            about="Comma-separated group names or supplier prefixes excluded across all models."
          >
            <CommaListInput
              values={current.ignore ?? []}
              onCommit={(ignore) => update({ ignore })}
              placeholder="e.g. a7-supplier-id-883-6915, bad-group"
            />
          </Field>
          <Field
            label="Excluded countries"
            about="Optional comma-separated ISO seat country codes to exclude (e.g. CN, ID)."
          >
            <CommaListInput
              values={current.excludeCountries ?? []}
              onCommit={(excludeCountries) => update({ excludeCountries })}
              placeholder="e.g. CN, ID"
              uppercase
            />
          </Field>
        </div>

        <div className="flex flex-wrap gap-6">
          <Switch
            checked={current.allowNoCacheFallback !== false}
            onCheckedChange={(checked) => update({ allowNoCacheFallback: checked ? undefined : false })}
          >
            Allow no-cache fallback
          </Switch>
          <Switch
            checked={current.confirmSuspectedFakeCache !== false}
            onCheckedChange={(checked) => update({ confirmSuspectedFakeCache: checked ? undefined : false })}
          >
            Confirm suspected fake cache
          </Switch>
        </div>

        <Disclosure
          className="[&>div]:pl-0"
          title="Daily probe limits and prompt checks"
          hint="Caps on on-demand verification probes (zero idle spend)."
        >
          <div className={limitGrid}>
            <Field
              label="Checks / day"
              about="Maximum small checks per day. Default 40. About 150 tokens each (~$0.0002)."
            >
              <Input
                fullWidth
                value={current.maxSmallProbesPerDay !== undefined ? String(current.maxSmallProbesPerDay) : ""}
                onValueChange={(t) => update({ maxSmallProbesPerDay: parseOptionalInt(t, 0) })}
                placeholder={String(merged.maxSmallProbesPerDay)}
                inputMode="numeric"
              />
            </Field>
            <Field label="Full probes / day" about="Default 15. ~12k tokens each.">
              <Input
                fullWidth
                value={current.maxFullProbesPerDay !== undefined ? String(current.maxFullProbesPerDay) : ""}
                onValueChange={(t) => update({ maxFullProbesPerDay: parseOptionalInt(t, 0) })}
                placeholder={String(merged.maxFullProbesPerDay)}
                inputMode="numeric"
              />
            </Field>
            <Field label="Budget ($ / day)" about="Default $0.25 hard daily cap on all probe spend.">
              <Input
                fullWidth
                value={current.maxProbeUsdPerDay !== undefined ? String(current.maxProbeUsdPerDay) : ""}
                onValueChange={(t) => update({ maxProbeUsdPerDay: parseOptionalNonNeg(t) })}
                placeholder={String(merged.maxProbeUsdPerDay)}
                inputMode="decimal"
              />
            </Field>
            <Field
              label="Probe at (tokens)"
              about="Run a full cache probe on untested expensive models for prompts at or above this token count. Zero turns it off."
            >
              <Input
                fullWidth
                value={
                  current.preVerifyLargePromptTokens !== undefined ? String(current.preVerifyLargePromptTokens) : ""
                }
                onValueChange={(t) => update({ preVerifyLargePromptTokens: parseOptionalInt(t, 0) })}
                placeholder="Off"
                inputMode="numeric"
              />
            </Field>
          </div>
        </Disclosure>
      </div>
    </Fieldset>
  )
}

// --- 4. Per-Model UnoRouter Routing Editor (Promoted Top-Level in ModelSettingsEditor) ---

export function UnoRouterModelRouting({
  model,
  connectionId,
  connectionRouting,
  value,
  many = false,
  onChange
}: {
  model: Model | null
  connectionId: ConnectionId | undefined
  connectionRouting: UnoRouterRouting | undefined
  value: ModelUnoRouterRouting | undefined
  many?: boolean
  onChange: (next: ModelUnoRouterRouting | undefined) => void
}) {
  const action = useAction()
  const [health, setHealth] = useState<UnoRouterModelHealth | null>(null)
  const current = value ?? {}
  const merged = mergeUnoRouterRouting(connectionRouting, value)

  const loadHealth = useCallback(
    async (refresh = false) => {
      if (!connectionId || !model || many) return
      const res = await action.run((client) =>
        client("GetUnoRouterModelHealth", { connectionId, modelKey: model.key, refresh })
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
      .run((client) => client("GetUnoRouterModelHealth", { connectionId, modelKey: model.key, refresh: false }))
      .then((res) => {
        if (!cancelled && res.ok) setHealth(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, model?.key, many])

  const update = (patch: Partial<Record<keyof ModelUnoRouterRouting, unknown>>) => {
    onChange(cleanObject({ ...current, ...patch }) as ModelUnoRouterRouting | undefined)
  }

  const pinnedGroup = current.only && current.only.length === 1 ? current.only[0]! : null

  return (
    <div className="@container flex flex-col gap-4">
      {!many && model && connectionId && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm">
              {health?.currentPrice ? (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span className="text-muted">Serving:</span>
                  {health.currentGroup && (
                    <Badge tone="accent" size="sm">
                      {shortUnoRouterGroup(health.currentGroup)}
                    </Badge>
                  )}
                  <PricePair
                    input={health.currentPrice.input}
                    output={health.currentPrice.output}
                    listInput={health.listPrice?.input}
                    listOutput={health.listPrice?.output}
                    discountPct={health.discountPct}
                    isFree={health.isFree}
                  />
                </span>
              ) : (
                <span className="text-muted">Live UnoRouter supplier groups</span>
              )}
            </div>
            <Button
              size="chip"
              hint="Refreshes live UnoRouter supplier groups, prices, and verdicts for this model."
              pending={action.pending}
              onClick={() => void loadHealth(true)}
            >
              Refresh groups
            </Button>
          </div>

          <ErrorAlert error={action.error} title="Could not load UnoRouter supplier groups" />

          {health && health.issues.length > 0 && (
            <Alert tone={health.issues.some((i) => i.level === "error") ? "danger" : "warning"} title="Routing notices">
              <ul className="flex flex-col gap-0.5 text-xs">
                {health.issues.map((issue, idx) => (
                  <li key={idx}>• {issue.text}</li>
                ))}
              </ul>
            </Alert>
          )}

          {health && (
            <SupplierGroupsTable
              health={health}
              connectionId={connectionId}
              onHealthUpdated={setHealth}
              modelActions={{
                pinnedGroup,
                preferredGroups: current.order ?? [],
                onPin: (group) => update({ only: group ? [group] : undefined }),
                onPrefer: (group) => {
                  const rest = (current.order ?? []).filter((g) => g !== group)
                  update({ order: [group, ...rest] })
                }
              }}
            />
          )}
        </div>
      )}

      <div className="grid items-end gap-3 @md:grid-cols-2">
        <Field label="Routing mode override" about="Inherits the connection’s routing mode unless overridden here.">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.effective.routingMode})` },
              { value: "managed", label: "Managed (X-Group + RouteGuard)" },
              { value: "auto", label: "Auto (UnoRouter default)" }
            ]}
            value={current.routingMode ?? "inherit"}
            onValueChange={(v) => update({ routingMode: v === "inherit" ? undefined : (v as UnoRouterRoutingMode) })}
          />
        </Field>
        <Field label="Protection override" about="Inherits the connection’s RouteGuard level unless overridden here.">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.effective.protection})` },
              ...PROTECTION_OPTIONS.map((o) => ({ value: o.value, label: o.label, description: o.description }))
            ]}
            value={current.protection ?? "inherit"}
            onValueChange={(v) => update({ protection: v === "inherit" ? undefined : (v as RouteProtectionMode) })}
          />
        </Field>
      </div>

      <div className="grid items-end gap-3 @md:grid-cols-2">
        <Field label="Allowed groups only (pin)" about="Comma-separated group names. Empty allows any eligible group.">
          <CommaListInput
            values={current.only ?? []}
            onCommit={(only) => update({ only })}
            placeholder="Any eligible group"
          />
        </Field>
        <Field label="Preferred group order" about="Comma-separated groups to prefer ahead of others when eligible.">
          <CommaListInput
            values={current.order ?? []}
            onCommit={(order) => update({ order })}
            placeholder="Cheapest vetted first"
          />
        </Field>
      </div>

      <div className="grid items-end gap-3 @lg:grid-cols-[1fr_auto]">
        <Field
          label="Blocked groups / suppliers (model)"
          about="Excluded for this model. Choose Extend to add to the connection’s blocklist, or Replace to override it."
        >
          <CommaListInput
            values={current.ignore ?? []}
            onCommit={(ignore) => update({ ignore })}
            placeholder={
              connectionRouting?.ignore?.length ? `Connection blocks: ${connectionRouting.ignore.join(", ")}` : "None"
            }
          />
        </Field>
        <Field label="Blocklist mode">
          <Segmented<UnoRouterIgnoreMode>
            label="Model blocklist mode"
            value={current.ignoreMode ?? "extend"}
            onValueChange={(ignoreMode) => update({ ignoreMode: ignoreMode === "extend" ? undefined : ignoreMode })}
            options={[
              { value: "extend", label: "Extend", description: "Combines with connection blocklist." },
              { value: "replace", label: "Replace", description: "Replaces connection blocklist for this model." }
            ]}
          />
        </Field>
      </div>

      <div className={limitGrid}>
        <Field label="Min discount (%)" about="Overrides the connection’s minimum discount % for this model.">
          <Input
            fullWidth
            value={
              current.minDiscountPct !== undefined && current.minDiscountPct !== null
                ? String(current.minDiscountPct)
                : ""
            }
            onValueChange={(t) => update({ minDiscountPct: parseOptionalNonNeg(t) })}
            placeholder={
              connectionRouting?.minDiscountPct !== undefined ? `Inherit (${connectionRouting.minDiscountPct}%)` : "Off"
            }
            inputMode="decimal"
          />
        </Field>
        <Field label="Max input ($/1M)">
          <Input
            fullWidth
            value={current.maxPrice?.input !== undefined ? String(current.maxPrice.input) : ""}
            onValueChange={(t) =>
              update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { input: parseOptionalNonNeg(t) }) })
            }
            placeholder={
              connectionRouting?.maxPrice?.input !== undefined
                ? `Inherit ($${connectionRouting.maxPrice.input})`
                : "No limit"
            }
            inputMode="decimal"
          />
        </Field>
        <Field label="Max output ($/1M)">
          <Input
            fullWidth
            value={current.maxPrice?.output !== undefined ? String(current.maxPrice.output) : ""}
            onValueChange={(t) =>
              update({ maxPrice: cleanMaxPriceObj(current.maxPrice, { output: parseOptionalNonNeg(t) }) })
            }
            placeholder={
              connectionRouting?.maxPrice?.output !== undefined
                ? `Inherit ($${connectionRouting.maxPrice.output})`
                : "No limit"
            }
            inputMode="decimal"
          />
        </Field>
        <Field label="Max failover (×)">
          <Input
            fullWidth
            value={
              current.maxPriceFactor !== undefined && current.maxPriceFactor !== null
                ? String(current.maxPriceFactor)
                : ""
            }
            onValueChange={(t) => update({ maxPriceFactor: parseOptionalNonNeg(t) })}
            placeholder={`Inherit (${merged.effective.maxPriceFactor}×)`}
            inputMode="decimal"
          />
        </Field>
      </div>

      <div className="grid items-end gap-3 @xl:grid-cols-3">
        <Field label="Excluded countries override" about="Overrides connection country exclusions (e.g. CN, ID).">
          <CommaListInput
            values={current.excludeCountries ?? []}
            onCommit={(excludeCountries) => update({ excludeCountries })}
            placeholder={
              connectionRouting?.excludeCountries?.length
                ? `Inherit (${connectionRouting.excludeCountries.join(", ")})`
                : "None"
            }
            uppercase
          />
        </Field>
        <Field label="No-cache fallback">
          <Select
            items={[
              { value: "inherit", label: `Inherit (${merged.effective.allowNoCacheFallback ? "Allow" : "Disallow"})` },
              { value: "allow", label: "Allow no-cache fallback" },
              { value: "disallow", label: "Require caching" }
            ]}
            value={
              current.allowNoCacheFallback === undefined || current.allowNoCacheFallback === null
                ? "inherit"
                : current.allowNoCacheFallback
                  ? "allow"
                  : "disallow"
            }
            onValueChange={(v) => update({ allowNoCacheFallback: v === "inherit" ? undefined : v === "allow" })}
          />
        </Field>
        <Field
          label="Probe at (tokens)"
          about="Run a full cache probe for prompts at or above this token count. Zero turns it off."
        >
          <Input
            fullWidth
            value={
              current.preVerifyLargePromptTokens !== undefined && current.preVerifyLargePromptTokens !== null
                ? String(current.preVerifyLargePromptTokens)
                : ""
            }
            onValueChange={(t) => update({ preVerifyLargePromptTokens: parseOptionalInt(t, 0) })}
            placeholder={
              merged.effective.preVerifyLargePromptTokens > 0
                ? `Inherit (${merged.effective.preVerifyLargePromptTokens})`
                : "Off"
            }
            inputMode="numeric"
          />
        </Field>
      </div>
    </div>
  )
}
