// A workshop's task list and working notes (ARCHITECTURE.md §18 "Task list"): bounded entries kept
// as branch-causal state events (`workshop.task*`), and the pure rules the state fold, the tool,
// the API and the client share. Each event changes one entry's fields, so the user's change and
// the assistant's, made at the same time, never overwrite each other's.
import { Schema } from "effect"

export const MAX_TASKS = 30
export const MAX_TASK_NOTES = 10
export const MAX_TASK_TEXT = 300
export const MAX_TASK_NOTE_TEXT = 600
export const MAX_TASK_REFS = 4
export const MAX_TASK_REF_TEXT = 200
/** The whole list as the model reads it, in characters (about 2,000 tokens). */
export const MAX_TASK_LIST_CHARS = 8_000

export const TaskStatus = Schema.Literals(["pending", "active", "blocked", "done"])
export type TaskStatus = typeof TaskStatus.Type
export const TASK_STATUSES: ReadonlyArray<TaskStatus> = TaskStatus.literals

export const TaskEntryKind = Schema.Literals(["task", "note"])
export type TaskEntryKind = typeof TaskEntryKind.Type

export const TaskEntryId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,32}$/))
export const TaskEntryText = Schema.String.check(
  Schema.isMaxLength(MAX_TASK_NOTE_TEXT),
  Schema.makeFilter((text) => (text.trim() === "" ? "must not be blank" : undefined))
)
export const TaskRefs = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TASK_REF_TEXT))
).check(Schema.isMaxLength(MAX_TASK_REFS))

/** `status` is a task's; a note has none. `refs`: files, messages, pages or ids it goes with. */
export const TaskEntry = Schema.Struct({
  id: TaskEntryId,
  kind: TaskEntryKind,
  text: TaskEntryText,
  status: Schema.optionalKey(TaskStatus),
  refs: Schema.optionalKey(TaskRefs)
})
export type TaskEntry = typeof TaskEntry.Type

export const TaskEdit = Schema.Struct({
  id: TaskEntryId,
  text: Schema.optionalKey(TaskEntryText),
  status: Schema.optionalKey(TaskStatus),
  refs: Schema.optionalKey(TaskRefs)
})
export type TaskEdit = typeof TaskEdit.Type

export type TaskEvent =
  | { readonly key: "workshop.task"; readonly value: TaskEntry }
  | { readonly key: "workshop.task_edit"; readonly value: TaskEdit }
  | {
      readonly key: "workshop.task_remove"
      readonly value: { readonly id?: string; readonly all?: true }
    }

const limitOf = (kind: TaskEntryKind) => (kind === "task" ? MAX_TASKS : MAX_TASK_NOTES)

/**
 * One event folded into the list. An edit or removal of an entry that isn't there changes
 * nothing (it was removed meanwhile, or belongs to another swipe), and an entry past the
 * limit isn't added: the writers refuse both first, so this only settles races.
 */
export const applyTaskEvent = (list: ReadonlyArray<TaskEntry>, event: TaskEvent): ReadonlyArray<TaskEntry> => {
  if (event.key === "workshop.task_remove")
    return event.value.all ? [] : list.filter((entry) => entry.id !== event.value.id)
  if (event.key === "workshop.task") {
    const { status, ...rest } = event.value
    const entry: TaskEntry = rest.kind === "task" ? { ...rest, status: status ?? "pending" } : rest
    return list.some((e) => e.id === entry.id) ||
      list.filter((e) => e.kind === entry.kind).length >= limitOf(entry.kind)
      ? list
      : [...list, entry]
  }
  const { id, text, status, refs } = event.value
  return list.map((entry): TaskEntry => {
    if (entry.id !== id) return entry
    const { refs: before, ...rest } = entry
    const nextRefs = refs ?? before
    return {
      ...rest,
      ...(text === undefined ? {} : { text }),
      ...(status === undefined || entry.kind === "note" ? {} : { status }),
      ...(nextRefs?.length ? { refs: nextRefs } : {})
    }
  })
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/** Compare the precise list the caller validated. Never use a display hash as a write condition. */
export const taskSnapshot = (list: ReadonlyArray<TaskEntry>) =>
  JSON.stringify(list.map((e) => [e.id, e.kind, e.text, e.status ?? null, e.refs ?? []]))

const VERSION = /Task list version ([0-9a-f]{8})\b/g

/** Names the list's exact contents (FNV-1a), to tell whether what a model was shown is still so. */
export const taskListVersion = (list: ReadonlyArray<TaskEntry>): string => {
  const text = taskSnapshot(list)
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/** The last list version a text shows. The version line ends the list, so a cut list shows none. */
export const shownTaskVersion = (text: string): string | null => [...text.matchAll(VERSION)].at(-1)?.[1] ?? null

/** The list as the model reads it: one line an entry, then its version. */
export const formatTaskList = (list: ReadonlyArray<TaskEntry>): string => {
  const line = (entry: TaskEntry) =>
    `- ${entry.id}${entry.kind === "task" ? ` [${entry.status ?? "pending"}]` : ""} ${oneLine(entry.text)}${
      entry.refs?.length ? ` (refs: ${entry.refs.map(oneLine).join("; ")})` : ""
    }`
  const tasks = list.filter((e) => e.kind === "task")
  const notes = list.filter((e) => e.kind === "note")
  return [
    ...(list.length === 0 ? ["The task list is empty."] : []),
    ...(tasks.length ? ["Tasks:", ...tasks.map(line)] : []),
    ...(notes.length ? ["Working notes:", ...notes.map(line)] : []),
    `Task list version ${taskListVersion(list)}`
  ].join("\n")
}

/** Why this list can't be kept, said plainly; null when it can. */
export const taskListProblem = (list: ReadonlyArray<TaskEntry>): string | null => {
  const tasks = list.filter((e) => e.kind === "task")
  if (tasks.length > MAX_TASKS) return `The list holds at most ${MAX_TASKS} tasks. Remove finished ones first.`
  if (list.length - tasks.length > MAX_TASK_NOTES)
    return `The list holds at most ${MAX_TASK_NOTES} notes. Remove or combine some first.`
  if (tasks.some((e) => e.text.length > MAX_TASK_TEXT)) return `A task holds at most ${MAX_TASK_TEXT} characters.`
  if (formatTaskList(list).length > MAX_TASK_LIST_CHARS)
    return `The whole list holds at most ${MAX_TASK_LIST_CHARS} characters. Shorten or remove entries first.`
  return null
}

/** Done and total tasks, for the chip. */
export const taskProgress = (list: ReadonlyArray<TaskEntry>) => {
  const tasks = list.filter((e) => e.kind === "task")
  return { done: tasks.filter((e) => e.status === "done").length, total: tasks.length }
}
