// A summary edited in place in the chat's Summaries view (owner, 2026-11-30): the same editor as
// the Summaries tab's (SummaryEditor.tsx), its text turning into the box with nothing moving, its
// history, comparison, Save and Revert in the summary's header; the same draft when both places
// edit it at once; Details with the request inspector, and Show in the Summaries tab, scrolled to
// and flashed. Synthetic chats only. Screenshots go to SCREENSHOT_DIR when set, the layout audit
// runs with LAYOUT_AUDIT.
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, type Locator, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { fixtureSql } from "../../server/test/support/lcmFixtures.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { openPanel } from "./support/panel.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { condensed, level1 } from "./support/summaries.ts"
import { expectTextBox, replaceEditorText } from "./support/textbox.ts"

const server = serverPerFile(withAdmin)
test.setTimeout(180_000)
let cookie = ""
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => withCookie(server(), cookie, use)
test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
})

const FIFTH =
  "At the fifth and sixth messages the keeper rowed out past the breakwater, counted the moored boats twice, and " +
  'found one missing. "Who is out there?" she called.\n\nShe wrote the name in the ' +
  "[ledger](https://example.com/ledger) and left a lamp burning in the window."

/**
 * Ten messages: 1–2 and 3–4 condensed into a level 2, 5–6 a level 1 of two paragraphs, 7–8 a level 1
 * with its request captured (for Details and the inspector). The chat opens in its Summaries view.
 */
const makeChat = async (title: string) => {
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const user = yield* api.Whoami()
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Summary fixture",
          baseUrl: "http://127.0.0.1:1/v1",
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        }
      })
      const chat = yield* api.CreateChat({ title })
      let parent: SlotId | null = null
      for (let n = 1; n <= 10; n++) {
        const sent: SendResult = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId: parent,
          branch: false,
          content: `Original message ${n}, a line of synthetic harbour talk.`
        })
        if (sent._tag !== "Posted") return yield* Effect.die("queued")
        parent = sent.entry.slotId
      }
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 50 })
      return { id: chat.id, forkId: chat.currentForkId, entries: path.entries, user, connection }
    })
  )
  const dataDir = server().dataDir
  const a = await level1(dataDir, chat.id, chat.entries.slice(0, 2), "The first pair: the storm came in.")
  const b = await level1(dataDir, chat.id, chat.entries.slice(2, 4), "The second pair: the road closed.")
  const top = await condensed(dataDir, chat.id, [a, b], "A storm came in and closed the road.")
  const fifth = await level1(dataDir, chat.id, chat.entries.slice(4, 6), FIFTH)
  // 7–8 written by a request kept for the inspector, as summaryDetails.spec.ts writes one.
  const requested = uuidv7()
  const revision = uuidv7()
  const rollout = uuidv7()
  const wire = {
    display: {
      model: {
        connection: "Historical model server",
        model: "synthetic-summarizer",
        kind: "openai-chat",
        breakpoints: "none"
      },
      preset: { label: null, scope: "builtin" },
      issues: []
    },
    messages: [
      { role: "system", content: "Summarize this synthetic story.", inputs: [] },
      { role: "user", content: "The keeper lights a lamp for the missing boat.", inputs: [] }
    ],
    samplers: {}
  }
  const [seventh, eighth] = [chat.entries[6]!, chat.entries[7]!]
  await Effect.runPromise(
    fixtureSql(dataDir, [
      {
        sql: "INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,created_at,updated_at,started_at,completed_at) VALUES(?,?,?,'summarize','completed','summarizer','background',1000,3500,1000,3500)",
        params: [rollout, chat.id, chat.forkId]
      },
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,sent_context_json) VALUES(?,?)",
        params: [rollout, JSON.stringify(wire)]
      },
      {
        sql: "INSERT INTO summary_revisions(id,summary_id,content,token_count,origin,created_at) VALUES(?,?,?,20,'generated',3500)",
        params: [revision, requested, "The keeper lit a lamp for the missing boat."]
      },
      {
        sql: "INSERT INTO summaries(id,chat_id,level,selected_revision_id,first_slot_id,last_slot_id,slot_count,status,rollout_id,created_at) VALUES(?,?,1,?,?,?,2,'complete',?,3500)",
        params: [requested, chat.id, revision, seventh.slotId, eighth.slotId, rollout]
      },
      ...[seventh, eighth].map((entry, index) => ({
        sql: "INSERT INTO summary_inputs(summary_id,ordinal,slot_id,version_id,amend_count) VALUES(?,?,?,?,0)",
        params: [requested, index, entry.slotId, entry.version.id]
      })),
      { sql: "UPDATE summaries SET sealed=1 WHERE id=?", params: [requested] },
      {
        sql: "INSERT INTO summarization_jobs(id,chat_id,fork_id,level,first_slot_id,last_slot_id,status,target_token_count,result_summary_id,rollout_id,attempts,created_at,updated_at) VALUES(?,?,?,1,?,?,'complete',600,?,?,1,1000,3500)",
        params: [uuidv7(), chat.id, chat.forkId, seventh.slotId, eighth.slotId, requested, rollout]
      },
      {
        sql: "INSERT INTO llm_requests(id,owner_user_id,connection_id,chat_id,rollout_id,purpose,api,provider,model_key,status,started_at,ended_at,input_uncached,cache_read,cache_write,output,usage_source,cost,cost_currency,cost_formula) VALUES(?,?,?,?,?,'summarize','openai','synthetic','synthetic-summarizer','complete',1000,3500,120,30,NULL,40,'reported',0.0123,'USD','reported')",
        params: [uuidv7(), chat.user.id, chat.connection.id, chat.id, rollout]
      }
    ])
  )
  await admin((api) => api.SetDisplayPrefs({ prefs: { timeline: "summaries" } }))
  return { ...chat, top, fifth, requested }
}

const open = async (page: Page, chatId: string, width: number) => {
  await page.setViewportSize({ width, height: width < 640 ? 844 : 1000 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.addInitScript(() => localStorage.setItem("dreamspan.theme", "dark"))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chatId}`)
}

const shoot = async (page: Page, name: string) => {
  const dir = process.env.SCREENSHOT_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.mouse.move(0, 0)
  await page.screenshot({ path: join(dir, `${name}.png`) })
}

/** Where the row, its header and its text (or the box in its place) are, and the row after it. */
const placeOf = (row: Locator) =>
  row.evaluate((section) => {
    const box = (element: Element | null) => {
      const rect = element?.getBoundingClientRect()
      return rect ? { top: Math.round(rect.top * 2) / 2, height: Math.round(rect.height * 2) / 2 } : null
    }
    const text =
      section.querySelector("[data-summary-edit-text]:not(.opacity-0 *)") ??
      section.querySelector("[data-summary-text]:not([hidden])")
    const left = (element: Element | null | undefined) =>
      element ? Math.round(element.getBoundingClientRect().left * 2) / 2 : null
    return {
      row: box(section),
      header: box(section.firstElementChild),
      text: box(text),
      next: box(section.closest("[data-index]")?.nextElementSibling ?? null),
      // In the header, the badges after the range and the last button don't move either.
      badges: left(section.firstElementChild?.children[1]),
      end: left(section.firstElementChild?.lastElementChild?.lastElementChild)
    }
  })

/** The row's top on screen, to the half pixel. */
const topOf = async (row: Locator) => Math.round((await row.boundingBox())!.y * 2) / 2

/** Scrolls the chat so the row stands in the middle of the window: its top a third of the way down. */
const toMiddle = async (page: Page, row: Locator) => {
  await row.scrollIntoViewIfNeeded()
  // With the wheel, as the reader does: the chat follows its end until the reader scrolls.
  const list = (await page.getByTestId("messages").boundingBox())!
  await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2)
  for (let i = 0; i < 4; i++) {
    const delta = (await row.boundingBox())!.y - page.viewportSize()!.height / 3
    if (Math.abs(delta) < 4) break
    await page.mouse.wheel(0, delta)
    await page.waitForTimeout(300)
  }
  // Settled: the list has placed its rows around it.
  await page.waitForTimeout(400)
}

/** Where the caret is in a CodeMirror box. */
const caretOf = (box: Locator) =>
  box.evaluate(
    (element) =>
      (element as HTMLElement & { cmTile: { root: { view: { state: { selection: { main: { head: number } } } } } } })
        .cmTile.root.view.state.selection.main.head
  )

const timelineRow = (page: Page, id: string) => page.getByTestId("messages").locator(`[data-timeline-summary="${id}"]`)
const summaryText = (id: string) => admin((api) => api.GetSummary({ summaryId: id as never }))
/** The text of the summary's draft on the server, as it rests or is being typed. */
const draftText = async (forkId: string | null, id: string) =>
  (await admin((api) => api.GetSummaryDraft({ forkId: forkId as never, summaryId: id as never })))?.content

for (const width of [1250, 1920])
  test(`a summary is edited in place in the Summaries view, nothing moving, at ${width} dark`, async ({ page }) => {
    const chat = await makeChat(`Timeline edit ${width}`)
    await open(page, chat.id, width)
    const row = timelineRow(page, chat.fifth.id)
    await expect(row).toBeVisible()
    await toMiddle(page, row)
    const pencil = row.getByRole("button", { name: "Edit the summary of messages 5–6" })
    const close = row.getByRole("button", { name: "Close the edit of the summary of messages 5–6" })
    // Every control explains itself on hover.
    await pencil.hover()
    await expect(page.getByText("Edit the text here (or double-click it)", { exact: true })).toBeVisible()
    await row.getByRole("button", { name: /^Open the summary of messages 5–6 in the Summaries tab/ }).hover()
    await expect(page.getByText(/^Show it in the Summaries tab/)).toBeVisible()
    await page.mouse.move(0, 0)
    await shoot(page, `timeline-summary-${width}-dark`)
    const before = await placeOf(row)
    await pencil.click()
    const box = row.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
    await expect(box).toBeFocused()
    await expectTextBox(box, FIFTH)
    // The box takes the text's place exactly, the chat doesn't scroll: the row, its header, the
    // text and the row after stay put, and stay so once it has settled.
    expect(await placeOf(row)).toEqual(before)
    await page.waitForTimeout(500)
    expect(await placeOf(row)).toEqual(before)
    // Styled as the chat shows it (owner, 2026-11-30): the dialogue in the quote colour.
    await expect(row.locator(".cm-editor.rp-message-text .rp-md-quote").first()).toBeVisible()
    await expect(pencil).toHaveCount(0)
    const save = row.getByRole("button", { name: "Save", exact: true })
    const revert = row.getByRole("button", { name: "Revert", exact: true })
    const history = row.getByRole("button", { name: "Edit history of Summary text" })
    const compare = row.getByRole("button", { name: "Compare with saved text" })
    for (const [control, hint] of [
      [save, "No changes to the text in use."],
      [compare, "Nothing to compare yet: the text matches the one in use."],
      [history, "Shows earlier text of this field, from any device."],
      [close, /^Closes the editor \(Esc\)\. What you typed stays as a draft/]
    ] as const) {
      await control.hover()
      await expect(page.getByText(hint).filter({ visible: true }).first()).toBeVisible()
    }
    await page.mouse.move(0, 0)
    await shoot(page, `timeline-summary-editing-${width}-dark`)
    if (process.env.LAYOUT_AUDIT) await expectLayout(page, test.info(), `timeline-summary-editing-${width}-dark`)
    // Closed unchanged, it's the text again, where it was.
    await close.click()
    await expect(box).toHaveCount(0)
    expect(await placeOf(row)).toEqual(before)
    await page.waitForTimeout(500)
    expect(await placeOf(row)).toEqual(before)

    // Typed, kept as a draft across a reload, compared, saved: the summary's top stays put.
    await pencil.click()
    const typed = "The keeper rowed out, counted the boats and found one missing."
    await replaceEditorText(box, typed)
    await expect(save).toBeEnabled()
    await expect.poll(() => draftText(chat.forkId, chat.fifth.id)).toBe(typed)
    await page.reload()
    await expect(row).toBeVisible()
    await toMiddle(page, row)
    await pencil.click()
    await expectTextBox(box, typed)
    await compare.click()
    const diff = page.getByRole("dialog", { name: "Compare with saved text" })
    await expect(diff).toContainText("found one missing")
    await shoot(page, `timeline-summary-compare-${width}-dark`)
    await page.keyboard.press("Escape")
    await expect(diff).toHaveCount(0)
    await shoot(page, `timeline-summary-typed-${width}-dark`)
    const top = await topOf(row)
    await save.click()
    await expect(box).toHaveCount(0)
    await expect(row.locator("[data-summary-text]")).toHaveText(typed)
    expect(Math.abs((await topOf(row)) - top)).toBeLessThanOrEqual(1)
    await page.waitForTimeout(500)
    expect(Math.abs((await topOf(row)) - top)).toBeLessThanOrEqual(1)
    await expect.poll(async () => (await summaryText(chat.fifth.id)).content).toBe(typed)
    await expect(row.getByText("Edited", { exact: true })).toBeVisible()

    // Revert ends the edit unsaved: the text in use again, at its height.
    const saved = await placeOf(row)
    await pencil.click()
    await replaceEditorText(box, "Text that will be reverted.")
    await expect(revert).toBeEnabled()
    await revert.click()
    await expect(box).toHaveCount(0)
    await expect(row.locator("[data-summary-text]")).toHaveText(typed)
    expect(await placeOf(row)).toEqual(saved)
    expect((await summaryText(chat.fifth.id)).content).toBe(typed)

    // Ctrl+Enter saves; Escape closes, keeping the draft.
    await pencil.click()
    await replaceEditorText(box, "Saved with the keyboard.")
    await box.press("ControlOrMeta+Enter")
    await expect(box).toHaveCount(0)
    await expect.poll(async () => (await summaryText(chat.fifth.id)).content).toBe("Saved with the keyboard.")
    // Opened again at once after a save, its typing reaches the draft (it used to name no draft,
    // and the server kept the saved one), and closing and opening again keeps it.
    await pencil.click()
    await replaceEditorText(box, "Kept as a draft.")
    await box.press("Escape")
    await expect(box).toHaveCount(0)
    await expect.poll(() => draftText(chat.forkId, chat.fifth.id)).toBe("Kept as a draft.")
    await pencil.click()
    await expectTextBox(box, "Kept as a draft.")
    await close.click()
  })

/** The chat's scroll position. */
const scrollOf = (page: Page) => page.getByTestId("messages").evaluate((list) => list.scrollTop)

/** A press at the middle of a control with the mouse, where it is now: no scrolling it into view first. */
const press = async (page: Page, control: Locator) => {
  const box = (await control.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.up()
}

const LONG = Array.from(
  { length: 24 },
  (_, n) => `Paragraph ${n + 1} of a long summary: the keeper counted the boats and wrote the names down again.`
).join("\n\n")

// The pencil, clicked with the mouse where it is, opens the edit with the chat unmoved, as a
// double-click does (owner, 2026-11-30: only the pencil still scrolled), a short summary and one
// running far below the window; closing with Close, also with the mouse, likewise.
for (const length of ["short", "long"] as const)
  test(`the pencil opens the edit without scrolling the chat, a ${length} summary`, async ({ page }) => {
    const chat = await makeChat(`Pencil ${length}`)
    if (length === "long")
      await admin((api) =>
        api.EditSummary({ summaryId: chat.fifth.id as never, content: LONG, expectedRowVersion: 1, commitDraft: null })
      )
    await open(page, chat.id, 1440)
    const row = timelineRow(page, chat.fifth.id)
    await expect(row).toBeVisible()
    await toMiddle(page, row)
    const scroll = await scrollOf(page)
    const top = await topOf(row)
    await press(page, row.getByRole("button", { name: "Edit the summary of messages 5–6" }))
    const box = row.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
    await expect(box).toBeFocused()
    for (const wait of [0, 700]) {
      await page.waitForTimeout(wait)
      expect(await scrollOf(page)).toBe(scroll)
      expect(Math.abs((await topOf(row)) - top)).toBeLessThanOrEqual(1)
    }
    // Typing goes where the caret is, on screen.
    await page.keyboard.type(" Typed.")
    expect(Math.abs((await topOf(row)) - top)).toBeLessThanOrEqual(1)
    await press(page, row.getByRole("button", { name: "Close the edit of the summary of messages 5–6" }))
    await expect(box).toHaveCount(0)
    for (const wait of [0, 700]) {
      await page.waitForTimeout(wait)
      expect(await scrollOf(page)).toBe(scroll)
      expect(Math.abs((await topOf(row)) - top)).toBeLessThanOrEqual(1)
    }
  })

// A double-click on a summary's text edits it as one on a message does (owner, 2026-11-30): the
// caret where it landed, the chat unmoved; not on a link, and not a triple-click's paragraph.
test("a double-click on a summary's text edits it there", async ({ page }) => {
  const chat = await makeChat("Double-click")
  await open(page, chat.id, 1440)
  const row = timelineRow(page, chat.fifth.id)
  await expect(row).toBeVisible()
  await toMiddle(page, row)
  const text = row.locator("[data-summary-text]")
  const box = row.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
  // On the link: the link's, not an edit.
  await text.getByRole("link", { name: "ledger" }).dispatchEvent("dblclick", { bubbles: true, detail: 2 })
  await page.waitForTimeout(700)
  await expect(box).toHaveCount(0)
  // A triple-click selects the paragraph to copy: no edit.
  await text.getByText(/breakwater/).click({ clickCount: 3 })
  await page.waitForTimeout(700)
  await expect(box).toHaveCount(0)
  await page.mouse.click(0, 0)
  // On a word: the edit, its caret in that word, nothing moved.
  const before = await placeOf(row)
  const word = await text.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf("breakwater")
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at + 3)
      range.setEnd(node, at + 4)
      const rect = range.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }
    return null
  })
  await page.mouse.dblclick(word!.x, word!.y)
  await expect(box).toBeFocused()
  const at = FIFTH.indexOf("breakwater")
  const caret = await caretOf(box)
  expect(caret).toBeGreaterThanOrEqual(at)
  expect(caret).toBeLessThanOrEqual(at + "breakwater".length)
  expect(await placeOf(row)).toEqual(before)
  await page.waitForTimeout(500)
  expect(await placeOf(row)).toEqual(before)
})

// A summary's sources open from under its text (owner, 2026-11-30): the control stays where it
// was clicked and they unfold below it; the header no longer toggles.
test("a summary's sources open from under its text, the control staying put", async ({ page }) => {
  const chat = await makeChat("Sources")
  await open(page, chat.id, 1440)
  const top = timelineRow(page, chat.top.id)
  await expect(top).toBeVisible()
  // The chat's first row: the list at its start.
  const list = (await page.getByTestId("messages").boundingBox())!
  await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2)
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -4000)
  await page.waitForTimeout(600)
  const show = top.getByRole("button", { name: "Show the 2 summaries", exact: true })
  await expect(show).toHaveAttribute("aria-expanded", "false")
  // Below the text, not in the header.
  const [textBox, showBox] = [(await top.locator("[data-summary-text]").boundingBox())!, (await show.boundingBox())!]
  expect(showBox.y).toBeGreaterThanOrEqual(textBox.y + textBox.height)
  await show.hover()
  await expect(
    page.getByText("Show the summaries it condenses under this summary").filter({ visible: true })
  ).toBeVisible()
  const y = (await show.boundingBox())!.y
  await show.click()
  const hide = top.getByRole("button", { name: "Hide the 2 summaries", exact: true })
  await expect(hide).toHaveAttribute("aria-expanded", "true")
  const region = top.getByRole("region", { name: "Contents of messages 1–4" })
  await expect(region).toBeVisible()
  expect(Math.abs((await hide.boundingBox())!.y - y)).toBeLessThanOrEqual(1)
  await page.waitForTimeout(500)
  expect(Math.abs((await hide.boundingBox())!.y - y)).toBeLessThanOrEqual(1)
  expect((await region.boundingBox())!.y).toBeGreaterThan(y)
  // A level 1 below: its own messages, counted.
  const child = top.locator(`[data-timeline-summary]`).first()
  await expect(child.getByRole("button", { name: "Show the 2 messages", exact: true })).toBeVisible()
  await page.mouse.move(0, 0)
  await shoot(page, "timeline-summary-sources-open-1440-dark")
  await hide.click()
  await expect(region).toHaveCount(0)
  expect(Math.abs((await show.boundingBox())!.y - y)).toBeLessThanOrEqual(1)
})

/**
 * Where the header and everything in it stand, its buttons apart (the edit adds its own among
 * them): the range, the size, the badges, and the last button, which stays where it was.
 */
const headerOf = (row: Locator) =>
  row.evaluate((section) => {
    const header = section.firstElementChild!
    const at = (element: Element) => {
      const rect = element.getBoundingClientRect()
      return [Math.round(rect.left * 2) / 2, Math.round(rect.top * 2) / 2, Math.round(rect.height * 2) / 2]
    }
    const controls = header.lastElementChild!
    const parts = [...header.children].filter((child) => child !== controls)
    return {
      header: at(header),
      parts: parts.flatMap((part) => [at(part), ...[...part.querySelectorAll("*")].map(at)]),
      end: at(controls.lastElementChild!)
    }
  })

// A phone, and a narrow window: the row's buttons have a line of their own from the start, so the
// edit's controls fill room that's there; nothing in the header wraps or moves (owner, 2026-11-30).
for (const width of [390, 415])
  test(`a summary is edited in place on a narrow screen without the header wrapping, at ${width} dark`, async ({
    page
  }) => {
    const chat = await makeChat(`Narrow timeline edit ${width}`)
    await open(page, chat.id, width)
    const row = timelineRow(page, chat.fifth.id)
    await expect(row).toBeVisible()
    await toMiddle(page, row)
    const pencil = row.getByRole("button", { name: "Edit the summary of messages 5–6" })
    const close = row.getByRole("button", { name: "Close the edit of the summary of messages 5–6" })
    const before = await placeOf(row)
    const header = await headerOf(row)
    await shoot(page, `timeline-summary-narrow-${width}-dark`)
    await pencil.click()
    const box = row.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
    await expectTextBox(box, FIFTH)
    await expect(row.getByRole("button", { name: "Save", exact: true })).toBeVisible()
    expect(await placeOf(row)).toEqual(before)
    expect(await headerOf(row)).toEqual(header)
    // Every edit control on screen, inside the row.
    const bounds = (await row.boundingBox())!
    for (const name of [
      "Edit history of Summary text",
      "Compare with saved text",
      "Save",
      "Revert",
      "Close the edit of the summary of messages 5–6"
    ]) {
      const control = (await row.getByRole("button", { name, exact: true }).boundingBox())!
      expect(control.x).toBeGreaterThanOrEqual(bounds.x)
      expect(control.x + control.width).toBeLessThanOrEqual(bounds.x + bounds.width)
    }
    await shoot(page, `timeline-summary-narrow-editing-${width}-dark`)
    if (process.env.LAYOUT_AUDIT) await expectLayout(page, test.info(), `timeline-summary-narrow-editing-${width}-dark`)
    // Typed and saved, closed, and closed unchanged: the header as it was.
    await replaceEditorText(box, "Short now.")
    await row.getByRole("button", { name: "Save", exact: true }).click()
    await expect(box).toHaveCount(0)
    await expect(row.getByText("Edited", { exact: true })).toBeVisible()
    await pencil.click()
    await expect(box).toBeVisible()
    const editing = await headerOf(row)
    await close.click()
    await expect(box).toHaveCount(0)
    expect(await headerOf(row)).toEqual(editing)
  })

// The Summaries tab at its narrow width beside the chat (about 415 px) and as a phone's sheet: its
// row's size ("~11 tokens") used to wrap to a line of its own when Save and Revert came.
for (const width of [1920, 390])
  test(`a summary edited in the Summaries tab keeps its header, at ${width} dark`, async ({ page }) => {
    const chat = await makeChat(`Narrow tab edit ${width}`)
    await open(page, chat.id, width)
    const panel = await openPanel(page, "Summaries")
    const row = panel.locator(`[data-summary="${chat.top.id}"]`)
    await row.scrollIntoViewIfNeeded()
    const rowWidth = (await row.boundingBox())!.width
    if (width === 1920) expect(rowWidth).toBeLessThan(420)
    const header = await headerOf(row)
    await row.getByRole("button", { name: "Edit the summary of messages 1–4" }).click()
    await expect(row.getByRole("textbox", { name: "Text of the summary of messages 1–4" })).toBeVisible()
    await expect(row.getByRole("button", { name: "Save", exact: true })).toBeVisible()
    expect(await headerOf(row)).toEqual(header)
    await shoot(page, `summaries-tab-editing-${width}-dark`)
    if (process.env.LAYOUT_AUDIT) await expectLayout(page, test.info(), `summaries-tab-editing-${width}-dark`)
  })

test("the same summary edited in the Summaries view and the Summaries tab at once is one draft", async ({ page }) => {
  const chat = await makeChat("Two places")
  await open(page, chat.id, 1920)
  const row = timelineRow(page, chat.fifth.id)
  await row.scrollIntoViewIfNeeded()
  const panel = await openPanel(page, "Summaries")
  const panelRow = panel.locator(`[data-summary="${chat.fifth.id}"]`)
  await panelRow.getByRole("button", { name: "Edit the summary of messages 5–6" }).click()
  const panelBox = panelRow.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
  await expectTextBox(panelBox, FIFTH)
  await row.getByRole("button", { name: "Edit the summary of messages 5–6" }).click()
  const box = row.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
  await expectTextBox(box, FIFTH)
  // Typed in either, the other shows it, and the server's draft is that text.
  await replaceEditorText(box, "Typed in the chat.")
  await expectTextBox(panelBox, "Typed in the chat.")
  await replaceEditorText(panelBox, "Typed in the chat, then in the tab.")
  await expectTextBox(box, "Typed in the chat, then in the tab.")
  await expect
    .poll(
      async () =>
        (await admin((api) => api.GetSummaryDraft({ forkId: chat.forkId, summaryId: chat.fifth.id as never })))?.content
    )
    .toBe("Typed in the chat, then in the tab.")
  await shoot(page, "timeline-summary-two-places-1920-dark")
  // Saved in the tab: one revision, and the chat's edit, still open, shows it unchanged.
  await panelRow.getByRole("button", { name: "Save", exact: true }).click()
  await expect(panelBox).toHaveCount(0)
  await expect.poll(async () => (await summaryText(chat.fifth.id)).content).toBe("Typed in the chat, then in the tab.")
  await expectTextBox(box, "Typed in the chat, then in the tab.")
  await expect(row.getByRole("group", { name: "Save" })).toHaveAttribute("data-save-state", /clean|saved/)
  const revisions = await admin((api) =>
    api.ListSummaryRevisions({ forkId: chat.forkId, summaryId: chat.fifth.id as never })
  )
  expect(revisions).toHaveLength(2)
  // Typed on in the chat's edit after the tab saved, it reaches the server's draft.
  await replaceEditorText(box, "Typed in the chat after the tab saved.")
  await expect.poll(() => draftText(chat.forkId, chat.fifth.id)).toBe("Typed in the chat after the tab saved.")
  // Both open; reverted in the chat, the tab's box goes back with it.
  await panelRow.getByRole("button", { name: "Edit the summary of messages 5–6" }).click()
  await expectTextBox(panelBox, "Typed in the chat after the tab saved.")
  await replaceEditorText(box, "Typed, then reverted.")
  await expectTextBox(panelBox, "Typed, then reverted.")
  await row.getByRole("button", { name: "Revert", exact: true }).click()
  await expect(box).toHaveCount(0)
  await expectTextBox(panelBox, "Typed in the chat, then in the tab.")
  await expect(row.locator("[data-summary-text]")).toHaveText("Typed in the chat, then in the tab.")
})

test("a summary in the Summaries view opens its request, and shows in the Summaries tab, flashed", async ({ page }) => {
  const chat = await makeChat("Details and the tab")
  await open(page, chat.id, 1440)
  // The tab's rows that flash, recorded as they start.
  await page.evaluate(() => {
    const seen: string[] = []
    ;(window as unknown as { __summaryFlashes: string[] }).__summaryFlashes = seen
    new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target as HTMLElement
        if (target.dataset.flashing !== undefined && record.oldValue === null && target.dataset.summary)
          seen.push(target.dataset.summary)
      }
    }).observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-flashing"],
      attributeOldValue: true
    })
  })
  const flashed = () => page.evaluate(() => (window as unknown as { __summaryFlashes: string[] }).__summaryFlashes)
  const row = timelineRow(page, chat.fifth.id)
  await row.scrollIntoViewIfNeeded()
  await row.getByRole("button", { name: /^Open the summary of messages 5–6 in the Summaries tab/ }).click()
  const panel = page.getByRole("tabpanel", { name: "Summaries" })
  const panelRow = panel.locator(`[data-summary="${chat.fifth.id}"]`)
  await expect(panelRow).toBeInViewport()
  await expect.poll(flashed).toEqual([chat.fifth.id])
  // A repeated jump from the timeline returns from Settings and flashes the same summary again.
  await expect(panelRow).not.toHaveAttribute("data-flashing", { timeout: 10_000 })
  await panel.getByRole("button", { name: "Settings", exact: true }).click()
  await expect(panelRow).toBeHidden()
  await row.getByRole("button", { name: /^Open the summary of messages 5–6 in the Summaries tab/ }).click()
  await expect(panelRow).toBeInViewport()
  await expect.poll(flashed).toEqual([chat.fifth.id, chat.fifth.id])
  await shoot(page, "timeline-summary-shown-in-tab-1440-dark")
  // Details, from the summary in the chat, lead to the request it was written from.
  const requested = timelineRow(page, chat.requested)
  await requested.scrollIntoViewIfNeeded()
  await requested.getByRole("button", { name: /^Details of the summary of messages 7–8/ }).click()
  const details = page.getByRole("dialog", { name: "How it was written" })
  await expect(details.getByText("synthetic-summarizer", { exact: true })).toBeVisible()
  await details.getByRole("link", { name: "Open request in inspector" }).click()
  await expect(page).toHaveURL(new RegExp(`/chats/${chat.id}/summaries/${chat.requested}/request`))
  await expect(page.getByRole("heading", { name: "The request a summary was written from" })).toBeVisible()
  await expect(page.getByText("The keeper lights a lamp for the missing boat.", { exact: true })).toBeVisible()
})
