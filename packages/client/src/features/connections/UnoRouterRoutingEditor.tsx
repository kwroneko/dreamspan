// UnoRouter connection console, Account Access Token card, connection-level routing defaults,
// and per-model supplier group inspector & override editor (spec/UNOROUTER.md §5).
import type {
  UnoRouterGroupStatus,
  UnoRouterModelHealth,
  UnoRouterOverview
} from "@dreamspan/shared/discountRouterApi.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode } from "@dreamspan/shared/routeGuard.ts"
import {
  isUnoRouterTarget,
  mergeUnoRouterRouting,
  shortUnoRouterGroup,
  unoRouterSupplierKey,
  unoRouterBlockReason,
  type ModelUnoRouterRouting,
  type UnoRouterRouting,
  type UnoRouterRoutingMode
} from "@dreamspan/shared/unorouterRouting.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Field, Fieldset, formText, Input, SecretInput } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Card, CardHeader, Disclosure } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { formatCost, formatRate } from "../chat/versionMetrics.tsx"
import {
  BuiltInStatusButton,
  UnoRouterExceptionDialog,
  UnoRouterBlocklistSettings,
  type ExceptionIntent
} from "./UnoRouterBlocklist.tsx"
import { modelsAtom } from "./data.ts"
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
  parseOptionalNonNeg,
  ProbeActionButtons,
  ProbeBudgetDisclosure,
  ProbesTodayMetric,
  type ProtectionOption,
  RoutingIssuesAlert,
  useAccessTokenUpdate,
  useRouterHealth,
  VerdictBadges
} from "./routingShared.tsx"

const PROTECTION_OPTIONS: ReadonlyArray<ProtectionOption> = [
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

// --- 1. Visible Top-Level Account Access Token & Balance Card -----------------------

function AccessTokenDialog({
  connection,
  close
}: {
  connection: ConnectionSectionProps["connection"]
  close: () => void
}) {
  const { action, updateToken } = useAccessTokenUpdate(connection)
  const [empty, setEmpty] = useState(true)
  const update = async (accessToken: string | null, useApiKey = false) => {
    const result = await updateToken(accessToken, useApiKey)
    if (result.ok) close()
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = formText(event.currentTarget, "accessToken").trim()
    if (value) void update(value)
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
      title="UnoRouter access token"
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label={connection.hasAccessToken ? "New access token" : "Account access token"}>
          <SecretInput name="accessToken" onEmptyChange={setEmpty} placeholder="UnoRouter System Access Token" />
        </Field>
        <Disclosure title="About access tokens" defaultOpen={!connection.hasAccessToken}>
          <div className="flex flex-col gap-2 text-sm text-muted">
            <p>
              The optional token lets Dreamspan check billed costs and token counts, identify the serving group in Auto
              mode and show groups pinned to your API key.
            </p>
            <p>
              In UnoRouter, open <strong className="font-medium text-text">Settings → Security → API access</strong>.
              Generating a new token invalidates the previous one for your account.
            </p>
            <p>For a transparent gateway, you can reuse your gateway API key. Dreamspan encrypts the saved token.</p>
          </div>
        </Disclosure>
        <ErrorAlert error={action.error} title="Couldn’t update the access token" />
        <DialogActions>
          {connection.hasAccessToken && (
            <Button
              variant="ghost"
              className="text-danger sm:mr-auto"
              hint="Removes the saved token from this connection."
              disabled={action.pending}
              onClick={() => void update(null)}
            >
              Remove token
            </Button>
          )}
          {connection.hasKey && (
            <Button
              hint="Copies your API key for use with a transparent gateway."
              disabled={action.pending}
              onClick={() => void update(null, true)}
            >
              Use same as API key
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            hint="Encrypts and saves the access token."
            disabled={empty}
            pending={action.pending}
          >
            {connection.hasAccessToken ? "Replace token" : "Save token"}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}

export function UnoRouterAccessTokenSection({ connection }: ConnectionSectionProps) {
  const isUno = isUnoRouterTarget(connection)
  const [editing, setEditing] = useState(false)
  const {
    data: balance,
    load: loadBalance,
    action: balanceAction
  } = useRouterHealth(isUno && connection.hasKey ? connection.id : null, (client, refresh) =>
    client("GetUnoRouterBalance", { connectionId: connection.id, refresh })
  )

  if (!isUno) return null

  return (
    <Card className="@container [&>div:last-child]:mb-0">
      <CardHeader
        title="UnoRouter balance"
        description={
          connection.hasAccessToken
            ? `Access token saved${connection.accessTokenHint ? ` (···${connection.accessTokenHint})` : ""}`
            : undefined
        }
        actions={
          <>
            {connection.hasKey && (
              <Button
                hint="Fetches your current UnoRouter balance and probe spend."
                pending={balanceAction.pending}
                onClick={() => void loadBalance(true)}
              >
                Refresh balance
              </Button>
            )}
            <Button
              variant="ghost"
              hint={
                connection.hasAccessToken
                  ? "Replace or remove the saved access token."
                  : "Add an optional token for billing details and supplier information."
              }
              onClick={() => setEditing(true)}
            >
              {connection.hasAccessToken ? "Manage token" : "Add access token"}
            </Button>
          </>
        }
      />

      {balance && (
        <BalanceMetricsGrid
          className="mb-4 grid grid-cols-2 gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm [overflow-wrap:anywhere] @xl:grid-cols-4"
          items={[
            { label: "Available balance", value: formatUsdOrDash(balance.availableUsd), strong: true },
            { label: "Account spend", value: formatUsdOrDash(balance.accountUsedUsd) },
            {
              label: "Key spend",
              value: (
                <>
                  {formatUsdOrDash(balance.keyUsedUsd)}
                  {balance.keyName ? <span className="ml-1 text-xs text-muted">({balance.keyName})</span> : null}
                </>
              )
            },
            { label: "Probes today", value: <ProbesTodayMetric spendToday={balance.spendToday} /> }
          ]}
        />
      )}
      {balance?.error && (
        <div className="mb-4">
          <Alert tone="warning" title="Could not refresh UnoRouter balance">
            {balance.error}
          </Alert>
        </div>
      )}

      {editing && <AccessTokenDialog connection={connection} close={() => setEditing(false)} />}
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
  const [review, setReview] = useState<{ row: UnoRouterGroupStatus; intent: ExceptionIntent } | null>(null)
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
      {review?.row.builtInStatus && (
        <UnoRouterExceptionDialog
          connectionId={connectionId}
          modelKey={health.modelKey}
          group={review.row.info.group}
          status={review.row.builtInStatus}
          intent={review.intent}
          otherReasons={review.row.reasons.filter(
            (r) => r !== unoRouterBlockReason && !(review.intent === "pin" && r === "Not in allowlist")
          )}
          close={() => setReview(null)}
          changed={(intent) => {
            if (intent === "pin") modelActions?.onPin(review.row.info.group)
            if (intent === "prefer") modelActions?.onPrefer(review.row.info.group)
            void action
              .run((client) => client("GetUnoRouterModelHealth", { connectionId, modelKey: health.modelKey }))
              .then((res) => {
                if (res.ok) onHealthUpdated(res.value)
              })
          }}
        />
      )}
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
              const guard = row.guard
              const passive = guard?.passive
              const meta = row.info.providerMeta
              const consentUrl = safeConsentUrl(passive?.consentRequired?.url)
              const supplier =
                row.info.supplierKey ?? unoRouterSupplierKey(row.info.group, health.modelKey) ?? row.info.group
              const isPinned = modelActions?.pinnedGroup === row.info.group
              const isPreferred = modelActions?.preferredGroups.includes(row.info.group) ?? false
              const builtInBlocked = row.builtInStatus === "blocked"
              const explain = () => setReview({ row, intent: "allow" })
              const reasons = row.reasons.filter((r) => r !== unoRouterBlockReason)
              const blockedMatch = row.ignoredBy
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
                      {builtInBlocked ? (
                        <button
                          type="button"
                          aria-label={"Excluded by Dreamspan · " + row.info.group}
                          onClick={explain}
                        >
                          <Badge tone="danger" size="sm">
                            excluded <Icon name="info" size={12} />
                          </Badge>
                        </button>
                      ) : (
                        !row.eligible && (
                          <Badge tone="danger" size="sm">
                            excluded
                          </Badge>
                        )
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
                      <VerdictBadges verdict={row.verdict} obeysSystem={row.obeysSystem}>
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
                      </VerdictBadges>
                    </div>
                    {guard?.reason && <p className="mt-1 text-[11px] text-muted">{guard.reason}</p>}
                    {row.builtInStatus && <BuiltInStatusButton status={row.builtInStatus} onClick={explain} />}
                    {reasons.length > 0 && <p className="mt-0.5 text-[11px] text-warning">{reasons.join(" · ")}</p>}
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
                            onClick={() =>
                              builtInBlocked && !isPinned
                                ? setReview({ row, intent: "pin" })
                                : modelActions.onPin(isPinned ? null : row.info.group)
                            }
                          >
                            {isPinned ? "Pinned" : "Pin"}
                          </Button>
                          {!isPinned && (
                            <Button
                              size="chip"
                              variant={isPreferred ? "secondary" : "ghost"}
                              hint="Put this group first in preferred order."
                              onClick={() =>
                                builtInBlocked
                                  ? setReview({ row, intent: "prefer" })
                                  : modelActions.onPrefer(row.info.group)
                              }
                            >
                              {isPreferred ? "Preferred" : "Prefer"}
                            </Button>
                          )}
                        </>
                      )}
                      {builtInBlocked && (
                        <Button size="chip" hint="Review Dreamspan’s block and choose an exception." onClick={explain}>
                          Allow…
                        </Button>
                      )}
                      <ProbeActionButtons
                        checkHint="Runs a tiny ~150t system-prompt obedience check (~$0.0002)."
                        fullProbeHint="Runs a full cold + repeat cache verification probe (~12k tokens)."
                        resetHint="Clears stored verdict, cooldown, and telemetry for this group."
                        checkPending={busyKey === `verify:${row.info.group}:obedience`}
                        fullProbePending={busyKey === `verify:${row.info.group}:full`}
                        resetPending={busyKey === `reset:${row.info.group}`}
                        disabled={busyKey !== null}
                        showReset={Boolean(guard)}
                        onCheck={() => void runVerify(row.info.group, "obedience")}
                        onFullProbe={() => void runVerify(row.info.group, "full")}
                        onReset={() => void runReset(row.info.group)}
                        beforeReset={
                          blockedMatch ? (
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
                          )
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
    </div>
  )
}

// --- 2. Dynamic UnoRouter Console on Connection Detail Page -------------------------

export function UnoRouterHealthPanel({ connection }: ConnectionSectionProps) {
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
    if (!connection.hasKey) return
    let cancelled = false
    void action
      .run((client) =>
        client("GetUnoRouterOverview", {
          connectionId: connection.id,
          refresh: false,
          extraModels: [...extraModels]
        })
      )
      .then((res) => {
        if (!cancelled && res.ok) setOverview(res.value)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id, connection.hasKey, connection.rowVersion])

  const inspectModel = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const key = inspectInput.trim()
    if (!key) return
    const nextExtras = extraModels.includes(key) ? extraModels : [key, ...extraModels]
    setFilter("all")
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

  return (
    <Card>
      <CardHeader
        title="Supplier health and pricing"
        description={
          overview
            ? `${overview.models.length} model${overview.models.length === 1 ? "" : "s"} inspected · probes today: ${overview.spendToday.smallProbes}/${overview.maxSmallProbesPerDay} small, ${overview.spendToday.fullProbes}/${overview.maxFullProbesPerDay} full (${formatCost({ amount: overview.spendToday.spendUsdMicros / 1_000_000, currency: "USD" })} / ${formatCost({ amount: overview.maxProbeUsdPerDay, currency: "USD" })})`
            : "Live supplier groups, effective discounts vs. list price, vetting status, and detected issues for any model."
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<"all" | "issues">
              label="Filter models"
              className="[&>button]:h-7.5!"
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

      <form onSubmit={inspectModel} className="mb-4 flex items-end gap-2">
        <Field
          className="flex-1"
          label="Model ID"
          about="Type or select a UnoRouter model ID to inspect its supplier groups."
        >
          <Input
            fullWidth
            value={inspectInput}
            onValueChange={setInspectInput}
            placeholder="Type or select a model"
            list={`unorouter-models-${connection.id}`}
            autoCapitalize="none"
            spellCheck={false}
          />
          <datalist id={`unorouter-models-${connection.id}`}>
            {listedModels
              .filter((m) => m.missingSince === null)
              .map((m) => (
                <option key={m.id} value={m.key} />
              ))}
          </datalist>
        </Field>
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
            : "Select a model above to see its supplier groups."}
        </p>
      )}

      <div className="flex flex-col gap-3">
        {visibleModels.map((model) => {
          const isOpen = expanded[model.modelKey] === true
          return (
            <div key={model.modelKey} className="@container min-w-0 rounded-md border border-border bg-surface-raised">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setExpanded((prev) => ({ ...prev, [model.modelKey]: !isOpen }))}
                className="group grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 rounded-md p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                <span className="contents [overflow-wrap:anywhere] @md:flex @md:flex-wrap @md:items-center @md:gap-1.5">
                  <span className="font-medium text-text">{model.modelName ?? model.modelKey}</span>
                  <span className="col-span-2 flex flex-wrap items-center gap-1.5 @md:contents">
                    {model.modelName && model.modelName !== model.modelKey && (
                      <span className="font-mono text-xs text-muted">{model.modelKey}</span>
                    )}
                    <Badge tone={model.online ? "success" : "danger"} size="sm">
                      {model.online ? `${model.groups.length} groups` : "offline"}
                    </Badge>
                    {model.currentGroup && (
                      <Badge tone="accent" wrap>
                        {shortUnoRouterGroup(model.currentGroup)}
                      </Badge>
                    )}
                    <Badge size="sm">{model.routingMode}</Badge>
                  </span>
                </span>
                <span className="col-span-2 text-xs @md:col-span-1">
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
                </span>
                <span className="col-start-2 row-start-1 inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium whitespace-nowrap text-text group-hover:border-accent group-hover:text-accent group-focus-visible:border-accent @md:row-end-3">
                  <Icon name={isOpen ? "down" : "right"} />
                  {isOpen ? "Hide groups" : "Show groups"}
                </span>
              </button>

              {model.issues.length > 0 && (
                <ul className="flex flex-col gap-1 px-3 pb-3 [overflow-wrap:anywhere]">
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
                <div className="px-3 pb-3">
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
          <MaxPriceGrid
            fullWidth
            value={current.maxPrice}
            onChange={(maxPrice) => update({ maxPrice })}
            fields={[
              {
                key: "input",
                label: "Max input ($/1M)",
                about: "Optional hard ceiling on input price per million tokens.",
                placeholder: "No limit"
              },
              {
                key: "output",
                label: "Max output ($/1M)",
                about: "Optional hard ceiling on output price per million tokens.",
                placeholder: "No limit"
              }
            ]}
          />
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

        <UnoRouterBlocklistSettings routing={current} update={update} />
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

        <ProbeBudgetDisclosure
          className="[&>div]:pl-0"
          title="Daily probe limits and prompt checks"
          gridClassName={limitGrid}
          fullWidth
          smallLabel="Checks / day"
          smallAbout="Maximum small checks per day. Default 40. About 150 tokens each (~$0.0002)."
          fullLabel="Full probes / day"
          fullAbout="Default 15. ~12k tokens each."
          usdLabel="Budget ($ / day)"
          usdAbout="Default $0.25 hard daily cap on all probe spend."
          current={current}
          defaults={merged}
          onPatch={update}
          extraField={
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
          }
        />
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
  const current = value ?? {}
  const merged = mergeUnoRouterRouting(connectionRouting, value)
  const {
    data: health,
    setData: setHealth,
    load: loadHealth,
    action
  } = useRouterHealth(
    !many && model && connectionId
      ? `${connectionId}:${model.key}:${model.rowVersion}:${JSON.stringify(connectionRouting)}`
      : null,
    (client, refresh) =>
      client("GetUnoRouterModelHealth", { connectionId: connectionId!, modelKey: model!.key, refresh })
  )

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

          {health && <RoutingIssuesAlert issues={health.issues} />}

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
        <IgnoreModeSegmented
          fieldLabel="Blocklist mode"
          segmentedLabel="Model blocklist mode"
          extendDescription="Combines with connection blocklist."
          replaceDescription="Replaces connection blocklist for this model."
          value={current.ignoreMode}
          onChange={(ignoreMode) => update({ ignoreMode })}
        />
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
        <MaxPriceGrid
          fullWidth
          value={current.maxPrice}
          onChange={(maxPrice) => update({ maxPrice })}
          fields={[
            {
              key: "input",
              label: "Max input ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.input !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.input})`
                  : "No limit"
            },
            {
              key: "output",
              label: "Max output ($/1M)",
              placeholder:
                connectionRouting?.maxPrice?.output !== undefined
                  ? `Inherit ($${connectionRouting.maxPrice.output})`
                  : "No limit"
            }
          ]}
        />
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
        <BooleanOverrideSelect
          label="No-cache fallback"
          inheritLabel={`Inherit (${merged.effective.allowNoCacheFallback ? "Allow" : "Disallow"})`}
          trueLabel="Allow no-cache fallback"
          falseLabel="Require caching"
          value={current.allowNoCacheFallback}
          onChange={(allowNoCacheFallback) => update({ allowNoCacheFallback })}
        />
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
