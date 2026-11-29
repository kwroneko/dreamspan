import { assert } from "@effect/vitest"
import { Effect } from "effect"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import { lcmHarness, lcmTest, lastText, requestsTo } from "./support/lcmHarness.ts"
import { backfillFolder } from "./support/stBackfill.ts"
import { encode } from "./support/stFolder.ts"
import { importStFolder, sendStFile } from "./support/stUpload.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

lcmTest("HTTP folder imports keep ST's instruction as an editable default used at the provider", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 0 })
    const prompt = "Record promises and names in {{words}} words. Keep {{char}} literally."
    const memory = { prompt, promptWords: 175, position: 1, depth: 3, role: 0, template: "[Story: {{summary}}]" }
    const files = new Map(backfillFolder("ST/data/synthetic/", ["Bob - instruction"], { hidden: 0, visible: 8 }))
    files.set("ST/data/synthetic/settings.json", encode({ extension_settings: { memory } }))
    const imported = yield* importStFolder(files)
    const defaults = yield* h.api.GetGenerationDefaults()
    assert.strictEqual(defaults.lcm?.tail, prompt)
    assert.deepStrictEqual(defaults.model, h.primary)
    const [stored] = yield* fixtureSql(h.dataDir, [
      {
        sql: "SELECT value_json FROM settings WHERE scope='user' AND scope_id=? AND key='import.st.memory'",
        params: [h.userId]
      }
    ])
    assert.deepInclude(JSON.parse(stored![0]!.value_json as string), memory)
    const chats = yield* h.api.ListChats({ limit: 50, before: null })
    const chatId = chats.find((c) => c.title === "Bob - instruction")!.id
    yield* h.api.SetLcmEnabled({ chatId, enabled: true })
    const path = yield* h.reader.GetPath({ userId: h.userId, chatId, leafSlotId: null, limit: 100 })
    let chunk = 0
    const run = () =>
      Effect.gen(function* () {
        yield* h.writer.EnqueueSummaries({
          userId: h.userId,
          chatId,
          leafSlotId: path.entries.at(-1)!.slotId,
          chunks: [
            {
              target: 75,
              inputs: path.entries
                .slice(chunk * 2, ++chunk * 2)
                .map((e) => ({ slotId: e.slotId, versionId: e.version.id, amendCount: 0 }))
            }
          ],
          requestClass: "interactive"
        })
        yield* h.runNext
      })
    yield* run()
    // A length of 75 tokens asks for 56 words (DESIGN §8); then the chunk it covers, then the output line.
    const sentInstruction = lastText(requestsTo(h.mock, "primary-model").at(-1)!)
    assert.isTrue(
      sentInstruction.startsWith(prompt.replace("{{words}}", "56") + "\nSummarize only the 2 chat messages")
    )
    assert.isTrue(
      sentInstruction.endsWith(
        " is reference: don't summarize or restate it.\nReturn only the summary, without commentary."
      )
    )
    yield* h.api.SetGenerationDefaults({
      defaults: { ...defaults, lcm: { ...defaults.lcm, tail: "My new instruction." } }
    })
    yield* sendStFile(imported.importId, "settings.json", encode({ extension_settings: { memory } }))
    assert.strictEqual((yield* h.api.GetGenerationDefaults()).lcm?.tail, "My new instruction.")
    yield* h.writer.AddStateEvent({
      userId: h.userId,
      chatId,
      slotId: null,
      versionId: null,
      scope: null,
      data: { key: "lcm.settings", value: { enabled: true, tail: "This chat's instruction." } }
    })
    yield* run()
    assert.include(lastText(requestsTo(h.mock, "primary-model").at(-1)!), "This chat's instruction.")
    yield* sendStFile(imported.importId, "settings.json", encode({ extension_settings: { memory: {} } }))
    assert.strictEqual((yield* h.api.GetGenerationDefaults()).lcm?.tail, "My new instruction.")
  })
)

// The owner's report (summarytail1, 2026-11-29): an imported chat summarized with ST's stock
// prompt as its own instruction instead of the account's default.
const STOCK =
  "[Pause your roleplay. Summarize the most important facts and events that have happened in the chat so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary.]"

type Harness = Effect.Success<ReturnType<typeof lcmHarness>>

/** Summarizes the chat's first two messages and returns the instruction the provider got. */
const summarizeOnce = (h: Harness, chatId: ChatId) =>
  Effect.gen(function* () {
    const path = yield* h.reader.GetPath({ userId: h.userId, chatId, leafSlotId: null, limit: 100 })
    yield* h.writer.EnqueueSummaries({
      userId: h.userId,
      chatId,
      leafSlotId: path.entries.at(-1)!.slotId,
      chunks: [
        {
          target: 75,
          inputs: path.entries.slice(0, 2).map((e) => ({ slotId: e.slotId, versionId: e.version.id, amendCount: 0 }))
        }
      ],
      requestClass: "interactive"
    })
    yield* h.runNext
    return lastText(requestsTo(h.mock, "primary-model").at(-1)!)
  })

const promptFolder = (name: string, prompt: string) => {
  const files = new Map(backfillFolder("ST/data/synthetic/", [name], { hidden: 0, visible: 8 }))
  files.set("ST/data/synthetic/settings.json", encode({ extension_settings: { memory: { prompt } } }))
  return files
}

const chatNamed = (h: Harness, title: string) =>
  Effect.map(h.api.ListChats({ limit: 50, before: null }), (chats) => chats.find((c) => c.title === title)!.id)

lcmTest("an imported chat follows the account's instruction set before the import, never ST's stock prompt", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 0 })
    yield* h.api.ChangeGenerationDefaults({ change: { tail: "My default instruction." } })
    yield* importStFolder(promptFolder("Bob - stock before", STOCK))
    assert.strictEqual((yield* h.api.GetGenerationDefaults()).lcm?.tail, "My default instruction.")
    const chatId = yield* chatNamed(h, "Bob - stock before")
    yield* h.api.SetLcmEnabled({ chatId, enabled: true })
    const settings = yield* h.api.GetLcmSettings({ chatId, leafSlotId: null })
    assert.isUndefined(settings.stored?.tail)
    assert.strictEqual(settings.resolved.from.tail, "account")
    assert.isTrue((yield* summarizeOnce(h, chatId)).startsWith("My default instruction.\n"))
  })
)

lcmTest("ST's stock prompt never becomes the account's or a chat's instruction; a later default applies", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 0 })
    yield* importStFolder(promptFolder("Bob - stock first", STOCK))
    assert.isUndefined((yield* h.api.GetGenerationDefaults()).lcm?.tail)
    const chatId = yield* chatNamed(h, "Bob - stock first")
    // The default is set after the import and before summaries are turned on.
    yield* h.api.ChangeGenerationDefaults({ change: { tail: "Set after the import." } })
    yield* h.api.SetLcmEnabled({ chatId, enabled: true })
    const settings = yield* h.api.GetLcmSettings({ chatId, leafSlotId: null })
    assert.isUndefined(settings.stored?.tail)
    assert.strictEqual(settings.resolved.tail, "Set after the import.")
    const sent = yield* summarizeOnce(h, chatId)
    assert.isTrue(sent.startsWith("Set after the import.\n"))
    assert.notInclude(sent, "Pause your roleplay")
  })
)

lcmTest("a custom ST prompt is the account default, and its chats follow the default when it changes", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 0 })
    yield* importStFolder(promptFolder("Bob - custom", "Keep every promise in {{words}} words."))
    assert.strictEqual((yield* h.api.GetGenerationDefaults()).lcm?.tail, "Keep every promise in {{words}} words.")
    const chatId = yield* chatNamed(h, "Bob - custom")
    yield* h.api.ChangeGenerationDefaults({ change: { tail: "Changed later." } })
    yield* h.api.SetLcmEnabled({ chatId, enabled: true })
    assert.isTrue((yield* summarizeOnce(h, chatId)).startsWith("Changed later.\n"))
  })
)
