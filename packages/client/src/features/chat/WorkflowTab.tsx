import { useEffect } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { BuiltinWorkflow, LargeWorkflow } from "../editor/BuiltinWorkflow.tsx"
import { RecoveredNotice, RestoredNotice } from "../editor/controls.tsx"
import { PresetWorkspace, usePresetWorkspace } from "../editor/PresetWorkspace.tsx"
import { RefName } from "../editor/RefDialogs.tsx"
import { SaveRevision } from "../editor/SaveRevision.tsx"
import { type EditorStore, useEditorState, useLeaveGuard } from "../editor/store.ts"
import { WorkflowEditor } from "../editor/WorkflowEditor.tsx"
import { BackgroundTriggersStrip, WorkflowTabPicker } from "../pickers/WorkflowPicker.tsx"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"
import type { ChatSession } from "./session.ts"

function WorkflowColumn({ store, session }: { store: EditorStore; session: ChatSession | null }) {
  const state = useEditorState(store)
  useEffect(() => {
    if (!store.snapshot) void store.load()
  }, [store])
  useLeaveGuard(store)
  if (state.loadError) return <ErrorAlert error={state.loadError} />
  if (!state.snapshot) return <p role="status">Opening workflow…</p>
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div data-editor-header className="relative flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 font-medium">
          <RefName store={store}>
            <span className="block truncate">{state.snapshot.ref.label}</span>
          </RefName>
        </div>
        <SaveRevision store={store} />
      </div>
      <div>
        <LargeWorkflow refId={store.refId} />
      </div>
      <ErrorAlert error={state.saveError} />
      <RestoredNotice count={state.restored} />
      <RecoveredNotice store={store} />
      <WorkflowEditor store={store} session={session} layout="column" />
    </div>
  )
}

export function WorkflowTab({ session }: { session: ChatSession | null }) {
  const workspace = usePresetWorkspace()
  const selection = useWorkflowSelection(session)
  return (
    <>
      <WorkflowTabPicker selection={selection} />
      <ErrorAlert error={selection.error} />
      <BackgroundTriggersStrip selection={selection} surface="panel" />
      {selection.loading ? (
        <p role="status" className="text-sm text-muted">
          Loading workflow…
        </p>
      ) : selection.builtin ? (
        <BuiltinWorkflow
          key={selection.value}
          builtin={selection.builtin}
          selection={selection}
          layout="column"
          session={session}
        />
      ) : selection.current && workspace ? (
        <WorkflowColumn key={selection.value} store={workspace.store(selection.current.id)} session={session} />
      ) : (
        <p role="status">{selection.loaded ? "Choose a workflow above." : "Loading workflows…"}</p>
      )}
    </>
  )
}
export function PendingWorkflowTab() {
  const body = <WorkflowTab session={null} />
  return usePresetWorkspace() ? body : <PresetWorkspace>{body}</PresetWorkspace>
}
