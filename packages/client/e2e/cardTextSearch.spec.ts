// The library's search in card text (DESIGN §2.1 [D] "Search inside card text"): "In:" beside the
// search box on home and the left panel's Characters tab, names by default; a card found only by
// its text shows the words around the match in place of its use line, so no tile changes height.
// All fixture content is synthetic. Screenshots are written outside the repository.
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
const admin = <A>(use: Parameters<typeof asUser<A>>[3]) => asUser(server(), ADMIN.handle, ADMIN.password, use)
const shots = resolve(process.env.SCREENSHOT_DIR ?? join(tmpdir(), "rp-card-text-search-screenshots"))
mkdirSync(shots, { recursive: true })

const CARDS = [
  { name: "Wren Halloway", description: "A quiet keeper of the North Lighthouse who hums sea shanties." },
  { name: "Lighthouse Ghost", description: "A pale figure on the stairs." },
  { name: "Mira Vell", description: "A cartographer of drowned coasts and sunken bells." },
  { name: "Oren Pike", description: "Runs the bakery below the lighthouse at dawn, flour on his sleeves." },
  { name: "Tamsin Rook", description: "A courier who never takes the coast road." },
  { name: "Ilse Marrow", description: "Keeps bees on a rooftop garden." }
]

test.beforeAll(async () => {
  await admin((api) =>
    Effect.forEach(CARDS, (c) => api.CreateCard({ label: c.name, name: c.name, description: c.description }))
  )
})

const tile = (page: Page, name: string) =>
  page.getByRole("link", { name: `Open ${name}`, exact: true }).filter({ visible: true })
const heightOf = async (locator: Locator) => (await locator.boundingBox())!.height

const pickParts = async (page: Page, scope: Locator, parts: ReadonlyArray<string>) => {
  await scope.getByRole("button", { name: /^Search in: /, exact: false }).click()
  const group = page.getByRole("group", { name: "Search in", exact: true })
  for (const part of parts) await group.getByRole("checkbox", { name: part, exact: true }).click()
  await page.keyboard.press("Escape")
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
}

for (const theme of ["light", "dark"] as const)
  test(`home: In beside the search, excerpts on text matches (${theme})`, async ({ page }, info) => {
    test.setTimeout(240_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
    await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), theme)
    await page.setViewportSize({ width: 1920, height: 1000 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(server().url)
    const main = page.locator("[data-card-grid-controls]").filter({ visible: true })
    const box = main.getByRole("searchbox", { name: "Search characters and groups", exact: true })
    const button = main.getByRole("button", { name: "Search in: Names", exact: true })
    await expect(button).toBeVisible()
    // Same row as the box.
    const [b, s] = [(await button.boundingBox())!, (await box.boundingBox())!]
    expect(Math.abs(b.y + b.height / 2 - (s.y + s.height / 2))).toBeLessThan(2)
    const before = await heightOf(tile(page, "Wren Halloway"))

    // Names by default: as before.
    await box.fill("lighthouse")
    await expect(tile(page, "Lighthouse Ghost")).toBeVisible()
    await expect(tile(page, "Wren Halloway")).toHaveCount(0)

    await pickParts(page, main, ["Description"])
    await expect(main.getByRole("button", { name: "Search in: Name + Description", exact: true })).toBeVisible()
    await expect(page).toHaveURL(/qin=name%2Cdescription|qin=name,description/)
    await expect(tile(page, "Wren Halloway")).toBeVisible()
    await expect(tile(page, "Oren Pike")).toBeVisible()
    const wren = tile(page, "Wren Halloway")
    await expect(wren.locator("[data-tile-excerpt] mark")).toHaveText("Lighthouse")
    // A name match shows its usual line.
    await expect(tile(page, "Lighthouse Ghost").locator("[data-tile-excerpt]")).toHaveCount(0)
    expect(await heightOf(wren)).toBe(before)

    for (const width of [1250, 1920, 2560, 3840, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      await expect(wren).toBeVisible()
      // "In:" on the box's row at every width, a phone's included.
      const inButton = main.getByRole("button", { name: "Search in: Name + Description", exact: true })
      const [ib, sb] = [(await inButton.boundingBox())!, (await box.boundingBox())!]
      expect(Math.abs(ib.y + ib.height / 2 - (sb.y + sb.height / 2)), `width ${width}`).toBeLessThan(2)
      await expectLayout(page, info, `home-textsearch-${width}-${theme}`, { scope: "main" })
      await page.mouse.move(1, 1)
      await page.screenshot({ path: join(shots, `home-${width}-${theme}.png`), animations: "disabled" })
    }
    await page.setViewportSize({ width: 1920, height: 1000 })
    // Names unticked: a name alone no longer finds a card.
    await pickParts(page, main, ["Name"])
    await expect(main.getByRole("button", { name: "Search in: Description", exact: true })).toBeVisible()
    await expect(tile(page, "Lighthouse Ghost")).toHaveCount(0)
    await expect(tile(page, "Wren Halloway")).toBeVisible()
    // The popover open, for the record.
    await main.getByRole("button", { name: "Search in: Description", exact: true }).click()
    await expect(page.getByRole("group", { name: "Search in", exact: true })).toBeVisible()
    await page.screenshot({ path: join(shots, `home-popover-${theme}.png`), animations: "disabled" })
    await page.keyboard.press("Escape")
    await pickParts(page, main, ["Name"])
    await box.fill("")
    await expect(wren.locator("[data-tile-excerpt]")).toHaveCount(0)
  })

for (const theme of ["light", "dark"] as const)
  test(`left panel Characters tab: In after the box (${theme})`, async ({ page }, info) => {
    test.setTimeout(240_000)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
    await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), theme)
    await page.setViewportSize({ width: 1250, height: 1000 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/settings`)
    const sidebar = page.locator('[aria-label="Sidebar"]')
    await sidebar
      .getByRole("group", { name: "Left panel", exact: true })
      .getByRole("button", { name: "Characters", exact: true })
      .click()
    const box = sidebar.getByRole("textbox", { name: "Find a character", exact: true })
    await expect(box).toBeVisible()
    await expect(sidebar.getByRole("button", { name: "Search in: Names", exact: true })).toBeVisible()
    await pickParts(page, sidebar, ["Description"])
    // At the panel's usual width "In:" stays on the box's row, whatever the choice.
    const parts = sidebar.getByRole("button", { name: "Search in: Name + Description", exact: true })
    const [b, s] = [(await parts.boundingBox())!, (await box.boundingBox())!]
    expect(Math.abs(b.y + b.height / 2 - (s.y + s.height / 2))).toBeLessThan(2)
    await box.fill("lighthouse")
    await expect(sidebar.getByRole("link", { name: "Open Wren Halloway", exact: true })).toBeVisible()
    await expect(
      sidebar.getByRole("link", { name: "Open Wren Halloway", exact: true }).locator("[data-tile-excerpt] mark")
    ).toHaveText("Lighthouse")
    for (const width of [1250, 1920, 2560, 3840]) {
      await page.setViewportSize({ width, height: 1000 })
      await expectLayout(page, info, `side-textsearch-${width}-${theme}`, { scope: '[aria-label="Sidebar"]' })
      await page.mouse.move(1400, 900)
      await sidebar.screenshot({ path: join(shots, `side-${width}-${theme}.png`), animations: "disabled" })
    }
    // The widest sidebar too.
    const grip = page.getByRole("separator", { name: "Resize sidebar", exact: true })
    for (const key of ["Home", "End"] as const) {
      await grip.focus()
      await page.keyboard.press(key)
      await expectLayout(page, info, `side-textsearch-${key}-${theme}`, { scope: '[aria-label="Sidebar"]' })
      await sidebar.screenshot({ path: join(shots, `side-${key}-${theme}.png`), animations: "disabled" })
    }
  })
