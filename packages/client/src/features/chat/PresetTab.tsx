import { panelEditorActions } from "../editor/panelActions.tsx"
import { editorNotices } from "../editor/editorSlots.ts"
// The side panel's Prompt preset tab (DESIGN §6.2a; owner, 2026-11-01): the whole preset,
// editable in the column. The prompt order is the large editor's own document in its "column"
// layout, sharing the workspace's store, so an edit in either shows in the other. What's typed
// and switched is used by the next reply as it's made (live text, owner 2026-11-01), and Save
// with its message cuts a revision; moving, deleting or adding a prompt and attaching or taking
// off a lorebook wait behind the floating bar's Save and Revert (@dreamspan/shared/presetHeld.ts;
// owner 2026-11-02), a prompt's on/off switch excepted.
import type { RefId } from "@dreamspan/shared/library.ts"
import { useEffect, useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { SlotOutlet } from "../../slots.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { IconLink } from "../../ui/Tooltip.tsx"
import { useCaller } from "../editor/caller.ts"
import { RecoveredNotice, RestoredNotice } from "../editor/controls.tsx"
import { PresetEditor } from "../editor/PresetEditor.tsx"
import { PresetWorkspace, usePresetWorkspace } from "../editor/PresetWorkspace.tsx"
import { SearchNavigation, type SearchMatch } from "../editor/searchNavigation.ts"
import { RefName } from "../editor/RefDialogs.tsx"
import { HeldChangesBar } from "../editor/SaveRevert.tsx"
import { SaveRevision } from "../editor/SaveRevision.tsx"
import { type EditorStore, useEditorState, useLeaveGuard } from "../editor/store.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { Button, LinkButton } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { PresetTabPicker } from "../pickers/PanelPickers.tsx"
import { SlotTabs } from "../pickers/SlotTabs.tsx"
import { usePresetSlots, useActiveSlot } from "../pickers/workflowSelection.ts"
import type { ChatSession } from "./session.ts"

function PresetColumn({ store }: { store: EditorStore }) {
  const workspace = usePresetWorkspace()
  const call = useCaller()
  const state = useEditorState(store)
  const [searchMatch, setSearchMatch] = useState<SearchMatch | null>(null)
  useEffect(() => {
    void store.load()
  }, [store])
  useLeaveGuard(store)
  if (state.loadError) return <ErrorAlert error={state.loadError} />
  if (!state.snapshot) return <p role="status">Loading preset…</p>
  return (
    <SearchNavigation value={searchMatch}>
      <div className="flex min-h-full flex-col gap-3">
        <div
          data-editor-header
          className="relative flex items-start justify-between gap-2 [&_[data-save-state]]:static [&_[data-save-state]>[data-layout-overlay]]:max-w-full"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 font-medium">
              <RefName store={store}>
                <span data-layout-name className="block min-w-0 truncate">
                  {state.snapshot.ref.label}
                </span>
              </RefName>
            </span>
            <Badge>preset</Badge>
          </div>
          {/* One row of buttons, one gap between them. */}
          <div className="flex shrink-0 items-center gap-1">
            <SaveRevision store={store} />
            {workspace && (
              <IconLink
                label="Open the preset in the large editor"
                hint="Opens this preset in the large editor"
                icon="expand"
                href={workspace.href(store.refId)}
                onOpen={() => workspace.open(store.refId)}
              />
            )}
          </div>
        </div>
        {state.saveError && (
          <ErrorAlert
            error={{ ...state.saveError, message: `A change couldn't be kept: ${state.saveError.message}` }}
          />
        )}
        <RestoredNotice count={state.restored} />
        <RecoveredNotice store={store} />
        <SlotOutlet slot={editorNotices} props={{ store }} />
        <PresetEditor
          store={store}
          call={call}
          context={workspace?.context}
          layout="column"
          toolbarEnd={<SlotOutlet slot={panelEditorActions} props={{ store }} />}
          onSearchReveal={setSearchMatch}
        />
        <HeldChangesBar store={store} floating />
      </div>
    </SearchNavigation>
  )
}

export function PresetTab({ session }: { session: ChatSession | null }) {
  const workspace = usePresetWorkspace()
  const { slots, selection: forSlot, labelFor, builtins, duplicate, pending, workflow } = usePresetSlots(session)
  const tabs = useActiveSlot(slots, workflow.scope)
  const { active } = tabs
  const selection = forSlot(active)
  const ref = active.preset.ref
  const builtin = builtins.find((b) => b.ref === ref)
  if (workflow.loading) return <p role="status">Loading preset…</p>
  return (
    <>
      <div className="flex flex-col gap-3">
        <SlotTabs {...tabs} />
        <PresetTabPicker key={workflow.scope + active.scopeKey} selection={selection} />
      </div>
      <ErrorAlert error={selection.error} />
      {selection.label === null ? (
        <p role="status">Loading preset…</p>
      ) : active.isFollowingMain || isBuiltinRef(ref) ? (
        <section className="flex flex-col items-start gap-3 text-sm">
          {active.isFollowingMain ? (
            <div className="w-full rounded-md border border-border bg-surface-raised p-3">
              <p className="font-medium">Following Main: {labelFor(ref)}</p>
              <p className="text-muted">Choose another preset above or make a separate copy for {active.slot.label}.</p>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 font-medium">
                {labelFor(ref)}
                <Badge>Read-only</Badge>
              </div>
              <p className="text-muted">{builtin?.description}</p>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" pending={pending} onClick={() => void duplicate(active)}>
              {active.isFollowingMain ? "Duplicate Main" : "Duplicate & customize"}
            </Button>
            {!active.isFollowingMain && isBuiltinRef(ref) && workspace && (
              <LinkButton
                href={workspace.href(ref)}
                onOpen={() => workspace.open(ref)}
                hint="Open this preset in a workbench tab."
              >
                <Icon name="expand" size={14} />
                Large view
              </LinkButton>
            )}
          </div>
          {builtin && (
            <div className="w-full divide-y divide-border">
              {builtin.doc.order.map((entry) => {
                const prompt = builtin.doc.prompts.find((p) => p.identifier === entry.identifier)
                return (
                  <details key={entry.identifier} className="py-2">
                    <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-focus">
                      {prompt?.name || entry.identifier}
                      {!entry.enabled && <span className="text-muted"> · Off</span>}
                    </summary>
                    <p className="mt-1 whitespace-pre-wrap text-xs text-muted [overflow-wrap:anywhere]">
                      {prompt?.content || (prompt?.marker ? "Filled when the request is assembled." : "Empty prompt")}
                    </p>
                  </details>
                )
              })}
            </div>
          )}
        </section>
      ) : (
        workspace && <PresetColumn key={ref} store={workspace.store(ref as RefId)} />
      )}
    </>
  )
}

export function PendingPresetTab() {
  const body = <PresetTab session={null} />
  return usePresetWorkspace() ? body : <PresetWorkspace>{body}</PresetWorkspace>
}
