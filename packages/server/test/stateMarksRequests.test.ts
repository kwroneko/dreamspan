// Swipes use the current branch settings and only the messages before the target.
// All transports are synthetic loopback recorders. Mute changes automatic speaker selection,
// not the bytes for a speaker explicitly picked by the user.
import { assert, it } from "@effect/vitest"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { type ForkId, type SlotId } from "@dreamspan/shared/chat.ts"
import { newChatNote, textField } from "@dreamspan/shared/editing.ts"
import { Effect } from "effect"
import { Writer } from "../src/db/Database.ts"
import { importStPreset } from "../src/formats/preset.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { cardDoc } from "./support/docs.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { loreBook, loreEntry } from "./support/loreFixtures.ts"
import { completionChunks, sse, startMockProvider } from "./support/mockProvider.ts"

for (const kind of ["cast", "mute", "notes", "model", "preset", "lorebooks", "settings"] as const) {
  it.live(
    `swipes before and after a ${kind} change use the expected request inputs`,
    () => {
      const config = testConfig()
      return Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider((_request, res) => sse(res, completionChunks(["Noted."], {})))),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const events: ChatEvent[] = []
        const { chat, version } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          model: {},
          characters: ["Wren"],
          events
        })
        const chatId = chat.id
        const forkId = chat.currentForkId as ForkId
        const n = version.slotId as SlotId
        const cast = yield* api.GetCast({ chatId, forkId, slotId: n })
        const mira = cast.cards.find((c) => c.name === "Mira")!.entityId
        const wren = cast.cards.find((c) => c.name === "Wren")!.entityId
        const beforeN = mock.requests().at(-1)!.raw
        const next = yield* posted(
          api.Generate({ chatId, forkId, parentSlotId: n, branch: false, speakerEntityId: mira })
        )
        yield* eventually(() => finished(events, next.entry.version.id) !== undefined)
        const beforeNext = mock.requests().at(-1)!.raw
        const userId = (yield* api.Whoami()).id
        const writer = yield* Writer
        const entity = (kind: "card" | "note" | "preset" | "lorebook", doc: object) =>
          writer.CreateEntity({
            userId,
            kind,
            label: "Marker fixture",
            subtitle: "",
            doc: doc as never,
            schemaVersion: 1,
            origin: "user",
            sourcePath: null
          })
        let change: CastChange
        let key: string
        switch (kind) {
          case "cast": {
            const added = yield* entity("card", { ...cardDoc("Keeper"), description: "CAST-SENTINEL" })
            change = { _tag: "Join", entityId: added.entityId }
            key = "participant.join"
            break
          }
          case "mute":
            change = { _tag: "Presence", entityId: wren, present: false }
            key = "presence.set"
            break
          case "notes": {
            const note = yield* entity("note", { ...newChatNote(chatId, "Marker fixture"), content: "NOTE-SENTINEL" })
            change = { _tag: "Note", entityId: note.entityId, active: true }
            key = "note.activate"
            break
          }
          case "model": {
            const defaults = yield* api.GetGenerationDefaults()
            const model = yield* api.AddUserModel({
              connectionId: defaults.model!.connection,
              key: "marker-model",
              overrides: {}
            })
            change = { _tag: "Model", connection: defaults.model!.connection, model: model.id }
            key = "model.binding"
            break
          }
          case "preset": {
            const preset = yield* entity(
              "preset",
              importStPreset(JSON.stringify({ main_prompt: "PRESET-SENTINEL" })).document!
            )
            change = { _tag: "Preset", ref: preset.ref.id }
            key = "preset.binding"
            break
          }
          case "lorebooks": {
            const book = yield* entity(
              "lorebook",
              loreBook([loreEntry({ constant: true, content: "LORE-SENTINEL" })]).document
            )
            change = { _tag: "Lorebook", ref: book.ref.id, active: true }
            key = "lorebook.attach"
            break
          }
          case "settings":
            change = { _tag: "CardsRotation", on: true }
            key = "cards.rotation"
            break
        }
        yield* api.ChangeCast({ chatId, forkId, slotId: n, change })
        const marks = yield* api.GetStateMarks({ chatId, forkId, slotId: next.entry.slotId, keys: [key] })
        assert.isTrue(marks.events.some((e) => e.slotId === n && e.key === key))
        const regenerate = (slotId: SlotId) =>
          Effect.gen(function* () {
            const page = yield* api.ReadPath({ chatId, forkId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 20 })
            const entry = page.entries.find((e) => e.slotId === slotId)!
            const reply = yield* api.Regenerate({ slotId, forkId, expectedRowVersion: entry.rowVersion })
            yield* eventually(() => finished(events, reply.version.id) !== undefined)
            assert.strictEqual(finished(events, reply.version.id)!.status, "complete")
            return mock.requests().at(-1)!.raw
          })
        const afterNext = yield* regenerate(next.entry.slotId)
        const afterN = yield* regenerate(n)
        if (process.env.STATE_MARK_REQUESTS_OUTPUT)
          writeFileSync(
            join(process.env.STATE_MARK_REQUESTS_OUTPUT, `${kind}.json`),
            JSON.stringify({ beforeN, beforeNext, afterNext, afterN }, null, 2)
          )
        if (kind === "mute") {
          assert.deepStrictEqual(afterNext, beforeNext)
          assert.include((yield* api.GetCast({ chatId, forkId, slotId: n })).absent, wren)
        } else assert.notDeepEqual(afterNext, beforeNext)
        if (kind === "model") {
          assert.strictEqual(JSON.parse(afterN!).model, "marker-model")
          assert.deepStrictEqual(JSON.parse(afterN!).messages, JSON.parse(beforeN!).messages)
        } else if (kind === "cast" || kind === "notes") {
          assert.include(afterNext, kind === "cast" ? "CAST-SENTINEL" : "NOTE-SENTINEL")
          assert.strictEqual(afterN, beforeN)
        } else if (kind === "mute") assert.strictEqual(afterN, beforeN)
        else {
          assert.notStrictEqual(afterN, beforeN)
          if (kind !== "settings") {
            const sentinel = kind === "lorebooks" ? "LORE" : kind.toUpperCase()
            for (const raw of [afterN, afterNext]) assert.include(raw, sentinel + "-SENTINEL")
          }
        }
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    },
    120_000
  )
}

for (const modelKey of ["deepseek/deepseek-r1", "google/gemini-4-neon"]) {
  it.live(`${modelKey} uses current notes at the tip and preceding notes on earlier swipes and Continue`, () =>
    Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() => startMockProvider((_request, res) => sse(res, completionChunks(["ORIGINAL-REPLY"], {})))),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { chat, version, events } = yield* generateReply(api, {
        connection: { kind: "openrouter", baseUrl: `${mock.url}/v1`, apiKey: "sk-or-test-0000" },
        modelKey,
        model: {}
      })
      const chatId = chat.id
      const forkId = chat.currentForkId!
      const slotId = version.slotId
      const at = { chatId, forkId, slotId }
      const note = yield* api.CreateChatNote({ chatId, forkId, title: "Note", use: { slotId, agents: null } })
      const save = (content: string, chatNote = at, commit = true) =>
        Effect.gen(function* () {
          const opened = yield* api.OpenEditor({ refId: note.id, chatNote })
          const draft = yield* api.SaveEditorDraft({
            refId: note.id,
            scope: opened.chatNote!.scope,
            field: textField(["content"]),
            content,
            draftId: null,
            expectedRowVersion: null,
            expectedSession: null,
            baseRevisionId: opened.ref.headRevisionId
          })
          if (!commit) return
          yield* api.CommitEditorDrafts({
            refId: note.id,
            chatNote,
            expectedRowVersion: opened.ref.rowVersion,
            fields: [{ field: draft.key.field, draftId: draft.id, expectedRowVersion: draft.rowVersion }],
            message: null
          })
        })
      const swipe = (target: SlotId, expected: string | null, carry = false, branch = forkId) =>
        Effect.gen(function* () {
          const page = yield* api.ReadPath({
            chatId,
            forkId: branch,
            leafSlotId: null,
            range: { _tag: "Bottom" },
            limit: 10
          })
          const entry = page.entries.find((e) => e.slotId === target)!
          const args = { forkId: branch, expectedRowVersion: entry.rowVersion }
          const reply = carry
            ? yield* api.ContinueVersion({ ...args, versionId: entry.version.id })
            : yield* api.Regenerate({ ...args, slotId: target })
          yield* eventually(() => finished(events, reply.version.id) !== undefined)
          assert.strictEqual(finished(events, reply.version.id)!.status, "complete")
          const run = yield* api.GetRunContext({ versionId: reply.version.id })
          const sent = mock.requests().at(-1)!.raw!
          for (const raw of [JSON.stringify(run.messages.map((m) => m.content)), sent]) {
            assert.notInclude(raw, "LATER-MESSAGE")
            if (!carry && target === slotId) assert.notInclude(raw, "ORIGINAL-REPLY")
            assert.deepStrictEqual(raw.match(/SAVED-NOTE-\d/g) ?? [], expected ? [expected] : [])
          }
        })
      yield* save("SAVED-NOTE-1")
      yield* swipe(slotId, "SAVED-NOTE-1")
      yield* swipe(slotId, "SAVED-NOTE-1")
      yield* swipe(slotId, "SAVED-NOTE-1", true)
      const side = (yield* api.CreateFork({ chatId, fromForkId: forkId, atSlotId: slotId })).fork
      // This reply starts with note revision 1. Edit the note while the reply is
      // last, then send a user message. The very same reply is now historical.
      const next = yield* posted(api.Generate({ chatId, forkId, parentSlotId: slotId, branch: false }))
      yield* eventually(() => finished(events, next.entry.version.id) !== undefined)
      const second = next.entry.slotId
      yield* save("SAVED-NOTE-2", { ...at, slotId: second })
      yield* swipe(second, "SAVED-NOTE-2")
      const later = yield* posted(
        api.SendMessage({ chatId, forkId, parentSlotId: second, branch: false, content: "LATER-MESSAGE", reply: false })
      )
      const there = { ...at, slotId: later.entry.slotId }
      yield* swipe(second, "SAVED-NOTE-1")
      yield* swipe(second, "SAVED-NOTE-1", true)
      // The note was first enabled after the original reply.
      yield* swipe(slotId, null)
      // Current access restrictions still govern delivery of historical text.
      const writer = yield* Writer
      const userId = (yield* api.Whoami()).id
      const audience = (agents: string[] | null) =>
        writer.AddStateEvent({
          ...there,
          userId,
          scope: null,
          versionId: null,
          data: { key: "note.audience", value: { note: note.entityId, agents } }
        })
      yield* audience(["other/stage"])
      yield* swipe(second, null)
      yield* audience(null)
      yield* save("SAVED-NOTE-3", there, false)
      yield* swipe(second, "SAVED-NOTE-1")
      // A historical request that read a different revision leaves the live draft
      // alone. The next reply at the end of the branch still receives it.
      const current = yield* api.OpenEditor({ refId: note.id, chatNote: there })
      assert.strictEqual(current.doc.content, "SAVED-NOTE-2")
      assert.strictEqual(current.drafts.find((d) => d.status === "active")?.content, "SAVED-NOTE-3")
      const fresh = yield* posted(api.Generate({ chatId, forkId, parentSlotId: there.slotId, branch: false }))
      yield* eventually(() => finished(events, fresh.entry.version.id) !== undefined)
      assert.strictEqual(finished(events, fresh.entry.version.id)!.status, "complete")
      assert.deepStrictEqual(
        mock
          .requests()
          .at(-1)!
          .raw!.match(/SAVED-NOTE-\d/g),
        ["SAVED-NOTE-3"]
      )
      // A change belonging to a later version cannot affect an earlier reply.
      yield* writer.AddStateEvent({
        ...there,
        userId,
        scope: null,
        versionId: later.entry.version.id,
        data: { key: "note.deactivate", value: { note: note.entityId } }
      })
      yield* swipe(second, "SAVED-NOTE-1")
      yield* api.ChangeCast({ ...at, slotId: second, change: { _tag: "Note", entityId: note.entityId, active: false } })
      yield* swipe(second, "SAVED-NOTE-1")
      yield* swipe(slotId, "SAVED-NOTE-1", false, side.id)
      const original = yield* api.GetRunContext({ versionId: version.id })
      assert.notInclude(JSON.stringify(original.messages), "SAVED-NOTE")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
}
