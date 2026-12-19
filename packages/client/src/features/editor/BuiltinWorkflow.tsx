import { useState, type ReactNode } from "react"
import type { BuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { presetOrder } from "@dreamspan/shared/presetOrder.ts"
import { useNavigate } from "@tanstack/react-router"
import type { BuiltinWorkflowInfo } from "@dreamspan/shared/workflowApi.ts"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button, LinkButton } from "../../ui/Button.tsx"
import { CenterHeaderContent } from "../../ui/CenterHeader.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { WindowClose } from "../../ui/WindowClose.tsx"
import type { ChatSession } from "../chat/session.ts"
import { useWorkflowSelection, type WorkflowSelection } from "../pickers/workflowSelection.ts"
import { useTitle } from "../shell.tsx"
import { BoundScroll, Region, usePresetWorkspace } from "./PresetWorkspace.tsx"
import { WorkflowEditor } from "./WorkflowEditor.tsx"

export function LargeWorkflow({ refId, builtin = false }: { refId: string; builtin?: boolean }) {
  const workspace = usePresetWorkspace()
  if (!workspace) return null
  return (
    <LinkButton
      href={workspace.href(refId)}
      onOpen={() => workspace.open(refId)}
      hint="Open this workflow in a workbench tab."
    >
      <Icon name="expand" size={14} />
      {builtin ? "Large view" : "Large editor"}
    </LinkButton>
  )
}

export function DuplicateBuiltin({
  builtin,
  selection,
  select = true
}: {
  builtin: BuiltinWorkflowInfo
  selection: WorkflowSelection
  select?: boolean
}) {
  const navigate = useNavigate()
  const workspace = usePresetWorkspace()
  const [pending, setPending] = useState(false)
  async function duplicate() {
    setPending(true)
    try {
      const ref = await selection.duplicateBuiltin(builtin.id, select)
      if (!ref) return
      if (select && workspace) workspace.open(ref.id)
      else void navigate({ to: "/library/$refId", params: { refId: ref.id } })
    } finally {
      setPending(false)
    }
  }
  return (
    <Button
      pending={pending}
      disabled={selection.pending}
      variant="primary"
      hint={
        select
          ? "Create an editable Library copy and select it for story chats using this setting."
          : "Open an editable copy in the Library."
      }
      onClick={() => void duplicate()}
    >
      Duplicate &amp; customize
    </Button>
  )
}

export function BuiltinWorkflow({
  builtin,
  selection,
  session,
  select = true,
  layout
}: {
  builtin: BuiltinWorkflowInfo
  selection: WorkflowSelection
  session: ChatSession | null
  select?: boolean
  layout: "column" | "document"
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge>Read-only</Badge>
        <span className="text-sm font-medium">{builtin.label}</span>
      </div>
      <p className="text-sm text-muted">{builtin.description}</p>
      <div className="flex flex-wrap gap-2">
        <DuplicateBuiltin builtin={builtin} selection={selection} select={select} />
        {layout === "column" && <LargeWorkflow refId={builtin.ref} builtin />}
      </div>
      <WorkflowEditor readOnly doc={builtin.doc} refId={builtin.ref} layout={layout} session={session} />
    </div>
  )
}

export function BuiltinWorkflowPage({
  refId,
  session = null,
  onClose
}: {
  refId: string
  session?: ChatSession | null | undefined
  onClose?: (() => void) | undefined
}) {
  const selection = useWorkflowSelection(session)
  const builtin = selection.builtins.find((item) => item.ref === refId)
  return (
    <Inspector label="Workflow" title={builtin?.label ?? "Workflow"} onClose={onClose}>
      <ErrorAlert error={selection.error} />
      {builtin ? (
        <BuiltinWorkflow
          builtin={builtin}
          selection={selection}
          select={session !== null}
          session={session}
          layout="document"
        />
      ) : (
        <p role="status">{selection.loaded ? "Workflow unavailable" : "Opening workflow…"}</p>
      )}
    </Inspector>
  )
}

export function BuiltinPresetPage({
  builtin,
  onClose
}: {
  builtin: BuiltinPreset
  onClose?: (() => void) | undefined
}) {
  const action = useAction()
  const navigate = useNavigate()
  const workspace = usePresetWorkspace()
  const { prompts, order } = builtin.doc
  async function duplicate() {
    const result = await action.run((api) => api("DuplicateBuiltinPreset", { id: builtin.id }), ["library"])
    if (!result.ok) return
    if (workspace) workspace.open(result.value.id)
    else void navigate({ to: "/library/$refId", params: { refId: result.value.id } })
  }
  return (
    <Inspector label="Preset" title={builtin.label} onClose={onClose}>
      <div className="flex min-w-0 flex-col gap-3 text-sm [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>Read-only</Badge>
          <Button variant="primary" pending={action.pending} onClick={() => void duplicate()}>
            Duplicate &amp; customize
          </Button>
        </div>
        <ErrorAlert error={action.error} />
        <p className="text-muted">{builtin.description}</p>
        <ol className="flex flex-col gap-2">
          {presetOrder(prompts, order).map(({ identifier, enabled }) => {
            const prompt = prompts.find((p) => p.identifier === identifier)
            if (!prompt) return null
            return (
              <li key={identifier} className="rounded-lg border border-border bg-surface p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{prompt.name}</strong>
                  <Badge>{prompt.marker ? "Placeholder" : prompt.role}</Badge>
                  {!enabled && <Badge>Off</Badge>}
                </div>
                {!prompt.marker && prompt.content && <p className="mt-1 whitespace-pre-wrap">{prompt.content}</p>}
              </li>
            )
          })}
        </ol>
      </div>
    </Inspector>
  )
}

function Inspector({
  label,
  title,
  onClose,
  children
}: {
  label: string
  title: string
  onClose: (() => void) | undefined
  children: ReactNode
}) {
  useTitle(title)
  const body = (
    <>
      <CenterHeaderContent>
        <div className="flex w-full min-w-0 items-center justify-between gap-2">
          <h1 className="truncate font-semibold">{title}</h1>
          {onClose && <WindowClose onClick={onClose} />}
        </div>
      </CenterHeaderContent>
      {children}
    </>
  )
  return (
    <Region label={`${label} inspector`} className={onClose ? "flex min-h-0 flex-1 flex-col" : "contents"}>
      {onClose ? <BoundScroll>{body}</BoundScroll> : body}
    </Region>
  )
}
