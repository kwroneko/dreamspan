// One fixed-size revision cluster for every editor (DESIGN §10.1, saveflow).
import { useEffect, useRef, useState } from "react"
import { Button } from "./Button.tsx"
import { Icon } from "./Icon.tsx"
import { useDurableFields } from "./durableFields.tsx"
import { OneLineField } from "./OneLineField.tsx"
import { Spinner } from "./Spinner.tsx"
import { WindowClose } from "./WindowClose.tsx"

const hints = {
  save: "Save a revision: a version of this you can go back to from History.",
  message: "Save a revision with a note saying what changed.",
  revert: "Revert to the last revision.",
  clean: "No changes since the last revision."
}
const square = "h-8! w-8! px-0!"
const inert =
  "cursor-default bg-transparent! text-muted! opacity-50 data-disabled:pointer-events-auto! data-disabled:opacity-50! hover:bg-transparent!"

export function SaveControls({
  place,
  changed,
  pending = false,
  blocked = null,
  failed = null,
  onDismissFailure,
  onSave,
  onRevert,
  adds = null,
  message = true,
  explain = {}
}: {
  /** What's saved, unique to it (a ref's id): the revision message's open state and text are kept under it. */
  place: string
  changed: boolean
  pending?: boolean
  blocked?: string | null
  failed?: string | null
  onDismissFailure?: () => void
  onSave: (message: string | null) => Promise<boolean>
  onRevert: () => Promise<unknown>
  /** A card not in the user's cards yet, which saving adds (spec/CARD-SOURCES.md §4.5): its name. */
  adds?: string | null
  /** False: no "Save with message…", for what's saved without a revision message (a summary). */
  message?: boolean
  /** What Save, Revert and the unchanged state do here, where it differs from a document's revisions. */
  explain?: { readonly save?: string; readonly revert?: string; readonly clean?: string }
}) {
  const saveHint = explain.save ?? (adds === null ? hints.save : `Saves your changes and adds ${adds} to your cards.`)
  const revertHint = explain.revert ?? hints.revert
  const cleanHint = explain.clean ?? hints.clean
  const messageHint =
    adds === null ? hints.message : `Saves your changes with a note saying what changed and adds ${adds} to your cards.`
  const [writing, setWriting] = useDurableFields().useOpen(`save-message:${place}`)
  const [reverting, setReverting] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const group = useRef<HTMLSpanElement>(null)
  const messageButton = useRef<HTMLButtonElement>(null)
  useEffect(() => () => clearTimeout(timer.current), [])
  const shownFailure = failed && failed !== dismissedFor ? failed : null
  const dismissFailure = () => {
    if (onDismissFailure) onDismissFailure()
    else setDismissedFor(failed)
  }
  useEffect(() => {
    if (shownFailure === null || writing) return
    const onPointerDown = (event: PointerEvent) => {
      if (group.current && !group.current.contains(event.target as Node)) {
        if (onDismissFailure) onDismissFailure()
        else setDismissedFor(shownFailure)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (onDismissFailure) onDismissFailure()
        else setDismissedFor(shownFailure)
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [shownFailure, writing, onDismissFailure])
  const state = pending
    ? "saving"
    : blocked && changed
      ? "blocked"
      : shownFailure
        ? "failed"
        : changed
          ? "unsaved"
          : justSaved
            ? "saved"
            : "clean"
  const actionable = changed && !pending && !reverting && !blocked
  const revertable = changed && !pending && !reverting
  const close = () => {
    setWriting(false)
    messageButton.current?.focus()
  }
  const save = async (message: string | null) => {
    clearTimeout(timer.current)
    setJustSaved(false)
    setDismissedFor(null)
    const saved = await onSave(message)
    if (saved) {
      close()
      setJustSaved(true)
      timer.current = setTimeout(() => setJustSaved(false), 1800)
    }
    return saved
  }
  return (
    <span
      ref={group}
      role="group"
      aria-label="Save"
      data-save-state={state}
      className="relative inline-flex shrink-0 items-start gap-1"
    >
      <Button
        variant={shownFailure ? "danger" : actionable || pending ? "primary" : "ghost"}
        aria-label="Save"
        disabled={!actionable}
        focusableWhenDisabled
        aria-busy={pending || undefined}
        className={`${square} ${pending ? "data-disabled:pointer-events-auto! data-disabled:opacity-100!" : actionable ? "" : inert}`}
        hint={actionable ? saveHint : blocked && changed ? blocked : cleanHint}
        onClick={() => actionable && void save(null)}
      >
        {pending ? <Spinner /> : <Icon name="save" />}
      </Button>
      {message && (
        <Button
          ref={messageButton}
          variant="ghost"
          aria-label="Save with message…"
          aria-pressed={writing}
          disabled={!actionable}
          focusableWhenDisabled
          className={`${square} ${actionable ? "" : inert}`}
          hint={actionable ? messageHint : cleanHint}
          onClick={() => actionable && setWriting(!writing)}
        >
          <Icon name="save-message" />
        </Button>
      )}
      <Button
        variant="ghost"
        aria-label="Revert"
        pending={reverting}
        disabled={!revertable}
        focusableWhenDisabled
        className={`${square} ${revertable ? "" : inert}`}
        hint={revertable ? revertHint : cleanHint}
        onClick={() => {
          if (!revertable) return
          setDismissedFor(null)
          setReverting(true)
          void onRevert().finally(() => setReverting(false))
        }}
      >
        {!reverting && <Icon name="undo" />}
      </Button>
      <span
        role="status"
        data-layout-overlay="Brief revision confirmation appears below the fixed save cluster"
        className={
          shownFailure
            ? "absolute top-full right-0 z-20 mt-1 flex w-64 max-w-[calc(100vw-2rem)] items-start gap-2 rounded-md border border-danger/40 bg-surface-raised p-2 text-xs whitespace-normal text-danger shadow-lg"
            : justSaved && !changed
              ? "pointer-events-none absolute top-full right-0 z-10 mt-1 max-w-full rounded-md border border-success/40 bg-surface-raised px-2 py-1 text-xs whitespace-normal text-success shadow-sm"
              : "pointer-events-none absolute top-full right-0 z-10"
        }
      >
        {shownFailure ? (
          <>
            <span className="min-w-0 flex-1">{`Couldn't save: ${shownFailure}`}</span>
            <WindowClose onClick={dismissFailure} />
          </>
        ) : justSaved && !changed ? (
          "Revision saved."
        ) : (
          ""
        )}
      </span>
      {message && writing && (
        <span
          data-layout-overlay="Revision message opens below the save buttons"
          className="absolute top-full right-0 z-30 mt-1 flex w-64 flex-col gap-2 rounded-md border border-border bg-surface-raised p-2 shadow-lg"
        >
          <span className="flex items-center justify-between gap-2 text-sm">
            Revision message
            <WindowClose onClick={close} />
          </span>
          <OneLineField
            place={`save-message:${place}`}
            label="Revision message"
            placeholder="What changed"
            saveLabel="Save with this message"
            saveHint={messageHint}
            onSave={(message) => save(message === "" ? null : message)}
            onCancel={close}
          />
        </span>
      )}
    </span>
  )
}
