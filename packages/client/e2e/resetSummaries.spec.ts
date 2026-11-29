// Reset summaries (DESIGN §8) in the Summaries tab: the button beside the coverage rail says
// what it does on hover, asks first with the estimate for summarizing the whole branch again,
// Cancel keeps everything, and Reset and summarize takes the branch's summaries out of use,
// failed ones too. Layout audited at the owner's width in dark and at 1920.
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { condensed, level1 } from "./support/summaries.ts"
import { openPanel } from "./support/panel.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { type FakeProvider, startProvider } from "./support/provider.ts"

const server = serverPerFile(withAdmin)
test.setTimeout(180_000)
test.describe.configure({ mode: "serial" })
let cookie = ""
let provider: FakeProvider
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => withCookie(server(), cookie, use)
test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  provider = await startProvider()
})
test.afterAll(async () => {
  await provider.stop()
})

/** Sixty messages: level-1 summaries over 1–10 and 11–20 under a level-2, a failed one over 21–30. */
const makeChat = async (title: string) => {
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title })
      let parent: SlotId | null = null
      for (let n = 1; n <= 60; n++) {
        const sent: SendResult = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId: parent,
          branch: false,
          content: `Message ${n} of ${title}. ` + "The tide came in over the causeway. ".repeat(30)
        })
        if (sent._tag !== "Posted") throw new Error("queued")
        parent = sent.entry.slotId
      }
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 500 })
      return { id: chat.id, entries: path.entries }
    })
  )
  const dataDir = server().dataDir
  const first = await level1(dataDir, chat.id, chat.entries.slice(0, 10), "Mira and Tomas reached the ferry.")
  const second = await level1(dataDir, chat.id, chat.entries.slice(10, 20), "They crossed, and the ledger got wet.")
  const top = await condensed(dataDir, chat.id, [first, second], "The crossing, and the wet ledger.")
  const failed = await level1(dataDir, chat.id, chat.entries.slice(20, 30), "", {
    status: "failed",
    error: JSON.stringify({ class: "overloaded", message: "The upstream model is overloaded." })
  })
  // A model to summarize with, set after the messages so none of them got a reply.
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
        apiKey: "sk-reset-summaries-0042"
      })
      const model = yield* api.AddUserModel({
        connectionId: connection.id,
        key: "fake-small",
        overrides: { context: 8192 }
      })
      yield* api.SetGenerationDefaults({
        defaults: { model: { connection: connection.id, model: model.id }, preset: null }
      })
    })
  )
  return { ...chat, top, failed }
}

const shots = process.env.SCREENSHOT_DIR

for (const [width, colorScheme] of [
  [1250, "dark"],
  [1920, "light"]
] as const) {
  test(`Reset summaries asks first and takes this branch's summaries out of use (${width} ${colorScheme})`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 1000 })
    await page.emulateMedia({ colorScheme })
    const chat = await makeChat(`reset ${width} ${colorScheme}`)
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chat.id}`)
    const panel = await openPanel(page, "Summaries")
    await expect(panel.locator(`[data-summary="${chat.top.id}"]`)).toBeVisible()
    await expect(panel.locator(`[data-summary="${chat.failed.id}"]`)).toBeVisible()
    const button = panel.getByRole("button", { name: "Reset summaries", exact: true })
    await expect(button).toBeVisible()
    // Beside the coverage rail, on its row.
    const [rail, reset] = await Promise.all([
      panel.getByText("Coverage rail", { exact: true }).boundingBox(),
      button.boundingBox()
    ])
    expect(Math.abs(rail!.y + rail!.height / 2 - (reset!.y + reset!.height / 2))).toBeLessThan(12)
    await expect(button).toHaveAccessibleDescription(
      "Delete this chat's summaries and write them again from the start."
    )
    await button.hover()
    await expect(
      page.getByText("Delete this chat's summaries and write them again from the start.").filter({ visible: true })
    ).toBeVisible()
    await page.mouse.move(0, 0)
    await expectLayout(page, test.info(), `summaries-tab-${width}-${colorScheme}`, { scope: '[role="tabpanel"]' })
    if (shots) await page.screenshot({ path: `${shots}/reset-tab-${width}-${colorScheme}.png` })

    // Cancel keeps everything.
    await button.click()
    const dialog = page.getByRole("dialog", { name: "Reset summaries" })
    await expect(dialog.getByRole("group", { name: "Estimate" })).toBeVisible()
    await expect(dialog.getByRole("group", { name: "Estimate" })).toContainText("It pauses at 150%")
    await expectLayout(page, test.info(), `reset-dialog-${width}-${colorScheme}`, { scope: '[role="dialog"]' })
    if (shots) await page.screenshot({ path: `${shots}/reset-dialog-${width}-${colorScheme}.png` })
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await expect(dialog).toHaveCount(0)
    await expect(panel.locator(`[data-summary="${chat.top.id}"]`)).toBeVisible()

    // Reset and summarize: the old summaries and the failure leave this branch at once.
    await button.click()
    await dialog.getByRole("button", { name: "Reset and summarize" }).click()
    await expect(dialog).toHaveCount(0)
    await expect(panel.locator(`[data-summary="${chat.top.id}"]`)).toHaveCount(0)
    await expect(panel.locator(`[data-summary="${chat.failed.id}"]`)).toHaveCount(0)
    await expect(panel.getByRole("heading", { name: "Failed" })).toHaveCount(0)
    if (shots) await page.screenshot({ path: `${shots}/reset-after-${width}-${colorScheme}.png` })
  })
}
