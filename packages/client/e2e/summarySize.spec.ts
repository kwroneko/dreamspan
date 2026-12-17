// A summary's size in the Summaries tab, with what it compacted ("~2.1k tokens from ~38k"),
// explained on hover (ARCHITECTURE §16): one line at the owner's widths, dark, and no shift
// when the explanation opens. Synthetic data; the counts are set as a write records them.
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { fixtureSql } from "../../server/test/support/lcmFixtures.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { condensed, level1 } from "./support/summaries.ts"
import { openPanel } from "./support/panel.ts"
import { expectLayout } from "./support/layoutAudit.ts"

const server = serverPerFile(withAdmin)
test.setTimeout(180_000)
test.use({ colorScheme: "dark" })

for (const width of [1250, 1920]) {
  test(`the size row shows what a summary compacted at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1100 })
    const cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
    const chat = await withCookie(server(), cookie, (api) =>
      Effect.gen(function* () {
        const chat = yield* api.CreateChat({ title: `Sizes ${width}` })
        let parent: SlotId | null = null
        for (let n = 1; n <= 40; n++) {
          const sent: SendResult = yield* api.SendMessage({
            chatId: chat.id,
            parentSlotId: parent,
            branch: false,
            content: `Message ${n}. ` + "The lanterns swung over the quay. ".repeat(8)
          })
          if (sent._tag !== "Posted") throw new Error("queued")
          parent = sent.entry.slotId
        }
        const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 100 })
        return { id: chat.id, entries: path.entries }
      })
    )
    const dataDir = server().dataDir
    const text = "Mira and Tomas met at the quay. ".repeat(60)
    const first = await level1(dataDir, chat.id, chat.entries.slice(0, 10), text)
    const second = await level1(dataDir, chat.id, chat.entries.slice(10, 20), text)
    const top = await condensed(dataDir, chat.id, [first, second], text)
    // The layer in use: the level 2 over 1–20, a level 1 over 21–30, one from before counts over 31–40.
    const leaf = await level1(dataDir, chat.id, chat.entries.slice(20, 30), text)
    const old = await level1(dataDir, chat.id, chat.entries.slice(30, 40), "Short and unknown.")
    await Effect.runPromise(
      fixtureSql(dataDir, [
        { sql: "UPDATE summaries SET input_token_count=38400 WHERE id=?", params: [leaf.id] },
        { sql: "UPDATE summaries SET input_token_count=960 WHERE id=?", params: [top.id] }
      ])
    )
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chat.id}`)
    const panel = await openPanel(page, "Summaries")
    const size = (id: string) => panel.locator(`[data-summary="${id}"] [data-summary-size]`)
    await expect(size(leaf.id)).toHaveText("~480 tokens from ~38k")
    await expect(size(top.id)).toHaveText("~480 tokens from ~960")
    // Older rows without a count show their size alone.
    await expect(size(old.id)).toHaveText("~5 tokens")
    // One line, and nothing moves when its explanation opens.
    const row = panel.locator(`[data-summary="${leaf.id}"]`)
    const box = await size(leaf.id).boundingBox()
    const lineHeight = await size(leaf.id).evaluate((e) => parseFloat(getComputedStyle(e).lineHeight))
    expect(box!.height).toBeLessThanOrEqual(lineHeight + 1)
    const before = await row.boundingBox()
    await size(leaf.id).hover()
    await expect(
      page.getByText(
        "This summary is about 480 tokens. It stands in for about 38k tokens of messages, 80 times as much."
      )
    ).toBeVisible()
    expect(await row.boundingBox()).toEqual(before)
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`summary-size-${width}-dark-hover.png`) })
    await page.mouse.move(0, 0)
    await size(top.id).hover()
    await expect(
      page.getByText(
        "This summary is about 480 tokens. It stands in for about 960 tokens of level-1 summaries, 2 times as much."
      )
    ).toBeVisible()
    await page.mouse.move(0, 0)
    await expectLayout(page, info, `summary-size-${width}-dark`, { scope: '[role="tabpanel"]' })
    if (process.env.SCREENSHOT_DIR) await panel.screenshot({ path: info.outputPath(`summary-size-${width}-dark.png`) })
  })
}
