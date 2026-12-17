import { Tooltip } from "../../ui/Tooltip.tsx"
import { useUserDraft, UserDraftNotices } from "../editor/userDraft.tsx"
import { StSettingsImporter } from "./StSettingsImport.tsx"
import { Dialog } from "../../ui/Dialog.tsx"
// The connection list and the form for a new connection.
import { isOpenRouterTarget } from "@dreamspan/shared/openrouterRouting.ts"
import { isInferHubTarget } from "@dreamspan/shared/inferhubRouting.ts"
import { isNagaTarget } from "@dreamspan/shared/nagaRouting.ts"
import { isUnoRouterTarget } from "@dreamspan/shared/unorouterRouting.ts"
import { isOpenRouterEndpoint, providerBaseUrl } from "@dreamspan/shared/providerDefinitions.ts"
import type { ConnectionId, Credential, CredentialId, ProviderInfo } from "@dreamspan/shared/providers.ts"
import { originOf } from "@dreamspan/shared/providers.ts"
import type { ConnectionTest } from "@dreamspan/shared/api.ts"
import { useAtomValue } from "@effect/atom-react"
import { Link, useNavigate, useRouter } from "@tanstack/react-router"
import { Effect } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type FormEvent, useEffect, useRef, useState } from "react"
import { AsyncView, ErrorAlert, useAction } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { Button, buttonClass } from "../../ui/Button.tsx"
import { Field, focusFirstInvalid, formText, Input, SecretInput } from "../../ui/Field.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Select } from "../../ui/Select.tsx"
import { Badge, Card, CardHeader, Disclosure, EmptyState } from "../../ui/Surface.tsx"
import { useTitle } from "../shell.tsx"
import { modelListsChanged } from "../chat/modelChoices.ts"
import { refreshHint, useRefreshModels } from "./refreshModels.ts"
import { CheckResult, TEST_HINT } from "./check.tsx"
import {
  effectiveOrigin,
  connectionsAtom,
  freshConnections,
  generationDefaultsAtom,
  parseOptionalInt,
  providerLabel,
  providerSetupAtom
} from "./data.ts"
import { OpenRouterConnectionRouting } from "./OpenRouterRoutingEditor.tsx"
import { InferHubConnectionRouting } from "./InferHubRoutingEditor.tsx"
import { NagaConnectionRouting } from "./NagaRoutingEditor.tsx"
import { UnoRouterConnectionRouting } from "./UnoRouterRoutingEditor.tsx"
import {
  AwsKeyFields,
  awsKey,
  RequestLimits,
  KeyTypeField,
  parseProviderDraft,
  ProviderAdvanced,
  type ProviderDraft,
  ProjectField,
  RegionField,
  ServiceAccountKeyField
} from "./providerFields.tsx"

export function ConnectionsPage() {
  useTitle("Connections")
  const [importing, setImporting] = useState(false)
  const [togglingId, setTogglingId] = useState<ConnectionId | null>(null)
  const action = useAction()
  const toggleAction = useAction()
  const navigate = useNavigate()
  const refreshing = useRefreshModels()
  const known = useAtomValue(connectionsAtom)
  const targets = AsyncResult.isSuccess(known) ? known.value.filter((c) => !c.disabled) : []
  return (
    <Card>
      <CardHeader
        center
        title="Connections"
        actions={
          <>
            <Button
              pending={refreshing.pending}
              disabled={targets.length === 0}
              hint={refreshHint(null)}
              onClick={() => void refreshing.run(targets)}
            >
              Refresh all models
            </Button>
            <Button
              hint="Makes a connection from an ST preset’s API type, address and model. Keys aren’t read."
              onClick={() => setImporting(true)}
            >
              Import connection settings
            </Button>
            <Tooltip label="Opens a form to create a connection.">
              <Link to="/settings/connections/new" className={buttonClass("primary")}>
                New connection
              </Link>
            </Tooltip>
          </>
        }
      />
      {refreshing.error && (
        <div className="mb-3">
          <ErrorAlert error={refreshing.error} />
        </div>
      )}
      {toggleAction.error && (
        <div className="mb-3">
          <ErrorAlert error={toggleAction.error} title="Couldn’t update connection" />
        </div>
      )}
      {importing && (
        <Dialog
          open
          onOpenChange={setImporting}
          title="Import connection settings"
          description="Import API type, URL and model name from a shared ST preset. Keys and passwords are ignored."
        >
          <StSettingsImporter
            surface="connection"
            apply={async (preview) => {
              const value = preview.connection
              if (!value) return
              const created = await action.run(
                (client) =>
                  client("CreateConnection", {
                    kind: value.kind,
                    settings: {
                      name: value.model ?? "Imported connection",
                      baseUrl: value.baseUrl,
                      compat: {},
                      cacheTtlS: null,
                      maxConcurrent: null,
                      presetOverrideRefId: null
                    }
                  }),
                ["connections"]
              )
              if (!created.ok) return
              if (value.model)
                await action.run(
                  (client) =>
                    client("AddUserModel", { connectionId: created.value.id, key: value.model!, overrides: {} }),
                  ["models"]
                )
              void navigate({ to: "/settings/connections/$connectionId", params: { connectionId: created.value.id } })
            }}
          />
          <ErrorAlert error={action.error} />
        </Dialog>
      )}
      <AsyncView atom={providerSetupAtom} loading="Loading connections…">
        {({ kinds, providers, connections }) =>
          connections.length === 0 ? (
            <EmptyState title="No connections yet">
              <p>Add one to reach a model provider or a local server.</p>
            </EmptyState>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {connections.map((connection) => {
                const kind = kinds.find((k) => k.id === connection.kind)
                return (
                  <li key={connection.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Tooltip label="Opens this connection’s settings.">
                          <Link
                            to="/settings/connections/$connectionId"
                            params={{ connectionId: connection.id }}
                            className={
                              connection.disabled
                                ? "font-medium text-muted underline-offset-4 hover:underline"
                                : "font-medium text-accent underline-offset-4 hover:underline"
                            }
                          >
                            {connection.name}
                          </Link>
                        </Tooltip>
                        {kind?.imageOnly && <Badge>Images</Badge>}
                        {kind?.decisions && <Badge>Decisions</Badge>}
                        {connection.disabled && <Badge tone="warning">disabled</Badge>}
                        {connection.hasKey ? (
                          <Badge>key •••• {connection.keyHint || "set"}</Badge>
                        ) : (
                          <Badge tone="warning">no key</Badge>
                        )}
                        {connection.proxyMode !== "inherit" && (
                          <Badge>{connection.proxyMode === "direct" ? "direct" : "own proxy"}</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted [overflow-wrap:anywhere]">
                        {providerLabel(connection, { kinds, providers })} ·{" "}
                        {effectiveOrigin(connection, { kinds, providers }) ?? "no address"}
                      </p>
                    </div>
                    <Button
                      variant={connection.disabled ? "primary" : "secondary"}
                      pending={toggleAction.pending && togglingId === connection.id}
                      disabled={toggleAction.pending && togglingId !== connection.id}
                      hint={
                        connection.disabled
                          ? "Re-enables this connection so its models appear in pickers again."
                          : "Hides this connection’s models everywhere without deleting its settings."
                      }
                      onClick={async () => {
                        setTogglingId(connection.id)
                        try {
                          const result = await toggleAction.run(
                            (client) =>
                              client("SetConnectionDisabled", {
                                connectionId: connection.id,
                                disabled: !connection.disabled,
                                expectedRowVersion: connection.rowVersion
                              }),
                            ["connections", "models", "decisions", "settings"]
                          )
                          if (result.ok) modelListsChanged()
                        } finally {
                          setTogglingId(null)
                        }
                      }}
                    >
                      {connection.disabled ? "Enable" : "Disable"}
                    </Button>
                  </li>
                )
              })}
            </ul>
          )
        }
      </AsyncView>
    </Card>
  )
}

/** A key typed here, or one saved in Keys. An empty typed key means none, where the provider allows it. */
type KeyMode = "typed" | "saved"

/** The form as its draft keeps it. */
interface NewConnectionDraft {
  readonly providerId: string
  /** The API type, as a provider kind; empty for the provider's first. */
  readonly apiId: string
  readonly name: string
  readonly baseUrl: string
  readonly maxConcurrent: string
  readonly cacheTtlS: string
  readonly provider: ProviderDraft
  /** First account model or initial decision model, by id. Absent in older drafts. */
  readonly model?: string
}

const blankDraft = (providers: ReadonlyArray<ProviderInfo>): NewConnectionDraft => ({
  providerId: providers[0]?.id ?? "",
  apiId: "",
  name: "",
  baseUrl: "",
  maxConcurrent: "",
  cacheTtlS: "",
  provider: {}
})

const noKeys = { apiKey: true, accessKeyId: true, secretAccessKey: true }

function NewConnectionForm({
  providers,
  credentials
}: {
  providers: ReadonlyArray<ProviderInfo>
  credentials: ReadonlyArray<Credential>
}) {
  const navigate = useNavigate()
  const router = useRouter()
  const action = useAction()
  const requestedKind = new URLSearchParams(router.history.location.search).get("kind")
  const requestedProvider = requestedKind ? providers.find((p) => p.id === requestedKind)?.id : undefined
  const durable = useUserDraft(
    "connection:new",
    "Settings",
    JSON.stringify({ ...blankDraft(providers), ...(requestedProvider ? { providerId: requestedProvider } : {}) })
  )
  // A draft saved before providers were the first choice lacks these fields.
  const values: NewConnectionDraft = {
    ...blankDraft(providers),
    ...(JSON.parse(durable.text) as Partial<NewConnectionDraft>)
  }
  const appliedRequested = useRef<string | null>(null)
  useEffect(() => {
    if (
      requestedProvider &&
      appliedRequested.current !== requestedProvider &&
      values.providerId !== requestedProvider
    ) {
      appliedRequested.current = requestedProvider
      durable.setText(JSON.stringify({ ...values, providerId: requestedProvider, apiId: "", provider: {}, model: "" }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedProvider])
  const [check, setCheck] = useState<ConnectionTest | null>(null)
  /** The model a test sends to when no default is being chosen here. */
  const [testModel, setTestModel] = useState<string | null>(null)
  const testing = useAction()
  const [testTried, setTestTried] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const save = (change: Partial<NewConnectionDraft>) => durable.setText(JSON.stringify({ ...values, ...change }))
  /** Counts changes to what a test sends: a test answers only for the values it was sent with. */
  const tested = useRef(0)
  // A changed setting or key makes the last test's result stale, and one still running unanswered.
  const stale = () => {
    tested.current += 1
    setCheck(null)
    setTestModel(null)
    testing.clearError()
  }
  const edit = (change: Partial<NewConnectionDraft>) => {
    stale()
    save(change)
  }
  const defaults = useAtomValue(generationDefaultsAtom)
  // Unknown until loaded: not required meanwhile, so a slow read never blocks creating.
  const hasDefault = !AsyncResult.isSuccess(defaults) || defaults.value.model !== null
  const [keyMode, setKeyMode] = useState<KeyMode>("typed")
  const [keyEmpty, setKeyEmpty] = useState(noKeys)
  const [keyAccount, setKeyAccount] = useState<{ email: string; project: string | null } | null>(null)
  const [credentialId, setCredentialId] = useState<CredentialId | null>(null)
  const selectedCredentialId =
    credentialId !== null && credentials.some((credential) => credential.id === credentialId)
      ? credentialId
      : (credentials[0]?.id ?? null)
  const [useApiKeyAsAccessToken, setUseApiKeyAsAccessToken] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  /** A connection created here whose chosen default model then failed to be set. */
  const [unsetDefault, setUnsetDefault] = useState<{ connectionId: ConnectionId; error: AppError } | null>(null)

  const provider = providers.find((entry) => entry.id === values.providerId) ?? providers[0]
  const api = provider?.apis.find((entry) => entry.id === values.apiId) ?? provider?.apis[0]
  const parsed = parseProviderDraft(provider, values.provider)
  const aws = parsed.settings.auth === "aws-sigv4"
  const defaultUrl = provider ? providerBaseUrl(provider, parsed.settings, api?.id) : null
  const origin = originOf(values.baseUrl.trim() || defaultUrl || "")
  const concurrency = parseOptionalInt(values.maxConcurrent, 1)
  const ttl = parseOptionalInt(values.cacheTtlS, 1)
  // Left empty, the name is the provider's, or the server's address when one is typed.
  const host = values.baseUrl.trim() !== "" && origin !== null ? new URL(origin).host : null
  const defaultName = host ?? provider?.label ?? ""
  const example = provider?.baseUrlExample ?? "http://localhost:8000/v1"
  const google = parsed.settings.auth === "gcp-service-account"
  const keyMissing = aws
    ? keyEmpty.accessKeyId || keyEmpty.secretAccessKey
    : google
      ? keyAccount === null
      : keyEmpty.apiKey
  const isDecisions = provider?.decisions === true
  const isImageOnly = provider?.imageOnly === true
  // An old draft (or another tab finishing setup) must never change an existing account choice.
  const firstModel = !isDecisions && !isImageOnly && !hasDefault
  const isOpenRouterDecision = isDecisions && isOpenRouterEndpoint(values.baseUrl.trim() || defaultUrl || "")
  const model = firstModel || (isDecisions && !isOpenRouterDecision) ? (values.model?.trim() ?? "") : ""
  const isOpenRouter =
    !isDecisions &&
    isOpenRouterTarget({
      provider: provider?.id,
      kind: api?.id,
      baseUrl: values.baseUrl.trim() || defaultUrl
    })
  const isUnoRouter =
    !isDecisions &&
    isUnoRouterTarget({
      provider: provider?.id,
      kind: api?.id,
      baseUrl: values.baseUrl.trim() || defaultUrl
    })
  const isInferHub =
    !isDecisions &&
    isInferHubTarget({
      provider: provider?.id,
      kind: api?.id,
      baseUrl: values.baseUrl.trim() || defaultUrl
    })
  const isNaga =
    !isDecisions &&
    isNagaTarget({
      provider: provider?.id,
      kind: api?.id,
      baseUrl: values.baseUrl.trim() || defaultUrl
    })
  const problems = {
    name: values.name.trim() === "" && defaultName === "" ? "Give the connection a name." : null,
    region: parsed.problems.region,
    project:
      parsed.problems.project ??
      (google && keyMode === "typed" && keyAccount !== null && !keyAccount.project && !parsed.settings.project
        ? "Enter the project ID: the key file names none."
        : null),
    baseUrl:
      values.baseUrl.trim() === ""
        ? defaultUrl === null
          ? `Enter the server’s address, such as ${example}.`
          : null
        : originOf(values.baseUrl.trim()) === null
          ? `Enter a full URL, such as ${example}.`
          : null,
    apiKey:
      keyMode === "typed" && keyMissing && !provider?.keyOptional
        ? credentials.length > 0
          ? "Enter the key, or use a saved one."
          : "Enter the key."
        : null,
    maxConcurrent: concurrency.problem,
    rateLimitRequests: parsed.problems.rateLimitRequests,
    rateLimitWindow: parsed.problems.rateLimitWindow,
    maxMarkers: parsed.problems.maxMarkers,
    minTokens: parsed.problems.minTokens,
    idleTimeoutS: parsed.problems.idleTimeoutS,
    cacheTtlS: ttl.problem,
    model: firstModel && model === "" ? "Choose your first chat model. Test lists the available models." : null
  }

  /** The connection `CreateConnection` makes from the form: also what Test checks. */
  const draft = (form: HTMLFormElement) => {
    const apiKey = aws ? awsKey(form) : formText(form, "apiKey")
    return {
      provider: provider!.id,
      kind: api!.id,
      settings: {
        name: values.name.trim() || defaultName,
        baseUrl: values.baseUrl.trim() || null,
        compat: {},
        cacheTtlS: ttl.value,
        maxConcurrent: concurrency.value,
        presetOverrideRefId: null,
        providerSettings: parsed.changes
      },
      ...(keyMode === "saved" ? { credentialId: selectedCredentialId } : apiKey !== "" ? { apiKey } : {})
    }
  }
  // What the address, region, project and key need before a test can be sent.
  const testProblems = [problems.baseUrl, problems.region, problems.project, problems.apiKey]

  const test = async (target: string | null) => {
    const form = formRef.current
    setTestTried(true)
    if (!form || !provider || !api) return
    if (testProblems.some((problem) => problem !== null)) return focusFirstInvalid(form)
    const asked = tested.current
    const outcome = await testing.run((client) =>
      client("TestConnectionDraft", { ...draft(form), ...(target ? { model: target } : {}) })
    )
    if (asked !== tested.current) return testing.clearError()
    setCheck(outcome.ok ? outcome.value : null)
  }
  const sendTo = model || testModel

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitted(true)
    if (!provider || !api) return
    if (Object.values(problems).some((problem) => problem !== null)) return focusFirstInvalid(event.currentTarget)
    const created = draft(event.currentTarget)
    const hasOptionalToken = isUnoRouter || isNaga
    const typedAccessToken =
      hasOptionalToken && !useApiKeyAsAccessToken ? formText(event.currentTarget, "accessToken") : ""
    const wantsAccessToken = hasOptionalToken && (useApiKeyAsAccessToken || typedAccessToken !== "")
    let createdId: ConnectionId | null = null
    let defaultError: { connectionId: ConnectionId; error: AppError } | null = null
    const committed = await durable.commit(durable.text, async () => {
      const result = await action.run((client) => client("CreateConnection", created), ["connections", "credentials"])
      if (result.ok) {
        const connectionId = result.value.id
        if (wantsAccessToken) {
          await action.run(
            (client) =>
              client("SetConnectionAccessToken", {
                connectionId,
                accessToken: useApiKeyAsAccessToken ? null : typedAccessToken,
                useApiKey: useApiKeyAsAccessToken,
                expectedRowVersion: result.value.rowVersion
              }).pipe(Effect.catch(() => Effect.void)),
            ["connections"]
          )
        }
        // For decision connections, refresh OpenRouter's live decision catalog (or add an optional
        // initial model ID on custom System-One servers) without touching the chat default model.
        const refresh = isDecisions
          ? isOpenRouterDecision || model !== ""
            ? await action.run(
                (client) =>
                  Effect.gen(function* () {
                    const refresh = isOpenRouterDecision
                      ? yield* client("RefreshModels", { connectionId }).pipe(Effect.catch(() => Effect.succeed(null)))
                      : null
                    if (model !== "") {
                      const listed = yield* client("ListModels", { connectionId, includeHidden: true })
                      if (!listed.some((entry) => entry.key === model)) {
                        yield* client("AddUserModel", { connectionId, key: model, overrides: {} })
                      }
                    }
                    return refresh
                  }),
                ["models", "decisions"]
              )
            : null
          : model === ""
            ? null
            : await action.run(
                (client) =>
                  Effect.gen(function* () {
                    const refresh = yield* client("RefreshModels", { connectionId }).pipe(
                      Effect.catch(() => Effect.succeed(null))
                    )
                    const listed = yield* client("ListModels", { connectionId, includeHidden: true })
                    const found =
                      listed.find((entry) => entry.key === model) ??
                      (yield* client("AddUserModel", { connectionId, key: model, overrides: {} }))
                    yield* client("ChangeGenerationDefaults", {
                      change: { model: { connection: connectionId, model: found.id } }
                    })
                    return refresh
                  }),
                ["models", "settings"]
              )
        freshConnections.set(connectionId, refresh?.ok ? refresh.value : null)
        // Saved, but without the first model the form required: say so here and point to its page
        // to choose one. The form is replaced, so it can't create a second copy.
        if (refresh && !refresh.ok && !isDecisions) defaultError = { connectionId, error: refresh.error }
        else createdId = connectionId
      }
      return result.ok
    })
    if (defaultError) setUnsetDefault(defaultError)
    else if (committed && createdId)
      void navigate({ to: "/settings/connections/$connectionId", params: { connectionId: createdId } })
  }

  const shown = (problem: string | null) =>
    submitted || (testTried && testProblems.includes(problem)) ? problem : null
  const listed = check?.modelKeys ?? []
  const modelItems = listed.map((key) => ({ value: key, label: key }))
  const sentTo = "It's never shown again."
  const typed = (name: keyof typeof noKeys) => (empty: boolean) => {
    stale()
    setKeyEmpty((current) => ({ ...current, [name]: empty }))
  }
  const editProvider = (draft: ProviderDraft) => edit({ provider: draft })
  if (unsetDefault)
    return (
      <Card>
        <CardHeader center inline title="New connection" />
        <ErrorAlert
          error={unsetDefault.error}
          title="Connection saved, but the account model couldn’t be set"
          actions={
            <Tooltip label="Opens the saved connection with a link to select your account model.">
              <Link
                to="/settings/connections/$connectionId"
                params={{ connectionId: unsetDefault.connectionId }}
                className={buttonClass("primary")}
              >
                Choose the model
              </Link>
            </Tooltip>
          }
        />
      </Card>
    )
  return (
    <Card>
      <CardHeader center inline title="New connection" />
      <form
        ref={formRef}
        onSubmit={submit}
        className="@container flex flex-col gap-5 [&_input:not([inputmode=numeric])]:max-w-none [&_[role=combobox]]:max-w-none"
        noValidate
      >
        <UserDraftNotices draft={durable} />
        <div className="grid gap-4 @lg:grid-cols-2">
          <Field
            label="Provider"
            about="Who serves the models. It sets up the address, the key and caching as that provider needs."
          >
            <Select
              items={providers.map((entry) => ({ value: entry.id, label: entry.label, description: entry.about }))}
              value={provider?.id ?? null}
              // Another provider starts from its own defaults.
              onValueChange={(providerId) => {
                setKeyAccount(null)
                edit({ providerId, apiId: "", provider: {}, model: "" })
              }}
            />
          </Field>
          {provider && provider.apis.length > 1 && (
            <Field label="API type" about="How requests are sent. Each choice is explained in the list.">
              <Select
                items={provider.apis.map((entry) => ({
                  value: entry.id,
                  label: entry.label,
                  description: entry.about
                }))}
                value={api?.id ?? null}
                onValueChange={(apiId) => edit({ apiId })}
              />
            </Field>
          )}
          <Field label="Name" about="Empty uses the name shown in the box." error={shown(problems.name)}>
            <Input
              value={values.name}
              onValueChange={(name) => edit({ name })}
              placeholder={defaultName}
              autoComplete="off"
            />
          </Field>
          {provider && (
            <RegionField
              provider={provider}
              draft={values.provider}
              onChange={editProvider}
              error={shown(problems.region)}
            />
          )}
          {provider && (
            <ProjectField
              provider={provider}
              draft={values.provider}
              onChange={editProvider}
              error={shown(problems.project)}
              keyProject={keyAccount?.project ?? null}
            />
          )}
          <Field
            className={provider && provider.apis.length > 1 ? "" : "@lg:col-span-2"}
            label="Base URL"
            about={
              defaultUrl === null
                ? "The server’s address, up to where its API starts."
                : "Connect to this address instead of the provider’s default. Empty uses the default."
            }
            error={shown(problems.baseUrl)}
          >
            <Input
              fullWidth
              value={values.baseUrl}
              onValueChange={(baseUrl) => edit({ baseUrl })}
              placeholder={defaultUrl ?? example}
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
            />
          </Field>
        </div>
        <div className="flex flex-col gap-4 border-t border-border pt-4">
          {provider && keyMode === "typed" && (
            <KeyTypeField provider={provider} draft={values.provider} onChange={editProvider} />
          )}
          <div className="flex flex-col gap-2">
            {keyMode === "saved" ? (
              <Field label="API key" about="Choose a key saved in Settings → Keys.">
                <Select
                  items={credentials.map((credential) => ({
                    value: credential.id,
                    label: credential.keyHint ? `${credential.name} (•••• ${credential.keyHint})` : credential.name
                  }))}
                  value={selectedCredentialId}
                  onValueChange={(chosen) => {
                    stale()
                    setCredentialId(chosen)
                  }}
                />
              </Field>
            ) : aws ? (
              <AwsKeyFields error={shown(problems.apiKey)} onEmptyChange={typed} />
            ) : google ? (
              <ServiceAccountKeyField
                about={provider?.auth.find((choice) => choice.id === parsed.settings.auth)?.about}
                error={shown(problems.apiKey)}
                onLoad={(account) => {
                  stale()
                  setKeyAccount(account)
                }}
              />
            ) : (
              <Field
                label="API key"
                about={
                  provider?.auth.find((choice) => choice.id === parsed.settings.auth)?.about ?? provider?.auth[0]?.about
                }
                description={
                  provider?.keyOptional ? `Optional: leave it empty for a server that takes none. ${sentTo}` : sentTo
                }
                error={shown(problems.apiKey)}
              >
                <SecretInput name="apiKey" onEmptyChange={(empty) => typed("apiKey")(empty)} />
              </Field>
            )}
            {credentials.length > 0 && (
              <Tooltip label={keyMode === "typed" ? "Click to choose a saved key." : "Click to enter a new key."}>
                <button
                  type="button"
                  className="self-start text-sm text-accent underline-offset-4 hover:underline"
                  onClick={() => {
                    stale()
                    const nextMode = keyMode === "typed" ? "saved" : "typed"
                    if (nextMode === "saved") setCredentialId(null)
                    setKeyMode(nextMode)
                    setKeyEmpty(noKeys)
                  }}
                >
                  {keyMode === "typed" ? "Use a saved key instead" : "Enter a new key instead"}
                </button>
              </Tooltip>
            )}
          </div>
          {isUnoRouter && (
            <Disclosure title="Account Access Token (optional)">
              <p className="text-xs text-muted">
                Unlocks exact billed USD reconciliation (<code className="font-mono">/api/log/self</code>),
                serving-group attribution in Auto mode, and key <code className="font-mono">group_mapping</code> pin
                visibility. Get it at{" "}
                <strong className="font-medium text-text">unorouter.com → Settings → Security → API access</strong>{" "}
                (single active token per account), or toggle below if connecting through a transparent gateway proxy.
              </p>
              <Switch checked={useApiKeyAsAccessToken} onCheckedChange={setUseApiKeyAsAccessToken}>
                Use same token as API key (for gateway proxies)
              </Switch>
              {!useApiKeyAsAccessToken && (
                <Field
                  label="Account Access Token"
                  description="Leave empty to skip — routing and vetting work without it."
                >
                  <SecretInput name="accessToken" placeholder="UnoRouter System Access Token" />
                </Field>
              )}
            </Disclosure>
          )}
          {isNaga && (
            <Disclosure title="Provisioning Key (optional)">
              <p className="text-xs text-muted">
                Unlocks live balance (<code className="font-mono">/v1/account/balance</code>) and 7-day activity (
                <code className="font-mono">/v1/account/activity</code>). Inference and exact inline billing (
                <code className="font-mono">usage.charge.cost</code>) already work with your regular API key. Toggle
                below if connecting through a transparent gateway proxy.
              </p>
              <Switch checked={useApiKeyAsAccessToken} onCheckedChange={setUseApiKeyAsAccessToken}>
                Use same token as API key (for gateway proxies)
              </Switch>
              {!useApiKeyAsAccessToken && (
                <Field
                  label="Provisioning Key"
                  description="Leave empty to skip — inference and billing work without it."
                >
                  <SecretInput name="accessToken" placeholder="NagaAI Provisioning Key" />
                </Field>
              )}
            </Disclosure>
          )}
        </div>
        <section aria-label="Test" className="flex flex-col gap-3 border-t border-border pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">{firstModel ? "First chat model" : "Test connection"}</h2>
            {!isImageOnly && (
              <Button hint={TEST_HINT} onClick={() => void test(sendTo)} pending={testing.pending}>
                Test
              </Button>
            )}
          </div>
          {isImageOnly && (
            <p className="text-sm text-muted">
              This is a dedicated image-generation provider. Save the connection and pick a default model in Settings →
              Image models.
            </p>
          )}
          {!isImageOnly && check && (
            <CheckResult
              result={check}
              sending={testing.pending}
              onSend={sendTo ? () => void test(sendTo) : undefined}
              picker={
                !firstModel && model === "" ? (
                  <Field label="Model to test">
                    {listed.length > 0 ? (
                      <Select
                        items={modelItems}
                        value={testModel}
                        onValueChange={setTestModel}
                        placeholder="Choose a model"
                      />
                    ) : (
                      <Input
                        value={testModel ?? ""}
                        placeholder="Enter a model ID"
                        onValueChange={setTestModel}
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                    )}
                  </Field>
                ) : undefined
              }
            />
          )}
          <ErrorAlert error={testing.error} title="It doesn't work" />
          {isDecisions
            ? !isOpenRouterDecision && (
                <Field
                  label="Initial decision model ID (optional)"
                  about="Optional model ID to add immediately (for example typesafe/jev-1.13). You can add more models later on the connection page."
                >
                  <Input
                    value={values.model ?? ""}
                    onValueChange={(typed) => save({ model: typed })}
                    placeholder="typesafe/jev-1.13"
                    autoCapitalize="none"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </Field>
              )
            : firstModel && (
                <Field
                  label="Account model"
                  description="Used in all unlocked chats. Choosing another model in an unlocked chat changes it for your account."
                  about="Test to list models, or enter a model ID."
                  error={shown(problems.model)}
                >
                  {listed.length > 0 ? (
                    <Select
                      items={modelItems}
                      value={model || null}
                      onValueChange={(chosen) => save({ model: chosen })}
                      placeholder="Choose a model"
                    />
                  ) : (
                    <Input
                      value={values.model ?? ""}
                      onValueChange={(typed) => save({ model: typed })}
                      placeholder="Test to list models or enter an ID"
                      autoCapitalize="none"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  )}
                </Field>
              )}
        </section>
        <div className="divide-y divide-border border-y border-border [&>details]:py-2">
          <Disclosure title="Request limits" hint="Set concurrency and rate limits.">
            <RequestLimits
              concurrent={values.maxConcurrent}
              onConcurrent={(maxConcurrent) => edit({ maxConcurrent })}
              draft={values.provider}
              onChange={editProvider}
              problems={{
                maxConcurrent: shown(problems.maxConcurrent),
                rateLimitRequests: shown(problems.rateLimitRequests),
                rateLimitWindow: shown(problems.rateLimitWindow)
              }}
            />
          </Disclosure>
          {(isOpenRouter || isUnoRouter || isInferHub || isNaga) && (
            <Disclosure title="Routing" hint="Set provider preferences for all models on this connection." lazy>
              {isOpenRouter && (
                <OpenRouterConnectionRouting
                  value={values.provider.routing}
                  onChange={(routing) => editProvider({ ...values.provider, routing })}
                />
              )}
              {isUnoRouter && (
                <UnoRouterConnectionRouting
                  value={values.provider.unorouter}
                  onChange={(unorouter) => editProvider({ ...values.provider, unorouter })}
                />
              )}
              {isInferHub && (
                <InferHubConnectionRouting
                  value={values.provider.inferhub}
                  onChange={(inferhub) => editProvider({ ...values.provider, inferhub })}
                />
              )}
              {isNaga && (
                <NagaConnectionRouting
                  value={values.provider.naga}
                  onChange={(naga) => editProvider({ ...values.provider, naga })}
                />
              )}
            </Disclosure>
          )}
          {provider && (
            <ProviderAdvanced
              provider={provider}
              draft={values.provider}
              onChange={editProvider}
              problems={{
                maxMarkers: shown(problems.maxMarkers),
                minTokens: shown(problems.minTokens),
                idleTimeoutS: shown(problems.idleTimeoutS)
              }}
              cacheTtl={{
                value: values.cacheTtlS,
                onChange: (cacheTtlS) => edit({ cacheTtlS }),
                error: shown(problems.cacheTtlS)
              }}
            />
          )}
        </div>
        <ErrorAlert error={action.error} title="The connection wasn't created" />
        <div className="flex flex-col gap-2 sm:flex-row-reverse">
          <Button hint="Creates the connection." type="submit" variant="primary" pending={action.pending}>
            Create connection
          </Button>
          <Tooltip label="Returns to Connections without creating a connection.">
            <Link to="/settings/connections" className={buttonClass("ghost")}>
              Cancel
            </Link>
          </Tooltip>
        </div>
      </form>
    </Card>
  )
}

export function NewConnectionPage() {
  useTitle("New connection")
  return (
    <AsyncView atom={providerSetupAtom}>
      {({ providers, credentials }) => <NewConnectionForm providers={providers} credentials={credentials} />}
    </AsyncView>
  )
}
