// Theme (System / Light / Dark) and custom CSS in Settings → Interface (owner, 2026-11-29): both
// saved with the account, the theme painted before the app loads, the CSS after the app's own.
import { expect, test, type Page } from "@playwright/test"
import { DEFAULT_DISPLAY_PREFS } from "@dreamspan/shared/chatApi.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { loginCookie, withCookie, type Client } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import type { Effect } from "effect"

const server = serverPerFile(withAdmin)
// One session for the file's reads and writes: polling with a login each time meets the login limit.
let cookie: Promise<string> | null = null
const admin = async <A>(run: (api: Client) => Effect.Effect<A, unknown>) =>
  withCookie(server(), await (cookie ??= loginCookie(server(), ADMIN.handle, ADMIN.password)), run)
const prefs = () => admin((api) => api.GetDisplayPrefs({}))
const reset = () =>
  admin((api) =>
    api.SetDisplayPrefs({
      prefs: {
        theme: DEFAULT_DISPLAY_PREFS.theme,
        customCss: DEFAULT_DISPLAY_PREFS.customCss,
        customCssEnabled: DEFAULT_DISPLAY_PREFS.customCssEnabled
      }
    })
  )

const dataTheme = (page: Page) => page.evaluate(() => document.documentElement.getAttribute("data-theme"))
const token = (page: Page, name: string) =>
  page.evaluate((name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim(), name)
const canvasOf = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor)

const MARK = "rgb(204, 0, 255)"
const CSS = `:root { --accent: ${MARK}; }`

test.describe.configure({ mode: "serial" })

for (const width of [1250, 1920, 390])
  for (const scheme of ["light", "dark"] as const)
    test(`theme and custom CSS at ${width}px in ${scheme}`, async ({ page }, info) => {
      test.setTimeout(120_000)
      await reset()
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" })
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      await page.goto(`${server().url}/settings/interface`)

      const themes = page.getByRole("radiogroup").filter({ has: page.getByRole("radio", { name: /^System/ }) })
      const system = themes.getByRole("radio", { name: /^System/ })
      const light = themes.getByRole("radio", { name: /^Light/ })
      const dark = themes.getByRole("radio", { name: /^Dark/ })
      await expect(system).toBeChecked()
      expect(await dataTheme(page)).toBeNull()
      const systemCanvas = await canvasOf(page)

      const slug = `${width}-${scheme}`
      await expectLayout(page, info, `settings-interface-${slug}`)
      await page.screenshot({ path: info.outputPath(`interface-${slug}.png`), fullPage: false })

      // The other theme than the system's, then the system's own, kept on the account.
      const other = scheme === "light" ? dark : light
      const otherName = scheme === "light" ? "dark" : "light"
      await other.click()
      await expect.poll(() => dataTheme(page)).toBe(otherName)
      await expect.poll(() => canvasOf(page)).not.toBe(systemCanvas)
      await expect.poll(async () => (await prefs()).theme).toBe(otherName)
      // Reloaded, the theme is on the page before the app has run.
      await page.reload({ waitUntil: "commit" })
      await page.waitForFunction(() => document.body !== null)
      expect(await dataTheme(page)).toBe(otherName)
      await expect(other).toBeChecked()
      await page.screenshot({ path: info.outputPath(`interface-${slug}-as-${otherName}.png`), fullPage: false })
      await (scheme === "light" ? light : dark).click()
      await expect.poll(() => dataTheme(page)).toBe(scheme)
      await expect.poll(() => canvasOf(page)).toBe(systemCanvas)
      await system.click()
      await expect.poll(() => dataTheme(page)).toBeNull()
      await expect.poll(async () => (await prefs()).theme).toBe("system")
      await page.reload()
      await expect(system).toBeChecked()
      expect(await dataTheme(page)).toBeNull()

      // Custom CSS applies as it's typed, is kept, and switches off without losing its text.
      const accent = await token(page, "--accent")
      const editor = page.getByRole("textbox", { name: "Custom CSS" })
      await editor.click()
      await page.keyboard.insertText(CSS)
      await expect.poll(() => token(page, "--accent")).toBe(MARK)
      await expect.poll(async () => (await prefs()).customCss).toBe(CSS)
      // In portals too: the Custom CSS explanation's popup.
      const about = page.getByRole("button", { name: "About Custom CSS" })
      await about.hover()
      const popup = page
        .locator("[data-layout-overlay] [role], [data-layout-overlay] > *")
        .filter({ hasText: "--canvas" })
      await expect(popup.first()).toBeVisible()
      await page.screenshot({ path: info.outputPath(`interface-${slug}-css-help.png`), fullPage: false })
      expect(await popup.first().evaluate((node) => getComputedStyle(node).getPropertyValue("--accent").trim())).toBe(
        MARK
      )
      await page.mouse.move(0, 0)
      await page.screenshot({ path: info.outputPath(`interface-${slug}-custom.png`), fullPage: false })
      await page.reload()
      await expect.poll(() => token(page, "--accent")).toBe(MARK)

      const use = page.getByRole("switch", { name: "Use custom CSS" })
      await expect(use).toBeChecked()
      await use.click()
      await expect.poll(() => token(page, "--accent")).toBe(accent)
      await expect(page.getByRole("textbox", { name: "Custom CSS" })).toContainText(CSS)
      await expect.poll(async () => (await prefs()).customCssEnabled).toBe(false)
      await page.reload()
      await expect(use).not.toBeChecked()
      expect(await token(page, "--accent")).toBe(accent)
      await expectLayout(page, info, `settings-interface-${slug}-css-off`)
      await use.click()
      await expect.poll(() => token(page, "--accent")).toBe(MARK)

      // A stylesheet that hides the page: the address's customCss=off loads without it.
      await admin((api) => api.SetDisplayPrefs({ prefs: { customCss: "main { display: none !important; }" } }))
      await page.reload()
      await expect(page.locator("main").first()).toBeHidden()
      await page.goto(`${server().url}/settings/interface?customCss=off`)
      await expect(use).toBeVisible()
      await expect(use).toBeChecked()
      await use.click()
      await expect.poll(async () => (await prefs()).customCssEnabled).toBe(false)
      await page.goto(`${server().url}/settings/interface`)
      await expect(use).toBeVisible()
      await reset()
    })

test("another tab of the account follows the theme and the custom CSS", async ({ page, context }) => {
  test.setTimeout(90_000)
  await reset()
  await page.emulateMedia({ colorScheme: "light" })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/interface`)
  const second = await context.newPage()
  await second.emulateMedia({ colorScheme: "light" })
  await second.goto(`${server().url}/`)
  await expect(second.locator("main").first()).toBeVisible()
  await page.getByRole("radio", { name: /^Dark/ }).click()
  await expect.poll(() => dataTheme(second)).toBe("dark")
  const editor = page.getByRole("textbox", { name: "Custom CSS" })
  await editor.click()
  await page.keyboard.insertText(CSS)
  await expect.poll(() => token(second, "--accent")).toBe(MARK)
  await page.getByRole("switch", { name: "Use custom CSS" }).click()
  await expect.poll(() => token(second, "--accent")).not.toBe(MARK)
  await page.getByRole("radio", { name: /^System/ }).click()
  await expect.poll(() => dataTheme(second)).toBeNull()
  await reset()
})
