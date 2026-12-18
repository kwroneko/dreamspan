// Shared UI primitives, parsers, and hooks for discount-router and OpenRouter routing editors.
import type { Connection } from "@dreamspan/shared/providers.ts"
import type { RouteProtectionMode, RouteVerdict } from "@dreamspan/shared/routeGuard.ts"
import type { Effect } from "effect"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { useAction } from "../../actions.tsx"
import type { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { Field, Input } from "../../ui/Field.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Disclosure } from "../../ui/Surface.tsx"
import { formatCost } from "../chat/versionMetrics.tsx"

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

export interface ProtectionOption {
  readonly value: RouteProtectionMode
  readonly label: string
  readonly description: string
}

export const parseOptionalNonNeg = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export const parseOptionalInt = (text: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined
}

const parseCommaList = (
  text: string,
  options?: { readonly lowercase?: boolean; readonly uppercase?: boolean }
): Array<string> => [
  ...new Set(
    text
      .split(/[,\n]+/)
      .map((s) => {
        const trimmed = s.trim()
        if (options?.lowercase) return trimmed.toLowerCase()
        if (options?.uppercase) return trimmed.toUpperCase()
        return trimmed
      })
      .filter(Boolean)
  )
]

const cleanMaxPriceObj = <T extends Record<string, number | undefined>>(
  current: T | null | undefined,
  patch: Partial<T>
): T | undefined => {
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries({ ...(current ?? {}), ...patch })) {
    if (value !== undefined) out[key] = value
  }
  return Object.keys(out).length > 0 ? (out as T) : undefined
}

export const cleanObject = <T extends Record<string, unknown>>(obj: T): T | undefined => {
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

export const cleanDefined = <T extends Record<string, unknown>>(obj: T): T | undefined => {
  const entries = Object.entries(obj).filter(([, value]) => value !== undefined)
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined
}

export const formatUsdOrDash = (amount: number | null): string =>
  amount !== null ? formatCost({ amount, currency: "USD" }) : "—"

/** Comma-separated text input that preserves trailing commas while typing. */
export function CommaListInput({
  values,
  onCommit,
  placeholder,
  uppercase = false,
  lowercase = false
}: {
  values: ReadonlyArray<string>
  onCommit: (next: Array<string>) => void
  placeholder: string
  uppercase?: boolean
  lowercase?: boolean
}) {
  const serialized = values.join(", ")
  const [draft, setDraft] = useState(serialized)
  const [focused, setFocused] = useState(false)
  const displayed = focused ? draft : serialized
  const parse = (raw: string) => parseCommaList(raw, { uppercase, lowercase })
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

/** Auto-loads and refreshes a router balance or health RPC whenever `key` is non-null. */
export function useRouterHealth<T, E>(
  key: string | null,
  fetcher: (client: AppClient["Service"], refresh: boolean) => Effect.Effect<T, E>
) {
  const action = useAction()
  const [data, setData] = useState<T | null>(null)
  const fetcherRef = useRef(fetcher)
  const runRef = useRef(action.run)
  useEffect(() => {
    fetcherRef.current = fetcher
    runRef.current = action.run
  })

  const load = useCallback(
    async (refresh = false) => {
      if (key === null) return
      const res = await runRef.current((client) => fetcherRef.current(client, refresh))
      if (res.ok) setData(res.value)
    },
    [key]
  )

  useEffect(() => {
    if (key === null) return
    let cancelled = false
    void runRef.current((client) => fetcherRef.current(client, false)).then((res) => {
      if (!cancelled && res.ok) setData(res.value)
    })
    return () => {
      cancelled = true
    }
  }, [key])

  return { data, setData, load, action }
}

/** Shared mutation helper for `SetConnectionAccessToken` (UnoRouter & Naga). */
export function useAccessTokenUpdate(connection: Pick<Connection, "id" | "rowVersion">) {
  const action = useAction()
  const updateToken = (accessToken: string | null, useApiKey = false) =>
    action.run(
      (client) =>
        client("SetConnectionAccessToken", {
          connectionId: connection.id,
          expectedRowVersion: connection.rowVersion,
          accessToken,
          ...(useApiKey ? { useApiKey: true } : {})
        }),
      ["connections"]
    )
  return { action, updateToken }
}

export interface BalanceMetricItem {
  readonly label: string
  readonly value: ReactNode
  readonly strong?: boolean
}

export function BalanceMetricsGrid({
  items,
  className
}: {
  items: ReadonlyArray<BalanceMetricItem>
  className: string
}) {
  return (
    <div className={className}>
      {items.map((item) => (
        <div key={item.label}>
          <div className="text-xs text-muted">{item.label}</div>
          <div className={item.strong ? "font-semibold tabular-nums" : "tabular-nums"}>{item.value}</div>
        </div>
      ))}
    </div>
  )
}

export function ProbesTodayMetric({
  spendToday,
  shortUnits = false
}: {
  spendToday: { readonly spendUsdMicros: number; readonly smallProbes: number; readonly fullProbes: number }
  shortUnits?: boolean
}) {
  return (
    <>
      {formatCost({ amount: spendToday.spendUsdMicros / 1_000_000, currency: "USD" })}{" "}
      <span className="text-xs text-muted">
        {shortUnits
          ? `(${spendToday.smallProbes}s · ${spendToday.fullProbes}f)`
          : `(${spendToday.smallProbes} small · ${spendToday.fullProbes} full)`}
      </span>
    </>
  )
}

export function VerdictBadges({
  verdict,
  obeysSystem,
  children
}: {
  verdict: RouteVerdict | null | undefined
  obeysSystem: boolean | null | undefined
  children?: ReactNode
}) {
  const v = verdict ? VERDICT_META[verdict] : null
  return (
    <>
      {v && (
        <Badge tone={v.tone} size="sm">
          {v.label}
        </Badge>
      )}
      {obeysSystem === true && (
        <Badge tone="success" size="sm">
          obeys system
        </Badge>
      )}
      {obeysSystem === false && (
        <Badge tone="danger" size="sm">
          ignores system
        </Badge>
      )}
      {children}
    </>
  )
}

export function ProbeActionButtons({
  checkHint,
  fullProbeHint,
  resetHint,
  checkPending,
  fullProbePending,
  resetPending,
  disabled,
  showReset,
  onCheck,
  onFullProbe,
  onReset,
  beforeReset
}: {
  checkHint: string
  fullProbeHint: string
  resetHint: string
  checkPending: boolean
  fullProbePending: boolean
  resetPending: boolean
  disabled: boolean
  showReset: boolean
  onCheck: () => void
  onFullProbe: () => void
  onReset: () => void
  beforeReset?: ReactNode
}) {
  return (
    <>
      <Button size="chip" variant="ghost" hint={checkHint} pending={checkPending} disabled={disabled} onClick={onCheck}>
        Check
      </Button>
      <Button
        size="chip"
        variant="ghost"
        hint={fullProbeHint}
        pending={fullProbePending}
        disabled={disabled}
        onClick={onFullProbe}
      >
        Full probe
      </Button>
      {beforeReset}
      {showReset && (
        <Button
          size="chip"
          variant="ghost"
          hint={resetHint}
          pending={resetPending}
          disabled={disabled}
          onClick={onReset}
        >
          Reset
        </Button>
      )}
    </>
  )
}

export function RoutingIssuesAlert({
  issues
}: {
  issues: ReadonlyArray<{ readonly level: "info" | "warning" | "error"; readonly text: string }>
}) {
  if (issues.length === 0) return null
  return (
    <Alert tone={issues.some((i) => i.level === "error") ? "danger" : "warning"} title="Routing notices">
      <ul className="flex flex-col gap-0.5 text-xs">
        {issues.map((issue, idx) => (
          <li key={idx}>• {issue.text}</li>
        ))}
      </ul>
    </Alert>
  )
}

export function IgnoreModeSegmented({
  fieldLabel,
  segmentedLabel,
  extendDescription,
  replaceDescription,
  value,
  onChange
}: {
  fieldLabel: string
  segmentedLabel: string
  extendDescription: string
  replaceDescription: string
  value: "extend" | "replace" | undefined
  onChange: (next: "extend" | "replace" | undefined) => void
}) {
  return (
    <Field label={fieldLabel}>
      <Segmented<"extend" | "replace">
        label={segmentedLabel}
        value={value ?? "extend"}
        onValueChange={(mode) => onChange(mode === "extend" ? undefined : mode)}
        options={[
          { value: "extend", label: "Extend", description: extendDescription },
          { value: "replace", label: "Replace", description: replaceDescription }
        ]}
      />
    </Field>
  )
}

export interface MaxPriceFieldSpec<K extends string> {
  readonly key: K
  readonly label: string
  readonly about?: string | undefined
  readonly placeholder: string
}

export function MaxPriceGrid<K extends string, T extends Partial<Record<K, number>>>({
  fields,
  value,
  onChange,
  fullWidth = false
}: {
  fields: ReadonlyArray<MaxPriceFieldSpec<K>>
  value: T | null | undefined
  onChange: (next: T | undefined) => void
  fullWidth?: boolean
}) {
  return (
    <>
      {fields.map((spec) => (
        <Field key={spec.key} label={spec.label} {...(spec.about ? { about: spec.about } : {})}>
          <Input
            {...(fullWidth ? { fullWidth: true } : {})}
            value={value?.[spec.key] !== undefined ? String(value[spec.key]) : ""}
            onValueChange={(t) =>
              onChange(cleanMaxPriceObj(value as Record<string, number | undefined> | null | undefined, {
                [spec.key]: parseOptionalNonNeg(t)
              }) as T | undefined)
            }
            placeholder={spec.placeholder}
            inputMode="decimal"
          />
        </Field>
      ))}
    </>
  )
}

export function ProbeBudgetDisclosure({
  title = "Daily probe budgets",
  className,
  gridClassName = "grid gap-3 sm:grid-cols-3",
  fullWidth = false,
  smallLabel = "Max small checks / day",
  smallAbout,
  fullLabel = "Max full cache probes / day",
  fullAbout,
  usdLabel = "Max probe USD / day",
  usdAbout,
  current,
  defaults,
  onPatch,
  extraField
}: {
  title?: string
  className?: string
  gridClassName?: string
  fullWidth?: boolean
  smallLabel?: string
  smallAbout?: string
  fullLabel?: string
  fullAbout?: string
  usdLabel?: string
  usdAbout?: string
  current: {
    readonly maxSmallProbesPerDay?: number | undefined
    readonly maxFullProbesPerDay?: number | undefined
    readonly maxProbeUsdPerDay?: number | undefined
  }
  defaults: {
    readonly maxSmallProbesPerDay: number
    readonly maxFullProbesPerDay: number
    readonly maxProbeUsdPerDay: number
  }
  onPatch: (
    patch: Partial<{
      readonly maxSmallProbesPerDay: number | undefined
      readonly maxFullProbesPerDay: number | undefined
      readonly maxProbeUsdPerDay: number | undefined
    }>
  ) => void
  extraField?: ReactNode
}) {
  return (
    <Disclosure
      {...(className ? { className } : {})}
      title={title}
      hint="Caps on on-demand verification probes (zero idle spend)."
    >
      <div className={gridClassName}>
        <Field label={smallLabel} {...(smallAbout ? { about: smallAbout } : {})}>
          <Input
            {...(fullWidth ? { fullWidth: true } : {})}
            value={current.maxSmallProbesPerDay !== undefined ? String(current.maxSmallProbesPerDay) : ""}
            onValueChange={(t) => onPatch({ maxSmallProbesPerDay: parseOptionalInt(t, 0) })}
            placeholder={String(defaults.maxSmallProbesPerDay)}
            inputMode="numeric"
          />
        </Field>
        <Field label={fullLabel} {...(fullAbout ? { about: fullAbout } : {})}>
          <Input
            {...(fullWidth ? { fullWidth: true } : {})}
            value={current.maxFullProbesPerDay !== undefined ? String(current.maxFullProbesPerDay) : ""}
            onValueChange={(t) => onPatch({ maxFullProbesPerDay: parseOptionalInt(t, 0) })}
            placeholder={String(defaults.maxFullProbesPerDay)}
            inputMode="numeric"
          />
        </Field>
        <Field label={usdLabel} {...(usdAbout ? { about: usdAbout } : {})}>
          <Input
            {...(fullWidth ? { fullWidth: true } : {})}
            value={current.maxProbeUsdPerDay !== undefined ? String(current.maxProbeUsdPerDay) : ""}
            onValueChange={(t) => onPatch({ maxProbeUsdPerDay: parseOptionalNonNeg(t) })}
            placeholder={String(defaults.maxProbeUsdPerDay)}
            inputMode="decimal"
          />
        </Field>
        {extraField}
      </div>
    </Disclosure>
  )
}

export type InheritMode = "inherit" | "custom" | "clear"

/** Shared 3-way `"Use connection" / "Custom" / "Clear"` inheritance header used in OpenRouter model overrides. */
export function InheritModeHeader({
  summary,
  segmentedLabel,
  mode,
  inheritLabel = "Use connection",
  clearLabel,
  onChange
}: {
  summary?: ReactNode
  segmentedLabel: string
  mode: InheritMode
  inheritLabel?: string
  clearLabel: string
  onChange: (mode: InheritMode) => void
}) {
  const segmented = (
    <Segmented
      label={segmentedLabel}
      size="compact"
      value={mode}
      onValueChange={onChange}
      options={[
        { value: "inherit", label: inheritLabel },
        { value: "custom", label: "Custom" },
        { value: "clear", label: clearLabel }
      ]}
    />
  )
  if (!summary) return segmented
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-muted">{summary}</span>
      {segmented}
    </div>
  )
}

/** Tri-state boolean override select (`inherit` / true / false). */
export function BooleanOverrideSelect({
  label,
  about,
  inheritLabel,
  trueLabel,
  trueDescription,
  falseLabel,
  falseDescription,
  value,
  onChange
}: {
  label: string
  about?: string
  inheritLabel: string
  trueLabel: string
  trueDescription?: string
  falseLabel: string
  falseDescription?: string
  value: boolean | null | undefined
  onChange: (next: boolean | undefined) => void
}) {
  return (
    <Field label={label} {...(about ? { about } : {})}>
      <Select
        items={[
          { value: "inherit", label: inheritLabel },
          { value: "yes", label: trueLabel, ...(trueDescription ? { description: trueDescription } : {}) },
          { value: "no", label: falseLabel, ...(falseDescription ? { description: falseDescription } : {}) }
        ]}
        value={value === undefined || value === null ? "inherit" : value ? "yes" : "no"}
        onValueChange={(next) => onChange(next === "inherit" ? undefined : next === "yes")}
      />
    </Field>
  )
}
