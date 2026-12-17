// A provider's settings in the connection forms (providerDefinitions.ts): the region and key type
// fields a provider needs, and the advanced section with each setting it sets up, shown at the
// provider's default until the user changes it, and how it counts tokens. A connection stores
// only the changes.
import type { InferHubRouting } from "@dreamspan/shared/inferhubRouting.ts"
import type { NagaRouting } from "@dreamspan/shared/nagaRouting.ts"
import type { OpenRouterRouting } from "@dreamspan/shared/openrouterRouting.ts"
import type { UnoRouterRouting } from "@dreamspan/shared/unorouterRouting.ts"
import { awsRegionOf, providerChanges } from "@dreamspan/shared/providerDefinitions.ts"
import {
  DEFAULT_IDLE_TIMEOUT_S,
  type LimitScope,
  type ProviderInfo,
  type ProviderSettings
} from "@dreamspan/shared/providers.ts"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, formText, Input, SecretInput } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Disclosure } from "../../ui/Surface.tsx"
import { type ReactNode, useState } from "react"
import { parseOptionalInt } from "./data.ts"

type RateLimitUnit = "seconds" | "minutes" | "hours"

const RATE_LIMIT_MULTIPLIERS: Record<RateLimitUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600
}

const MAX_RATE_LIMIT_WINDOW_S = 31_536_000

/** The provider settings as the form holds them: only what the user changed, numbers as typed. */
export interface ProviderDraft {
  readonly toolLoading?: "auto" | "every" | "dispatcher"
  readonly auth?: string
  readonly region?: string
  readonly project?: string
  readonly cacheBreakpoints?: "auto" | "explicit" | "none"
  readonly lookback?: boolean
  readonly maxMarkers?: string
  readonly minTokens?: string
  readonly promptCacheKey?: boolean
  readonly idleTimeoutS?: string
  readonly maxConcurrentScope?: LimitScope
  readonly rateLimitRequests?: string
  readonly rateLimitWindow?: string
  readonly rateLimitUnit?: RateLimitUnit
  readonly rateLimitScope?: LimitScope
  readonly priceEndpoint?: boolean
  readonly imageModelsDisabled?: boolean
  readonly routing?: OpenRouterRouting | undefined
  readonly unorouter?: UnoRouterRouting | undefined
  readonly inferhub?: InferHubRouting | undefined
  readonly naga?: NagaRouting | undefined
}

const rateLimitDraftOf = (
  rateLimit: ProviderSettings["rateLimit"]
): Pick<ProviderDraft, "rateLimitRequests" | "rateLimitWindow" | "rateLimitUnit" | "rateLimitScope"> => {
  if (!rateLimit) return {}
  const scope = rateLimit.scope !== undefined ? { rateLimitScope: rateLimit.scope } : {}
  if (rateLimit.windowS % 3600 === 0) {
    return {
      rateLimitRequests: String(rateLimit.requests),
      rateLimitWindow: String(rateLimit.windowS / 3600),
      rateLimitUnit: "hours",
      ...scope
    }
  }
  if (rateLimit.windowS % 60 === 0) {
    return {
      rateLimitRequests: String(rateLimit.requests),
      rateLimitWindow: String(rateLimit.windowS / 60),
      rateLimitUnit: "minutes",
      ...scope
    }
  }
  return {
    rateLimitRequests: String(rateLimit.requests),
    rateLimitWindow: String(rateLimit.windowS),
    rateLimitUnit: "seconds",
    ...scope
  }
}

/** A connection's stored changes as a draft. */
export const providerDraftOf = ({
  maxMarkers,
  minTokens,
  idleTimeoutS,
  rateLimit,
  ...settings
}: ProviderSettings): ProviderDraft => ({
  ...settings,
  ...(maxMarkers !== undefined ? { maxMarkers: String(maxMarkers) } : {}),
  ...(minTokens !== undefined ? { minTokens: String(minTokens) } : {}),
  ...(idleTimeoutS !== undefined ? { idleTimeoutS: String(idleTimeoutS) } : {}),
  ...rateLimitDraftOf(rateLimit)
})

/** AWS's Region codes, for a provider that doesn't say how its regions are written. */
const awsRegions = { example: "eu-west-1", pattern: "^[a-z]{2}(?:-[a-z]+)+-\\d+$" }

/** A Google Cloud project ID: 6 to 30 lowercase letters, digits and hyphens, from a letter. */
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/

/** The settings in effect, the changes to store, and what's wrong with what's typed. */
export const parseProviderDraft = (provider: ProviderInfo | undefined, draft: ProviderDraft) => {
  // An emptied or mistyped number stays at the provider's default.
  const number = (text: string | undefined) =>
    text === undefined ? { value: null, problem: null } : parseOptionalInt(text, 1)
  const maxMarkers = number(draft.maxMarkers)
  const minTokens = number(draft.minTokens)
  const idleTimeoutS =
    draft.idleTimeoutS === undefined ? { value: null, problem: null } : parseOptionalInt(draft.idleTimeoutS, 10)
  const reqText = draft.rateLimitRequests?.trim() ?? ""
  const winText = draft.rateLimitWindow?.trim() ?? ""
  const unit: RateLimitUnit = draft.rateLimitUnit ?? "seconds"
  const reqParsed =
    reqText === "" && winText === ""
      ? { value: null, problem: null }
      : reqText === ""
        ? { value: null, problem: "Enter how many requests are allowed, or clear both." }
        : parseOptionalInt(reqText, 1)
  const winParsed =
    reqText === "" && winText === ""
      ? { value: null, problem: null }
      : winText === ""
        ? { value: null, problem: "Enter the time window, or clear both." }
        : parseOptionalInt(winText, 1)
  const windowS = winParsed.value === null ? null : winParsed.value * RATE_LIMIT_MULTIPLIERS[unit]
  const rateLimitWindowProblem =
    winParsed.problem ??
    (windowS !== null && (!Number.isSafeInteger(windowS) || windowS > MAX_RATE_LIMIT_WINDOW_S)
      ? "Enter a shorter time window (at most 1 year)."
      : null)
  const rateLimit =
    reqParsed.value !== null && windowS !== null && reqParsed.problem === null && rateLimitWindowProblem === null
      ? {
          requests: reqParsed.value,
          windowS,
          ...(draft.rateLimitScope === "inference" ? { scope: "inference" as const } : {})
        }
      : undefined
  const region = draft.region?.trim() ?? ""
  const regions = provider?.regionFormat ?? awsRegions
  const project = draft.project?.trim() ?? ""
  const settings: ProviderSettings = {
    ...provider?.defaults,
    ...(draft.toolLoading !== undefined ? { toolLoading: draft.toolLoading } : {}),
    ...(draft.auth !== undefined ? { auth: draft.auth } : {}),
    ...(region !== "" ? { region } : {}),
    ...(project !== "" ? { project } : {}),
    ...(draft.cacheBreakpoints !== undefined ? { cacheBreakpoints: draft.cacheBreakpoints } : {}),
    ...(draft.lookback !== undefined ? { lookback: draft.lookback } : {}),
    ...(maxMarkers.value !== null ? { maxMarkers: maxMarkers.value } : {}),
    ...(minTokens.value !== null ? { minTokens: minTokens.value } : {}),
    ...(draft.promptCacheKey !== undefined ? { promptCacheKey: draft.promptCacheKey } : {}),
    ...(idleTimeoutS.value !== null ? { idleTimeoutS: idleTimeoutS.value } : {}),
    ...(draft.maxConcurrentScope === "inference" ? { maxConcurrentScope: "inference" as const } : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
    ...(draft.priceEndpoint !== undefined ? { priceEndpoint: draft.priceEndpoint } : {}),
    ...(draft.imageModelsDisabled !== undefined ? { imageModelsDisabled: draft.imageModelsDisabled } : {}),
    ...(draft.routing !== undefined ? { routing: draft.routing } : {}),
    ...(draft.unorouter !== undefined ? { unorouter: draft.unorouter } : {}),
    ...(draft.inferhub !== undefined ? { inferhub: draft.inferhub } : {}),
    ...(draft.naga !== undefined ? { naga: draft.naga } : {})
  }
  return {
    settings,
    changes: providerChanges(provider, settings),
    problems: {
      region:
        region !== "" && !new RegExp(regions.pattern).test(region)
          ? `Enter a region code, such as ${regions.example}.`
          : null,
      project: project !== "" && !PROJECT.test(project) ? "Enter a project ID, such as my-project-123456." : null,
      maxMarkers: maxMarkers.problem,
      minTokens: minTokens.problem,
      idleTimeoutS: idleTimeoutS.problem,
      rateLimitRequests: reqParsed.problem,
      rateLimitWindow: rateLimitWindowProblem
    }
  }
}

type AdvancedProblems = Pick<
  ReturnType<typeof parseProviderDraft>["problems"],
  "maxMarkers" | "minTokens" | "idleTimeoutS"
>

/** The provider's Region field, for a provider whose address names one. */
export function RegionField({
  provider,
  draft,
  onChange,
  error
}: {
  provider: ProviderInfo
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
  error: string | null
}) {
  if (!provider.settings.includes("region")) return null
  const placeholder = provider.defaults.region ?? (provider.baseUrl && awsRegionOf(provider.baseUrl)) ?? undefined
  return (
    <Field
      label="Region"
      about={
        provider.regionFormat?.about ??
        "The AWS Region your models run in, such as eu-west-1. It sets the address. Empty uses the one shown."
      }
      error={error}
    >
      <Input
        value={draft.region ?? ""}
        onValueChange={(region) => onChange({ ...draft, region })}
        placeholder={placeholder}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        className="sm:max-w-48"
      />
    </Field>
  )
}

/** The Google Cloud project, for a provider whose requests name one (Vertex AI). */
export function ProjectField({
  provider,
  draft,
  onChange,
  error,
  keyProject
}: {
  provider: ProviderInfo
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
  error: string | null
  /** The project the loaded key file names, if any. */
  keyProject?: string | null
}) {
  if (!provider.settings.includes("project")) return null
  return (
    <Field
      label="Project"
      about="The Google Cloud project ID your requests are billed to. Empty uses the project the key file names."
      error={error}
    >
      <Input
        value={draft.project ?? ""}
        onValueChange={(project) => onChange({ ...draft, project })}
        placeholder={keyProject ?? "From the key file"}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        className="sm:max-w-64"
      />
    </Field>
  )
}

/** What a service account key file shows about itself; null when the text isn't one. */
const serviceAccountOf = (text: string): { email: string; project: string | null } | null => {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") return null
    if (parsed.type !== undefined && parsed.type !== "service_account") return null
    return { email: parsed.client_email, project: typeof parsed.project_id === "string" ? parsed.project_id : null }
  } catch {
    return null
  }
}

/**
 * A service account's JSON key file, read in the browser and sent with the form as `apiKey` (a
 * hidden field), so it's never part of the saved draft.
 */
export function ServiceAccountKeyField({
  about,
  error,
  onLoad
}: {
  about: string | undefined
  error: string | null
  /** The file's account, or null when none is loaded or it isn't a key file. */
  onLoad: (account: { email: string; project: string | null } | null) => void
}) {
  const [key, setKey] = useState<{ text: string; email: string } | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  return (
    <Field
      label="Service account key"
      about={about}
      description={
        key
          ? `Loaded: ${key.email}. Never shown again.`
          : "The JSON key file from Google Cloud’s IAM page. Never shown again."
      }
      error={problem ?? error}
    >
      <Input
        type="file"
        accept=".json,application/json"
        className="py-1.5 leading-5"
        onChange={async (event) => {
          const file = event.currentTarget.files?.[0]
          setKey(null)
          setProblem(null)
          onLoad(null)
          if (!file) return
          const text = file.size > 100_000 ? "" : await file.text().catch(() => "")
          const account = serviceAccountOf(text)
          if (!account) {
            setProblem("This file isn’t a service account’s JSON key.")
            return
          }
          setKey({ text: text.trim(), email: account.email })
          onLoad(account)
        }}
      />
      <input type="hidden" name="apiKey" value={key?.text ?? ""} />
    </Field>
  )
}

/** How the key signs requests, for a provider that takes more than one kind of key. */
export function KeyTypeField({
  provider,
  draft,
  onChange,
  about = "The kind of key you have. Each choice is explained in the list."
}: {
  provider: ProviderInfo
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
  about?: string
}) {
  if (provider.auth.length < 2) return null
  return (
    <Field label="Key type" about={about}>
      <Select
        items={provider.auth.map((choice) => ({ value: choice.id, label: choice.label, description: choice.about }))}
        value={draft.auth ?? provider.defaults.auth ?? provider.auth[0]!.id}
        onValueChange={(auth) => onChange({ ...draft, auth })}
      />
    </Field>
  )
}

/** An AWS access key as a connection stores it: the ID and secret, and a temporary key's session token. */
export const awsKey = (form: HTMLFormElement) => {
  const [id = "", secret = "", token = ""] = ["accessKeyId", "secretAccessKey", "sessionToken"].map((name) =>
    formText(form, name).trim()
  )
  return id === "" && secret === "" ? "" : [id, secret, ...(token === "" ? [] : [token])].join(":")
}

/** The fields of an AWS access key, read with `awsKey`. The secret only signs requests. */
export function AwsKeyFields({
  error,
  onEmptyChange
}: {
  error: string | null
  onEmptyChange: (name: "accessKeyId" | "secretAccessKey") => (empty: boolean) => void
}) {
  return (
    <Fieldset
      legend="AWS access key"
      about="An IAM user’s or role’s access key. Requests are signed with it; the secret itself is never sent."
      description="Never shown again."
    >
      <Field label="Access key ID" about="The key’s ID, such as AKIA… or ASIA…." error={error}>
        <SecretInput name="accessKeyId" masked={false} onEmptyChange={onEmptyChange("accessKeyId")} />
      </Field>
      <Field label="Secret access key" about="The secret shown once, when the key was made.">
        <SecretInput name="secretAccessKey" onEmptyChange={onEmptyChange("secretAccessKey")} />
      </Field>
      <Field label="Session token" about="Only for a temporary key. Empty for a long-term one.">
        <SecretInput name="sessionToken" />
      </Field>
    </Fieldset>
  )
}

export const breakpointItems = [
  {
    value: "auto" as const,
    label: "Automatic",
    description: "One marker where the reusable part of the request ends."
  },
  {
    value: "explicit" as const,
    label: "Each section",
    description: "A marker after the prompt, the summaries and the history, so each part is reused on its own."
  },
  { value: "none" as const, label: "None", description: "No cache markers. Providers that need them cache nothing." }
]

/** A provider's advanced section: its settings at their defaults until changed, and how it counts. */
export function ProviderAdvanced({
  provider,
  draft,
  onChange,
  problems,
  cacheTtl,
  priceStatus
}: {
  provider: ProviderInfo
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
  problems: AdvancedProblems
  /** The connection's cache lifetime field, for providers that show it. */
  cacheTtl: { readonly value: string; readonly onChange: (value: string) => void; readonly error: string | null }
  /** What the price endpoint answered last, shown under its switch (a saved connection only). */
  priceStatus?: ReactNode
}) {
  const { settings } = parseProviderDraft(provider, draft)
  const shows = (name: string) => provider.settings.includes(name)
  // The Region, project, key type and request limits have fields of their own, outside this section.
  const own = [
    "auth",
    "region",
    "project",
    "routing",
    "unorouter",
    "inferhub",
    "naga",
    "maxConcurrentScope",
    "rateLimitRequests",
    "rateLimitWindow",
    "rateLimitUnit",
    "rateLimitScope"
  ]
  const changed = Object.keys(draft).some((key) => !own.includes(key))
  return (
    <Disclosure
      title="Advanced"
      hint={`Click to show what ${provider.label} sets up: caching, how long to wait for a response, and how tokens are counted.`}
    >
      <Field
        label="Tool loading"
        about="Automatic loads tools as needed for every model."
        description="Changing the tool list makes the next request read the chat again once, at full input cost. An active run keeps its saved choice."
      >
        <Select<NonNullable<ProviderDraft["toolLoading"]>>
          items={[
            {
              value: "auto",
              label: "Automatic",
              description: "Loads tools as needed, using the best method for the model."
            },
            {
              value: "every",
              label: "Every tool from the start",
              description: "Sends every tool definition on every request, without loading tools later."
            },
            {
              value: "dispatcher",
              label: "Load tools as needed",
              description: "Loads tools through a fixed dispatcher on this connection."
            }
          ]}
          value={settings.toolLoading ?? "auto"}
          onValueChange={(toolLoading) => onChange({ ...draft, toolLoading })}
        />
      </Field>
      {shows("cacheBreakpoints") && (
        <Field label="Cache markers" about="Where requests mark the parts the provider should keep for reuse.">
          <Select
            items={breakpointItems}
            value={settings.cacheBreakpoints ?? "auto"}
            onValueChange={(cacheBreakpoints) => onChange({ ...draft, cacheBreakpoints })}
          />
        </Field>
      )}
      {shows("lookback") && (
        <Switch
          checked={settings.lookback ?? true}
          onCheckedChange={(lookback) => onChange({ ...draft, lookback })}
          about="On: the provider finds a cached part before the newest marker. Off: it finds one only at a marker the last request also had, so that marker is sent again."
        >
          Finds earlier cached parts
        </Switch>
      )}
      {shows("promptCacheKey") && (
        <Switch
          checked={settings.promptCacheKey ?? false}
          onCheckedChange={(promptCacheKey) => onChange({ ...draft, promptCacheKey })}
          about="Sends the chat’s ID with each request, so one chat’s requests reach the same cache."
        >
          Send a cache key
        </Switch>
      )}
      {(shows("maxMarkers") || shows("minTokens")) && (
        <div className="grid gap-5 sm:grid-cols-2">
          {shows("maxMarkers") && (
            <Field
              label="Most cache markers"
              about="The most cache markers one request carries. Empty uses the provider’s limit."
              error={problems.maxMarkers}
            >
              <Input
                value={draft.maxMarkers ?? settings.maxMarkers?.toString() ?? ""}
                onValueChange={(maxMarkers) => onChange({ ...draft, maxMarkers })}
                inputMode="numeric"
              />
            </Field>
          )}
          {shows("minTokens") && (
            <Field
              label="Smallest cached size (tokens)"
              about="Shorter starts of a request aren’t cached, so the cache estimate counts none. Empty uses each model’s documented size."
              error={problems.minTokens}
            >
              <Input
                value={draft.minTokens ?? settings.minTokens?.toString() ?? ""}
                onValueChange={(minTokens) => onChange({ ...draft, minTokens })}
                inputMode="numeric"
                placeholder="By model"
              />
            </Field>
          )}
        </div>
      )}
      {shows("cacheTtlS") && (
        <Field
          label="Cache lifetime (seconds)"
          about="How long the provider keeps a request’s start ready for cheaper reuse. Empty uses each model’s default."
          description={provider.cacheLifetime ? `${provider.label}: ${provider.cacheLifetime}.` : undefined}
          error={cacheTtl.error}
        >
          <Input value={cacheTtl.value} onValueChange={cacheTtl.onChange} inputMode="numeric" className="sm:max-w-32" />
        </Field>
      )}
      <Field
        label="Wait for a response (seconds)"
        about="How long a request may go without hearing from the provider before it fails as no response. Resume sends it again. Thinking models can be silent for minutes."
        error={problems.idleTimeoutS}
      >
        <Input
          value={draft.idleTimeoutS ?? settings.idleTimeoutS?.toString() ?? ""}
          onValueChange={(idleTimeoutS) => onChange({ ...draft, idleTimeoutS })}
          inputMode="numeric"
          placeholder={String(DEFAULT_IDLE_TIMEOUT_S)}
          className="sm:max-w-32"
        />
      </Field>
      <Switch
        checked={settings.priceEndpoint ?? false}
        onCheckedChange={(priceEndpoint) => onChange({ ...draft, priceEndpoint })}
        hint="Asks this server for its model prices when you refresh models, and about every hour while you use this connection. Its prices then replace the app’s for this connection; your own prices for this connection still come first. Off: nothing is asked."
      >
        Fetch prices from this server
      </Switch>
      {settings.priceEndpoint === true && priceStatus}
      {provider.accounting.length > 0 && <Facts title="How tokens are counted" items={provider.accounting} />}
      {provider.rules.length > 0 && <Facts title="Fixes for some models" items={provider.rules} />}
      {changed && (
        <Button
          variant="ghost"
          className="self-start"
          hint={`Puts these settings back to ${provider.label}’s defaults.`}
          onClick={() =>
            onChange({
              ...(draft.auth ? { auth: draft.auth } : {}),
              ...(draft.region ? { region: draft.region } : {}),
              ...(draft.project ? { project: draft.project } : {}),
              ...(draft.routing !== undefined ? { routing: draft.routing } : {}),
              ...(draft.unorouter !== undefined ? { unorouter: draft.unorouter } : {}),
              ...(draft.inferhub !== undefined ? { inferhub: draft.inferhub } : {}),
              ...(draft.naga !== undefined ? { naga: draft.naga } : {}),
              ...(draft.maxConcurrentScope !== undefined ? { maxConcurrentScope: draft.maxConcurrentScope } : {}),
              ...(draft.rateLimitRequests !== undefined ? { rateLimitRequests: draft.rateLimitRequests } : {}),
              ...(draft.rateLimitWindow !== undefined ? { rateLimitWindow: draft.rateLimitWindow } : {}),
              ...(draft.rateLimitUnit !== undefined ? { rateLimitUnit: draft.rateLimitUnit } : {}),
              ...(draft.rateLimitScope !== undefined ? { rateLimitScope: draft.rateLimitScope } : {})
            })
          }
        >
          Use the defaults
        </Button>
      )}
    </Disclosure>
  )
}

function Facts({ title, items }: { title: string; items: ReadonlyArray<string> }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm font-medium text-text">{title}</p>
      <ul className="list-disc pl-5 text-sm text-muted">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  )
}

const rateLimitUnitItems = [
  { value: "seconds" as const, label: "seconds" },
  { value: "minutes" as const, label: "minutes" },
  { value: "hours" as const, label: "hours" }
]

const limitScopeItems: ReadonlyArray<{
  readonly value: LimitScope
  readonly label: string
  readonly description: string
}> = [
  {
    value: "all",
    label: "All endpoints",
    description: "Limits inference, model lists, endpoint prices, server price feeds, and remote token counting."
  },
  {
    value: "inference",
    label: "Inference only",
    description:
      "Limits replies, agent turns, summaries, and decision requests. Models, prices, and token counting are not limited."
  }
]

/** Chooses whether the connection's concurrency cap applies to every endpoint or only inference. */
function ConcurrencyScopeField({
  draft,
  onChange
}: {
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
}) {
  return (
    <Field
      label="Applies to"
      about="All endpoints limits every request to this provider. Inference only leaves model lists, prices, and remote token counting unlimited."
    >
      <Select
        items={limitScopeItems}
        value={draft.maxConcurrentScope ?? "all"}
        onValueChange={(maxConcurrentScope) => onChange({ ...draft, maxConcurrentScope })}
      />
    </Field>
  )
}

/** Per-connection sliding-window rate limit, shown beside Concurrent requests. */
function RateLimitField({
  draft,
  onChange,
  problems
}: {
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
  problems: { readonly rateLimitRequests: string | null; readonly rateLimitWindow: string | null }
}) {
  return (
    <Fieldset
      legend="Rate limit"
      about="Limit how many requests can start within a rolling time window. Extra requests wait in a queue until a slot opens. Empty means no limit."
    >
      <div className="grid gap-4 @sm:grid-cols-2 @2xl:grid-cols-[1fr_1fr_1fr_1.5fr]">
        <Field label="Max requests" error={problems.rateLimitRequests}>
          <Input
            placeholder="Unlimited"
            value={draft.rateLimitRequests ?? ""}
            onValueChange={(rateLimitRequests) => onChange({ ...draft, rateLimitRequests })}
            inputMode="numeric"
          />
        </Field>
        <Field label="Per" error={problems.rateLimitWindow}>
          <Input
            value={draft.rateLimitWindow ?? ""}
            onValueChange={(rateLimitWindow) => onChange({ ...draft, rateLimitWindow })}
            inputMode="numeric"
          />
        </Field>
        <Field label="Unit">
          <Select
            items={rateLimitUnitItems}
            value={draft.rateLimitUnit ?? "seconds"}
            onValueChange={(rateLimitUnit) => onChange({ ...draft, rateLimitUnit })}
          />
        </Field>
        <Field
          label="Applies to"
          about="All endpoints limits every request to this provider. Inference only leaves model lists, prices, and remote token counting unlimited."
        >
          <Select
            items={limitScopeItems}
            value={draft.rateLimitScope ?? "all"}
            onValueChange={(rateLimitScope) => onChange({ ...draft, rateLimitScope })}
          />
        </Field>
      </div>
    </Fieldset>
  )
}

export function RequestLimits({
  draft,
  onChange,
  concurrent,
  onConcurrent,
  problems
}: {
  draft: ProviderDraft
  onChange: (draft: ProviderDraft) => void
  concurrent: string
  onConcurrent: (value: string) => void
  problems: { maxConcurrent: string | null; rateLimitRequests: string | null; rateLimitWindow: string | null }
}) {
  return (
    <div className="@container flex flex-col gap-5">
      <div className="grid gap-4 @md:grid-cols-[max-content_minmax(0,12rem)]">
        <Field
          label="Concurrent requests"
          about="Limit how many requests can run at once. Others wait. Empty means no limit."
          error={problems.maxConcurrent}
        >
          <Input value={concurrent} placeholder="Unlimited" onValueChange={onConcurrent} inputMode="numeric" />
        </Field>
        <ConcurrencyScopeField draft={draft} onChange={onChange} />
      </div>
      <RateLimitField draft={draft} onChange={onChange} problems={problems} />
    </div>
  )
}
