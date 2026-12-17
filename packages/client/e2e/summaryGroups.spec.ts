// The lines between level-1 summaries' messages in the Messages view (ARCHITECTURE §16, "Group
// lines"): under a group's last message the summary above, over the next group's first the one
// below, each opening its summary in the Summaries tab and flashing it there. A summary finished
// while the reader is below it adds its lines without moving what's read. Synthetic data only.
import { expect, test, type Page } from "@playwright/test"
import { Effect } from "effect"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { condensed, level1 } from "./support/summaries.ts"
import { expectLayout } from "./support/layoutAudit.ts"

const server = serverPerFile(withAdmin)
test.setTimeout(180_000)
test.use({ colorScheme: "dark" })

const line = (page: Page, edge: "start" | "end", id: string) =>
  page.locator(`[data-summary-group="${edge}"][data-summary-id="${id}"]`)

/**
 * Scrolls the messages up with the wheel until `target` renders (the list mounts only rows near
 * the view, and holds the end until the reader scrolls), then puts it near the middle.
 */
const scrollUpTo = async (page: Page, target: ReturnType<Page["locator"]>) => {
  const list = page.getByTestId("messages")
  const box = (await list.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let i = 0; i < 40 && (await target.count()) === 0; i++) {
    await page.mouse.wheel(0, -400)
    await page.waitForTimeout(100)
  }
  await expect(target.first()).toBeAttached()
  const offset = await target.first().evaluate((element, top) => element.getBoundingClientRect().top - top - 300, box.y)
  await page.mouse.wheel(0, offset)
  await page.waitForTimeout(300)
}

for (const width of [1250, 2560]) {
  test(`lines between summaries' messages at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1100 })
    const cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
    const chat = await withCookie(server(), cookie, (api) =>
      Effect.gen(function* () {
        const chat = yield* api.CreateChat({ title: `Groups ${width}` })
        let parent: SlotId | null = null
        for (let n = 1; n <= 30; n++) {
          const sent: SendResult = yield* api.SendMessage({
            chatId: chat.id,
            parentSlotId: parent,
            branch: false,
            content: `Message ${n}. ` + "The tide crept up the shingle and the gulls argued over the nets. ".repeat(3)
          })
          if (sent._tag !== "Posted") throw new Error("queued")
          parent = sent.entry.slotId
        }
        const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 100 })
        return { id: chat.id, entries: path.entries }
      })
    )
    const dataDir = server().dataDir
    const text = "Mira and Tomas mended nets on the quay. ".repeat(20)
    const a = await level1(dataDir, chat.id, chat.entries.slice(0, 10), text)
    const b = await level1(dataDir, chat.id, chat.entries.slice(10, 20), text)
    await condensed(dataDir, chat.id, [a, b], text)
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chat.id}`)
    const article = (n: number) => page.locator(`article[data-slot="${chat.entries[n - 1]!.slotId}"]`)
    await expect(article(30)).toBeVisible()

    // Under message 10 the summary above it, over message 11 the one below; and at the ends of the
    // summarized part only the line that applies.
    await scrollUpTo(page, line(page, "end", a.id))
    await expect(line(page, "end", a.id)).toHaveText("↑Summarized in Level 1 · Messages 1–10")
    await expect(line(page, "start", b.id)).toHaveText("↓Summarized in Level 1 · Messages 11–20")
    const order = await page.locator("[data-testid=messages] .chat-row").evaluateAll((rows) =>
      rows
        .sort((x, y) => Number((x as HTMLElement).dataset.index) - Number((y as HTMLElement).dataset.index))
        .map((row) => {
          const group = row.querySelector<HTMLElement>("[data-summary-group]")
          if (group) return `${group.dataset.summaryGroup}:${group.dataset.summaryId}`
          return row.querySelector("article")?.textContent?.match(/Message (\d+)\./)?.[1] ?? "other"
        })
    )
    const at10 = order.indexOf("10")
    expect(order.slice(at10, at10 + 4)).toEqual(["10", `end:${a.id}`, `start:${b.id}`, "11"])
    expect(order.filter((o) => o.startsWith("start:") || o.startsWith("end:")).length).toBeLessThanOrEqual(4)

    // Quiet chrome: one slim line, explained on hover without moving.
    const button = line(page, "end", a.id).getByRole("button")
    const box = await line(page, "end", a.id).boundingBox()
    expect(box!.height).toBeLessThanOrEqual(28)
    const before = await article(11).boundingBox()
    await button.hover()
    await expect(
      page.getByText("The messages above went into this level 1 summary. It is condensed into level 2, messages 1–20.")
    ).toBeVisible()
    expect(await article(11).boundingBox()).toEqual(before)
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`summary-groups-${width}-dark-hover.png`) })
    await page.mouse.move(0, 0)
    await expectLayout(page, info, `summary groups ${width}`)
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath(`summary-groups-${width}-dark.png`) })

    // A click opens the summary in the Summaries tab, in view and flashing.
    await page.evaluate(() => {
      ;(window as unknown as { __flashed: string[] }).__flashed = []
      new MutationObserver((records) => {
        for (const record of records) {
          const target = record.target as HTMLElement
          if (target.dataset.flashing !== undefined && target.dataset.summary)
            (window as unknown as { __flashed: string[] }).__flashed.push(target.dataset.summary)
        }
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-flashing"] })
    })
    await button.click()
    const row = page.locator(`li[data-summary="${a.id}"]`)
    await expect(row).toBeInViewport()
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __flashed: string[] }).__flashed))
      .toContain(a.id)
    await expect(page).toHaveURL(new RegExp(`summary=${a.id}`))
    await page.mouse.move(0, 0)
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`summary-groups-${width}-dark-opened.png`) })
    // Clicking another line moves the panel to its summary.
    await line(page, "start", b.id).getByRole("button").click()
    await expect(page.locator(`li[data-summary="${b.id}"]`)).toBeInViewport()
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __flashed: string[] }).__flashed))
      .toContain(b.id)

    // A summary finishing over messages above the one being read adds its lines without moving it.
    const list = (await page.getByTestId("messages").boundingBox())!
    await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2)
    for (let i = 0; i < 20 && (await article(27).count()) === 0; i++) {
      await page.mouse.wheel(0, 400)
      await page.waitForTimeout(100)
    }
    await page.mouse.wheel(0, (await article(27).boundingBox())!.y - list.y - 120)
    await page.waitForTimeout(400)
    await page.mouse.move(0, 0)
    const reading = (await article(27).boundingBox())!.y
    const c = await level1(dataDir, chat.id, chat.entries.slice(20, 25), text)
    // The server says the summaries changed (as a finished job does): a new swipe asked for, which
    // can't start here (no summary model) and still tells open chats.
    await withCookie(server(), cookie, (api) =>
      Effect.ignore(
        api.GenerateSummarySwipe({
          chatId: chat.id,
          leafSlotId: chat.entries.at(-1)!.slotId,
          summaryId: c.id as never
        })
      )
    )
    await expect(line(page, "end", c.id)).toBeAttached()
    await page.waitForTimeout(400)
    expect(Math.abs((await article(27).boundingBox())!.y - reading)).toBeLessThan(1)
  })
}
