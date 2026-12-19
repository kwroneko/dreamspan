import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { DEFAULT_WORKFLOW_REF } from "@dreamspan/shared/builtins/workflows.ts"
import { SLOT_SAME } from "@dreamspan/shared/workflowResolution.ts"
import { Button } from "../../ui/Button.tsx"
import type { EditedWorkflowSelection, WorkflowSelection } from "./workflowSelection.ts"
import { ChatLock } from "./PickerParts.tsx"
// The prompt preset picker (the owner, 2026-11-01): the composer's preset chip and the Prompt
// preset tab open this same list. A filter; Name, Modified, Used or Archived; each preset with
// when it was edited under its name; an archive button on each row (un-archive in Archived)
// that neither chooses it nor closes the list; and New preset at the end. The body is the
// registered `preset.picker` entry, so a plugin can replace it.
import { BUILTIN_PRESET_LABEL } from "@dreamspan/shared/generation.ts"
import type { LibraryRef } from "@dreamspan/shared/library.ts"
import { useNavigate } from "@tanstack/react-router"
import { type ReactNode, useId, useRef, useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { SlotOutlet, defineSlot } from "../../slots.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"
import { usePresetWorkspace } from "../editor/PresetWorkspace.tsx"
import { useOpenPlace } from "../editor/durable.tsx"
import { NEW_PRESET_HINT, NewPresetDialog, newPresetName } from "../editor/NewPreset.tsx"
import {
  type PickerBodyProps,
  type PickerItem,
  type PickerListNavigation,
  PickerFooterButton,
  PickerList,
  PickerPopover,
  PickerSearch
} from "./PickerParts.tsx"
import {
  PRESET_VIEWS,
  type PresetView,
  fold,
  isArchived,
  presetDetail,
  presetTimes,
  presetsInView
} from "./presetList.ts"
import { BUILTIN, type PresetSelection } from "./presetSelection.ts"

export interface PresetPickerProps extends PickerBodyProps {
  readonly selection: PresetSelection
  /** "New preset…": the host closes the list and opens the dialog, which outlives it. */
  readonly onNew: () => void
}

/** The registered preset picker body (`preset.picker`); a plugin may replace or add to it. */
export const presetPickers = defineSlot<PresetPickerProps>("preset.picker")

const lines = (items: ReadonlyArray<string>): ReactNode => (
  <span className="flex flex-col">
    {items.map((line) => (
      <span key={line}>{line}</span>
    ))}
  </span>
)

export function PresetPicker(props: PresetPickerProps) {
  return <LibraryPicker {...props} />
}

export function LibraryPicker({
  selection,
  focusRef,
  focus,
  onChosen,
  onNew,
  workflow = false
}: PickerBodyProps & {
  selection: PresetSelection | WorkflowSelection | EditedWorkflowSelection
  onNew: () => void
  workflow?: boolean
}) {
  const noun = workflow ? "workflow" : "preset"
  const title = workflow ? "Workflow" : "Prompt preset"
  const usage = "usage" in selection ? selection.usage : undefined
  const { prefs, change } = useViewPrefs()
  const [archivedView, setArchivedView] = useState(false)
  const view: PresetView = archivedView ? "archived" : prefs.presetSort
  const [query, setQuery] = useState("")
  const search = useRef<HTMLInputElement>(null)
  const navigation = useRef<PickerListNavigation>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [last, setLast] = useState<{ ref: LibraryRef; archived: boolean } | null>(null)
  const listId = useId()
  const { live, archived, value, current } = selection
  const shown = presetsInView(view, query, live, archived)
  const q = query.trim()

  // The preset in use stays shown though archived: marked so, at the top of the other views.
  // From the click on, not from when the lists are read again: the row doesn't wait to move.
  const [holding, setHolding] = useState<LibraryRef | null>(null)
  const confirmed = current !== null && isArchived(current)
  if (holding !== null && (confirmed || current?.id !== holding.id)) setHolding(null)
  const held = holding !== null && current?.id === holding.id ? holding : null
  const pinned = view !== "archived" ? (confirmed ? current : held) : null

  const archive = async (ref: LibraryRef, next: boolean) => {
    setPending(ref.id)
    if (next && ref.id === value) setHolding({ ...ref, archivedAt: ref.archivedAt ?? ref.updatedAt ?? 0 })
    const saved = await selection.setArchived(ref, next)
    setPending(null)
    if (!saved) setHolding(null)
    if (saved) setLast({ ref: saved, archived: next })
  }
  const defaultWorkflow = workflow && "defaultWorkflow" in selection ? selection.defaultWorkflow : null
  const row = (ref: LibraryRef): PickerItem => {
    const inUse = ref.id === value
    const archivedRow = isArchived(ref)
    const isDefaultForNew = defaultWorkflow === ref.id
    const badges: ReactNode[] = []
    if (archivedRow && view !== "archived")
      badges.push(
        <Badge key="archived" tone="warning">
          Archived
        </Badge>
      )
    if (isDefaultForNew)
      badges.push(
        <Badge key="default" tone="accent">
          Default
        </Badge>
      )
    return {
      value: ref.id,
      label: ref.label,
      detail: presetDetail(ref, view),
      ...(badges.length === 1
        ? { badge: badges[0] }
        : badges.length > 1
          ? { badge: <span className="inline-flex items-center gap-1">{badges}</span> }
          : {}),
      tooltip: lines([
        usage === "edit"
          ? inUse
            ? "Shown in this editor"
            : `Opens this ${noun} in this editor`
          : usage === "summary"
            ? inUse
              ? "In use for summaries"
              : "Use this preset for summaries"
            : workflow
              ? inUse
                ? "In use in this chat"
                : "Use this workflow in this chat (other chats keep theirs)"
              : "overrideNotice" in selection && selection.overrideNotice
                ? selection.overrideNotice
                : inUse
                  ? `In use for the next reply in ${selection.lock?.locked ? "this chat only" : "every chat"}`
                  : `Use this ${noun} for the next reply in ${selection.lock?.locked ? "this chat only" : "every chat"}`,
        ...(isDefaultForNew ? ["New story chats start with this workflow."] : []),
        ...presetTimes(ref)
      ]),
      action: archivedRow
        ? {
            label: `Unarchive ${ref.label}`,
            hint: "Unarchive: show it in these lists again",
            icon: "unarchive",
            pending: pending === ref.id,
            onClick: () => void archive(ref, false)
          }
        : {
            label: `Archive ${ref.label}`,
            hint: "Archive: hide it from these lists; nothing is deleted",
            icon: "archive",
            pending: pending === ref.id,
            onClick: () => void archive(ref, true)
          }
    }
  }
  const builtins = selection.builtins ?? [
    { ref: BUILTIN, label: BUILTIN_PRESET_LABEL, description: "Built-in default preset" }
  ]
  const qFold = fold(q)
  const matches = (label: string, description = "") =>
    qFold === "" || fold(label).includes(qFold) || (description !== "" && fold(description).includes(qFold))
  const items: PickerItem[] = []
  const showBuiltins = view !== "archived" && (usage === undefined || workflow || isBuiltinRef(value))
  if (showBuiltins) {
    if (usage === undefined && "secondary" in selection && selection.secondary && matches("Same as Main"))
      items.push({ value: SLOT_SAME, label: "Same as Main", tooltip: "Follow the Main prompt preset." })
    let firstBuiltin = true
    for (const entry of builtins.filter((b) => matches(b.label, workflow ? b.description : ""))) {
      const inUse = entry.ref === value
      const isDefaultForNew = defaultWorkflow === entry.ref
      items.push({
        value: entry.ref,
        label: entry.label,
        ...(workflow && firstBuiltin ? { section: "Built-in" } : {}),
        detail: workflow ? entry.description : "Built in",
        badge: workflow ? (
          isDefaultForNew ? (
            <span className="inline-flex items-center gap-1">
              <Badge>Built-in</Badge>
              <Badge tone="accent">Default</Badge>
            </span>
          ) : (
            <Badge>Built-in</Badge>
          )
        ) : null,
        tooltip: lines(
          usage === "edit"
            ? [inUse ? "Shown in this editor" : `Opens this built-in ${noun} in this editor`, entry.description]
            : [
                entry.description,
                ...(workflow
                  ? [
                      inUse ? "In use in this chat." : "Use this workflow in this chat (other chats keep theirs).",
                      ...(isDefaultForNew ? ["New story chats start with this workflow."] : []),
                      "Built-in workflows are read-only, but can be duplicated to customize them."
                    ]
                  : ["Duplicate to customize this built-in " + noun + "."])
              ]
        )
      })
      firstBuiltin = false
    }
  }
  const refs = [...(pinned ? [pinned] : []), ...shown.filter((r) => r.id !== pinned?.id)]
  items.push(...refs.map((ref, i) => ({ ...row(ref), ...(workflow && i === 0 ? { section: "Your workflows" } : {}) })))
  const archivedCount = new Set([...archived, ...live].filter(isArchived).map((ref) => ref.id)).size
  return (
    <>
      <ChatLock lock={selection.lock} kind={noun} />
      {workflow && usage === undefined && "setDefaultForNewChats" in selection && (
        <div className="mx-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-raised/60 px-2.5 py-1.5 text-xs">
          <span className="min-w-0 truncate text-muted">
            New chats: <span className="font-medium text-text">{selection.defaultWorkflowLabel}</span>
          </span>
          {value !== selection.defaultWorkflow ? (
            <Button
              size="chip"
              variant="ghost"
              disabled={selection.pending}
              hint={`New story chats will start with “${selection.label ?? "this workflow"}”. Existing chats keep theirs.`}
              onClick={() => void selection.setDefaultForNewChats(value)}
            >
              Set as default for new chats
            </Button>
          ) : value !== DEFAULT_WORKFLOW_REF ? (
            <Button
              size="chip"
              variant="ghost"
              disabled={selection.pending}
              hint="New story chats will start with Plain chat again. Existing chats keep theirs."
              onClick={() => void selection.setDefaultForNewChats(DEFAULT_WORKFLOW_REF)}
            >
              Reset to Plain
            </Button>
          ) : null}
        </div>
      )}
      {"overrideNotice" in selection && selection.overrideNotice && (
        <p className="px-2 text-xs text-muted">{selection.overrideNotice}</p>
      )}
      <PickerSearch
        label={workflow ? "Find a workflow" : "Find a prompt preset"}
        placeholder="Find by name"
        value={query}
        onChange={setQuery}
        inputRef={focus === "search" ? focusRef : search}
        controls={listId}
        navigate={(key) => navigation.current?.searchKey(key)}
      />
      <Segmented<PresetView>
        label={`Show ${noun}s`}
        value={view}
        onValueChange={(next) => {
          setArchivedView(next === "archived")
          if (next !== "archived" && next !== prefs.presetSort) void change({ presetSort: next })
        }}
        options={PRESET_VIEWS.map((option) => ({
          value: option.value,
          description: option.description.replace("presets", noun + "s"),
          label: option.value === "archived" && archivedCount > 0 ? `${option.label} · ${archivedCount}` : option.label
        }))}
      />
      {workflow && view !== "archived" && (
        <p className="shrink-0 px-2 text-xs text-muted">
          Built-in workflows are read-only, but can be duplicated to customize them.
        </p>
      )}
      <PickerList
        ref={navigation}
        id={listId}
        title={title}
        items={items}
        value={value}
        onChoose={(next) => {
          onChosen()
          if (next !== value) void selection.choose(next)
        }}
        focusRef={focus === "current" ? focusRef : undefined}
        fallbackFocus={focus === "search" ? focusRef : search}
        empty={
          view === "archived"
            ? q
              ? `No archived ${noun} is called “${q}”.`
              : `No archived ${noun}s.`
            : `Nothing is called “${q}”.`
        }
      />
      {last && (
        <p role="status" className="flex shrink-0 flex-wrap items-center gap-x-2 px-2 text-xs text-muted">
          <span className="[overflow-wrap:anywhere]">
            {last.archived
              ? `Archived “${last.ref.label}”: it's under Archived.`
              : `“${last.ref.label}” is back in the lists.`}
          </span>
          <Tooltip label={last.archived ? "Take it out of the archive again" : "Archive it again"}>
            <button
              type="button"
              className="rounded-sm text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
              onClick={() => {
                const { ref, archived: was } = last
                setLast(null)
                void archive(ref, !was)
              }}
            >
              Undo
            </button>
          </Tooltip>
        </p>
      )}
      <ErrorAlert error={selection.error} />
      <PickerFooterButton
        hint={
          workflow
            ? usage === "edit"
              ? "Creates a new workflow and opens it in this editor."
              : "Create a workflow and open its settings."
            : usage === "edit"
              ? `${NEW_PRESET_HINT}, opened in this editor`
              : `${NEW_PRESET_HINT}, ${usage === "summary" ? "chosen for summaries" : "chosen for the next reply"} and opened for editing`
        }
        icon="plus"
        disabled={"pending" in selection && selection.pending}
        onClick={onNew}
      >
        New {noun}…
      </PickerFooterButton>
    </>
  )
}

/** After "New preset": it's chosen, as a choice in the list would be, and opened for editing. */
/** `place`: where it's opened from (the composer, the panel), unique to it: its dialog's open state and name are kept under it. */
export function useNewPreset(selection: PresetSelection, place: string) {
  const workspace = usePresetWorkspace()
  const navigate = useNavigate()
  const [open, setOpen] = useOpenPlace(`new-preset:${place}`)
  const dialog = (
    <NewPresetDialog
      place={place}
      open={open}
      onOpenChange={setOpen}
      name={newPresetName([...selection.live, ...selection.archived].map((ref) => ref.label))}
      onCreated={async (ref) => {
        await selection.choose(ref.id)
        // An editor's header picker opens it in that editor as it's chosen.
        if (selection.usage === "edit") return
        if (workspace) workspace.open(ref.id)
        else void navigate({ to: "/library/$refId", params: { refId: ref.id } })
      }}
    />
  )
  return { start: () => setOpen(true), dialog }
}

/**
 * The picker in its popover, opened by `trigger` (the composer's chip, the tab's dropdown):
 * the registered body, then the host's `footer` rows; the New preset dialog outlives it.
 */
export function PresetPickerPopover({
  selection,
  tabs,
  scopeKey,
  trigger,
  triggerLabel,
  triggerClassName,
  hint,
  side,
  footer,
  place
}: {
  tabs?: ReactNode
  scopeKey?: string
  selection: PresetSelection
  trigger: ReactNode
  triggerLabel: string
  triggerClassName?: string
  hint?: ReactNode
  side?: "top" | "bottom"
  footer?: (close: () => void) => ReactNode
  /** Where it's opened from, unique to it ("composer", "panel"): its New preset dialog is kept under it. */
  place: string
}) {
  const created = useNewPreset(selection, `picker:${place}`)
  return (
    <>
      <PickerPopover
        title="Prompt preset"
        trigger={trigger}
        triggerLabel={triggerLabel}
        {...(triggerClassName === undefined ? {} : { triggerClassName })}
        hint={hint}
        {...(side === undefined ? {} : { side })}
        onOpen={selection.refresh}
        {...(footer === undefined ? {} : { footer })}
      >
        {(body) => (
          <>
            {tabs}
            <SlotOutlet
              key={scopeKey}
              slot={presetPickers}
              props={{
                ...body,
                selection,
                onNew: () => {
                  body.onChosen()
                  created.start()
                }
              }}
            />
          </>
        )}
      </PickerPopover>
      {created.dialog}
    </>
  )
}
