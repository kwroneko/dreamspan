import { useState } from "react"
import type { EditorStore } from "../editor/store.ts"
import { Link, useNavigate } from "@tanstack/react-router"
import type { LibraryRef } from "@dreamspan/shared/library.ts"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button, buttonClass } from "../../ui/Button.tsx"
import { MenuItem } from "../../ui/Menu.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { useDeletedToast } from "../bin/deleted.ts"
import { requestExport } from "../cardExport/exportRequests.ts"
import { DuplicateBuiltin } from "../editor/BuiltinWorkflow.tsx"
import { flushOpenEditors } from "../editor/openEditors.ts"
import { fold } from "../pickers/presetList.ts"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"

export function BuiltinWorkflows({ query }: { query: string }) {
  const selection = useWorkflowSelection(null)
  const list = selection.builtins.filter((item) => fold(item.label + " " + item.description).includes(fold(query)))
  return (
    <section className="mt-2 flex flex-col gap-2">
      <h2 className="font-semibold">Built-in workflows</h2>
      <ErrorAlert error={selection.error} />
      {list.map((item) => (
        <div key={item.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-3">
          <div className="min-w-0 flex-1 basis-64">
            <h3 className="text-sm font-medium">{item.label}</h3>
            <p className="text-sm text-muted">{item.description}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              className={buttonClass()}
              to="/library/$refId"
              params={{ refId: item.ref }}
              aria-label={`Inspect ${item.label}`}
            >
              Inspect
            </Link>
            <DuplicateBuiltin builtin={item} selection={selection} select={false} />
          </div>
        </div>
      ))}
      {!list.length && (
        <p className="text-sm text-muted">{selection.loaded ? "No matching built-ins." : "Loading built-ins…"}</p>
      )}
    </section>
  )
}

export function DuplicateWorkflowItem({ entry }: { entry: LibraryRef }) {
  const action = useAction()
  const navigate = useNavigate()
  async function duplicate() {
    const result = await action.run(
      (api) => api("ForkVariant", { refId: entry.id, label: entry.label, subtitle: "Copy", moveDrafts: false }),
      ["library"]
    )
    if (result.ok) void navigate({ to: "/library/$refId", params: { refId: result.value.id } })
    else showToast({ title: "Couldn’t duplicate workflow", description: result.error.message })
  }
  return (
    <MenuItem
      disabled={action.pending}
      description="Open a separate copy of the saved workflow as a Library variant."
      onClick={() => void duplicate()}
    >
      Duplicate
    </MenuItem>
  )
}

export function WorkflowActions({
  entry,
  store,
  onClose,
  menu = false
}: {
  entry: LibraryRef
  store?: EditorStore
  onClose?: (() => void) | undefined
  menu?: boolean
}) {
  const action = useAction()
  const deleted = useDeletedToast()
  const navigate = useNavigate()
  const archived = entry.archivedAt != null
  const [busy, setBusy] = useState(false)
  async function toggleArchive() {
    if (!store || busy) return
    setBusy(true)
    try {
      await store.flush()
      if (store.saveError) {
        showToast({ title: "Couldn’t save workflow drafts", description: store.saveError.message })
        return
      }
      const result = await action.run(
        (api) => api("SetRefArchived", { refId: entry.id, archived: !archived }),
        ["library"]
      )
      if (result.ok) await store.refresh()
      else showToast({ title: "Couldn’t update workflow", description: result.error.message })
    } catch {
      showToast({ title: "Couldn’t update workflow" })
    } finally {
      setBusy(false)
    }
  }
  async function remove() {
    if (busy) return
    setBusy(true)
    try {
      await flushOpenEditors().catch(() => undefined)
      const result = await action.run(
        (api) => api("DeleteWorkflow", { refId: entry.id }),
        ["library", "bin", "settings"]
      )
      if (result.ok) {
        deleted(result.value)
        if (!menu) {
          if (onClose) onClose()
          else void navigate({ to: "/library", search: { kind: "workflow" } })
        }
      } else showToast({ title: "Couldn’t delete workflow", description: result.error.message })
    } finally {
      setBusy(false)
    }
  }
  const hint = "Move this workflow to the bin. You can restore it later."
  if (menu)
    return (
      <MenuItem icon="trash" tone="danger" description={hint} disabled={busy} onClick={() => void remove()}>
        Delete
      </MenuItem>
    )
  return (
    <>
      <Button
        hint="Download this workflow as a JSON file."
        onClick={() =>
          requestExport({
            refId: entry.id,
            label: entry.label,
            format: "dreamspan-workflow",
            formatLabel: "Workflow JSON"
          })
        }
      >
        Export JSON
      </Button>
      <Button
        disabled={busy}
        hint={archived ? "Show this workflow in the active Library again." : "Move this workflow to the archived list."}
        onClick={() => void toggleArchive()}
      >
        {archived ? "Unarchive" : "Archive"}
      </Button>
      <Button variant="ghost" className="text-danger" disabled={busy} hint={hint} onClick={() => void remove()}>
        Delete
      </Button>
    </>
  )
}
