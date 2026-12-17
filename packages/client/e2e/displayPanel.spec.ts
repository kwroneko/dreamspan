import { expect, test } from "@playwright/test"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { asUser } from "./support/rpc.ts"
import { expandDisplaySection } from "./support/panel.ts"
import { expectLayout } from "./support/layoutAudit.ts"

const server = serverPerFile(withAdmin)

for (const width of [1440, 390]) {
  test(`Display groups chat and account settings at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
    await page.emulateMedia({ colorScheme: width === 390 ? "light" : "dark", reducedMotion: "reduce" })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const chat = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      api.CreateChat({ title: "Display test" })
    )
    await page.goto(`${server().url}/chats/${chat.id}?panel=interface`)
    const panel = page.getByRole("tabpanel", { name: "Display" })
    const toggle = (name: string) => panel.getByRole("button", { name, exact: true })
    const capture = async (label: string) => {
      if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath(`display-${width}-${label}.png`) })
      expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }
    await expect(toggle("Appearance")).toHaveAttribute("aria-expanded", "true")
    await expect(toggle("This chat’s background")).toHaveAttribute("aria-expanded", "false")
    await expect(panel.getByRole("radio", { name: "System" })).toBeChecked()
    await expect(panel.getByRole("textbox", { name: "Custom CSS" })).toHaveCount(0)
    await capture("initial")
    await expectLayout(page, info, "display-initial-" + width, { scope: '[role="tabpanel"][aria-label="Display"]' })
    await toggle("Appearance").press("Enter")
    await expect(panel.getByRole("slider", { name: "Font scale" })).toBeHidden()
    await expandDisplaySection(page, "This chat’s background")
    await expect(panel.getByText("Global gallery")).toHaveCount(0)
    await panel.getByRole("button", { name: "None (solid)" }).click()
    await toggle("This chat’s background").click()
    await expect(toggle("This chat’s background")).toHaveAccessibleDescription("Solid colour")
    for (const name of [
      "Layout & input",
      "Backgrounds",
      "Message details",
      "Chat activity",
      "Formatting & media",
      "Custom CSS"
    ]) {
      await expandDisplaySection(page, name)
      const group = panel.getByRole("group", { name, exact: true })
      await expect(group).toBeVisible()
      await group.scrollIntoViewIfNeeded()
      await capture(name.split(" ")[0]!)
      await expectLayout(page, info, `display-${width}-${name.split(" ")[0]}`, {
        scope: '[role="tabpanel"][aria-label="Display"]'
      })
      await toggle(name).click()
      await expect(group).toBeHidden()
    }
    await expandDisplaySection(page, "Appearance")
    await panel.getByRole("slider", { name: "Font scale" }).press("End")
    await expect(panel.getByRole("slider", { name: "Font scale" })).toHaveAttribute("aria-valuetext", "150%")
    await capture("scaled")
    await toggle("Reset to 100%").click()
    await expect(toggle("Reset to 100%")).toHaveCount(0)
    if (width === 1440) {
      await page.setViewportSize({ width: 1920, height: 1100 })
      await page.getByRole("separator", { name: "Resize chat panel", exact: true }).press("End")
      await expandDisplaySection(page, "Layout & input")
      await capture("wide")
      await expectLayout(page, info, "display-wide", { scope: '[role="tabpanel"][aria-label="Display"]' })
    }
  })
}
