// Note audiences end to end (spec/NOTE-AUDIENCES.md §5): what each stage of a workflow is sent and
// what its note tools answer, the user's changes, and branches. Synthetic notes, a mock provider.
import { assert, describe, it, layer } from "@effect/vitest"
import type { ChatId, EntityId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { canonicalJson, newCardNote, newChatNote } from "@dreamspan/shared/editing.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, outcome, posted, serverLayer, testConfig } from "./support/config.ts"
import { cardDoc } from "./support/docs.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { sse, startMockProvider } from "./support/mockProvider.ts"

const stage = (fields: Partial<WorkflowStage> & { readonly id: string; readonly name: string }): WorkflowStage => ({
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "agent",
  presetSlot: "agent",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  ...fields
})
const NOTE_TOOLS = ["list_notes", "edit_note", "switch_note"]
/** Writer, Researcher and a Scribe run by hand, every one on the same model and preset. */
const crew = (researcher = "Researcher"): WorkflowDoc => ({
  schema_version: WORKFLOW_SCHEMA_VERSION,
  description: "",
  slots: {
    models: [builtinModelSlot("main"), builtinModelSlot("agent")],
    presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
    tools: []
  },
  stages: [
    stage({ id: "researcher", name: researcher, builtinTools: NOTE_TOOLS, instructions: "STAGE_RESEARCHER" }),
    stage({ id: "reply", name: "Reply", kind: "reply", after: ["researcher"], modelSlot: "main", presetSlot: "main" }),
    stage({
      id: "scribe",
      name: "Scribe",
      after: ["reply"],
      blocking: false,
      trigger: "manual",
      instructions: "STAGE_SCRIBE"
    })
  ]
})

const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
  id: "chatcmpl-na",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason: finish }]
})
const toolCall = (id: string, name: string, args: unknown) => [
  chunk(
    {
      role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
    },
    null
  ),
  chunk({}, "tool_calls"),
  "[DONE]"
]

const makeNote = (
  userId: UserId,
  title: string,
  content: string,
  owner: { chat: ChatId } | { card: EntityId },
  fields = {}
) =>
  Effect.flatMap(Writer, (writer) =>
    writer.CreateEntity({
      userId,
      kind: "note",
      label: title,
      subtitle: "",
      doc: {
        ...("chat" in owner ? newChatNote(owner.chat, title) : newCardNote(owner.card, title)),
        content,
        ...fields
      } as never,
      schemaVersion: 1,
      origin: "user",
      sourcePath: null
    })
  ).pipe(Effect.map(({ ref }) => ref))

describe("the stages of a workflow", () => {
  it.live(
    "each is sent, and can list, read, switch and edit, only the notes it receives",
    () => {
      const requests: Array<{ readonly who: string; readonly text: string }> = []
      const results: Array<string> = []
      const script = [
        ["list_notes", {}],
        ["list_notes", { note: "Pacing" }],
        ["switch_note", { note: "Pacing", on: false }],
        ["edit_note", { note: "Pacing", content: "Rewritten" }],
        ["edit_note", { note: "Floor plan", content: "NEW FLOOR PLAN" }]
      ] as const
      return Effect.gen(function* () {
        let hold: Promise<void> | null = null
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              const messages = (req.body?.messages ?? []) as Array<{ role: string; content: unknown }>
              const text = JSON.stringify(messages)
              const who = text.includes("STAGE_RESEARCHER")
                ? "researcher"
                : text.includes("STAGE_SCRIBE")
                  ? "scribe"
                  : "writer"
              const done = messages.filter((m) => m.role === "tool")
              if (done.length === 0) requests.push({ who, text })
              const answer = () => {
                if (who === "writer")
                  return sse(res, [chunk({ role: "assistant", content: "Mira nods." }, "stop"), "[DONE]"])
                const next = who === "researcher" ? script[done.length] : undefined
                if (next) return sse(res, toolCall(`c_${done.length}`, next[0], next[1]))
                if (who === "researcher") results.push(...done.map((m) => JSON.stringify(m.content)))
                sse(res, toolCall("fin", "finish_stage", { brief: "nothing found" }))
              }
              if (who === "writer" && hold) void hold.then(answer)
              else answer()
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const reader = yield* Reader
        const userId = (yield* api.Whoami()).id as UserId
        const workflow = yield* api.CreateWorkflow({ label: "Crew", doc: crew() })
        const agent = (id: string) => `${workflow.id}/${id}`
        const ids: Record<string, EntityId> = {}
        const { chat, version, events } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          model: { tools: true },
          before: (chat) =>
            Effect.gen(function* () {
              const change = (change: Parameters<typeof api.ChangeCast>[0]["change"]) =>
                api.ChangeCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: chat.activeLeafSlotId, change })
              yield* change({ _tag: "Workflow", ref: workflow.id })
              for (const [title, content, agents] of [
                ["Pacing", "PACING TEXT", ["main"]],
                ["Floor plan", "FLOOR PLAN TEXT", [agent("researcher")]],
                ["Minutes", "MINUTES TEXT", [agent("scribe")]],
                ["World", "WORLD TEXT", null]
              ] as const) {
                const note = yield* makeNote(userId, title, content, { chat: chat.id }, { agent_editable: true })
                ids[title] = note.entityId
                yield* change({ _tag: "NoteAudience", entityId: note.entityId, agents })
                yield* change({ _tag: "Note", entityId: note.entityId, active: true })
              }
            })
        })
        assert.strictEqual(version.status, "complete")
        const sent = (who: string) => requests.filter((r) => r.who === who).at(-1)!.text
        const has = (who: string) =>
          ["PACING TEXT", "FLOOR PLAN TEXT", "MINUTES TEXT", "WORLD TEXT"].filter((t) => sent(who).includes(t))
        assert.deepStrictEqual(has("researcher"), ["FLOOR PLAN TEXT", "WORLD TEXT"])
        assert.deepStrictEqual(has("writer"), ["PACING TEXT", "WORLD TEXT"])

        assert.strictEqual(results.length, 5)
        assert.include(results[0], "Floor plan")
        assert.include(results[0], "World")
        assert.notInclude(results[0], "Pacing")
        assert.notInclude(results[0], "Minutes")
        for (const refused of results.slice(1, 4)) assert.include(refused, "No note is called “Pacing”")
        assert.include(results[4], "Changed “Floor plan”")

        // A stage run by hand reads the same branch state.
        assert.isTrue((yield* api.RunSidecar({ versionId: version.id, stageId: "scribe" })).started)
        yield* eventually(() => requests.some((r) => r.who === "scribe"))
        assert.deepStrictEqual(has("scribe"), ["MINUTES TEXT", "WORLD TEXT"])

        // The write itself checks again, for a note taken from the agent after its tool read it.
        let release!: () => void
        hold = new Promise((resolve) => (release = resolve))
        const user = yield* posted(
          api.SendMessage({ chatId: chat.id, parentSlotId: version.slotId, branch: false, content: "Go on." })
        )
        const next = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: user.entry.slotId, branch: false }))
        yield* eventually(() => requests.filter((r) => r.who === "writer").length === 2)
        const { rolloutId } = yield* reader.RolloutMaterial({ userId, versionId: next.entry.version.id })
        const apply = (toolCallId: string, note: string, noteAgent: string | undefined, key: string, value = {}) =>
          outcome(
            writer.ApplyRolloutEffect({
              userId,
              rolloutId,
              toolCallId,
              events: [{ key, value: { note: ids[note]!, ...value } } as never],
              result: "ok",
              ...(noteAgent === undefined ? {} : { noteAgent })
            })
          )
        assert.strictEqual(yield* apply("w1", "Pacing", agent("researcher"), "note.deactivate"), "NotFound")
        assert.strictEqual(yield* apply("w2", "Pacing", undefined, "note.deactivate"), "NotFound")
        assert.strictEqual(yield* apply("w3", "Pacing", "main", "note.deactivate"), "ok")
        assert.strictEqual(yield* apply("w4", "World", undefined, "note.deactivate"), "ok")
        // An agent that may write a note still can't say who receives it.
        assert.notStrictEqual(yield* apply("w5", "Pacing", "main", "note.audience", { agents: null }), "ok")
        release()
        yield* eventually(() => finished(events, next.entry.version.id)?.status === "complete")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    },
    60_000
  )
})

const setup = Effect.gen(function* () {
  const api = yield* client()
  const writer = yield* Writer
  const reader = yield* Reader
  const userId = (yield* api.Whoami()).id as UserId
  const card = (yield* writer.CreateEntity({
    userId,
    kind: "card",
    label: "Mira",
    subtitle: "",
    doc: cardDoc("Mira"),
    schemaVersion: 1,
    origin: "user",
    sourcePath: null
  })).ref
  const workflow = yield* api.CreateWorkflow({ label: "Crew", doc: crew() })
  const newChat = Effect.gen(function* () {
    const made = yield* writer.CreateChat({
      userId,
      kind: "rp",
      status: "active",
      title: "Crewed",
      participants: [card.entityId],
      greeting: null
    })
    const first = yield* posted(
      api.SendMessage({ chatId: made.id, parentSlotId: null, branch: false, content: "Morning." })
    )
    const at = { chatId: made.id, forkId: made.currentForkId as ForkId, slotId: first.entry.slotId as SlotId }
    yield* api.ChangeCast({ ...at, change: { _tag: "Workflow", ref: workflow.id } })
    return at
  })
  const at = yield* newChat
  type At = typeof at
  const change = (change: Parameters<typeof api.ChangeCast>[0]["change"], where: At = at) =>
    api.ChangeCast({ ...where, change })
  const audience = (
    entityId: EntityId,
    agents: ReadonlyArray<string> | null,
    expected?: ReadonlyArray<string> | null,
    where: At = at
  ) =>
    change({ _tag: "NoteAudience", entityId, agents, ...(expected === undefined ? {} : { expected }) } as never, where)
  const shown = (entityId: EntityId, where: At = at) =>
    api.ListChatNotes(where).pipe(Effect.map((notes) => notes.find((n) => n.ref.entityId === entityId)!))
  const researcher = `${workflow.id}/researcher`
  const scribe = `${workflow.id}/scribe`
  return { api, writer, reader, userId, card, workflow, at, newChat, change, audience, shown, researcher, scribe }
})

layer(serverLayer(testConfig()), { excludeTestServices: true, timeout: "120 seconds" })("the user's changes", (it) => {
  it.effect("a note is made on for its first agents, the audience before the switch", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const own = yield* h.api.CreateChatNote({
        chatId: h.at.chatId,
        forkId: h.at.forkId,
        title: "Checklist",
        use: { slotId: h.at.slotId, agents: [h.researcher] }
      })
      const ofCard = yield* h.api.CreateCardNote({
        cardRefId: h.card.id,
        title: "Voice",
        chatNote: h.at,
        use: { agents: ["main"] }
      })
      const events = yield* h.reader.StateEventsAt({ userId: h.userId, ...h.at })
      for (const [ref, agents] of [
        [own, [h.researcher]],
        [ofCard, ["main"]]
      ] as const) {
        const note = yield* h.shown(ref.entityId)
        assert.isTrue(note.active)
        assert.deepStrictEqual(note.agents, agents)
        const keys = events.flatMap((e) =>
          (e.data.value as { note?: string }).note === ref.entityId ? [e.data.key as string] : []
        )
        assert.deepStrictEqual(keys, ["note.audience", "note.activate"])
      }
      assert.deepStrictEqual((yield* h.shown(own.entityId)).recipients, [
        { id: h.researcher, name: "Researcher", workflow: "Crew" }
      ])
      // Refused whole: an unknown agent leaves no note behind.
      const before = (yield* h.api.ListChatNotes(h.at)).length
      assert.strictEqual(
        yield* outcome(
          h.api.CreateChatNote({
            chatId: h.at.chatId,
            forkId: h.at.forkId,
            title: "Stray",
            use: { slotId: h.at.slotId, agents: [`${h.workflow.id}/nobody`] }
          })
        ),
        "NotFound"
      )
      assert.strictEqual((yield* h.api.ListChatNotes(h.at)).length, before)
    })
  )

  it.effect("only agents of the chat's workflow, or ones the note already had, can be chosen", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(h.userId, "Plan", "x", { chat: h.at.chatId })).entityId
      const other = yield* h.api.CreateWorkflow({ label: "Other", doc: crew() })
      assert.strictEqual(yield* outcome(h.audience(note, [`${other.id}/researcher`])), "NotFound")
      yield* h.audience(note, [h.researcher, "main"])
      // Another workflow with the same stage ids: nobody new receives it, and the assignment stays.
      yield* h.change({ _tag: "Workflow", ref: other.id })
      const kept = yield* h.shown(note)
      assert.deepStrictEqual(kept.agents, [h.researcher, "main"])
      assert.deepStrictEqual(kept.recipients?.[0], { id: h.researcher, name: "Researcher", workflow: "Crew" })
      yield* h.audience(note, ["main"])
      yield* h.audience(note, [h.researcher, "main"], ["main"])
      yield* h.audience(note, [`${other.id}/researcher`])
    })
  )

  it.effect("renaming a stage keeps its notes, and a removed one keeps its name", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(h.userId, "Plan", "x", { chat: h.at.chatId })).entityId
      yield* h.audience(note, [h.researcher])
      const save = (doc: WorkflowDoc) =>
        Effect.gen(function* () {
          const { ref } = yield* h.api.OpenEditor({ refId: h.workflow.id as RefId })
          yield* h.writer.EditRef({
            userId: h.userId,
            refId: h.workflow.id as RefId,
            expectedRowVersion: ref.rowVersion,
            doc: doc as never,
            message: null,
            commitDraft: null
          })
        })
      yield* save(crew("Archivist"))
      assert.strictEqual((yield* h.shown(note)).recipients?.[0]?.name, "Archivist")
      const doc = crew("Archivist")
      yield* save({
        ...doc,
        stages: doc.stages
          .filter((s) => s.id !== "researcher")
          .map((s) => ({ ...s, after: s.after.filter((a) => a !== "researcher") }))
      })
      const gone = yield* h.shown(note)
      assert.deepStrictEqual(gone.agents, [h.researcher])
      assert.strictEqual(gone.recipients?.[0]?.name, "Archivist")
    })
  )

  it.effect("an old undo doesn't replace a newer choice", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(h.userId, "Plan", "x", { chat: h.at.chatId })).entityId
      yield* h.audience(note, [h.researcher, "main"])
      yield* h.audience(note, ["main"], [h.researcher, "main"])
      yield* h.audience(note, null, ["main"])
      assert.strictEqual(yield* outcome(h.audience(note, [h.researcher, "main"], ["main"])), "EditRefused")
      assert.isNull((yield* h.shown(note)).agents)
    })
  )

  it.effect("a card note's audience is this chat's alone, apart from its switch", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(h.userId, "Voice", "x", { card: h.card.entityId })).entityId
      const elsewhere = yield* h.newChat
      yield* h.audience(note, [h.scribe])
      yield* h.change({ _tag: "Note", entityId: note, active: true })
      yield* h.change({ _tag: "Note", entityId: note, active: false })
      assert.deepStrictEqual((yield* h.shown(note)).agents, [h.scribe])
      assert.isNull((yield* h.shown(note, elsewhere)).agents)
    })
  )

  it.effect("the replacement of a moved passage reaches every agent, whatever is asked", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(
        h.userId,
        "Rest",
        "x",
        { card: h.card.entityId },
        {
          move_group: "g",
          replaces: { kind: "card_field", field: "description" }
        }
      )).entityId
      assert.strictEqual(yield* outcome(h.audience(note, ["main"])), "EditRefused")
      assert.isNull((yield* h.shown(note)).agents)
    })
  )

  it.effect("a branch keeps its own audience, and Branch from here offers a later one", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(h.userId, "Plan", "x", { chat: h.at.chatId })).entityId
      yield* h.audience(note, [h.researcher])
      const second = yield* posted(
        h.api.SendMessage({ chatId: h.at.chatId, parentSlotId: h.at.slotId, branch: false, content: "Noon." })
      )
      const later = { ...h.at, slotId: second.entry.slotId as SlotId }
      yield* h.audience(note, ["main"], undefined, later)
      const from = { userId: h.userId, chatId: h.at.chatId, fromForkId: h.at.forkId, atSlotId: h.at.slotId }
      const preview = yield* h.reader.PreviewForkNotes(from)
      const row = preview.notes.find((n) => n.note === note)!
      assert.deepStrictEqual([row.then.recipients, row.now.recipients], [["Researcher"], ["Writer"]])
      for (const [choice, agents] of [
        ["then", [h.researcher]],
        ["now", ["main"]]
      ] as const) {
        const { fork } = yield* h.writer.CreateFork({
          ...from,
          notes: { comparison: canonicalJson(preview), choices: [{ note, choice }] }
        })
        const there = { ...h.at, forkId: fork.id }
        assert.deepStrictEqual((yield* h.shown(note, there)).agents, agents)
        yield* h.audience(note, [h.scribe], undefined, there)
      }
      assert.deepStrictEqual((yield* h.shown(note, later)).agents, ["main"])
    })
  )

  it.effect("a card forked for this chat takes its notes' audiences to their copies", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const note = (yield* makeNote(h.userId, "Voice", "x", { card: h.card.entityId })).entityId
      yield* h.audience(note, [h.scribe])
      yield* h.change({ _tag: "Note", entityId: note, active: true })
      yield* h.api.ForkCardForChat({
        chatId: h.at.chatId,
        forkId: h.at.forkId,
        slotId: h.at.slotId,
        entityId: h.card.entityId,
        name: "Mira (crew)",
        nickname: "",
        characterVersion: ""
      })
      const copy = (yield* h.api.ListChatNotes(h.at)).find((n) => n.doc["title"] === "Voice")!
      assert.notStrictEqual(copy.ref.entityId, note)
      assert.deepStrictEqual(copy.agents, [h.scribe])
      assert.isTrue(copy.active)
    })
  )

  it.effect("merging another chat never widens who receives its notes", () =>
    Effect.gen(function* () {
      const h = yield* setup
      const source = yield* h.newChat
      const guest = (yield* h.writer.CreateEntity({
        userId: h.userId,
        kind: "card",
        label: "Wren",
        subtitle: "",
        doc: cardDoc("Wren"),
        schemaVersion: 1,
        origin: "user",
        sourcePath: null
      })).ref
      yield* h.change({ _tag: "Join", entityId: guest.entityId }, source)
      const own = (yield* makeNote(h.userId, "Plan", "x", { chat: source.chatId })).entityId
      // On in every chat its card is in: it comes with the card, without being ticked.
      const carried = (yield* makeNote(h.userId, "Whisper", "x", { card: guest.entityId }, { on_by_default: true }))
        .entityId
      yield* h.audience(own, [h.researcher], undefined, source)
      yield* h.change({ _tag: "Note", entityId: own, active: true }, source)
      yield* h.audience(carried, [h.scribe], undefined, source)
      const request = {
        chatId: h.at.chatId,
        forkId: h.at.forkId,
        at: h.at.slotId,
        source: { chatId: source.chatId, forkId: source.forkId },
        includeLeftOut: false
      }
      const preview = yield* h.reader.PreviewChatMerge({ userId: h.userId, ...request })
      yield* h.writer.MergeChat({
        userId: h.userId,
        ...request,
        title: "Joined",
        framing: null,
        digest: preview.digest,
        notes: [preview.notes!.find((n) => n.notes.includes(own))!.id]
      })
      const chat = yield* h.api.GetChat({ chatId: h.at.chatId })
      const notes = yield* h.api.ListChatNotes({ ...h.at, slotId: chat.activeLeafSlotId })
      const byTitle = (title: string) => notes.find((n) => n.doc["title"] === title)
      assert.notStrictEqual(byTitle("Plan")!.ref.entityId, own)
      assert.deepStrictEqual(byTitle("Plan")!.agents, [h.researcher])
      assert.isTrue(byTitle("Whisper")!.active)
      assert.deepStrictEqual(byTitle("Whisper")!.agents, [h.scribe])
      const state = foldState(yield* h.reader.StateEventsAt({ userId: h.userId, ...h.at }))
      assert.isUndefined(state.noteAudiences?.[carried])
    })
  )
})
