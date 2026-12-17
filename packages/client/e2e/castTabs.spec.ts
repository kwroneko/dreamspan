// The cast strip in a group chat: each character tab says the character's name, and adds the
// card's version only when two characters' tabs would otherwise read alike ("Rowan Hale · main",
// "Rowan Hale · alt"); the persona sharing a character's name doesn't count (its tab has "you"),
// so both say the name only. Every tab but the open one collapses to its portrait the same way
// when the names don't fit, and the strip never overflows its panel, at 1340 and 390.
import { expect, test, type Locator } from "@playwright/test"
import { Effect } from "effect"
import { showAppNavigation } from "./support/appMenu.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { openPanel } from "./support/panel.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
const names = ["Seraphina Ashgrove", "Bartholomew Quill", "Evangeline Marsh"]
const twins = ["main", "alt"]
// Each tab's label: the characters in the chat's order, then the persona (you).
const labels = [...names, ...twins.map((version) => `Rowan Hale · ${version}`), names[0]!]
let chatId = ""

test.beforeAll(async () => {
  chatId = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const [first, ...rest] = names
      const main = yield* api.CreateCard({ label: first!, name: first!, version: "main" })
      const others = []
      for (const name of rest) others.push(yield* api.CreateCard({ label: name, name }))
      for (const version of twins)
        others.push(yield* api.CreateCard({ label: "Rowan Hale", name: "Rowan Hale", version }))
      // The user's persona has the first character's name.
      const persona = yield* api.CreateCard({ label: first!, name: first!, version: "persona" })
      yield* api.SetPersona({ entityId: persona.entityId, persona: true })
      const chat = yield* api.CreateChat({ title: "Group" })
      for (const id of [main.entityId, ...others.map((card) => card.entityId), persona.entityId])
        yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: id } })
      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: null,
        change: { _tag: "PlayedByMe", entityIds: [persona.entityId] }
      })
      return chat.id
    })
  )
})

/** The labels of the portrait tabs whose names are shown (not collapsed to the portrait). */
const expanded = async (tabs: Locator) => {
  const shown: string[] = []
  for (const tab of await tabs.getByRole("tab").all()) {
    const label = tab.locator("span.truncate")
    if ((await label.count()) > 0) shown.push((await label.textContent()) ?? "")
  }
  return shown.filter((label) => label !== "Cast")
}

for (const width of [1340, 390])
  test(`character tabs: names, versions only for look-alikes, only the open one expanded, at ${width}`, async ({
    page
  }, info) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chatId}`)
    await openPanel(page, "Cast")
    const tabs = page.getByRole("tablist", { name: "Characters", exact: true })
    const people = tabs.getByRole("tab").filter({ hasNot: page.getByText("Cast", { exact: true }) })
    await expect(people).toHaveCount(labels.length)
    for (const [index, label] of labels.entries()) await expect(people.nth(index)).toHaveAccessibleName(label)
    // The character the persona shares a name with says its name only, though its version is "main".
    await expect(people.nth(0)).not.toContainText("·")
    await expect(people.nth(0)).toHaveAttribute("title", names[0]!)

    const strip = page.locator("[data-chat-panel-tabs]")
    let height: number | null = null
    for (let index = 0; index < labels.length; index++) {
      const open = people.nth(index)
      await open.click()
      await expect(open).toHaveAttribute("aria-selected", "true")
      // The names don't fit together: the open tab alone keeps its name.
      await expect.poll(() => expanded(tabs)).toEqual([labels[index]])
      // The persona, collapsed, is its portrait and its "you", without its name.
      const persona = people.nth(labels.length - 1)
      await expect(persona.getByText("you", { exact: true })).toBeVisible()
      if (index < labels.length - 1) await expect(persona.getByText(names[0]!, { exact: true })).toHaveClass(/sr-only/)
      // Nothing scrolls sideways, and selecting never changes the strip's height.
      expect(await tabs.evaluate((list) => list.scrollWidth - list.clientWidth)).toBeLessThanOrEqual(0)
      const box = await strip.boundingBox()
      height ??= box!.height
      expect(box!.height).toBe(height)
    }
    await expectLayout(page, info, `cast-tabs-names-${width}`, { scope: "[data-chat-panel-tabs]" })
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath(`cast-tabs-${width}.png`) })
  })

test("row follows the latest speaker, 1440 dark", async ({ page }, info) => {
  const orderNames = ["Mira", "Wren", "Aria", "River", "Ash", "Fern"]
  const fixture = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const cards = []
      for (const name of orderNames) cards.push(yield* api.CreateCard({ label: name, name }))
      const started = yield* api.StartChat({
        cards: cards.map((card) => card.entityId),
        persona: null,
        greeting: null,
        first: { _tag: "Send", content: "The harbour lamps glow.", speakerEntityId: cards[0]!.entityId }
      })
      yield* api.RenameChat({ chatId: started.chat.id, name: "Harbour six" })
      return { started, speaker: cards[5]!.entityId }
    })
  )
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), "dark")
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${fixture.started.chat.id}?side=chats`)
  await showAppNavigation(page)
  const row = page
    .getByRole("complementary", { name: "Sidebar", exact: true })
    .locator("[data-fork-row]")
    .filter({ has: page.locator(`[data-chat-id="${fixture.started.chat.id}"]`) })
    .first()
  const portraits = row.locator("[data-row-portraits]")
  await expect(portraits).toHaveAttribute("aria-label", `Characters: ${orderNames.join(", ")}`)
  const visibleFaces = portraits.locator("[data-portrait]").filter({ visible: true })
  await expect(visibleFaces).toHaveCount(2)
  const before = await visibleFaces.allTextContents()
  if (process.env.SCREENSHOT_DIR) await row.screenshot({ path: info.outputPath("before-six-dark.png") })
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.SendMessage({
      chatId: fixture.started.chat.id,
      parentSlotId: fixture.started.entry.slotId,
      speakerEntityId: fixture.speaker,
      content: "Fern answers from the quay.",
      branch: false
    })
  )
  const ordered = ["Fern", ...orderNames.slice(0, 5)]
  await expect(portraits).toHaveAttribute("aria-label", `Characters: ${ordered.join(", ")}`)
  await expect.poll(() => visibleFaces.allTextContents()).not.toEqual(before)
  if (process.env.SCREENSHOT_DIR) await row.screenshot({ path: info.outputPath("after-six-dark.png") })
  await portraits.hover()
  await expect(
    page
      .locator('[data-layout-overlay="Tooltip floats above the page"]')
      .filter({ hasText: `Characters: ${ordered.join(", ")}` })
  ).toBeVisible()
  await page.goto(`${server().url}/`)
  const tile = page
    .locator("[data-fork-row]")
    .filter({ has: page.locator(`[data-chat-id="${fixture.started.chat.id}"]`) })
    .first()
  await expect(tile.locator("[data-row-portraits]")).toHaveAttribute("aria-label", `Characters: ${ordered.join(", ")}`)
})

test("same-named cards show their versions at 1440 in light", async ({ page }, info) => {
  test.setTimeout(120_000)
  const versionsChatId = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      yield* api.SetDisplayPrefs({
        prefs: { chatDensity: process.env.STACK_DENSITY === "compact" ? "compact" : "comfortable" }
      })
      const summer = yield* api.CreateCard({ label: "Mira", name: "Mira", version: "Summer coast" })
      const winter = yield* api.CreateCard({ label: "Mira", name: "Mira", version: "Winter keep" })
      const tobin = yield* api.CreateCard({ label: "Tobin", name: "Tobin" })
      const ana = yield* api.CreateCard({ label: "Ana", name: "Ana", version: "Traveller" })
      yield* api.SetPersona({ entityId: ana.entityId, persona: true })
      const chat = yield* api.CreateChat({ title: "Two Miras" })
      for (const id of [summer.entityId, winter.entityId, tobin.entityId, ana.entityId])
        yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: id } })
      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: null,
        change: { _tag: "PlayedByMe", entityIds: [ana.entityId] }
      })
      return chat.id
    })
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${versionsChatId}`)

  const cast = await openPanel(page, "Cast")
  const tabs = page.getByRole("tablist", { name: "Characters", exact: true })
  await expect(tabs.getByRole("tab", { name: "Mira · Summer coast", exact: true })).toHaveCount(1)
  await expect(tabs.getByRole("tab", { name: "Mira · Winter keep", exact: true })).toHaveCount(1)
  await expect(tabs.getByRole("tab", { name: "Tobin", exact: true })).toHaveCount(1)
  const characters = cast.getByRole("list", { name: "Characters in this chat", exact: true })
  const miras = characters.getByRole("listitem", { name: "Mira", exact: true })
  await expect(miras).toHaveCount(2)
  await expect(miras.locator("[data-card-version]")).toHaveText(["Summer coast", "Winter keep"])
  await expect(
    characters.getByRole("listitem", { name: "Tobin", exact: true }).locator("[data-card-version]")
  ).toHaveCount(0)
  await expect(cast.getByRole("group", { name: "Your persona" }).locator("[data-card-version]")).toHaveText("Traveller")
  await expectLayout(page, info, "cast-versions-1440-light", { scope: '[role="tabpanel"]' })
  await expectLayout(page, info, "cast-tabs-1440-light", { scope: "[data-chat-panel-tabs]" })
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("cast-1440-light.png") })

  await page.getByRole("button", { name: /^Next:.*Choose who replies next/ }).click()
  await expect(page.getByRole("radio", { name: "Mira · Summer coast", exact: true })).toBeVisible()
  await expect(page.getByRole("radio", { name: "Mira · Winter keep", exact: true })).toBeVisible()
  await expectLayout(page, info, "next-versions-1440-light", { scope: '[role="dialog"]' })
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: /^Speaking as / }).click()
  const speakAs = page.getByRole("group", { name: "Speak as", exact: true })
  const options = speakAs.getByRole("option", { name: "Mira", exact: true })
  await expect(options).toHaveCount(2)
  await expect(options.locator("[data-card-version]")).toHaveText(["Summer coast", "Winter keep"])
  await expectLayout(page, info, "speak-as-versions-1440-light", { scope: '[role="dialog"]' })
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("speak-as-1440-light.png") })
})
