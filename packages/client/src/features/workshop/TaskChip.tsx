// The workshop's task list in the composer's strip (ARCHITECTURE.md §18 "Task list"): a chip with
// how many tasks are done, opening the list and its working notes. The assistant keeps them with
// `update_tasks`; the user adds, changes, removes or clears entries here, each a change of this
// branch (`changeCast`) from the message shown on.
import { type ReactNode, useState, useSyncExternalStore } from "react"
import {
  MAX_TASK_NOTE_TEXT,
  MAX_TASK_TEXT,
  type TaskEntry,
  type TaskEntryKind,
  taskProgress,
  type TaskStatus
} from "@dreamspan/shared/workshopTasks.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { Button } from "../../ui/Button.tsx"
import { ConfirmDialog } from "../../ui/Dialog.tsx"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Select, type SelectItem } from "../../ui/Select.tsx"
import type { ComposerControlContext } from "../chat/composerControls.tsx"
import { ChipText, chipClass, LoadingChip } from "../chat/nextReplyStrip.tsx"
import { useDurableText, useOpenPlace } from "../editor/durable.tsx"

const STATUSES: ReadonlyArray<SelectItem<TaskStatus>> = [
  { value: "pending", label: "Pending", description: "Not started yet." },
  { value: "active", label: "Active", description: "Being worked on." },
  { value: "blocked", label: "Blocked", description: "Can't go on until something else happens." },
  { value: "done", label: "Done", description: "Finished." }
]

type Change = (change: CastChange) => Promise<boolean>

const SMALL = "h-7 px-2 text-xs"

/** One entry's text being changed; what's typed is kept until it's saved or left. */
function EntryEditor({
  place,
  entry,
  busy,
  change,
  close
}: {
  place: string
  entry: TaskEntry
  busy: boolean
  change: Change
  close: () => void
}) {
  const [expectedText] = useState(entry.text)
  const typed = useDurableText(place, "Text", expectedText)
  const text = typed.text.trim()
  return (
    <li className="px-2 py-2" data-task-entry={entry.id}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (text === "") return
          if (text === entry.text) return close()
          void typed
            .commit(() => change({ _tag: "WorkshopTaskEdit", id: entry.id, text, expectedText }))
            .then((saved) => saved && close())
        }}
      >
        <Input
          aria-label={`Text of the ${entry.kind}`}
          value={typed.text}
          readOnly={!typed.ready}
          maxLength={entry.kind === "task" ? MAX_TASK_TEXT : MAX_TASK_NOTE_TEXT}
          onChange={(event) => typed.setText(event.currentTarget.value)}
          autoFocus
        />
        <span className="flex flex-wrap gap-2">
          <Button
            type="submit"
            className={SMALL}
            variant="primary"
            disabled={busy || text === ""}
            hint={`Saves the ${entry.kind}.`}
          >
            Save
          </Button>
          <Button
            className={SMALL}
            hint={`Leaves the ${entry.kind} as it was.`}
            onClick={() => {
              void typed.discard()
              close()
            }}
          >
            Cancel
          </Button>
        </span>
      </form>
    </li>
  )
}

function EntryRow({
  chatId,
  entry,
  busy,
  change
}: {
  chatId: string
  entry: TaskEntry
  busy: boolean
  change: Change
}) {
  const place = `workshop-task:${chatId}:${entry.id}`
  const [editing, setEditing] = useOpenPlace(place)
  const noun = entry.kind
  if (editing)
    return <EntryEditor place={place} entry={entry} busy={busy} change={change} close={() => setEditing(false)} />
  return (
    <li
      className="flex flex-col gap-1.5 rounded-md px-2 py-2 text-sm"
      data-task-entry={entry.id}
      {...(entry.status ? { "data-task-status": entry.status } : {})}
    >
      <span className={`[overflow-wrap:anywhere] ${entry.status === "done" ? "text-muted" : ""}`}>{entry.text}</span>
      {entry.refs?.length ? (
        <span className="text-xs text-muted [overflow-wrap:anywhere]">{entry.refs.join(" · ")}</span>
      ) : null}
      <span className="flex flex-wrap items-center gap-2">
        {entry.kind === "task" && (
          <Select
            ariaLabel={`Status of “${entry.text}”`}
            className="h-8! w-28! text-xs!"
            items={STATUSES}
            value={entry.status ?? "pending"}
            disabled={busy}
            onValueChange={(status) =>
              status !== entry.status && void change({ _tag: "WorkshopTaskEdit", id: entry.id, status })
            }
          />
        )}
        <Button
          className={SMALL}
          variant="ghost"
          disabled={busy}
          hint={`Changes the ${noun}'s text.`}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
        <Button
          className={SMALL}
          variant="ghost"
          disabled={busy}
          hint={`Takes the ${noun} off the list.`}
          onClick={() => void change({ _tag: "WorkshopTaskRemove", id: entry.id })}
        >
          Remove
        </Button>
      </span>
    </li>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col">
      <h3 className="px-2 text-xs font-medium text-muted">{title}</h3>
      <ul className="flex flex-col">{children}</ul>
    </section>
  )
}

export function TaskChip({ session }: ComposerControlContext) {
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const place = `workshop-tasks:${session.chatId}`
  const [open, setOpen] = useOpenPlace(place)
  // What's typed for a new entry is kept, as the working folder's new name is.
  const typed = useDurableText(place, "Task", "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [clearing, setClearing] = useState(false)
  if (cast === null) return <LoadingChip label="Tasks" />
  const list = cast.workshopTasks ?? []
  const tasks = list.filter((entry) => entry.kind === "task")
  const notes = list.filter((entry) => entry.kind === "note")
  const { done, total } = taskProgress(list)
  const change: Change = async (next) => {
    setBusy(true)
    setError(null)
    const outcome = await session.changeCast(next)
    setBusy(false)
    if (!outcome.ok) setError(`The list wasn't changed: ${outcome.error.message}`)
    return outcome.ok
  }
  const text = typed.text.trim()
  const add = async (kind: TaskEntryKind) => {
    if (text !== "") await typed.commit(() => change({ _tag: "WorkshopTaskAdd", kind, text }))
  }
  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        trigger={
          <ChipText>
            <span className="inline-flex items-center gap-1" data-task-chip={`${done}/${total}`}>
              <Icon name="select" size={14} />
              {total === 0 ? "Tasks" : `Tasks ${done}/${total}`}
            </span>
          </ChipText>
        }
        triggerLabel={total === 0 ? "Tasks: none" : `Tasks: ${done} of ${total} done`}
        hint="What the assistant is working through, with its notes. You can change it too."
        triggerClassName={chipClass()}
        title="Tasks"
      >
        <div className="-mx-2 flex min-h-0 flex-col gap-2 overflow-y-auto px-2" data-task-popover="">
          {list.length === 0 && (
            <p className="px-2 text-sm text-muted">
              No tasks yet. The assistant lists its steps here during longer work, or add one yourself.
            </p>
          )}
          {tasks.length > 0 && (
            <Section title={`${done} of ${total} done`}>
              {tasks.map((entry) => (
                <EntryRow key={entry.id} chatId={session.chatId} entry={entry} busy={busy} change={change} />
              ))}
            </Section>
          )}
          {notes.length > 0 && (
            <Section title="Notes">
              {notes.map((entry) => (
                <EntryRow key={entry.id} chatId={session.chatId} entry={entry} busy={busy} change={change} />
              ))}
            </Section>
          )}
          <form
            className="flex flex-col gap-2 px-2"
            onSubmit={(event) => {
              event.preventDefault()
              void add("task")
            }}
          >
            <Input
              aria-label="New task or note"
              placeholder="New task or note"
              value={typed.text}
              readOnly={!typed.ready}
              maxLength={MAX_TASK_NOTE_TEXT}
              onChange={(event) => typed.setText(event.currentTarget.value)}
            />
            <span className="flex flex-wrap gap-2">
              <Button
                type="submit"
                className={SMALL}
                disabled={busy || text === "" || text.length > MAX_TASK_TEXT}
                hint={
                  text.length > MAX_TASK_TEXT
                    ? `A task holds at most ${MAX_TASK_TEXT} characters. Add it as a note instead.`
                    : "Adds it as a pending task."
                }
              >
                Add task
              </Button>
              <Button
                className={SMALL}
                disabled={busy || text === ""}
                hint="Adds it as a note: something the assistant should keep in mind."
                onClick={() => void add("note")}
              >
                Add note
              </Button>
              <Button
                className={SMALL}
                variant="ghost"
                disabled={busy || list.length === 0}
                hint="Removes every task and note from this branch."
                onClick={() => setClearing(true)}
              >
                Clear all
              </Button>
            </span>
          </form>
          {error && (
            <p role="alert" className="px-2 text-sm text-danger [overflow-wrap:anywhere]">
              {error}
            </p>
          )}
          <p className="shrink-0 border-t border-border px-2 pt-2 text-xs text-muted">
            This holds for this branch only.
          </p>
        </div>
      </Popover>
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear the task list?"
        description="Every task and note is removed from this branch."
        confirmLabel="Clear all"
        confirmHint="Removes every task and note."
        cancelLabel="Keep them"
        onConfirm={() => {
          setClearing(false)
          void change({ _tag: "WorkshopTaskRemove", all: true })
        }}
      />
    </>
  )
}
