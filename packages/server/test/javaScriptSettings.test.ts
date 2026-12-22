// How agents call their tools (spec/JAVASCRIPT.md §3): the account default, what chats from before
// the feature and new ones resolve to, forks and swipes, a workshop's own mode, and imports.
import { assert, describe, it } from "@effect/vitest"
import { type ChatId, type ForkId, NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { newWorkflowDoc, type WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import {
  type JavaScriptChatChoice,
  resolveStageJavaScript,
  resolveWorkshopJavaScript,
  stageHasTools
} from "@dreamspan/shared/javaScriptMode.ts"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { AssemblySources } from "../src/assembler/pipeline.ts"
import { writerConnection } from "../src/db/connection.ts"
import { draftSources } from "../src/db/draftSources.ts"
import { JavaScriptTools } from "../src/db/javaScriptDefault.ts"
import { Migrations } from "../src/db/migrations.ts"
import { Writer } from "../src/db/Database.ts"
import type { AppConfigShape } from "../src/config.ts"
import { exportFile } from "../src/importer/exporters.ts"
import { layer as ImportersLayer, parseFile } from "../src/importer/importers.ts"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { tempDir } from "./support/tempDir.ts"

const server = (dataDir: string, javaScriptTools: boolean) => serverLayer(testConfig({ dataDir, javaScriptTools }))

const said = (content: string) =>
  new NewVersion({
    speakerEntityId: null,
    writer: "human",
    content,
    status: "complete",
    macroMode: "verbatim",
    origin: "user_written"
  })

const castOf = (chatId: ChatId, forkId: ForkId | null = null, slotId: SlotId | null = null) =>
  Effect.flatMap(client(), (api) => api.GetCast({ chatId, forkId, slotId }))

/** A stage with a tool and a prose one, both inheriting, as a planner resolves them. */
const planned = (chat: JavaScriptChatChoice) =>
  Effect.gen(function* () {
    const api = yield* client()
    const { javaScript: account } = yield* api.GetGenerationDefaults()
    const modes = [["roll_dice"], []].map((builtinTools) => {
      const stage = { ...newWorkflowDoc().stages.find((s) => s.kind === "reply")!, builtinTools, toolSlots: [] }
      return resolveStageJavaScript({ available: true, stage, hasTools: stageHasTools(stage, {}), chat, account })
    })
    return { tools: modes[0]!, prose: modes[1]! }
  })

describe("JavaScript tool-call settings", () => {
  it.live("keeps chats from before the feature off while new ones follow the account", () => {
    const dataDir = tempDir("javascript-settings")
    return Effect.gen(function* () {
      const old = yield* Effect.gen(function* () {
        const api = yield* client()
        assert.isFalse((yield* api.GetJavaScriptSettings({})).enabled)
        const story = yield* api.CreateChat({ title: "Older story" })
        const workshop = yield* api.CreateWorkshop({ title: "Older workshop" })
        for (const chat of [story, workshop])
          assert.notProperty(yield* castOf(chat.id), "javaScriptFollowsAccount", "no mark while the settings are off")
        return { story: story.id, workshop: workshop.id }
      }).pipe(Effect.provide(server(dataDir, false)), Effect.scoped)

      yield* Effect.gen(function* () {
        const api = yield* client()
        assert.deepStrictEqual(yield* api.GetJavaScriptSettings({}), { enabled: true })
        const story = yield* api.CreateChat({ title: "New story" })
        const workshop = yield* api.CreateWorkshop({ title: "New workshop" })
        assert.isTrue((yield* castOf(story.id)).javaScriptFollowsAccount)
        assert.isTrue((yield* castOf(workshop.id)).javaScriptFollowsAccount)

        // One workflow, two chats; no account choice is the release default.
        const before = yield* castOf(old.story)
        const after = yield* castOf(story.id)
        assert.include((yield* planned(before)).tools, { mode: "off", source: "chat" })
        assert.include((yield* planned(after)).tools, { mode: "mixed", source: "release" })
        assert.include((yield* planned(after)).prose, { mode: "off", source: "no_tools" })

        // A later account change reaches only the chat that follows it, and null clears it.
        const change = (javaScript: "off" | "only" | null) => api.ChangeGenerationDefaults({ change: { javaScript } })
        assert.strictEqual((yield* change("only")).javaScript, "only")
        assert.include((yield* planned(before)).tools, { mode: "off", source: "chat" })
        assert.include((yield* planned(after)).tools, { mode: "only", source: "account" })
        assert.strictEqual((yield* change("off")).javaScript, "off")
        assert.include((yield* planned(after)).tools, { mode: "off", source: "account" })
        // Another field's change leaves it alone.
        assert.strictEqual((yield* api.ChangeGenerationDefaults({ change: { model: null } })).javaScript, "off")
        assert.notProperty(yield* change(null), "javaScript")

        // The older chat follows on request, and can go back.
        const follow = (on: boolean) =>
          api.ChangeCast({ chatId: old.story, slotId: null, change: { _tag: "JavaScriptDefault", follow: on } })
        assert.include((yield* planned(yield* follow(true))).tools, { mode: "mixed", source: "release" })
        assert.include((yield* planned(yield* follow(false))).tools, { mode: "off", source: "chat" })
        const oldWorkshop = yield* castOf(old.workshop)
        assert.include(resolveWorkshopJavaScript({ available: true, chat: oldWorkshop, account: "only" }), {
          mode: "off",
          source: "chat"
        })
      }).pipe(Effect.provide(server(dataDir, true)), Effect.scoped)
    })
  })

  it.live("says why scripts can't run here, while new chats still follow the account", () =>
    Effect.gen(function* () {
      const seen = (config: Partial<AppConfigShape>) =>
        Effect.gen(function* () {
          const api = yield* client()
          const chat = yield* api.CreateChat({ title: "Synthetic" })
          const follows = (yield* castOf(chat.id)).javaScriptFollowsAccount === true
          return { ...(yield* api.GetJavaScriptSettings({})), follows }
        }).pipe(
          Effect.provide(serverLayer(testConfig({ dataDir: tempDir("javascript-unavailable"), ...config }))),
          Effect.scoped
        )
      // As after the release, with JAVASCRIPT_TOOLS=off.
      assert.deepStrictEqual(yield* seen({ javaScriptTools: true, javaScriptDisabled: true }), {
        enabled: true,
        unavailable: "JavaScript tool calls are turned off on this server",
        follows: true
      })
      const cramped = { memoryMb: 256, totalMemoryMb: 300, activeSeconds: 15 }
      assert.deepStrictEqual(yield* seen({ javaScriptTools: true, javaScript: cramped }), {
        enabled: true,
        unavailable: "JavaScript isn't available on this server: its memory limit has no room for one script",
        follows: true
      })
      // Without the settings the runtime isn't asked: a mode chosen before is refused for this reason.
      assert.deepStrictEqual(yield* seen({ javaScriptTools: false, javaScript: cramped }), {
        enabled: false,
        unavailable: "JavaScript tool calls are turned off on this server",
        follows: false
      })
    })
  )

  it.live("keeps a branch's choice through forks and swipes, and marks imported chats", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const writer = yield* Writer
      const { id: userId } = yield* api.Whoami()
      const chat = yield* api.CreateChat({ title: "Forks" })
      const main = chat.currentForkId!
      const slots: Array<SlotId> = []
      for (const text of ["First.", "Second."]) {
        const added = yield* writer.AppendMessage({
          userId,
          chatId: chat.id,
          forkId: main,
          parentSlotId: slots.at(-1) ?? null,
          branch: false,
          commitDraft: null,
          version: said(text)
        })
        slots.push(added.slotId)
      }
      // Turned off at the tip, it holds for the whole branch and a fork from an earlier message.
      const off = yield* api.ChangeCast({
        chatId: chat.id,
        forkId: main,
        slotId: slots[1]!,
        change: { _tag: "JavaScriptDefault", follow: false }
      })
      assert.notProperty(off, "javaScriptFollowsAccount")
      assert.notProperty(yield* castOf(chat.id, main, slots[0]!), "javaScriptFollowsAccount")
      yield* writer.AddVersion({
        userId,
        slotId: slots[1]!,
        forkId: main,
        version: said("Second, again."),
        select: true,
        commitDraft: null
      })
      assert.notProperty(yield* castOf(chat.id, main, slots[1]!), "javaScriptFollowsAccount")
      const { fork } = yield* api.CreateFork({ chatId: chat.id, fromForkId: main, atSlotId: slots[0]! })
      assert.notProperty(yield* castOf(chat.id, fork.id, slots[0]!), "javaScriptFollowsAccount")
      // The fork's own change stays its own.
      const on = yield* api.ChangeCast({
        chatId: chat.id,
        forkId: fork.id,
        slotId: slots[0]!,
        change: { _tag: "JavaScriptDefault", follow: true }
      })
      assert.isTrue(on.javaScriptFollowsAccount)
      assert.notProperty(yield* castOf(chat.id, main, slots[1]!), "javaScriptFollowsAccount")

      // A chat file's first import is a new chat too.
      const { importId } = yield* api.StartStImport({ unsupported: [] })
      const imported = yield* writer.StImportStartChat({
        userId,
        source: "chats/Synthetic/one.jsonl",
        title: "Imported",
        createdAt: Date.now(),
        chatId: null,
        lease: importId
      })
      assert.isTrue((yield* castOf(imported.chatId)).javaScriptFollowsAccount)
    }).pipe(Effect.provide(server(tempDir("javascript-forks"), true)), Effect.scoped)
  )

  it.live("marks a chat started from a card, a pending one and what its first send is built from", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const card = yield* api.CreateCard({ label: "Mira", name: "Mira" })
      const { chat } = yield* api.StartChat({
        cards: [card.entityId],
        persona: null,
        greeting: null,
        first: { _tag: "Send", content: "Synthetic beginning", speakerEntityId: null }
      })
      assert.isTrue((yield* castOf(chat.id)).javaScriptFollowsAccount)
      for (const draftFor of [`card:${card.entityId}`, "workshop::"] as const) {
        const pending = yield* api.OpenDraftChat({ draftFor })
        assert.strictEqual(pending.status, "pending")
        assert.isTrue((yield* castOf(pending.id)).javaScriptFollowsAccount, draftFor)
      }
    }).pipe(Effect.provide(server(tempDir("javascript-starts"), true)), Effect.scoped)
  )

  it.effect("previews an unmade chat with the mark it would get", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* Effect.scoped(Layer.build(Migrations))
      yield* sql`INSERT INTO users(id,handle,display_name,role,created_at) VALUES ('a','a','A','user',0)`
      const state = (on: boolean) =>
        Effect.gen(function* () {
          const draft = yield* draftSources(sql, {
            userId: "a" as UserId,
            cards: [],
            persona: null,
            greeters: [],
            first: { _tag: "Generate", direction: "", speakerEntityId: null },
            replier: null,
            remote: [],
            now: 0
          }).pipe(Effect.provideService(JavaScriptTools, on))
          const events = yield* Effect.flatMap(AssemblySources, (sources) => sources.events(null)).pipe(
            Effect.provide(draft.layer)
          )
          return foldState(events.map(({ event }) => event))
        })
      assert.isTrue((yield* state(true)).javaScriptFollowsAccount)
      assert.notProperty(yield* state(false), "javaScriptFollowsAccount")
    }).pipe(Effect.provide(writerConnection(":memory:")))
  )

  it.live("gives a workshop branch its own mode, and refuses one in a story", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const workshop = yield* api.CreateWorkshop({ title: "Own mode" })
      const set = (chatId: ChatId, mode: "off" | "mixed" | "only" | null) =>
        api.ChangeCast({ chatId, slotId: workshop.activeLeafSlotId, change: { _tag: "JavaScriptMode", mode } })
      const resolved = (chat: JavaScriptChatChoice) =>
        resolveWorkshopJavaScript({ available: true, chat, account: "mixed" })
      const only = yield* set(workshop.id, "only")
      assert.include(resolved(only), { mode: "only", source: "workshop" })
      const { fork } = yield* api.CreateFork({
        chatId: workshop.id,
        fromForkId: workshop.currentForkId,
        atSlotId: workshop.activeLeafSlotId
      })
      assert.strictEqual((yield* castOf(workshop.id, fork.id, workshop.activeLeafSlotId)).javaScript, "only")
      // An explicit Off beats the account; Reset inherits again.
      assert.include(resolved(yield* set(workshop.id, "off")), { mode: "off", source: "workshop" })
      const reset = yield* set(workshop.id, null)
      assert.notProperty(reset, "javaScript")
      assert.include(resolved(reset), { mode: "mixed", source: "account" })

      const story = yield* api.CreateChat({ title: "Story" })
      const refused = yield* outcome(
        api.ChangeCast({ chatId: story.id, slotId: null, change: { _tag: "JavaScriptMode", mode: "only" } }),
        JSON.stringify
      )
      assert.include(JSON.stringify(refused), "NotFound")
      assert.notProperty(yield* castOf(story.id), "javaScript")
    }).pipe(Effect.provide(server(tempDir("javascript-workshop"), true)), Effect.scoped)
  )

  it.effect("imports a workflow's mode as a suggestion that nothing uses", () =>
    Effect.gen(function* () {
      const base = newWorkflowDoc()
      const parse = (doc: object) =>
        parseFile(new TextEncoder().encode(JSON.stringify(doc)), "modes.json").pipe(Effect.provide(ImportersLayer))
      const withMode = (fields: object): object => ({
        ...base,
        stages: base.stages.map((s) => (s.kind === "reply" ? { ...s, ...fields } : s))
      })
      const reply = (docJson: string) => (JSON.parse(docJson) as WorkflowDoc).stages.find((s) => s.kind === "reply")!

      const bytes = yield* exportFile({
        format: "dreamspan-workflow",
        docJson: JSON.stringify(withMode({ javaScript: "only" })),
        noteDocJson: null,
        notesDocJson: [],
        avatar: null,
        assets: []
      })
      const file = yield* parseFile(bytes, "modes.json").pipe(Effect.provide(ImportersLayer))
      const stage = reply(file.library!.docJson)
      assert.notProperty(stage, "javaScript")
      assert.strictEqual(stage.importedJavaScript, "only")
      assert.deepStrictEqual(
        file.report.issues.map((i) => i.code),
        ["workflow.javascript_suggested"]
      )
      // The settings may be hidden, so the report never sends the user to one.
      assert.notMatch(file.report.issues[0]!.message, /editor|accept|Tool calls/)
      assert.include(resolveStageJavaScript({ available: true, stage, hasTools: true, chat: {}, account: "mixed" }), {
        mode: "off",
        source: "chat"
      })

      // A suggestion passed on stays one; an unknown mode is left out and the rest still imports.
      const again = yield* parse(withMode({ importedJavaScript: "mixed" }))
      assert.strictEqual(reply(again.library!.docJson).importedJavaScript, "mixed")
      const unknown = yield* parse(withMode({ javaScript: "always" }))
      assert.notProperty(reply(unknown.library!.docJson), "importedJavaScript")
      assert.deepStrictEqual(
        unknown.report.issues.map((i) => i.code),
        ["workflow.javascript_unknown"]
      )
      assert.lengthOf((yield* parse(base)).report.issues, 0)
    })
  )
})
