// A model's settings (spec/PROVIDERS.md §3.1): its name, how it thinks, how much it reads and
// writes within its limits, its samplers and what it can do; the rest under Advanced. Every
// value is a control: the stored overrides and settings are edited path by path, and what has no
// control of its own is kept as it was.
import { useAtomValue } from "@effect/atom-react"
import { canonicalJson } from "@dreamspan/shared/editing.ts"
import {
  DEFAULT_RESPONSE,
  defaultReplyLength,
  effectiveContextBudget,
  ModelSettings,
  supportedEfforts,
  type ThinkingDisplay
} from "@dreamspan/shared/modelSettings.ts"
import { isOpenRouterTarget, mergeOpenRouterRouting } from "@dreamspan/shared/openrouterRouting.ts"
import {
  type CatalogMatch,
  ENDPOINTS_RETRY_MS,
  endpointsStale,
  type FieldSource,
  type PriceSource,
  type Model,
  type ModelEndpoints,
  ModelOverrides,
  resolveModel,
  routedPrice,
  routedUpstream
} from "@dreamspan/shared/providers.ts"
import { builtinProviders, findProvider, resolveProviderSettings } from "@dreamspan/shared/providerDefinitions.ts"
import {
  chainOf,
  DEFAULT_REFUSAL_RETRY_SETTINGS,
  refusalModelKey,
  type RefusalChatKind,
  type RefusalRetryChain
} from "@dreamspan/shared/refusalRetry.ts"
import { SAMPLER_KEYS, samplersSent, takesVerbosity } from "@dreamspan/shared/samplerRules.ts"
import { AsyncResult } from "effect/reactivity"
import { Schema } from "effect"
import { type FormEvent, Fragment, type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { usePlaceParam } from "../../usePlaceParam.ts"
import { AboutHint, LabelWithHelp } from "../../ui/AboutHint.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Fieldset, Input } from "../../ui/Field.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Tabs } from "../../ui/Tabs.tsx"
import { THINKING_BINDING_HELP } from "@dreamspan/shared/thinkingPreservation.ts"
import {
  defaultRouterWireApi,
  resolveEffectiveWireApi,
  routerWireOptions,
  WIRE_API_LABELS,
  type RouterWireApi
} from "@dreamspan/shared/providerWire.ts"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Disclosure } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { useUserDraft, UserDraftNotices, UserDraftUndo } from "../editor/userDraft.tsx"
import { CopySettingsButton } from "./CopySettings.tsx"
import { connectionsAtom, providerOf, providersAtom } from "./data.ts"
import { Group, type Limit, RangeField, RowsEditor } from "./modelControls.tsx"
import {
  biasRowProblem,
  draftProblems,
  type FieldId,
  MODEL_FIELDS,
  NUMBER_RULES,
  parseNumber,
  SAMPLERS,
  wholeText
} from "./modelFields.ts"
import {
  copyInto,
  type Draft,
  afterSave,
  draftOf,
  flagOf,
  getAt,
  isScalar,
  type PrefillChoice,
  type ThinkingBindingChoice,
  readDraft,
  recordOf,
  type Row,
  rowsOf,
  setAt,
  type Tri,
  typeOf,
  parseTyped
} from "./modelForm.ts"
import { OpenRouterModelRouting } from "./OpenRouterRoutingEditor.tsx"
import { InferHubModelRouting } from "./InferHubRoutingEditor.tsx"
import { NagaModelRouting } from "./NagaRoutingEditor.tsx"
import { UnoRouterModelRouting } from "./UnoRouterRoutingEditor.tsx"
import { isInferHubTarget, type ModelInferHubRouting } from "@dreamspan/shared/inferhubRouting.ts"
import { isNagaTarget, type ModelNagaRouting } from "@dreamspan/shared/nagaRouting.ts"
import { isUnoRouterTarget, type ModelUnoRouterRouting } from "@dreamspan/shared/unorouterRouting.ts"
import { breakpointItems } from "./providerFields.tsx"
import { trackOpenModelEditor } from "./openModelEditors.ts"
import { ReasoningEffortSelect } from "./ReasoningEffort.tsx"
import { StSettingsImporter } from "./StSettingsImport.tsx"
import { REFUSAL_RETRY_KEYS, refusalRetryAtom } from "../decisions/data.ts"
import { FallbackChainEditor } from "../decisions/FallbackChainEditor.tsx"
import { useModelChoiceList } from "../chat/modelChoices.ts"

/**
 * Computes the Wire API dropdown options and effective Auto label for a multi-dialect router
 * connection (shared by single-model and mass-edit forms and unit-tested directly).
 */
export const wireApiSelectOptions = (input: {
  readonly wires: ReadonlyArray<{
    readonly provider: string
    readonly kind: string
    readonly api: string
    readonly baseUrl: string | null
  }>
  readonly one: Pick<Model, "key" | "upstream"> | null
  readonly rawWire: unknown
}): {
  readonly currentWire: "auto" | RouterWireApi
  readonly items: ReadonlyArray<{
    readonly value: "auto" | RouterWireApi
    readonly label: string
    readonly description?: string
  }>
} | null => {
  const firstWire = input.wires[0]
  const sameRouter =
    firstWire !== undefined && input.wires.every((w) => w.provider === firstWire.provider && w.kind === firstWire.kind)
  const wireOptions = sameRouter ? routerWireOptions(firstWire.provider, firstWire.kind) : null
  if (!wireOptions || !firstWire) return null
  const currentWire =
    typeof input.rawWire === "string" && (wireOptions as ReadonlyArray<string>).includes(input.rawWire)
      ? (input.rawWire as RouterWireApi)
      : ("auto" as const)
  const autoWire = input.one
    ? (defaultRouterWireApi({
        provider: firstWire.provider,
        kind: firstWire.kind,
        api: firstWire.api,
        key: input.one.key,
        baseUrl: firstWire.baseUrl,
        supportedEndpoints: input.one.upstream.supportedEndpoints
      }) as RouterWireApi)
    : null
  return {
    currentWire,
    items: [
      {
        value: "auto" as const,
        label: autoWire ? `Auto (${WIRE_API_LABELS[autoWire] ?? autoWire})` : "Auto (per model)",
        description: "Automatically uses the model’s native wire API on this router."
      },
      ...wireOptions.map((api) => ({
        value: api,
        label: WIRE_API_LABELS[api] ?? api
      }))
    ]
  }
}

/** The model settings fields a link can open at. */
export type ModelField = "context" | "maxOutput" | "openai_max_context" | "openai_max_tokens"

/** Where a field's value came from, in words. */
export const sourceTitle = (
  source: FieldSource,
  model: { readonly catalog: CatalogMatch | null },
  unknown = "Unknown: no source reports it, so a safe default is used"
) =>
  source === "user"
    ? "Set by you"
    : source === "learned"
      ? "Learned from the provider's error"
      : source === "catalog" && model.catalog
        ? `From ${model.catalog.label} (${model.catalog.match})`
        : source === "unknown"
          ? unknown
          : "Reported by the provider"

/** Several models at once: "Auto" leaves each to what its own provider reports. */
const EACH = {
  label: "Each model’s own",
  description: "Removes your choice, so each model uses what its provider reports."
}

/** "Auto" names what the provider says, so the choice reads without opening it. */
const triItems = (upstream: boolean | undefined | "each", assumed: "yes" | "no" = "no") => [
  upstream === "each"
    ? { value: "auto" as const, ...EACH }
    : {
        value: "auto" as const,
        label:
          upstream === undefined
            ? assumed === "yes"
              ? "Yes (assumed)"
              : "Unknown"
            : `Provider: ${upstream ? "yes" : "no"}`,
        description:
          upstream === undefined
            ? assumed === "yes"
              ? "The provider doesn’t say, so it’s assumed. Choose No if the model refuses it."
              : "Treated as no until the provider reports it or you choose."
            : "Use the provider default, including later updates."
      },
  { value: "yes" as const, label: "Yes" },
  { value: "no" as const, label: "No" }
]

/** Whether the model takes the start of its reply natively or through a strict tool schema. */
const prefillItems = (upstream: ModelOverrides["prefill"] | "each") => [
  upstream === "each"
    ? { value: "auto" as const, ...EACH }
    : {
        value: "auto" as const,
        label:
          upstream === undefined
            ? "Unknown"
            : upstream === "assistant"
              ? "Provider: yes"
              : upstream === "tool_schema"
                ? "Provider: yes, the OpenAI way"
                : "Provider: no",
        description:
          upstream === undefined
            ? "Continue asks the model to go on from the reply so far."
            : "Use the provider default, including later updates."
      },
  {
    value: "assistant" as const,
    label: "Yes",
    description: "Start replies with the preset’s prefill, and let Continue pick up where a reply stopped."
  },
  {
    value: "none" as const,
    label: "No",
    description: "Leave out the preset’s prefill. Continue asks the model to go on from the reply so far."
  },
  {
    value: "tool_schema" as const,
    label: "Yes, the OpenAI way",
    description: "Start OpenAI replies with the preset’s prefill."
  }
]

function ThinkingBindingHelpPopover() {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title={THINKING_BINDING_HELP.title}
      trigger="What’s this?"
      triggerLabel="Explain thinking prefix rules"
      triggerClassName="rounded-sm text-xs text-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
    >
      <div className="flex max-w-sm flex-col gap-2.5 text-sm text-text">
        <p>{THINKING_BINDING_HELP.summary}</p>
        <div>
          <p className="font-medium">Known prefix-locked models</p>
          <ul className="mt-1 list-disc pl-4 text-xs text-muted">
            {THINKING_BINDING_HELP.knownLocked.map((ex) => (
              <li key={ex}>{ex}</li>
            ))}
          </ul>
        </div>
        <div>
          <p className="font-medium">Known unrestricted models</p>
          <ul className="mt-1 list-disc pl-4 text-xs text-muted">
            {THINKING_BINDING_HELP.knownUnrestricted.map((ex) => (
              <li key={ex}>{ex}</li>
            ))}
          </ul>
        </div>
        <p className="text-xs text-muted">{THINKING_BINDING_HELP.ambiguousNote}</p>
      </div>
    </Popover>
  )
}

const thinkingBindingItems = (
  resolved: { readonly value: "prefix_bound" | "unbound"; readonly source: FieldSource } | "each" | undefined
) => [
  resolved === "each"
    ? { value: "auto" as const, ...EACH }
    : {
        value: "auto" as const,
        label:
          resolved === undefined
            ? "Auto (unrestricted — auto-learns if locked)"
            : resolved.source === "unknown"
              ? "Auto (unrestricted — auto-learns if locked)"
              : resolved.value === "prefix_bound"
                ? `Auto (prefix-locked · ${resolved.source})`
                : `Auto (unrestricted · ${resolved.source})`,
        description:
          resolved === undefined || resolved.source === "unknown"
            ? "Not verified yet — sends thinking optimistically and auto-learns prefix-locked if the provider rejects or drops it."
            : resolved.value === "prefix_bound"
              ? "Known to reject signed thinking when earlier turns change."
              : "Known to accept thinking without locking it to an unchanged prefix."
      },
  {
    value: "prefix_bound" as const,
    label: "Prefix-locked",
    description: "Provider binds thinking signatures to the exact preceding context."
  },
  {
    value: "unbound" as const,
    label: "Unrestricted",
    description: "Provider accepts thinking across turns even if earlier context shifts."
  }
]

const NAMES_ITEMS = [
  { value: "default", label: "Default", description: "“Name: ” before characters’ messages, in group chats only." },
  { value: "none", label: "None", description: "No names." },
  { value: "completion", label: "Message name field", description: "Each message’s name field." },
  { value: "content", label: "In the message text", description: "“Name: ” before each message’s text." }
] as const

const POSTPROCESS_ITEMS = [
  { value: "none", label: "None" },
  { value: "merge", label: "Merge consecutive roles" },
  { value: "merge_tools", label: "Merge consecutive roles, with tools" },
  { value: "semi", label: "Semi-strict" },
  { value: "semi_tools", label: "Semi-strict, with tools" },
  { value: "strict", label: "Strict" },
  { value: "strict_tools", label: "Strict, with tools" },
  { value: "single", label: "Single user message" }
] as const

const RETENTION_ITEMS = [
  { value: "default", label: "Default", description: "The provider’s usual prompt caching." },
  { value: "none", label: "None", description: "No prompt caching: no cache markers are sent." },
  { value: "short", label: "Short", description: "The provider’s short cache lifetime (Anthropic: 5 minutes)." },
  { value: "long", label: "Long", description: "The provider’s long cache lifetime (Anthropic: 1 hour)." }
] as const

const VERBOSITY_ITEMS = [
  { value: "auto", label: "Auto", description: "The model’s default." },
  { value: "low", label: "Low", description: "Short, terse answers." },
  { value: "medium", label: "Medium", description: "Answers of the usual length." },
  { value: "high", label: "High", description: "Long, detailed answers." }
] as const

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

/** Stop strings: a line break or tab can't be typed in a one-line field, so they read as \n and \t. */
const showEscaped = (text: string) => text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\t/g, "\\t")
const unescape = (text: string) =>
  text.replace(/\\(\\|n|t)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : "\\"))

/** A column of the form: its own container, so each group's layout follows the column's width. */
const COLUMN = "@container flex min-w-0 flex-col gap-5"

/** What an empty limit means for `model`: the sources under the user's own values. */
export const effectiveLimits = (model: Model) => {
  const { context: _own, maxOutput: _ownOutput, ...beneathOverrides } = model.overrides
  void _own
  void _ownOutput
  return resolveModel(model.key, model.upstream, beneathOverrides)
}

/** How long edits pause before valid model settings are saved automatically. */
const AUTO_SAVE_DELAY_MS = 350

/** Whether a number box is mid-keystroke (e.g. "0." on the way to "0.7", or a lone "-"). */
const hasUnfinishedNumber = (values: Draft) =>
  Object.values(values.drafts).some((text) => {
    const trimmed = text.trim()
    return trimmed === "-" || trimmed.endsWith(".")
  })

/** Whether an Advanced list control currently has a newly added unnamed row open. */
const hasBlankRows = (values: Draft) =>
  Object.values(values.rows).some((rows) => rows.some((row) => row.name.trim() === ""))

/** Validates the form draft and builds the `ModelOverrides` payload to save. */
const buildOverrides = (
  values: Draft,
  savedModel: Model
): { readonly ok: true; readonly overrides: ModelOverrides } | { readonly ok: false; readonly message: string } => {
  const contextLimit = wholeText(values.context)
  const outputLimit = wholeText(values.maxOutput)
  const problems = draftProblems(values)
  const biasProblem = (values.rows["settings.logit_bias"] ?? rowsOf(values.settings.logit_bias)).some(biasRowProblem)
  if (contextLimit.problem || outputLimit.problem || Object.keys(problems).length > 0 || biasProblem) {
    const sections = new Set<string>()
    if (contextLimit.problem || outputLimit.problem) sections.add("Generation")
    for (const key of Object.keys(problems)) {
      if (SAMPLER_KEYS.some((name) => key === `settings.samplers.${name}`)) sections.add("Sampling")
      else if (
        [
          "settings.samplers.openai_max_context",
          "settings.samplers.openai_max_tokens",
          "settings.context_target"
        ].includes(key)
      )
        sections.add("Generation")
      else sections.add("Advanced")
    }
    if (biasProblem) sections.add("Advanced")
    return { ok: false, message: `Check the marked fields in ${[...sections].join(" and ")}.` }
  }
  try {
    const settingsValue = Schema.decodeUnknownSync(ModelSettings)(values.settings)
    const overrides = Schema.decodeUnknownSync(ModelOverrides)(
      Object.fromEntries(
        Object.entries({
          ...values.overrides,
          // Learned limits are saved and forgotten by their own buttons, never by a draft's stale copy.
          learned: savedModel.overrides.learned,
          learnedOutput: savedModel.overrides.learnedOutput,
          learnedThinkingBinding: savedModel.overrides.learnedThinkingBinding,
          settings: settingsValue,
          name: values.name.trim() || undefined,
          context: contextLimit.value ?? undefined,
          maxOutput: outputLimit.value ?? undefined,
          vision: flagOf(values.vision),
          reasoning: flagOf(values.reasoning),
          tools: flagOf(values.tools),
          prefill: values.prefill === "auto" ? undefined : values.prefill,
          thinkingBinding: values.thinkingBinding === "auto" ? undefined : values.thinkingBinding
        }).filter(([, value]) => value !== undefined)
      )
    )
    return { ok: true, overrides }
  } catch {
    return { ok: false, message: "A setting under Advanced has a value the model can’t take. Check its rows." }
  }
}

/** Edits the user's overrides. Valid changes save automatically; invalid fields stay local until fixed. */
export function ModelSettingsEditor({
  model,
  onSaved,
  dialog = false,
  focus
}: {
  model: Model
  onSaved?: () => void
  dialog?: boolean
  /** A field to focus when it opens, as a link from the budget note asks. */
  focus?: ModelField | undefined
}) {
  const action = useAction()
  const forget = useAction()
  const forgetOutput = useAction()
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!focus) return
    const input = form.current?.querySelector<HTMLInputElement>(`[data-model-field="${focus}"]`)
    input?.scrollIntoView({ block: "center" })
    input?.focus()
  }, [focus])
  const [committed, setCommitted] = useState<Model | null>(null)
  // Mirrors `committed` synchronously so back-to-back flushes see the latest rowVersion before re-render.
  const committedRef = useRef<Model | null>(null)
  // Always adopt newer upstream endpoint refreshes from the reactive `model` prop.
  const newerEndpoints = model.upstream.endpoints
  const savedModel: Model =
    committed === null
      ? model
      : newerEndpoints !== undefined && newerEndpoints.fetchedAt > (committed.upstream.endpoints?.fetchedAt ?? 0)
        ? { ...committed, upstream: { ...committed.upstream, endpoints: newerEndpoints } }
        : committed
  const saved = draftOf(savedModel.overrides, savedModel.rowVersion)
  const durable = useUserDraft(`model:${model.id}`, "Custom settings", JSON.stringify(saved))
  const values = readDraft(durable.text, saved)
  // Clamping notes from "Copy settings from…" stay visible after auto-save until the clamped field is edited.
  const [copiedClamps, setCopiedClamps] = useState<Readonly<Record<string, string>>>({})
  const displayValues: Draft =
    Object.keys(values.clamped).length > 0 || Object.keys(copiedClamps).length === 0
      ? values
      : { ...values, clamped: copiedClamps }
  const [failedText, setFailedText] = useState<string | null>(null)
  const [justSaved, setJustSaved] = useState(false)
  const mountedRef = useRef(true)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inFlight = useRef<Promise<boolean> | null>(null)

  const update = (next: Draft) => {
    if (Object.keys(copiedClamps).length > 0) {
      const kept = Object.fromEntries(
        Object.entries(copiedClamps).filter(
          ([key]) => getAt(next.settings, ["samplers", key]) === getAt(values.settings, ["samplers", key])
        )
      )
      if (Object.keys(kept).length !== Object.keys(copiedClamps).length) setCopiedClamps(kept)
    }
    if (action.error) action.clearError()
    if (failedText !== null) setFailedText(null)
    if (justSaved) setJustSaved(false)
    durable.setText(JSON.stringify(next))
  }

  const connections = useAtomValue(connectionsAtom)
  const connection = AsyncResult.isSuccess(connections)
    ? connections.value.find((entry) => entry.id === model.connectionId)
    : undefined
  const isOpenRouter = connection ? isOpenRouterTarget(connection) : false
  const { endpoints: liveEndpoints, pending: endpointsLoading } = useEndpointsFetch(savedModel, isOpenRouter)
  const displayModel: Model =
    liveEndpoints !== undefined && liveEndpoints.fetchedAt >= (savedModel.upstream.endpoints?.fetchedAt ?? 0)
      ? { ...savedModel, upstream: { ...savedModel.upstream, endpoints: liveEndpoints } }
      : savedModel
  const contextLimit = wholeText(values.context)
  const outputLimit = wholeText(values.maxOutput)
  const effective = effectiveLimits(savedModel)
  const window = contextLimit.value ?? effective.context.value
  const fallbackMaxOutput =
    effective.maxOutput.source === "unknown" ? Math.min(effective.maxOutput.value, window) : effective.maxOutput.value
  const maxOutput = outputLimit.value ?? fallbackMaxOutput
  const built = buildOverrides(values, savedModel)
  const dirty = built.ok ? canonicalJson(built.overrides) !== canonicalJson(savedModel.overrides) : true
  const problem = built.ok ? null : built.message
  const unfinished = hasUnfinishedNumber(values)

  const persist = async (): Promise<boolean> => {
    clearTimeout(saveTimer.current)
    saveTimer.current = undefined
    if (inFlight.current) return inFlight.current
    if (!durable.ready || durable.remote) return false
    const currentSaved = committedRef.current ?? savedModel
    const check = buildOverrides(values, currentSaved)
    if (!check.ok) return false
    if (canonicalJson(check.overrides) === canonicalJson(currentSaved.overrides)) return true
    if (durable.text === failedText) return false
    const targetValues = values
    const targetText = durable.text
    const expectedRowVersion =
      committedRef.current === null
        ? targetValues.rowVersion
        : Math.max(targetValues.rowVersion, committedRef.current.rowVersion)
    const run = (async () => {
      let savedVersion = targetValues.rowVersion
      const applyEdit = async () => {
        const result = await action.run(
          (client) =>
            client("EditModel", {
              modelId: model.id,
              overrides: check.overrides,
              expectedRowVersion
            }),
          ["models"]
        )
        if (result.ok) {
          savedVersion = result.value.rowVersion
          committedRef.current = result.value
          setCommitted(result.value)
          setFailedText(null)
        } else {
          setFailedText(targetText)
        }
        return result.ok
      }
      // Keep newly added unnamed rows in Advanced alive while persisting valid changes;
      // committedRef advances rowVersion without overwriting what the user is typing.
      const ok = hasBlankRows(targetValues)
        ? await applyEdit()
        : await durable.commit(targetText, applyEdit, (text) => afterSave(targetValues, savedVersion)(text))
      if (ok) {
        if (mountedRef.current) {
          clearTimeout(savedTimer.current)
          setJustSaved(true)
          savedTimer.current = setTimeout(() => setJustSaved(false), 1800)
        }
        onSaved?.()
      }
      return ok
    })()
    inFlight.current = run
    try {
      return await run
    } finally {
      inFlight.current = null
    }
  }

  const flush = async () => {
    clearTimeout(saveTimer.current)
    saveTimer.current = undefined
    while (inFlight.current) await inFlight.current
    if (hasUnfinishedNumber(values)) return
    await persist()
  }

  const runPersist = useEffectEvent(() => persist())
  const runFlush = useEffectEvent(() => flush())

  // Debounced auto-save whenever the draft holds valid changes different from the saved model.
  useEffect(() => {
    clearTimeout(saveTimer.current)
    saveTimer.current = undefined
    if (!durable.ready || durable.remote || !built.ok || !dirty || unfinished || durable.text === failedText) return
    saveTimer.current = setTimeout(() => {
      void runPersist()
    }, AUTO_SAVE_DELAY_MS)
    return () => {
      clearTimeout(saveTimer.current)
      saveTimer.current = undefined
    }
  }, [durable.ready, durable.remote, durable.text, built.ok, dirty, unfinished, failedText, savedModel.rowVersion])

  // Flush pending valid changes before a reply or when closing/leaving the editor.
  useEffect(() => {
    mountedRef.current = true
    const untrack = trackOpenModelEditor(() => runFlush())
    return () => {
      mountedRef.current = false
      untrack()
      clearTimeout(savedTimer.current)
      clearTimeout(saveTimer.current)
      void runFlush()
    }
  }, [])

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void flush()
  }

  const learned = savedModel.overrides.learned
  const learnedOutput = savedModel.overrides.learnedOutput
  return (
    <form
      ref={form}
      onSubmit={submit}
      className={`@container flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere] ${dialog ? "min-h-0 h-[42rem]" : ""}`}
      noValidate
    >
      <UserDraftNotices draft={durable} />
      <ModelFields
        dialog={dialog}
        models={[displayModel]}
        endpointsLoading={endpointsLoading}
        values={displayValues}
        update={update}
        submitted
        focus={focus}
        top={
          <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
            <div className="min-w-0 flex-1 basis-64">
              <Field label="Display name" labelEnd={<UserDraftUndo draft={durable} />}>
                <Input
                  fullWidth
                  value={values.name}
                  onValueChange={(name) => update({ ...values, name })}
                  placeholder={model.upstream.name ?? model.key}
                />
              </Field>
            </div>
            <CopySettingsButton
              model={model}
              hint="Copies another model’s settings into this model: reasoning, lengths, samplers, stop strings and extra parameters."
              onCopy={(source, label) => {
                const copied = copyInto(values, source.overrides, label, { context: window, maxOutput })
                setCopiedClamps(copied.clamped)
                update(copied)
              }}
            />
          </div>
        }
        learned={
          (learned || learnedOutput) && (
            <div className="flex flex-col gap-3">
              {learned && (
                <Alert
                  title={`Learned context size: ${learned.context.toLocaleString()} tokens`}
                  actions={
                    <Button
                      variant="ghost"
                      pending={forget.pending}
                      hint="Stops using the learned size, so the provider’s figure applies again."
                      onClick={async () => {
                        const result = await forget.run(
                          (client) => client("SaveLearnedContext", { modelId: model.id, context: null }),
                          ["models"]
                        )
                        if (result.ok) {
                          committedRef.current = result.value
                          setCommitted(result.value)
                        }
                      }}
                    >
                      Forget it
                    </Button>
                  }
                >
                  Saved from the provider&rsquo;s context-length error on {new Date(learned.at).toLocaleDateString()}. A
                  window you set wins over it.
                  <ErrorAlert error={forget.error} />
                </Alert>
              )}
              {learnedOutput && (
                <Alert
                  title={`Learned output limit: ${learnedOutput.maxOutput.toLocaleString()} tokens`}
                  actions={
                    <Button
                      variant="ghost"
                      pending={forgetOutput.pending}
                      hint="Stops using the learned output limit, so the provider’s figure applies again."
                      onClick={async () => {
                        const result = await forgetOutput.run(
                          (client) => client("SaveLearnedOutput", { modelId: model.id, maxOutput: null }),
                          ["models"]
                        )
                        if (result.ok) {
                          committedRef.current = result.value
                          setCommitted(result.value)
                        }
                      }}
                    >
                      Forget it
                    </Button>
                  }
                >
                  Saved from the provider&rsquo;s output-limit error on{" "}
                  {new Date(learnedOutput.at).toLocaleDateString()}. An output limit you set wins over it.
                  <ErrorAlert error={forgetOutput.error} />
                </Alert>
              )}
            </div>
          )
        }
      />
      {problem && (
        <Alert tone="danger" title="Not saved">
          {problem}
        </Alert>
      )}
      <ErrorAlert
        error={action.error}
        title="Not saved"
        actions={
          action.error?.tag === "StaleWrite" ? (
            <Button
              variant="ghost"
              hint="Drops your changes here and shows the settings saved meanwhile."
              onClick={() =>
                void durable.discard(async () => {
                  const result = await action.run((client) =>
                    client("ListModels", { connectionId: model.connectionId, includeHidden: true })
                  )
                  if (!result.ok) return false
                  const latest = result.value.find((entry) => entry.id === model.id)
                  if (!latest) return false
                  committedRef.current = latest
                  setCommitted(latest)
                  setFailedText(null)
                  return true
                })
              }
            >
              Load the latest
            </Button>
          ) : undefined
        }
      />
      {(action.pending || (justSaved && !dirty && !action.error)) && (
        <p role="status" className="text-xs text-muted">
          {action.pending ? "Saving…" : "Saved."}
        </p>
      )}
    </form>
  )
}

/**
 * The form's fields, for one model (`ModelSettingsEditor`) or for many at once (the model list's
 * Edit N…, `many`): there, each choice's Auto leaves every model to its own provider, the sliders
 * reach the largest limit among them, and `wrap` puts each field beside its tick.
 */
export function ModelFields({
  models,
  many = false,
  dialog = false,
  endpointsLoading = false,
  values,
  update,
  submitted,
  focus,
  top,
  learned,
  wrap = (_, node) => node
}: {
  /** The model edited, as saved; with `many`, every model selected. */
  models: ReadonlyArray<Model>
  many?: boolean
  dialog?: boolean
  endpointsLoading?: boolean
  values: Draft
  update: (next: Draft) => void
  /** Save was pressed: problems show beside their fields. */
  submitted: boolean
  focus?: ModelField | undefined
  /** Above the first group: the display name and Copy settings from…. */
  top: ReactNode
  /** Under Length: the learned context size, for one model. */
  learned?: ReactNode
  wrap?: (field: FieldId, node: ReactNode) => ReactNode
}) {
  const one = many ? null : (models[0] ?? null)
  // Keep the bulk disclosure and old links. Scope the single editor's tab to its model
  // so opening a different model always starts with generation settings.
  const [panel, setPanel] = usePlaceParam("modelPanel", "")
  const [focusPanel, setFocusPanel] = useState("generation")
  const [advanced, setAdvanced] = usePlaceParam("modelAdvanced", "")

  // The connections' providers and APIs: which samplers and options they take. Unknown, all show.
  const connections = useAtomValue(connectionsAtom)
  const providers = useAtomValue(providersAtom)
  const wires = models.map((model) => {
    const connection = AsyncResult.isSuccess(connections)
      ? connections.value.find((entry) => entry.id === model.connectionId)
      : undefined
    if (!connection) return null
    const provider =
      (AsyncResult.isSuccess(providers) ? providerOf(connection, providers.value) : undefined) ??
      findProvider(builtinProviders, connection.provider, connection.kind, connection.baseUrl)
    const verbosity = resolveModel(model.key, model.upstream, model.overrides, connection.compat).compat
      .supportsVerbosity
    return {
      connectionId: connection.id,
      kind: connection.kind,
      api: connection.api,
      baseUrl: connection.baseUrl,
      provider: provider?.id ?? connection.provider,
      providerSettings: resolveProviderSettings(provider, connection.providerSettings),
      compat: connection.compat,
      key: model.key,
      ...(typeof verbosity === "boolean" ? { supported: verbosity } : {})
    }
  })
  const known = wires.length > 0 && wires.every((wire) => wire !== null)
  const knownWires = known ? (wires as ReadonlyArray<NonNullable<(typeof wires)[number]>>) : []

  // What an empty limit means: the sources under the user's own values (the largest, for many).
  const limits = models.map(effectiveLimits)
  const effective = one
    ? limits[0]!
    : {
        context: { value: Math.max(...limits.map((limit) => limit.context.value)), source: "user" as const },
        maxOutput: { value: Math.max(...limits.map((limit) => limit.maxOutput.value)), source: "user" as const },
        catalog: null
      }
  // The capabilities as edited, for what they unlock (reasoning effort's levels).
  const edited = resolveModel(one?.key ?? "", one?.upstream ?? {}, {
    ...(values.overrides as ModelOverrides),
    ...(flagOf(values.reasoning) === undefined ? {} : { reasoning: flagOf(values.reasoning)! })
  })
  const settings = values.settings
  const connectionRouting = wires[0]?.providerSettings.routing
  const connectionUnoRouting = wires[0]?.providerSettings.unorouter
  const connectionInferHubRouting = wires[0]?.providerSettings.inferhub
  const connectionNagaRouting = wires[0]?.providerSettings.naga
  const rawRouting = { ...one?.upstream.settings, ...(settings as ModelSettings) }.routing
  const routing = mergeOpenRouterRouting(connectionRouting, rawRouting).wire
  const routed = one ? routedUpstream(one.upstream, routing) : null
  const prefillFixed = routed?.upstream.fixed?.includes("prefill") ?? false
  const providerDefaults = one
    ? resolveModel(
        one.key,
        one.upstream,
        {
          ...(one.overrides.learnedThinkingBinding
            ? { learnedThinkingBinding: one.overrides.learnedThinkingBinding }
            : {}),
          settings: settings as ModelSettings
        },
        {},
        wires[0]?.providerSettings ?? {},
        wires[0] ?? undefined
      )
    : undefined
  const prefillDefault = providerDefaults?.prefill
  const thinkingBindingDefault = providerDefaults?.thinkingBinding
  const rules = routed?.upstream.shims ?? []
  const unpinned = routed?.unpinned ?? []
  const note = one ? priceNote(routedPrice(one.upstream, routing).source) : null
  /** What a choice's Auto says: the one model's provider, or each model's own. */
  const reported = <K extends "reasoning" | "vision" | "tools" | "midChatSystem">(field: K) =>
    one ? one.upstream[field] : ("each" as const)

  // Number fields: the text as typed, else the value stored.
  const textAt = (key: string, root: "settings" | "overrides", path: ReadonlyArray<string>) => {
    const draft = values.drafts[key]
    if (draft !== undefined) return draft
    const value = getAt(values[root], path)
    return typeof value === "number" ? String(value) : ""
  }
  const problems = draftProblems(values)
  const contextLimit = wholeText(values.context)
  const outputLimit = wholeText(values.maxOutput)
  const shownProblem = (key: string) => (submitted ? (problems[key] ?? null) : null)
  const window = contextLimit.value ?? effective.context.value
  const fallbackMaxOutput =
    effective.maxOutput.source === "unknown" ? Math.min(effective.maxOutput.value, window) : effective.maxOutput.value
  const maxOutput = outputLimit.value ?? fallbackMaxOutput

  /** A copied value brought down to this model's limits stops saying so once it's changed. */
  const unclamped = (path: ReadonlyArray<string>) => {
    const { [path[path.length - 1] ?? ""]: _, ...rest } = values.clamped
    void _
    return rest
  }
  /** Sets a number at `path` from its text: a number when it is one, the text kept as typed. */
  const typeNumber = (root: "settings" | "overrides", path: ReadonlyArray<string>, text: string) => {
    const key = [root, ...path].join(".")
    const parsed = parseNumber(text, NUMBER_RULES[key] ?? { label: key })
    const { [key]: _, ...drafts } = values.drafts
    void _
    update({
      ...values,
      [root]: parsed.problem ? values[root] : setAt(values[root], path, parsed.value),
      drafts: text === "" ? drafts : { ...drafts, [key]: text },
      clamped: unclamped(path)
    })
  }
  /** Sets a value at `path`, its typed text gone. */
  const set = (root: "settings" | "overrides", path: ReadonlyArray<string>, value: unknown) => {
    const key = [root, ...path].join(".")
    const { [key]: _, ...drafts } = values.drafts
    void _
    update({ ...values, [root]: setAt(values[root], path, value), drafts, clamped: unclamped(path) })
  }
  const sampler = (key: string) => getAt(settings, ["samplers", key])

  // A list control's rows: as typed, else from what's stored.
  const rowsAt = (key: string, stored: () => ReadonlyArray<Row>) => values.rows[key] ?? stored()
  const setRows = (key: string, rows: ReadonlyArray<Row>, apply: (draft: Draft) => Draft) =>
    update(apply({ ...values, rows: { ...values.rows, [key]: rows } }))

  const stopRows = rowsAt("settings.stop", () =>
    (Array.isArray(settings.stop) ? (settings.stop as ReadonlyArray<string>) : []).map((stop) => ({
      name: "",
      value: showEscaped(stop)
    }))
  )
  const biasRows = rowsAt("settings.logit_bias", () => rowsOf(settings.logit_bias))
  const biasProblem = biasRows.some(biasRowProblem)
  const routingRecord = (getAt(settings, ["routing"]) ?? {}) as Record<string, unknown>
  const unoRoutingValue = getAt(settings, ["unorouter"]) as ModelUnoRouterRouting | undefined
  const inferHubRoutingValue = getAt(settings, ["inferhub"]) as ModelInferHubRouting | undefined
  const nagaRoutingValue = getAt(settings, ["naga"]) as ModelNagaRouting | undefined
  const extraRows = rowsAt("overrides.sampling", () => rowsOf(values.overrides.sampling))
  const compatRows = rowsAt("overrides.compat", () => rowsOf(values.overrides.compat))
  const levelRows = rowsAt("overrides.thinkingLevels", () =>
    rowsOf(values.overrides.thinkingLevels, (value) => (typeof value === "string" ? value : ""))
  )
  /** A stored list or group a row can't show stays as it was; the row says so. */
  const keptTag = (stored: unknown) => (row: Row) => {
    const before = (stored as Record<string, unknown> | undefined)?.[row.name.trim()]
    if (before !== undefined && !isScalar(before) && before !== null && row.value === "")
      return typeOf(before) === "list" ? "list, kept" : "group, kept"
    return row.name.trim() === "" && row.value === "" ? null : typeOf(parseTyped(row.value))
  }

  const contextSetting = sampler("openai_max_context")
  const size = Math.min(typeof contextSetting === "number" ? contextSetting : window, window)
  const replyDefault = defaultReplyLength(size, maxOutput)
  const replySetting = sampler("openai_max_tokens")
  const replyLength = typeof replySetting === "number" ? replySetting : replyDefault
  const knownWindow = contextLimit.value ?? (effective.context.source === "unknown" ? null : effective.context.value)
  const effectiveBudget = effectiveContextBudget({
    contextSetting: typeof contextSetting === "number" ? contextSetting : undefined,
    modelWindow: knownWindow,
    replyTokens: replyLength
  })
  const limitSource = (resolved: typeof effective.context, what: string) =>
    resolved.source === "unknown"
      ? `Assumed: nothing reports this model’s ${what}. Set it with the pencil, or Refresh from provider to match it in a catalog.`
      : `${sourceTitle(resolved.source, effective)}.`

  const contextLimitControl: Limit = {
    name: "context window",
    value: window,
    source:
      contextLimit.value === null
        ? limitSource(effective.context, "window")
        : `Set by you. Otherwise ${effective.context.value.toLocaleString()}: ${limitSource(effective.context, "window")}`,
    assumed: contextLimit.value === null && effective.context.source === "unknown",
    own: values.context,
    onOwn: (context) => update({ ...values, context }),
    problem: submitted ? contextLimit.problem : null,
    open: focus === "context",
    field: "context"
  }
  const outputLimitControl: Limit = {
    name: "output limit",
    value: maxOutput,
    source:
      outputLimit.value === null
        ? limitSource(effective.maxOutput, "output limit")
        : `Set by you. Otherwise ${fallbackMaxOutput.toLocaleString()}: ${limitSource(effective.maxOutput, "output limit")}`,
    assumed: outputLimit.value === null && effective.maxOutput.source === "unknown",
    own: values.maxOutput,
    onOwn: (maxOutput) => update({ ...values, maxOutput }),
    problem: submitted ? outputLimit.problem : null,
    open: focus === "maxOutput",
    field: "maxOutput"
  }

  const clampNote = (key: string) => {
    const hint = values.clamped[key]
    return hint === undefined ? undefined : { text: "Limited", hint }
  }

  const wireApiSetting = getAt(settings, ["wireApi"])
  const effectiveWires = knownWires.map((wire, idx) => {
    const m = models[idx]
    const ownWire = (m?.overrides.settings?.wireApi ?? m?.upstream.settings?.wireApi) as RouterWireApi | undefined
    const chosenWire = typeof wireApiSetting === "string" ? (wireApiSetting as RouterWireApi) : ownWire
    return {
      ...wire,
      api: resolveEffectiveWireApi({
        provider: wire.provider,
        kind: wire.kind,
        api: wire.api,
        key: wire.key,
        wireApi: chosenWire,
        baseUrl: wire.baseUrl,
        supportedEndpoints: m?.upstream.supportedEndpoints
      })
    }
  })

  // What any of the models takes (all of it while a connection is unknown).
  const sent = known
    ? SAMPLER_KEYS.filter((key) => effectiveWires.some((wire) => samplersSent(wire).includes(key)))
    : SAMPLER_KEYS
  const shownSamplers = SAMPLER_KEYS.filter((key) => sent.includes(key) || sampler(key) !== undefined)
  const verbosity = sampler("verbosity")
  const showVerbosity =
    !known || effectiveWires.some(takesVerbosity) || (typeof verbosity === "string" && verbosity !== "auto")
  const isRouter =
    !known || knownWires.some((wire) => isOpenRouterTarget(wire)) || Object.keys(routingRecord).length > 0
  const isUnoRouter =
    knownWires.some((wire) => isUnoRouterTarget(wire)) ||
    (unoRoutingValue !== undefined && Object.keys(unoRoutingValue).length > 0)
  const isInferHub =
    knownWires.some((wire) => isInferHubTarget(wire)) ||
    (inferHubRoutingValue !== undefined && Object.keys(inferHubRoutingValue).length > 0)
  const isNaga =
    knownWires.some((wire) => isNagaTarget(wire)) ||
    (nagaRoutingValue !== undefined && Object.keys(nagaRoutingValue).length > 0)
  const showBias =
    !known ||
    effectiveWires.some((wire) => wire.api === "openai-completions") ||
    Object.keys(rowsOf(settings.logit_bias)).length > 0
  const effort = sampler("reasoning_effort")
  const thinkingDisplay = getAt(settings, ["thinkingDisplay"])
  const showThinkingDisplay =
    !known || effectiveWires.some((wire) => wire.api === "anthropic-messages") || thinkingDisplay !== undefined
  const anyAlwaysOnClaude = models.some((m) =>
    /claude-(?:(?:fable|mythos)-|(?:opus|sonnet|haiku)-5[.-][5-9]|(?:opus|sonnet|haiku)-(?:[6-9]|[1-9]\d)(?!\d))/i.test(
      m.key
    )
  )
  const cacheLayout = (values.overrides.cacheLayout ?? {}) as Record<string, unknown>
  const summarySplit = cacheLayout.summarySplit
  const summaryWire = one ? wires[0] : null
  const defaultSummarySplit =
    one && summaryWire
      ? resolveModel(
          one.key,
          one.upstream,
          setAt(values.overrides, ["cacheLayout", "summarySplit"], undefined) as ModelOverrides,
          summaryWire.compat,
          summaryWire.providerSettings,
          summaryWire
        ).cacheLayout.value.summarySplit === true
      : null
  const summaryDefaultLabel =
    defaultSummarySplit === null ? "Provider default" : `Provider default (${defaultSummarySplit ? "On" : "Off"})`
  /** For many models: a value over one's limit is brought down to it there. */
  const eachLimit = many
    ? { text: "each within its limit", hint: "A value over a model’s limit is brought down to that limit on it." }
    : undefined

  const generation = (
    <>
      {top}

      <Group title="Thinking" className={many ? "" : "[&>:first-child]:sr-only"}>
        <div className="grid gap-4 @md:grid-cols-2">
          {wrap(
            "reasoning",
            <Field
              label="Reasoning"
              about="Whether the model thinks before it replies. Assumed yes when the provider doesn’t say; choose No for a model that refuses reasoning settings."
            >
              <Select
                items={triItems(reported("reasoning"), "yes")}
                value={values.reasoning}
                onValueChange={(reasoning: Tri) => update({ ...values, reasoning })}
              />
            </Field>
          )}
          {wrap(
            "reasoning_effort",
            <Field
              label="Reasoning effort"
              about="How much the model thinks: sent as the provider’s reasoning effort or thinking budget. Auto sends none, so the model’s default applies."
            >
              <div data-model-field="reasoning_effort">
                <ReasoningEffortSelect
                  value={typeof effort === "string" && effort !== "auto" ? effort : null}
                  levels={supportedEfforts(edited)}
                  defaultLabel="Auto"
                  defaultDescription="Sends no effort: the model’s default."
                  disabled={!edited.reasoning.value}
                  onValueChange={(level) => set("settings", ["samplers", "reasoning_effort"], level ?? undefined)}
                />
              </div>
            </Field>
          )}
          {showThinkingDisplay &&
            wrap(
              "thinkingDisplay",
              <Field
                label="Thinking display"
                about="Whether Claude returns readable thinking summaries or omits them. Both cost the same tokens; Omitted lowers latency while keeping preserved thinking and streamed token progress."
              >
                <Select
                  items={[
                    {
                      value: "auto" as const,
                      label: "Default (Summarized)",
                      description: "Requests readable thinking summaries at no extra token cost."
                    },
                    {
                      value: "summarized" as const,
                      label: "Summarized",
                      description: "Returns readable thinking summaries (same token cost as Omitted)."
                    },
                    {
                      value: "omitted" as const,
                      label: "Omitted",
                      description:
                        "Skips summary generation for lower latency; keeps signed thinking and streamed token progress where supported."
                    }
                  ]}
                  value={thinkingDisplay === "summarized" || thinkingDisplay === "omitted" ? thinkingDisplay : "auto"}
                  disabled={!edited.reasoning.value && !anyAlwaysOnClaude}
                  onValueChange={(next: "auto" | ThinkingDisplay) =>
                    set("settings", ["thinkingDisplay"], next === "auto" ? undefined : next)
                  }
                />
              </Field>
            )}
        </div>
      </Group>

      <Group title="Length">
        <div className="grid gap-6 @2xl:grid-cols-2">
          {wrap(
            "openai_max_context",
            <RangeField
              label="Context"
              about="The most tokens a request sends: older history is cut to fit. Up to the model’s context window less the reply length; empty uses all of it."
              field="openai_max_context"
              text={textAt("settings.samplers.openai_max_context", "settings", ["samplers", "openai_max_context"])}
              value={typeof contextSetting === "number" ? contextSetting : null}
              fallback={window}
              placeholder="All"
              min={Math.min(1024, window)}
              max={window}
              step={1024}
              whole
              scale="log"
              {...(many ? {} : { limit: contextLimitControl })}
              note={clampNote("openai_max_context") ?? eachLimit}
              error={shownProblem("settings.samplers.openai_max_context")}
              onText={(text) => typeNumber("settings", ["samplers", "openai_max_context"], text)}
              onSlide={(value) =>
                set("settings", ["samplers", "openai_max_context"], value >= window ? undefined : value)
              }
            />
          )}
          {wrap(
            "openai_max_tokens",
            <RangeField
              label="Reply length"
              about={`The most tokens a reply may have (max_tokens). Up to the model’s output limit; empty uses ${DEFAULT_RESPONSE.toLocaleString()}, within the limit and a quarter of the context.`}
              field="openai_max_tokens"
              text={textAt("settings.samplers.openai_max_tokens", "settings", ["samplers", "openai_max_tokens"])}
              value={typeof sampler("openai_max_tokens") === "number" ? (sampler("openai_max_tokens") as number) : null}
              fallback={replyDefault}
              min={Math.min(64, maxOutput)}
              max={maxOutput}
              step={64}
              whole
              scale="log"
              {...(many ? {} : { limit: outputLimitControl })}
              note={clampNote("openai_max_tokens") ?? eachLimit}
              error={shownProblem("settings.samplers.openai_max_tokens")}
              onText={(text) => typeNumber("settings", ["samplers", "openai_max_tokens"], text)}
              onSlide={(value) => set("settings", ["samplers", "openai_max_tokens"], value)}
            />
          )}
          {/* For many models, their own limits are fields of their own: one model's sit at its sliders' ends. */}
          {many &&
            wrap(
              "context",
              <Field
                label="Context window (tokens)"
                about="Your own context window for each model, over what its provider reports. Empty uses what each reports."
                error={submitted ? contextLimit.problem : null}
              >
                <Input
                  value={values.context}
                  onValueChange={(context) => update({ ...values, context })}
                  inputMode="numeric"
                  placeholder="As reported"
                  data-model-field="context"
                />
              </Field>
            )}
          {many &&
            wrap(
              "maxOutput",
              <Field
                label="Output limit (tokens)"
                about="Your own output limit for each model, over what its provider reports. Empty uses what each reports."
                error={submitted ? outputLimit.problem : null}
              >
                <Input
                  value={values.maxOutput}
                  onValueChange={(maxOutput) => update({ ...values, maxOutput })}
                  inputMode="numeric"
                  placeholder="As reported"
                  data-model-field="maxOutput"
                />
              </Field>
            )}
        </div>
        {wrap(
          "context_target",
          <Field
            label="Trim history to (tokens)"
            className={many ? "" : "@md:flex-row! @md:items-center @md:gap-3!"}
            about="When history no longer fits, older messages are cut until the request is this size, so later requests reuse the cache. Empty: 80% of the available request budget."
            error={shownProblem("settings.context_target")}
          >
            <Input
              value={textAt("settings.context_target", "settings", ["context_target"])}
              onValueChange={(text) => typeNumber("settings", ["context_target"], text)}
              inputMode="numeric"
              placeholder={effectiveBudget.targetInput.toLocaleString()}
              data-model-field="context_target"
            />
          </Field>
        )}
        {!many && effectiveBudget.maxInput <= 0 && (
          <p className="text-xs text-warning">
            Reply length ({replyLength.toLocaleString()}) leaves no room in the {window.toLocaleString()}-token context
            window.
          </p>
        )}
        {!many &&
          effectiveBudget.maxInput > 0 &&
          typeof contextSetting === "number" &&
          !effectiveBudget.limitedBySetting && (
            <p className="text-xs text-muted">
              With a {replyLength.toLocaleString()}-token reply, the {window.toLocaleString()}-token window leaves up to{" "}
              {effectiveBudget.maxInput.toLocaleString()} tokens for each request.
            </p>
          )}
        {learned}
      </Group>

      <Group title="Reply">
        <div className="flex flex-wrap items-end gap-x-6 gap-y-3 max-sm:flex-col max-sm:items-start pointer-coarse:flex-col pointer-coarse:items-start">
          {showVerbosity &&
            wrap(
              "verbosity",
              <div className="flex flex-col gap-2">
                <LabelWithHelp
                  help={
                    <AboutHint heading="Verbosity">
                      OpenAI’s verbosity parameter (GPT-5 and later): how long and detailed the answer is. Separate from
                      reasoning effort, which sets how much the model thinks.
                    </AboutHint>
                  }
                >
                  <span className="text-sm font-medium text-text">Verbosity</span>
                </LabelWithHelp>
                <Segmented
                  label="Verbosity"
                  options={VERBOSITY_ITEMS}
                  value={typeof verbosity === "string" ? verbosity : "auto"}
                  onValueChange={(next) =>
                    set("settings", ["samplers", "verbosity"], next === "auto" ? undefined : next)
                  }
                />
              </div>
            )}
          {/* Match the segmented control including its two borders. */}
          <div className="flex min-h-[calc(2.25rem+2px)] items-center">
            {wrap(
              "stream",
              <Switch
                centered
                checked={settings.stream !== false}
                onCheckedChange={(on) => set("settings", ["stream"], on ? undefined : false)}
                about="Show the reply as it’s written. Turn this off to show the whole reply at once."
              >
                {MODEL_FIELDS.stream.label}
              </Switch>
            )}
          </div>
        </div>
        {wrap(
          "stop",
          <RowsEditor
            label="Stop strings"
            about="The reply ends where one of these appears (stop sequences). Type \n for a line break."
            field="stop"
            rows={stopRows}
            value={{ label: "Stop string" }}
            add="Add a stop string"
            onRows={(rows) =>
              setRows("settings.stop", rows, (draft) => {
                const stops = rows.map((row) => unescape(row.value)).filter((stop) => stop !== "")
                return { ...draft, settings: setAt(draft.settings, ["stop"], stops.length ? stops : undefined) }
              })
            }
          />
        )}
      </Group>
    </>
  )
  const sampling = shownSamplers.length > 0 && (
    <Group
      title="Samplers"
      about={
        many
          ? "The samplers the selected models’ providers take. Empty uses the default shown."
          : "The samplers this connection’s provider takes for the model. Empty uses the default shown."
      }
    >
      <div className="grid gap-x-8 gap-y-5 @3xl:grid-cols-2">
        {shownSamplers.map((key) => {
          const stored = sampler(key)
          const unsent = known && !sent.includes(key)
          const note = unsent
            ? {
                text: "not sent",
                hint: many
                  ? "None of these models’ providers take it, so it isn’t sent."
                  : "This provider doesn’t take it for this model, so it isn’t sent."
              }
            : undefined
          if (key === "seed")
            return (
              <Fragment key={key}>
                {wrap(
                  key,
                  <Field
                    label="Seed"
                    about="The same seed and settings give the same reply, where the provider supports it. Empty: random."
                    error={shownProblem("settings.samplers.seed")}
                    labelEnd={note && <span className="text-xs text-muted">{note.text}</span>}
                  >
                    <Input
                      value={
                        values.drafts["settings.samplers.seed"] ??
                        (typeof stored === "number" && stored >= 0 ? String(stored) : "")
                      }
                      onValueChange={(text) =>
                        typeNumber("settings", ["samplers", "seed"], text.trim() === "-1" ? "" : text)
                      }
                      inputMode="numeric"
                      placeholder="Random"
                      data-model-field="seed"
                    />
                  </Field>
                )}
              </Fragment>
            )
          const spec = SAMPLERS[key]
          return (
            <Fragment key={key}>
              {wrap(
                key,
                <RangeField
                  label={spec.label}
                  about={spec.about}
                  field={key}
                  text={textAt(`settings.samplers.${key}`, "settings", ["samplers", key])}
                  value={typeof stored === "number" ? stored : null}
                  fallback={spec.fallback}
                  min={spec.min}
                  max={spec.max}
                  step={spec.step}
                  {...(note ? { note } : {})}
                  error={shownProblem(`settings.samplers.${key}`)}
                  onText={(text) => typeNumber("settings", ["samplers", key], text)}
                  onSlide={(value) => set("settings", ["samplers", key], value)}
                />
              )}
            </Fragment>
          )
        })}
      </div>
    </Group>
  )
  const capabilities = (
    <>
      <Group title="Capabilities">
        <div className="grid gap-4 @md:grid-cols-2 @3xl:grid-cols-3">
          {wrap(
            "vision",
            <Field label="Vision" about="Let the model see images. No leaves images out of its requests.">
              <Select
                items={triItems(
                  one
                    ? providerDefaults?.vision.source === "unknown"
                      ? undefined
                      : providerDefaults?.vision.value
                    : "each"
                )}
                value={values.vision}
                onValueChange={(vision: Tri) => update({ ...values, vision })}
              />
            </Field>
          )}
          {wrap(
            "tools",
            <Field
              label="Tools"
              about="Mark whether the model can call tools. Nothing reads this yet, so it has no effect."
            >
              <Select
                items={triItems(reported("tools"))}
                value={values.tools}
                onValueChange={(tools: Tri) => update({ ...values, tools })}
              />
            </Field>
          )}
          {wrap(
            "prefill",
            <Field
              label="Prefill"
              about={
                prefillFixed
                  ? "This provider refuses a prefill for this model, so it stays off. Continue asks the model to go on from the reply so far."
                  : "Let replies start with text you supply, for the preset’s prefill and Continue. Choose Yes only if the model supports it."
              }
            >
              <Select
                items={prefillItems(
                  one ? (prefillDefault?.source === "unknown" ? undefined : prefillDefault?.value) : "each"
                )}
                value={prefillFixed ? "auto" : values.prefill}
                onValueChange={(prefill: PrefillChoice) => update({ ...values, prefill })}
                disabled={prefillFixed}
              />
            </Field>
          )}
          {wrap(
            "thinkingBinding",
            <Field
              label="Thinking prefix rule"
              about="Whether this model requires an unchanged context prefix to preserve thinking across turns."
              labelEnd={<ThinkingBindingHelpPopover />}
            >
              <Select
                items={thinkingBindingItems(one ? thinkingBindingDefault : "each")}
                value={values.thinkingBinding}
                onValueChange={(thinkingBinding: ThinkingBindingChoice) => update({ ...values, thinkingBinding })}
              />
            </Field>
          )}
          {(() => {
            const wireSelect = wireApiSelectOptions({
              wires: knownWires,
              one,
              rawWire: getAt(values.settings, ["wireApi"])
            })
            if (!wireSelect) return null
            return wrap(
              "wireApi",
              <Field
                label="Wire API"
                about="Which endpoint dialect to use for this model on this router. Auto picks each model’s best native wire (e.g. Anthropic Messages for Claude, Responses for OpenAI GPT-5/6+, Gemini API for supported Gemini models)."
              >
                <Select
                  items={wireSelect.items}
                  value={wireSelect.currentWire}
                  onValueChange={(next: "auto" | RouterWireApi) =>
                    update({
                      ...values,
                      settings: setAt(values.settings, ["wireApi"], next === "auto" ? undefined : next)
                    })
                  }
                />
              </Field>
            )
          })()}
        </div>
        {(rules.length > 0 || unpinned.length > 0 || note !== null) && (
          <section aria-label="Provider rules" data-provider-rules="" className="flex flex-col gap-1">
            <LabelWithHelp
              help={
                <AboutHint heading="Provider rules">
                  What this provider refuses or needs for this model. Every request follows them. Some apply only when
                  the model’s routing picks one provider.
                </AboutHint>
              }
            >
              <span className="font-medium text-text">Provider rules</span>
            </LabelWithHelp>
            <ul className="list-disc pl-5 text-sm text-muted">
              {rules.map((rule) => (
                <li key={rule.id}>{rule.label}</li>
              ))}
              {unpinned.map((line) => (
                <li key={line} data-route-note="">
                  {line}
                </li>
              ))}
              {note !== null && (
                <li data-price-note="">
                  <Tooltip label={note.hint}>
                    <span>{note.text}</span>
                  </Tooltip>
                </li>
              )}
            </ul>
          </section>
        )}
      </Group>
      {one !== null && knownWires[0]?.kind !== "system-one" && <ModelRefusalFallbackSection model={one} />}
    </>
  )
  const routingFields = (
    <>
      {isRouter && (
        <Group
          title="Provider routing"
          about={
            many
              ? "Which OpenRouter providers may serve these models: all of it is set together."
              : "Which OpenRouter providers may serve this model, combining with or overriding the connection’s routing defaults."
          }
        >
          {wrap(
            "routing",
            <OpenRouterModelRouting
              model={one}
              connectionId={wires[0]?.connectionId}
              connectionRouting={connectionRouting}
              routingRecord={routingRecord}
              many={many}
              endpointsLoading={endpointsLoading}
              onEndpointsRefreshed={(ep) => {
                if (one) recordModelEndpoints(one.id, ep)
              }}
              onChange={(next) => set("settings", ["routing"], next)}
            />
          )}
        </Group>
      )}

      {isUnoRouter && (
        <Group
          title="UnoRouter routing & RouteGuard"
          about={
            many
              ? "Supplier group pins, blocklists, price caps, and RouteGuard overrides for these UnoRouter models."
              : "Live UnoRouter supplier groups, prices vs. list, vetting verdicts, and per-model routing overrides."
          }
        >
          {wrap(
            "unorouter",
            <UnoRouterModelRouting
              model={one}
              connectionId={wires[0]?.connectionId}
              connectionRouting={connectionUnoRouting}
              value={unoRoutingValue}
              many={many}
              onChange={(next) => set("settings", ["unorouter"], next)}
            />
          )}
        </Group>
      )}

      {isInferHub && (
        <Group
          title="InferHub bidding, upstreams & RouteGuard"
          about={
            many
              ? "Upstream exclusions, max-price bids, sticky wait, and RouteGuard overrides for these InferHub models."
              : "Live InferHub marketplace asks, upstream exclusions (x-ignore-upstream), vetting verdicts, and per-model bid overrides."
          }
        >
          {wrap(
            "inferhub",
            <InferHubModelRouting
              model={one}
              connectionId={wires[0]?.connectionId}
              connectionRouting={connectionInferHubRouting}
              value={inferHubRoutingValue}
              many={many}
              onChange={(next) => set("settings", ["inferhub"], next)}
            />
          )}
        </Group>
      )}

      {isNaga && (
        <Group
          title="NagaAI routing, precision & RouteGuard"
          about={
            many
              ? "Routing strategy, per-meter price caps, weight precision filters, and RouteGuard overrides for these NagaAI models."
              : "Live NagaAI pricing, availability, routing strategy, price caps, precision filters, and passive RouteGuard telemetry."
          }
        >
          {wrap(
            "naga",
            <NagaModelRouting
              model={one}
              connectionId={wires[0]?.connectionId}
              connectionRouting={connectionNagaRouting}
              value={nagaRoutingValue}
              many={many}
              onChange={(next) => set("settings", ["naga"], next)}
            />
          )}
        </Group>
      )}
    </>
  )
  const advancedFields = (
    <>
      <AdvancedPart title="Messages">
        <div className="grid max-w-3xl gap-4 @md:grid-cols-2">
          {wrap(
            "names_behavior",
            <Field label="Speaker names" about="How each message names its speaker.">
              <Select
                items={NAMES_ITEMS}
                value={(settings.names_behavior as string | undefined) ?? "default"}
                onValueChange={(next) => set("settings", ["names_behavior"], next === "default" ? undefined : next)}
              />
            </Field>
          )}
          {wrap(
            "postprocess",
            <Field label="Prompt post-processing" about="Reshapes the messages for providers that need strict turns.">
              <Select
                items={POSTPROCESS_ITEMS}
                value={(settings.postprocess as string | undefined) ?? "none"}
                onValueChange={(next) => set("settings", ["postprocess"], next === "none" ? undefined : next)}
              />
            </Field>
          )}
          {wrap(
            "midChatSystem",
            <Field
              label="System messages mid-chat"
              about="Whether the model takes system messages after the chat has started. No sends them as user messages."
            >
              <Select
                items={triItems(reported("midChatSystem"))}
                value={
                  values.overrides.midChatSystem === undefined ? "auto" : values.overrides.midChatSystem ? "yes" : "no"
                }
                onValueChange={(next: Tri) => set("overrides", ["midChatSystem"], flagOf(next))}
              />
            </Field>
          )}
        </div>
        {wrap(
          "use_sysprompt",
          <Switch
            checked={settings.use_sysprompt !== false}
            onCheckedChange={(on) => set("settings", ["use_sysprompt"], on ? undefined : false)}
            about="Sends the system prompt in the provider’s system parameter (Claude, Gemini). Off: as the first message."
          >
            System prompt as the system parameter
          </Switch>
        )}
        {wrap(
          "squash",
          <Switch
            checked={settings.squash === true}
            onCheckedChange={(on) => set("settings", ["squash"], on ? true : undefined)}
            about="Joins consecutive system messages into one."
          >
            Squash system messages
          </Switch>
        )}
        {wrap(
          "maxImages",
          <Field
            label="Images per request"
            about="The most recent images a request carries; older ones are left out. Empty: 4."
            error={shownProblem("overrides.maxImages")}
          >
            <Input
              value={textAt("overrides.maxImages", "overrides", ["maxImages"])}
              onValueChange={(text) => typeNumber("overrides", ["maxImages"], text)}
              inputMode="numeric"
              placeholder="4"
            />
          </Field>
        )}
      </AdvancedPart>

      <AdvancedPart title="Caching">
        <div className="grid max-w-3xl gap-4 @md:grid-cols-2">
          {wrap(
            "cacheRetention",
            <Field
              label="Prompt cache lifetime"
              about="How long the provider keeps the cached prompt (cache retention)."
            >
              <Select
                items={RETENTION_ITEMS}
                value={(settings.cacheRetention as string | undefined) ?? "default"}
                onValueChange={(next) => set("settings", ["cacheRetention"], next === "default" ? undefined : next)}
              />
            </Field>
          )}
          {wrap(
            "cacheBreakpoints",
            <Field
              label="Cache markers"
              about="Where requests mark the parts the provider should keep for reuse. Default: the connection’s."
            >
              <Select
                items={[{ value: "default", label: "Connection’s default" }, ...breakpointItems]}
                value={(values.overrides.cacheBreakpoints as string | undefined) ?? "default"}
                onValueChange={(next) => set("overrides", ["cacheBreakpoints"], next === "default" ? undefined : next)}
              />
            </Field>
          )}
          {wrap(
            "cacheTtlS",
            <Field
              label="Cache lifetime (seconds)"
              about="How long a cached prompt lasts, for the cache estimate. Empty: the connection’s."
              error={shownProblem("overrides.cacheTtlS")}
            >
              <Input
                value={textAt("overrides.cacheTtlS", "overrides", ["cacheTtlS"])}
                onValueChange={(text) => typeNumber("overrides", ["cacheTtlS"], text)}
                inputMode="numeric"
              />
            </Field>
          )}
          {wrap(
            "lookback",
            <Field
              label="Finds earlier cached parts"
              about="Yes: the provider finds a cached part before the newest marker. No: only at a marker the last request also had."
            >
              <Select
                items={triItems(undefined).map((item) =>
                  item.value === "auto" ? { ...item, label: "Connection’s default", description: undefined } : item
                )}
                value={cacheLayout.lookback === undefined ? "auto" : cacheLayout.lookback ? "yes" : "no"}
                onValueChange={(next: Tri) => set("overrides", ["cacheLayout", "lookback"], flagOf(next))}
              />
            </Field>
          )}
          {wrap(
            "maxMarkers",
            <Field
              label="Most cache markers"
              about="The most cache markers one request carries. Empty: the connection’s."
              error={shownProblem("overrides.cacheLayout.maxMarkers")}
            >
              <Input
                value={textAt("overrides.cacheLayout.maxMarkers", "overrides", ["cacheLayout", "maxMarkers"])}
                onValueChange={(text) => typeNumber("overrides", ["cacheLayout", "maxMarkers"], text)}
                inputMode="numeric"
              />
            </Field>
          )}
          {wrap(
            "minTokens",
            <Field
              label="Smallest cached size (tokens)"
              about="Shorter starts of a request aren’t cached. Empty: the connection’s."
              error={shownProblem("overrides.cacheLayout.minTokens")}
            >
              <Input
                value={textAt("overrides.cacheLayout.minTokens", "overrides", ["cacheLayout", "minTokens"])}
                onValueChange={(text) => typeNumber("overrides", ["cacheLayout", "minTokens"], text)}
                inputMode="numeric"
              />
            </Field>
          )}
        </div>
        {wrap(
          "marker",
          <Switch
            checked={cacheLayout.marker === "prompt_cache_breakpoint"}
            onCheckedChange={(on) =>
              set("overrides", ["cacheLayout", "marker"], on ? "prompt_cache_breakpoint" : undefined)
            }
            about="Marks cached parts with prompt_cache_breakpoint, as Bedrock’s OpenAI-compatible APIs take them."
          >
            Bedrock cache breakpoints
          </Switch>
        )}
        {wrap(
          "summarySplit",
          <Field
            label="Split summary tiers"
            about="Adds a cache marker after the older summary tier so it can be reused when newer summaries change."
          >
            <Select
              items={[
                { value: "auto", label: summaryDefaultLabel },
                { value: "yes", label: "On" },
                { value: "no", label: "Off" }
              ]}
              value={summarySplit === undefined ? "auto" : summarySplit ? "yes" : "no"}
              onValueChange={(next: Tri) => set("overrides", ["cacheLayout", "summarySplit"], flagOf(next))}
            />
          </Field>
        )}
      </AdvancedPart>

      {showBias && (
        <AdvancedPart
          title="Word bias"
          about="Makes tokens likelier or rarer, by token ID: from -100 (never) to 100 (always) (logit bias). Chat Completions only."
        >
          {wrap(
            "logit_bias",
            <RowsEditor
              label="Token biases"
              about="A token ID and its bias, from -100 to 100."
              field="logit_bias"
              rows={biasRows}
              name={{ label: "Token ID", placeholder: "Token ID" }}
              value={{ label: "Bias", placeholder: "Bias", numeric: true }}
              add="Add a token"
              onRows={(rows) =>
                setRows("settings.logit_bias", rows, (draft) => {
                  const valid = rows.filter((row) => row.name.trim() !== "" && !biasRowProblem(row))
                  const bias = Object.fromEntries(valid.map((row) => [row.name.trim(), Number(row.value)]))
                  return {
                    ...draft,
                    settings: setAt(draft.settings, ["logit_bias"], valid.length ? bias : undefined)
                  }
                })
              }
            />
          )}
          {submitted && biasProblem && <p className="text-sm text-danger">Each bias takes a number.</p>}
        </AdvancedPart>
      )}

      <AdvancedPart title="Request parameters">
        {wrap(
          "sampling",
          <RowsEditor
            label="Extra request parameters"
            about='Sent in every request’s body as they are, for parameters with no control here. A value is a number, true or false, or text; quote text that reads as one ("1").'
            field="sampling"
            rows={extraRows}
            name={{ label: "Parameter name", placeholder: "Name" }}
            value={{ label: "Parameter value", placeholder: "Value" }}
            add="Add a parameter"
            tag={keptTag(values.overrides.sampling)}
            onRows={(rows) =>
              setRows("overrides.sampling", rows, (draft) => ({
                ...draft,
                overrides: setAt(draft.overrides, ["sampling"], recordOf(rows, values.overrides.sampling))
              }))
            }
          />
        )}
        {wrap(
          "thinkingLevels",
          <RowsEditor
            label="Thinking levels"
            about="What each reasoning effort is sent as, where the provider names its levels differently. An empty value marks a level the model doesn’t take."
            field="thinkingLevels"
            rows={levelRows}
            name={{ label: "Level", placeholder: THINKING_LEVELS.join(", ") }}
            value={{ label: "Sent as", placeholder: "Not taken" }}
            add="Add a level"
            onRows={(rows) =>
              setRows("overrides.thinkingLevels", rows, (draft) => ({
                ...draft,
                overrides: setAt(
                  draft.overrides,
                  ["thinkingLevels"],
                  recordOf(rows, undefined, (text) => (text.trim() === "" ? null : text.trim()))
                )
              }))
            }
          />
        )}
        {wrap(
          "compat",
          <RowsEditor
            label="Compatibility flags"
            about="Flags for how requests are written for this model, by name (supportsDeveloperRole, maxTokensField…): a number, true or false, or text."
            field="compat"
            rows={compatRows}
            name={{ label: "Flag name", placeholder: "Name" }}
            value={{ label: "Flag value", placeholder: "Value" }}
            add="Add a flag"
            tag={keptTag(values.overrides.compat)}
            onRows={(rows) =>
              setRows("overrides.compat", rows, (draft) => ({
                ...draft,
                overrides: setAt(draft.overrides, ["compat"], recordOf(rows, values.overrides.compat))
              }))
            }
          />
        )}
      </AdvancedPart>

      <AdvancedPart title="Import">
        <StSettingsImporter
          surface="model"
          apply={async (preview) => {
            if (!preview.model) return
            const base = settings as ModelSettings
            const merged = {
              ...base,
              ...preview.model,
              samplers: { ...base.samplers, ...preview.model.samplers }
            }
            // What was typed for the imported settings gives way to them.
            const keep = <A,>(record: Readonly<Record<string, A>>) =>
              Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith("settings.")))
            update({ ...values, settings: merged, drafts: keep(values.drafts), rows: keep(values.rows) })
          }}
        />
      </AdvancedPart>
    </>
  )

  // Bulk edits keep the ticked fields together for review before saving.
  if (!one)
    return (
      <div className="@container/model-columns">
        {/* One column; two, then three (main | samplers | what it can do and Advanced) when wide. A column's first group starts level with the first, without its divider: the named container, as each column is a container of its own. */}
        <div className="grid items-start gap-x-10 gap-y-5 @5xl:grid-cols-2 @min-[88rem]:grid-cols-3" data-model-columns>
          <div className={`${COLUMN} @5xl:row-span-2 @min-[88rem]:row-span-1`}>{generation}</div>
          <div
            className={`${COLUMN} @5xl:col-start-2 @5xl/model-columns:[&>:first-child]:border-t-0 @5xl/model-columns:[&>:first-child]:pt-0`}
          >
            {sampling}
          </div>
          <div
            className={`${COLUMN} @5xl:col-start-2 @min-[88rem]:col-start-3 @min-[88rem]:row-start-1 @min-[88rem]/model-columns:[&>:first-child]:border-t-0 @min-[88rem]/model-columns:[&>:first-child]:pt-0`}
          >
            {capabilities}
            {routingFields}
            <div className="border-t border-border pt-3">
              <Disclosure
                title="Advanced"
                hint="Shows message formatting, caching, provider parameters, and importing settings from a preset file."
                open={advanced === "open"}
                onOpenChange={(open) => setAdvanced(open ? "open" : "", true)}
              >
                {advancedFields}
              </Disclosure>
            </div>
          </div>
        </div>
      </div>
    )

  const tabs = [
    { value: "generation", label: "Generation", panel: generation },
    ...(sampling ? [{ value: "sampling", label: "Sampling", panel: sampling }] : []),
    ...(isRouter || isUnoRouter || isInferHub || isNaga
      ? [{ value: "routing", label: "Routing", panel: routingFields }]
      : []),
    {
      value: "advanced",
      label: "Advanced",
      description: "Capabilities, refusal fallback, messages, caching, request parameters and import.",
      panel: (
        <>
          {capabilities}
          {advancedFields}
        </>
      )
    }
  ]
  const prefix = `${one.id}.`
  const requested = focus
    ? focusPanel
    : panel.startsWith(prefix)
      ? panel.slice(prefix.length)
      : !panel && advanced === "open"
        ? "advanced"
        : "generation"
  return (
    <Tabs
      label="Model settings"
      tabs={tabs}
      value={tabs.some((tab) => tab.value === requested) ? requested : "generation"}
      onValueChange={(next) => (focus ? setFocusPanel(next) : setPanel(prefix + next, true))}
      keepMounted
      rowClassName="shrink-0 max-sm:px-0! max-sm:[&_[role=tab]]:px-1! max-sm:[&_[role=tab]]:text-xs"
      fill={dialog}
      wrap
      panelClassName="@container flex flex-col gap-4 pt-4 max-sm:px-2! [&[hidden]]:hidden [&>:first-child]:border-t-0 [&>:first-child]:pt-0"
    />
  )
}

/** Per-model refusal fallback overrides (separate for Stories and Workshops). */
function ModelRefusalFallbackSection({ model }: { model: Model }) {
  const [kind, setKind] = useState<RefusalChatKind>("rp")
  const [open, setOpen] = useState(false)
  const settingsResult = useAtomValue(refusalRetryAtom)
  const chatModels = useModelChoiceList(open)
  const action = useAction()

  const settings = AsyncResult.isSuccess(settingsResult) ? settingsResult.value : DEFAULT_REFUSAL_RETRY_SETTINGS
  const modelKey = refusalModelKey({ connection: model.connectionId, model: model.id })
  const override = settings.modelOverrides[kind][modelKey] ?? null
  const kindLabel = kind === "workshop" ? "Workshops" : "Stories"
  const anyOverride =
    settings.modelOverrides.rp[modelKey] !== undefined || settings.modelOverrides.workshop[modelKey] !== undefined

  const saveOverride = (chain: RefusalRetryChain | null) =>
    void action.run(
      (client) =>
        client("SetRefusalRetrySettings", {
          patch: {
            _tag: "ModelOverride",
            kind,
            connection: model.connectionId,
            model: model.id,
            chain
          }
        }),
      [...REFUSAL_RETRY_KEYS]
    )

  return (
    <Disclosure
      title={anyOverride ? "Refusal fallback (custom)" : "Refusal fallback"}
      open={open}
      onOpenChange={setOpen}
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted">
          Override the refusal retry and fallback chain whenever this model is selected. Stories and Workshops are
          configured separately.
        </p>
        <Segmented
          label="Chat kind for per-model refusal fallback"
          size="compact"
          value={kind}
          onValueChange={setKind}
          options={[
            {
              value: "rp",
              label: settings.modelOverrides.rp[modelKey] ? "Stories (custom)" : "Stories"
            },
            {
              value: "workshop",
              label: settings.modelOverrides.workshop[modelKey] ? "Workshops (custom)" : "Workshops"
            }
          ]}
        />
        <Switch
          checked={override !== null}
          onCheckedChange={(on) => saveOverride(on ? chainOf(settings[kind]) : null)}
          hint={`Use a custom refusal retry & fallback chain for this model in ${kindLabel.toLowerCase()} chats.`}
        >
          Use custom chain in {kindLabel}
        </Switch>
        {override !== null ? (
          <FallbackChainEditor
            compact
            value={override}
            models={chatModels.choices}
            onChange={(next) => saveOverride(next)}
          />
        ) : (
          <p className="text-xs text-muted">
            Inheriting the {kindLabel.toLowerCase()} default from Settings → Decisions.
          </p>
        )}
        <ErrorAlert error={action.error} title="Couldn’t save refusal fallback override" />
      </div>
    </Disclosure>
  )
}

/** A part of the Advanced section, under its small heading. */
function AdvancedPart({ title, about, children }: { title: string; about?: string; children: ReactNode }) {
  return (
    <Fieldset
      legend={<span className="text-base font-semibold">{title}</span>}
      about={about}
      aboutLabel={title}
      className="gap-4 border-t border-border pt-4"
    >
      {children}
    </Fieldset>
  )
}

/** When each model's endpoint list was last asked for, so a failed fetch isn't retried on every render. */
const endpointsAsked = new Map<string, number>()
/** Latest fetched endpoints by model id, so non-reactive parents (chat panel, ModelSettingsDialog) see updates immediately. */
const endpointsCache = new Map<string, ModelEndpoints>()

const recordModelEndpoints = (modelId: string, endpoints: ModelEndpoints) => {
  endpointsCache.set(modelId, endpoints)
  endpointsAsked.set(modelId, Date.now())
}

const needsEndpointsRefresh = (endpoints: ModelEndpoints | undefined, now: number): boolean => {
  if (endpointsStale(endpoints, now)) return true
  // Upgrade legacy endpoint snapshots fetched before ZDR metadata was stored.
  return (
    endpoints !== undefined &&
    endpoints.error === undefined &&
    endpoints.list.length > 0 &&
    endpoints.list.every((e) => e.zdr === undefined)
  )
}

const newestEndpoints = (a: ModelEndpoints | undefined, b: ModelEndpoints | undefined): ModelEndpoints | undefined => {
  if (!a) return b
  if (!b) return a
  return b.fetchedAt >= a.fetchedAt ? b : a
}

/**
 * Asks for the model's per-provider endpoints (with ZDR, pricing, and metadata) when none are
 * stored, stale, or missing ZDR, and returns the freshest `ModelEndpoints` directly.
 */
export function useEndpointsFetch(
  model: Model,
  active: boolean
): {
  readonly endpoints: ModelEndpoints | undefined
  readonly pending: boolean
} {
  const fetch = useAction()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const [fetched, setFetched] = useState<{
    readonly modelId: string
    readonly endpoints: ModelEndpoints
  } | null>(null)
  const current = newestEndpoints(
    newestEndpoints(model.upstream.endpoints, endpointsCache.get(model.id)),
    fetched?.modelId === model.id ? fetched.endpoints : undefined
  )
  const runRefresh = useEffectEvent((id: Model["id"]) =>
    fetch.run((client) => client("RefreshModelEndpoints", { modelId: id }), ["models"])
  )
  useEffect(() => {
    const now = Date.now()
    if (!active || !needsEndpointsRefresh(current, now)) return
    const last = endpointsAsked.get(model.id)
    if (last !== undefined && now - last < ENDPOINTS_RETRY_MS) return
    endpointsAsked.set(model.id, now)
    const id = model.id
    void runRefresh(id).then((result) => {
      if (!result.ok || !result.value.upstream.endpoints) return
      endpointsCache.set(id, result.value.upstream.endpoints)
      if (mountedRef.current) setFetched({ modelId: id, endpoints: result.value.upstream.endpoints })
    })
  }, [model.id, current, active])
  return { endpoints: current, pending: fetch.pending }
}

/** The note under Provider rules, and its hover, for a pinned provider's price. */
const priceNote = (source: PriceSource | null) =>
  source === null
    ? null
    : source.state === "pinned"
      ? {
          text: `Priced as ${source.name}${source.several ? ", its dearest variant" : ""}.`,
          hint: "Costs use this provider’s own price, not the model’s usual one, because the routing pins this provider."
        }
      : {
          text:
            source.reason === "failed"
              ? `${source.name}’s own price couldn’t be fetched, so the model’s usual price applies.`
              : `${source.name} has no price of its own listed, so the model’s usual price applies.`,
          hint: "The routing pins this provider, but OpenRouter gave no price for it. Costs use the model’s usual price, which may differ."
        }
