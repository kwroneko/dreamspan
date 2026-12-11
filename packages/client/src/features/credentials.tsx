import { useOpenPlace } from "./editor/durable.tsx"
import { useUserDraft, UserDraftStatus } from "./editor/userDraft.tsx"
// Saved keys (ARCHITECTURE §3.12). A key goes in and never comes out; only its last four characters show.
import type { Credential } from "@dreamspan/shared/providers.ts"
import { type FormEvent, useState } from "react"
import { AsyncView, ErrorAlert, useAction } from "../actions.tsx"
import { routes } from "../routes.tsx"
import { Button } from "../ui/Button.tsx"
import { ConfirmDialog, Dialog, DialogActions } from "../ui/Dialog.tsx"
import { Field, formText, Input, SecretInput } from "../ui/Field.tsx"
import { Card, CardHeader, EmptyState } from "../ui/Surface.tsx"
import { providerSetupAtom } from "./connections/data.ts"
import { useTitle } from "./shell.tsx"

const keyLabel = (credential: Credential) =>
  credential.keyHint ? `Key ending in ${credential.keyHint}` : "A short key (no hint shown)"

function ReplaceKeyDialog({
  credential,
  onOpenChange
}: {
  credential: Credential
  onOpenChange: (open: boolean) => void
}) {
  const action = useAction()
  const [keyEmpty, setKeyEmpty] = useState(true)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const apiKey = formText(event.currentTarget, "apiKey")
    const result = await action.run(
      (client) =>
        client("ReplaceCredentialKey", {
          credentialId: credential.id,
          apiKey
        }),
      ["credentials", "connections"]
    )
    if (result.ok) onOpenChange(false)
  }

  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title={`Replace the key of “${credential.name}”`}
      description="Every connection using this key will use the replacement."
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="New key" about="It's never shown again.">
          <SecretInput name="apiKey" onEmptyChange={setKeyEmpty} />
        </Field>
        <ErrorAlert error={action.error} title="The key wasn't replaced" />
        <DialogActions>
          <Button hint="Closes this dialog without applying changes." onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            hint="Replaces the saved API key."
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={keyEmpty}
          >
            Replace key
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}

function CreateCredentialDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const action = useAction()
  const durable = useUserDraft("credential:new", "Name", "")
  const { text: name, setText: setName } = durable
  const [keyEmpty, setKeyEmpty] = useState(true)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const apiKey = formText(event.currentTarget, "apiKey")
    await durable
      .commit(name, async () => {
        const result = await action.run(
          (client) => client("CreateCredential", { name: name.trim(), apiKey }),
          ["credentials"]
        )
        return result.ok
      })
      .then((ok) => {
        if (ok) onOpenChange(false)
      })
  }
  return (
    <Dialog open onOpenChange={onOpenChange} title="Save a key">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <UserDraftStatus draft={durable} />
        <Field label="Name">
          <Input value={name} onValueChange={setName} autoComplete="off" />
        </Field>
        <Field label="Key" about="It's never shown again.">
          <SecretInput name="apiKey" onEmptyChange={setKeyEmpty} />
        </Field>
        <ErrorAlert error={action.error} title="The key wasn't saved" />
        <DialogActions>
          <Button hint="Closes this dialog without applying changes." onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            hint="Saves the API key."
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={name.trim() === "" || keyEmpty}
          >
            Save key
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}

function RenameDialog({ credential, onOpenChange }: { credential: Credential; onOpenChange: (open: boolean) => void }) {
  const action = useAction()
  const durable = useUserDraft(`credential:${credential.id}`, "Name", credential.name)
  const { text: name, setText: setName } = durable
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    await durable
      .commit(name, async () => {
        const result = await action.run(
          (client) => client("RenameCredential", { credentialId: credential.id, name: name.trim() }),
          ["credentials", "connections"]
        )
        return result.ok
      })
      .then((ok) => {
        if (ok) onOpenChange(false)
      })
  }
  return (
    <Dialog open onOpenChange={onOpenChange} title="Rename the key">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <UserDraftStatus draft={durable} />
        <Field label="Name">
          <Input value={name} onValueChange={setName} autoComplete="off" />
        </Field>
        <ErrorAlert error={action.error} />
        <DialogActions>
          <Button hint="Closes this dialog without applying changes." onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            hint="Saves the credential’s new name."
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={name.trim() === ""}
          >
            Rename
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}

type Open = { readonly dialog: "replace" | "delete"; readonly credential: Credential } | null

/** Rename, and its dialog: a URL place (editor/durable.tsx), so a reload opens it again with the name as typed. */
function RenameKey({ credential }: { credential: Credential }) {
  const [open, setOpen] = useOpenPlace(`rename-key:${credential.id}`)
  return (
    <>
      <Button hint="Opens the credential’s name editor." variant="ghost" onClick={() => setOpen(true)}>
        Rename
      </Button>
      {open && <RenameDialog credential={credential} onOpenChange={setOpen} />}
    </>
  )
}

function CredentialList({ credentials }: { credentials: ReadonlyArray<Credential> }) {
  const remove = useAction()
  const [open, setOpen] = useState<Open>(null)
  const close = (isOpen: boolean) => {
    if (!isOpen) setOpen(null)
  }
  if (credentials.length === 0) {
    return (
      <EmptyState title="No saved keys">
        <p>Keys typed into a connection are saved here too, under the connection's name.</p>
      </EmptyState>
    )
  }
  return (
    <>
      <ul className="flex flex-col divide-y divide-border">
        {credentials.map((credential) => (
          <li key={credential.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 flex-col gap-1">
                <p className="font-medium [overflow-wrap:anywhere]">{credential.name}</p>
                <p className="text-sm text-muted">
                  {keyLabel(credential)} · used by {credential.usedBy} connection{credential.usedBy === 1 ? "" : "s"}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <RenameKey credential={credential} />
                <Button
                  variant="ghost"
                  hint="A new key in its place for every connection using it."
                  onClick={() => setOpen({ dialog: "replace", credential })}
                >
                  Replace key
                </Button>
                <Button
                  variant="ghost"
                  hint="Deletes the key, after you confirm. Connections using it are left without one."
                  onClick={() => setOpen({ dialog: "delete", credential })}
                >
                  Delete
                </Button>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {open?.dialog === "replace" && <ReplaceKeyDialog credential={open.credential} onOpenChange={close} />}
      {open?.dialog === "delete" && (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={`Delete “${open.credential.name}”?`}
          description={
            open.credential.usedBy > 0
              ? `${open.credential.usedBy} connection${open.credential.usedBy === 1 ? " uses" : "s use"} it, and will be left without a key.`
              : "No connection uses it."
          }
          confirmLabel="Delete key"
          pending={remove.pending}
          onConfirm={async () => {
            const result = await remove.run(
              (client) => client("DeleteCredential", { credentialId: open.credential.id }),
              ["credentials", "connections"]
            )
            if (result.ok) setOpen(null)
          }}
        >
          <ErrorAlert error={remove.error} />
        </ConfirmDialog>
      )}
    </>
  )
}

function CredentialsPage() {
  useTitle("Keys")
  const [creating, setCreating] = useOpenPlace("save-key")
  return (
    <Card>
      <CardHeader
        center
        title="Saved keys"
        about="Store an API key once and reuse it across any connection. Keys are never shown again."
        actions={
          <Button
            variant="primary"
            hint="Saves a key once, for any number of connections to use."
            onClick={() => setCreating(true)}
          >
            Save a key
          </Button>
        }
      />
      <AsyncView atom={providerSetupAtom} loading="Loading keys…">
        {({ credentials }) => <CredentialList credentials={credentials} />}
      </AsyncView>
      {creating && <CreateCredentialDialog onOpenChange={setCreating} />}
    </Card>
  )
}

export const register = () => {
  routes.register({
    id: "settings.credentials",
    parent: "settings",
    path: "keys",
    component: CredentialsPage,
    nav: { label: "Keys", order: 20, description: "Your saved API keys, reusable across connections." }
  })
}
