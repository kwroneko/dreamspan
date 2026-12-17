// A menu is capped by the room in the window and a generous 44rem (ui/Menu.tsx), so the chat
// header's ⋯ menu, among the tallest fixed menus, opens whole with room to spare; it scrolls
// only in a window too short for it (at 500 px tall it moves up to fit; at 420 it scrolls). Synthetic chat.
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)

for (const [width, height] of [
  [1250, 1000],
  [2560, 1440],
  [1250, 500],
  [1250, 420]
] as const)
  test(`the chat actions menu fits unless the window is too short: ${width}x${height}`, async ({ page }, info) => {
    const chat = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        const card = yield* api.CreateCard({ label: `Harbor ${width}x${height}`, name: "Harbor" })
        const started = yield* api.StartChat({
          cards: [card.entityId],
          persona: null,
          greeting: null,
          first: { _tag: "Send", content: "Hello.", speakerEntityId: null }
        })
        const chat = started.chat
        // A second branch, so the menu shows its branch items too: all twelve.
        yield* api.CreateFork({ chatId: chat.id, fromForkId: null, atSlotId: chat.activeLeafSlotId })
        return chat
      })
    )
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
    await page.addInitScript(() => localStorage.setItem("dreamspan.theme", "dark"))
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chat.id}`)
    await expect(page.getByTestId("composer")).toBeVisible()

    await page.getByRole("button", { name: "Chat actions", exact: true }).click()
    const menu = page.getByRole("menu").filter({ has: page.getByRole("menuitem", { name: "Delete chat" }) })
    await expect(menu).toBeVisible()
    const size = await menu.evaluate((element) => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
      const box = element.getBoundingClientRect()
      return {
        client: element.clientHeight,
        scroll: element.scrollHeight,
        cap: 44 * rem,
        top: box.top,
        bottom: box.bottom,
        items: element.querySelectorAll('[role="menuitem"]').length
      }
    })
    console.log(`menu ${width}x${height}`, JSON.stringify(size))
    expect(size.items).toBe(12)
    expect(size.top).toBeGreaterThanOrEqual(0)
    expect(size.bottom).toBeLessThanOrEqual(height)
    if (height >= 500) {
      expect(size.scroll).toBeLessThanOrEqual(size.client)
      // Room to spare: the cap clears this menu by a wide margin.
      expect(size.scroll * 1.4).toBeLessThan(size.cap)
      // It used to stop at 28rem, just short of its twelve items.
      expect(size.scroll).toBeGreaterThan(28 * 16)
    } else {
      expect(size.scroll).toBeGreaterThan(size.client)
    }
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`chat-actions-menu-${width}x${height}-dark.png`) })
    await expectLayout(page, info, `chat actions menu ${width}x${height}`, { scope: '[role="menu"]', hovered: true })
  })
