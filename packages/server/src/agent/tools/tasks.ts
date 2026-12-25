// The workshop's task list (ARCHITECTURE.md §18 "Task list"): one tool that adds, changes, removes
// and reads entries. Each change is a state event on the reply's version, written with its receipt
// in one transaction, so a swipe or branch takes it back and Resume never applies it twice.
import { randomBytes } from "node:crypto"
import { Type } from "@earendil-works/pi-ai"
import { foldState } from "@dreamspan/shared/state.ts"
import {
  applyTaskEvent,
  formatTaskList,
  MAX_TASK_NOTE_TEXT,
  MAX_TASK_NOTES,
  MAX_TASK_REF_TEXT,
  MAX_TASK_REFS,
  MAX_TASK_TEXT,
  MAX_TASKS,
  TASK_STATUSES,
  type TaskEntryKind,
  type TaskEvent,
  taskListProblem,
  taskSnapshot,
  type TaskStatus
} from "@dreamspan/shared/workshopTasks.ts"
import { Effect } from "effect"
import { UPDATE_TASKS } from "../taskNote.ts"
import { savedToolResult } from "../toolData.ts"
import type { RolloutTool } from "../tools.ts"
import { safely } from "./history.ts"

/** Random, never reused: a removed entry's id can't come to name another. */
export const newTaskId = (kind: TaskEntryKind) => `${kind === "task" ? "t" : "n"}_${randomBytes(4).toString("hex")}`

const status = Type.Union(TASK_STATUSES.map((s) => Type.Literal(s)))
const refs = Type.Array(Type.String({ minLength: 1, maxLength: MAX_TASK_REF_TEXT }), {
  maxItems: MAX_TASK_REFS,
  description: "Files, messages, pages or ids it goes with."
})
const text = Type.String({ minLength: 1, maxLength: MAX_TASK_NOTE_TEXT })

export const updateTasks: RolloutTool<{
  readonly add?: ReadonlyArray<{
    readonly text: string
    readonly kind?: TaskEntryKind
    readonly status?: TaskStatus
    readonly refs?: ReadonlyArray<string>
  }>
  readonly update?: ReadonlyArray<{
    readonly id: string
    readonly text?: string
    readonly status?: TaskStatus
    readonly refs?: ReadonlyArray<string>
  }>
  readonly remove?: ReadonlyArray<string>
  readonly clear?: boolean
}> = {
  source: import.meta.url,
  id: UPDATE_TASKS,
  label: "Task list",
  explanation: "Kept the task list and working notes for this branch",
  effect: "chat_state",
  replyTool: false,
  description:
    "Keep the task list and short working notes for work with several steps; skip it for simple requests. " +
    "Mark a task active when you start it, blocked when it can't go on (say why in its text) and done only once it's finished and checked. " +
    "Notes hold facts and decisions you'll need later. The user sees the list and can change it. " +
    `It lasts across replies and summaries. At most ${MAX_TASKS} tasks and ${MAX_TASK_NOTES} notes. ` +
    "Returns the whole list; call it with nothing to read the list. If one id is unknown, nothing is changed.",
  parameters: Type.Object({
    add: Type.Optional(
      Type.Array(
        Type.Object({
          text,
          kind: Type.Optional(
            Type.Union([Type.Literal("task"), Type.Literal("note")], { description: "task unless given." })
          ),
          status: Type.Optional(status),
          refs: Type.Optional(refs)
        }),
        {
          maxItems: MAX_TASKS + MAX_TASK_NOTES,
          description: `A task's text holds at most ${MAX_TASK_TEXT} characters.`
        }
      )
    ),
    update: Type.Optional(
      Type.Array(
        Type.Object({
          id: Type.String(),
          text: Type.Optional(text),
          status: Type.Optional(status),
          refs: Type.Optional(refs)
        }),
        { maxItems: MAX_TASKS + MAX_TASK_NOTES, description: "Only the fields given change." }
      )
    ),
    remove: Type.Optional(
      Type.Array(Type.String(), { maxItems: MAX_TASKS + MAX_TASK_NOTES, description: "Ids to remove." })
    ),
    clear: Type.Optional(Type.Boolean({ description: "Remove everything first, then add." }))
  }),
  summarize: ({ add, update, remove, clear }) =>
    [
      clear ? "cleared" : "",
      add?.length ? `${add.length} added` : "",
      update?.length ? `${update.length} changed` : "",
      remove?.length ? `${remove.length} removed` : ""
    ]
      .filter(Boolean)
      .join(", ") || "read",
  execute: (context, args) =>
    safely(
      UPDATE_TASKS,
      Effect.gen(function* () {
        const current =
          foldState(
            yield* context.reader.StateEventsAt({
              userId: context.userId,
              chatId: context.chatId,
              forkId: context.forkId,
              slotId: context.slotId,
              reply: context.versionId
            })
          ).workshopTasks ?? []
        const refuse = (why: string) => ({
          text: `${why} Nothing was changed.\n${formatTaskList(current)}`,
          isError: true
        })
        const named = [...(args.update ?? []).map((e) => e.id), ...(args.remove ?? [])]
        if (args.clear && named.length > 0) return refuse("Clearing removes every entry: give only add with it.")
        const missing = named.filter((id) => !current.some((entry) => entry.id === id))
        if (missing.length > 0)
          return refuse(`Not in the list now: ${missing.join(", ")}. It may have been removed since you saw it.`)
        const noted = (args.update ?? []).find(
          (e) => e.status !== undefined && current.some((entry) => entry.id === e.id && entry.kind === "note")
        )
        if (noted) return refuse(`${noted.id} is a note, and notes have no status.`)
        if ([...(args.add ?? []), ...(args.update ?? [])].some((e) => e.text !== undefined && e.text.trim() === ""))
          return refuse("An entry needs some text.")
        const events: Array<TaskEvent> = [
          ...(args.clear ? [{ key: "workshop.task_remove" as const, value: { all: true as const } }] : []),
          ...(args.remove ?? []).map((id) => ({ key: "workshop.task_remove" as const, value: { id } })),
          ...(args.update ?? []).map(({ id, text, status, refs }) => ({
            key: "workshop.task_edit" as const,
            value: {
              id,
              ...(text === undefined ? {} : { text: text.trim() }),
              ...(status === undefined ? {} : { status }),
              ...(refs === undefined ? {} : { refs })
            }
          })),
          ...(args.add ?? []).map(({ text, kind = "task", status, refs }) => ({
            key: "workshop.task" as const,
            value: {
              id: newTaskId(kind),
              kind,
              text: text.trim(),
              ...(kind === "task" ? { status: status ?? "pending" } : {}),
              ...(refs?.length ? { refs } : {})
            }
          }))
        ]
        if (events.length === 0) return { text: formatTaskList(current) }
        // The limits are checked on the whole result, before the fold would leave anything out.
        const added = events.flatMap((e) => (e.key === "workshop.task" ? [e.value] : []))
        const next = [...events.filter((e) => e.key !== "workshop.task").reduce(applyTaskEvent, current), ...added]
        const problem = taskListProblem(next)
        if (problem !== null) return refuse(problem)
        const expectedTasks = taskSnapshot(current)
        const shown = context.cache.get(UPDATE_TASKS)
        if (shown !== undefined && shown !== expectedTasks)
          return refuse("The user changed the list since the request.")
        const written = yield* context.writer
          .ApplyRolloutEffect({
            expectedTasks,
            userId: context.userId,
            rolloutId: context.rolloutId,
            toolCallId: context.toolCallId,
            events,
            result: savedToolResult(context, formatTaskList(next))
          })
          .pipe(
            Effect.catchTag("StorageError", (error) =>
              error.operation === "WorkshopTasks" ? Effect.succeed(null) : Effect.fail(error)
            )
          )
        if (!written)
          return {
            text: "The list changed during this call. No changes were saved. Read it again before editing.",
            isError: true
          }
        if (!written.replayed) context.cache.set(UPDATE_TASKS, taskSnapshot(next))
        return { text: written.result }
      })
    )
}
