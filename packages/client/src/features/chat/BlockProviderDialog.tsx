// Plain-English dialog for blocking or unblocking the upstream provider that served a message
// on a multi-provider router (UnoRouter or OpenRouter). Shared by the conditional message action
// (`message.block-provider`) and the Generation metrics popover (`versionMetrics.tsx`).
import { encodeScopedExcludeRoute, type PathEntry, type ServedRoute, type Version } from "@dreamspan/shared/chat.ts"
import type { RouterBlockState } from "@dreamspan/shared/discountRouterApi.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { shortUnoRouterGroup } from "@dreamspan/shared/unorouterRouting.ts"
import { RegistryContext } from "@effect/atom-react"
import { Link } from "@tanstack/react-router"
import { useContext, useEffect, useId, useState } from "react"
import { ErrorAlert, invalidateKeys, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Checkbox, RadioGroup } from "../../ui/Choice.tsx"
import { Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { BuiltInStatusButton, UnoRouterExceptionDialog } from "../connections/UnoRouterBlocklist.tsx"
import type { MessageActionProps } from "./messageActions.tsx"
import type { ChatSession, Outcome } from "./session.ts"

export interface BlockProviderTarget {
  readonly router: "unorouter" | "openrouter" | "inferhub"
  readonly connectionId: ConnectionId
  readonly connectionName: string
  readonly modelId: ModelId | null
  readonly modelKey: string
  readonly route: string
  readonly role?: ServedRoute["role"]
}

const routeRoleLabel = (role?: ServedRoute["role"]) =>
  role === "write" ? "Write" : role === "prep" ? "Prep" : role === "prep_post" ? "Prep & Post" : null

/** Short provider/supplier label shown in tooltips, dialog prose, and Undo toasts. */
export const servedRouteLabel = (target: Pick<ServedRoute, "router" | "route" | "modelKey">): string =>
  target.router === "unorouter" ? shortUnoRouterGroup(target.route, target.modelKey) || target.route : target.route

const targetFromServedRoute = (served: ServedRoute): BlockProviderTarget => ({
  router: served.router,
  connectionId: served.connectionId as ConnectionId,
  connectionName: served.connectionName,
  modelId: (served.modelId as ModelId | null) ?? null,
  modelKey: served.modelKey,
  route: served.route,
  ...(served.role ? { role: served.role } : {})
})

/** All distinct router-served model targets on a version, in chronological order. */
export const servedTargetsOf = (
  version: Pick<Version, "servedRoute" | "servedRoutes">
): ReadonlyArray<BlockProviderTarget> => {
  if (version.servedRoutes && version.servedRoutes.length > 0) {
    return version.servedRoutes.map(targetFromServedRoute)
  }
  return version.servedRoute ? [targetFromServedRoute(version.servedRoute)] : []
}

const defaultTargetIndex = (targets: ReadonlyArray<BlockProviderTarget>): number => {
  const writeIdx = targets.findIndex((t) => t.role === "write")
  return writeIdx >= 0 ? writeIdx : Math.max(0, targets.length - 1)
}

type BlockScope = "model" | "connection"

export function BlockProviderDialog({
  target: singleTarget,
  targets: passedTargets,
  entry,
  session,
  report,
  closeDialog
}: {
  readonly target?: BlockProviderTarget
  readonly targets?: ReadonlyArray<BlockProviderTarget>
  readonly entry: PathEntry
  readonly session: ChatSession
  readonly report: (outcome: Outcome<unknown>) => void
  readonly closeDialog: () => void
}) {
  const targets = passedTargets && passedTargets.length > 0 ? passedTargets : singleTarget ? [singleTarget] : []
  const [selectedIdx, setSelectedIdx] = useState(() => defaultTargetIndex(targets))
  const target = targets[selectedIdx] ?? targets[0]!
  const registry = useContext(RegistryContext)
  const loadAction = useAction()
  const writeAction = useAction()
  const modelHeadingId = useId()
  const scopeHeadingId = useId()
  const [state, setState] = useState<RouterBlockState | null>(null)
  const [scope, setScope] = useState<BlockScope>("model")
  const [review, setReview] = useState(false)
  const [revision, setRevision] = useState(0)
  const [regenerate, setRegenerate] = useState(true)

  useEffect(() => {
    let live = true
    void loadAction
      .run((client) =>
        client("GetProviderRouteBlockState", {
          connectionId: target.connectionId,
          modelId: target.modelId,
          modelKey: target.modelKey,
          route: target.route
        })
      )
      .then((result) => {
        if (!live || !result.ok) return
        setState(result.value)
        if (!result.value.hasModel || (result.value.blockedOnModel && !result.value.blockedOnConnection)) {
          setScope("connection")
        } else {
          setScope("model")
        }
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload whenever selected model target changes
  }, [target.connectionId, target.modelId, target.modelKey, target.route, revision])

  const displayName = state?.displayName ?? servedRouteLabel(target)
  const showRawGroup = target.router === "unorouter" && displayName !== target.route
  const alreadyBlocked = state === null ? false : scope === "model" ? state.blockedOnModel : state.blockedOnConnection
  const warnings = state === null ? [] : scope === "model" ? state.modelWarnings : state.connectionWarnings
  const pending = writeAction.pending

  const apply = async () => {
    if (state === null || pending) return
    const action = alreadyBlocked ? "unblock" : "block"
    const res = await writeAction.run(
      (client) =>
        client("SetProviderRouteBlock", {
          connectionId: state.connectionId,
          modelId: state.modelId,
          modelKey: state.modelKey,
          route: state.route,
          scope,
          action
        }),
      ["connections", "models"]
    )
    if (!res.ok) return
    closeDialog()
    const where = scope === "model" ? `for ${state.modelKey}` : `on ${state.connectionName}`
    if (action === "unblock") {
      showToast({ title: `Removed your block on ${displayName} ${where}` })
      return
    }
    const addedEntry = res.value.entry
    showToast({
      title: `Blocked ${displayName} ${where}`,
      ...(res.value.changed
        ? {
            actions: [
              {
                label: "Undo",
                hint: `Removes "${addedEntry}" from ${scope === "model" ? state.modelKey : state.connectionName}’s blocklist.`,
                onClick: () => {
                  void session
                    .call((client) =>
                      client("SetProviderRouteBlock", {
                        connectionId: state.connectionId,
                        modelId: state.modelId,
                        modelKey: state.modelKey,
                        route: state.route,
                        scope,
                        action: "unblock",
                        entry: addedEntry
                      })
                    )
                    .then((undone) => {
                      if (!undone.ok) {
                        report(undone)
                        return
                      }
                      invalidateKeys(registry, ["connections", "models"])
                      showToast({ title: `Removed your block on ${displayName} ${where}` })
                    })
                }
              }
            ]
          }
        : {})
    })
    if (regenerate) {
      report(await session.regenerate(entry, { excludeRoutes: [encodeScopedExcludeRoute(target, state.route)] }))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && closeDialog()} title="Block provider">
      {targets.length > 1 && (
        <div className="flex flex-col gap-2">
          <p id={modelHeadingId} className="text-sm font-medium text-text">
            Which model’s provider?
          </p>
          <RadioGroup
            aria-labelledby={modelHeadingId}
            value={String(selectedIdx)}
            onValueChange={(value) => {
              setSelectedIdx(Number(value))
              setState(null)
            }}
            options={targets.map((item, idx) => {
              const role = routeRoleLabel(item.role)
              return {
                value: String(idx),
                label: (
                  <span className="flex flex-wrap items-center gap-1.5">
                    {role && (
                      <span className="rounded bg-surface-raised px-1.5 py-0.5 text-[11px] font-medium text-text">
                        {role}
                      </span>
                    )}
                    <span className="font-mono text-xs">{item.modelKey}</span>
                  </span>
                ),
                description: `Served by ${servedRouteLabel(item)} on ${item.connectionName}`
              }
            })}
          />
        </div>
      )}
      <p className="text-sm text-text [overflow-wrap:anywhere]">
        {targets.length > 1 && routeRoleLabel(target.role) ? `${routeRoleLabel(target.role)} was` : "This swipe was"}{" "}
        served by <strong className="font-semibold">{displayName}</strong>
        {showRawGroup && (
          <>
            {" "}
            (<span className="font-mono text-xs text-muted">{target.route}</span>)
          </>
        )}{" "}
        on <strong className="font-semibold">{target.connectionName}</strong> ·{" "}
        <span className="font-mono text-xs">{target.modelKey}</span>.
      </p>
      <ErrorAlert error={writeAction.error ?? loadAction.error} />
      {state === null ? (
        !loadAction.error && (
          <p role="status" className="text-sm text-muted">
            Checking current routing rules…
          </p>
        )
      ) : (
        <>
          {state.builtInStatus && (
            <div>
              <BuiltInStatusButton status={state.builtInStatus} onClick={() => setReview(true)} />
              {state.builtInStatus === "blocked" && (
                <p className="text-xs text-muted">
                  Your personal blocks below are separate. Removing one keeps Dreamspan’s block in place.
                </p>
              )}
              {review && (
                <UnoRouterExceptionDialog
                  connectionId={state.connectionId}
                  modelKey={state.modelKey}
                  group={state.route}
                  status={state.builtInStatus}
                  close={() => setReview(false)}
                  changed={() => setRevision((n) => n + 1)}
                />
              )}
            </div>
          )}
          <div className="flex flex-col gap-2">
            <p id={scopeHeadingId} className="text-sm font-medium text-text">
              Where should it be blocked?
            </p>
            <RadioGroup
              aria-labelledby={scopeHeadingId}
              value={scope}
              onValueChange={setScope}
              options={[
                {
                  value: "model",
                  disabled: !state.hasModel,
                  label: (
                    <span>
                      Only for <span className="font-mono text-xs">{state.modelKey}</span>
                      {state.blockedOnModel && <span className="ml-1.5 text-xs text-muted">(already blocked)</span>}
                    </span>
                  ),
                  description: !state.hasModel
                    ? `This model is no longer in ${state.connectionName}’s list.`
                    : state.router === "unorouter"
                      ? `Blocks group "${state.modelEntry}" on this model.`
                      : `Ignores ${state.displayName} ("${state.modelEntry}") on this model.`
                },
                {
                  value: "connection",
                  label: (
                    <span>
                      All models on <span>{state.connectionName}</span>
                      {state.blockedOnConnection && (
                        <span className="ml-1.5 text-xs text-muted">(already blocked)</span>
                      )}
                    </span>
                  ),
                  description:
                    state.router === "unorouter"
                      ? `Blocks supplier "${state.connectionEntry}" across ${state.connectionName}.`
                      : `Ignores ${state.displayName} ("${state.connectionEntry}") across ${state.connectionName}.`
                }
              ]}
            />
          </div>
          {alreadyBlocked ? (
            <Alert tone="neutral">
              {displayName} is already blocked{" "}
              {scope === "model" ? `for ${state.modelKey}` : `on ${state.connectionName}`}. You can unblock it below or
              choose the other scope.
            </Alert>
          ) : (
            <>
              {warnings.length > 0 && (
                <Alert tone="warning">
                  <ul className="flex flex-col gap-1">
                    {warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </Alert>
              )}
              <Checkbox
                checked={regenerate}
                onCheckedChange={setRegenerate}
                hint="Generates a fresh swipe for this message immediately after blocking, excluding this provider."
              >
                Regenerate a new swipe on another provider
              </Checkbox>
            </>
          )}
        </>
      )}
      <DialogActions>
        <Link
          to="/settings/connections/$connectionId"
          params={{ connectionId: target.connectionId }}
          search={{ section: "routing" }}
          onClick={closeDialog}
          className="mr-auto self-center text-sm text-accent underline-offset-4 hover:underline"
        >
          Routing settings
        </Link>
        <Button disabled={pending} onClick={closeDialog} hint="Closes without changing routing settings.">
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={state === null || loadAction.pending}
          pending={pending}
          onClick={() => void apply()}
          hint={
            alreadyBlocked
              ? `Removes ${displayName} from this blocklist.`
              : regenerate
                ? `Blocks ${displayName} and generates a new swipe on another provider.`
                : `Blocks ${displayName} without regenerating this swipe.`
          }
        >
          {alreadyBlocked ? "Unblock" : regenerate ? "Block & regenerate" : "Block"}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/** Chooser dialog for one-off `Regenerate elsewhere` when 2+ models on a swipe were served by routers. */
export function RegenerateElsewhereDialog({
  targets,
  entry,
  session,
  report,
  closeDialog
}: {
  readonly targets: ReadonlyArray<BlockProviderTarget>
  readonly entry: PathEntry
  readonly session: ChatSession
  readonly report: (outcome: Outcome<unknown>) => void
  readonly closeDialog: () => void
}) {
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set([defaultTargetIndex(targets)]))
  const [submitting, setSubmitting] = useState(false)
  const toggle = (idx: number, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(idx)
      else next.delete(idx)
      return next
    })
  }
  const run = async () => {
    if (selected.size === 0 || submitting) return
    setSubmitting(true)
    const excludeRoutes = targets
      .filter((_, idx) => selected.has(idx))
      .map((item) => encodeScopedExcludeRoute(item, item.route))
    closeDialog()
    report(await session.regenerate(entry, { excludeRoutes }))
  }
  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && closeDialog()} title="Regenerate elsewhere">
      <p className="text-sm text-muted">
        Choose which provider(s) to exclude for this retry without blocking them permanently.
      </p>
      <div className="flex flex-col gap-2">
        {targets.map((item, idx) => {
          const role = routeRoleLabel(item.role)
          return (
            <Checkbox
              key={`${item.connectionId}:${item.modelKey}:${idx}`}
              checked={selected.has(idx)}
              onCheckedChange={(checked) => toggle(idx, checked)}
            >
              <span className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-1.5 text-sm text-text">
                  {role && (
                    <span className="rounded bg-surface-raised px-1.5 py-0.5 text-[11px] font-medium text-text">
                      {role}
                    </span>
                  )}
                  <span className="font-mono text-xs">{item.modelKey}</span>
                </span>
                <span className="text-xs text-muted">
                  Exclude {servedRouteLabel(item)} on {item.connectionName}
                </span>
              </span>
            </Checkbox>
          )
        })}
      </div>
      <DialogActions>
        <Button disabled={submitting} onClick={closeDialog}>
          Cancel
        </Button>
        <Button variant="primary" disabled={selected.size === 0} pending={submitting} onClick={() => void run()}>
          Regenerate
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/** Registered dialog wrapper for the `message.block-provider` message action. */
export function MessageBlockProviderDialog({ entry, session, report, closeDialog }: MessageActionProps) {
  const targets = servedTargetsOf(entry.version)
  if (targets.length === 0) return null
  return (
    <BlockProviderDialog targets={targets} entry={entry} session={session} report={report} closeDialog={closeDialog} />
  )
}
