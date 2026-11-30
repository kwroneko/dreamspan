// › past a message's last swipe always generates another, whoever wrote the one shown (owner,
// 2026-11-30): a turn the user typed as their persona gets a persona swipe, the model writing the
// persona's turn as the composer's Generate does; one with no speaker recorded (as an imported
// chat leaves it) too; an edited reply gets a character swipe. The original stays swipe 1, and
// the request ends before the message (causal order). A local fake provider; every card is made up.
import { expect, type Locator, type Page, test } from "@playwright/test"
import type { ChatId, EntityId, VersionId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { REPLY, startProvider, type FakeProvider } from "./support/provider.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
let provider: FakeProvider
let cookie: string
const ids: Record<string, EntityId> = {}
const admin = <A>(use: Parameters<typeof withCookie<A>>[2]) => withCookie(server(), cookie, use)

test.beforeAll(async () => {
  provider = await startProvider()
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  await admin((api) =>
    Effect.gen(function* () {
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Local model server",
          baseUrl: provider.baseUrl,
          compat: {},
          cacheTtlS: 300,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-swipe-test-key-0042"
      })
      const model = yield* api.AddUserModel({ connectionId: connection.id, key: "fake-small", overrides: {} })
      yield* api.SetGenerationDefaults({
        defaults: { model: { connection: connection.id, model: model.id }, preset: null }
      })
      for (const name of ["Mira", "Ana"]) {
        const card = yield* api.CreateCard({ label: name, name })
        ids[name] = card.entityId as EntityId
        if (name === "Ana") yield* api.SetPersona({ entityId: card.entityId, persona: true })
      }
    })
  )
})
test.afterAll(async () => {
  await provider.stop()
})
test.beforeEach(async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
})

const turns = (page: Page) => page.locator("article[data-slot]")
const versions = (message: Locator) => message.getByRole("group", { name: "Swipes", exact: true })
const generating = (page: Page) => page.getByText("generating", { exact: true })
const tooltip = (page: Page) => page.locator('[data-layout-overlay="Tooltip floats above the page"]')

/** A chat with Mira, played as Ana, holding the user's `line` (as `speaker`) and no reply yet. */
const chatWithLine = (title: string, line: string, speaker: EntityId | null) =>
  admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title })
      yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: ids.Mira! } })
      yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "PlayedByMe", entityIds: [ids.Ana!] } })
      const sent = yield* api.SendMessage({
        chatId: chat.id,
        parentSlotId: null,
        branch: false,
        content: line,
        speakerEntityId: speaker,
        reply: false
      })
      if (sent._tag !== "Posted") return yield* Effect.die(new Error("the send was queued"))
      return { chatId: chat.id as ChatId, slotId: sent.entry.slotId }
    })
  )

/** The newest version of the latest message and the request it was generated from. */
const newestRun = (chatId: ChatId) =>
  admin((api) =>
    Effect.gen(function* () {
      const path = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const entry = path.entries.at(-1)!
      const all = yield* api.ListVersions({ slotId: entry.slotId })
      const newest = all.at(-1)!
      const run = yield* api.GetRunContext({ versionId: newest.id as VersionId })
      return { newest, run }
    })
  )

/** › on the latest message generates a swipe; it's selected after the original, then ‹ goes back. */
const swipeAndBack = async (page: Page, original: string, count: number) => {
  const latest = turns(page).last()
  await expect(versions(latest)).toContainText(`${count}/${count}`)
  const next = versions(latest).getByRole("button", { name: "Generate another swipe", exact: true })
  await expect(next).toBeEnabled()
  await next.hover()
  await expect(tooltip(page)).toContainText(
    "Generate another swipe of this message, written by the model as its speaker."
  )
  await expect(tooltip(page)).not.toContainText("No next swipe")
  const sent = provider.completions.length
  await next.click()
  await expect(versions(latest)).toContainText(`${count + 1}/${count + 1}`)
  await expect(generating(page)).toHaveCount(0, { timeout: 20_000 })
  await expect(latest.locator(".markdown")).toHaveText(REPLY)
  // One request, to the chat's model, on the click; it ends before this message.
  expect(provider.completions.length).toBe(sent + 1)
  expect(JSON.stringify(provider.completions.at(-1))).not.toContain(original)
  await versions(latest).getByRole("button", { name: "Previous swipe", exact: true }).click()
  await expect(versions(latest)).toContainText(`${count}/${count + 1}`)
  await expect(latest.locator(".markdown")).toHaveText(original)
  // Before the last swipe › steps to it.
  await versions(latest).getByRole("button", { name: "Next swipe", exact: true }).click()
  await expect(versions(latest)).toContainText(`${count + 1}/${count + 1}`)
  return latest
}

for (const speakerless of [false, true]) {
  test(`a typed latest message${speakerless ? " with no speaker recorded" : ""} gets a persona swipe from ›`, async ({
    page
  }) => {
    const original = speakerless ? "The tide is out past the breakwater." : "The lantern swings over the quay."
    const chat = await chatWithLine(speakerless ? "Breakwater" : "Quay", original, speakerless ? null : ids.Ana!)
    await page.goto(`${server().url}/chats/${chat.chatId}`)
    await expect(turns(page)).toHaveCount(1)
    const latest = await swipeAndBack(page, original, 1)
    // Still the user's turn, as Ana: the model wrote the persona's turn.
    await expect(latest.locator("header").first()).toContainText("Ana")
    const { newest, run } = await newestRun(chat.chatId)
    expect(newest.writer).toBe("model")
    expect(newest.speakerEntityId).toBe(ids.Ana)
    expect(run.type).toBe("impersonate")
    await expect(turns(page)).toHaveCount(1)
  })
}

test("an edited reply gets another character swipe from ›", async ({ page }) => {
  const chat = await chatWithLine("Ledger", "Mira, the ledger?", ids.Ana!)
  const edited = "Mira closes the ledger without a word."
  await admin((api) =>
    Effect.gen(function* () {
      const reply = yield* api.Generate({
        chatId: chat.chatId,
        parentSlotId: chat.slotId,
        branch: false,
        speakerEntityId: ids.Mira!
      })
      if (reply._tag !== "Posted") return yield* Effect.die(new Error("the reply was queued"))
    })
  )
  const tip = () =>
    admin((api) =>
      api
        .ReadPath({ chatId: chat.chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        .pipe(Effect.map((path) => path.entries.at(-1)!))
    )
  await expect.poll(async () => (await tip()).version.status, { timeout: 20_000 }).toBe("complete")
  const done = await tip()
  await admin((api) =>
    api.EditVersion({
      slotId: done.slotId,
      sourceVersionId: done.version.id,
      expectedRowVersion: done.rowVersion,
      content: edited
    })
  )
  await page.goto(`${server().url}/chats/${chat.chatId}`)
  await expect(turns(page)).toHaveCount(2)
  await expect(turns(page).last().locator(".markdown")).toHaveText(edited)
  const latest = await swipeAndBack(page, edited, 2)
  await expect(latest.locator("header").first()).toContainText("Mira")
  const { newest, run } = await newestRun(chat.chatId)
  expect(newest.writer).toBe("model")
  expect(newest.speakerEntityId).toBe(ids.Mira)
  expect(run.type).toBe("swipe")
})
