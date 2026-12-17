// Browsing a card source (spec/CARD-SOURCES.md phase 2) against the fake archive, which holds
// synthetic cards only: nothing reaches it until the cardex option is opened; then the search,
// the source's sorts, the generated Filters panel and its chips, pages as the grid scrolls, a
// card's editor and the recently viewed row, an error with Retry, on home and in the side panel.
// The user's own cards never show among the results. Phase 3: a click opens the card's draft
// chat, whose first send adds it; the full editor adds one without a chat; an edit in the draft
// chat's character tab, saved, adds one too; each shows as held.
import { createServer } from "node:net"
import { expect, test, type Page } from "@playwright/test"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, startServer, withAdmin } from "./support/server.ts"
import { hideAppNavigation, showAppNavigation } from "./support/appMenu.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { closeSheet, filterControls } from "./support/sourceFilters.ts"
import { UNSAVED, expectSaveState, saveRevision } from "./support/saveRevision.ts"
import { Effect } from "effect"

// Each test walks home and the side panel at one width and theme; a loaded machine needs the room.
test.setTimeout(480_000)

/** A free loopback port for the fake archive, so the test can ask it what it was sent. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0))
    })
  })

const archive = (port: number) => ({
  hits: async () => ((await (await fetch(`http://127.0.0.1:${port}/__fake/hits`)).json()) as { hits: number }).hits,
  fail: (status: number, times = 1, path = "") =>
    fetch(`http://127.0.0.1:${port}/__fake/fail?status=${status}&times=${times}${path ? `&path=${path}` : ""}`)
})

const tiles = (scope: ReturnType<Page["locator"]>) => scope.locator("[data-remote-card]")

test("cardex waits for submit and retries a throttled Add without a reload", async ({ page }) => {
  const port = await freePort()
  const server = await startServer({ ...withAdmin, FAKE_CARD_SOURCE: String(port) })
  try {
    await apiLogin(page.request, server, ADMIN.handle, ADMIN.password)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.url}/?show=src.cardex`)
    const main = page.getByRole("main")
    const search = main.getByRole("searchbox", { name: "Search cardex", exact: true })
    const hits = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/__fake/hits`)
      return ((await response.json()) as { paths: string[] }).paths
    }
    await expect(tiles(main).first()).toBeVisible()
    await page.waitForLoadState("networkidle")
    const before = await hits()
    await search.fill("lan")
    await main.getByRole("checkbox", { name: "Hide forks", exact: true }).click()
    // Longer than the old debounce. Neither edits nor a pause should reach the archive.
    await page.waitForTimeout(600)
    expect(await hits()).toEqual(before)
    await expect(page).not.toHaveURL(/sq=|sf=/)
    await search.fill("lantern")
    await search.press("Enter")
    await expect(page).toHaveURL(/sq=lantern/)
    await expect(page).toHaveURL(/sf=/)
    await expect(tiles(main).first()).toContainText(/lantern/i)
    expect(
      (await hits()).filter((path) => path.startsWith("/api/v1/search?") && path.includes("q=lantern"))
    ).toHaveLength(1)
    await archive(port).fail(429, 1, "/api/v1/cards/batch")
    const tile = tiles(main).first()
    await tile.getByRole("link").click({ button: "right" })
    await page.getByRole("menuitem", { name: "Add to my cards", exact: true }).click()
    await expect(page.getByText(/Retrying Add in/)).toBeVisible()
    await expect(tile).toHaveAttribute("data-held", "true")
    expect((await hits()).filter((path) => path.startsWith("/api/v1/cards/batch?"))).toHaveLength(2)
  } finally {
    await server.stop()
  }
})

test("a source-card draft reload keeps guidance out of the posted messages", async ({ page }) => {
  const port = await freePort()
  const server = await startServer({ ...withAdmin, FAKE_CARD_SOURCE: String(port), FAKE_GENERATOR_TPS: "10000" })
  try {
    await apiLogin(page.request, server, ADMIN.handle, ADMIN.password)
    await page.goto(server.url)
    const main = page.getByRole("main")
    await main.getByRole("group", { name: "Show", exact: true }).getByRole("button", { name: "cardex" }).click()
    await tiles(main).first().getByRole("link").click()
    await expect(page).toHaveURL(/\/sources\/cardex\/cards\/[^/]+\/chat/)
    expect(new URL(page.url()).searchParams.has("guidance")).toBe(false)
    const guidance = page.getByRole("switch", { name: "Guidance", exact: true })
    await guidance.click()
    const direction = "Mention the blue hour."
    const box = page.getByTestId("composer")
    await box.fill(direction)
    await page.reload()
    await expect(box).toHaveValue(direction)
    await expect(guidance).toBeChecked()
    await box.press("Enter")
    await expect(page).toHaveURL(/\/chats\/[^/]+/)
    const chat = await asUser(server, ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        const [chat] = yield* api.ListChats({ limit: 1, before: null })
        return yield* api.ReadPath({ chatId: chat!.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      })
    )
    expect(chat.entries.at(-1)?.version.direction).toBe(direction)
    expect(chat.entries.some(({ version }) => version.writer === "human" && version.content === direction)).toBe(false)
  } finally {
    await server.stop()
  }
})

for (const place of ["Home", "Sidebar"] as const)
  test(`${place}: leaving cardex for Groups keeps the archive visible until the group page arrives`, async ({
    page
  }) => {
    const port = await freePort()
    const server = await startServer({ ...withAdmin, FAKE_CARD_SOURCE: String(port) })
    try {
      await asUser(server, ADMIN.handle, ADMIN.password, (api) =>
        Effect.gen(function* () {
          const chat = yield* api.CreateChat({ title: "Synthetic group" })
          for (const name of ["Ava Local", "Bela Local"]) {
            const card = yield* api.CreateCard({ label: name, name })
            yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: card.entityId } })
          }
          yield* api.SendMessage({
            chatId: chat.id,
            parentSlotId: null,
            branch: false,
            content: "Hello.",
            reply: false
          })
        })
      )
      await apiLogin(page.request, server, ADMIN.handle, ADMIN.password)
      await page.setViewportSize({ width: 1440, height: 900 })
      const held: { release?: () => void } = {}
      await page.routeWebSocket(/\/rpc$/, (socket) => {
        const upstream = socket.connectToServer()
        socket.onMessage((data) => {
          const request = typeof data === "string" ? JSON.parse(data) : null
          if (
            request?.tag === "WatchShellForks" &&
            request.payload.sections.some((s: { id: string }) => s.id === "groups")
          )
            held.release = () => upstream.send(data)
          else upstream.send(data)
        })
      })
      await page.goto(server.url)
      const main = page.getByRole("main")
      const scope = place === "Home" ? main : page.locator("[data-shell-list]")
      const choose = async (name: string) => {
        if (place === "Home")
          await main
            .getByRole("group", { name: "Show", exact: true })
            .getByRole("button", { name, exact: true })
            .click()
        else {
          await page.getByRole("combobox", { name: "Show", exact: true }).click()
          await page.getByRole("option", { name: new RegExp(`^${name}`) }).click()
        }
      }
      if (place === "Sidebar")
        await page
          .getByRole("group", { name: "Left panel", exact: true })
          .getByRole("button", { name: "Characters", exact: true })
          .click()
      await choose("cardex")
      await expect(tiles(scope).first()).toBeVisible()
      await choose("Groups")
      await expect.poll(() => held.release !== undefined).toBe(true)
      await expect(tiles(scope).first()).toBeVisible()
      await expect(scope.getByRole("link", { name: "Open Ava Local", exact: true })).toHaveCount(0)
      await expect(scope.getByText("Loading groups…", { exact: true })).toHaveCount(0)
      held.release!()
      await expect(scope.getByLabel("Groups", { exact: true })).toContainText("Synthetic group")
      await expect(tiles(scope)).toHaveCount(0)
    } finally {
      await server.stop()
    }
  })

for (const width of [1440, 390])
  for (const theme of [width === 390 ? "dark" : "light"] as const) {
    test(`${width} ${theme}: cardex on home and in the side panel`, async ({ page }, info) => {
      const port = await freePort()
      const fake = archive(port)
      const server = await startServer({ ...withAdmin, FAKE_CARD_SOURCE: String(port) })
      try {
        await asUser(server, ADMIN.handle, ADMIN.password, (api) => api.CreateCard({ label: "Ava Local", name: "Ava" }))
        const labels = async () =>
          (
            await asUser(server, ADMIN.handle, ADMIN.password, (api) =>
              api.ListLibrary({ kind: "card", archived: false })
            )
          )
            .map((c) => c.label)
            .sort()
        const before = await labels()
        await apiLogin(page.request, server, ADMIN.handle, ADMIN.password)
        await page.setViewportSize({ width, height: 900 })
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
        await page.goto(server.url)
        const main = page.getByRole("main")
        const show = main.getByRole("group", { name: "Show", exact: true })
        await expect(show.getByRole("button", { name: "cardex", exact: true })).toBeVisible()
        // Consent (§5.1): home, the side panel's characters and Settings send nothing.
        await showAppNavigation(page)
        await page
          .getByRole("group", { name: "Left panel", exact: true })
          .filter({ visible: true })
          .getByRole("button", { name: "Characters", exact: true })
          .click()
        await hideAppNavigation(page)
        await page.goto(`${server.url}/settings/card-sources`)
        await expect(page.getByText("Show cardex", { exact: true })).toBeVisible()
        await page.goto(server.url)
        await expect(show.getByRole("button", { name: "cardex", exact: true })).toBeVisible()
        expect(await fake.hits()).toBe(0)

        // Open it: the source's cards only, never the user's.
        await show.getByRole("button", { name: "cardex", exact: true }).click()
        await expect(page).toHaveURL(/show=src\.cardex/)
        await expect(tiles(main).first()).toBeVisible()
        expect(await fake.hits()).toBeGreaterThan(0)
        await expect(main.getByRole("link", { name: "Open Ava Local", exact: true })).toHaveCount(0)
        // Browsing adds nothing: the library holds what it held.
        expect(await labels()).toEqual(before)
        await expect(main.getByRole("button", { name: "Include personas", exact: true })).toBeDisabled()
        // Its total shows on the option once open.
        await expect(show.getByRole("button", { name: "cardex", exact: true })).toContainText(/\d/)
        const first = await tiles(main).count()
        expect(first).toBe(48)
        // The next page comes as the end nears.
        await tiles(main).last().scrollIntoViewIfNeeded()
        await expect.poll(() => tiles(main).count()).toBeGreaterThan(first)

        // Search and the source's sorts.
        const search = main.getByRole("searchbox", { name: "Search cardex", exact: true })
        await search.fill("lantern")
        await search.press("Enter")
        // Text content, not innerText: a tile scrolled out of view skips its rendering (content-visibility).
        await expect.poll(async () => (await tiles(main).allTextContents()).every((t) => /lantern/i.test(t))).toBe(true)
        await expect(page).toHaveURL(/sq=lantern/)
        await main.getByRole("group", { name: "Sort by", exact: true }).getByRole("button", { name: "Name" }).click()
        await main.getByRole("button", { name: "Search", exact: true }).click()
        await expect(page).toHaveURL(/ssort=name/)
        await search.fill("")

        // Filters: the bar (or the Filters sheet on a narrow one), chips for what's in effect, Clear all.
        const controls = await filterControls(page, main)
        await controls.getByRole("checkbox", { name: "Hide forks" }).click()
        const tags = controls.getByRole("textbox", { name: "Tags", exact: true })
        await tags.fill("mystery")
        await tags.press("Enter")
        await expectLayout(page, info, `home-cardex-filters-${width}-${theme}`, { scope: "main" })
        // The suggestions stay open as tags are added (they cover the chips on a wide bar):
        // Escape closes them, as a user would, leaving the sheet open.
        await tags.press("Escape")
        await expect(controls.getByRole("list", { name: "Suggested tags", exact: true })).toHaveCount(0)
        await closeSheet(page)
        const chips = main.getByRole("group", { name: "Active filters", exact: true })
        await expect(chips).toContainText("Hide forks")
        await expect(chips).toContainText("+mystery")
        await main.getByRole("button", { name: "Search", exact: true }).click()
        await expect(page).toHaveURL(/stags=/)
        if (process.env.SCREENSHOT_DIR) await main.screenshot({ path: info.outputPath("home-filters.png") })
        await chips.getByRole("button", { name: "Clear all", exact: true }).click()
        await expect(chips.locator("[data-source-chip]:not([data-default])")).toHaveCount(0)

        // An error says what the user can do, and Retry asks again.
        // Pictures are in by now, so the failure meets the search.
        await page.waitForLoadState("networkidle")
        // Both the requested order and its one substitute fail; Retry remains available.
        await fake.fail(503, 2, "/api/v1/search")
        await search.fill("amber")
        await search.press("Enter")
        await expect(main.getByText("Can't reach cardex right now.", { exact: true })).toBeVisible()
        await main.getByRole("button", { name: "Retry", exact: true }).click()
        await expect(tiles(main).first()).toBeVisible()
        await search.fill("")
        await search.press("Enter")
        await expect(tiles(main)).toHaveCount(48)
        await expectLayout(page, info, `home-cardex-${width}-${theme}`, { scope: "main" })
        if (process.env.SCREENSHOT_DIR) await main.screenshot({ path: info.outputPath("home.png") })

        // A click opens the card's draft chat: the pending chat, saying where the card is from.
        const tried = (await tiles(main).first().getByRole("link").getAttribute("aria-label"))!.replace(/^Open /, "")
        await tiles(main).first().getByRole("link").click()
        await expect(page).toHaveURL(/\/sources\/cardex\/cards\/[^/]+\/chat/)
        await expect(page.locator("[data-remote-source]").getByText("cardex", { exact: true })).toBeVisible()
        await expect(main.getByText("looks up from a stack of notes", { exact: false }).first()).toBeVisible()
        expect(await labels()).toEqual(before)
        await expectLayout(page, info, `remote-chat-${width}-${theme}`, { scope: "main" })
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("draft-chat.png") })
        // The first send adds the card, and the chat is saved with it.
        await page.getByTestId("composer").fill("Hello there")
        await page.getByRole("button", { name: "Send", exact: true }).click()
        await expect(page).toHaveURL(/\/chats\//)
        await expect(page.getByText(`Added ${tried} to your cards.`, { exact: true })).toBeVisible()
        expect(await labels()).toEqual([...before, tried].sort())
        await page.goBack()
        await expect(tiles(main).first()).toHaveAttribute("data-held", "true")
        await expect(tiles(main).first().getByLabel("You have this card", { exact: true })).toBeVisible()

        // Opening the editor keeps the card outside the library until Add to my cards.
        const second = tiles(main).nth(1)
        const name = (await second.getByRole("link").getAttribute("aria-label"))!.replace(/^Open /, "")
        await second.getByRole("link").click({ button: "right" })
        await expect(page.getByRole("menuitem", { name: /^(View(?: beside)?|Inspect)$/ })).toHaveCount(0)
        await page.getByRole("menuitem", { name: "Open in the editor", exact: true }).click()
        await expect(page.getByRole("heading", { name, exact: true })).toBeVisible()
        await expect(page.getByText("From cardex · not in your cards", { exact: true })).toBeVisible()
        await expect(page.getByRole("link", { name: "Start a chat", exact: true })).toBeVisible()
        await page.getByRole("button", { name: "Add to my cards", exact: true }).click()
        await expect(page.getByText(`Added ${name} to your cards.`, { exact: true })).toBeVisible()
        await expect(page).toHaveURL(/\/library\/[0-9a-f-]{36}/)
        await expect(page.locator("[data-read-only-card]")).toHaveCount(0)
        expect(await labels()).toEqual([...before, tried, name].sort())
        await expectLayout(page, info, `remote-card-${width}-${theme}`, { scope: "main" })
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("card-added.png") })
        await page.goBack()
        await expect(tiles(main).nth(1)).toHaveAttribute("data-held", "true")
        const recent = main.locator("[data-source-recent]")
        await expect(recent).toContainText("Recently viewed on cardex")
        await recent.locator("summary").click()
        const seen = recent.getByRole("link").filter({ hasText: name })
        await expect(seen).toHaveAttribute("href", /\/library\/src%3Acardex%3A/)

        // The draft chat's character tab is the card editor on the source's copy: a change is
        // kept as a draft, and Save adds the card with it as its revision 2.
        const third = tiles(main).nth(2).getByRole("link")
        const edited = (await third.getAttribute("aria-label"))!.replace(/^Open /, "")
        await third.click()
        await expect(page).toHaveURL(/\/sources\/cardex\/cards\/[^/]+\/chat/)
        // The header's portrait opens the card's tab; a phone's header leaves it to the panel's link.
        if (width === 1440) await page.getByRole("button", { name: `Show ${edited} · 1.0's card`, exact: true }).click()
        else
          await page.goto(
            `${page.url().split("?")[0]}?panel=${encodeURIComponent(`card:src:cardex:${/\/cards\/([^/]+)\/chat/.exec(page.url())![1]}`)}`
          )
        await expect(page).toHaveURL(/panel=card(:|%3A)src/)
        // The tab says the character's name only: no other tab reads alike (c32d4320f, 89c3c57ce).
        const tab = page.getByRole("tabpanel", { name: edited, exact: true })
        await expect(tab.getByText("From cardex · not in your cards", { exact: true })).toBeVisible({
          timeout: 30_000
        })
        const description = tab.getByRole("textbox", { name: "Description", exact: true })
        await expect(description).toBeVisible()
        await description.click()
        await page.keyboard.press("Control+End")
        await page.keyboard.type(" Edited before adding.")
        await expectSaveState(tab, UNSAVED)
        await expect(tab.getByRole("button", { name: /^Export/ })).toBeDisabled()
        // Nothing that needs a saved card complains: there's nothing to merge yet.
        await expect(tab.getByText(/^Couldn.t/)).toHaveCount(0)
        expect(await labels()).toEqual([...before, tried, name].sort())
        await expectLayout(page, info, `remote-edit-${width}-${theme}`, { scope: "[role=tabpanel]" })
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("remote-edit.png") })
        await saveRevision(tab)
        await expect(page.getByText(`Added ${edited} to your cards.`, { exact: true })).toBeVisible()
        // The tab goes on with the user's card; the chat is still a draft.
        await expect(tab.getByText("From cardex · not in your cards", { exact: true })).toHaveCount(0)
        await expect(page).toHaveURL(/panel=card(:|%3A)(?!src)/)
        await expect(page).toHaveURL(/\/sources\/cardex\/cards\/[^/]+\/chat/)
        await expect(tab.getByRole("textbox", { name: "Description", exact: true })).toContainText(
          "Edited before adding."
        )
        expect(await labels()).toEqual([...before, tried, name, edited].sort())
        const own = await asUser(server, ADMIN.handle, ADMIN.password, (api) =>
          Effect.gen(function* () {
            const ref = (yield* api.ListLibrary({ kind: "card", archived: false })).find((c) => c.label === edited)!
            return yield* api.OpenEditor({ refId: ref.id })
          })
        )
        expect(own.revisionNumber).toBe(2)
        expect((own.doc as { description?: string }).description).toContain("Edited before adding.")
        await page.goto(server.url)
        await show.getByRole("button", { name: "cardex", exact: true }).click()
        await main.getByRole("searchbox", { name: "Search cardex", exact: true }).fill(edited)
        await search.press("Enter")
        await expect(
          tiles(main).filter({ has: page.getByRole("link", { name: `Open ${edited}`, exact: true }) })
        ).toHaveAttribute("data-held", "true")
        await main.getByRole("searchbox", { name: "Search cardex", exact: true }).fill("")
        await search.press("Enter")

        // The side panel's Show offers it too, after a separator, and lists its cards.
        await showAppNavigation(page)
        // Characters is usually still chosen from the consent check.
        const characters = page
          .getByRole("group", { name: "Left panel", exact: true })
          .filter({ visible: true })
          .getByRole("button", { name: "Characters", exact: true })
        if ((await characters.getAttribute("aria-pressed")) !== "true") await characters.click()
        const selector = page.getByRole("combobox", { name: "Show", exact: true }).filter({ visible: true })
        await selector.click()
        await page.getByRole("option", { name: /^cardex/ }).click()
        await expect(page).toHaveURL(/sideShow=src\.cardex/)
        const list = page.locator("[data-shell-list]").filter({ visible: true })
        await expect(tiles(list).first()).toBeVisible()
        await expect(list.getByRole("link", { name: "Open Ava Local", exact: true })).toHaveCount(0)
        await expectLayout(page, info, `sidebar-cardex-${width}-${theme}`, { scope: "[data-shell-list]" })
        if (process.env.SCREENSHOT_DIR) await list.screenshot({ path: info.outputPath("sidebar.png") })
        // One sidebar only: a phone's menu, not it and the desktop's hidden one, each searching.
        await expect(page.locator("[data-shell-list]")).toHaveCount(1)
        // Its Filters open as a side sheet at the left edge: exactly over the desktop sidebar, at
        // its width, so nothing of the page is cut; on a phone, the menu's width.
        await page.locator('[aria-controls="side-source-filters"]').filter({ visible: true }).click()
        const sheet = page.getByRole("dialog", { name: "Filters", exact: true })
        await expect(sheet).toBeVisible()
        const box = (await sheet.boundingBox())!
        expect(box.x).toBe(0)
        const sidebarWidth =
          // By its markup: the open sheet hides the rest of the page from the accessibility tree.
          width >= 1024 ? (await page.locator('aside[aria-label="Sidebar"]').boundingBox())!.width : null
        expect(Math.abs(box.width - (sidebarWidth ?? Math.min(352, width * 0.88)))).toBeLessThanOrEqual(1)
        await expectLayout(page, info, `sidebar-cardex-filters-${width}-${theme}`, { scope: "[data-filter-sheet]" })
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("sidebar-filters.png") })
        await closeSheet(page)
        await hideAppNavigation(page)
      } finally {
        await server.stop()
      }
    })
  }

test("Settings → Card sources: the switch hides the option and nothing is sent", async ({ page }) => {
  const port = await freePort()
  const fake = archive(port)
  const server = await startServer({ ...withAdmin, FAKE_CARD_SOURCE: String(port) })
  try {
    // A card of the user's own, so home shows its grid and Show rather than the first-run intro.
    await asUser(server, ADMIN.handle, ADMIN.password, (api) => api.CreateCard({ label: "Ava Local", name: "Ava" }))
    await apiLogin(page.request, server, ADMIN.handle, ADMIN.password)
    await page.goto(`${server.url}/settings/card-sources`)
    const card = page.locator('[data-card-source="cardex"]')
    await card.getByRole("switch", { name: "Show cardex" }).click()
    await expect(card.getByRole("switch", { name: "Show cardex" })).not.toBeChecked()
    await page.goto(`${server.url}/?show=src.cardex`)
    const show = page.getByRole("main").getByRole("group", { name: "Show", exact: true })
    await expect(show.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true")
    await expect(show.getByRole("button", { name: "cardex", exact: true })).toHaveCount(0)
    // The admin's switch turns it off for everyone; the user's stays in place, disabled.
    await page.goto(`${server.url}/settings/card-sources`)
    await card.getByRole("switch", { name: "Show cardex" }).click()
    await card.getByRole("switch", { name: "Allow cardex on this server" }).click()
    await expect(card.getByRole("switch", { name: "Show cardex" })).toBeDisabled()
    await expect(card.getByText("An admin turned cardex off for this server.")).toBeVisible()
    expect(await fake.hits()).toBe(0)
  } finally {
    await server.stop()
  }
})
