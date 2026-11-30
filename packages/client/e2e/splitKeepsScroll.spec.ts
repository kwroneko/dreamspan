// Splitting a frame keeps its reading place (owner, 2026-11-30: with message 20 at the top,
// Split right showed message 1 at the top). The frame split keeps the row at its top, within
// a few px, in the Messages and the Summaries views, for Split right and Split down. The new
// frame opens wherever its own place says. Synthetic chats and summaries only.
import { expect, type Locator, type Page, test } from "@playwright/test"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { level1 } from "./support/summaries.ts"

const server = serverPerFile(withAdmin)
let cookie = ""
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => withCookie(server(), cookie, use)

const COUNT = 60
let chatId = ""
test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Split keeps scroll" })
      let parent: SlotId | null = null
      for (let n = 1; n <= COUNT; n++) {
        const sent: SendResult = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId: parent,
          branch: false,
          content: `Message ${n}: the lanterns along the canal are lit one by one, and the water carries their light.`
        })
        if (sent._tag !== "Posted") return yield* Effect.die("queued")
        parent = sent.entry.slotId
      }
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 500 })
      return { id: chat.id, entries: path.entries }
    })
  )
  // Summaries over the first 48 messages, so the Summaries view's middle is among them.
  for (let i = 0; i < 48; i += 2)
    await level1(server().dataDir, chat.id, chat.entries.slice(i, i + 2), `Summary of messages ${i + 1} and ${i + 2}.`)
  chatId = chat.id
})

/** The first row of the list whose box reaches into view, and how far below the list's top it starts. */
const topRow = (list: Locator) =>
  list.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const rows = [...element.querySelectorAll<HTMLElement>("article[data-slot], [data-timeline-summary]")].filter(
      (row) => !row.parentElement?.closest("[data-timeline-summary]")
    )
    const row = rows.find((r) => r.getBoundingClientRect().bottom > bounds.top + 1)
    if (!row) return null
    return {
      id: row.dataset["slot"] ?? row.dataset["timelineSummary"] ?? "",
      summary: row.dataset["timelineSummary"] !== undefined,
      offset: row.getBoundingClientRect().top - bounds.top
    }
  })

/** Waits until the row at the top holds still for a while. */
const settledTop = async (page: Page, list: Locator) => {
  let last = await topRow(list)
  let held = 0
  for (let i = 0; i < 60 && held < 5; i++) {
    await page.waitForTimeout(100)
    const now = await topRow(list)
    held = now && last && now.id === last.id && Math.abs(now.offset - last.offset) < 1 ? held + 1 : 0
    last = now
  }
  return last
}

for (const timeline of ["originals", "summaries"] as const)
  for (const button of ["Split right", "Split down"] as const)
    test(`${button} keeps the frame's place in ${timeline}`, async ({ page }) => {
      await page.setViewportSize({ width: 2560, height: 1400 })
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      await admin((api) => api.SetDisplayPrefs({ prefs: { timeline, coverageRail: false } }))
      await page.goto(`${server().url}/chats/${chatId}`)
      const list = page.getByTestId("messages")
      await expect(list.locator("article[data-slot]").first()).toBeVisible()
      // To the middle of the chat with the wheel, as a reader scrolling up would (a scripted
      // scroll doesn't let go of the end the chat follows).
      const box = (await list.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      const past = () => list.evaluate((e) => e.scrollTop <= (e.scrollHeight - e.clientHeight) / 2)
      for (let i = 0; i < 80 && !(await past()); i++) {
        await page.mouse.wheel(0, -300)
        await page.waitForTimeout(30)
      }
      expect(await past()).toBe(true)
      expect(await list.evaluate((e) => e.scrollTop)).toBeGreaterThan(1000)
      const before = await settledTop(page, list)
      expect(before).not.toBeNull()
      expect(before!.summary).toBe(timeline === "summaries")
      const frameId = await list.evaluate((element) => element.closest<HTMLElement>("[data-frame]")!.dataset["frame"]!)
      await page.getByRole("button", { name: button, exact: true }).click()
      await expect(page.locator("[data-frame]")).toHaveCount(2)
      // The new frame shows the chat too, wherever its own place says.
      await expect(page.locator(`[data-frame]:not([data-frame="${frameId}"])`).getByTestId("messages")).toBeVisible()
      const kept = page.locator(`[data-frame="${frameId}"]`).getByTestId("messages")
      const after = await settledTop(page, kept)
      expect(after?.id).toBe(before!.id)
      expect(Math.abs(after!.offset - before!.offset)).toBeLessThanOrEqual(4)
    })
