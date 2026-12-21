// The task list's pure rules (ARCHITECTURE.md §18 "Task list"): the fold, its limits, and the
// version that tells whether what a model was shown is still the list.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { foldState } from "../src/state.ts"
import {
  applyTaskEvent,
  formatTaskList,
  MAX_TASK_LIST_CHARS,
  MAX_TASK_NOTES,
  MAX_TASK_REFS,
  MAX_TASK_TEXT,
  MAX_TASKS,
  shownTaskVersion,
  TaskEntry,
  type TaskEvent,
  taskListProblem,
  taskListVersion,
  taskProgress
} from "../src/workshopTasks.ts"

const task = (id: string, text = `Task ${id}`, more: Partial<TaskEntry> = {}): TaskEvent => ({
  key: "workshop.task",
  value: { id, kind: "task", text, ...more }
})
const note = (id: string, text = `Note ${id}`): TaskEvent => ({
  key: "workshop.task",
  value: { id, kind: "note", text }
})
const fold = (...events: ReadonlyArray<TaskEvent>) => events.reduce(applyTaskEvent, [] as ReadonlyArray<TaskEntry>)

describe("the task list's fold", () => {
  it("adds, changes single fields, removes and clears", () => {
    const list = fold(
      task("t_1"),
      task("t_2", "Second", { status: "active", refs: ["/files/a.md"] }),
      note("n_1"),
      { key: "workshop.task_edit", value: { id: "t_1", status: "blocked" } },
      { key: "workshop.task_edit", value: { id: "t_1", text: "First, renamed" } },
      { key: "workshop.task_edit", value: { id: "t_2", refs: [] } },
      { key: "workshop.task_edit", value: { id: "n_1", status: "done", text: "Kept" } }
    )
    expect(list).toEqual([
      { id: "t_1", kind: "task", text: "First, renamed", status: "blocked" },
      { id: "t_2", kind: "task", text: "Second", status: "active" },
      { id: "n_1", kind: "note", text: "Kept" }
    ])
    expect(applyTaskEvent(list, { key: "workshop.task_remove", value: { id: "t_1" } }).map((e) => e.id)).toEqual([
      "t_2",
      "n_1"
    ])
    expect(applyTaskEvent(list, { key: "workshop.task_remove", value: { all: true } })).toEqual([])
    expect(taskProgress([...list, { id: "t_3", kind: "task", text: "x", status: "done" }])).toEqual({
      done: 1,
      total: 3
    })
  })

  it("ignores an edit or removal of an entry that isn't there, a repeated id and entries past the limits", () => {
    const list = fold(task("t_1"))
    expect(applyTaskEvent(list, { key: "workshop.task_edit", value: { id: "t_9", text: "Gone" } })).toEqual(list)
    expect(applyTaskEvent(list, { key: "workshop.task_remove", value: { id: "t_9" } })).toEqual(list)
    expect(applyTaskEvent(list, task("t_1", "Again"))).toEqual(list)
    const full = fold(
      ...Array.from({ length: MAX_TASKS + 5 }, (_, i) => task(`t_${i}`)),
      ...Array.from({ length: MAX_TASK_NOTES + 5 }, (_, i) => note(`n_${i}`))
    )
    expect(full.filter((e) => e.kind === "task")).toHaveLength(MAX_TASKS)
    expect(full.filter((e) => e.kind === "note")).toHaveLength(MAX_TASK_NOTES)
  })

  it("is part of the chat's state, absent until used and empty after clearing", () => {
    const at = (data: TaskEvent) => ({ slotId: null, versionId: null, scope: null, data })
    const events = [task("t_1"), { key: "workshop.task_remove", value: { all: true } } as const].map(at) as never
    expect(foldState([]).workshopTasks).toBeUndefined()
    expect(foldState(events).workshopTasks).toEqual([])
  })
})

describe("the task list's limits and version", () => {
  it("refuses entries that are too many, too long or malformed", () => {
    const many = (n: number, kind: "task" | "note", text = "x"): ReadonlyArray<TaskEntry> =>
      Array.from({ length: n }, (_, i) => ({ id: `${kind[0]}_${i}`, kind, text }))
    expect(taskListProblem(many(MAX_TASKS, "task"))).toBeNull()
    expect(taskListProblem(many(MAX_TASKS + 1, "task"))).toContain(`${MAX_TASKS} tasks`)
    expect(taskListProblem(many(MAX_TASK_NOTES + 1, "note"))).toContain(`${MAX_TASK_NOTES} notes`)
    expect(taskListProblem(many(1, "task", "x".repeat(MAX_TASK_TEXT + 1)))).toContain(`${MAX_TASK_TEXT} characters`)
    expect(taskListProblem(many(MAX_TASKS, "task", "x".repeat(MAX_TASK_TEXT)))).toContain(`${MAX_TASK_LIST_CHARS}`)
    const valid = Schema.is(TaskEntry)
    expect(valid({ id: "t_1", kind: "task", text: "Fine" })).toBe(true)
    expect(valid({ id: "t_1", kind: "task", text: "  " })).toBe(false)
    expect(valid({ id: "../x", kind: "task", text: "Fine" })).toBe(false)
    expect(valid({ id: "t_1", kind: "task", text: "Fine", status: "later" })).toBe(false)
    expect(valid({ id: "t_1", kind: "task", text: "Fine", refs: Array(MAX_TASK_REFS + 1).fill("a") })).toBe(false)
  })

  it("formats one line an entry and ends with a version of the exact contents", () => {
    const list = fold(task("t_1", "Read\nthe card", { refs: ["card a"] }), note("n_1"))
    const text = formatTaskList(list)
    expect(text).toBe(
      `Tasks:\n- t_1 [pending] Read the card (refs: card a)\nWorking notes:\n- n_1 Note n_1\nTask list version ${taskListVersion(list)}`
    )
    expect(shownTaskVersion(`Older: Task list version 00000000\n${text}`)).toBe(taskListVersion(list))
    expect(shownTaskVersion(text.slice(0, 40))).toBeNull()
    const changed = applyTaskEvent(list, { key: "workshop.task_edit", value: { id: "t_1", status: "done" } })
    expect(taskListVersion(changed)).not.toBe(taskListVersion(list))
    expect(formatTaskList([])).toContain("The task list is empty.")
  })
})
