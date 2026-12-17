// Two-layer OpenRouter provider routing editors (spec/OPENROUTER-ROUTING.md):
// - `OpenRouterConnectionRouting`: connection-level defaults (New connection & Connection settings)
// - `OpenRouterModelRouting`: per-model overrides, live endpoint picker with ZDR/pricing/health,
//   explicit `Extend` vs `Replace` blocklist mode, conflict/zero-match warnings, and wire preview.
import { OPENROUTER_BUILTIN_PROVIDERS } from "@dreamspan/shared/openrouterProviders.ts"
import {
  baseProviderSlug,
  evaluateEndpoints,
  mergeOpenRouterRouting,
  OPENROUTER_PERCENTILES,
  OPENROUTER_QUANTIZATIONS,
  OPENROUTER_ROUTING_KEYS,
  type OpenRouterIgnoreMode,
  type OpenRouterMaxPrice,
  type OpenRouterPercentile,
  type OpenRouterProviderCatalogEntry,
  type OpenRouterQuantization,
  type OpenRouterRouting,
  type OpenRouterSort,
  type OpenRouterThreshold,
  slugMatchesEndpoint,
  summarizeRouting
} from "@dreamspan/shared/openrouterRouting.ts"
import type { ConnectionId, Model, ModelEndpoint, ModelEndpoints, RouteRule } from "@dreamspan/shared/providers.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { useMemo, useState } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, Input } from "../../ui/Field.tsx"
import { MultiSelect, type MultiSelectItem } from "../../ui/MultiSelect.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Badge, Disclosure } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { formatRate } from "../chat/versionMetrics.tsx"
import { openRouterProvidersAtom } from "./data.ts"
import { RowsEditor } from "./modelControls.tsx"
import { isScalar, parseTyped, recordOf, type Row, rowsOf, typeOf } from "./modelForm.ts"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const SORT_LABELS: Record<OpenRouterSort, string> = {
  price: "Lowest price",
  throughput: "Highest throughput",
  latency: "Lowest latency"
}

const QUANT_DESCRIPTIONS: Record<OpenRouterQuantization, string> = {
  bf16: "Brain floating point (16-bit)",
  fp16: "Floating point (16-bit)",
  fp32: "Floating point (32-bit)",
  fp8: "Floating point (8-bit, includes mxfp8)",
  mxfp8: "Microscaling floating point (8-bit)",
  fp6: "Floating point (6-bit)",
  fp4: "Floating point (4-bit, includes mxfp4 & nvfp4)",
  mxfp4: "Microscaling floating point (4-bit)",
  nvfp4: "NVIDIA floating point (4-bit)",
  int8: "Integer (8-bit)",
  int4: "Integer (4-bit)",
  unknown: "Unreported quantization"
}

const PERCENTILE_ITEMS = [
  { value: "p50" as const, label: "p50 (median)" },
  { value: "p75" as const, label: "p75" },
  { value: "p90" as const, label: "p90" },
  { value: "p99" as const, label: "p99" }
]

const EMPTY_ENDPOINTS: ReadonlyArray<ModelEndpoint> = []

/**
 * Returns OpenRouter's provider directory for a connection: starts immediately with the built-in
 * catalog (so New connection, loading, and offline states always have a searchable picker) and
 * merges live `ListOpenRouterProviders` results on top when a saved connection is present.
 */
function useOpenRouterProviderCatalog(connectionId: ConnectionId | null | undefined) {
  const result = useAtomValue(openRouterProvidersAtom(connectionId))
  const live = AsyncResult.isSuccess(result) ? result.value : null
  const providers = useMemo((): ReadonlyArray<OpenRouterProviderCatalogEntry> => {
    if (!live || live.length === 0) return OPENROUTER_BUILTIN_PROVIDERS
    const bySlug = new Map<string, OpenRouterProviderCatalogEntry>()
    for (const entry of OPENROUTER_BUILTIN_PROVIDERS) bySlug.set(entry.slug.toLowerCase(), entry)
    for (const entry of live) bySlug.set(entry.slug.toLowerCase(), entry)
    return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [live])
  return { providers }
}

const cleanObject = <T extends Record<string, unknown>>(obj: T): T | undefined => {
  const entries = Object.entries(obj).filter(([, value]) => value !== undefined)
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined
}

const parseOptionalNonNeg = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

const thresholdParts = (
  value: OpenRouterThreshold | undefined
): { readonly percentile: OpenRouterPercentile; readonly amount: string } => {
  if (typeof value === "number") return { percentile: "p50", amount: String(value) }
  if (isRecord(value)) {
    for (const p of OPENROUTER_PERCENTILES) {
      if (typeof value[p] === "number") return { percentile: p, amount: String(value[p]) }
    }
  }
  return { percentile: "p50", amount: "" }
}

const buildThreshold = (percentile: OpenRouterPercentile, amount: string): OpenRouterThreshold | undefined => {
  const n = parseOptionalNonNeg(amount)
  if (n === undefined) return undefined
  return percentile === "p50" ? n : { [percentile]: n }
}

const safeExternalUrl = (url: string | null | undefined): string | null => {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === "https:" ? parsed.toString() : null
  } catch {
    return null
  }
}

const formatProviderJurisdiction = (entry: OpenRouterProviderCatalogEntry | undefined): string | null => {
  if (!entry) return null
  const parts: Array<string> = []
  if (entry.headquarters) parts.push(`HQ: ${entry.headquarters}`)
  if (entry.datacenters && entry.datacenters.length > 0) parts.push(`Regions: ${entry.datacenters.join(", ")}`)
  return parts.length > 0 ? parts.join(" · ") : null
}

const formatZdrShort = (zdr: ModelEndpoint["zdr"]): string | null =>
  zdr === "zdr" ? "ZDR" : zdr === "safety_retention" ? "Safety retention" : zdr === "none" ? "Non-ZDR" : null

const formatEndpointCapabilities = (
  params: ReadonlyArray<string> | undefined
): { readonly short: ReadonlyArray<string>; readonly all: string } | null => {
  if (!params || params.length === 0) return null
  const set = new Set(params)
  const short: Array<string> = []
  if (set.has("tools") || set.has("tool_choice")) short.push("tools")
  if (set.has("reasoning") || set.has("include_reasoning")) short.push("reasoning")
  if (set.has("structured_outputs") || set.has("response_format")) short.push("structured outputs")
  return { short, all: params.join(", ") }
}

/** Compact inline links to a provider's OpenRouter-listed privacy policy, terms, and status page. */
function ProviderPolicyLinks({ entry }: { entry: OpenRouterProviderCatalogEntry | undefined }) {
  const privacy = safeExternalUrl(entry?.privacyPolicyUrl)
  const terms = safeExternalUrl(entry?.termsOfServiceUrl)
  const status = safeExternalUrl(entry?.statusPageUrl)
  if (!privacy && !terms && !status) return null
  const linkClass = "text-accent underline-offset-2 hover:underline"
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
      {privacy && (
        <a href={privacy} target="_blank" rel="noopener noreferrer" className={linkClass}>
          Privacy policy ↗
        </a>
      )}
      {terms && (
        <a href={terms} target="_blank" rel="noopener noreferrer" className={linkClass}>
          Terms ↗
        </a>
      )}
      {status && (
        <a href={status} target="_blank" rel="noopener noreferrer" className={linkClass}>
          Status ↗
        </a>
      )}
    </span>
  )
}

const formatCompactLocation = (entry: OpenRouterProviderCatalogEntry | undefined): string | null => {
  if (!entry) return null
  if (entry.datacenters && entry.datacenters.length > 0) return entry.datacenters.join(", ")
  return entry.headquarters ?? null
}

/** Searchable multi-select picker for OpenRouter providers & model endpoints, with optional priority ordering. */
function ProviderSlugPicker({
  label,
  about,
  value,
  onChange,
  catalog,
  endpoints,
  endpointsOnly = false,
  loading = false,
  ordered = false,
  disabled = false
}: {
  label: string
  about: string
  value: ReadonlyArray<string>
  onChange: (next: ReadonlyArray<string>) => void
  catalog: ReadonlyArray<OpenRouterProviderCatalogEntry>
  endpoints?: ReadonlyArray<ModelEndpoint> | undefined
  /** When true (single-model editing), restrict options strictly to endpoints serving that model. */
  endpointsOnly?: boolean
  loading?: boolean
  ordered?: boolean
  disabled?: boolean
}) {
  const catalogBySlug = useMemo(() => {
    const map = new Map<string, OpenRouterProviderCatalogEntry>()
    for (const entry of catalog) map.set(entry.slug.toLowerCase(), entry)
    return map
  }, [catalog])

  const items = useMemo((): ReadonlyArray<MultiSelectItem<string>> => {
    const map = new Map<string, MultiSelectItem<string>>()
    const baseCounts = new Map<string, number>()
    for (const ep of endpoints ?? []) {
      const slug = ep.tag.trim()
      if (!slug) continue
      const base = baseProviderSlug(slug)
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
    }
    for (const ep of endpoints ?? []) {
      const slug = ep.tag.trim()
      if (!slug) continue
      const key = slug.toLowerCase()
      const base = baseProviderSlug(slug)
      const providerEntry = catalogBySlug.get(key) ?? catalogBySlug.get(base)
      if (!map.has(key)) {
        const parts = [
          formatZdrShort(ep.zdr) ?? "Non-ZDR",
          ep.price
            ? `${formatRate({ amount: ep.price.input, currency: "USD" })}/${formatRate({ amount: ep.price.output, currency: "USD" })}`
            : null,
          ep.quantization && ep.quantization !== "unknown" ? ep.quantization : null,
          formatCompactLocation(providerEntry)
        ].filter(Boolean)
        map.set(key, {
          value: slug,
          label: slug === ep.name.toLowerCase() ? ep.name : `${ep.name} (${slug})`,
          ...(parts.length > 0 ? { meta: parts.join(" · ") } : {})
        })
      }
      if (base !== key && (baseCounts.get(base) ?? 0) > 1 && !map.has(base)) {
        const loc = formatCompactLocation(providerEntry)
        map.set(base, {
          value: base,
          label: `${ep.name} (all variants: ${base})`,
          ...(loc ? { meta: loc } : {})
        })
      }
    }
    if (!endpointsOnly) {
      for (const entry of catalog) {
        const key = entry.slug.toLowerCase()
        if (!map.has(key)) {
          const loc = formatCompactLocation(entry)
          map.set(key, {
            value: entry.slug,
            label: `${entry.name} (${entry.slug})`,
            ...(loc ? { meta: loc } : {})
          })
        }
      }
    }
    for (const chosen of value) {
      const key = chosen.toLowerCase()
      if (!map.has(key)) {
        const entry = catalogBySlug.get(key) ?? catalogBySlug.get(baseProviderSlug(chosen))
        map.set(key, {
          value: chosen,
          label: entry ? `${entry.name} (${chosen})` : chosen,
          ...(endpointsOnly ? { unavailable: true, meta: "not serving this model" } : {})
        })
      }
    }
    return [...map.values()]
  }, [catalog, catalogBySlug, endpoints, endpointsOnly, value])

  // Keep canonical casing matching `items` while preserving user order.
  const normalizedValue = useMemo(
    () =>
      value.map((slug) => {
        const found = items.find((item) => item.value.toLowerCase() === slug.toLowerCase())
        return found ? found.value : slug
      }),
    [items, value]
  )

  const labelBySlug = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items) map.set(item.value.toLowerCase(), item.label)
    return map
  }, [items])

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= value.length) return
    const next = [...value]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved!)
    onChange(next)
  }

  return (
    <Field label={label} about={about}>
      <div className="flex flex-col gap-2">
        {!disabled &&
          (endpointsOnly && items.length === 0 ? (
            <p className="text-xs text-muted">
              {loading
                ? "Loading providers and ZDR policies for this model…"
                : "No model-specific providers reported by OpenRouter."}
            </p>
          ) : (
            <MultiSelect
              items={items}
              value={normalizedValue}
              onValueChange={onChange}
              addLabel="Add provider"
              chosenLabel={label}
              listLabel={label}
            />
          ))}
        {ordered && value.length > 1 && !disabled && (
          <ul className="flex flex-col gap-1" aria-label={`${label} priority order`}>
            {value.map((slug, index) => (
              <li
                key={slug}
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-surface-raised px-2.5 py-1 text-xs"
              >
                <span className="truncate text-text">
                  <span className="mr-1.5 font-mono text-muted">#{index + 1}</span>
                  {labelBySlug.get(slug.toLowerCase()) ?? slug}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    size="chip"
                    variant="ghost"
                    disabled={index === 0}
                    hint="Move earlier in priority order."
                    onClick={() => move(index, -1)}
                  >
                    ↑
                  </Button>
                  <Button
                    size="chip"
                    variant="ghost"
                    disabled={index === value.length - 1}
                    hint="Move later in priority order."
                    onClick={() => move(index, 1)}
                  >
                    ↓
                  </Button>
                  <Button
                    size="chip"
                    variant="ghost"
                    hint={`Remove ${slug}.`}
                    onClick={() => onChange(value.filter((_, i) => i !== index))}
                  >
                    ×
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Field>
  )
}

function MaxPriceInputs({
  value,
  onChange,
  disabled = false
}: {
  value: OpenRouterMaxPrice | undefined
  onChange: (next: OpenRouterMaxPrice | undefined) => void
  disabled?: boolean
}) {
  const [drafts, setDrafts] = useState<Partial<Record<keyof OpenRouterMaxPrice, string>>>({})
  const textOf = (key: keyof OpenRouterMaxPrice) =>
    drafts[key] !== undefined ? drafts[key]! : value?.[key] !== undefined ? String(value[key]) : ""
  const edit = (key: keyof OpenRouterMaxPrice, text: string) => {
    setDrafts((prev) => ({ ...prev, [key]: text }))
    const parsed = parseOptionalNonNeg(text)
    const next: Record<string, number | undefined> = { ...value, [key]: parsed }
    onChange(cleanObject(next) as OpenRouterMaxPrice | undefined)
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Max prompt ($/1M)" about="Highest prompt token price per million tokens you will accept.">
        <Input
          value={textOf("prompt")}
          onValueChange={(t) => edit("prompt", t)}
          inputMode="decimal"
          placeholder="No cap"
          disabled={disabled}
        />
      </Field>
      <Field label="Max completion ($/1M)" about="Highest completion token price per million tokens you will accept.">
        <Input
          value={textOf("completion")}
          onValueChange={(t) => edit("completion", t)}
          inputMode="decimal"
          placeholder="No cap"
          disabled={disabled}
        />
      </Field>
      <Field label="Max per image ($)" about="Highest price per image you will accept.">
        <Input
          value={textOf("image")}
          onValueChange={(t) => edit("image", t)}
          inputMode="decimal"
          placeholder="No cap"
          disabled={disabled}
        />
      </Field>
      <Field label="Max per request ($)" about="Highest flat per-request fee you will accept.">
        <Input
          value={textOf("request")}
          onValueChange={(t) => edit("request", t)}
          inputMode="decimal"
          placeholder="No cap"
          disabled={disabled}
        />
      </Field>
    </div>
  )
}

const sameThreshold = (a: OpenRouterThreshold | undefined, b: OpenRouterThreshold | undefined): boolean => {
  if (a === b) return true
  if (!isRecord(a) || !isRecord(b)) return false
  return OPENROUTER_PERCENTILES.every((p) => a[p] === b[p])
}

function ThresholdInputs({
  label,
  about,
  placeholder,
  value,
  onChange,
  disabled = false
}: {
  label: string
  about: string
  placeholder: string
  value: OpenRouterThreshold | undefined
  onChange: (next: OpenRouterThreshold | undefined) => void
  disabled?: boolean
}) {
  const parts = thresholdParts(value)
  const [chosenPercentile, setChosenPercentile] = useState<OpenRouterPercentile | null>(null)
  const [draft, setDraft] = useState<{
    readonly forValue: OpenRouterThreshold | undefined
    readonly text: string
  } | null>(null)
  const percentile = value !== undefined ? parts.percentile : (chosenPercentile ?? parts.percentile)
  const amount = draft && sameThreshold(draft.forValue, value) ? draft.text : parts.amount

  return (
    <Field label={label} about={about}>
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Input
          value={amount}
          onValueChange={(next) => {
            const built = buildThreshold(percentile, next)
            setDraft({ forValue: built, text: next })
            onChange(built)
          }}
          inputMode="decimal"
          placeholder={placeholder}
          disabled={disabled}
        />
        <Select
          items={PERCENTILE_ITEMS}
          value={percentile}
          disabled={disabled}
          onValueChange={(next) => {
            setChosenPercentile(next)
            const built = buildThreshold(next, amount)
            setDraft({ forValue: built, text: amount })
            onChange(built)
          }}
        />
      </div>
    </Field>
  )
}

const quantItems = (available?: ReadonlySet<string>): ReadonlyArray<MultiSelectItem<OpenRouterQuantization>> =>
  OPENROUTER_QUANTIZATIONS.map((q) => ({
    value: q,
    label: available?.has(q) ? `${q} (available)` : q,
    description: QUANT_DESCRIPTIONS[q]
  }))

const countSecondary = (r: Readonly<Record<string, unknown>> | undefined) => {
  if (!r) return 0
  let n = 0
  for (const key of [
    "quantizations",
    "max_price",
    "preferred_min_throughput",
    "preferred_max_latency",
    "require_parameters",
    "enforce_distillable_text"
  ]) {
    if (r[key] !== undefined) n += 1
  }
  const extra = isRecord(r.extra) ? r.extra : {}
  const unknownCount = Object.keys(r).filter((k) => !OPENROUTER_ROUTING_KEYS.has(k)).length
  if (Object.keys(extra).length > 0 || unknownCount > 0) n += 1
  return n
}

const extraRowsOf = (record: Readonly<Record<string, unknown>> | undefined): ReadonlyArray<Row> => {
  if (!record) return []
  const merged: Record<string, unknown> = {
    ...(isRecord(record.extra) ? record.extra : {}),
    ...Object.fromEntries(Object.entries(record).filter(([k]) => !OPENROUTER_ROUTING_KEYS.has(k)))
  }
  return rowsOf(merged)
}

const keptTagFor = (stored: Readonly<Record<string, unknown>> | undefined) => (row: Row) => {
  const before = stored?.[row.name.trim()]
  if (before !== undefined && !isScalar(before) && before !== null && row.value === "")
    return typeOf(before) === "list" ? "list, kept" : "group, kept"
  return row.name.trim() === "" && row.value === "" ? null : typeOf(parseTyped(row.value))
}

/**
 * Connection-level OpenRouter provider routing section (`Settings → Connections → OpenRouter`).
 * Sets default routing for every model on this connection; individual models can combine or override.
 */
export function OpenRouterConnectionRouting({
  connectionId,
  value,
  onChange
}: {
  connectionId?: ConnectionId | null | undefined
  value: OpenRouterRouting | undefined
  onChange: (next: OpenRouterRouting | undefined) => void
}) {
  const { providers } = useOpenRouterProviderCatalog(connectionId)
  const routing = value ?? {}
  const [extraRows, setExtraRows] = useState<ReadonlyArray<Row>>(() => extraRowsOf(routing))
  const patch = (changes: Partial<Record<keyof OpenRouterRouting, unknown>>) => {
    const next = cleanObject({ ...routing, ...changes }) as OpenRouterRouting | undefined
    onChange(next)
  }
  const secondaryCount = countSecondary(routing)
  const merged = mergeOpenRouterRouting(routing, undefined)

  return (
    <Fieldset
      legend="Provider routing"
      about="Default OpenRouter provider routing for all models on this connection. Individual models can inherit, extend, or override these settings."
      className="gap-4"
    >
      {merged.conflicts.length > 0 && (
        <Alert tone="warning" title="Routing conflict">
          {merged.conflicts.map((c) => (
            <p key={`${c.list}:${c.slug}`} className="text-sm">
              <code>{c.slug}</code> is in {c.list === "only" ? "Only these providers" : "Preferred order"}, but is also
              blocked by <code>{c.ignoredSlug}</code> in Never these providers.
            </p>
          ))}
        </Alert>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Sort priority"
          about="How OpenRouter ranks eligible providers when no explicit order is set. OpenRouter default balances effective price, speed, and reliability."
        >
          <Select
            items={[
              {
                value: "default",
                label: "OpenRouter default",
                description: "Balances price, throughput, latency, and reliability."
              },
              { value: "price", label: "Lowest price", description: "Prioritize the cheapest eligible endpoint." },
              {
                value: "throughput",
                label: "Highest throughput",
                description: "Prioritize the fastest tokens/second."
              },
              { value: "latency", label: "Lowest latency", description: "Prioritize the shortest time to first token." }
            ]}
            value={routing.sort ?? "default"}
            onValueChange={(next) => patch({ sort: next === "default" ? undefined : (next as OpenRouterSort) })}
          />
        </Field>
        <Field
          label="Data collection"
          about="Controls whether OpenRouter may route to providers that log or train on prompts."
        >
          <Select
            items={[
              {
                value: "allow",
                label: "Allow (OpenRouter default)",
                description: "Follow your OpenRouter account settings."
              },
              {
                value: "deny",
                label: "Deny (no logging / training)",
                description: "Only route to providers that do not collect or train on user data."
              }
            ]}
            value={routing.data_collection ?? "allow"}
            onValueChange={(next) => patch({ data_collection: next === "allow" ? undefined : "deny" })}
          />
        </Field>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <Switch
          checked={routing.zdr === true}
          onCheckedChange={(on) => patch({ zdr: on ? true : undefined })}
          about="Restrict requests on this connection to Zero Data Retention endpoints. Safety Retention endpoints follow your OpenRouter account setting. Individual models can still opt out if needed."
        >
          Zero Data Retention (ZDR) only
        </Switch>
        <Switch
          checked={routing.allow_fallbacks !== false}
          onCheckedChange={(on) => patch({ allow_fallbacks: on ? undefined : false })}
          about="Allow OpenRouter to fall back to backup providers when primary or ordered providers are unavailable."
        >
          Allow fallback providers
        </Switch>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <ProviderSlugPicker
          label="Only these providers"
          about="Default allowlist: restrict all models on this connection to these providers unless overridden per model."
          value={routing.only ?? []}
          onChange={(next) => patch({ only: next.length > 0 ? next : undefined })}
          catalog={providers}
        />
        <ProviderSlugPicker
          label="Never these providers"
          about="Default blocklist: skip these providers across all models on this connection."
          value={routing.ignore ?? []}
          onChange={(next) => patch({ ignore: next.length > 0 ? next : undefined })}
          catalog={providers}
        />
      </div>
      <ProviderSlugPicker
        label="Preferred order"
        about="Try these providers in order before falling back to others (unless fallbacks are disabled)."
        value={routing.order ?? []}
        onChange={(next) => patch({ order: next.length > 0 ? next : undefined })}
        catalog={providers}
        ordered
      />
      <SelectedProviderPolicies
        slugs={[...(routing.only ?? []), ...(routing.order ?? []), ...(routing.ignore ?? [])]}
        catalog={providers}
      />
      <Disclosure
        title={secondaryCount > 0 ? `More constraints (${secondaryCount})` : "More constraints"}
        hint="Quantizations, max price, performance thresholds, parameter requirements, and raw extra fields."
      >
        <div className="flex flex-col gap-4">
          <Field
            label="Quantizations"
            about="Restrict routing to endpoints using these precision levels (fp4 includes mxfp4/nvfp4; fp8 includes mxfp8)."
          >
            <MultiSelect
              items={quantItems()}
              value={routing.quantizations ?? []}
              onValueChange={(next) => patch({ quantizations: next.length > 0 ? next : undefined })}
              addLabel="Add quantization"
              chosenLabel="Allowed quantizations"
              listLabel="Choose quantizations"
            />
          </Field>
          <MaxPriceInputs value={routing.max_price} onChange={(next) => patch({ max_price: next })} />
          <div className="grid gap-4 sm:grid-cols-2">
            <ThresholdInputs
              label="Preferred min throughput (tok/s)"
              about="Soft preference: endpoints slower than this are deprioritized rather than excluded."
              placeholder="e.g. 50"
              value={routing.preferred_min_throughput}
              onChange={(next) => patch({ preferred_min_throughput: next })}
            />
            <ThresholdInputs
              label="Preferred max latency (seconds)"
              about="Soft preference: endpoints slower to first token than this are deprioritized rather than excluded."
              placeholder="e.g. 2"
              value={routing.preferred_max_latency}
              onChange={(next) => patch({ preferred_max_latency: next })}
            />
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Switch
              checked={routing.require_parameters === true}
              onCheckedChange={(on) => patch({ require_parameters: on ? true : undefined })}
              about="Only route to providers that support every parameter in the request instead of ignoring unsupported ones."
            >
              Require all parameters
            </Switch>
            <Switch
              checked={routing.enforce_distillable_text === true}
              onCheckedChange={(on) => patch({ enforce_distillable_text: on ? true : undefined })}
              about="Only route to models/endpoints where the author allows text distillation."
            >
              Distillable text only
            </Switch>
          </div>
          <RowsEditor
            label="Extra routing options"
            about="Additional fields passed inside OpenRouter’s provider object, by name."
            field="routing"
            rows={extraRows}
            name={{ label: "Option name", placeholder: "partition" }}
            value={{ label: "Option value", placeholder: "none" }}
            add="Add an option"
            tag={keptTagFor(routing.extra)}
            onRows={(rows) => {
              setExtraRows(rows)
              const rec = recordOf(rows, routing.extra)
              patch({ extra: rec && Object.keys(rec).length > 0 ? rec : undefined })
            }}
          />
        </div>
      </Disclosure>
    </Fieldset>
  )
}

/** Compact OpenRouter policy & jurisdiction reference for providers selected at the connection level. */
function SelectedProviderPolicies({
  slugs,
  catalog
}: {
  slugs: ReadonlyArray<string>
  catalog: ReadonlyArray<OpenRouterProviderCatalogEntry>
}) {
  const entries = useMemo(() => {
    if (slugs.length === 0) return []
    const bySlug = new Map<string, OpenRouterProviderCatalogEntry>()
    for (const entry of catalog) bySlug.set(entry.slug.toLowerCase(), entry)
    const seen = new Set<string>()
    const out: Array<OpenRouterProviderCatalogEntry> = []
    for (const raw of slugs) {
      const base = baseProviderSlug(raw)
      if (seen.has(base)) continue
      const match = bySlug.get(raw.trim().toLowerCase()) ?? bySlug.get(base)
      if (!match) continue
      seen.add(base)
      out.push(match)
    }
    return out
  }, [catalog, slugs])
  if (entries.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border bg-surface-raised/50 p-2.5 text-xs">
      <span className="font-medium text-text">Selected provider policies</span>
      <ul className="flex flex-col gap-1">
        {entries.map((entry) => {
          const jurisdiction = formatProviderJurisdiction(entry)
          return (
            <li key={entry.slug} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-muted">
              <span className="flex flex-wrap items-center gap-x-2">
                <span className="font-medium text-text">{entry.name}</span>
                <span className="font-mono">{entry.slug}</span>
                {jurisdiction && <span>{jurisdiction}</span>}
              </span>
              <ProviderPolicyLinks entry={entry} />
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const formatEndpointPrice = (endpoint: ModelEndpoint): string => {
  const p = endpoint.price
  if (!p) return "price unlisted"
  const c = p.currency ?? "USD"
  const parts = [`${formatRate({ amount: p.input, currency: c })} / ${formatRate({ amount: p.output, currency: c })}`]
  if (p.cacheRead !== undefined) parts.push(`cache read ${formatRate({ amount: p.cacheRead, currency: c })}`)
  if (p.cacheWrite !== undefined) parts.push(`write ${formatRate({ amount: p.cacheWrite, currency: c })}`)
  if (p.cacheWriteLong !== undefined) parts.push(`1h ${formatRate({ amount: p.cacheWriteLong, currency: c })}`)
  if (p.tiers && p.tiers.length > 0) parts.push(`+${p.tiers.length} tier${p.tiers.length === 1 ? "" : "s"}`)
  return parts.join(" · ")
}

const formatEndpointTooltip = (endpoint: ModelEndpoint): string => {
  const p = endpoint.price
  if (!p) return "OpenRouter did not list pricing for this endpoint."
  const c = p.currency ?? "USD"
  const lines = [
    `Input: ${formatRate({ amount: p.input, currency: c })}/M`,
    `Output: ${formatRate({ amount: p.output, currency: c })}/M`
  ]
  if (p.cacheRead !== undefined) lines.push(`Cache read: ${formatRate({ amount: p.cacheRead, currency: c })}/M`)
  if (p.cacheWrite !== undefined) lines.push(`Cache write: ${formatRate({ amount: p.cacheWrite, currency: c })}/M`)
  if (p.cacheWriteLong !== undefined)
    lines.push(`Cache write (1h): ${formatRate({ amount: p.cacheWriteLong, currency: c })}/M`)
  if (p.tiers && p.tiers.length > 0) lines.push(`${p.tiers.length} long-context pricing tier(s)`)
  return lines.join(" · ")
}

const formatTokensShort = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n))

const fetchedTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" })

type InheritMode = "inherit" | "custom" | "clear"

const listModeOf = (
  modelRecord: Readonly<Record<string, unknown>>,
  key: "only" | "order",
  hasConnectionDefault: boolean
): InheritMode => {
  if (!Object.hasOwn(modelRecord, key) || modelRecord[key] === undefined) return "inherit"
  if (modelRecord[key] === null) return "clear"
  return hasConnectionDefault || Array.isArray(modelRecord[key]) ? "custom" : "inherit"
}

const constraintModeOf = (modelRecord: Readonly<Record<string, unknown>>, key: string): InheritMode => {
  if (!Object.hasOwn(modelRecord, key) || modelRecord[key] === undefined) return "inherit"
  if (modelRecord[key] === null) return "clear"
  return "custom"
}

/**
 * Per-model OpenRouter provider routing section (`ModelSettingsEditor` & `ModelMassEditDialog`).
 * Displays live endpoints (ZDR, pricing, quantization, health, shim rules), explicit connection
 * inheritance/overrides (`Extend` vs `Replace` for `ignore`), conflict/zero-match warnings,
 * and the exact merged `provider` payload.
 */
export function OpenRouterModelRouting({
  model,
  connectionId,
  connectionRouting,
  routingRecord,
  onChange,
  many = false,
  endpointsLoading = false,
  onEndpointsRefreshed
}: {
  /** Present for single-model editing; null for mass edit. */
  model: Model | null
  connectionId: ConnectionId | null | undefined
  connectionRouting: OpenRouterRouting | undefined
  routingRecord: Readonly<Record<string, unknown>>
  onChange: (next: Readonly<Record<string, unknown>> | undefined) => void
  many?: boolean
  endpointsLoading?: boolean
  onEndpointsRefreshed?: (endpoints: ModelEndpoints) => void
}) {
  const { providers } = useOpenRouterProviderCatalog(connectionId)
  const catalogBySlug = useMemo(() => {
    const map = new Map<string, OpenRouterProviderCatalogEntry>()
    for (const entry of providers) map.set(entry.slug.toLowerCase(), entry)
    return map
  }, [providers])
  const refreshAction = useAction()
  const [refreshed, setRefreshed] = useState<{
    readonly modelId: string
    readonly endpoints: ModelEndpoints
  } | null>(null)
  const propEndpoints = model?.upstream.endpoints
  const endpointsInfo =
    model &&
    refreshed &&
    refreshed.modelId === model.id &&
    refreshed.endpoints.fetchedAt >= (propEndpoints?.fetchedAt ?? 0)
      ? refreshed.endpoints
      : propEndpoints
  const endpoints = endpointsInfo?.list ?? EMPTY_ENDPOINTS
  const isModelScoped = !many && model !== null
  const isEndpointsLoading = isModelScoped && (endpointsLoading || refreshAction.pending || endpointsInfo === undefined)
  const routeRules: ReadonlyArray<RouteRule> = model?.upstream.routes ?? []
  const headlineContext = model?.upstream.context
  const merged = useMemo(
    () => mergeOpenRouterRouting(connectionRouting, routingRecord),
    [connectionRouting, routingRecord]
  )
  const evaluation = useMemo(() => evaluateEndpoints(endpoints, merged), [endpoints, merged])
  const availableQuants = useMemo(
    () => new Set(endpoints.map((e) => e.quantization?.toLowerCase()).filter((q): q is string => Boolean(q))),
    [endpoints]
  )
  const [extraRows, setExtraRows] = useState<ReadonlyArray<Row>>(() => extraRowsOf(routingRecord))

  const conn = connectionRouting ?? {}
  const connHasOnly = (conn.only?.length ?? 0) > 0
  const connHasOrder = (conn.order?.length ?? 0) > 0
  const connHasIgnore = (conn.ignore?.length ?? 0) > 0

  const onlyMode = listModeOf(routingRecord, "only", connHasOnly)
  const orderMode = listModeOf(routingRecord, "order", connHasOrder)
  const ignoreMode: OpenRouterIgnoreMode = routingRecord.ignoreMode === "replace" ? "replace" : "extend"

  const modelOnly = Array.isArray(routingRecord.only)
    ? routingRecord.only.filter((s): s is string => typeof s === "string")
    : []
  const modelOrder = Array.isArray(routingRecord.order)
    ? routingRecord.order.filter((s): s is string => typeof s === "string")
    : []
  const modelIgnore = Array.isArray(routingRecord.ignore)
    ? routingRecord.ignore.filter((s): s is string => typeof s === "string")
    : []

  const updateRouting = (patchObj: Readonly<Record<string, unknown>>) => {
    const next: Record<string, unknown> = { ...routingRecord }
    for (const [k, v] of Object.entries(patchObj)) {
      if (v === undefined) delete next[k]
      else next[k] = v
    }
    if (next.ignoreMode === "extend") delete next.ignoreMode
    onChange(Object.keys(next).length > 0 ? next : undefined)
  }

  const toggleInList = (key: "only" | "order" | "ignore", slug: string) => {
    const current = key === "only" ? modelOnly : key === "order" ? modelOrder : modelIgnore
    const exists = current.some((s) => s.toLowerCase() === slug.toLowerCase())
    const nextList = exists ? current.filter((s) => s.toLowerCase() !== slug.toLowerCase()) : [...current, slug]
    if (key === "ignore") {
      updateRouting({
        ignore: nextList.length > 0 ? nextList : undefined
      })
    } else {
      updateRouting({
        [key]: nextList.length > 0 ? nextList : undefined
      })
    }
  }

  // Count providers with >1 endpoint so we know when to offer base-provider pinning too.
  const providerCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const ep of endpoints) {
      const base = baseProviderSlug(ep.tag)
      counts.set(base, (counts.get(base) ?? 0) + 1)
    }
    return counts
  }, [endpoints])

  const secondaryCount = countSecondary(routingRecord)
  const connSortLabel = conn.sort ? SORT_LABELS[conn.sort] : "OpenRouter default"
  const connZdrLabel = conn.zdr ? "ZDR only" : "Off"
  const connDcLabel = conn.data_collection === "deny" ? "Deny" : "Allow"
  const connFbLabel = conn.allow_fallbacks === false ? "Forbid" : "Allow"

  const quantMode = constraintModeOf(routingRecord, "quantizations")
  const priceMode = constraintModeOf(routingRecord, "max_price")
  const throughputMode = constraintModeOf(routingRecord, "preferred_min_throughput")
  const latencyMode = constraintModeOf(routingRecord, "preferred_max_latency")

  return (
    <div className="flex min-w-0 flex-col gap-4" data-openrouter-routing="">
      {/* Summary line */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>Effective: {summarizeRouting(merged)}</span>
        {model && (
          <div className="flex items-center gap-2">
            {endpointsInfo && (
              <span>
                {endpointsInfo.error
                  ? "Refresh failed"
                  : `Updated ${fetchedTimeFormat.format(endpointsInfo.fetchedAt)}`}
              </span>
            )}
            <Button
              size="chip"
              variant="ghost"
              pending={refreshAction.pending || endpointsLoading}
              hint="Fetches OpenRouter’s latest endpoints, prices, ZDR status, and live health for this model."
              onClick={() =>
                void refreshAction
                  .run((client) => client("RefreshModelEndpoints", { modelId: model.id }), ["models"])
                  .then((result) => {
                    if (result.ok && result.value.upstream.endpoints) {
                      onEndpointsRefreshed?.(result.value.upstream.endpoints)
                      setRefreshed({ modelId: model.id, endpoints: result.value.upstream.endpoints })
                    }
                  })
              }
            >
              Refresh providers
            </Button>
          </div>
        )}
      </div>

      {/* Explicit conflicts */}
      {merged.conflicts.length > 0 && (
        <Alert
          tone="warning"
          title="Routing conflict"
          actions={
            merged.conflicts.some((c) => c.ignoredBy === "connection") && ignoreMode === "extend" ? (
              <Button
                size="chip"
                variant="ghost"
                hint="Switches this model’s blocklist from Extend to Replace so the connection blocklist no longer blocks this provider."
                onClick={() => updateRouting({ ignoreMode: "replace" })}
              >
                Switch blocklist to Replace
              </Button>
            ) : undefined
          }
        >
          {merged.conflicts.map((c) => (
            <p key={`${c.list}:${c.slug}`} className="text-sm">
              <code>{c.slug}</code> is in {c.list === "only" ? "Only these providers" : "Preferred order"}, but is
              blocked by <code>{c.ignoredSlug}</code> (
              {c.ignoredBy === "connection"
                ? "inherited from connection blocklist"
                : c.ignoredBy === "both"
                  ? "blocked by both connection and model"
                  : "in this model’s blocklist"}
              ).
            </p>
          ))}
        </Alert>
      )}

      {/* Zero-match warning */}
      {!many && endpoints.length > 0 && evaluation.eligibleCount === 0 && (
        <Alert tone="danger" title="No endpoints match effective routing">
          <p className="text-sm">
            0 of {evaluation.totalCount} endpoints for this model satisfy the active filters
            {evaluation.blockingReasons.length > 0 ? ` (${evaluation.blockingReasons.join(", ")})` : ""}. Requests will
            fail with 404 until you relax a filter for this model.
          </p>
        </Alert>
      )}

      {/* Live endpoints interactive picker (single model) */}
      {!many && model && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-text">
              Available endpoints
              {endpoints.length > 0 && (
                <span className="ml-1.5 font-normal text-muted">
                  ({evaluation.eligibleCount} of {evaluation.totalCount} eligible)
                </span>
              )}
            </span>
          </div>
          {endpoints.length === 0 ? (
            <p className="text-xs text-muted">
              {isEndpointsLoading
                ? "Loading available providers, ZDR policies, and pricing from OpenRouter…"
                : endpointsInfo?.error
                  ? `Couldn’t fetch endpoints (${endpointsInfo.error}). Click Refresh providers to retry.`
                  : "OpenRouter returned no active endpoints for this model ID."}
            </p>
          ) : (
            <ul
              className="flex max-h-72 flex-col gap-2 overflow-y-auto overscroll-contain pr-1"
              data-openrouter-endpoints=""
            >
              {endpoints.map((ep) => {
                const ev = evaluation.byTag[ep.tag]
                const base = baseProviderSlug(ep.tag)
                const providerEntry = catalogBySlug.get(ep.tag.toLowerCase()) ?? catalogBySlug.get(base)
                const jurisdiction = formatProviderJurisdiction(providerEntry)
                const caps = formatEndpointCapabilities(ep.supportedParameters)
                const inOnly = modelOnly.some((s) => s.toLowerCase() === ep.tag.toLowerCase())
                const baseInOnly = base !== ep.tag.toLowerCase() && modelOnly.some((s) => s.toLowerCase() === base)
                const inOrder = modelOrder.some((s) => s.toLowerCase() === ep.tag.toLowerCase())
                const inIgnore = modelIgnore.some((s) => s.toLowerCase() === ep.tag.toLowerCase())
                const matchingRules = routeRules.filter((rule) =>
                  rule.upstreams.some((u) => slugMatchesEndpoint(u.slug, ep.tag, ep.name, ep.serviceTier))
                )
                const smallerContext =
                  headlineContext !== undefined && ep.context !== undefined && ep.context < headlineContext
                const hasLinks =
                  Boolean(safeExternalUrl(providerEntry?.privacyPolicyUrl)) ||
                  Boolean(safeExternalUrl(providerEntry?.termsOfServiceUrl)) ||
                  Boolean(safeExternalUrl(providerEntry?.statusPageUrl))
                return (
                  <li
                    key={ep.tag}
                    data-endpoint-tag={ep.tag}
                    className={`flex flex-col gap-1.5 rounded-md border p-2.5 text-xs ${
                      ev?.eligible === false
                        ? "border-border/70 bg-surface-raised/40 opacity-75"
                        : inOnly || baseInOnly
                          ? "border-accent/50 bg-surface-raised"
                          : "border-border bg-surface"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-medium text-text">{ep.name}</span>
                        <span className="font-mono text-muted">{ep.tag}</span>
                        {ep.zdr === "zdr" && (
                          <Tooltip label="Zero Data Retention: OpenRouter reports this endpoint does not retain prompts or completions.">
                            <span>
                              <Badge size="sm" tone="success">
                                ZDR
                              </Badge>
                            </span>
                          </Tooltip>
                        )}
                        {ep.zdr === "safety_retention" && (
                          <Tooltip label="Safety Retention: OpenRouter reports this endpoint may retain prompts briefly for abuse prevention only, never for training.">
                            <span>
                              <Badge size="sm" tone="neutral">
                                Safety retention
                              </Badge>
                            </span>
                          </Tooltip>
                        )}
                        {(ep.zdr === "none" || ep.zdr === undefined) && (
                          <Tooltip label="Not listed on OpenRouter’s ZDR directory: data retention follows this provider’s privacy policy.">
                            <span>
                              <Badge size="sm" tone={merged.effective.zdr ? "warning" : "neutral"}>
                                Non-ZDR
                              </Badge>
                            </span>
                          </Tooltip>
                        )}
                        {ep.quantization && ep.quantization !== "unknown" && <Badge size="sm">{ep.quantization}</Badge>}
                        {ep.serviceTier && ep.serviceTier !== "default" && (
                          <Badge size="sm" tone="accent">
                            {ep.serviceTier}
                          </Badge>
                        )}
                        {ev?.orderIndex !== undefined && (
                          <Badge size="sm" tone="accent">
                            #{ev.orderIndex}
                          </Badge>
                        )}
                        {ev?.degraded && (
                          <Badge size="sm" tone="danger">
                            Degraded
                          </Badge>
                        )}
                        {matchingRules.map((rule) => (
                          <Tooltip key={rule.id} label={rule.label}>
                            <span>
                              <Badge size="sm" tone="warning">
                                {rule.fails}
                              </Badge>
                            </span>
                          </Tooltip>
                        ))}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        <Button
                          size="chip"
                          variant={inOnly ? "primary" : "ghost"}
                          hint={
                            inOnly
                              ? `Remove ${ep.tag} from this model’s Only list.`
                              : `Allow only ${ep.tag} (pin this endpoint).`
                          }
                          onClick={() => toggleInList("only", ep.tag)}
                        >
                          {inOnly ? "Only ✓" : "Only"}
                        </Button>
                        {(providerCounts.get(base) ?? 0) > 1 && base !== ep.tag.toLowerCase() && (
                          <Button
                            size="chip"
                            variant={baseInOnly ? "primary" : "ghost"}
                            hint={`Pin all variants of ${ep.name} (${base}).`}
                            onClick={() => toggleInList("only", base)}
                          >
                            {baseInOnly ? `All ${base} ✓` : `All ${base}`}
                          </Button>
                        )}
                        <Button
                          size="chip"
                          variant={inOrder ? "primary" : "ghost"}
                          hint={
                            inOrder ? `Remove ${ep.tag} from Preferred order.` : `Add ${ep.tag} to Preferred order.`
                          }
                          onClick={() => toggleInList("order", ep.tag)}
                        >
                          {inOrder ? "Ordered ✓" : "Order"}
                        </Button>
                        <Button
                          size="chip"
                          variant={inIgnore ? "danger" : "ghost"}
                          hint={
                            inIgnore
                              ? `Remove ${ep.tag} from this model’s Exclude list.`
                              : `Exclude ${ep.tag} for this model.`
                          }
                          onClick={() => toggleInList("ignore", ep.tag)}
                        >
                          {inIgnore ? "Excluded" : "Exclude"}
                        </Button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted tabular-nums">
                      <Tooltip label={formatEndpointTooltip(ep)}>
                        <span className="text-text">{formatEndpointPrice(ep)}</span>
                      </Tooltip>
                      {ep.context !== undefined && (
                        <span className={smallerContext ? "text-warning" : undefined}>
                          {formatTokensShort(ep.context)} ctx
                          {ep.maxPrompt !== undefined && ep.maxPrompt !== ep.context
                            ? ` (${formatTokensShort(ep.maxPrompt)} in)`
                            : ""}
                          {ep.maxOutput !== undefined ? ` / ${formatTokensShort(ep.maxOutput)} out` : ""}
                        </span>
                      )}
                      {ep.latencyP50Ms !== undefined && <span>{(ep.latencyP50Ms / 1000).toFixed(2)}s TTFT</span>}
                      {ep.throughputP50 !== undefined && <span>{Math.round(ep.throughputP50)} tok/s</span>}
                      {ep.uptime30m !== undefined ? (
                        <span>{ep.uptime30m.toFixed(1)}% up (30m)</span>
                      ) : ep.uptime1d !== undefined ? (
                        <span>{ep.uptime1d.toFixed(1)}% up (1d)</span>
                      ) : null}
                      {ep.implicitCaching && <span>implicit cache</span>}
                    </div>
                    {(jurisdiction || caps || hasLinks) && (
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-muted">
                        <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                          {jurisdiction && <span>{jurisdiction}</span>}
                          {caps && (
                            <Tooltip label={`Supported parameters: ${caps.all}`}>
                              <span>
                                {caps.short.length > 0
                                  ? `${caps.short.join(", ")} (${ep.supportedParameters!.length} params)`
                                  : `${ep.supportedParameters!.length} params`}
                              </span>
                            </Tooltip>
                          )}
                        </span>
                        <ProviderPolicyLinks entry={providerEntry} />
                      </div>
                    )}
                    {ev && ev.reasons.length > 0 && <p className="text-warning">{ev.reasons.join(" · ")}</p>}
                    {ev && ev.notes.length > 0 && ev.eligible && <p className="text-muted">{ev.notes.join(" · ")}</p>}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {/* Primary model policy overrides */}
      <div className="grid gap-4 @2xl:grid-cols-2">
        <Field
          label="Sort priority"
          about="How OpenRouter ranks eligible providers for this model. Overrides the connection’s default sort."
        >
          <Select
            items={[
              { value: "inherit", label: `Connection default (${connSortLabel})` },
              { value: "default", label: "OpenRouter default", description: "Balanced price, speed, and reliability." },
              { value: "price", label: "Lowest price" },
              { value: "throughput", label: "Highest throughput" },
              { value: "latency", label: "Lowest latency" }
            ]}
            value={
              !Object.hasOwn(routingRecord, "sort") || routingRecord.sort === undefined
                ? "inherit"
                : routingRecord.sort === null || routingRecord.sort === "default"
                  ? "default"
                  : String(routingRecord.sort)
            }
            onValueChange={(next) =>
              updateRouting({ sort: next === "inherit" ? undefined : next === "default" ? "default" : next })
            }
          />
        </Field>
        <Field
          label="Zero Data Retention (ZDR)"
          about="Restrict this model to ZDR endpoints, or opt out of the connection’s ZDR default. Note: cannot override ZDR enforced in your OpenRouter website privacy settings."
        >
          <Select
            items={[
              { value: "inherit", label: `Connection default (${connZdrLabel})` },
              { value: "yes", label: "ZDR only", description: "Require Zero Data Retention endpoints." },
              {
                value: "no",
                label: "Allow non-ZDR",
                description: "Overrides the connection’s ZDR setting for this model."
              }
            ]}
            value={
              !Object.hasOwn(routingRecord, "zdr") || routingRecord.zdr === undefined
                ? "inherit"
                : routingRecord.zdr === true
                  ? "yes"
                  : "no"
            }
            onValueChange={(next) => updateRouting({ zdr: next === "inherit" ? undefined : next === "yes" })}
          />
        </Field>
        <Field label="Data collection" about="Whether providers that store or train on prompts may serve this model.">
          <Select
            items={[
              { value: "inherit", label: `Connection default (${connDcLabel})` },
              { value: "allow", label: "Allow" },
              { value: "deny", label: "Deny (no logging / training)" }
            ]}
            value={
              !Object.hasOwn(routingRecord, "data_collection") || routingRecord.data_collection === undefined
                ? "inherit"
                : String(routingRecord.data_collection)
            }
            onValueChange={(next) => updateRouting({ data_collection: next === "inherit" ? undefined : next })}
          />
        </Field>
        <Field
          label="Allow fallback providers"
          about="Whether OpenRouter may use backup providers when primary or ordered providers fail."
        >
          <Select
            items={[
              { value: "inherit", label: `Connection default (${connFbLabel})` },
              { value: "yes", label: "Allow" },
              { value: "no", label: "Forbid" }
            ]}
            value={
              !Object.hasOwn(routingRecord, "allow_fallbacks") || routingRecord.allow_fallbacks === undefined
                ? "inherit"
                : routingRecord.allow_fallbacks === true
                  ? "yes"
                  : "no"
            }
            onValueChange={(next) =>
              updateRouting({ allow_fallbacks: next === "inherit" ? undefined : next === "yes" })
            }
          />
        </Field>
      </div>

      {/* Provider allowlist (only) */}
      <div className="flex flex-col gap-2">
        {connHasOnly && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted">
              Connection allowlist: <span className="font-mono">{conn.only!.join(", ")}</span>
            </span>
            <Segmented
              label="Allowlist inheritance"
              size="compact"
              value={onlyMode}
              onValueChange={(mode) => {
                if (mode === "inherit") updateRouting({ only: undefined })
                else if (mode === "clear") updateRouting({ only: null })
                else updateRouting({ only: modelOnly.length > 0 ? modelOnly : [...(conn.only ?? [])] })
              }}
              options={[
                { value: "inherit", label: "Use connection" },
                { value: "custom", label: "Custom" },
                { value: "clear", label: "Allow any" }
              ]}
            />
          </div>
        )}
        {(!connHasOnly || onlyMode === "custom") && (
          <ProviderSlugPicker
            label="Only these providers"
            about="Send this model only to these providers or endpoint variants. Choosing one pins it for pricing and compatibility rules."
            value={modelOnly}
            onChange={(next) => updateRouting({ only: next.length > 0 ? next : undefined })}
            catalog={providers}
            endpoints={endpoints}
            endpointsOnly={isModelScoped}
            loading={isEndpointsLoading}
          />
        )}
      </div>

      {/* Provider blocklist (ignore) with explicit Extend vs Replace */}
      <div className="flex flex-col gap-2">
        {connHasIgnore && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted">
              Connection blocklist:{" "}
              <span className={`font-mono ${ignoreMode === "replace" ? "line-through" : ""}`}>
                {conn.ignore!.join(", ")}
              </span>
            </span>
            <Segmented
              label="Blocklist inheritance"
              size="compact"
              value={ignoreMode}
              onValueChange={(mode: OpenRouterIgnoreMode) =>
                updateRouting({ ignoreMode: mode === "replace" ? "replace" : undefined })
              }
              options={[
                {
                  value: "extend",
                  label: "Extend connection",
                  description: "Combine this model’s excluded providers with the connection’s blocklist."
                },
                {
                  value: "replace",
                  label: "Replace connection",
                  description: "Ignore the connection’s blocklist for this model and use only the list below."
                }
              ]}
            />
          </div>
        )}
        <ProviderSlugPicker
          label={
            connHasIgnore
              ? ignoreMode === "extend"
                ? "Also never these providers"
                : "Never these providers (replaces connection)"
              : "Never these providers"
          }
          about={
            ignoreMode === "extend" && connHasIgnore
              ? "Added on top of the connection’s blocklist for this model."
              : "Never send this model to these providers."
          }
          value={modelIgnore}
          onChange={(next) => updateRouting({ ignore: next.length > 0 ? next : undefined })}
          catalog={providers}
          endpoints={endpoints}
          endpointsOnly={isModelScoped}
          loading={isEndpointsLoading}
        />
      </div>

      {/* Preferred order */}
      <div className="flex flex-col gap-2">
        {connHasOrder && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted">
              Connection order: <span className="font-mono">{conn.order!.join(" → ")}</span>
            </span>
            <Segmented
              label="Preferred order inheritance"
              size="compact"
              value={orderMode}
              onValueChange={(mode) => {
                if (mode === "inherit") updateRouting({ order: undefined })
                else if (mode === "clear") updateRouting({ order: null })
                else updateRouting({ order: modelOrder.length > 0 ? modelOrder : [...(conn.order ?? [])] })
              }}
              options={[
                { value: "inherit", label: "Use connection" },
                { value: "custom", label: "Custom" },
                { value: "clear", label: "No order" }
              ]}
            />
          </div>
        )}
        {(!connHasOrder || orderMode === "custom") && (
          <ProviderSlugPicker
            label="Preferred order"
            about="Try these providers first, in order, before falling back (unless fallbacks are off)."
            value={modelOrder}
            onChange={(next) => updateRouting({ order: next.length > 0 ? next : undefined })}
            catalog={providers}
            endpoints={endpoints}
            endpointsOnly={isModelScoped}
            loading={isEndpointsLoading}
            ordered
          />
        )}
      </div>

      {/* Secondary constraints */}
      <Disclosure
        title={secondaryCount > 0 ? `More constraints (${secondaryCount})` : "More constraints"}
        hint="Quantizations, max price, performance thresholds, parameter requirements, and raw extra fields."
      >
        <div className="flex flex-col gap-4">
          {/* Quantizations */}
          <div className="flex flex-col gap-2">
            {conn.quantizations && conn.quantizations.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted">
                  Connection quantizations: <span className="font-mono">{conn.quantizations.join(", ")}</span>
                </span>
                <Segmented
                  label="Quantizations inheritance"
                  size="compact"
                  value={quantMode}
                  onValueChange={(mode) => {
                    if (mode === "inherit") updateRouting({ quantizations: undefined })
                    else if (mode === "clear") updateRouting({ quantizations: null })
                    else updateRouting({ quantizations: [...(conn.quantizations ?? [])] })
                  }}
                  options={[
                    { value: "inherit", label: "Use connection" },
                    { value: "custom", label: "Custom" },
                    { value: "clear", label: "Any" }
                  ]}
                />
              </div>
            )}
            {(!conn.quantizations?.length || quantMode === "custom") && (
              <Field
                label="Quantizations"
                about="Filter endpoints by precision (fp4 includes mxfp4/nvfp4; fp8 includes mxfp8)."
              >
                <MultiSelect
                  items={quantItems(availableQuants)}
                  value={
                    Array.isArray(routingRecord.quantizations)
                      ? (routingRecord.quantizations as ReadonlyArray<OpenRouterQuantization>)
                      : []
                  }
                  onValueChange={(next) => updateRouting({ quantizations: next.length > 0 ? next : undefined })}
                  addLabel="Add quantization"
                  chosenLabel="Model quantizations"
                  listLabel="Choose quantizations"
                />
              </Field>
            )}
          </div>

          {/* Max price */}
          <div className="flex flex-col gap-2">
            {conn.max_price && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted">Connection sets a max price cap.</span>
                <Segmented
                  label="Max price inheritance"
                  size="compact"
                  value={priceMode}
                  onValueChange={(mode) => {
                    if (mode === "inherit") updateRouting({ max_price: undefined })
                    else if (mode === "clear") updateRouting({ max_price: null })
                    else updateRouting({ max_price: { ...conn.max_price } })
                  }}
                  options={[
                    { value: "inherit", label: "Use connection" },
                    { value: "custom", label: "Custom" },
                    { value: "clear", label: "No cap" }
                  ]}
                />
              </div>
            )}
            {(!conn.max_price || priceMode === "custom") && (
              <MaxPriceInputs
                value={isRecord(routingRecord.max_price) ? (routingRecord.max_price as OpenRouterMaxPrice) : undefined}
                onChange={(next) => updateRouting({ max_price: next })}
              />
            )}
          </div>

          {/* Performance thresholds */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              {conn.preferred_min_throughput !== undefined && (
                <Segmented
                  label="Min throughput inheritance"
                  size="compact"
                  value={throughputMode}
                  onValueChange={(mode) => {
                    if (mode === "inherit") updateRouting({ preferred_min_throughput: undefined })
                    else if (mode === "clear") updateRouting({ preferred_min_throughput: null })
                    else updateRouting({ preferred_min_throughput: conn.preferred_min_throughput })
                  }}
                  options={[
                    { value: "inherit", label: "Connection" },
                    { value: "custom", label: "Custom" },
                    { value: "clear", label: "None" }
                  ]}
                />
              )}
              {(conn.preferred_min_throughput === undefined || throughputMode === "custom") && (
                <ThresholdInputs
                  label="Preferred min throughput (tok/s)"
                  about="Deprioritizes endpoints slower than this threshold."
                  placeholder="e.g. 50"
                  value={routingRecord.preferred_min_throughput as OpenRouterThreshold | undefined}
                  onChange={(next) => updateRouting({ preferred_min_throughput: next })}
                />
              )}
            </div>
            <div className="flex flex-col gap-2">
              {conn.preferred_max_latency !== undefined && (
                <Segmented
                  label="Max latency inheritance"
                  size="compact"
                  value={latencyMode}
                  onValueChange={(mode) => {
                    if (mode === "inherit") updateRouting({ preferred_max_latency: undefined })
                    else if (mode === "clear") updateRouting({ preferred_max_latency: null })
                    else updateRouting({ preferred_max_latency: conn.preferred_max_latency })
                  }}
                  options={[
                    { value: "inherit", label: "Connection" },
                    { value: "custom", label: "Custom" },
                    { value: "clear", label: "None" }
                  ]}
                />
              )}
              {(conn.preferred_max_latency === undefined || latencyMode === "custom") && (
                <ThresholdInputs
                  label="Preferred max latency (seconds)"
                  about="Deprioritizes endpoints slower to first token than this threshold."
                  placeholder="e.g. 2"
                  value={routingRecord.preferred_max_latency as OpenRouterThreshold | undefined}
                  onChange={(next) => updateRouting({ preferred_max_latency: next })}
                />
              )}
            </div>
          </div>

          {/* Require parameters & Distillable text */}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Require all parameters"
              about="Only route to providers that support every parameter sent in the request."
            >
              <Select
                items={[
                  { value: "inherit", label: `Connection default (${conn.require_parameters ? "Yes" : "No"})` },
                  { value: "yes", label: "Yes" },
                  { value: "no", label: "No" }
                ]}
                value={
                  !Object.hasOwn(routingRecord, "require_parameters") || routingRecord.require_parameters === undefined
                    ? "inherit"
                    : routingRecord.require_parameters === true
                      ? "yes"
                      : "no"
                }
                onValueChange={(next) =>
                  updateRouting({ require_parameters: next === "inherit" ? undefined : next === "yes" })
                }
              />
            </Field>
            <Field
              label="Distillable text only"
              about="Only route to endpoints where the author allows text distillation."
            >
              <Select
                items={[
                  { value: "inherit", label: `Connection default (${conn.enforce_distillable_text ? "Yes" : "No"})` },
                  { value: "yes", label: "Yes" },
                  { value: "no", label: "No" }
                ]}
                value={
                  !Object.hasOwn(routingRecord, "enforce_distillable_text") ||
                  routingRecord.enforce_distillable_text === undefined
                    ? "inherit"
                    : routingRecord.enforce_distillable_text === true
                      ? "yes"
                      : "no"
                }
                onValueChange={(next) =>
                  updateRouting({ enforce_distillable_text: next === "inherit" ? undefined : next === "yes" })
                }
              />
            </Field>
          </div>

          <RowsEditor
            label="Extra routing options"
            about="Other fields of OpenRouter’s provider routing, by name: a number, true or false, or text."
            field="routing"
            rows={extraRows}
            name={{ label: "Routing option name", placeholder: "partition" }}
            value={{ label: "Routing option value", placeholder: "none" }}
            add="Add a routing option"
            tag={keptTagFor(routingRecord)}
            onRows={(rows) => {
              setExtraRows(rows)
              const own = Object.fromEntries(
                Object.entries(routingRecord).filter(([k]) => OPENROUTER_ROUTING_KEYS.has(k) && k !== "extra")
              )
              const rec = recordOf(rows, routingRecord)
              const next = { ...own, ...(rec ?? {}) }
              onChange(Object.keys(next).length > 0 ? next : undefined)
            }}
          />
        </div>
      </Disclosure>

      {/* Effective wire payload preview */}
      <Disclosure
        title="Effective provider payload"
        hint="Shows the exact provider object sent to OpenRouter after combining connection defaults and model overrides."
      >
        {merged.wire ? (
          <pre
            data-effective-routing-json=""
            className="overflow-x-auto rounded-md border border-border bg-surface-raised p-2.5 font-mono text-xs text-text"
          >
            {JSON.stringify(merged.wire, null, 2)}
          </pre>
        ) : (
          <p className="text-xs text-muted">
            No <code>provider</code> routing object will be sent (OpenRouter default routing applies).
          </p>
        )}
      </Disclosure>
    </div>
  )
}
