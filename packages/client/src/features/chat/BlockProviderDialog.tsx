// Plain-English dialog for blocking or unblocking the upstream provider that served a message
// on a multi-provider router (UnoRouter or OpenRouter). Shared by the conditional message action
// (`message.block-provider`) and the Generation metrics popover (`versionMetrics.tsx`).
import type { PathEntry, ServedRoute } from "@dreamspan/shared/chat.ts"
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
import type { MessageActionProps } from "./messageActions.tsx"
import type { ChatSession, Outcome } from "./session.ts"

export interface BlockProviderTarget {
  readonly router: "unorouter" | "openrouter"
  readonly connectionId: ConnectionId
  readonly connectionName: string
  readonly modelId: ModelId | null
  readonly modelKey: string
  readonly route: string
}

/** Short provider/supplier label shown in tooltips, dialog prose, and Undo toasts. */
export const servedRouteLabel = (target: Pick<ServedRoute, "router" | "route" | "modelKey">): string =>
  target.router === "unorouter" ? shortUnoRouterGroup(target.route, target.modelKey) || target.route : target.route

export const targetFromServedRoute = (served: ServedRoute): BlockProviderTarget => ({
  router: served.router,
  connectionId: served.connectionId as ConnectionId,
  connectionName: served.connectionName,
  modelId: (served.modelId as ModelId | null) ?? null,
  modelKey: served.modelKey,
  route: served.route
})

type BlockScope = "model" | "connection"

export function BlockProviderDialog({
  target,
  entry,
  session,
  report,
  closeDialog
}: {
  readonly target: BlockProviderTarget
  readonly entry: PathEntry
  readonly session: ChatSession
  readonly report: (outcome: Outcome<unknown>) => void
  readonly closeDialog: () => void
}) {
  const registry = useContext(RegistryContext)
  const loadAction = useAction()
  const writeAction = useAction()
  const scopeHeadingId = useId()
  const [state, setState] = useState<RouterBlockState | null>(null)
  const [scope, setScope] = useState<BlockScope>("model")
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once for this mounted dialog's target
  }, [target.connectionId, target.modelId, target.modelKey, target.route])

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
      showToast({ title: `Unblocked ${displayName} ${where}` })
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
                      showToast({ title: `Unblocked ${displayName} ${where}` })
                    })
                }
              }
            ]
          }
        : {})
    })
    if (regenerate) {
      report(await session.regenerate(entry, { excludeRoutes: [state.route] }))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && closeDialog()} title="Block provider">
      <p className="text-sm text-text [overflow-wrap:anywhere]">
        This swipe was served by <strong className="font-semibold">{displayName}</strong>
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

/** Registered dialog wrapper for the `message.block-provider` message action. */
export function MessageBlockProviderDialog({ entry, session, report, closeDialog }: MessageActionProps) {
  const served = entry.version.servedRoute
  if (!served) return null
  return (
    <BlockProviderDialog
      target={targetFromServedRoute(served)}
      entry={entry}
      session={session}
      report={report}
      closeDialog={closeDialog}
    />
  )
}
