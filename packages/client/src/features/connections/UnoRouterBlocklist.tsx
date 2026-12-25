import type { ConnectionId } from "@dreamspan/shared/providers.ts"
import {
  shortUnoRouterGroup,
  unoRouterBuiltInBlocks,
  unoRouterCatalogName,
  type UnoRouterBuiltInStatus,
  type UnoRouterRouting
} from "@dreamspan/shared/unorouterRouting.ts"
import { useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { RadioGroup, Switch } from "../../ui/Choice.tsx"
import { Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { showToast } from "../../ui/Toast.tsx"

const explanation =
  "Dreamspan’s maintainers block some supplier groups by default when they suspect the supplier has served a different model, added its own instructions, or engaged in other dishonest behavior."
const autoNotice =
  "In Auto mode, UnoRouter chooses the supplier. Switch to Managed to enforce Dreamspan’s built-in blocklist."

const labels = {
  blocked: "Dreamspan block",
  model: "Model exception",
  connection: "Connection exception",
  auto: "List inactive · Auto",
  disabled: "Blocklist off"
}

export function BuiltInStatusButton({ status, onClick }: { status: UnoRouterBuiltInStatus; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1 text-left text-xs hover:underline ${status === "blocked" ? "text-warning" : "text-muted"}`}
      onClick={onClick}
    >
      {labels[status]} <Icon name="info" size={14} className="shrink-0" />
    </button>
  )
}

export function UnoRouterBlocklistSettings({
  routing,
  update
}: {
  routing: UnoRouterRouting
  update: (patch: Partial<Record<keyof UnoRouterRouting, unknown>>) => void
}) {
  const [open, setOpen] = useState(false)
  const exceptions = routing.builtInExceptions ?? []
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Switch
          checked={!routing.disableBuiltInBlocks}
          onCheckedChange={(checked) => update({ disableBuiltInBlocks: checked ? undefined : true })}
        >
          Use Dreamspan’s built-in blocklist
        </Switch>
        <Button
          size="chip"
          onClick={() => setOpen(true)}
          hint="Review Dreamspan’s built-in supplier blocks and your exceptions."
        >
          <Icon name="info" size={14} /> View list ({unoRouterBuiltInBlocks.length})
        </Button>
        {exceptions.length > 0 && (
          <span className="text-xs text-muted">
            {exceptions.length} {exceptions.length === 1 ? "exception" : "exceptions"}
          </span>
        )}
      </div>
      {routing.routingMode === "auto" && !routing.disableBuiltInBlocks && (
        <p className="text-xs text-warning">{autoNotice}</p>
      )}
      {open && (
        <Dialog open onOpenChange={setOpen} title="Dreamspan’s built-in blocklist">
          <p className="text-sm">{explanation}</p>
          <p className="text-sm text-muted">
            To allow a group, open Suppliers or the model’s Routing tab. Your own blocks and RouteGuard still apply.
          </p>
          {exceptions.length > 0 && (
            <div>
              <h3 className="text-sm font-medium">Your exceptions</h3>
              {exceptions.map((entry) => (
                <div key={entry} className="flex items-center justify-between gap-2 py-1 text-xs">
                  <span className="[overflow-wrap:anywhere]">
                    {shortUnoRouterGroup(entry)} ·{" "}
                    {unoRouterBuiltInBlocks.some((rule) => rule.group === entry) ? "Model" : "Connection"}
                  </span>
                  <Button
                    size="chip"
                    hint="Remove this exception when you save the connection."
                    onClick={() => update({ builtInExceptions: exceptions.filter((e) => e !== entry) })}
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div>
            <h3 className="mb-1 text-sm font-medium">Listed supplier groups</h3>
            <ul className="divide-y divide-border font-mono text-xs [overflow-wrap:anywhere]">
              {unoRouterBuiltInBlocks.map((rule) => (
                <li key={rule.group} className="py-1">
                  {shortUnoRouterGroup(rule.group)}
                </li>
              ))}
            </ul>
          </div>
          <DialogActions>
            <Button onClick={() => setOpen(false)} hint="Return to Routing. Save the connection to apply changes.">
              Done
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </div>
  )
}

type Scope = "model" | "connection"
export type ExceptionIntent = "allow" | "pin" | "prefer"

export function UnoRouterExceptionDialog({
  connectionId,
  modelKey,
  group,
  status,
  intent = "allow",
  otherReasons = [],
  close,
  changed
}: {
  connectionId: ConnectionId
  modelKey: string
  group: string
  status: UnoRouterBuiltInStatus
  intent?: ExceptionIntent
  otherReasons?: readonly string[]
  close: () => void
  changed: (intent: ExceptionIntent) => void
}) {
  const [scope, setScope] = useState<Scope>(status === "connection" ? "connection" : "model")
  const action = useAction()
  const name = shortUnoRouterGroup(group, unoRouterCatalogName(modelKey))
  const allow = status === "blocked"
  const inactive = status === "disabled" || status === "auto"
  // An exception cannot lift a manual exclusion or quarantine. Avoid saving a pin that leaves no route.
  const applyIntent = otherReasons.length > 0 ? "allow" : intent
  const label = allow
    ? applyIntent === "pin"
      ? "Allow and pin"
      : applyIntent === "prefer"
        ? "Allow and prefer"
        : "Allow supplier"
    : "Remove exception"
  const save = async (undo = false) => {
    const adding = undo ? !allow : allow
    const result = await action.run(
      (client) => client("SetUnoRouterException", { connectionId, modelKey, group, scope, allow: adding }),
      ["connections"]
    )
    if (!result.ok) {
      if (undo) showToast({ title: "Could not undo exception change", description: result.error.message })
      return
    }
    changed(undo ? "allow" : applyIntent)
    if (!undo) close()
    const where = scope === "model" ? "for " + modelKey : "on this connection"
    showToast({
      title: (adding ? "Added exception for " : "Removed exception for ") + name + " " + where,
      ...(!undo && result.value && applyIntent === "allow"
        ? { actions: [{ label: "Undo", onClick: () => void save(true) }] }
        : {})
    })
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !action.pending) close()
      }}
      title={
        inactive ? "Dreamspan’s built-in blocklist" : allow ? "Allow blocked supplier" : "Built-in blocklist exception"
      }
    >
      <p className="text-sm font-medium [overflow-wrap:anywhere]">
        {name} · {modelKey}
      </p>
      <p className="text-sm">{explanation}</p>
      {inactive ? (
        <Alert tone="neutral">
          {status === "auto"
            ? autoNotice
            : "You turned off Dreamspan’s built-in blocklist in this connection’s Routing settings."}
        </Alert>
      ) : (
        <>
          {allow ? (
            <RadioGroup<Scope>
              aria-label="Exception scope"
              value={scope}
              onValueChange={setScope}
              options={[
                { value: "model", label: "Only for " + unoRouterCatalogName(modelKey) },
                {
                  value: "connection",
                  label: "All models on this connection",
                  description: "Also applies if Dreamspan lists this supplier for more models later."
                }
              ]}
            />
          ) : (
            <p className="text-sm">
              You allowed this supplier {scope === "model" ? "for this model" : "for all models on this connection"}.
            </p>
          )}
          <p className="text-sm text-muted">
            Exceptions only lift Dreamspan’s built-in block. Your own blocks, RouteGuard and other routing rules still
            apply.
          </p>
          {allow && otherReasons.length > 0 && (
            <Alert tone="warning">
              {intent === "allow"
                ? "Other exclusions still apply."
                : "You can make an exception now. Resolve these other exclusions before pinning or preferring the group."}{" "}
              {otherReasons.join(" · ")}
            </Alert>
          )}
        </>
      )}
      <ErrorAlert error={action.error} />
      <DialogActions>
        <Button disabled={action.pending} onClick={close} hint="Close without changing any rules.">
          {inactive ? "Close" : "Cancel"}
        </Button>
        {!inactive && (
          <Button
            pending={action.pending}
            variant="primary"
            onClick={() => void save()}
            hint="Apply this change immediately."
          >
            {label}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
