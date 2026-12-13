// Corner actions (branch count + pin) stay clear of cast portraits at narrow widths,
// classic scrollbars, multi-digit branch counts, and elevated UI font scales.
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import { showAppNavigation } from "./support/appMenu.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

test.use({
  reducedMotion: "reduce",
  launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"], args: ["--disable-features=OverlayScrollbar"] }
})

const server = serverPerFile(withAdmin)

const CASES = [
  { name: "Solo pin", castCount: 1, extraForks: 0 },
  { name: "Pair three branches", castCount: 2, extraForks: 2 },
  { name: "Trio sixteen branches", castCount: 3, extraForks: 15 },
  { name: "Trio pin only", castCount: 3, extraForks: 0 }
] as const

test.beforeAll(async () => {
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const cards = []
      for (const name of ["North", "Harbor", "Quay"]) {
        cards.push(yield* api.CreateCard({ label: name, name }))
      }
      for (const item of CASES) {
        const started = yield* api.StartChat({
          cards: cards.slice(0, item.castCount).map((c) => c.entityId),
          persona: null,
          greeting: null,
          first: {
            _tag: "Send",
            content: "Lanterns glow along the jetty at dusk.",
            speakerEntityId: cards[0]!.entityId
          }
        })
        yield* api.RenameChat({ chatId: started.chat.id, name: item.name })
        for (let i = 0; i < item.extraForks; i++) {
          yield* api.CreateFork({
            chatId: started.chat.id,
            fromForkId: null,
            atSlotId: started.entry.slotId
          })
        }
      }
    })
  )
})

for (const fontScale of [100, 125, 150] as const) {
  test(`actions never overlap portraits at ${fontScale}% font scale`, async ({ page }, info) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width: 1440, height: 1000 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/?side=chats`)
    await showAppNavigation(page)
    await page.evaluate((scale) => {
      if (scale === 100) document.documentElement.style.removeProperty("--font-scale")
      else document.documentElement.style.setProperty("--font-scale", String(scale / 100))
    }, fontScale)

    const panel = page.getByRole("complementary", { name: "Sidebar", exact: true })
    const grip = page.getByRole("separator", { name: "Resize sidebar", exact: true })
    const chats = panel.getByRole("region", { name: "Chats", exact: true })
    await expect(chats.locator("[data-fork-row]")).toHaveCount(CASES.length)

    for (const panelWidth of [220, 260, 320] as const) {
      await grip.focus()
      await page.keyboard.press("Home")
      for (let w = 220; w < panelWidth; w += 10) await page.keyboard.press("ArrowRight")
      await expect(grip).toHaveAttribute("aria-valuenow", String(panelWidth))

      for (const item of CASES) {
        const row = chats.locator("[data-fork-row]", { hasText: item.name })
        await row.scrollIntoViewIfNeeded()
        const box = await row.evaluate((el) => {
          const rect = (node: Element) => {
            const r = node.getBoundingClientRect()
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
          }
          const actions = el.querySelector("[data-row-actions]")!
          const branches = el.querySelector("[data-branches-button]")
          return {
            row: rect(el),
            open: rect(el.querySelector(".fork-row-open")!),
            portraits: rect(el.querySelector("[data-row-portraits]")!),
            text: rect(el.querySelector("[data-row-text]")!),
            actions: rect(actions),
            branches: branches ? rect(branches) : null,
            pin: rect(el.querySelector("button[aria-label^='Pin '], button[aria-label^='Unpin ']")!)
          }
        })

        // Actions and portraits stay within the row bounds.
        expect(box.actions.left, `${fontScale}% ${panelWidth}px ${item.name} actions.left`).toBeGreaterThanOrEqual(
          box.row.left
        )
        expect(box.actions.right, `${fontScale}% ${panelWidth}px ${item.name} actions.right`).toBeLessThanOrEqual(
          box.row.right
        )
        expect(box.portraits.left, `${fontScale}% ${panelWidth}px ${item.name} portraits.left`).toBeGreaterThanOrEqual(
          box.row.left
        )

        // Actions never overlap portraits (separated horizontally or vertically).
        const horizGap = box.actions.left - box.portraits.right
        const vertGap = box.portraits.top - box.actions.bottom
        expect(
          horizGap >= 4 || vertGap >= 4,
          `${fontScale}% ${panelWidth}px ${item.name}: horizGap=${horizGap.toFixed(1)} vertGap=${vertGap.toFixed(1)}`
        ).toBe(true)

        // Actions never overlap text either.
        const textHorizGap = box.actions.left - box.text.right
        const textVertGap = box.text.top - box.actions.bottom
        expect(
          textHorizGap >= 0 || textVertGap >= 4,
          `${fontScale}% ${panelWidth}px ${item.name} text: horiz=${textHorizGap.toFixed(1)} vert=${textVertGap.toFixed(1)}`
        ).toBe(true)

        // When there is ample room (100% scale, 320px sidebar), actions still share the top line with portraits.
        if (fontScale === 100 && panelWidth === 320 && item.name === "Trio sixteen branches") {
          expect(horizGap).toBeGreaterThanOrEqual(4)
          expect(box.branches!.top).toBeCloseTo(box.pin.top, 0)
          expect(box.pin.top).toBeCloseTo(box.portraits.top, 0)
        }
      }
      if (panelWidth === 220) {
        await expectLayout(page, info, `clearance-${fontScale}-${panelWidth}`, {
          scope: 'section[aria-label="Chats"]'
        })
      }
    }
  })
}
