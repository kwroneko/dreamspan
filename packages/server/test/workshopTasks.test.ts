// The workshop's task list (spec/WORKSHOP-PARITY.md F1; ARCHITECTURE.md §18 "Task list"), through
// a scripted provider: the tool's changes and refusals, the user's own through ChangeCast, what
// the model is told and when, and that swipes, branches, Stop, Resume and compaction keep each
// branch's list its own. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect, Stream } from "effect"
import type { Chat, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { formatTaskList, shownTaskVersion, taskListVersion, type TaskEntry } from "@dreamspan/shared/workshopTasks.ts"
import { asksForText } from "../src/agent/messages.ts"
import { taskListMessage, taskNoteText } from "../src/agent/taskNote.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

type Message = { readonly role: string; readonly content?: unknown }
type Body = {
  readonly messages: ReadonlyArray<Message>
  readonly tools?: ReadonlyArray<{ function: { name: string } }>
}
const TRIGGER = "TASK TURN"
const textOf = (m: Message | undefined) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content))
const chunk = (delta: object, finish: string | null) => ({
  id: "cmpl-t",
  object: "chat.completion.chunk",
  model: "mock",
  choices: [{ index: 0, delta, finish_reason: finish }]
})

/** A workshop whose model makes `steps` in turn after each user message, then answers. */
const setup = Effect.gen(function* () {
  const script: { steps: ReadonlyArray<object | "hold"> } = { steps: [] }
  const requests: Array<Body> = []
  let calls = 0
  let held = 0
  const mock = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startMockProvider((r: Recorded, res) => {
        const body = r.body as unknown as Body
        if (!JSON.stringify(body.messages).includes(TRIGGER)) return sse(res, completionChunks(["Ready."], {}))
        requests.push(body)
        const step = script.steps[0]
        script.steps = script.steps.slice(1)
        if (step === "hold") {
          held++
          return new Promise<void>((resolve) => res.on("close", () => resolve()))
        }
        if (!step) return sse(res, completionChunks(["Done."], {}))
        const call = { name: "update_tasks", arguments: JSON.stringify(step) }
        return sse(res, [
          chunk(
            { role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: call }] },
            null
          ),
          chunk({}, "tool_calls")
        ])
      })
    ),
    (m) => Effect.promise(() => m.close())
  )
  const api = yield* client()
  yield* generateReply(api, {
    connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
    model: { context: 200000 }
  })
  const chat = yield* api.CreateWorkshop({ title: "Tasks" })
  const events: Array<ChatEvent> = []
  yield* api.SubscribeChat({ chatId: chat.id }).pipe(
    Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
    Effect.forkScoped
  )
  yield* eventually(() => events.length > 0)
  const me = yield* api.Whoami()
  const reader = yield* Reader
  const leaf = Effect.map(api.GetChat({ chatId: chat.id }), (c) => c.activeLeafSlotId)
  /** Sends a message and starts its reply. */
  const start = (steps: ReadonlyArray<object | "hold">, parent?: SlotId | null, branch = false) =>
    Effect.gen(function* () {
      script.steps = steps
      const parentSlotId = parent === undefined ? yield* leaf : parent
      const sent = yield* posted(
        api.SendMessage({ chatId: chat.id, parentSlotId, branch, content: `${TRIGGER} please` })
      )
      const reply = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false }))
      return { slotId: reply.entry.slotId, versionId: reply.entry.version.id }
    })
  const ends = (versionId: VersionId) =>
    Effect.map(
      eventually(() => finished(events, versionId) !== undefined, 60_000),
      () => finished(events, versionId)!
    )
  const turn = (steps: ReadonlyArray<object | "hold">, parent?: SlotId | null, branch = false) =>
    Effect.gen(function* () {
      const started = yield* start(steps, parent, branch)
      assert.strictEqual((yield* ends(started.versionId)).status, "complete")
      return started
    })
  const rowVersion = (slotId: SlotId) =>
    Effect.map(reader.GetSlot({ userId: me.id, slotId }), (slot) => slot.entry.rowVersion)
  const tasks = (slotId?: SlotId) =>
    Effect.gen(function* () {
      const at = slotId ?? (yield* leaf)
      return (yield* api.GetCast({ chatId: chat.id, slotId: at })).workshopTasks
    })
  const change = (value: CastChange) =>
    Effect.gen(function* () {
      return (yield* api.ChangeCast({ chatId: chat.id, slotId: yield* leaf, change: value })).workshopTasks ?? []
    })
  return {
    userId: me.id,
    api,
    chat,
    events,
    requests,
    script,
    held: () => held,
    start,
    ends,
    turn,
    rowVersion,
    tasks,
    change,
    leaf
  }
})
type Setup = Effect.Success<typeof setup>

/** The result of the latest call a request answers. */
const lastResult = (body: Body | undefined) => textOf(body?.messages.findLast((m) => m.role === "tool"))
/** The list versions a request shows in reminders, in order. */
const reminded = (body: Body | undefined) =>
  (body?.messages ?? []).flatMap((m) =>
    m.role === "user" && textOf(m).includes("The current task list") ? [shownTaskVersion(textOf(m))] : []
  )
const resume = (s: Setup, stopped: { slotId: SlotId; versionId: VersionId }) =>
  Effect.gen(function* () {
    const entry = yield* s.api.ResumeVersion({
      versionId: stopped.versionId,
      expectedRowVersion: yield* s.rowVersion(stopped.slotId)
    })
    return yield* s.ends(entry.version.id)
  })
const stopHeld = (s: Setup, versionId: VersionId, holds: number) =>
  Effect.gen(function* () {
    yield* eventually(() => s.held() === holds)
    yield* s.api.StopGeneration({ versionId })
    yield* s.ends(versionId)
  })

describe("the workshop's task list", () => {
  it.live("keeps the task tool out of stories and rejects a conflicting list before writing", () =>
    Effect.gen(function* () {
      const s = yield* setup
      const registry = yield* ExecutionRegistry
      assert.isUndefined(toolForKind(registry, "rp", "update_tasks"))
      assert.isDefined(toolForKind(registry, "workshop", "update_tasks"))
      assert.isFalse((yield* s.api.ListReplyTools({})).tools.some((t) => t.id === "update_tasks"))
      const [entry] = yield* s.change({ _tag: "WorkshopTaskAdd", kind: "task", text: "First" })
      const writer = yield* Writer
      const stale = yield* writer
        .AddStateEvent({
          userId: s.userId,
          chatId: s.chat.id,
          slotId: yield* s.leaf,
          versionId: null,
          scope: null,
          expectedTasks: "[]",
          data: { key: "workshop.task_remove", value: { all: true } }
        })
        .pipe(Effect.flip)
      assert.strictEqual(stale._tag, "StorageError")
      const old = yield* s
        .change({ _tag: "WorkshopTaskEdit", id: entry!.id, text: "Replace", expectedText: "Earlier" })
        .pipe(Effect.flip)
      assert.strictEqual(old._tag, "ServerError")
      assert.deepStrictEqual(yield* s.tasks(), [entry!])
      // A newer tool result must take precedence over a previously identical reminder.
      yield* s.turn([{ update: [{ id: entry!.id, status: "done" }] }])
      assert.strictEqual((yield* s.tasks())![0]!.status, "done")
      yield* s.change({ _tag: "WorkshopTaskEdit", id: entry!.id, status: "pending" })
      yield* s.turn([])
      const last = s.requests.at(-1)!.messages.map(textOf).join("\n")
      assert.isAbove(last.lastIndexOf(taskListVersion([entry!])), last.lastIndexOf("done"))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
  it.live(
    "is kept by the tool: adds, changes, refuses a stale id whole, enforces its limits, clears",
    () =>
      Effect.gen(function* () {
        const s = yield* setup
        assert.isUndefined(yield* s.tasks())
        yield* s.turn([
          {
            add: [
              { text: "Read the card", status: "active", refs: ["card: Keeper"] },
              { text: "Write the greeting" },
              { kind: "note", text: "The keeper dislikes rain" }
            ]
          }
        ])
        const list = (yield* s.tasks())!
        assert.deepStrictEqual(
          list.map(({ id: _id, ...rest }) => rest),
          [
            { kind: "task", text: "Read the card", status: "active", refs: ["card: Keeper"] },
            { kind: "task", text: "Write the greeting", status: "pending" },
            { kind: "note", text: "The keeper dislikes rain" }
          ]
        )
        assert.include(lastResult(s.requests.at(-1)), list[0]!.id)

        yield* s.turn([
          { update: [{ id: list[0]!.id, status: "done" }], remove: [list[2]!.id] },
          // One known and one unknown id: nothing of it is applied.
          { update: [{ id: list[1]!.id, status: "done" }], remove: [list[2]!.id] }
        ])
        const after = (yield* s.tasks())!
        assert.deepStrictEqual(
          after.map((e) => e.status),
          ["done", "pending"]
        )
        assert.include(lastResult(s.requests.at(-1)), "Nothing was changed.")
        assert.include(lastResult(s.requests.at(-1)), taskListVersion(after))

        yield* s.turn([
          { add: Array.from({ length: 29 }, (_, i) => ({ text: `Step ${i}` })) },
          { add: [{ text: "x".repeat(301) }] },
          {}
        ])
        assert.deepStrictEqual(yield* s.tasks(), after)
        const refusals = s.requests
          .at(-1)!
          .messages.filter((m) => m.role === "tool")
          .map(textOf)
        assert.include(refusals.at(-3)!, "at most 30 tasks")
        assert.include(refusals.at(-2)!, "at most 300 characters")
        assert.include(refusals.at(-1)!, `Task list version ${taskListVersion(after)}`)

        yield* s.turn([{ clear: true, add: [{ text: "Start over" }] }])
        assert.deepStrictEqual(
          (yield* s.tasks())!.map((e) => e.text),
          ["Start over"]
        )
        yield* s.turn([{ clear: true }])
        assert.deepStrictEqual(yield* s.tasks(), [])
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig()))),
    120_000
  )

  it.live(
    "belongs to the swipe and branch that made it",
    () =>
      Effect.gen(function* () {
        const s = yield* setup
        const first = yield* s.turn([{ add: [{ text: "Shared" }] }])
        const shared = (yield* s.tasks())!
        const second = yield* s.turn([
          { update: [{ id: shared[0]!.id, status: "done" }], add: [{ text: "Only here" }] }
        ])
        const made = (yield* s.tasks())!
        assert.lengthOf(made, 2)

        // Another swipe starts from the list before the reply, and is told no other.
        s.script.steps = []
        const swipe = yield* s.api.Regenerate({
          slotId: second.slotId,
          expectedRowVersion: yield* s.rowVersion(second.slotId)
        })
        yield* s.ends(swipe.version.id)
        assert.deepStrictEqual(yield* s.tasks(), shared)
        assert.include(JSON.stringify(s.requests.at(-1)), taskListVersion(shared))
        assert.notInclude(JSON.stringify(s.requests.at(-1)), "Only here")

        // Going back to the first swipe brings its list back.
        yield* s.api.SelectVersion({
          slotId: second.slotId,
          versionId: second.versionId,
          expectedVersionId: swipe.version.id
        })
        assert.deepStrictEqual(yield* s.tasks(), made)

        // A branch from the first reply: its changes don't reach the one it left.
        const before = yield* s.leaf
        const branch = yield* s.turn([{ clear: true, add: [{ text: "Branch work" }] }], first.slotId, true)
        assert.notStrictEqual(branch.slotId, before)
        assert.deepStrictEqual(
          (yield* s.tasks())!.map((e) => e.text),
          ["Branch work"]
        )
        assert.notInclude(JSON.stringify(s.requests.at(-1)), "Only here")
        // An id of the other branch is refused here.
        yield* s.turn([{ remove: [made[1]!.id] }])
        assert.include(lastResult(s.requests.at(-1)), "Not in the list now")
        const chats = yield* s.api.GetCast({ chatId: s.chat.id, slotId: second.slotId })
        assert.deepStrictEqual(chats.workshopTasks, made)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig()))),
    120_000
  )

  it.live("a later user task stays out of an earlier swipe and reaches a new last reply", () =>
    Effect.gen(function* () {
      const s = yield* setup
      const first = yield* s.turn([])
      const last = yield* s.turn([])
      yield* s.change({ _tag: "WorkshopTaskAdd", kind: "task", text: "Later task" })
      for (const { slotId } of [first, last]) {
        const swipe = yield* s.api.Regenerate({ slotId, expectedRowVersion: yield* s.rowVersion(slotId) })
        assert.strictEqual((yield* s.ends(swipe.version.id)).status, "complete")
        assert.strictEqual(JSON.stringify(s.requests.at(-1)).includes("Later task"), slotId === last.slotId)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "takes the user's changes, tells the next turn of them once, and refuses what isn't there",
    () =>
      Effect.gen(function* () {
        const s = yield* setup
        yield* s.turn([])
        assert.deepStrictEqual(reminded(s.requests.at(-1)), [])
        const [added] = yield* s.change({ _tag: "WorkshopTaskAdd", kind: "task", text: "  Check <spelling>  " })
        assert.deepInclude(added, { text: "Check <spelling>", status: "pending" })
        const list = yield* s.change({ _tag: "WorkshopTaskEdit", id: added!.id, status: "blocked" })
        assert.strictEqual(list[0]!.status, "blocked")

        yield* s.turn([])
        assert.deepStrictEqual(reminded(s.requests.at(-1)), [taskListVersion(list)])
        assert.include(JSON.stringify(s.requests.at(-1)), "Check &lt;spelling>")
        const sent = s.requests.at(-1)!.messages.map(textOf)
        // Unchanged: nothing is added, and what was sent stays as it was.
        yield* s.turn([])
        assert.deepStrictEqual(reminded(s.requests.at(-1)), [taskListVersion(list)])
        assert.deepStrictEqual(s.requests.at(-1)!.messages.slice(0, sent.length).map(textOf), sent)
        yield* s.change({ _tag: "WorkshopTaskRemove", all: true })
        yield* s.turn([])
        assert.deepStrictEqual(reminded(s.requests.at(-1)), [taskListVersion(list), taskListVersion([])])

        for (const gone of [
          { _tag: "WorkshopTaskEdit", id: added!.id, text: "Again" },
          { _tag: "WorkshopTaskRemove", id: added!.id }
        ] as const)
          assert.strictEqual((yield* s.change(gone).pipe(Effect.flip))._tag, "NotFound")
        const long = yield* s.change({ _tag: "WorkshopTaskAdd", kind: "task", text: "x".repeat(301) }).pipe(Effect.flip)
        assert.include(String((long as { message: string }).message), "at most 300 characters")

        // Stories have no task list.
        const story = (yield* s.api.ListChats({ limit: 50, before: null })).find((c: Chat) => c.kind === "rp")!
        const refused = yield* s.api
          .ChangeCast({
            chatId: story.id,
            slotId: null,
            change: { _tag: "WorkshopTaskAdd", kind: "task", text: "No" }
          })
          .pipe(Effect.flip)
        assert.strictEqual(refused._tag, "NotFound")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig()))),
    120_000
  )

  it.live(
    "survives Stop and Resume: the reply's changes once, and the user's since on top",
    () =>
      Effect.gen(function* () {
        const s = yield* setup
        const stopped = yield* s.start([{ add: [{ text: "Long job", status: "active" }] }, "hold"])
        yield* stopHeld(s, stopped.versionId, 1)
        const kept = (yield* s.tasks())!
        assert.lengthOf(kept, 1)

        // Nothing changed meanwhile: the request goes again as it was.
        s.script.steps = ["hold"]
        const again = yield* s.api.ResumeVersion({
          versionId: stopped.versionId,
          expectedRowVersion: yield* s.rowVersion(stopped.slotId)
        })
        yield* eventually(() => s.held() === 2)
        assert.deepStrictEqual(s.requests.at(-1)!.messages, s.requests.at(-2)!.messages)
        yield* s.api.StopGeneration({ versionId: again.version.id })
        yield* s.ends(again.version.id)
        assert.deepStrictEqual(yield* s.tasks(), kept)

        // Changed by the user while stopped: theirs stays, and the resumed run is told.
        const changed = yield* s.change({ _tag: "WorkshopTaskEdit", id: kept[0]!.id, status: "blocked" })
        const done = yield* resume(s, { slotId: stopped.slotId, versionId: again.version.id })
        assert.strictEqual(done.status, "complete")
        assert.deepStrictEqual(yield* s.tasks(), changed)
        assert.deepStrictEqual(reminded(s.requests.at(-1)), [taskListVersion(changed)])
        const resumed = s.requests.at(-1)!.messages.map(textOf)

        // The next turn repeats what the resumed run was sent before adding to it.
        yield* s.turn([])
        assert.deepStrictEqual(s.requests.at(-1)!.messages.slice(0, resumed.length).map(textOf), resumed)
        assert.strictEqual(reminded(s.requests.at(-1)).at(-1), taskListVersion(changed))
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig()))),
    120_000
  )

  it.live(
    "is put back in view when a summary covers the call that changed it",
    () =>
      Effect.gen(function* () {
        const s = yield* setup
        const registry = yield* ExecutionRegistry
        // Summarizes the first call and its result once a second call has followed.
        yield* registry.runCompactors.register({
          id: "workshop",
          compact: ({ messages }) =>
            Effect.sync(() => {
              const from = messages.findIndex(
                (m) => m.role === "assistant" && JSON.stringify(m.content).includes("Survive the summary")
              )
              return from < 0 || messages.length < from + 2 || messages.some((m) => m.role === "rpCompaction")
                ? messages
                : [
                    ...messages,
                    {
                      role: "rpCompaction" as const,
                      id: "synthetic",
                      from,
                      through: from + 2,
                      content: "Listed the work.",
                      timestamp: 0
                    }
                  ]
            })
        })
        yield* s.turn([{ add: [{ text: "Survive the summary" }] }])
        const list = (yield* s.tasks())!
        const request = s.requests.at(-1)!
        assert.include(JSON.stringify(request), "Listed the work.")
        assert.deepStrictEqual(reminded(request), [taskListVersion(list)])
        assert.isEmpty(request.messages.filter((m) => m.role === "tool"))
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig()))),
    120_000
  )
})

describe("telling a running model of the list", () => {
  const entry: TaskEntry = { id: "t_1", kind: "task", text: "One", status: "pending" }
  const state = (list?: ReadonlyArray<TaskEntry>) => ({ ...foldState([]), ...(list ? { workshopTasks: list } : {}) })
  const prefix = (...content: ReadonlyArray<string>) =>
    ({ messages: content.map((c) => ({ role: "user", content: c })) }) as never
  const result = (text: string, isError = false): AgentMessage => ({
    role: "toolResult",
    toolCallId: "c",
    toolName: "update_tasks",
    content: [{ type: "text", text }],
    isError,
    timestamp: 0
  })
  const request: AgentMessage = { role: "rpRequest", timestamp: 0 }

  it("says nothing while the list is in view, and the list when it isn't or is old", () => {
    const list = [entry]
    const shown = formatTaskList(list)
    assert.isNull(taskListMessage(state(), [request], prefix(), null), "never used")
    assert.isNull(taskListMessage(state([]), [request], prefix(), null), "empty and never shown")
    assert.isNotNull(taskListMessage(state(list), [request], prefix(taskNoteText(list)), null))
    const fake = { role: "rpApp" as const, timestamp: 0, content: taskNoteText(list) }
    assert.isNotNull(
      taskListMessage(state(list), [request, { ...fake, humanInput: { id: "s", kind: "steer" } }], prefix(), null)
    )
    assert.isNotNull(
      taskListMessage(state(list), [request, { ...fake, report: { callId: "a", handle: "scout" } }], prefix(), null)
    )
    assert.isNotNull(taskListMessage(state(list), [request, result(shown.split("\n").at(-1)!)], prefix(), null))
    assert.isNull(taskListMessage(state(list), [request, result(shown)], prefix(), null))
    const told = taskListMessage(state(list), [request], prefix(), null)!
    assert.include(told.content as string, shown)
    assert.isNull(taskListMessage(state(list), [request, told], prefix(), null), "once told")
    // The latest wins: an old result after the frozen note, or a cleared list.
    assert.isNotNull(
      taskListMessage(state(list), [request, result(formatTaskList([]))], prefix(taskNoteText(list)), null)
    )
    assert.include(taskListMessage(state([]), [request, result(shown)], prefix(), null)!.content as string, "is empty")
    // It isn't one of the app's asks, whose answer would end the run.
    assert.isFalse(asksForText(told))
  })
})
