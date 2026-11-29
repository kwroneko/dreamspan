// Theme (System / Light / Dark) and custom CSS in Settings → Interface (owner, 2026-11-29): both
// saved with the account, the theme painted before the app loads, the CSS after the app's own.
import { expect, test, type Page } from "@playwright/test"
import { DEFAULT_DISPLAY_PREFS } from "@dreamspan/shared/chatApi.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { loginCookie, withCookie, type Client } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { SYNTHETIC_TTF } from "./support/syntheticFont.ts"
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

test("custom CSS typed before a reload survives a save still on its way", async ({ page }) => {
  test.setTimeout(90_000)
  await reset()
  // Saves of the custom CSS go nowhere while held: the first waits forever, and the
  // account's queued writes keep the next one behind it.
  let holding = true
  let held = 0
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    upstream.onMessage((data) => socket.send(data))
    socket.onMessage((data) => {
      const request = typeof data === "string" ? (JSON.parse(data) as { tag?: string }) : null
      if (holding && request?.tag === "SetDisplayPrefs") {
        held++
        return
      }
      upstream.send(data)
    })
  })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/interface`)
  const editor = page.getByRole("textbox", { name: "Custom CSS" })
  await editor.click()
  await page.keyboard.insertText(":root {")
  await expect.poll(() => held).toBe(1)
  await page.keyboard.insertText(` --accent: ${MARK}; }`)
  await expect.poll(() => token(page, "--accent")).toBe(MARK)
  // Past the debounce: the last edit's save is queued behind the held one.
  await page.waitForTimeout(800)
  expect(held).toBe(1)
  holding = false
  await page.reload()
  await expect.poll(async () => (await prefs()).customCss).toBe(CSS)
  await expect.poll(() => token(page, "--accent")).toBe(MARK)
  await expect(page.getByRole("textbox", { name: "Custom CSS" })).toContainText(CSS)
  // Saved, the browser copy is gone.
  await expect
    .poll(() =>
      page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("dreamspan.customCssDraft:")))
    )
    .toEqual([])
  await reset()
})

test("signing out takes the theme away, and another account never paints with it", async ({ page }) => {
  test.setTimeout(90_000)
  await reset()
  await admin((api) =>
    api.CreateUser({ handle: "theme-other", displayName: "Other", role: "user", password: "theme-other-password-1" })
  )
  await page.emulateMedia({ colorScheme: "light" })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/interface`)
  await page.getByRole("radio", { name: /^Dark/ }).click()
  await expect.poll(async () => (await prefs()).theme).toBe("dark")
  await page.reload({ waitUntil: "commit" })
  await page.waitForFunction(() => document.body !== null)
  expect(await dataTheme(page)).toBe("dark")

  await page.goto(`${server().url}/settings/account`)
  await page.getByRole("button", { name: "Log out" }).click()
  await page.waitForURL(/\/login/)
  // The sign-in page follows the system from its first paint.
  expect(await dataTheme(page)).toBeNull()
  await page.reload({ waitUntil: "commit" })
  await page.waitForFunction(() => document.body !== null)
  expect(await dataTheme(page)).toBeNull()

  // The other account (following the system) never has the first one's dark, from the first paint on.
  await apiLogin(page.request, server(), "theme-other", "theme-other-password-1")
  await page.goto(`${server().url}/settings/interface`, { waitUntil: "commit" })
  await page.waitForFunction(() => document.body !== null)
  expect(await dataTheme(page)).toBeNull()
  await expect(page.getByRole("radio", { name: /^System/ })).toBeChecked()
  expect(await dataTheme(page)).toBeNull()

  // A session that changes hands without a sign-out (the hint still names the first account):
  // the second account's page drops the first one's theme as soon as the app runs.
  await page.evaluate(() => localStorage.setItem("dreamspan.themeUser", "someone-else"))
  await page.evaluate(() => localStorage.setItem("dreamspan.themeHint:someone-else", "dark"))
  await page.reload({ waitUntil: "commit" })
  await expect(page.getByRole("radio", { name: /^System/ })).toBeChecked()
  expect(await dataTheme(page)).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem("dreamspan.themeUser"))).not.toBe("someone-else")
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

/** A 1×1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
)
const TTF = Buffer.from(SYNTHETIC_TTF.split(",")[1]!, "base64")

test("custom CSS loads fonts, stylesheets and images from other sites", async ({ page }) => {
  test.setTimeout(90_000)
  await reset()
  // Other sites, stubbed: nothing leaves the machine.
  const requested: string[] = []
  await page.route(/^https:\/\/[a-z]+\.example\.test\//, async (route) => {
    const url = new URL(route.request().url())
    requested.push(`${url.hostname}${url.pathname}`)
    const cors = { "access-control-allow-origin": "*" }
    if (url.hostname === "fonts.example.test")
      return route.fulfill({
        contentType: "text/css",
        headers: cors,
        body: '@font-face { font-family: Wren; src: url(https://fontfiles.example.test/wren.ttf) format("truetype"); }\n.imported-mark { outline-color: rgb(1, 2, 3); }'
      })
    if (url.hostname === "fontfiles.example.test" || url.hostname === "type.example.test")
      return route.fulfill({ contentType: "font/ttf", headers: cors, body: TTF })
    return route.fulfill({ contentType: "image/png", body: PNG })
  })
  const violations: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) violations.push(message.text())
  })
  const css = [
    '@import url("https://fonts.example.test/css2?family=Wren");',
    '@font-face { font-family: Lark; src: url(https://type.example.test/lark.ttf) format("truetype"); }',
    "body { background-image: url(https://img.example.test/bg.png); }",
    `:root { --accent: ${MARK}; }`
  ].join("\n")
  await admin((api) => api.SetDisplayPrefs({ prefs: { customCss: css } }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const response = await page.goto(`${server().url}/settings/interface`)
  const policy = response!.headers()["content-security-policy"]!
  expect(policy).toContain("style-src 'self' https://fonts.example.test;")
  expect(policy).toContain("font-src 'self' blob: data: https:;")
  expect(policy).toContain(
    "img-src 'self' blob: data: https://fonts.example.test https://type.example.test https://img.example.test;"
  )
  await expect.poll(() => token(page, "--accent")).toBe(MARK)

  // The import is a stylesheet link after the app's, and its rules apply.
  const link = page.locator("head link[data-custom-css-import]")
  await expect(link).toHaveAttribute("href", "https://fonts.example.test/css2?family=Wren")
  await page.evaluate(() => {
    const probe = document.createElement("span")
    probe.className = "imported-mark"
    probe.id = "imported-probe"
    document.body.append(probe)
  })
  await expect(page.locator("#imported-probe")).toHaveCSS("outline-color", "rgb(1, 2, 3)")
  // Its web font, and the account's own @font-face, load.
  const loaded = (family: string) =>
    page.evaluate(async (family) => (await document.fonts.load(`16px ${family}`)).length, family)
  await expect.poll(() => loaded("Wren")).toBe(1)
  await expect.poll(() => loaded("Lark")).toBe(1)
  await expect.poll(() => requested).toContain("img.example.test/bg.png")
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundImage)).toContain(
    "https://img.example.test/bg.png"
  )
  expect(requested).toEqual(
    expect.arrayContaining(["fonts.example.test/css2", "fontfiles.example.test/wren.ttf", "type.example.test/lark.ttf"])
  )

  // Switched off, the imported stylesheet leaves with the rest.
  await page.getByRole("switch", { name: "Use custom CSS" }).click()
  await expect(link).toHaveCount(0)
  await expect.poll(() => token(page, "--accent")).not.toBe(MARK)
  await expect.poll(async () => (await prefs()).customCssEnabled).toBe(false)
  // And the next page's policy is the plain one again.
  const plain = (await page.reload())!.headers()["content-security-policy"]!
  expect(plain).toContain("style-src 'self';")
  expect(plain).toContain("img-src 'self' blob: data:;")
  expect(violations).toEqual([])
  await reset()
})
