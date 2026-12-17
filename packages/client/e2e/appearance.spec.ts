// Theme (System / Light / Dark) and custom CSS in Settings → Interface (owner, 2026-11-29): both
// saved with the account, the theme painted before the app loads, the CSS after the app's own.
import { expect, test, type Page } from "@playwright/test"
import { DEFAULT_DISPLAY_PREFS, FONT_SCALE } from "@dreamspan/shared/chatApi.ts"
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
        fontScale: DEFAULT_DISPLAY_PREFS.fontScale,
        chatFontScale: null,
        customCss: DEFAULT_DISPLAY_PREFS.customCss,
        customCssEnabled: DEFAULT_DISPLAY_PREFS.customCssEnabled
      }
    })
  )

const dataTheme = (page: Page) => page.evaluate(() => document.documentElement.getAttribute("data-theme"))
const rootFontPx = (page: Page) => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))
const token = (page: Page, name: string) =>
  page.evaluate((name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim(), name)
const canvasOf = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor)

const MARK = "rgb(204, 0, 255)"
const CSS = `:root { --accent: ${MARK}; }`
/**
 * Addresses the server can't copy. The browser tests' server answers `*.example.test` from
 * synthetic files (FAKE_SAVED_MEDIA, dev/fakeCustomCssSites.ts): a missing one is "not found",
 * and `private.example.test` resolves to a private address.
 */
const WEB_FAILURES = [
  ".gone { background: url(https://img.example.test/missing-background.png); }",
  ".inside { background: url(https://private.example.test/inside.png); }"
].join("\n")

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
      if (process.env.SCREENSHOT_DIR)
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
      if (process.env.SCREENSHOT_DIR)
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
      if (process.env.SCREENSHOT_DIR)
        await page.screenshot({ path: info.outputPath(`interface-${slug}-css-help.png`), fullPage: false })
      expect(await popup.first().evaluate((node) => getComputedStyle(node).getPropertyValue("--accent").trim())).toBe(
        MARK
      )
      await page.mouse.move(0, 0)
      if (process.env.SCREENSHOT_DIR)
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

      // Addresses that couldn't be copied are listed under the field, with why.
      await admin((api) => api.SetDisplayPrefs({ prefs: { customCss: `${CSS}\n${WEB_FAILURES}` } }))
      await page.reload()
      const failures = page.getByText("Not copied, so not shown:")
      await expect(failures).toBeVisible({ timeout: 20_000 })
      const listed = page.getByRole("listitem")
      await expect(listed.filter({ hasText: "https://img.example.test/missing-background.png" })).toContainText(
        "The site answered with an error (404)."
      )
      await expect(listed.filter({ hasText: "https://private.example.test/inside.png" })).toContainText(
        "Its address isn't a public web address."
      )
      await failures.scrollIntoViewIfNeeded()
      await expectLayout(page, info, `settings-interface-${slug}-not-copied`)
      if (process.env.SCREENSHOT_DIR)
        await page.screenshot({ path: info.outputPath(`interface-${slug}-not-copied.png`), fullPage: false })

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

// Fonts, images and imported stylesheets on the web are copied by the server when the CSS is
// saved (owner, 2026-11-29), and the page loads them from the app under its own policy. The
// browser tests' server answers `*.example.test` from synthetic files (dev/fakeCustomCssSites.ts).
test("custom CSS's fonts, stylesheets and images are copied and load from the app", async ({ page }) => {
  test.setTimeout(90_000)
  await reset()
  const elsewhere: string[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== new URL(server().url).origin && !request.url().startsWith("data:"))
      elsewhere.push(request.url())
  })
  const violations: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) violations.push(message.text())
  })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const response = await page.goto(`${server().url}/settings/interface`)
  const policy = response!.headers()["content-security-policy"]!
  expect(policy).toContain("style-src 'self';")
  expect(policy).toContain("img-src 'self' blob: data:;")
  expect(policy).toContain("font-src 'self' blob: data:;")

  const css = [
    "@layer house, mood;",
    '@import url("https://fonts.example.test/css2?family=Wren");',
    // An imported sheet that ends inside a rule, one whose stray } tries to leave its media, and
    // one filling the layer declared above.
    '@import url("https://sheets.example.test/unclosed.css");',
    '@import url("https://sheets.example.test/escape.css") print;',
    '@import url("https://sheets.example.test/theme.css") layer(mood);',
    "@layer house { .layer-probe { outline-color: rgb(1, 1, 1); } }",
    '@font-face { font-family: Lark; src: url(https://type.example.test/lark.ttf) format("truetype"); }',
    "body { background-image: url(https://img.example.test/bg.png), url(https://img.example.test/shape.svg); }",
    `:root { --accent: ${MARK}; }`
  ].join("\n")
  const editor = page.getByRole("textbox", { name: "Custom CSS" })
  await editor.click()
  await page.keyboard.insertText(css)
  // Applied at once; the web files follow once the server has copied them.
  await expect.poll(() => token(page, "--accent")).toBe(MARK)
  await expect(page.getByText("Copying fonts and images…")).toBeVisible()
  await expect(page.getByText("Copying fonts and images…")).toBeHidden({ timeout: 20_000 })
  await expect(page.getByText("Not copied, so not shown:")).toHaveCount(0)

  // The imported stylesheet's rules apply, its web font and the account's own font load, and
  // the background images are the app's copies.
  await page.evaluate(() => {
    for (const name of ["imported-mark", "imported-unclosed", "imported-escaped", "layer-probe"]) {
      const probe = document.createElement("span")
      probe.className = name
      probe.id = `${name}-probe`
      document.body.append(probe)
    }
  })
  await expect(page.locator("#imported-mark-probe")).toHaveCSS("outline-color", "rgb(1, 2, 3)")
  // Each imported sheet stands apart: the unclosed one applies and the account's rules after it
  // still do; the stray } doesn't take a print rule to the screen; the declared layer order holds
  // (mood after house, so mood's rule wins).
  await expect(page.locator("#imported-unclosed-probe")).toHaveCSS("outline-color", "rgb(4, 5, 6)")
  expect(await token(page, "--accent")).toBe(MARK)
  await expect(page.locator("#imported-escaped-probe")).not.toHaveCSS("outline-color", "rgb(7, 8, 9)")
  await expect(page.locator("#layer-probe-probe")).toHaveCSS("outline-color", "rgb(2, 2, 2)")
  const loaded = (family: string) =>
    page.evaluate(async (family) => (await document.fonts.load(`16px ${family}`)).length, family)
  await expect.poll(() => loaded("Wren")).toBe(1)
  await expect.poll(() => loaded("Lark")).toBe(1)
  const backgrounds = await page.evaluate(() => getComputedStyle(document.body).backgroundImage)
  expect(backgrounds.match(/\/media\/css\/[0-9a-f]{64}/g)).toHaveLength(2)
  expect(backgrounds).not.toContain("example.test")
  const loads = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((name) => name.includes("/media/css/"))
  )
  expect(loads.length).toBeGreaterThanOrEqual(4)

  // The editor keeps what was typed; a reload applies the copies before anything is typed.
  await expect(editor).toContainText("https://fonts.example.test/css2?family=Wren")
  await page.reload()
  await expect.poll(() => loaded("Wren")).toBe(1)
  await expect(page.locator("body")).toHaveCSS("background-image", /\/media\/css\//)

  // Switched off, the copies leave with the rest.
  await page.getByRole("switch", { name: "Use custom CSS" }).click()
  await expect.poll(() => token(page, "--accent")).not.toBe(MARK)
  await expect(page.locator("body")).not.toHaveCSS("background-image", /\/media\/css\//)
  await expect.poll(async () => (await prefs()).customCssEnabled).toBe(false)

  expect(elsewhere).toEqual([])
  expect(violations).toEqual([])
  await reset()
})

test("font scale updates root sizing, paints before app load, syncs across tabs and resets cleanly", async ({
  page,
  context
}, info) => {
  test.setTimeout(120_000)
  await reset()
  const violations: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) violations.push(message.text())
  })
  await page.setViewportSize({ width: 1250, height: 1000 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/interface`)

  const slider = page.getByRole("slider", { name: "Font scale" })
  await expect(slider).toHaveAttribute("aria-valuetext", `${FONT_SCALE.default}%`)
  expect(await rootFontPx(page)).toBeCloseTo(16, 1)
  await expect(page.getByRole("button", { name: `Reset to ${FONT_SCALE.default}%` })).toHaveCount(0)

  const second = await context.newPage()
  await second.setViewportSize({ width: 1250, height: 1000 })
  await second.goto(`${server().url}/`)
  await expect(second.locator("main").first()).toBeVisible()
  expect(await rootFontPx(second)).toBeCloseTo(16, 1)

  // Keyboard large step (+25% -> 125%): scales root font size, persists and syncs to the other tab.
  await slider.focus()
  await page.keyboard.press("PageUp")
  await expect(slider).toHaveAttribute("aria-valuetext", "125%")
  await expect.poll(() => rootFontPx(page)).toBeCloseTo(20, 1)
  await expect.poll(() => rootFontPx(second)).toBeCloseTo(20, 1)
  await expect.poll(async () => (await prefs()).fontScale).toBe(125)
  await expectLayout(page, info, "settings-interface-font-scale-125-desktop")

  // Reloaded, the font scale is on the page before the app has run.
  await page.reload({ waitUntil: "commit" })
  await page.waitForFunction(() => document.body !== null)
  expect(await token(page, "--font-scale")).toBe("1.25")
  expect(await rootFontPx(page)).toBeCloseTo(20, 1)
  await expect(slider).toHaveAttribute("aria-valuetext", "125%")

  // Phone viewport at 125% passes layout checks without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 })
  await expectLayout(page, info, "settings-interface-font-scale-125-phone")
  await page.setViewportSize({ width: 1250, height: 1000 })

  // Step down below default to 85% and check layout.
  await slider.focus()
  await page.keyboard.press("Home")
  await expect(slider).toHaveAttribute("aria-valuetext", `${FONT_SCALE.min}%`)
  await expect.poll(() => rootFontPx(page)).toBeCloseTo((16 * FONT_SCALE.min) / 100, 1)
  await page.keyboard.press("ArrowRight")
  await page.keyboard.press("ArrowRight")
  await expect(slider).toHaveAttribute("aria-valuetext", "85%")
  await expect.poll(() => rootFontPx(page)).toBeCloseTo(13.6, 1)
  await expect.poll(async () => (await prefs()).fontScale).toBe(85)
  await expectLayout(page, info, "settings-interface-font-scale-85-desktop", { inset: Math.floor(8 * 0.85) })

  // Reset restores 100% and removes the inline token.
  await page.getByRole("button", { name: `Reset to ${FONT_SCALE.default}%` }).click()
  await expect(slider).toHaveAttribute("aria-valuetext", `${FONT_SCALE.default}%`)
  await expect.poll(() => rootFontPx(page)).toBeCloseTo(16, 1)
  await expect.poll(() => rootFontPx(second)).toBeCloseTo(16, 1)
  await expect.poll(async () => (await prefs()).fontScale).toBe(FONT_SCALE.default)
  expect(await token(page, "--font-scale")).toBe("")

  // Sign-out clears the font scale back to default on the login page.
  await admin((api) => api.SetDisplayPrefs({ prefs: { fontScale: 125 } }))
  await page.reload()
  await expect.poll(() => rootFontPx(page)).toBeCloseTo(20, 1)
  await page.goto(`${server().url}/settings/account`)
  await page.getByRole("button", { name: "Log out" }).click()
  await page.waitForURL(/\/login/)
  await expect.poll(() => rootFontPx(page)).toBeCloseTo(16, 1)

  expect(violations).toEqual([])
  await reset()
})

test("chat font scale follows the UI until separated, including when composing and editing", async ({ page }, info) => {
  await reset()
  const chat = await admin((api) => api.CreateChat({ title: "Text sizing" }))
  const content = "A quiet morning by the river."
  await admin((api) => api.SendMessage({ chatId: chat.id, parentSlotId: null, branch: false, content }))
  await page.setViewportSize({ width: 1440, height: 960 })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chat.id}?panel=interface`)
  const panel = page.getByRole("tabpanel", { name: "Display" })
  const ui = panel.getByRole("slider", { name: "UI font scale", exact: true })
  const separate = panel.getByRole("switch", { name: "Separate chat font scale" })
  const scale = panel.getByRole("slider", { name: "Chat font scale", exact: true })
  const text = page.getByTestId("messages").getByText(content, { exact: true })
  const composer = page.getByTestId("composer")
  await expect(separate).not.toBeChecked()
  await expect(scale).toHaveCount(0)
  await ui.press("PageUp")
  await expect(text).toHaveCSS("font-size", "20px")
  await expect(composer).toHaveCSS("font-size", "17.5px")
  await separate.click()
  await expect(scale).toHaveAttribute("aria-valuetext", "125%")
  await scale.press("End")
  await expect(text).toHaveCSS("font-size", "24px")
  await expect(composer).toHaveCSS("font-size", "21px")
  expect(await rootFontPx(page)).toBe(20)
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("independent-scale.png") })
  await panel.getByRole("button", { name: "Reset to 100%", exact: true }).click()
  await expect.poll(async () => (await prefs()).fontScale).toBe(100)
  await expect.poll(async () => (await prefs()).chatFontScale).toBe(150)
  await page.reload()
  await expect(scale).toHaveAttribute("aria-valuetext", "150%")
  await expect(text).toHaveCSS("font-size", "24px")
  await expect(composer).toHaveCSS("font-size", "21px")
  await text.dblclick()
  await expect(page.getByRole("textbox", { name: "Message text", exact: true })).toHaveCSS("font-size", "24px")
  await page.keyboard.press("Escape")
  const card = await admin((api) => api.CreateCard({ label: "Reader", name: "Reader" }))
  await page.goto(`${server().url}/cards/${card.entityId}/chat?panel=interface`)
  await expect(composer).toHaveCSS("font-size", "21px")
  await separate.click()
  await expect(scale).toHaveCount(0)
  await expect(composer).toHaveCSS("font-size", "14px")
  await expect.poll(async () => (await prefs()).chatFontScale).toBeNull()
})
