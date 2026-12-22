// A workshop beside a story and the prompt presets that story really uses (spec/WORKSHOP-CARDS.md
// §2.1 point 4): get_cast names them where the chat only follows a default, and they are in view, so
// they are read and changed without asking. Synthetic data and a scripted loopback provider only.
import type { ServerResponse } from "node:http"
import { assert, describe, it } from "@effect/vitest"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { Chat, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Effect, Stream } from "effect"
import { projectToolOutput } from "../src/agent/javascript/results.ts"
import { toolDataBody } from "../src/agent/toolData.ts"
import { makeLibrarySight } from "../src/agent/librarySight.ts"
import { toolWriter } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { StorageError } from "../src/db/ops.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, outcome, posted, serverLayer, testConfig } from "./support/config.ts"
import { presetDoc } from "./support/docs.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { queryRolloutPayloads } from "./support/rolloutPayload.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

type Grants = ReadonlyArray<{ capability: string; mode: "off" | "ask" | "allow" }>
type Step = readonly [name: string, args: unknown]
interface Message {
  readonly role: string
  readonly content?: unknown
}

const TRIGGER = "Workshop task:"
const call = ([name, args]: Step, id: string) => [
  {
    id: "cmpl-tool",
    object: "chat.completion.chunk",
    model: "mock",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
        },
        finish_reason: null
      }
    ]
  },
  {
    id: "cmpl-tool",
    object: "chat.completion.chunk",
    model: "mock",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
  }
]

/** The story “Ledger”, following the account's preset (“Preset”), and what a test does beside it. */
const setup = Effect.gen(function* () {
  let steps: ReadonlyArray<Step> = []
  /** Run once, before the reply's call at this index goes out. */
  let between: { readonly at: number; readonly run: () => Promise<unknown> } | undefined
  const mock = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startMockProvider((request: Recorded, res: ServerResponse) => {
        const messages = (request.body as unknown as { messages: ReadonlyArray<Message> }).messages
        const from = messages.findLastIndex((m) => m.role === "user" && JSON.stringify(m.content).includes(TRIGGER))
        const done = messages.slice(from).filter((m) => m.role === "tool").length
        const step = from < 0 ? undefined : steps[done]
        const send = () => sse(res, step ? call(step, `call-${from}-${done}`) : completionChunks(["Done."], {}))
        if (!step || between?.at !== done) return send()
        const { run } = between
        between = undefined
        void run().then(send)
      })
    ),
    (m) => Effect.promise(() => m.close())
  )
  const api = yield* client()
  const story = yield* generateReply(api, {
    connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
    model: {}
  })
  const userId = (yield* api.Whoami()).id
  const writer = yield* Writer
  const preset = (label: string, text: string) =>
    writer
      .CreateEntity({
        userId,
        kind: "preset",
        label,
        subtitle: "",
        doc: presetDoc([
          { identifier: "main", content: text },
          { identifier: "chatHistory", content: "" }
        ]) as never,
        schemaVersion: 1,
        origin: "user",
        sourcePath: null
      })
      .pipe(Effect.map((made) => made.ref))
  const change = (value: CastChange, forkId?: ForkId) =>
    Effect.gen(function* () {
      const now = yield* api.GetChat({ chatId: story.chat.id })
      yield* api.ChangeCast({
        chatId: now.id,
        forkId: forkId ?? now.currentForkId,
        slotId: now.activeLeafSlotId,
        change: value
      })
    })
  /** One workshop reply making these calls. Every question is declined, and kept in `asked`. */
  const reply = (workshop: Chat, calls: ReadonlyArray<Step>) =>
    Effect.gen(function* () {
      steps = calls
      const events: Array<ChatEvent> = []
      const asked: Array<ApprovalPrompt> = []
      yield* api.SubscribeChat({ chatId: workshop.id }).pipe(
        Stream.runForEach((batch) =>
          Effect.gen(function* () {
            events.push(...batch)
            for (const event of batch)
              if (event._tag === "Steps")
                for (const step of event.steps)
                  if (step.kind === "tool" && step.approval) {
                    const prompt = step.approval
                    if (asked.some((a) => a.digest === prompt.digest && a.toolCallId === prompt.toolCallId)) continue
                    asked.push(prompt)
                    yield* api.AnswerToolApproval({
                      rolloutId: prompt.rolloutId,
                      toolCallId: prompt.toolCallId,
                      digest: prompt.digest,
                      answer: "deny"
                    })
                  }
          })
        ),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const chat = yield* api.GetChat({ chatId: workshop.id })
      const sent = yield* posted(
        api.SendMessage({
          chatId: chat.id,
          parentSlotId: chat.activeLeafSlotId,
          branch: false,
          content: `${TRIGGER} go on.`
        })
      )
      const { entry } = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false }))
      const versionId = entry.version.id as VersionId
      yield* eventually(() => finished(events, versionId) !== undefined)
      const transcript = yield* api.GetRunTranscript({ versionId })
      const results = transcript.entries
        .flatMap((e) => (e.role === "toolResult" ? [{ isError: e.isError, text: e.text }] : []))
        .slice(-calls.length)
      assert.lengthOf(results, calls.length)
      return { asked, results, versionId }
    }).pipe(Effect.scoped)
  const beside = (grants: Grants = [], forkId?: ForkId) =>
    api.CreateWorkshop({ attachTo: story.chat.id, ...(forkId ? { attachFork: forkId } : {}), grants })
  /** What the assistant is told of the story's setup. */
  const facts = (workshop: Chat) =>
    reply(workshop, [["get_cast", { chat: story.chat.id }]]).pipe(
      Effect.map(({ results }) => {
        assert.isFalse(results[0]!.isError, results[0]!.text)
        const { text } = results[0]!
        // A script calling the tool gets the same facts, unquoted.
        const script = projectToolOutput({
          callId: "child",
          output: { text, dataOnly: true },
          registerImage: () => undefined
        })
        assert.isTrue(script.ok)
        if (script.ok) assert.deepStrictEqual(JSON.parse(script.result.text), factsIn(text))
        return factsIn(text)
      })
    )
  const mainPrompt = (refId: RefId) =>
    Effect.map(
      api.OpenEditor({ refId }),
      ({ doc }) =>
        (doc as { prompts: ReadonlyArray<{ identifier: string; content: string }> }).prompts.find(
          (p) => p.identifier === "main"
        )!.content
    )
  /** Does this just before the next workshop reply's call at `at`, while that reply runs. */
  const midReply = <E>(at: number, change: Effect.Effect<unknown, E>) => {
    between = { at, run: () => Effect.runPromise(change) }
  }
  /** The story's next reply: what was sent, and how it ended. */
  const storyReply = Effect.gen(function* () {
    const before = mock.requests().length
    const now = yield* api.GetChat({ chatId: story.chat.id })
    const { entry } = yield* posted(
      api.Generate({ chatId: now.id, parentSlotId: now.activeLeafSlotId!, branch: false })
    )
    yield* eventually(() => finished(story.events, entry.version.id as VersionId) !== undefined)
    const { status } = finished(story.events, entry.version.id as VersionId)!
    return { sent: JSON.stringify(mock.requests().slice(before)), status, versionId: entry.version.id }
  })
  const storyRequest = Effect.map(storyReply, ({ sent }) => sent)
  return {
    mock,
    api,
    userId,
    story,
    preset,
    change,
    reply,
    midReply,
    beside,
    facts,
    mainPrompt,
    storyReply,
    storyRequest
  }
})

/** The library preset a reply's saved request was assembled with. */
const snapshotPreset = (dataDir: string, versionId: string) => {
  const [row] = queryRolloutPayloads<{ context_snapshot_json: string }>(
    dataDir,
    `SELECT p.rollout_id, p.context_snapshot_json, p.context_snapshot_blob FROM rollout_payloads p
     JOIN versions v ON v.rollout_id = p.rollout_id WHERE v.id = ?`,
    [versionId]
  )
  return (JSON.parse(row!.context_snapshot_json) as { inputs: { preset: { ref: string | null } } }).inputs.preset.ref
}

interface PresetFacts {
  readonly id?: string
  readonly entityId?: string
  readonly name?: string
  readonly from: string
  readonly builtIn?: boolean
  readonly revision?: string
  readonly note?: string
  readonly stages?: ReadonlyArray<string>
}
interface Facts {
  readonly preset: PresetFacts
  readonly stagePresets?: ReadonlyArray<PresetFacts>
  readonly model: { readonly model: string; readonly connection: string; readonly name: string; readonly from: string }
}
const factsIn = (text: string) => JSON.parse(toolDataBody(text)) as Facts

const editMain = (preset: string, text: string): Step => [
  "edit_preset",
  { preset, changes: [{ prompt: "main", text }] }
]

describe("the story's presets beside it", () => {
  it.live("names, reads and changes the preset an unlocked story follows, and asks for any other", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const { api, story } = f
      const followed = story.preset.ref
      const other = yield* f.preset("Other preset", "OTHER WORDS")
      const workshop = yield* f.beside()
      const told = yield* f.facts(workshop)
      assert.strictEqual(told.preset.id, followed.id)
      assert.strictEqual(told.preset.name, "Preset")
      assert.strictEqual(told.preset.from, "the account's current preset")
      assert.include(told.preset.note, "Other chats")
      assert.strictEqual(told.model.model, story.model.id)
      assert.strictEqual(told.model.connection, story.connection.id)
      assert.strictEqual(told.model.from, "the account's current model")
      // The side chat's own instructions say so, so the assistant needn't guess.
      const sent = JSON.stringify(f.mock.requests().at(-1)!.body)
      assert.include(sent, "The prompt presets the story uses now, like its cast and lorebooks, are yours to read")

      const before = yield* f.mainPrompt(followed.id)
      const own = yield* f.reply(workshop, [
        ["read_preset", { preset: followed.id }],
        editMain(followed.id, "EDITED BESIDE THE STORY"),
        ["list_revisions", { kind: "preset", item: followed.id }]
      ])
      assert.deepStrictEqual(
        own.results.map((r) => [r.isError, r.isError ? r.text : ""]),
        [
          [false, ""],
          [false, ""],
          [false, ""]
        ]
      )
      assert.lengthOf(own.asked, 0)
      assert.strictEqual(yield* f.mainPrompt(followed.id), "EDITED BESIDE THE STORY")
      assert.include(yield* f.storyRequest, "EDITED BESIDE THE STORY")
      const effect = (yield* api.ListRolloutEffects({ chatId: workshop.id }))[0]!
      yield* api.UndoRolloutEffect(effect)
      assert.strictEqual(yield* f.mainPrompt(followed.id), before)

      const outside = yield* f.reply(workshop, [["read_preset", { preset: other.id }]])
      assert.deepStrictEqual(
        outside.asked.map((a) => a.capability),
        ["library.presets"]
      )
      assert.isTrue(outside.results[0]!.isError)
      assert.notInclude(outside.results[0]!.text, "OTHER WORDS")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("keeps the story's own preset in reach with Presets off; Change your library off still blocks edits", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* f.change({ _tag: "Preset", ref: own.id })
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "off" }])
      const told = yield* f.facts(workshop)
      assert.strictEqual(told.preset.id, own.id)
      assert.strictEqual(told.preset.from, "this chat")
      assert.isUndefined(told.preset.note)
      const run = yield* f.reply(workshop, [
        ["read_preset", { preset: own.id }],
        editMain(own.id, "CHANGED WORDS"),
        // The account's preset isn't what this story uses.
        ["read_preset", { preset: f.story.preset.ref.id }]
      ])
      assert.lengthOf(run.asked, 0)
      assert.deepStrictEqual(
        run.results.map((r) => r.isError),
        [false, false, true],
        JSON.stringify(run.results)
      )
      assert.include(run.results[2]!.text, "is turned off in this workshop")
      assert.strictEqual(yield* f.mainPrompt(own.id), "CHANGED WORDS")

      const readOnly = yield* f.beside([{ capability: "library.write", mode: "off" }])
      const blocked = yield* f.reply(readOnly, [["read_preset", { preset: own.id }], editMain(own.id, "NOT ALLOWED")])
      assert.deepStrictEqual(
        blocked.results.map((r) => r.isError),
        [false, true]
      )
      assert.strictEqual(yield* f.mainPrompt(own.id), "CHANGED WORDS")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("says when the built-in Default applies, whether chosen or for want of a choice", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const workshop = yield* f.beside()
      yield* f.api.ChangeGenerationDefaults({ change: { preset: null } })
      const nothing = yield* f.facts(workshop)
      assert.isTrue(nothing.preset.builtIn)
      assert.isUndefined(nothing.preset.id)
      assert.strictEqual(nothing.preset.from, "the app, as nothing else is chosen")
      assert.include(nothing.preset.note, "create_preset")
      assert.include(nothing.preset.note, "change_chat")
      yield* f.api.ChangeGenerationDefaults({ change: { preset: f.story.preset.ref.id } })
      yield* f.change({ _tag: "Preset", ref: null })
      const locked = yield* f.facts(workshop)
      assert.isTrue(locked.preset.builtIn)
      assert.strictEqual(locked.preset.from, "this chat")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("lists a workflow stage's own preset, in view too, and a pinned version", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      const workshop = yield* f.beside()
      assert.isUndefined((yield* f.facts(workshop)).stagePresets, "stages following the main preset aren't listed")
      yield* f.change({
        _tag: "SlotPreset",
        scopeKey: "builtin:preset:agent",
        ref: agents.id,
        revision: agents.headRevisionId
      })
      const told = yield* f.facts(workshop)
      assert.strictEqual(told.preset.id, f.story.preset.ref.id)
      assert.lengthOf(told.stagePresets!, 1)
      const [stage] = told.stagePresets!
      assert.strictEqual(stage!.id, agents.id)
      assert.strictEqual(stage!.from, "this chat")
      assert.strictEqual(stage!.revision, agents.headRevisionId)
      assert.include(stage!.note, "saved version")
      assert.deepStrictEqual(stage!.stages, ["Game Master", "State Scribe"])
      const run = yield* f.reply(workshop, [
        ["read_preset", { preset: agents.id }],
        editMain(agents.id, "NEW AGENT WORDS"),
        ["read_preset", { preset: f.story.preset.ref.id }]
      ])
      assert.lengthOf(run.asked, 0)
      assert.isTrue(
        run.results.every((r) => !r.isError),
        JSON.stringify(run.results)
      )
      assert.strictEqual(yield* f.mainPrompt(agents.id), "NEW AGENT WORDS")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("reads the paired branch's preset, never another branch's", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
      const here = yield* f.preset("This branch", "HERE WORDS")
      const there = yield* f.preset("That branch", "THERE WORDS")
      yield* f.change({ _tag: "Preset", ref: here.id })
      const sibling = yield* f.api.CreateFork({
        chatId: now.id,
        fromForkId: now.currentForkId!,
        atSlotId: now.activeLeafSlotId!,
        name: "Sibling"
      })
      yield* f.change({ _tag: "Preset", ref: there.id }, sibling.fork.id)
      const workshop = yield* f.beside([], now.currentForkId!)
      assert.strictEqual((yield* f.facts(workshop)).preset.id, here.id)
      const run = yield* f.reply(workshop, [
        ["read_preset", { preset: here.id }],
        ["read_preset", { preset: there.id }]
      ])
      assert.lengthOf(run.asked, 1)
      assert.deepStrictEqual(
        run.results.map((r) => r.isError),
        [false, true]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("names what the story's request really uses: a connection's preset, but not in agent mode", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const forced = yield* f.preset("Connection preset", "CONNECTION WORDS")
      const account = yield* f.preset("Account preset", "ACCOUNT WORDS")
      yield* f.api.ChangeGenerationDefaults({ change: { preset: account.id } })
      const connection = (yield* f.api.ListConnections()).find((c) => c.id === f.story.connection.id)!
      yield* f.api.UpdateConnection({
        connectionId: connection.id,
        settings: {
          name: connection.name,
          baseUrl: connection.baseUrl,
          compat: connection.compat,
          cacheTtlS: connection.cacheTtlS,
          maxConcurrent: connection.maxConcurrent,
          presetOverrideRefId: forced.id,
          providerSettings: connection.providerSettings
        },
        expectedRowVersion: connection.rowVersion
      } as never)
      const workshop = yield* f.beside()
      const plain = yield* f.facts(workshop)
      assert.strictEqual(plain.preset.id, forced.id)
      assert.strictEqual(plain.preset.from, "the connection's own preset")
      assert.include(yield* f.storyRequest, "CONNECTION WORDS")

      yield* f.change({ _tag: "AgentEnabled", on: true })
      const agent = yield* f.facts(workshop)
      const sent = yield* f.storyRequest
      assert.include(sent, "ACCOUNT WORDS")
      assert.notInclude(sent, "CONNECTION WORDS")
      assert.strictEqual(agent.preset.id, account.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a workshop beside no story learns a preset's name only where it may open it", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const main = f.story.preset.ref
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      yield* f.change({ _tag: "SlotPreset", scopeKey: "builtin:preset:agent", ref: agents.id })
      const open = (mode?: "off" | "allow") =>
        f.api.CreateWorkshop({
          grants: [
            { capability: "chats.read", mode: "allow" },
            ...(mode ? [{ capability: "library.presets", mode }] : [])
          ]
        })
      const asking = yield* open()
      for (const workshop of [asking, yield* open("off")]) {
        const run = yield* f.reply(workshop, [["get_cast", { chat: f.story.chat.id }]])
        assert.lengthOf(run.asked, 0, "reading the cast doesn't ask about presets")
        const told = factsIn(run.results[0]!.text)
        assert.strictEqual(told.preset.id, main.id)
        assert.strictEqual(told.preset.from, "the account's current preset")
        assert.strictEqual(told.stagePresets![0]!.id, agents.id)
        assert.deepStrictEqual(told.stagePresets![0]!.stages, ["Game Master", "State Scribe"])
        for (const preset of [told.preset, told.stagePresets![0]!]) {
          assert.isUndefined(preset.name)
          assert.isUndefined(preset.entityId)
          assert.include(preset.note, "needs the user's permission")
        }
        assert.notInclude(run.results[0]!.text, main.entityId)
        assert.notInclude(run.results[0]!.text, "Agent preset")
      }
      const run = yield* f.reply(asking, [["read_preset", { preset: main.id }]])
      assert.deepStrictEqual(
        run.asked.map((a) => a.capability),
        ["library.presets"]
      )
      assert.isTrue(run.results[0]!.isError)

      const allowed = yield* f.facts(yield* open("allow"))
      assert.strictEqual(allowed.preset.name, "Preset")
      assert.strictEqual(allowed.preset.entityId, main.entityId)
      assert.strictEqual(allowed.stagePresets![0]!.name, "Agent preset")

      // Its own setup: a workshop's replies follow no workflow or connection preset.
      const own = yield* f.reply(asking, [["get_cast", { chat: asking.id }]])
      const cast = yield* f.api.GetCast({ chatId: asking.id, slotId: null })
      assert.strictEqual(factsIn(own.results[0]!.text).preset.id, cast.preset)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("follows the account's preset when the user switches it during the reply", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const first = f.story.preset.ref
      const second = yield* f.preset("Second preset", "SECOND WORDS")
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "off" }])
      const before = yield* f.mainPrompt(first.id)
      f.midReply(1, f.api.ChangeGenerationDefaults({ change: { preset: second.id } }))
      const run = yield* f.reply(workshop, [
        ["read_preset", { preset: first.id }],
        ["get_cast", { chat: f.story.chat.id }],
        ["read_preset", { preset: first.id }],
        editMain(first.id, "TOO LATE"),
        editMain(second.id, "IN TIME"),
        // The cast stays in view throughout.
        ["read_card", { card: "Mira" }]
      ])
      assert.strictEqual(factsIn(run.results[1]!.text).preset.id, second.id)
      assert.deepStrictEqual(
        run.results.map((result) => result.isError),
        [false, false, true, true, false, false],
        JSON.stringify(run.results)
      )
      assert.strictEqual(yield* f.mainPrompt(first.id), before)
      assert.strictEqual(yield* f.mainPrompt(second.id), "IN TIME")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  /** A workshop's view beside the story, made as a reply makes it. */
  const sightBeside = (
    f: Effect.Success<typeof setup>,
    workshop: Effect.Success<ReturnType<Effect.Success<typeof setup>["beside"]>>,
    over: Partial<Reader["Service"]> = {}
  ) =>
    Effect.gen(function* () {
      const story = yield* f.api.GetChat({ chatId: f.story.chat.id })
      const reader = { ...(yield* Reader), ...over } as Reader["Service"]
      const writer = yield* Writer
      const registries = yield* ExecutionRegistry
      const { userId } = f
      const make = makeLibrarySight({ reader, writer, registries, userId, chatId: workshop.id, rolloutId: "sight" })
      return make(
        {
          userId,
          chatId: workshop.id,
          forkId: workshop.currentForkId,
          leafSlotId: workshop.activeLeafSlotId,
          slotId: "unused" as SlotId,
          versionId: "unused" as VersionId,
          rolloutId: "sight",
          toolCallId: "call",
          storyAt: { chatId: story.id, forkId: story.currentForkId!, leafSlotId: story.activeLeafSlotId },
          reader,
          writer: toolWriter(writer),
          viewers: null,
          cache: new Map()
        },
        () => {}
      )
    })

  it.live("checks a write against the presets in use when it is made", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const first = f.story.preset.ref
      const second = yield* f.preset("Second preset", "SECOND WORDS")
      const sight = yield* sightBeside(f, yield* f.beside())
      // What the database worker checks a write with.
      assert.include((yield* sight.position!).refs, first.id)
      yield* f.api.ChangeGenerationDefaults({ change: { preset: second.id } })
      const { refs } = yield* sight.position!
      assert.include(refs, second.id)
      assert.notInclude(refs, first.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("keeps the story's cards and books in view when its presets can't be worked out", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const book = yield* f.api.CreateLorebook({ label: "Harbor" })
      yield* f.change({ _tag: "Lorebook", ref: book.id, active: true })
      const busy = new StorageError({ reason: "busy", operation: "ReadStoryWorkflow", message: "busy" })
      const sight = yield* sightBeside(f, yield* f.beside(), {
        ReadStoryWorkflow: (() => Effect.fail(busy)) as never
      })
      assert.isTrue(yield* sight.inView(f.story.mira.entityId))
      assert.isTrue(yield* sight.inView(book.entityId))
      assert.isFalse(yield* sight.inView(f.story.preset.ref.entityId))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a story whose workflow was deleted uses no preset, and says it needs another workflow", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const own = yield* f.preset("Story preset", "STORY WORDS")
      const workflow = yield* f.api.CreateWorkflow({ label: "Doomed", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      yield* f.change({ _tag: "Workflow", ref: workflow.id })
      yield* f.change({ _tag: "Preset", ref: own.id })
      yield* f.api.DeleteWorkflow({ refId: workflow.id })
      const refused = yield* f.storyReply
      assert.strictEqual(refused.status, "failed")
      assert.strictEqual(refused.sent, "[]")

      const workshop = yield* f.beside([{ capability: "library.presets", mode: "off" }])
      const run = yield* f.reply(workshop, [
        ["get_cast", { chat: f.story.chat.id }],
        ["read_preset", { preset: own.id }],
        ["read_preset", { preset: f.story.preset.ref.id }],
        ["read_card", { card: "Mira" }]
      ])
      assert.deepStrictEqual(
        run.results.map((result) => result.isError),
        [false, true, true, false]
      )
      const told = factsIn(run.results[0]!.text)
      assert.isUndefined(told.preset.id)
      assert.include(told.preset.note, "workflow is gone")
      assert.include(told.preset.note, "until another workflow is chosen")
      assert.isUndefined(told.stagePresets)
      assert.strictEqual(told.model.model, f.story.model.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  // Main has no slot binding of its own (db/workflowRefs.ts): one is refused, and one already stored is
  // passed over, by replies and by what the assistant is told.
  it.live("passes over a stored binding of the Main slot, as the story's replies do", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* setup
      const account = f.story.preset.ref
      const slotted = yield* f.preset("Slotted preset", "SLOTTED WORDS")
      const forced = yield* f.preset("Connection preset", "CONNECTION WORDS")
      const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
      const bind = (change: CastChange) =>
        outcome(f.api.ChangeCast({ chatId: now.id, forkId: now.currentForkId, slotId: now.activeLeafSlotId, change }))
      assert.strictEqual(
        yield* bind({ _tag: "SlotPreset", scopeKey: "builtin:preset:main", ref: slotted.id }),
        "NotFound"
      )
      const settings = (name: string, presetOverrideRefId: RefId | null) => ({
        name,
        baseUrl: `${f.mock.url}/v1`,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId,
        providerSettings: { toolLoading: "every" as const }
      })
      const other = yield* f.api.CreateConnection({ kind: "openai-chat", settings: settings("Other", null) })
      const model = yield* f.api.AddUserModel({ connectionId: other.id, key: "other-model", overrides: {} })
      const pick = formatModelSlotPick({ connection: other.id, model: model.id })
      assert.strictEqual(yield* bind({ _tag: "SlotModel", scopeKey: "builtin:model:main", picks: [pick] }), "NotFound")
      // Planted under another slot, then renamed in the database.
      yield* f.change({ _tag: "SlotPreset", scopeKey: "builtin:preset:agent", ref: slotted.id })
      yield* f.change({ _tag: "SlotModel", scopeKey: "builtin:model:agent", picks: [pick] })
      yield* f.api.SetSlotModelBinding({ scopeKey: "builtin:model:agent", picks: [pick] })
      yield* f.api.SetSlotPresetBinding({ scopeKey: "builtin:preset:agent", binding: { ref: slotted.id } })
      yield* fixtureSql(config.dataDir, [
        { sql: "DROP TRIGGER state_events_immutable", params: [] },
        {
          sql: `UPDATE state_events SET value_json = replace(value_json, ':agent', ':main')
                WHERE key IN ('slot.preset.binding', 'slot.model.binding')`,
          params: []
        },
        {
          sql: `UPDATE settings SET value_json = replace(value_json, ':agent', ':main')
 WHERE key LIKE '%slot%'`,
          params: []
        }
      ])
      const planted = yield* f.api.GetCast({ chatId: now.id, forkId: now.currentForkId, slotId: now.activeLeafSlotId })
      assert.property(planted.slotPresetBindings, "builtin:preset:main")
      assert.property(planted.slotModelBindings, "builtin:model:main")

      const workshop = yield* f.beside([{ capability: "library.presets", mode: "off" }])
      yield* f.change({ _tag: "AgentEnabled", on: true })
      const agent = yield* f.facts(workshop)
      assert.strictEqual(agent.preset.id, account.id)
      assert.strictEqual(snapshotPreset(config.dataDir, (yield* f.storyReply).versionId), account.id)

      yield* f.change({ _tag: "AgentEnabled", on: false })
      const connection = (yield* f.api.ListConnections()).find((c) => c.id === f.story.connection.id)!
      yield* f.api.UpdateConnection({
        connectionId: connection.id,
        settings: settings(connection.name, forced.id),
        expectedRowVersion: connection.rowVersion
      } as never)
      const plain = yield* f.facts(workshop)
      assert.strictEqual(plain.model.connection, connection.id)
      assert.strictEqual(plain.preset.id, forced.id)
      assert.strictEqual(plain.preset.from, "the connection's own preset")
      assert.strictEqual(snapshotPreset(config.dataDir, (yield* f.storyReply).versionId), forced.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
