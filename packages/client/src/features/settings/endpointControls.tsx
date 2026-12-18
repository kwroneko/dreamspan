// Shared write-only credential, header/env pair, network route, and bin-delete controls
// used by provider connection detail and MCP server detail pages.
import type { Credential, CredentialId, ProxyMode } from "@dreamspan/shared/providers.ts"
import { type FormEvent, useId, useState } from "react"
import { type ActionResult, ErrorAlert, useAction } from "../../actions.tsx"
import type { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { RadioGroup } from "../../ui/Choice.tsx"
import { ConfirmDialog, Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Field, Fieldset, formText, Input, SecretInput } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import type { Effect } from "effect"

type RunFn = <A, E>(
  call: (client: AppClient["Service"]) => Effect.Effect<A, E>,
  invalidates?: ReadonlyArray<string>
) => Promise<ActionResult<A>>

/** Dialog for attaching a saved credential from Settings → Keys to a connection or MCP server. */
export function SavedCredentialDialog({
  credentials,
  initialCredentialId,
  open = true,
  onOpenChange,
  confirmHint,
  onSave
}: {
  credentials: ReadonlyArray<Credential>
  initialCredentialId: CredentialId | null
  open?: boolean
  onOpenChange: (open: boolean) => void
  confirmHint: string
  onSave: (run: RunFn, credentialId: CredentialId | null) => Promise<ActionResult<unknown>>
}) {
  const action = useAction()
  const [credentialId, setCredentialId] = useState<CredentialId | null>(
    initialCredentialId ?? credentials[0]?.id ?? null
  )
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const result = await onSave(action.run, credentialId)
    if (result.ok) onOpenChange(false)
  }
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Use a saved key"
      description="Choose a key saved in Settings → Keys."
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Saved key">
          <Select
            items={credentials.map((credential) => ({
              value: credential.id,
              label: credential.keyHint ? `${credential.name} (•••• ${credential.keyHint})` : credential.name
            }))}
            value={credentialId}
            onValueChange={setCredentialId}
          />
        </Field>
        <ErrorAlert error={action.error} />
        <DialogActions>
          <Button hint="Closes this dialog without applying changes." onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            hint={confirmHint}
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={credentialId === null}
          >
            Use this key
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}

/** A write-only name/value row being edited. Its secret value stays in the DOM until submit. */
interface PairRow {
  readonly id: number
  readonly name: string
  readonly filled: boolean
}

/** Dialog for editing write-only key/value pairs (request headers or program environment variables). */
export function WriteOnlyPairsDialog({
  open = true,
  onOpenChange,
  title,
  description,
  existingNames,
  itemWord,
  itemLabel,
  removeHint,
  addHint,
  saveHint,
  onSave
}: {
  open?: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  existingNames: ReadonlyArray<string>
  itemWord: "header" | "variable"
  itemLabel: "Header" | "Variable"
  removeHint: string
  addHint: string
  saveHint: string
  onSave: (run: RunFn, pairs: Record<string, string> | null) => Promise<ActionResult<unknown>>
}) {
  const action = useAction()
  const [rows, setRows] = useState<ReadonlyArray<PairRow>>(() =>
    existingNames.length > 0
      ? existingNames.map((name, id) => ({ id, name, filled: false }))
      : [{ id: 0, name: "", filled: false }]
  )
  const update = (id: number, change: Partial<PairRow>) =>
    setRows(rows.map((row) => (row.id === id ? { ...row, ...change } : row)))
  const named = rows.filter((row) => row.name.trim() !== "")
  const missingValue = named.some((row) => !row.filled)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const pairs =
      named.length === 0
        ? null
        : Object.fromEntries(named.map((row) => [row.name.trim(), formText(form, `value-${row.id}`)]))
    const result = await onSave(action.run, pairs)
    if (result.ok) onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} description={description}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div aria-hidden="true" className="grid grid-cols-[1fr_1fr_2.25rem] gap-2 text-sm font-medium">
          <span>Name</span>
          <span>Value</span>
        </div>
        {rows.map((row, index) => (
          <div key={row.id} className="-mt-2 grid grid-cols-[1fr_1fr_2.25rem] items-end gap-2">
            <Field
              label={
                <span className="sr-only">
                  {itemLabel} {index + 1} name
                </span>
              }
            >
              <Input
                value={row.name}
                onValueChange={(name) => update(row.id, { name })}
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field
              label={
                <span className="sr-only">
                  {itemLabel} {index + 1} value
                </span>
              }
            >
              <SecretInput name={`value-${row.id}`} onEmptyChange={(empty) => update(row.id, { filled: !empty })} />
            </Field>
            <Button
              hint={removeHint}
              variant="ghost"
              aria-label={`Remove ${itemWord} ${index + 1}`}
              onClick={() => setRows(rows.filter((other) => other.id !== row.id))}
            >
              ✕
            </Button>
          </div>
        ))}
        <div>
          <Button
            hint={addHint}
            variant="ghost"
            onClick={() =>
              setRows([...rows, { id: Math.max(-1, ...rows.map((row) => row.id)) + 1, name: "", filled: false }])
            }
          >
            Add a {itemWord}
          </Button>
        </div>
        <ErrorAlert error={action.error} />
        <DialogActions>
          <Button hint="Closes this dialog without applying changes." onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            hint={saveHint}
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={missingValue}
          >
            {named.length === 0 ? `Remove all ${itemWord}s` : `Save ${itemWord}s`}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}

/** Shared network route (instance proxy / direct / own proxy) card. */
export function NetworkRouteCard({
  proxyMode,
  about,
  saveHint,
  onSave
}: {
  proxyMode: ProxyMode
  about?: string
  saveHint: string
  onSave: (run: RunFn, mode: ProxyMode, url: string | null) => Promise<ActionResult<unknown>>
}) {
  const action = useAction()
  const legend = useId()
  const [mode, setMode] = useState<ProxyMode | null>(null)
  const [urlEmpty, setUrlEmpty] = useState(true)
  const current = mode ?? proxyMode
  const needsUrl = current === "custom" && urlEmpty

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const url = formText(event.currentTarget, "proxyUrl")
    const result = await onSave(action.run, current, current === "custom" ? url.trim() : null)
    if (result.ok) {
      setMode(null)
      setUrlEmpty(true)
    }
  }

  return (
    <Card>
      <CardHeader title="Network route" {...(about ? { about } : {})} />
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Fieldset
          legend={
            <span id={legend} className="sr-only">
              Route
            </span>
          }
        >
          <RadioGroup<ProxyMode>
            aria-labelledby={legend}
            value={current}
            onValueChange={setMode}
            options={[
              { value: "inherit", label: "Instance settings", description: "The admin's proxy and bypass list." },
              { value: "direct", label: "Direct", description: "Never through a proxy." },
              { value: "custom", label: "Own proxy", description: "HTTP, HTTPS or SOCKS5." }
            ]}
          />
        </Fieldset>
        {current === "custom" && (
          <Field
            label="Proxy URL"
            description={
              proxyMode === "custom"
                ? "A proxy is set. Enter its URL again to change it; any password stays hidden."
                : "For example socks5://user:password@host:1080."
            }
          >
            <SecretInput name="proxyUrl" masked={false} onEmptyChange={setUrlEmpty} />
          </Field>
        )}
        <ErrorAlert error={action.error} title="The route wasn't changed" />
        <div>
          <Button
            hint={saveHint}
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={mode === null || needsUrl}
          >
            Save route
          </Button>
        </div>
      </form>
    </Card>
  )
}

/** Shared delete-to-bin section with confirmation dialog (rendered either as a card or trailing ghost button). */
export function BinDeleteCard({
  name,
  buttonLabel,
  buttonHint,
  buttonAriaLabel,
  card,
  confirmDescription,
  onDelete,
  onDeleted
}: {
  name: string
  buttonLabel: string
  buttonHint: string
  buttonAriaLabel?: string
  card?: { readonly title: string; readonly about: string }
  confirmDescription: string
  onDelete: (run: RunFn) => Promise<ActionResult<unknown>>
  onDeleted: () => void
}) {
  const action = useAction()
  const [open, setOpen] = useState(false)

  const dialog = (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title={`Delete “${name}”?`}
      description={confirmDescription}
      confirmLabel="Delete"
      pending={action.pending}
      onConfirm={async () => {
        const result = await onDelete(action.run)
        if (result.ok) onDeleted()
      }}
    >
      <ErrorAlert error={action.error} />
    </ConfirmDialog>
  )

  if (card) {
    return (
      <Card>
        <CardHeader
          title={card.title}
          about={card.about}
          actions={
            <Button hint={buttonHint} variant="danger" onClick={() => setOpen(true)}>
              {buttonLabel}
            </Button>
          }
        />
        {dialog}
      </Card>
    )
  }

  return (
    <div className="self-end">
      <Button
        hint={buttonHint}
        variant="ghost"
        {...(buttonAriaLabel ? { "aria-label": buttonAriaLabel } : {})}
        className="hover:text-danger"
        onClick={() => setOpen(true)}
      >
        {buttonLabel}
      </Button>
      {dialog}
    </div>
  )
}
