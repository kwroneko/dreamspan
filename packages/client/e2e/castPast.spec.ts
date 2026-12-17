// "Earlier in this chat" (owner, 2026-11-29): the Cast tab lists who wrote on this branch and is
// no longer in the chat (a persona played before, a character who left), each row opening that
// card's tab with its editor, its ⋯ (and a right click) offering the card's own actions. At
// 1250 dark, 1920 and 2560, with the layout audit and screenshots; a chat whose cast never
// changed shows no such section.
import { expect, test } from "@playwright/test"
import type { ChatId, EntityId, SlotId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { openPanel } from "./support/panel.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
let chatId = ""
let plainId = ""

test.beforeAll(async () => {
  ;[chatId, plainId] = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const host = yield* api.CreateCard({ label: "Tobin", name: "Tobin", version: "Lighthouse keeper" })
      const wren = yield* api.CreateCard({ label: "Wren", name: "Wren" })
      const ada = yield* api.CreateCard({ label: "Ada", name: "Ada", version: "Old road" })
      const bo = yield* api.CreateCard({ label: "Bo", name: "Bo" })
      for (const persona of [ada, bo]) yield* api.SetPersona({ entityId: persona.entityId, persona: true })
      const chat = yield* api.CreateChat({ title: "The old road" })
      const id = chat.id as ChatId
      const change = (slotId: SlotId | null, change: Parameters<typeof api.ChangeCast>[0]["change"]) =>
        api.ChangeCast({ chatId: id, slotId, change })
      const send = (parent: SlotId | null, speaker: EntityId, content: string) =>
        Effect.map(
          api.SendMessage({
            chatId: id,
            parentSlotId: parent,
            branch: false,
            content,
            speakerEntityId: speaker,
            reply: false
          }),
          (sent) => (sent as { entry?: { slotId: SlotId } }).entry!.slotId
        )
      yield* change(null, { _tag: "Join", entityId: host.entityId })
      yield* change(null, { _tag: "Join", entityId: wren.entityId })
      yield* change(null, { _tag: "Persona", entityId: ada.entityId })
      const first = yield* send(null, ada.entityId, "The road is longer than I remembered.")
      const second = yield* send(first, wren.entityId, "Then we rest at the inn.")
      yield* change(second, { _tag: "Leave", entityId: wren.entityId })
      yield* change(second, { _tag: "Persona", entityId: bo.entityId })
      yield* send(second, bo.entityId, "Morning. Where did everyone go?")

      const plain = yield* api.CreateChat({ title: "Just Tobin" })
      yield* api.ChangeCast({ chatId: plain.id, slotId: null, change: { _tag: "Join", entityId: host.entityId } })
      return [id as string, plain.id as string] as const
    })
  )
})

const sizes = [
  { width: 1250, height: 900, theme: "dark" },
  { width: 1920, height: 1080, theme: "light" },
  { width: 2560, height: 1440, theme: "dark" }
] as const

for (const { width, height, theme } of sizes)
  test(`earlier cast members open their cards at ${width} in ${theme}`, async ({ page }, info) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chatId}`)

    const cast = await openPanel(page, "Cast")
    await expect(cast.getByRole("group", { name: "Your persona" })).toContainText("Bo")
    const characters = cast.getByRole("list", { name: "Characters in this chat", exact: true })
    await expect(characters.getByRole("listitem")).toHaveCount(1)
    const earlier = cast.getByRole("list", { name: "Earlier in this chat", exact: true })
    // Latest first: Wren wrote after Ada.
    await expect(earlier.getByRole("listitem")).toHaveText([/Wren/, /Ada/])
    await expect(cast.getByRole("heading", { name: "Earlier in this chat", exact: true })).toBeVisible()
    const ada = earlier.getByRole("listitem", { name: "Ada", exact: true })
    await expect(ada.locator("[data-card-version]")).toHaveText("Old road")
    await expect(ada.locator("[data-persona-badge]")).toHaveText("Persona")
    await expectLayout(page, info, `cast-past-${width}-${theme}`, { scope: '[role="tabpanel"]' })
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath(`cast-past-${width}-${theme}.png`) })

    // The ⋯ has the card's own actions and the ways back, nothing about its place in the cast.
    await ada.getByRole("button", { name: "More for Ada", exact: true }).click()
    const menu = page.getByRole("menu", { name: "More for Ada", exact: true })
    await expect(menu.getByRole("menuitem", { name: /^Chats as Ada/ })).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: /^Edit the card here/ })).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: /^Use as my persona/ })).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: /^Add to chat/ })).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: /^Fork for this chat/ })).toHaveCount(0)
    await expect(menu.getByRole("menuitem", { name: /^Use another version/ })).toHaveCount(0)
    await expect(menu.getByRole("menuitem", { name: /^Remove from chat/ })).toHaveCount(0)
    await expectLayout(page, info, `cast-past-menu-${width}-${theme}`, { scope: '[role="menu"]' })
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`cast-past-menu-${width}-${theme}.png`) })
    await page.keyboard.press("Escape")
    await expect(menu).toBeHidden()

    // A right click on the row opens the same menu.
    await earlier
      .getByRole("listitem", { name: "Wren", exact: true })
      .click({ button: "right", position: { x: 200, y: 20 } })
    const wrenMenu = page.getByRole("menu", { name: "More for Wren", exact: true })
    await expect(wrenMenu.getByRole("menuitem", { name: /^Chats with Wren/ })).toBeVisible()
    await page.keyboard.press("Escape")

    // The name opens the card's tab with its editor.
    await ada.getByRole("button", { name: "Ada: open their card", exact: true }).click()
    const tabs = page.getByRole("tablist", { name: "Characters", exact: true })
    await expect(tabs.getByRole("tab", { name: "Ada", exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(page.getByText("This character isn't in the chat on this branch.")).toHaveCount(0)
    await expect(page.locator('[role="tabpanel"]:visible [data-card-header-row]').first()).toContainText("Ada")
    await expectLayout(page, info, `cast-past-card-${width}-${theme}`, { scope: '[role="tabpanel"]' })
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`cast-past-card-${width}-${theme}.png`) })
  })

test("a chat whose cast never changed has no earlier section", async ({ page }) => {
  await page.setViewportSize({ width: 1250, height: 900 })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${plainId}`)
  const cast = await openPanel(page, "Cast")
  await expect(cast.getByRole("list", { name: "Characters in this chat", exact: true })).toBeVisible()
  await expect(cast.getByText("Earlier in this chat")).toHaveCount(0)
})
