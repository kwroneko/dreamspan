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
  "found one missing.\n\nShe wrote the name in the ledger and left a lamp burning in the window."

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
  await page.setViewportSize({ width, height: 1000 })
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
      // In the header, the badges after the range and the pencil at the end don't move either.
      badges: left(section.firstElementChild?.children[1]),
      pencil: left(section.querySelector('[aria-label^="Edit the summary"]'))
    }
  })

const timelineRow = (page: Page, id: string) => page.getByTestId("messages").locator(`[data-timeline-summary="${id}"]`)
const summaryText = (id: string) => admin((api) => api.GetSummary({ summaryId: id as never }))
/** The text of the summary's draft on the server, as it rests or is being typed. */
const draftText = async (forkId: string | null, id: string) =>
  (await admin((api) => api.GetSummaryDraft({ forkId: forkId as never, summaryId: id as never })))?.content

for (const width of [1250, 1920, 2560])
  test(`a summary is edited in place in the Summaries view, nothing moving, at ${width} dark`, async ({ page }) => {
    const chat = await makeChat(`Timeline edit ${width}`)
    await open(page, chat.id, width)
    const row = timelineRow(page, chat.fifth.id)
    await expect(row).toBeVisible()
    await row.scrollIntoViewIfNeeded()
    const pencil = row.getByRole("button", { name: "Edit the summary of messages 5–6" })
    // Every control explains itself on hover.
    await pencil.hover()
    await expect(page.getByText("Edit the text here", { exact: true })).toBeVisible()
    await row.getByRole("button", { name: /^Open the summary of messages 5–6 in the Summaries tab/ }).hover()
    await expect(page.getByText(/^Show it in the Summaries tab/)).toBeVisible()
    await page.mouse.move(0, 0)
    await shoot(page, `timeline-summary-${width}-dark`)
    const before = await placeOf(row)
    await pencil.click()
    const box = row.getByRole("textbox", { name: "Text of the summary of messages 5–6" })
    await expect(box).toBeFocused()
    await expectTextBox(box, FIFTH)
    // The box takes the text's place exactly: the row, its header, the text and the row after stay put.
    expect(await placeOf(row)).toEqual(before)
    await expect(pencil).toHaveAttribute("aria-pressed", "true")
    const save = row.getByRole("button", { name: "Save", exact: true })
    const revert = row.getByRole("button", { name: "Revert", exact: true })
    const history = row.getByRole("button", { name: "Edit history of Summary text" })
    const compare = row.getByRole("button", { name: "Compare with saved text" })
    for (const [control, hint] of [
      [save, "No changes to the text in use."],
      [compare, "Nothing to compare yet: the text matches the one in use."],
      [history, "Shows earlier text of this field, from any device."],
      [pencil, /^Closes the editor \(Esc\)/]
    ] as const) {
      await control.hover()
      await expect(page.getByText(hint).filter({ visible: true }).first()).toBeVisible()
    }
    await page.mouse.move(0, 0)
    await shoot(page, `timeline-summary-editing-${width}-dark`)
    if (process.env.LAYOUT_AUDIT) await expectLayout(page, test.info(), `timeline-summary-editing-${width}-dark`)
    // Closed unchanged, it's the text again, where it was.
    await pencil.click()
    await expect(box).toHaveCount(0)
    expect(await placeOf(row)).toEqual(before)

    // Typed, kept as a draft across a reload (the edit is the pane's place), compared, saved.
    await pencil.click()
    const typed = "The keeper rowed out, counted the boats and found one missing."
    await replaceEditorText(box, typed)
    await expect(save).toBeEnabled()
    await expect
      .poll(
        async () =>
          (await admin((api) => api.GetSummaryDraft({ forkId: chat.forkId, summaryId: chat.fifth.id as never })))
            ?.content
      )
      .toBe(typed)
    await page.reload()
    await expectTextBox(box, typed)
    await compare.click()
    const diff = page.getByRole("dialog", { name: "Compare with saved text" })
    await expect(diff).toContainText("found one missing")
    await shoot(page, `timeline-summary-compare-${width}-dark`)
    await page.keyboard.press("Escape")
    await expect(diff).toHaveCount(0)
    await shoot(page, `timeline-summary-typed-${width}-dark`)
    await save.click()
    await expect(box).toHaveCount(0)
    await expect(row.locator("[data-summary-text]")).toHaveText(typed)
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
  // Asked again with the tab open at it, once that flash is over, it flashes again.
  await expect(panelRow).not.toHaveAttribute("data-flashing", { timeout: 10_000 })
  await row.getByRole("button", { name: /^Open the summary of messages 5–6 in the Summaries tab/ }).click()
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
