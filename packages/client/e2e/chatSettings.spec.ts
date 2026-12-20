// Independent chat settings, their existing destinations, and persistence at both widths/themes.
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { stCardV2 } from "../../server/test/formats/support.ts"
import { openPanel } from "./support/panel.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser, loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)

for (const width of [1440, 390])
  for (const theme of [width === 390 ? "dark" : "light"] as const) {
    test(`chat settings at ${width} ${theme}`, async ({ page }, info) => {
      test.setTimeout(120_000)
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.emulateMedia({ colorScheme: theme })
      await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), theme)
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      const card = stCardV2()
      const imported = await page.request.post(`${server().url}/library/import?name=synthetic.json`, {
        data: Buffer.from(JSON.stringify(card)),
        headers: { origin: server().url, "content-type": "application/octet-stream" }
      })
      expect(imported.status()).toBe(200)
      const entityId = (await imported.json()).library.ref.entityId as EntityId
      const { chat, slotId } = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
        Effect.map(
          api.StartChat({
            cards: [entityId],
            persona: null,
            greeting: null,
            first: { _tag: "Send", content: "The lamp is lit.", speakerEntityId: null }
          }),
          (r) => ({ chat: r.chat, slotId: r.entry.slotId })
        )
      )
      const cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
      const read = () =>
        withCookie(server(), cookie, (api) => api.GetCast({ chatId: chat.id, slotId, forkId: chat.currentForkId }))
      await page.goto(`${server().url}/chats/${chat.id}`)
      let settings = await openPanel(page, "This chat")
      await expect(settings.getByRole("combobox", { name: "Reply mode" })).toHaveCount(0)
      const back = () => settings.getByRole("button", { name: "This chat", exact: true }).click()
      const prompt = () => settings.getByRole("button", { name: /^Prompt details/ })
      const context = () => settings.getByRole("button", { name: /^Who sees what/ })
      const swap = () => settings.getByRole("switch", { name: /^Card swap/ })
      const audit = async (name: string) => {
        await expectLayout(page, info, name, { scope: '[role="tabpanel"][aria-label="This chat"]' })
        if (process.env.SCREENSHOT_DIR) {
          mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true })
          await settings.screenshot({ path: resolve(process.env.SCREENSHOT_DIR, `${name}-${width}-${theme}.png`) })
        }
      }
      await expect(settings.getByRole("combobox", { name: "Who replies" })).toHaveText("Natural order")
      await expect(swap()).toBeVisible()
      await expect(settings).toHaveText(/Next reply override.*Card swap.*Summarize older messages/s)
      await expect(settings.getByRole("heading", { name: "On this branch", exact: true })).toHaveCount(0)
      await expect(settings.getByRole("heading", { name: /^All branches/ })).toHaveCount(0)
      const scope = settings.getByText("Applies to all branches of this chat", { exact: true })
      await expect(scope).toBeVisible()
      await expect(scope).toHaveCSS("font-style", "italic")
      await expect(settings.getByRole("combobox", { name: "External media" })).toHaveAccessibleDescription(
        /Applies to all branches of this chat/
      )
      await audit("settings-default")
      await expect(context()).toContainText("One shared context")
      await expect(settings.getByRole("button", { name: /^Model access/ })).toHaveCount(0)
      await context().click()
      await expect(settings.getByRole("radio", { name: /^One shared context/ })).toBeChecked()
      await settings.getByRole("radio", { name: /^Separate contexts/ }).click()
      await expect(settings.getByRole("radiogroup", { name: "Who's in the scene" })).toBeVisible()
      await back()
      await expect(context()).toBeFocused()
      await expect(context()).toContainText("Each character sees their own scenes")
      await settings.getByRole("button", { name: /^Thinking across turns/ }).click()
      await expect(settings.getByRole("region", { name: "Thinking preservation" })).toBeVisible()
      await audit("thinking")
      await back()
      await prompt().click()
      await expect(settings.getByRole("textbox", { name: "Your name {{user}}" })).toBeVisible()
      await expect(settings.getByRole("textbox", { name: "Character name {{char}}" })).toBeVisible()
      await expect(settings.getByRole("combobox", { name: /^Message roles/ })).toHaveText("By author")
      await expect(settings.getByRole("combobox", { name: /^HTML in older messages/ })).toHaveText("As written")
      await expect(swap()).toHaveCount(0)
      await audit("prompt-details")
      await back()
      await expect(swap()).not.toBeChecked()
      await swap().click()
      await expect.poll(async () => (await read()).cardsRotation).toBe(true)
      await page.reload()
      settings = await openPanel(page, "This chat")
      await expect(swap()).toBeChecked()
      await expect(prompt()).toHaveAccessibleName("Prompt details {{user}} and {{char}}, user/assistant roles, HTML")
      await withCookie(server(), cookie, (api) =>
        api.ChangeCast({
          chatId: chat.id,
          slotId,
          forkId: chat.currentForkId,
          change: { _tag: "Workflow", ref: "builtin:story-tools" }
        })
      )
      const access = settings.getByRole("button", { name: /^Model access/ })
      await access.click()
      const description = settings.getByRole("checkbox", { name: "Description", exact: true }).first()
      await description.click()
      await expect(description).toBeChecked()
      await expect(settings.getByRole("button", { name: "Reset", exact: true }).first()).toBeVisible()
      await audit("model-access")
      await back()
      await expect(access).toContainText("Extra edits allowed")
      await expect(access).toContainText("1 card field")
      await access.click()
      await settings.getByRole("button", { name: "Reset", exact: true }).first().click()
      await expect(description).not.toBeChecked()
      await back()
      await expect(access).not.toContainText("Extra edits allowed")
      await audit("settings-story-tools")
      const next = settings.getByRole("button", { name: "Next reply override", exact: true })
      const picker = page.getByRole("dialog", { name: "Who replies next", exact: true })
      const auto = picker.getByRole("radio", { name: /^Auto/ })
      const noOne = picker.getByRole("radio", { name: "No one", exact: true })
      const character = picker.getByRole("radio", {
        name: `${card.data.name} · ${card.data.character_version}`,
        exact: true
      })
      await next.click()
      await expect(next).toHaveAttribute("aria-expanded", "true")
      await expect(auto).toBeChecked()
      await page.keyboard.press("Escape")
      await expect(picker).toBeHidden()
      await expect(next).toBeFocused()
      await next.click()
      await noOne.click()
      await expect(next).toHaveText("No one")
      await next.click()
      await expect(noOne).toBeChecked()
      await character.click()
      await expect(next).toHaveText(card.data.name)
      await expect(settings.getByText("For one reply, then No one.")).toBeVisible()
      await next.click()
      await expect(character).toBeChecked()
      await auto.click()
      await expect(next).toHaveText("Auto")
      await settings.getByRole("button", { name: /^Decision models/ }).click()
      await settings.getByRole("link", { name: "Set up decision models" }).click()
      await expect(page).toHaveURL(/\/settings\/connections/)
    })
  }

for (const width of [1440, 390]) {
  test(`Card swap stays on the workshop overview without Next reply override at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const workshop = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      api.CreateWorkshop({ title: "Workshop settings" })
    )
    await page.goto(`${server().url}/chats/${workshop.id}`)
    const settings = await openPanel(page, "This chat")
    await expect(settings.getByRole("switch", { name: "Card swap", exact: true })).toBeVisible()
    await expect(settings.getByRole("region", { name: "Who replies", exact: true })).toHaveCount(0)
    await expectLayout(page, info, "workshop-settings", { scope: '[role="tabpanel"][aria-label="This chat"]' })
  })
}
