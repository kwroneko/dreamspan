import { Fragment, useState, type ReactNode } from "react"
import type { BuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { presetOrder } from "@dreamspan/shared/presetOrder.ts"
import { Link, useNavigate, useSearch } from "@tanstack/react-router"
import type { BuiltinWorkflowInfo } from "@dreamspan/shared/workflowApi.ts"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button, LinkButton } from "../../ui/Button.tsx"
import { CenterHeaderContent, compactHeaderControls } from "../../ui/CenterHeader.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { WindowClose } from "../../ui/WindowClose.tsx"
import type { ChatSession } from "../chat/session.ts"
import { useWorkflowSelection, type WorkflowSelection } from "../pickers/workflowSelection.ts"
import { useTitle } from "../shell.tsx"
import { DocumentSwitcher } from "./DocumentSwitcher.tsx"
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
  select = true,
  onDuplicated
}: {
  builtin: BuiltinWorkflowInfo
  selection: WorkflowSelection
  select?: boolean
  onDuplicated?: (refId: RefId) => void
}) {
  const navigate = useNavigate()
  const workspace = usePresetWorkspace()
  const [pending, setPending] = useState(false)
  async function duplicate() {
    setPending(true)
    try {
      const ref = await selection.duplicateBuiltin(builtin.id, select)
      if (!ref) return
      if (onDuplicated) onDuplicated(ref.id)
      else if (select && workspace) workspace.open(ref.id)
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

function useOpenInEditor() {
  const search = useSearch({ strict: false }) as Record<string, unknown>
  const navigate = useNavigate()
  return (refId: RefId) => {
    const chat = typeof search.chat === "string" ? { chat: search.chat } : {}
    const chatFork = typeof search.chatFork === "string" ? { chatFork: search.chatFork } : {}
    const chatTab = typeof search.chatTab === "string" ? { chatTab: search.chatTab } : {}
    void navigate({
      to: "/library/$refId",
      params: { refId },
      search: { ...chat, ...chatFork, ...chatTab }
    })
  }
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
  const openInEditor = useOpenInEditor()
  const builtin = selection.builtins.find((item) => item.ref === refId)
  return (
    <BuiltinEditor
      kind="workflow"
      refId={refId}
      title={builtin?.label ?? "Workflow"}
      description={builtin?.description}
      subtitle="Built-in workflow · read-only. Duplicate to customize it."
      toolbar={
        builtin && (
          <DuplicateBuiltin
            builtin={builtin}
            selection={selection}
            select={session !== null && selection.value === builtin.ref}
            onDuplicated={openInEditor}
          />
        )
      }
      onClose={onClose}
    >
      <ErrorAlert error={selection.error} />
      {builtin ? (
        <WorkflowEditor readOnly doc={builtin.doc} refId={builtin.ref} layout="document" session={session} />
      ) : (
        <p role="status">{selection.loaded ? "Workflow unavailable" : "Opening workflow…"}</p>
      )}
    </BuiltinEditor>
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
  const openInEditor = useOpenInEditor()
  const { prompts, order } = builtin.doc
  async function duplicate() {
    const result = await action.run((api) => api("DuplicateBuiltinPreset", { id: builtin.id }), ["library"])
    if (!result.ok) return
    openInEditor(result.value.id)
  }
  return (
    <BuiltinEditor
      kind="preset"
      refId={builtin.ref}
      title={builtin.label}
      description={builtin.description}
      subtitle="Built-in prompt preset · read-only. Duplicate to customize it."
      toolbar={
        <Button variant="primary" pending={action.pending} onClick={() => void duplicate()}>
          Duplicate &amp; customize
        </Button>
      }
      onClose={onClose}
    >
      <ErrorAlert error={action.error} />
      <ol className="flex flex-col gap-2 text-sm [overflow-wrap:anywhere]">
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
    </BuiltinEditor>
  )
}

function BuiltinEditor({
  kind,
  refId,
  title,
  description,
  subtitle,
  toolbar,
  onClose,
  children
}: {
  kind: "workflow" | "preset"
  refId: string
  title: string
  description?: string | undefined
  subtitle: string
  toolbar?: ReactNode
  onClose: (() => void) | undefined
  children: ReactNode
}) {
  useTitle(title)
  const Scroll = onClose ? BoundScroll : Fragment
  const region = kind === "workflow" ? "Workflow editor" : "Preset editor"
  return (
    <Region label={region} className={onClose ? "flex min-h-0 flex-1 flex-col" : "contents"}>
      <Scroll>
        <div className="flex flex-col gap-6">
          <header className="flex flex-col gap-1">
            {onClose ? null : (
              <Tooltip label="Returns to the library.">
                <Link to="/library" className="text-sm text-muted underline-offset-4 hover:text-text hover:underline">
                  ← Library
                </Link>
              </Tooltip>
            )}
            <CenterHeaderContent>
              <div
                data-editor-header
                className={`flex w-full min-w-0 items-center justify-between gap-2 ${compactHeaderControls}`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <h1 aria-label={title} className="min-w-24 flex-1 text-base font-semibold">
                    <DocumentSwitcher refId={refId} label={title} kind={kind} />
                  </h1>
                  <Badge>{kind}</Badge>
                  <Badge>Built-in</Badge>
                </div>
                {onClose && (
                  <div className="flex shrink-0 items-center gap-1">
                    <WindowClose onClick={onClose} />
                  </div>
                )}
              </div>
            </CenterHeaderContent>
            {description && <p className="text-muted [overflow-wrap:anywhere]">{description}</p>}
            <p className="text-sm text-muted">{subtitle}</p>
          </header>
          {toolbar && (
            <div
              data-layout-overlay="Sticky editor toolbar covers scrolled document content"
              className="sticky top-[calc(var(--scroll-pad,0px)*-1)] z-10 flex flex-wrap items-center gap-2 border-b border-border bg-canvas/95 py-2 backdrop-blur"
            >
              {toolbar}
            </div>
          )}
          {children}
        </div>
      </Scroll>
    </Region>
  )
}
