import { builtinCopyStem } from "@dreamspan/shared/builtinParts.ts"
import { Field, Input } from "../../ui/Field.tsx"
import { RegistryContext, useAtomValue } from "@effect/atom-react"
import { formatByteSize } from "@dreamspan/shared/byteSize.ts"
import { hasServerCode, pluginAccessGrows, pluginConsent, pluginSurfaces } from "@dreamspan/shared/pluginConsent.ts"
import type { BuiltinPart, PluginDetails, PluginReport, PluginView } from "@dreamspan/shared/plugins.ts"
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router"
import { type ReactNode, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { AsyncView, ErrorAlert, invalidateKeys, useAction } from "../../actions.tsx"
import { syncClientPlugins } from "../../pluginLifecycle.ts"
import { AppClient } from "../../rpc.ts"
import { routes } from "../../routes.tsx"
import { useSession } from "../../session.ts"
import { Button } from "../../ui/Button.tsx"
import { CenterHeaderContent } from "../../ui/CenterHeader.tsx"
import { ConfirmDialog, Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Alert, Badge, Card, CardHeader, EmptyState } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { userNoticeReceivers } from "../noticeContributions.tsx"
import { appBanners, useTitle } from "../shell.tsx"
import { settingsGroups } from "../settings/groups.ts"
import { usePlaceValue } from "../../usePlaceParam.ts"
import { uuid } from "../../uuid.ts"
import { openWithoutPlugins } from "../../plugins.tsx"
import { sectionSettingsAtom, settingsSections } from "./sections.tsx"
import { Option } from "effect"
import { Atom, AsyncResult } from "effect/reactivity"

type View = typeof PluginView.Type
type Detail = typeof PluginDetails.Type
const KEY = "plugins"
const pluginsAtom = AppClient.query("ListPlugins", undefined, { reactivityKeys: [KEY] })
const targetOf = (plugin: View) => ({ scope: plugin.scope, id: plugin.id })
const routeId = (plugin: Pick<View, "scope" | "id">) => `${plugin.scope}~${plugin.id}`
const status = (plugin: View) => (!plugin.pin || plugin.pin.suspended ? "Off" : "On")
const canManage = (plugin: View, admin: boolean) =>
  admin || (plugin.scope === "user" && plugin.manifest !== null && !hasServerCode(plugin.manifest))
const label = (plugin: View) => plugin.manifest?.name || plugin.id

function DetailsLink({ plugin }: { plugin: View }) {
  return (
    <Tooltip label="Opens this plugin's versions, checks and stored data.">
      <Link
        to="/settings/plugins/$pluginId"
        params={{ pluginId: routeId(plugin) }}
        className="font-medium text-accent underline-offset-4 hover:underline [overflow-wrap:anywhere]"
      >
        {label(plugin)}
      </Link>
    </Tooltip>
  )
}
function SafeStart() {
  return (
    <Button
      hint="Saves your drafts and opens this page without client plugins."
      onClick={() => void openWithoutPlugins()}
    >
      Open without plugins
    </Button>
  )
}
function PluginsPage() {
  useTitle("Plugins")
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card>
        <CardHeader center title="Plugins" actions={<SafeStart />} />
        <AsyncView atom={pluginsAtom} loading="Reading plugins…">
          {(plugins) =>
            plugins.length === 0 ? (
              <EmptyState title="No plugins installed">
                <p>An admin can add one through the server's plugins folder.</p>
              </EmptyState>
            ) : (
              <ul className="flex flex-col divide-y divide-border">
                {plugins.map((plugin) => (
                  <li key={routeId(plugin)} className="flex min-w-0 flex-col gap-1 py-3 first:pt-0 last:pb-0">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <DetailsLink plugin={plugin} />
                      <Badge>{status(plugin)}</Badge>
                    </div>
                    <p className="text-sm text-muted">
                      {plugin.scope === "instance" ? "Every account" : "Your account"}
                      {plugin.pin?.suspended && plugin.pin.suspended.reason !== "Plugin turned off"
                        ? " · Needs attention"
                        : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )
          }
        </AsyncView>
      </Card>
      <BuiltinParts />
    </div>
  )
}
const builtinPartsAtom = AppClient.query("ListBuiltinParts", undefined, { reactivityKeys: [KEY] })
const builtinQueries = (raw: unknown): Record<string, string> =>
  raw && typeof raw === "object" && !Array.isArray(raw)
    ? Object.fromEntries(Object.entries(raw).filter((entry) => typeof entry[1] === "string"))
    : {}

function BuiltinParts() {
  const admin = useSession().user.role === "admin"
  const action = useAction()
  const navigate = useNavigate()
  const [storedSearch, setStoredSearch] = usePlaceValue("builtinSearch")
  const queries = builtinQueries(storedSearch)
  const setQuery = (registry: string, value: string) =>
    setStoredSearch((previous) => {
      const next = builtinQueries(previous)
      if (value) next[registry] = value
      else delete next[registry]
      return Object.keys(next).length ? next : undefined
    })
  const busy = useRef(false)
  const copy = async (part: typeof BuiltinPart.Type) => {
    if (busy.current) return
    busy.current = true
    const pluginId = builtinCopyStem(part.id) + "-copy-" + uuid().slice(0, 8)
    const result = await action.run(
      (client) => client("CopyBuiltin", { registry: part.registry, id: part.id, pluginId }),
      [KEY]
    )
    busy.current = false
    if (result.ok)
      void navigate({
        to: "/settings/plugins/$pluginId",
        params: { pluginId: `${result.value.scope}~${result.value.id}` }
      })
  }
  return (
    <Card>
      <CardHeader title="Built-in parts" description="Make an editable plugin, then review it before turning it on." />
      <ErrorAlert error={action.error} />
      <AsyncView atom={builtinPartsAtom} loading="Reading built-in parts…">
        {(parts) => (
          <div className="flex min-w-0 flex-col gap-4">
            {[...new Set(parts.map((part) => part.registry))].map((registry) => {
              const group = parts.filter((part) => part.registry === registry)
              const query = (queries[registry] ?? "").trim().toLowerCase()
              const visible = group.filter((part) => `${part.label} ${part.id}`.toLowerCase().includes(query))
              const title =
                (
                  {
                    noticeChannels: "Sounds and alerts",
                    rolloutTools: "Story tools",
                    macros: "Prompt macros",
                    displayTransforms: "Display rules",
                    displayScriptLists: "Display script lists",
                    timelineTransforms: "Timeline rules",
                    timelineBodies: "Timeline rendering"
                  } as Record<string, string>
                )[registry] ?? registry
              return (
                <section key={registry} aria-label={title} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-sm font-medium">{title}</h3>
                  {(group.length > 8 || registry.startsWith("display") || registry === "timelineTransforms") && (
                    <Field label={`Search ${title.toLowerCase()}`}>
                      <Input
                        type="search"
                        value={queries[registry] ?? ""}
                        onChange={(event) => setQuery(registry, event.currentTarget.value)}
                      />
                    </Field>
                  )}
                  {visible.length === 0 && <p className="text-sm text-muted">No matching parts.</p>}
                  <ul className="flex min-w-0 flex-col divide-y divide-border">
                    {visible.map((part) => (
                      <li
                        key={`${part.registry}:${part.id}`}
                        className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="text-sm font-medium [overflow-wrap:anywhere]">{part.label}</span>
                          {part.replacedBy.map((p) => (
                            <span key={routeId(p)} className="flex min-w-0 flex-wrap items-center gap-2">
                              <Badge>Replaced by</Badge>
                              <DetailsLink plugin={{ ...p, commit: null, manifest: null, pin: null, report: null }} />
                            </span>
                          ))}
                        </div>
                        <p className="text-sm text-muted">{part.reason}</p>
                        {part.copyable && admin && (
                          <div>
                            <Button
                              hint="Copies this built-in into a saved, checked plugin. It starts off."
                              pending={action.pending}
                              onClick={() => void copy(part)}
                            >
                              Make an editable copy
                            </Button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
          </div>
        )}
      </AsyncView>
    </Card>
  )
}
function CheckReport({ report }: { report: PluginReport | null }) {
  const turnedOff = report?.message === "Plugin turned off"
  const conflict = report?.message === "Another enabled plugin already replaces this part. Turn it off first."
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {report ? (
        <Alert
          tone={turnedOff ? "neutral" : report.ok ? "success" : "danger"}
          title={turnedOff ? "Turned off" : report.ok ? "Checks passed" : "Checks failed"}
        >
          <p>
            {conflict
              ? "Another plugin already replaces this part. Turn it off first."
              : turnedOff
                ? "This plugin is turned off."
                : report.ok
                  ? "This version passed every check."
                  : {
                      snapshot: "The saved files are missing or have changed. Save a new version before turning it on.",
                      manifest: "This version's information or requested additions aren't supported.",
                      types: "This version's code doesn't work with this app.",
                      bundle: "This version couldn't be prepared to run.",
                      probe: "This version couldn't start or tried to change an undeclared part of the app.",
                      tests: "This version failed its own tests.",
                      activate: "This version couldn't keep running.",
                      ready: "This version couldn't run."
                    }[report.step]}
          </p>
          {!report.ok && report.detail && <p className="[overflow-wrap:anywhere]">{report.detail}</p>}
          <p className="text-xs text-muted">Version {report.commit.slice(0, 8)}</p>
        </Alert>
      ) : (
        <p className="text-sm text-muted">This version hasn't been checked yet.</p>
      )}
      {report?.steps && (
        <ul className="flex flex-col gap-1 text-sm text-muted">
          {report.steps.map((step) => (
            <li key={step.step}>
              {(
                {
                  snapshot: "Source files",
                  manifest: "Plugin information",
                  types: "Code",
                  bundle: "Build",
                  probe: "Startup",
                  tests: "Tests",
                  ready: "Ready"
                } as Record<string, string>
              )[step.step] ?? "Startup"}
              : {step.ok ? "Passed" : "Failed"}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
function PluginPage() {
  const { pluginId = "" }: { pluginId?: string } = useParams({ strict: false })
  const [scope, id = ""] = pluginId.split("~")
  if (pluginId !== `${scope}~${id}` || (scope !== "instance" && scope !== "user") || !/^[a-z][a-z0-9-]{0,63}$/.test(id))
    return <EmptyState title="This plugin doesn't exist" />
  // Keyed, so moving to another plugin's page decides again whether to wait for its settings card.
  return <PluginLoader key={pluginId} scope={scope} id={id} />
}
const detailAtom = (scope: "instance" | "user", id: string) =>
  AppClient.query("GetPlugin", { scope, id }, { reactivityKeys: [KEY] })
// With a settings card in this tab, the page waits for its first read too: the card then
// appears with the page rather than pushing the details down after it.
const pluginAtom = Atom.family((key: string) => {
  const [scope, id = ""] = key.split("~") as ["instance" | "user", string]
  const plugin = detailAtom(scope, id)
  const settings = sectionSettingsAtom({ scope, id })
  return Atom.readable(
    (get): Atom.Type<typeof plugin> => (AsyncResult.isInitial(get(settings)) ? AsyncResult.initial() : get(plugin)),
    (refresh) => {
      refresh(plugin)
      refresh(settings)
    }
  )
})
function PluginLoader({ scope, id }: { readonly scope: "instance" | "user"; readonly id: string }) {
  // Only on opening: a card added later (turned on here) appears without reloading the page.
  const [section] = useState(() => settingsSections.get(`${scope}~${id}`) !== undefined)
  const atom = section ? pluginAtom(`${scope}~${id}`) : detailAtom(scope, id)
  return (
    <AsyncView atom={atom} loading="Reading the plugin…">
      {(plugin) => <PluginDetail key={routeId(plugin)} plugin={plugin} />}
    </AsyncView>
  )
}
/** The plugin's own Settings card, when it's on and loaded in this tab; nothing otherwise. */
function PluginSection({ plugin }: { plugin: Detail }) {
  const entry = useSyncExternalStore(settingsSections.subscribe, () => settingsSections.get(routeId(plugin)))
  return status(plugin) === "On" && entry ? <entry.component /> : null
}
function PluginDetail({ plugin }: { plugin: Detail }) {
  useTitle(label(plugin))
  const admin = useSession().user.role === "admin"
  const registry = useContext(RegistryContext)
  const action = useAction()
  const navigate = useNavigate()
  const search: { enable?: unknown; enableRevision?: unknown; deleteData?: unknown; compare?: unknown } = useSearch({
    strict: false
  })
  const busy = useRef(false)
  const comparisonHeading = useRef<HTMLSpanElement>(null)
  const [report, setReport] = useState<PluginReport | null>(null)
  const target = targetOf(plugin)
  const manage = canManage(plugin, admin)
  const version = plugin.versions.find((v) => v.commit === search.enable)
  const closeDialog = () =>
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        enable: undefined,
        enableRevision: undefined,
        deleteData: undefined,
        compare: undefined
      }),
      replace: true
    })
  const run = async (kind: "enable" | "off" | "back" | "delete") => {
    if (busy.current) return
    const previousVersion = plugin.versions.find((v) => v.commit === plugin.pin?.previousCommit)
    const currentVersion = plugin.versions.find((v) => v.commit === plugin.pin?.commit)
    if (
      kind === "back" &&
      previousVersion?.manifest &&
      pluginAccessGrows(currentVersion?.manifest, previousVersion.manifest)
    ) {
      void navigate({
        to: ".",
        search: (previous: Record<string, unknown>) => ({
          ...previous,
          enable: previousVersion.commit,
          enableRevision: plugin.revision
        })
      })
      return
    }
    busy.current = true
    setReport(null)
    try {
      const result = await action.run<PluginReport | void, unknown>(
        (client) =>
          kind === "enable" && version
            ? client("PinPluginCommit", {
                ...target,
                commit: version.commit,
                consent: true,
                expectedRevision: Number.isSafeInteger(Number(search.enableRevision))
                  ? Number(search.enableRevision)
                  : plugin.revision
              })
            : kind === "back"
              ? client("GoBackPlugin", { ...target, expectedRevision: plugin.revision })
              : kind === "delete"
                ? client("DeletePluginData", target)
                : client("DisablePlugin", target),
        [KEY]
      )
      if (!result.ok) invalidateKeys(registry, [KEY])
      if (result.ok) {
        if (result.value) setReport(result.value)
        await syncClientPlugins()
        if (!result.value || result.value.ok) closeDialog()
      }
    } finally {
      busy.current = false
    }
  }
  const activeManifest = plugin.versions.find((v) => v.commit === plugin.pin?.commit)?.manifest
  const grew = version?.manifest && activeManifest && pluginAccessGrows(activeManifest, version.manifest)
  return (
    <div className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
      <div className="flex min-w-0 flex-col gap-1">
        <Tooltip label="Returns to Plugins.">
          <Link to="/settings/plugins" className="hidden self-start text-sm text-muted hover:text-text md:block">
            ← Plugins
          </Link>
        </Tooltip>
        <CenterHeaderContent>
          <h1 className="min-w-0 truncate text-xl font-semibold">{label(plugin)}</h1>
        </CenterHeaderContent>
        <p className="text-sm text-muted">
          {plugin.scope === "instance" ? "Every account" : "Your account"} · {status(plugin)}
        </p>
      </div>
      <PluginSection plugin={plugin} />
      <Card>
        <CardHeader title="Plugin" actions={<SafeStart />} />
        {plugin.manifest && (
          <ul className="flex flex-col gap-1 text-sm">
            {pluginSurfaces(plugin.manifest).map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )}
        {plugin.pin?.suspended && plugin.pin.suspended.reason !== "Plugin turned off" && (
          <div className="mt-3">
            <Alert tone="warning" title="This plugin is off">
              It couldn't keep running. Review the checks or go back to an earlier enabled version.
            </Alert>
          </div>
        )}
        {manage && (
          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              hint="Stops this plugin and keeps its data. You can turn it on again."
              disabled={!plugin.pin || !!plugin.pin.suspended || action.pending}
              onClick={() => void run("off")}
            >
              Turn off
            </Button>
            <Button
              hint={
                plugin.pin?.previousCommit
                  ? "Turns on the previous enabled version after checking it."
                  : "No earlier enabled version is available."
              }
              disabled={!admin || !plugin.pin?.previousCommit || action.pending}
              onClick={() => void run("back")}
            >
              Go back
            </Button>
          </div>
        )}
        {!admin && <p className="mt-3 text-sm text-muted">An admin turns plugins on and applies new versions.</p>}
      </Card>
      {plugin.original?.changed && (
        <Card>
          <CardHeader title="The original changed in this update" />
          <p className="text-sm text-muted">
            Your copy stays as you saved it. Compare the original before asking a workshop to update it.
          </p>
          <div className="mt-3">
            <Button
              hint="Shows the original you copied beside the current app source."
              disabled={!plugin.original.available}
              onClick={() =>
                void navigate({
                  to: ".",
                  search: (previous: Record<string, unknown>) => ({ ...previous, compare: "1" })
                })
              }
            >
              Compare
            </Button>
          </div>
          {!plugin.original.available && (
            <p className="mt-2 text-sm text-muted">
              The saved original is unavailable. Ask a workshop to make a fresh copy.
            </p>
          )}
        </Card>
      )}
      <Dialog
        open={(search.compare === "1" || search.compare === 1) && !!plugin.original?.available}
        onOpenChange={(open) => {
          if (!open) closeDialog()
        }}
        title={
          <span ref={comparisonHeading} tabIndex={-1} className="outline-none">
            Compare originals
          </span>
        }
        initialFocus={() => comparisonHeading.current}
      >
        <p className="text-sm text-muted">The saved original and this update. Your editable copy is kept separately.</p>
        {plugin.original?.files.map((file) => (
          <div key={file.path} className="flex min-w-0 flex-col gap-2">
            <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{file.path}</h3>
            <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
              <div className="min-w-0">
                <h4 className="text-sm text-muted">When copied</h4>
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded border border-border p-3 text-xs [overflow-wrap:anywhere]">
                  {file.before}
                </pre>
              </div>
              <div className="min-w-0">
                <h4 className="text-sm text-muted">Current original</h4>
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded border border-border p-3 text-xs [overflow-wrap:anywhere]">
                  {file.current}
                </pre>
              </div>
            </div>
          </div>
        ))}
        <DialogActions>
          <Button hint="Closes this comparison without changing your copy." onClick={closeDialog}>
            Close
          </Button>
        </DialogActions>
      </Dialog>
      <ErrorAlert error={action.error} />
      <Card>
        <CardHeader title="Versions" />
        {plugin.versions.length ? (
          <ul className="flex min-w-0 flex-col divide-y divide-border">
            {plugin.versions.map((entry) => (
              <li key={entry.commit} className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{entry.message}</p>
                  {entry.commit === plugin.pin?.commit && (
                    <Badge>{plugin.pin.suspended ? "Last enabled" : "Enabled"}</Badge>
                  )}
                </div>
                <p className="text-xs text-muted">
                  {entry.commit.slice(0, 8)}
                  {plugin.pin?.enabledCommits?.includes(entry.commit) ? " · Enabled before" : ""}
                </p>
                {entry.problem && (
                  <p className="text-sm text-danger [overflow-wrap:anywhere]">Can't be turned on. {entry.problem}</p>
                )}
                {admin && (
                  <div>
                    <Button
                      hint="Reviews what this version can do before turning it on."
                      disabled={
                        !entry.manifest ||
                        (entry.commit === plugin.pin?.commit && !plugin.pin.suspended) ||
                        action.pending
                      }
                      onClick={() =>
                        void navigate({
                          to: ".",
                          search: (previous: Record<string, unknown>) => ({
                            ...previous,
                            enable: entry.commit,
                            enableRevision: plugin.revision
                          })
                        })
                      }
                    >
                      Turn on
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">No saved versions are available.</p>
        )}
      </Card>
      <Card>
        <CardHeader title="Checks" />
        <CheckReport report={report ?? plugin.report} />
      </Card>
      <Card>
        <CardHeader
          title="Stored data"
          description={
            plugin.data
              ? `${plugin.data.length} saved ${plugin.data.length === 1 ? "entry" : "entries"} · ${formatByteSize(plugin.data.reduce((sum, row) => sum + row.bytes, 0))}`
              : "Managed by an admin"
          }
        />
        {plugin.data && plugin.data.length > 0 && (
          <ul className="mb-4 flex flex-col gap-1 text-sm text-muted">
            {plugin.data.map((row) => (
              <li key={`${row.setting ? "setting" : "data"}:${row.key}`}>
                {row.setting ? `Setting ${row.key}` : row.key} · {formatByteSize(row.bytes)}
              </li>
            ))}
          </ul>
        )}
        {manage && (
          <Button
            hint="Deletes this plugin's private saved data after confirmation."
            disabled={action.pending}
            onClick={() =>
              void navigate({
                to: ".",
                search: (previous: Record<string, unknown>) => ({ ...previous, deleteData: "1" })
              })
            }
          >
            Delete its data
          </Button>
        )}
      </Card>
      <Dialog
        open={typeof search.enable === "string" && admin}
        onOpenChange={(open) => {
          if (!open) closeDialog()
        }}
        title={`Turn on ${version?.manifest?.name || label(plugin)}?`}
      >
        {version?.manifest ? (
          <>
            <p className="text-sm [overflow-wrap:anywhere]">{version.message}</p>
            <p className="text-xs text-muted">Version {version.commit.slice(0, 8)}</p>
            {grew && (
              <Alert tone="warning">This version can change more of the app than the last enabled version.</Alert>
            )}
            <ul className="flex flex-col gap-2 text-sm">
              {pluginConsent(version.manifest, plugin.scope).map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
            {report && !report.ok && <CheckReport report={report} />}
            <ErrorAlert error={action.error} />
            <DialogActions>
              <Button hint="Closes this dialog and leaves the plugin as it is." onClick={closeDialog}>
                Not now
              </Button>
              <Button
                variant="primary"
                hint="Checks and runs this exact version from now on."
                pending={action.pending}
                onClick={() => void run("enable")}
              >
                Turn on
              </Button>
            </DialogActions>
          </>
        ) : (
          <p>This version isn't available. Close this dialog and choose another version.</p>
        )}
      </Dialog>
      <ConfirmDialog
        open={(search.deleteData === "1" || search.deleteData === 1) && manage}
        onOpenChange={(open) => {
          if (!open) closeDialog()
        }}
        title="Delete its data?"
        description={
          <span className="[overflow-wrap:anywhere]">
            {`Permanently deletes all private saved entries for ${label(plugin)}${plugin.scope === "instance" ? ", shared by every account" : ", in your account"} (${plugin.data?.length ?? 0} shown). Chats, library items, plugin files and versions stay. ${status(plugin) === "On" ? "The plugin stays on and may save new data." : "The plugin stays off."}`}
          </span>
        }
        confirmLabel="Delete data"
        confirmHint="Permanently deletes this plugin's private saved entries."
        pending={action.pending}
        onConfirm={() => void run("delete")}
      >
        <ErrorAlert error={action.error} />
      </ConfirmDialog>
    </div>
  )
}

const dismissed = new Set<string>()
function SuspendedPlugins() {
  const registry = useContext(RegistryContext)
  useEffect(() => {
    return userNoticeReceivers.register({
      id: "plugins.settings.refresh",
      receive: (notice) => {
        if (notice._tag === "PluginsChanged") invalidateKeys(registry, [KEY])
      }
    })
  }, [registry])
  // A banner, so it says nothing until there is a suspended plugin to report: no loading or
  // failure line at the top of every page. The Plugins page shows a failed read.
  const plugins = Option.getOrElse(AsyncResult.value(useAtomValue(pluginsAtom)), () => [])
  return (
    <>
      {plugins
        .filter((p) => p.pin?.suspended && p.pin.suspended.reason !== "Plugin turned off")
        .map((p) => (
          <SuspendedNotice key={`${routeId(p)}:${p.pin!.suspended!.at}`} plugin={p} />
        ))}
    </>
  )
}
function SuspendedNotice({ plugin }: { plugin: View }) {
  const identity = `${routeId(plugin)}:${plugin.pin!.suspended!.at}`
  const [hidden, setHidden] = useState(() => dismissed.has(identity))
  if (hidden) return null
  return (
    <Alert
      tone="warning"
      title={`${label(plugin)} is off`}
      actions={
        <>
          <Tooltip label="Opens this plugin's checks and recovery controls.">
            <Link
              to="/settings/plugins/$pluginId"
              params={{ pluginId: routeId(plugin) }}
              className="text-accent hover:underline"
            >
              Open plugins
            </Link>
          </Tooltip>
          <Button
            hint="Hides this notice in this tab. The plugin's details keep the problem."
            onClick={() => {
              dismissed.add(identity)
              setHidden(true)
            }}
          >
            Dismiss
          </Button>
        </>
      }
    >
      <p>This approved version failed a check or stopped working. Its data is kept.</p>
      <Recovery plugin={plugin} />
    </Alert>
  )
}
function Recovery({ plugin }: { plugin: View }) {
  const admin = useSession().user.role === "admin"
  const registry = useContext(RegistryContext)
  const action = useAction()
  const [report, setReport] = useState<PluginReport | null>(null)
  const navigate = useNavigate()
  const busy = useRef(false)
  return (
    <>
      {admin && plugin.pin?.previousCommit && (
        <GoBackDetail plugin={plugin}>
          {(detail) => (
            <Button
              hint="Checks and turns on the previous enabled version."
              pending={action.pending}
              onClick={async () => {
                if (busy.current) return
                const previousVersion = detail.versions.find((v) => v.commit === detail.pin?.previousCommit)
                const currentVersion = detail.versions.find((v) => v.commit === detail.pin?.commit)
                if (
                  previousVersion?.manifest &&
                  pluginAccessGrows(currentVersion?.manifest, previousVersion.manifest)
                ) {
                  void navigate({
                    to: "/settings/plugins/$pluginId",
                    params: { pluginId: routeId(plugin) },
                    search: { enable: previousVersion.commit, enableRevision: detail.revision }
                  })
                  return
                }
                busy.current = true
                const result = await action.run(
                  (client) => client("GoBackPlugin", { ...targetOf(plugin), expectedRevision: detail.revision }),
                  [KEY]
                )
                busy.current = false
                if (!result.ok) invalidateKeys(registry, [KEY])
                if (result.ok) {
                  setReport(result.value)
                  await syncClientPlugins()
                }
              }}
            >
              Go back
            </Button>
          )}
        </GoBackDetail>
      )}
      <ErrorAlert error={action.error} />
      {report && !report.ok && <CheckReport report={report} />}
    </>
  )
}
/** The suspended plugin's versions, for Go back. Shows nothing until they are read: it sits in a banner. */
function GoBackDetail({ plugin, children }: { plugin: View; children: (detail: Detail) => ReactNode }) {
  const result = useAtomValue(AppClient.query("GetPlugin", targetOf(plugin), { reactivityKeys: [KEY] }))
  return AsyncResult.isSuccess(result) ? children(result.value) : null
}
export const register = () => {
  settingsGroups.register({ id: "plugins", label: "Plugins", order: 25, pages: ["settings.plugins"] })
  routes.register({
    id: "settings.plugins",
    parent: "settings",
    path: "plugins",
    retainSearch: ["builtinSearch"],
    component: PluginsPage,
    nav: { label: "Plugins", order: 50, description: "Turn plugins on or off and manage their versions and data." }
  })
  routes.register({
    id: "settings.plugins.detail",
    parent: "settings",
    path: "plugins/$pluginId",
    retainSearch: ["builtinSearch"],
    component: PluginPage
  })
  appBanners.register({ id: "plugins.host.suspended", order: -90, component: SuspendedPlugins })
}
