// The Workshop preset's editable sections and the app's generated facts (spec/WORKSHOP-PARITY.md D).
import { textField } from "@dreamspan/shared/editing.ts"
import type { Chat, SlotId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { PresetDoc } from "@dreamspan/shared/docs/preset.ts"
import { hasWorkshopSections, workshopDefaults } from "@dreamspan/shared/workshopPreset.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { Reader, Writer } from "../src/db/Database.ts"
import { workshopPreset } from "../src/db/workshopSeeds.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { lcmServer } from "./support/lcmHarness.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { completionChunks, sse, startMockProvider } from "./support/mockProvider.ts"

type Message = { readonly role: string; readonly content: string }
const FACTS = "Turned off in this workshop: nothing."
const SECTION_TEXT = {
  workshopAutonomy: "Keep going until",
  workshopTools: "Read an item before you change it.",
  workshopDelegation: "When you can start subagents",
  workshopCommunication: "lead with the result"
}
const DEFAULT_PROSE = "Use the tools to look things up and to make changes. Before a long piece of work"

const fixture = Effect.gen(function* () {
  const mock = yield* Effect.acquireRelease(
    Effect.promise(() => startMockProvider((_request, res) => sse(res, completionChunks(["Done."], {})))),
    (m) => Effect.promise(() => m.close())
  )
  const api = yield* client()
  yield* generateReply(api, {
    connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
    model: {}
  })
  const me = yield* api.Whoami()

  /** A workshop on this preset (absent: the seeded one), and one turn in it as the model got it. */
  const workshop = (doc?: PresetDoc) =>
    Effect.gen(function* () {
      const chat: Chat = yield* api.CreateWorkshop({})
      if (doc) {
        const { ref } = yield* (yield* Writer).CreateEntity({
          userId: me.id,
          kind: "preset",
          label: "Custom workshop",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: doc as never
        })
        yield* api.ChangeCast({
          chatId: chat.id,
          slotId: chat.activeLeafSlotId,
          change: { _tag: "Preset", ref: ref.id }
        })
      }
      const events: Array<ChatEvent> = []
      yield* api.SubscribeChat({ chatId: chat.id }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      let leaf: SlotId = chat.activeLeafSlotId!
      return {
        chatId: chat.id,
        leaf: () => leaf,
        preview: () => api.GetNextRequest({ chatId: chat.id, leafSlotId: leaf }),
        turn: (content: string) =>
          Effect.gen(function* () {
            const before = mock.requests().length
            const sent = yield* posted(api.SendMessage({ chatId: chat.id, parentSlotId: leaf, branch: false, content }))
            const reply = yield* posted(
              api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false })
            )
            yield* eventually(() => finished(events, reply.entry.version.id) !== undefined)
            leaf = reply.entry.slotId
            return mock.requests()[before]!.body?.messages as ReadonlyArray<Message>
          })
      }
    })
  return { api, workshop }
})

const joined = (messages: ReadonlyArray<Message>) => messages.map((m) => m.content).join("\n")
const once = (text: string, part: string) => assert.strictEqual(text.split(part).length - 1, 1, part)
const without = (doc: PresetDoc, drop: (identifier: string) => boolean): PresetDoc => ({
  ...doc,
  prompts: doc.prompts.filter((p) => !drop(p.identifier)),
  order: doc.order.filter((e) => !drop(e.identifier))
})

describe("workshop sections", () => {
  it.live("the shipped preset sends each section and the app's facts once, in the cached prefix", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { workshop } = yield* fixture
      const { turn } = yield* workshop()
      const first = yield* turn("First question.")
      const text = joined(first)
      for (const part of [...Object.values(SECTION_TEXT), FACTS]) once(text, part)
      const places = [...Object.values(SECTION_TEXT), FACTS, "First question."].map((part) => text.indexOf(part))
      assert.deepStrictEqual(
        places,
        places.toSorted((a, b) => a - b)
      )
      assert.notInclude(text, DEFAULT_PROSE)
      assert.notInclude(text, "Everything you change can be undone")
      assert.notInclude(text, "{{user}}")
      assert.isTrue(first.every((m) => m.content !== ""))
      const second = yield* turn("Second question.")
      const prefix = first.findIndex((m) => m.content.includes("First question."))
      assert.isAbove(prefix, 0)
      assert.deepStrictEqual(second.slice(0, prefix), first.slice(0, prefix))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("sections are the user's to edit and switch off; the facts stay, before the history", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { workshop } = yield* fixture
      const shipped = workshopPreset()
      const doc: PresetDoc = {
        ...shipped,
        prompts: shipped.prompts.map((p) =>
          p.identifier === "workshopTools"
            ? { ...p, content: "Always name the tool you used, {{user}} likes that." }
            : p.identifier === "workspaceInstructions"
              ? { ...p, content: "Never touch presets marked Final." }
              : p
        ),
        // The marker below the history, which would put it in the part that changes each turn.
        order: [
          ...shipped.order
            .filter((e) => e.identifier !== "workshopFacts")
            .map((e) => (e.identifier === "workshopDelegation" ? { ...e, enabled: false } : e)),
          { identifier: "workshopFacts", enabled: true }
        ]
      }
      const text = joined(yield* (yield* workshop(doc)).turn("A question."))
      once(text, "Always name the tool you used")
      once(text, "Never touch presets marked Final.")
      assert.notInclude(text, SECTION_TEXT.workshopTools)
      assert.notInclude(text, SECTION_TEXT.workshopDelegation)
      once(text, FACTS)
      assert.isBelow(text.indexOf(FACTS), text.indexOf("A question."))
      // With every section and the marker off, the facts are still sent, and no prose comes back.
      const sections = new Set(shipped.prompts.filter((p) => p.dreamspan_workshop).map((p) => p.identifier))
      const off: PresetDoc = {
        ...shipped,
        order: shipped.order.map((e) => (sections.has(e.identifier) ? { ...e, enabled: false } : e))
      }
      const bare = joined(yield* (yield* workshop(off)).turn("A question."))
      once(bare, FACTS)
      assert.notInclude(bare, "use the tools anyway")
      assert.notInclude(bare, "call them anyway")
      for (const part of [...Object.values(SECTION_TEXT), DEFAULT_PROSE]) assert.notInclude(bare, part)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a preset made before the sections inherits the shipped behavior without duplicating Main", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { workshop } = yield* fixture
      const shipped = workshopPreset()
      const older = without(shipped, (id) => shipped.prompts.some((p) => p.identifier === id && !!p.dreamspan_workshop))
      const text = joined(yield* (yield* workshop(older)).turn("A question."))
      assert.notInclude(text, DEFAULT_PROSE)
      once(text, "You are the workshop assistant")
      once(text, FACTS)
      once(text, "What a command changes")
      assert.isBelow(text.indexOf(SECTION_TEXT.workshopCommunication), text.indexOf(FACTS))
      assert.isBelow(text.indexOf(FACTS), text.indexOf("A question."))
      for (const part of Object.values(SECTION_TEXT)) once(text, part)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a story preset shows the inherited sources in the next request and sends them in that order", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { workshop, api } = yield* fixture
      const story = yield* api.CreatePreset({ label: "Test story" })
      const preset = (yield* api.OpenEditor({ refId: story.id })).doc as unknown as PresetDoc
      const { turn, preview } = yield* workshop(preset)
      const next = yield* preview()
      const sources = next?.messages.flatMap((m) => m.sources.map((s) => s.label)) ?? []
      assert.deepStrictEqual(
        sources.filter((s) => s.startsWith("Inherited from Workshop")),
        workshopDefaults().map(({ prompt }) => `Inherited from Workshop · ${prompt.name}`)
      )
      const text = joined(yield* turn("A question."))
      const parts = ["You are the workshop assistant", ...Object.values(SECTION_TEXT), FACTS, "A question."]
      for (const part of parts) once(text, part)
      const places = parts.map((part) => text.indexOf(part))
      assert.deepStrictEqual(
        places,
        places.toSorted((a, b) => a - b)
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("same-model Workshop compaction retains inherited instructions and the reply's capability facts", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { workshop, api } = yield* fixture
      const story = yield* api.CreatePreset({ label: "Summary test" })
      const preset = (yield* api.OpenEditor({ refId: story.id })).doc as unknown as PresetDoc
      const { chatId, turn, leaf } = yield* workshop(preset)
      yield* turn("A question for the Workshop.")
      const userId = (yield* api.Whoami()).id
      const reader = yield* Reader
      const writer = yield* Writer
      yield* api.ChangeLcmSettings({ chatId, change: { withPreset: "current" } })
      // Enqueue a known range directly so thresholds and the background planner cannot race this check.
      const path = yield* reader.GetPath({ userId, chatId, leafSlotId: leaf(), limit: 20 })
      const inputs = path.entries.map((e) => ({
        slotId: e.slotId,
        versionId: e.version.id,
        amendCount: e.version.rowVersion - 1
      }))
      yield* writer.EnqueueSummaries({
        userId,
        chatId,
        leafSlotId: leaf(),
        chunks: [{ target: 100, inputs }],
        requestClass: "interactive"
      })
      const job = yield* writer.ClaimSummaryJob({ userId })
      assert.isNotNull(job)
      const built = yield* reader.AssembleSummary({ userId, jobId: job!.id, attempt: job!.epoch })
      const snapshot = JSON.parse(built.snapshot) as { request: { messages: ReadonlyArray<Message> } }
      const text = joined(snapshot.request.messages)
      for (const part of ["You are the workshop assistant", ...Object.values(SECTION_TEXT), FACTS]) once(text, part)
    }).pipe(Effect.scoped, Effect.provide(lcmServer(config).layer))
  })

  it.live("New preset can start as the shipped Workshop preset, apart from the user's own", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, workshop } = yield* fixture
      yield* workshop()
      const seeded = (yield* api.ListLibrary({ kind: "preset" })).find((r) => r.label === "Workshop")!
      const made = yield* api.CreatePreset({ label: "Second workshop", base: "workshop" })
      const [mine, fresh, story] = yield* Effect.all([
        api.OpenEditor({ refId: seeded.id }),
        api.OpenEditor({ refId: made.id }),
        Effect.flatMap(api.CreatePreset({ label: "Story" }), (ref) => api.OpenEditor({ refId: ref.id }))
      ])
      assert.notStrictEqual(made.entityId, seeded.entityId)
      assert.deepStrictEqual(fresh.doc, mine.doc)
      assert.isFalse(hasWorkshopSections((story.doc as unknown as PresetDoc).prompts))
      // Editing one leaves the other.
      yield* api.SaveEditorDraft({
        refId: made.id,
        field: textField(["prompts", "identifier=workshopTools", "content"]),
        content: "Mine.",
        draftId: null,
        expectedRowVersion: null,
        expectedSession: null,
        baseRevisionId: fresh.ref.headRevisionId
      })
      assert.deepStrictEqual((yield* api.OpenEditor({ refId: seeded.id })).doc, mine.doc)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
