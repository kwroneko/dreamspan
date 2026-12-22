// Stored functions where they're mounted (spec/JAVASCRIPT.md §9, Editor), against the real server:
// beside a stage's Tool calls, beside a workshop's with its capability row, and the library in
// settings, wide and on a phone. Synthetic data only.
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { expect, type Locator, type Page, test } from "@playwright/test"
import { expectLayout } from "./support/layoutAudit.ts"
import { closePanel, openPanel } from "./support/panel.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile({ ...withAdmin, JAVASCRIPT_TOOLS: "on" })
test.describe.configure({ mode: "parallel" })

let cookie = ""
test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
})
const rpc = <A>(use: Parameters<typeof withCookie<A>>[2]) => withCookie(server(), cookie, use)

const shot = async (what: Page | Locator, name: string) => {
  if (!process.env.SCREENSHOT_DIR) return
  mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true })
  await what.screenshot({ path: resolve(process.env.SCREENSHOT_DIR, `${name}.png`) })
}
/** Starts a new function, types its code and reloads: the panel and the text are back by themselves. */
const typedAndReloaded = async (page: Page, dialog: Locator) => {
  await dialog.getByRole("button", { name: "New", exact: true }).click()
  const code = dialog.getByRole("textbox", { name: "Code", exact: true })
  await expect(code).toBeEditable()
  await code.click()
  await page.keyboard.insertText("return 1 + 2")
  await expect(code).toContainText("return 1 + 2")
  // Saved by then: a reload right after typing is textDurability.spec.ts's.
  await page.waitForTimeout(2000)
  await page.reload()
  await expect(code).toContainText("return 1 + 2")
}

for (const [width, scheme] of [
  [1440, "light"],
  [390, "dark"]
] as const) {
  const start = async (page: Page) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), scheme)
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  }

  test(`a stage's functions are the open story's, and a reload comes back to one, at ${width}`, async ({
    page
  }, info) => {
    await start(page)
    const chat = await rpc((api) => api.CreateChat({ title: "Synthetic story" }))
    await page.goto(`${server().url}/chats/${chat.id}`)
    const panel = await openPanel(page, "Workflow")
    const stage = panel.locator("article").first()
    await stage.locator("button[aria-expanded]").first().click()
    const button = stage.getByRole("button", { name: "Functions", exact: true })
    await button.scrollIntoViewIfNeeded()
    await expect(stage.getByRole("combobox", { name: "Tool calls" })).toBeVisible()
    await expectLayout(page, info, `stage-functions-${width}`, { scope: '[role="tabpanel"][aria-label="Workflow"]' })
    await shot(panel, `stage-${width}`)

    await button.click()
    const dialog = page.getByRole("dialog", { name: "Functions for Writer", exact: true })
    await typedAndReloaded(page, dialog)
    await shot(page, `stage-panel-${width}`)
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click()
    await expect(dialog).toHaveCount(0)
    await expect(page).not.toHaveURL(/functions/)
    await expect(button).toBeVisible()
  })

  test(`a workshop's functions stand beside its Tool calls, and its library asks first, at ${width}`, async ({
    page
  }, info) => {
    await start(page)
    const { id } = await rpc((api) => api.CreateWorkshop({ title: "Synthetic workshop" }))
    const row = page.locator('[data-capability="library.functions"]')
    const chip = page.getByRole("button", { name: /^What the assistant may do/ })
    await page.goto(`${server().url}/chats/${id}`)
    await chip.click()
    await expect(row).toHaveAttribute("data-mode", "ask")
    await row.scrollIntoViewIfNeeded()
    await expect(page.locator('[data-capability="library.write"]')).toContainText("JavaScript functions")
    await shot(page, `workshop-chip-${width}`)
    await page.keyboard.press("Escape")

    const panel = await openPanel(page, "This chat")
    await panel.getByRole("button", { name: /^Model access/ }).click()
    const button = panel.getByRole("button", { name: "Functions", exact: true })
    await expect(button).toBeVisible()
    await expectLayout(page, info, `workshop-functions-${width}`, {
      scope: '[role="tabpanel"][aria-label="This chat"]'
    })
    await shot(panel, `workshop-${width}`)
    await button.click()
    const dialog = page.getByRole("dialog", { name: "Functions", exact: true })
    await expect(dialog.getByRole("tab", { name: "This workshop" })).toBeVisible()
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click()

    // Without JavaScript the assistant has no tools for the library's functions, so no row either.
    await panel.getByRole("combobox", { name: "Tool calls" }).click()
    await page.getByRole("option", { name: /^Off/ }).click()
    // The sheet covers the composer on a phone. The chip follows the setting without a reload.
    if (width === 390) await closePanel(page)
    await chip.click()
    await expect(page.locator('[data-capability="library.write"]')).toBeVisible()
    await expect(row).toHaveCount(0)
  })

  test(`the library opens from Assistant tools at ${width}`, async ({ page }, info) => {
    await start(page)
    await page.goto(`${server().url}/settings/assistant-tools`)
    const button = page.getByRole("button", { name: "Function library", exact: true })
    await button.scrollIntoViewIfNeeded()
    await expectLayout(page, info, `function-library-${width}`)
    await shot(page, `settings-${width}`)
    await button.click()
    const dialog = page.getByRole("dialog", { name: "Function library", exact: true })
    await typedAndReloaded(page, dialog)
    // Closed at first, so nothing runs by opening a function.
    await expect(dialog.getByRole("button", { name: "Run test" })).toHaveCount(0)
    await dialog.locator("summary").getByText("Test", { exact: true }).click()
    await expect(dialog.getByRole("button", { name: "Run test" })).toBeVisible()
  })
}
