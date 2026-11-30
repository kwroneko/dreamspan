// The chat's Summaries tab shows each summary folded: its messages open only when the reader
// asks (owner, 2026-11-30). And a summarized message's icon in the Messages tab opens the
// summary it is part of in the side panel's Summaries tab, scrolled to and flashed. Screenshots
// go to SCREENSHOT_DIR when set.
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, type Page, test } from "@playwright/test"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import type { PathEntry, SlotId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { type FixtureSummary, level1 } from "./support/summaries.ts"
import { expectLayout } from "./support/layoutAudit.ts"

const server = serverPerFile(withAdmin)
let cookie = ""
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => withCookie(server(), cookie, use)
test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
})

/** Twenty messages, the first sixteen summarized four at a time. */
const fixture = async (title: string) => {
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title })
      let parent: SlotId | null = null
      for (let n = 1; n <= 20; n++) {
        const sent: SendResult = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId: parent,
          branch: false,
          content: `Original message ${n}: a line of synthetic harbour talk about ropes and tides.`
        })
        if (sent._tag !== "Posted") return yield* Effect.die("queued")
        parent = sent.entry.slotId
      }
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 50 })
      return { id: chat.id, entries: path.entries }
    })
  )
  const summaries: FixtureSummary[] = []
  for (let n = 0; n < 4; n++)
    summaries.push(
      await level1(
        server().dataDir,
        chat.id,
        chat.entries.slice(n * 4, n * 4 + 4),
        `Summary ${n + 1}: the harbour crew talked about ropes.`
      )
    )
  return { ...chat, summaries }
}

const prepare = async (page: Page, timeline: "originals" | "summaries") => {
  await admin((api) => api.SetDisplayPrefs({ prefs: { timeline, coverageRail: false } }))
  await page.setViewportSize({ width: 1250, height: 900 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.addInitScript(() => localStorage.setItem("dreamspan.theme", "dark"))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
}
const shoot = async (page: Page, name: string) => {
  const dir = process.env.SCREENSHOT_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: join(dir, `${name}-1250-dark.png`) })
}
const messages = (page: Page) => page.getByTestId("messages")
const article = (page: Page, entry: PathEntry) => messages(page).locator(`article[data-slot="${entry.slotId}"]`)
const expectAllFolded = async (page: Page) => {
  await expect(messages(page).locator("[data-timeline-summary]").first()).toBeVisible()
  await expect(messages(page).locator('[data-timeline-summary] button[aria-expanded="true"]')).toHaveCount(0)
  await expect(messages(page).locator("[data-timeline-summary] article[data-slot]")).toHaveCount(0)
}

test("summaries start folded when the chat opens in the Summaries tab", async ({ page }) => {
  const chat = await fixture("Folded open")
  await prepare(page, "summaries")
  await page.goto(`${server().url}/chats/${chat.id}`)
  await expectAllFolded(page)
  await messages(page).hover()
  await page.mouse.wheel(0, -500)
  await expect(messages(page).locator("[data-timeline-summary]").nth(1)).toBeInViewport()
  await expectAllFolded(page)
  await shoot(page, "summaries-folded")
  await expectLayout(page, test.info(), "summaries-folded-1250-dark")
})

test("summaries start folded at a link to a summarized message, and after a switch from Messages", async ({ page }) => {
  const chat = await fixture("Folded link")
  await prepare(page, "summaries")
  await page.goto(`${server().url}/chats/${chat.id}?slot=${chat.entries[5]!.slotId}`)
  await expectAllFolded(page)
  // Read the summarized messages in Messages, then switch: nothing opens on its own.
  await messages(page).getByRole("tab", { name: "Messages", exact: true }).first().click()
  // The switch keeps the reader's place (summaryTabs.spec.ts): scroll up to the third message.
  await messages(page).hover()
  for (let i = 0; i < 40 && (await article(page, chat.entries[2]!).count()) === 0; i++) {
    await page.mouse.wheel(0, -400)
    await page.waitForTimeout(50)
  }
  await article(page, chat.entries[2]!).scrollIntoViewIfNeeded()
  await page.mouse.wheel(0, -200)
  await page.waitForTimeout(300)
  await messages(page).getByRole("tab", { name: "Summaries", exact: true }).first().click()
  await expectAllFolded(page)
  await page.reload()
  await expectAllFolded(page)
  // The reader opens one: only that one opens, and it stays open.
  const second = messages(page).locator(`[data-timeline-summary="${chat.summaries[1]!.id}"]`)
  await second
    .getByRole("button", { name: /^Show the / })
    .first()
    .click()
  await expect(second.locator("article[data-slot]")).toHaveCount(4)
  await expect(messages(page).locator('[data-timeline-summary] button[aria-expanded="true"]')).toHaveCount(1)
})

test("a summarized message's icon opens its summary in the Summaries tab", async ({ page }) => {
  const chat = await fixture("Icon opens")
  await prepare(page, "originals")
  await page.goto(`${server().url}/chats/${chat.id}?slot=${chat.entries[9]!.slotId}`)
  const message = article(page, chat.entries[9]!)
  await expect(message).toBeVisible()
  const icon = message.getByRole("button", { name: /^Summarized: a summary stands in for this message/ })
  // Once the link's flash and placement are over, so the icon stays under the pointer.
  await page.waitForTimeout(1600)
  await icon.hover()
  await expect(
    page.getByText("Click to open the summary this message is part of.", { exact: false }).last()
  ).toBeVisible()
  await shoot(page, "summarized-icon-hover")
  await icon.click()
  const row = page.locator(`li[data-summary="${chat.summaries[2]!.id}"]`)
  await expect(row).toBeVisible()
  await expect(row).toHaveAttribute("data-flashing", "")
  await expect(row).toHaveClass(/border-accent/)
  await expect(row).toBeInViewport()
  await shoot(page, "summarized-icon-opened")
  await expectLayout(page, test.info(), "summarized-icon-opened-1250-dark")
})
