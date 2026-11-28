import { join } from "node:path"
import { mkdir } from "node:fs/promises"
import { expect, test, type Page } from "@playwright/test"
import { Effect } from "effect"
import type { LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import { asUser } from "./support/rpc.ts"
import { NOTHING_TO_SAVE, editHistoryTexts, expectSaveState, saveRevision } from "./support/saveRevision.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { openEntry, openSettings } from "./support/lorebook.ts"
import { expectTextBox } from "./support/textbox.ts"
import { cardFieldsTab } from "./support/cardEditor.ts"

const server = serverPerFile(withAdmin)
const admin = <A>(use: Parameters<typeof asUser<A>>[3]) => asUser(server(), ADMIN.handle, ADMIN.password, use)
const save = async (page: Page) => {
  await saveRevision(page)
  await expectSaveState(page, NOTHING_TO_SAVE)
}

for (const width of [1440, 390]) {
  test(`embedded lorebook drafts, revisions, removal and export at ${width}`, async ({ page }) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height: 1000 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    // Synthetic imported metadata must survive edits to neighbouring fields.
    const response = await page.request.post(`${server().url}/library/import?name=card.json`, {
      headers: { "content-type": "application/octet-stream", origin: server().url },
      data: Buffer.from(
        JSON.stringify({
          spec: "chara_card_v2",
          spec_version: "2.0",
          data: {
            name: `Keeper ${width}`,
            description: "Synthetic keeper",
            personality: "",
            scenario: "",
            first_mes: "Hello",
            mes_example: "",
            character_book: {
              name: "Harbour",
              extensions: { synthetic: { keep: true } },
              entries: [
                {
                  id: 7,
                  keys: ["harbour"],
                  content: "The tide is low.",
                  comment: "Tides",
                  use_regex: true,
                  enabled: true,
                  insertion_order: 23,
                  extensions: { synthetic: "retained", sticky: 3 },
                  future_entry: "preserved"
                },
                { id: 42, keys: ["lamp"], content: "The lamp is lit.", comment: "Lamp", enabled: true, extensions: {} }
              ]
            }
          }
        })
      )
    })
    expect(response.status()).toBe(200)
    const {
      library: { ref }
    } = await response.json()
    // The book's own view, the large editor: its entries in the table (the card's Lorebook tab
    // has the side panel's book editor, lorebookPanel.spec.ts).
    await page.goto(`${server().url}/library/${ref.id}?focus=lorebook`)
    const entry = page.getByRole("group", { name: "Lorebook entry 7", exact: true })
    // Rows stay closed until opened; large books do not mount every text editor.
    await expect(page.getByRole("group", { name: /^Lorebook entry/ })).toHaveCount(0)
    // A reload keeps open the entries that were: this browser remembers them.
    const open = (title: string) => openEntry(page, title)
    await open("Tides")
    await expectTextBox(entry.getByRole("textbox", { name: "Entry content" }), "The tide is low.")
    await entry.getByRole("button", { name: "Settings of Tides", exact: true }).click()
    const exportToggle = entry.getByRole("button", { name: "Card export only of Tides", exact: true })
    if (width === 390) {
      await expect(exportToggle).toHaveAttribute("aria-expanded", "false")
      await expect(exportToggle).toHaveText("Card export only")
      await expect(exportToggle.locator("[data-changed]")).toHaveCount(0)
      await exportToggle.click()
    } else {
      const exportSection = entry.getByRole("region", { name: "Card export only", exact: true })
      await expect(exportSection.locator("h4")).toHaveText("Card export only")
      await expect(exportSection.locator("h4 [data-changed]")).toHaveCount(0)
    }
    await expect(entry.getByRole("switch", { name: "Add the title as a memo", exact: true })).toBeChecked()
    await expect(entry.getByRole("switch", { name: "Keys are regular expressions", exact: true })).toBeChecked()
    if (width === 390) {
      await exportToggle.click()
      await expect(exportToggle).toHaveText("Card export only")
      await expect(exportToggle.locator("[data-changed]")).toHaveCount(0)
      // Active settings keep their existing marker and value summary.
      const timing = entry.getByRole("button", { name: "Timing and filters of Tides, changed from the defaults" })
      await expect(timing.locator("[data-changed]")).toHaveCount(1)
      await expect(timing).toContainText("Sticky 3")
    }
    const headerShots = process.env.SCREENSHOT_DIR
    if (headerShots) {
      await mkdir(headerShots, { recursive: true })
      const header =
        width === 390 ? exportToggle : entry.getByRole("region", { name: "Card export only" }).locator("h4")
      await header.screenshot({ path: join(headerShots, `export-only-header-${width}.png`) })
    }
    await entry.getByRole("button", { name: "Settings of Tides", exact: true }).click()
    await open("Lamp")
    await expectTextBox(
      page
        .getByRole("group", { name: "Lorebook entry 42", exact: true })
        .getByRole("textbox", { name: "Entry content" }),
      "The lamp is lit."
    )
    await page.getByRole("button", { name: "Close Lamp", exact: true }).click()
    await expect(page.getByRole("group", { name: /^Lorebook entry/ })).toHaveCount(1)
    await page.getByRole("textbox", { name: "Title of Tides", exact: true }).fill("Harbour tides")
    await entry.getByRole("textbox", { name: "Primary keys" }).fill("harbour\n/tide,a/iu")
    await entry.getByRole("textbox", { name: "Entry content" }).fill("The tide turns at dawn.")
    await entry.getByRole("textbox", { name: "Primary keys" }).blur()
    await expect
      .poll(
        async () =>
          (await admin((api) => api.OpenEditor({ refId: ref.id }))).drafts.filter((d) => d.status === "active").length
      )
      .toBe(3)
    await page.reload()
    await open("Harbour tides")
    await expectTextBox(entry.getByRole("textbox", { name: "Entry content" }), "The tide turns at dawn.")
    await expect(entry.getByRole("textbox", { name: "Primary keys" })).toHaveValue("harbour\n/tide,a/iu")
    // The entry's text as saved is the state before the one typed, in its edit history.
    await entry.getByRole("button", { name: "Edit history of Entry content", exact: true }).click()
    const history = page.getByRole("dialog", { name: "Edit history: Entry content" })
    await expect(history.getByLabel("Text of the state")).toHaveText("The tide is low.")
    await history.getByRole("button", { name: "Put this text in the box", exact: true }).click()
    await expect(history).toHaveCount(0)
    await expectTextBox(entry.getByRole("textbox", { name: "Entry content" }), "The tide is low.")
    await entry.getByRole("textbox", { name: "Entry content" }).fill("The tide turns at dawn.")
    // Everything but the text and primary keys is under the entry's Settings.
    await openSettings(entry)
    await entry.getByRole("switch", { name: /^Use secondary keys/ }).click()
    await entry.getByRole("textbox", { name: "Secondary keys" }).fill("storm\nwind")
    await entry.getByRole("combobox", { name: "Logic" }).click()
    await page.getByRole("option", { name: "NOT ANY", exact: true }).click()
    await entry.getByRole("combobox", { name: "Case sensitive", exact: true }).click()
    await page.getByRole("option", { name: "Off", exact: true }).click()
    await expect(page.getByRole("option", { name: "Off", exact: true })).toHaveCount(0)
    await page.getByText("Book settings").click()
    await page.getByRole("combobox", { name: "Recursive scanning", exact: true }).click()
    await page.getByRole("option", { name: "On", exact: true }).click()
    await save(page)
    const firstRevision = (await admin((api) => api.OpenEditor({ refId: ref.id }))).ref.headRevisionId
    const book = async () => (await admin((api) => api.OpenEditor({ refId: ref.id }))).doc.character_book as LorebookDoc
    expect((await book()).entries[0]).toMatchObject({
      uid: 7,
      selective: true,
      secondary_keys: ["storm", "wind"],
      selective_logic: "not_any",
      case_sensitive: false,
      comment: "Harbour tides",
      keys: ["harbour", "/tide,a/iu"],
      content: "The tide turns at dawn.",
      sticky: 3,
      add_memo: true,
      use_regex: true,
      extensions: { synthetic: "retained" },
      unknown_fields: { future_entry: "preserved" }
    })
    expect((await book()).recursive_scanning).toBe(true)
    expect((await book()).extensions).toEqual({ synthetic: { keep: true } })

    // Deleting an entry with a live text draft keeps the other entry's identity and text.
    await entry.getByRole("textbox", { name: "Entry content" }).fill("Text before removal.")
    await page.getByRole("button", { name: "More for Harbour tides", exact: true }).click()
    await page.getByRole("menuitem", { name: "Delete" }).click()
    await expect(entry).toHaveCount(0)
    await page.getByRole("button", { name: "Add entry", exact: true }).click()
    const added = page.getByRole("group", { name: /^Lorebook entry/ }).last()
    await page.getByRole("textbox", { name: "Title of Untitled entry", exact: true }).fill("Gulls")
    await added.getByRole("textbox", { name: "Primary keys" }).fill("gull")
    await added.getByRole("textbox", { name: "Entry content" }).fill("Gulls gather on the quay.")
    // On a phone the row is a compact header: its columns are in the entry's Settings.
    if (width === 390) await openSettings(added)
    await page.getByRole("combobox", { name: "Strategy of Gulls", exact: true }).click()
    await page.getByRole("option", { name: "Constant", exact: true }).click()
    await page.getByRole("spinbutton", { name: "Order of Gulls", exact: true }).fill("37")
    await page.getByRole("spinbutton", { name: "Order of Gulls", exact: true }).blur()
    await save(page)
    await page.reload()
    expect((await book()).entries.map((e) => e.comment)).toEqual(["Lamp", "Gulls"])
    expect((await book()).entries[1]).toMatchObject({
      content: "Gulls gather on the quay.",
      constant: true,
      enabled: true,
      order: 37
    })
    // Export uses the saved card revision, including the edited embedded book.
    const exported = await page.request.post(`${server().url}/library/export`, {
      headers: { origin: server().url },
      data: { refId: ref.id, format: "card-v2-json" }
    })
    expect(exported.status()).toBe(200)
    const file = await exported.json()
    expect(file.data.character_book.entries.map((e: { comment: string }) => e.comment)).toEqual(["Lamp", "Gulls"])
    expect(file.data.character_book.extensions).toEqual({ synthetic: { keep: true } })

    // An earlier revision restores the deleted entry, without destroying later history.
    await admin((api) =>
      Effect.gen(function* () {
        const opened = yield* api.OpenEditor({ refId: ref.id })
        yield* api.RestoreRevision({
          refId: ref.id,
          revisionId: firstRevision,
          expectedRowVersion: opened.ref.rowVersion
        })
      })
    )
    await page.reload()
    await open("Harbour tides")
    await expectTextBox(entry.getByRole("textbox", { name: "Entry content" }), "The tide turns at dawn.")
    const dir = process.env.SCREENSHOT_DIR
    if (dir) {
      await mkdir(dir, { recursive: true })
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme })
        const section = page
          .locator("section")
          .filter({ has: page.getByRole("heading", { name: "Embedded lorebook", exact: true }) })
          .last()
        await section.evaluate((element) => {
          element.scrollIntoView({ block: "start" })
          for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) {
              parent.scrollTop -= 180
              break
            }
          }
        })
        await page.screenshot({
          animations: "disabled",
          path: join(dir, `embedded-lorebook-${width}-${colorScheme}.png`)
        })
        await entry.getByRole("textbox", { name: "Entry content" }).scrollIntoViewIfNeeded()
        await page.screenshot({ animations: "disabled", path: join(dir, `embedded-entry-${width}-${colorScheme}.png`) })
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
      }
    }
  })
}

test("an absent embedded book can be authored, including an empty book after removing its first entry", async ({
  page
}) => {
  const card = await admin((api) => api.CreateCard({ label: "New lore", name: "New lore" }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/library/${card.id}?focus=lorebook`)
  await expect(page.getByText("This card has no embedded lorebook.")).toBeVisible()
  await page.getByRole("button", { name: "Add entry", exact: true }).click()
  await page.getByText("Book settings").click()
  await page.getByRole("textbox", { name: "Lorebook name", exact: true }).fill("New book")
  const entry = page.getByRole("group", { name: /^Lorebook entry/ })
  await entry.getByRole("textbox", { name: "Entry content" }).fill("Never lose this text.")
  await page.getByRole("button", { name: "More for Untitled entry", exact: true }).click()
  await page.getByRole("menuitem", { name: "Delete" }).click()
  await save(page)
  await page.reload()
  await expect(page.getByText("No entries yet.")).toBeVisible()
  // Book settings were open: the reload opens them again (URL state).
  await expect(page.getByRole("textbox", { name: "Lorebook name", exact: true })).toHaveValue("New book")
  const opened = await admin((api) => api.OpenEditor({ refId: card.id }))
  expect((opened.doc.character_book as LorebookDoc).entries).toEqual([])
})

// A new book goes with History's Restore of the latest revision (fields have no Revert or Undo
// of their own any more); a new entry with its Delete.
for (const target of ["book", "entry"] as const)
  test(`${target === "book" ? "Restoring the latest revision past" : "Deleting"} a new ${target} keeps its typed text and permits later card saves`, async ({
    page
  }) => {
    const name = `${target === "book" ? "Restore" : "Delete"} lore ${target}`
    const card = await admin((api) => api.CreateCard({ label: name, name }))
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/library/${card.id}?focus=lorebook`)
    await page.getByRole("button", { name: "Add entry", exact: true }).click()
    await page.getByText("Book settings").click()
    await page.getByRole("textbox", { name: "Lorebook name", exact: true }).fill("Draft book")
    if (target === "entry") {
      await page.getByRole("button", { name: "More for Untitled entry", exact: true }).click()
      await expect(page.getByRole("menu", { name: "More for Untitled entry", exact: true })).toBeInViewport({
        ratio: 1
      })
      await page.getByRole("menuitem", { name: "Delete" }).click()
      await save(page)
      await page.getByRole("button", { name: "Add entry", exact: true }).click()
    }
    const text = `Recover this lore: ${name}`
    await page.getByRole("textbox", { name: "Entry content", exact: true }).fill(text)
    // Kept on the server before it goes.
    await expect
      .poll(async () =>
        (await admin((api) => api.OpenEditor({ refId: card.id }))).drafts.some((d) => d.content === text)
      )
      .toBe(true)
    const field = (await admin((api) => api.OpenEditor({ refId: card.id }))).drafts.find((d) => d.content === text)!.key
      .field
    if (target === "book") {
      // DESIGN §10.1 historyui: the latest revision's Restore stays disabled.
      // The save cluster's Revert restores that saved content, including structural drafts.
      await page.getByRole("button", { name: "Revert", exact: true }).click()
    } else {
      await page.getByRole("button", { name: "More for Untitled entry", exact: true }).click()
      await page.getByRole("menuitem", { name: "Delete" }).click()
    }
    await expect(
      page.getByText(target === "book" ? "This card has no embedded lorebook." : "No entries yet.")
    ).toBeVisible()
    // The text typed is still there: in the bin (a deleted entry's) or the field's edit history.
    await expect
      .poll(async () => {
        const recovered = await admin((api) => api.ListRecoveredTexts({ limit: 100, before: null }))
        const history = await admin((api) => editHistoryTexts(api, card.id, field)).catch(
          (): ReadonlyArray<string> => []
        )
        return recovered.some((r) => r.content === text) || history.includes(text)
      })
      .toBe(true)
    await page.getByRole("button", { name: "Show the whole card", exact: true }).click()
    await cardFieldsTab(page, "Metadata")
    await page.getByRole("textbox", { name: "Creator", exact: true }).fill("Synthetic creator")
    await save(page)
    await page.reload()
    const opened = await admin((api) => api.OpenEditor({ refId: card.id }))
    if (target === "book") expect(opened.doc.character_book).toBeUndefined()
    else expect((opened.doc.character_book as LorebookDoc).entries).toEqual([])
    expect(opened.doc.creator).toBe("Synthetic creator")
    expect(opened.drafts.filter((draft) => draft.status === "active")).toEqual([])
  })

test("card search and replace includes embedded lore and keys in closed entries", async ({ page }) => {
  const card = await admin((api) => api.CreateCard({ label: "Search lore", name: "Search lore" }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/library/${card.id}`)
  await cardFieldsTab(page, "Lorebook")
  await page.getByRole("button", { name: "Add entry", exact: true }).click()
  await page.getByText("Book settings").click()
  await page.getByRole("textbox", { name: "Lorebook name", exact: true }).fill("Harbour")
  await page.getByRole("textbox", { name: "Lorebook description", exact: true }).fill("Harbour guide")
  await page.getByText("Book settings").click()
  await page.getByRole("textbox", { name: "Title of Untitled entry", exact: true }).fill("Harbour tides")
  await page.getByRole("textbox", { name: "Entry content", exact: true }).fill("Harbour tide")
  await page.getByRole("textbox", { name: "Primary keys", exact: true }).fill("harbour\n/harbour,a/iu")
  await page.getByRole("button", { name: "Close Harbour tides", exact: true }).click()
  await page.getByRole("button", { name: "Search and replace", exact: true }).click()
  const dialog = page.getByRole("region", { name: "Search and replace" })
  await dialog.getByRole("textbox", { name: "Find", exact: true }).fill("harbour")
  await dialog.getByRole("textbox", { name: "Replace with", exact: true }).fill("port")
  await dialog.getByRole("button", { name: "Find", exact: true }).click()
  await expect(dialog.getByRole("status")).toHaveText("6 matches.")
  await dialog.getByRole("button", { name: /Go to Lorebook entry .*: Content$/ }).click()
  const content = page.getByRole("textbox", { name: "Entry content", exact: true })
  await expect(content).toBeFocused()
  await expect
    .poll(() =>
      content.evaluate((e) =>
        (e.getRootNode() as ShadowRoot & { getSelection: () => Selection | null }).getSelection()?.toString()
      )
    )
    .toBe("Harbour")
  await page.getByRole("button", { name: "Close Harbour tides", exact: true }).click()
  await dialog.getByRole("textbox", { name: "Find", exact: true }).fill("harbour")
  await dialog.getByRole("button", { name: "Find", exact: true }).click()
  await dialog.getByRole("button", { name: /Go to Lorebook entry .*: Primary key 2$/ }).click()
  const keys = page.getByRole("textbox", { name: "Primary keys", exact: true })
  await expect(keys).toBeFocused()
  await expect
    .poll(() =>
      keys.evaluate((e) => {
        const input = e as HTMLTextAreaElement
        return { text: input.value.slice(input.selectionStart, input.selectionEnd), start: input.selectionStart }
      })
    )
    .toEqual({ text: "harbour", start: 9 })
  await dialog.getByRole("textbox", { name: "Find", exact: true }).fill("harbour")
  await dialog.getByRole("textbox", { name: "Replace with", exact: true }).fill("port")
  await dialog.getByRole("button", { name: "Find", exact: true }).click()
  await dialog.getByRole("button", { name: "Replace all", exact: true }).click()
  await expect(dialog.getByRole("status")).toHaveText("No matches.")
  await dialog.press("Escape")
  await save(page)
  await page.reload()
  const opened = await admin((api) => api.OpenEditor({ refId: card.id }))
  expect(opened.doc.character_book).toMatchObject({
    name: "port",
    description: "port guide",
    entries: [{ comment: "port tides", content: "port tide", keys: ["port", "/port,a/iu"] }]
  })
})

test("typing after a key search visit keeps the new caret position", async ({ page }) => {
  const card = await admin((api) => api.CreateCard({ label: "Key caret", name: "Key caret" }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/library/${card.id}`)
  await cardFieldsTab(page, "Lorebook")
  await page.getByRole("button", { name: "Add entry", exact: true }).click()
  const keys = page.getByRole("textbox", { name: "Primary keys", exact: true })
  await keys.fill("first\nharbour")
  await page.getByRole("button", { name: "Search and replace", exact: true }).click()
  const dialog = page.getByRole("region", { name: "Search and replace" })
  await dialog.getByRole("textbox", { name: "Find", exact: true }).fill("harbour")
  await dialog.getByRole("button", { name: "Find", exact: true }).click()
  await dialog.getByRole("button", { name: /Go to Lorebook entry .*: Primary key 2$/ }).click()
  await expect(keys).toBeFocused()
  await keys.press("p")
  // Wait for the controlled field to settle before continuing the user's edit.
  await expect(keys).toHaveValue("first\np")
  await expect.poll(() => keys.evaluate((e) => (e as HTMLTextAreaElement).selectionStart)).toBe(7)
  await keys.press("o")
  await expect(keys).toHaveValue("first\npo")
})

// Review of tablocal2 (findings 1 and 4): the entry added with the book opens with it, then
// closes like any other (it opened again at once: the mount's write ran again after each URL
// write), and opening entries one by one never starts the "all" mode that opens later ones.
test("the first entry of a new embedded book closes and stays closed", async ({ page }) => {
  const card = await admin((api) => api.CreateCard({ label: "Closing lore", name: "Closing lore" }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/library/${card.id}?focus=lorebook`)
  await page.getByRole("button", { name: "Add entry", exact: true }).click()
  const close = page.getByRole("button", { name: "Close Untitled entry", exact: true })
  const open = page.getByRole("button", { name: "Open Untitled entry", exact: true })
  await expect(close).toBeVisible()
  await expect.poll(() => decodeURIComponent(new URL(page.url()).search)).not.toContain('"all"')
  await close.click()
  await expect(open).toBeVisible()
  await page.waitForTimeout(600)
  await expect(open).toBeVisible()
  await open.click()
  await expect(close).toBeVisible()
  await expect.poll(() => decodeURIComponent(new URL(page.url()).search)).toMatch(/:open=\[\d+\]/)
})

test("removing a card's embedded lorebook can be restored before saving, and saving clears it from the card and chats", async ({
  page
}) => {
  test.setTimeout(120_000)
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const response = await page.request.post(`${server().url}/library/import?name=removable.json`, {
    headers: { "content-type": "application/octet-stream", origin: server().url },
    data: Buffer.from(
      JSON.stringify({
        spec: "chara_card_v2",
        spec_version: "2.0",
        data: {
          name: "Removable Book",
          description: "Synthetic keeper",
          personality: "",
          scenario: "",
          first_mes: "Hello",
          mes_example: "",
          character_book: {
            name: "Harbour Notes",
            entries: [{ id: 1, keys: ["harbour"], content: "The quay is empty.", comment: "Quay", enabled: true }]
          }
        }
      })
    )
  })
  expect(response.status()).toBe(200)
  const {
    library: { ref }
  } = await response.json()
  await page.goto(`${server().url}/library/${ref.id}`)
  await cardFieldsTab(page, "Lorebook")
  await expect(page.getByRole("button", { name: "Remove lorebook", exact: true })).toBeVisible()

  // Remove before saving, then restore: the book returns and no bogus "undefined" goes to recovered texts.
  await page.getByRole("button", { name: "Remove lorebook", exact: true }).click()
  await expect(page.getByText("Lorebook removed, until you save.")).toBeVisible()
  await page.getByRole("button", { name: "Restore lorebook", exact: true }).click()
  await expect(page.getByRole("button", { name: "Remove lorebook", exact: true })).toBeVisible()
  await expect
    .poll(async () =>
      (await admin((api) => api.ListRecoveredTexts({ limit: 100, before: null }))).map((r) => r.content)
    )
    .not.toContain("undefined")

  // Unsaved edits inside an entry go to recovered texts when the lorebook is removed.
  await openEntry(page, "Quay")
  await page.getByRole("textbox", { name: "Entry content" }).fill("Draft before book removal.")
  await page.getByRole("button", { name: "Remove lorebook", exact: true }).click()
  await expect(page.getByText("Lorebook removed, until you save.")).toBeVisible()
  await save(page)
  await page.reload()
  await cardFieldsTab(page, "Lorebook")
  await expect(page.getByText("Removable Book has no lorebook of its own.")).toBeVisible()
  const opened = await admin((api) => api.OpenEditor({ refId: ref.id }))
  expect(opened.doc.character_book).toBeUndefined()
  const cards = await admin((api) => api.ListCards())
  expect(cards.find((c) => c.entityId === ref.entityId)?.lorebook).toBe(false)
})
