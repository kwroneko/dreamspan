// Summary swipes (spec/LCM-SWIPES.md): a summary has the message's `‹ k/n ›` and picker. Two
// swipes written by two synthetic models, each with its own captured request: ‹ and › show
// either, Details and the request inspector follow the swipe shown, and an edit of a model's
// swipe saves as a new swipe. Synthetic chat and requests only.
import { expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { fixtureSql } from "../../server/test/support/lcmFixtures.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { openPanel } from "./support/panel.ts"
import { startProvider } from "./support/provider.ts"
import { level1 } from "./support/summaries.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)

/** A chat of four messages whose first two have two swipes, by "model-one" then "model-two". */
const seed = async (title: string) => {
  const fixture = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const user = yield* api.Whoami()
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Swipe fixture",
          baseUrl: "http://127.0.0.1:1/v1",
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        }
      })
      const chat = yield* api.CreateChat({ title })
      let parent = null as SlotId | null
      for (let i = 0; i < 4; i++) {
        const sent = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId: parent,
          branch: false,
          content: `Synthetic harbor message ${i}`
        })
        if (sent._tag !== "Posted") throw new Error("expected posted")
        parent = sent.entry.slotId
      }
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: parent, range: { _tag: "Bottom" }, limit: 10 })
      return { user, connection, chat, entries: path.entries }
    })
  )
  const swipe = (model: string, text: string, root: string | null, at: number) => {
    const id = uuidv7(),
      revision = uuidv7(),
      rollout = uuidv7()
    const wire = {
      display: {
        model: { connection: "Swipe fixture", model, kind: "openai-chat", breakpoints: "none" },
        preset: { label: null, scope: "builtin" },
        issues: []
      },
      messages: [
        { role: "system", content: `Summarize, as ${model}.`, inputs: [] },
        { role: "user", content: "Synthetic harbor message 0", inputs: [] }
      ],
      samplers: {}
    }
    const [first, second] = fixture.entries
    return {
      id,
      statements: [
        {
          sql: "INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,created_at,updated_at,started_at,completed_at) VALUES(?,?,?,'summarize','completed','summarizer','background',?,?,?,?)",
          params: [rollout, fixture.chat.id, fixture.chat.currentForkId, at, at + 500, at, at + 500]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,sent_context_json) VALUES(?,?)",
          params: [rollout, JSON.stringify(wire)]
        },
        {
          sql: "INSERT INTO summary_revisions(id,summary_id,content,token_count,origin,rollout_id,created_at) VALUES(?,?,?,12,'generated',?,?)",
          params: [revision, id, text, rollout, at + 500]
        },
        {
          sql: "INSERT INTO summaries(id,chat_id,level,selected_revision_id,first_slot_id,last_slot_id,slot_count,status,rollout_id,created_at,swipe_of,input_token_count) VALUES(?,?,1,?,?,?,2,'complete',?,?,?,24)",
          params: [id, fixture.chat.id, revision, first!.slotId, second!.slotId, rollout, at + 500, root]
        },
        ...[first!, second!].map((entry, index) => ({
          sql: "INSERT INTO summary_inputs(summary_id,ordinal,slot_id,version_id,amend_count) VALUES(?,?,?,?,0)",
          params: [id, index, entry.slotId, entry.version.id]
        })),
        { sql: "UPDATE summaries SET sealed=1 WHERE id=?", params: [id] },
        {
          sql: "INSERT INTO llm_requests(id,owner_user_id,connection_id,chat_id,rollout_id,purpose,api,provider,model_key,status,started_at,ended_at,input_uncached,cache_read,cache_write,output,usage_source) VALUES(?,?,?,?,?,'summarize','openai','synthetic',?,'complete',?,?,100,0,0,12,'reported')",
          params: [uuidv7(), fixture.user.id, fixture.connection.id, fixture.chat.id, rollout, model, at, at + 500]
        }
      ]
    }
  }
  const one = swipe("model-one", "The keeper counted the boats.", null, 1000)
  // Written again over the same range: the newer, fresh one is used where nothing was picked.
  const two = swipe("model-two", "The keeper counted the boats and lit the lamp.", one.id, 5000)
  await Effect.runPromise(fixtureSql(server().dataDir, [...one.statements, ...two.statements]))
  return { ...fixture, one: one.id, two: two.id }
}

const row = (page: Page) => page.getByRole("tabpanel", { name: "Summaries" }).locator("[data-summary]").first()

for (const [width, scheme] of [
  [1440, "dark"],
  [390, "light"]
] as const)
  test(`a summary's swipes step, show their own request and take an edit as a new swipe at ${width} (${scheme})`, async ({
    page
  }, info) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ colorScheme: scheme })
    const fixture = await seed(`Swipes ${width}`)
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${fixture.chat.id}`)
    await openPanel(page, "Summaries")
    const summary = row(page)
    await expect(summary).toHaveAttribute("data-summary", fixture.two)
    await expect(summary.getByRole("button", { name: /^Swipe 2 of 2/ })).toBeVisible()
    await expect(summary).toContainText("lit the lamp")
    await expectLayout(page, info, `summary swipes ${width}`, { scope: '[role="tabpanel"]' })
    // The swipe shown has its own generation and request.
    await summary.getByRole("button", { name: /^Details of the summary/ }).click()
    const details = page.getByRole("dialog", { name: "How it was written" })
    await expect(details.getByText("model-two", { exact: true })).toBeVisible()
    await details.getByRole("link", { name: "Open request in inspector" }).click()
    await expect(page).toHaveURL(new RegExp(`/chats/${fixture.chat.id}/summaries/${fixture.two}/request`))
    await expect(page.getByText("Summarize, as model-two.", { exact: true })).toBeVisible()
    await page.goBack()
    await openPanel(page, "Summaries")
    // ‹ shows the first swipe, with its own.
    await row(page).getByRole("button", { name: "Previous swipe" }).click()
    await expect(row(page)).toHaveAttribute("data-summary", fixture.one)
    await expect(row(page).getByRole("button", { name: /^Swipe 1 of 2/ })).toBeVisible()
    await expect(row(page)).not.toContainText("lit the lamp")
    await row(page)
      .getByRole("button", { name: /^Details of the summary/ })
      .click()
    await expect(details.getByText("model-one", { exact: true })).toBeVisible()
    await details.getByRole("link", { name: "Open request in inspector" }).click()
    await expect(page).toHaveURL(new RegExp(`/chats/${fixture.chat.id}/summaries/${fixture.one}/request`))
    await expect(page.getByText("Summarize, as model-one.", { exact: true })).toBeVisible()
    await page.goBack()
    await openPanel(page, "Summaries")
    // The picker lists both, each with the model that wrote it, and › shows the second again.
    await row(page)
      .getByRole("button", { name: /^Swipe 1 of 2/ })
      .click()
    const list = page.getByRole("list", { name: "Swipes" })
    await expect(list.getByRole("listitem")).toHaveCount(2)
    await expect(list.getByText("model-two", { exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: /^Star swipe/ })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await row(page).getByRole("button", { name: "Next swipe" }).click()
    await expect(row(page)).toHaveAttribute("data-summary", fixture.two)
    // On the last swipe, › generates another, explained on hover (not clicked here: no model).
    const ask = row(page).getByRole("button", { name: "Generate another swipe" })
    await expect(ask).toHaveAttribute("aria-pressed", "false")
    // An edit of the model's swipe saves as a new swipe; the model's stays.
    await row(page)
      .getByRole("button", { name: /^Edit the summary of messages 1–2/ })
      .click()
    const box = page.getByRole("textbox", { name: /Text of the summary of messages 1–2/ })
    await box.fill("The keeper counted the boats, by hand.")
    await page.getByRole("tabpanel", { name: "Summaries" }).getByRole("button", { name: "Save", exact: true }).click()
    await expect(row(page).getByRole("button", { name: /^Swipe 3 of 3/ })).toBeVisible()
    await expect(row(page)).toContainText("by hand")
    await expect(row(page).getByText("Edited", { exact: true })).toBeVisible()
    await row(page).getByRole("button", { name: "Previous swipe" }).click()
    await expect(row(page)).toContainText("lit the lamp")
    await expect(row(page).getByRole("button", { name: /^Swipe 2 of 3/ })).toBeVisible()
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/summary-swipes-${width}-${scheme}.png` })
  })

/**
 * The server's replies as the test wants them: the summaries of the group read with a new swipe
 * on its way (`writing`), and swipe lists that mark none as shown. Requests are counted by tag.
 */
const rewrite = async (page: Page, group: string) => {
  const state = { writing: null as "pending" | "processing" | null, noneSelected: false, sent: [] as string[] }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (value === null || typeof value !== "object") return value
    const object = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)])) as Record<string, unknown>
    if ((object.groupId === group || object.id === group) && "swipeCount" in object) {
      delete object.writing
      if (state.writing) object.writing = state.writing
    }
    if (state.noneSelected && "swipeId" in object && "selected" in object) object.selected = false
    return object
  }
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      const request = typeof data === "string" ? (JSON.parse(data) as { tag?: string }) : null
      if (request?.tag) state.sent.push(request.tag)
      upstream.send(data)
    })
    upstream.onMessage((data) => {
      if (typeof data !== "string" || (!state.writing && !state.noneSelected)) return socket.send(data)
      socket.send(JSON.stringify(walk(JSON.parse(data))))
    })
  })
  return state
}

for (const [width, scheme] of [
  [1250, "dark"],
  [390, "light"]
] as const)
  test(`› on a summary's last swipe shows a new swipe on its way and queues no other at ${width} (${scheme})`, async ({
    page
  }, info) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ colorScheme: scheme })
    const fixture = await seed(`Swipe on its way ${width}`)
    const state = await rewrite(page, fixture.one)
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const open = async () => {
      await page.goto(`${server().url}/chats/${fixture.chat.id}`)
      await openPanel(page, "Summaries")
      await expect(row(page).getByRole("button", { name: /^Swipe 2 of 2/ })).toBeVisible()
    }
    await open()
    const asking = row(page).getByRole("button", { name: "Generate another swipe" })
    await expect(asking).toHaveAttribute("aria-pressed", "false")
    const place = await asking.boundingBox()
    // Taken up by the reply: queued, then being written. › stays pressed and does nothing.
    for (const [status, name, hint] of [
      ["pending", "New swipe queued", "A new swipe is queued to be written."],
      ["processing", "New swipe being written", "A new swipe is being written."]
    ] as const) {
      state.writing = status
      await open()
      const next = row(page).getByRole("button", { name, exact: true })
      await expect(next).toHaveAttribute("aria-pressed", "true")
      await expect(next).toHaveAttribute("aria-disabled", "true")
      expect(await next.boundingBox()).toEqual(place)
      await next.hover()
      await expect(page.locator("body > *").getByText(hint, { exact: false }).last()).toBeVisible()
      if (process.env.SCREENSHOT_DIR)
        await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/summary-swipe-${status}-${width}-${scheme}.png` })
      await next.click({ force: true })
      await page.waitForTimeout(300)
      expect(state.sent).not.toContain("GenerateSummarySwipe")
      if (status === "pending")
        await expectLayout(page, info, `summary swipe queued ${width}`, { scope: '[role="tabpanel"]' })
    }
    // Landed or gone: › generates again.
    state.writing = null
    await open()
    await expect(row(page).getByRole("button", { name: "Generate another swipe" })).toHaveAttribute(
      "aria-pressed",
      "false"
    )
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/summary-swipe-queued-${width}-${scheme}.png` })
  })

test("› is named and acts from the same swipe when the list marks none as shown", async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1250, height: 900 })
  const fixture = await seed("Swipes marked none")
  const state = await rewrite(page, fixture.one)
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${fixture.chat.id}`)
  await openPanel(page, "Summaries")
  await row(page).getByRole("button", { name: "Previous swipe" }).click()
  await expect(row(page)).toHaveAttribute("data-summary", fixture.one)
  // The list read now marks no swipe: › still goes by the swipe shown, the first, to the second.
  state.noneSelected = true
  await row(page)
    .getByRole("button", { name: /^Swipe 1 of 2/ })
    .click()
  await expect(page.getByRole("list", { name: "Swipes" }).getByRole("listitem")).toHaveCount(2)
  await page.keyboard.press("Escape")
  await row(page).getByRole("button", { name: "Next swipe" }).click()
  await expect(row(page)).toHaveAttribute("data-summary", fixture.two)
  // On the last swipe it generates, as it says, instead of showing the first (this chat has no
  // summary model, so the server says it can't start).
  await row(page).getByRole("button", { name: "Generate another swipe" }).click()
  await expect.poll(() => state.sent.includes("GenerateSummarySwipe")).toBe(true)
  await expect(row(page)).toHaveAttribute("data-summary", fixture.two)
  expect(state.sent.filter((tag) => tag === "SelectSummaryRevision")).toHaveLength(2)
})

test("› past a summary's last swipe generates one now, and a click while it's written does nothing", async ({
  page
}) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1250, height: 900 })
  await page.emulateMedia({ colorScheme: "dark" })
  const provider = await startProvider({ reply: "The keeper rang the bell at dusk." })
  try {
    const fixture = await seed("Swipe generated now")
    // A summary model, summaries on, and nothing written ahead of a reply: only the click starts work.
    await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        const connection = yield* api.CreateConnection({
          kind: "openai-chat",
          settings: {
            name: "Summary model server",
            baseUrl: provider.baseUrl,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-swipe-test-0001"
        })
        const model = yield* api.AddUserModel({ connectionId: connection.id, key: "fake-small", overrides: {} })
        yield* api.SetGenerationDefaults({
          defaults: { model: { connection: connection.id, model: model.id }, preset: null }
        })
        yield* api.ChangeLcmSettings({ chatId: fixture.chat.id, change: { enabled: true, when: "next-reply" } })
      })
    )
    const state = await rewrite(page, "none")
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${fixture.chat.id}`)
    await openPanel(page, "Summaries")
    await expect(row(page).getByRole("button", { name: /^Swipe 2 of 2/ })).toBeVisible()
    const generate = row(page).getByRole("button", { name: "Generate another swipe" })
    await generate.hover()
    await expect(
      page.locator("body > *").getByText("Generate another swipe of this summary", { exact: false }).last()
    ).toBeVisible()
    const place = await generate.boundingBox()
    provider.hold()
    await generate.click()
    // Being written now, with no reply: › stays pressed and in place, and a click adds nothing.
    const writing = row(page).getByRole("button", { name: "New swipe being written", exact: true })
    await expect(writing).toHaveAttribute("aria-pressed", "true")
    await expect(writing).toHaveAttribute("aria-disabled", "true")
    expect(await writing.boundingBox()).toEqual(place)
    await expect.poll(() => provider.completions.length).toBe(1)
    await writing.click({ force: true })
    await page.waitForTimeout(500)
    expect(state.sent.filter((tag) => tag === "GenerateSummarySwipe")).toHaveLength(1)
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/summary-swipe-writing-1250-dark.png` })
    // It lands picked, as swipe 3, and › generates again.
    provider.release()
    await expect(row(page).getByRole("button", { name: /^Swipe 3 of 3/ })).toBeVisible()
    await expect(row(page)).toContainText("The keeper rang the bell at dusk.")
    await expect(row(page).getByRole("button", { name: "Generate another swipe" })).toHaveAttribute(
      "aria-pressed",
      "false"
    )
    expect(provider.completions).toHaveLength(1)
  } finally {
    provider.release()
    await provider.stop()
  }
})

test("Retry on a failed summary starts at once and shows its retry being written, a click then adding nothing", async ({
  page
}, info) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1250, height: 900 })
  await page.emulateMedia({ colorScheme: "dark" })
  const fixture = await seed("Retry at once")
  const failed = await level1(server().dataDir, fixture.chat.id, fixture.entries.slice(2, 4), "", {
    status: "failed",
    error: JSON.stringify({ class: "refusal", message: "Synthetic refusal." })
  })
  const state = await rewrite(page, failed.id)
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const open = async () => {
    await page.goto(`${server().url}/chats/${fixture.chat.id}`)
    await openPanel(page, "Summaries")
  }
  const row = () => page.getByRole("tabpanel", { name: "Summaries" }).locator(`[data-summary="${failed.id}"]`)
  await open()
  const retry = row().getByRole("button", { name: "Retry messages 3–4", exact: true })
  await expect(retry).toHaveAttribute("aria-pressed", "false")
  await retry.hover()
  await expect(page.locator("body > *").getByText("Tries it again now.", { exact: true }).last()).toBeVisible()
  /** Where the button sits in its row: the page may load with other things above the row. */
  const inRow = async (button: typeof retry) => {
    const [box, frame] = [(await button.boundingBox())!, (await row().boundingBox())!]
    return { x: box.x - frame.x, y: box.y - frame.y, width: box.width, height: box.height }
  }
  const place = await inRow(retry)
  // The click starts it now (this chat has no summary model, so the server says it can't).
  await retry.click()
  await expect.poll(() => state.sent.filter((tag) => tag === "RetrySummary").length).toBe(1)
  // While its retry is written: pressed, disabled, in place, said on hover; a click adds nothing.
  state.writing = "processing"
  await open()
  const writing = row().getByRole("button", { name: "Retry of messages 3–4 being written", exact: true })
  await expect(writing).toHaveAttribute("aria-pressed", "true")
  await expect(writing).toHaveAttribute("aria-disabled", "true")
  await expect(writing).toHaveText("Retry")
  expect(await inRow(writing)).toEqual(place)
  await writing.hover()
  await expect(page.locator("body > *").getByText("Its retry is being written.", { exact: false }).last()).toBeVisible()
  await expectLayout(page, info, "summary retry being written 1250", { scope: '[role="tabpanel"]' })
  await writing.click({ force: true })
  await page.waitForTimeout(300)
  expect(state.sent.filter((tag) => tag === "RetrySummary")).toHaveLength(1)
  if (process.env.SCREENSHOT_DIR)
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/summary-retry-writing-1250-dark.png` })
})
