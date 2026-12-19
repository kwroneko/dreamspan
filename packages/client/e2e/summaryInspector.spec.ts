// A summary's request inspector is the reply's (owner, 2026-11-30): the same page, sections,
// message list and styling, with only a summary's own facts among the request's and its
// response after the messages. Against the production server: the reply is generated through
// a fake provider on loopback; the summary over it is a fixture whose rollout kept the reply's
// own captured request with a summary instruction after it, so both pages show the same
// messages. Synthetic card and chat only.
import { join } from "node:path"
import type { ChatId, EntityId, PathEntry, VersionId } from "@dreamspan/shared/chat.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import { fixtureSql } from "../../server/test/support/lcmFixtures.ts"
import { queryRolloutPayloads } from "../../server/test/support/rolloutPayload.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { type FakeProvider, startProvider } from "./support/provider.ts"
import { asUser } from "./support/rpc.ts"
import { expectOneScroller, scrollUntil } from "./support/scrollPane.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
let provider: FakeProvider
let seeded: {
  readonly chatId: ChatId
  readonly reply: VersionId
  readonly summaryId: string
}

/** A long message: in a scroller of its own it would scroll inside the page. */
const LONG = Array.from(
  { length: 90 },
  (_, i) => `Line ${i + 1}: the tide ledger records another synthetic crossing at the north pier.`
).join("\n")
const INSTRUCTION = "[Summarize the conversation so far in about 600 tokens, keeping names and open threads.]"
const RESPONSE = "Mira logged the flood crossings; the north pier held through ninety synthetic tides."
/** Before this change the summary page was its own; BEFORE=1 only takes its screenshots. */
const BEFORE = process.env.BEFORE === "1"

const importFile = async (name: string, file: unknown): Promise<RefId> => {
  const login = await fetch(`${server().url}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ADMIN)
  })
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!
  const imported = await fetch(`${server().url}/library/import?name=${name}`, {
    method: "POST",
    headers: { origin: server().url, cookie, "content-type": "application/octet-stream" },
    body: JSON.stringify(file)
  })
  expect(imported.status).toBe(200)
  return ((await imported.json()) as { library: { ref: { id: RefId } } }).library.ref.id
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  provider = await startProvider()
  await importFile("Mira.json", {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: { name: "Mira", description: "{{char}} keeps the harbor ledger.", first_mes: "*Mira looks up.*" }
  })
  const made = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const user = yield* api.Whoami()
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Local model server",
          baseUrl: provider.baseUrl,
          compat: {},
          cacheTtlS: 300,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-summary-inspector-key-0042"
      })
      const model = yield* api.AddUserModel({ connectionId: connection.id, key: "fake-small", overrides: {} })
      yield* api.SetGenerationDefaults({
        defaults: { model: { connection: connection.id, model: model.id }, preset: null }
      })
      const mira = (yield* api.ListCards()).find((card) => card.label === "Mira")!
      const started = yield* api.StartChat({
        cards: [mira.entityId as EntityId],
        persona: null,
        greeting: 0,
        first: { _tag: "Send", content: LONG, speakerEntityId: null }
      })
      const reply = yield* api.Generate({ chatId: started.chat.id, parentSlotId: started.entry.slotId, branch: false })
      if (reply._tag !== "Posted") return yield* Effect.die(new Error("the reply was queued"))
      const path = yield* api.ReadPath({
        chatId: started.chat.id,
        leafSlotId: reply.entry.slotId,
        range: { _tag: "Bottom" },
        limit: 10
      })
      return {
        user,
        connection,
        chatId: started.chat.id,
        forkId: started.chat.currentForkId,
        reply: reply.entry.version.id,
        entries: path.entries as ReadonlyArray<PathEntry>
      }
    })
  )
  // The reply's usage is reported once its request closes.
  await expect
    .poll(
      () =>
        asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
          api.GetRunContext({ versionId: made.reply }).pipe(
            Effect.map((run) => run.requests.some((request) => request.usageSource === "reported")),
            Effect.orElseSucceed(() => false)
          )
        ),
      { timeout: 30_000 }
    )
    .toBe(true)
  const summaryId = uuidv7(),
    revision = uuidv7(),
    rollout = uuidv7(),
    job = uuidv7(),
    request = uuidv7()
  const covered = made.entries.slice(0, 2)
  const instructionObj = {
    role: "user",
    content: INSTRUCTION,
    inputs: [],
    sources: [
      { kind: "assembler", id: "summary-instruction", label: "Summary instruction", activation: null, slotId: null }
    ]
  }
  const [replyPayload] = queryRolloutPayloads<{
    context_snapshot_json: string | null
    sent_context_json: string | null
  }>(
    server().dataDir,
    `SELECT p.context_snapshot_json, p.context_snapshot_blob, p.sent_context_json, p.sent_context_blob
     FROM versions v JOIN rollout_payloads p ON p.rollout_id = v.rollout_id WHERE v.id = ?`,
    [made.reply]
  )
  const replySent = JSON.parse(replyPayload!.sent_context_json!) as { messages: Array<unknown> }
  const summarySent = JSON.stringify({ ...replySent, messages: [...replySent.messages, instructionObj] })
  await Effect.runPromise(
    fixtureSql(server().dataDir, [
      {
        sql: "INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,created_at,updated_at,started_at,completed_at) VALUES(?,?,?,'summarize','completed','summarizer','background',1000,3500,1000,3500)",
        params: [rollout, made.chatId, made.forkId]
      },
      // The reply's own snapshot and capture, the instruction after its messages.
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,sent_context_json) VALUES(?,?,?)",
        params: [rollout, replyPayload!.context_snapshot_json, summarySent]
      },
      {
        sql: "INSERT INTO summary_revisions(id,summary_id,content,token_count,origin,created_at,rollout_id) VALUES(?,?,?,20,'generated',3500,?)",
        params: [revision, summaryId, RESPONSE, rollout]
      },
      {
        sql: "INSERT INTO summaries(id,chat_id,level,selected_revision_id,first_slot_id,last_slot_id,slot_count,status,rollout_id,created_at) VALUES(?,?,1,?,?,?,2,'complete',?,3500)",
        params: [summaryId, made.chatId, revision, covered[0]!.slotId, covered[1]!.slotId, rollout]
      },
      ...covered.map((entry, index) => ({
        sql: "INSERT INTO summary_inputs(summary_id,ordinal,slot_id,version_id,amend_count) VALUES(?,?,?,?,0)",
        params: [summaryId, index, entry.slotId, entry.version.id]
      })),
      { sql: "UPDATE summaries SET sealed=1 WHERE id=?", params: [summaryId] },
      {
        sql: "INSERT INTO summarization_jobs(id,chat_id,fork_id,level,first_slot_id,last_slot_id,status,target_token_count,clip_tokens,result_summary_id,rollout_id,attempts,created_at,updated_at) VALUES(?,?,?,1,?,?,'complete',600,6000,?,?,1,1000,3500)",
        params: [job, made.chatId, made.forkId, covered[0]!.slotId, covered[1]!.slotId, summaryId, rollout]
      },
      {
        sql: "INSERT INTO llm_requests(id,owner_user_id,connection_id,chat_id,rollout_id,purpose,api,provider,model_key,response_model,status,started_at,first_token_at,ended_at,input_uncached,cache_read,cache_write,output,usage_source,cost,cost_currency,cost_formula,finish_reason) VALUES(?,?,?,?,?,'summarize','openai','synthetic','fake-small','fake-small','complete',1000,1400,3500,1200,300,NULL,90,'reported',0.0123,'USD','reported','stop')",
        params: [request, made.user.id, made.connection.id, made.chatId, rollout]
      },
      {
        sql: "INSERT INTO summary_responses(request_id,rollout_id,response) VALUES(?,?,?)",
        params: [
          request,
          rollout,
          JSON.stringify({ content: [{ type: "text", text: RESPONSE }], stopReason: "stop", error: null })
        ]
      }
    ])
  )
  seeded = { chatId: made.chatId, reply: made.reply, summaryId }
})
test.afterAll(async () => {
  await provider.stop()
})

/** The page's top, then the long message in view, then its end. */
const shoot = async (page: Page, name: string) => {
  const dir = process.env.SCREENSHOT_DIR
  if (!dir) return
  await page.mouse.move(0, 0)
  await page.screenshot({ path: join(dir, `${name}.png`) })
  await page
    .getByText(/Line 40:/)
    .first()
    .evaluate((element) => element.scrollIntoView({ block: "center" }))
  await page.screenshot({ path: join(dir, `${name}-long.png`) })
  // The page's pane: the tallest scroller.
  const pane = (to: "end" | "start") =>
    page.evaluate((to) => {
      const panes = [...document.querySelectorAll<HTMLElement>("*")].filter(
        (e) => e.scrollHeight > e.clientHeight + 1 && ["auto", "scroll"].includes(getComputedStyle(e).overflowY)
      )
      const tallest = panes.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
      if (tallest) tallest.scrollTop = to === "end" ? tallest.scrollHeight : 0
    }, to)
  await pane("end")
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(dir, `${name}-end.png`) })
  await pane("start")
}

/** The page's section headings and its request facts' labels, in order: what the two pages share. */
const outline = (page: Page) =>
  page.locator("[data-request-inspector]").evaluate((root) => ({
    headings: [...root.querySelectorAll("h2")].map((h) => h.textContent?.trim() ?? ""),
    facts: [...root.querySelectorAll("dt")].map((dt) => dt.textContent?.trim() ?? "")
  }))

for (const width of [1250, 2560]) {
  test(`a summary's request inspector is the reply's at ${width} (dark)`, async ({ page }, info) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width, height: width > 2000 ? 1440 : 1000 })
    await page.emulateMedia({ colorScheme: "dark" })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const phase = BEFORE ? "before" : "after"

    await page.goto(`${server().url}/chats/${seeded.chatId}/context/${seeded.reply}`)
    await expect(page.getByRole("heading", { name: "The request a reply was generated from" })).toBeVisible()
    await expect(page.getByText("Line 90:", { exact: false }).first()).toBeVisible()
    await shoot(page, `${phase}-reply-inspector-${width}-dark`)
    const reply = BEFORE ? null : await outline(page)
    if (!BEFORE) await expectLayout(page, info, `reply inspector ${width}`, { scope: "[data-request-inspector]" })

    await page.goto(`${server().url}/chats/${seeded.chatId}/summaries/${seeded.summaryId}/request`)
    await expect(page.getByRole("link", { name: "Back to the summary" })).toBeVisible()
    await expect(page.getByText("Line 90:", { exact: false }).first()).toBeAttached()
    await shoot(page, `${phase}-summary-inspector-${width}-dark`)
    if (BEFORE) return

    const inspector = page.locator("[data-request-inspector]")
    await expect(page.getByRole("heading", { name: "The request a summary was written from" })).toBeVisible()
    // One scroller: the page's pane, never one inside a long message.
    await expectOneScroller(inspector, `summary inspector ${width}`)
    // The same sections and facts as the reply's, with only a summary's added.
    const summary = await outline(page)
    expect(summary.headings).toEqual([...reply!.headings, "Response"])
    expect(summary.facts.filter((label) => !reply!.facts.includes(label))).toEqual([
      "Summary",
      "Written by",
      "Length asked",
      "Material cap",
      "Job attempts"
    ])
    await expect(inspector.getByText("Messages 1–2, level 1", { exact: true })).toBeVisible()
    await expect(inspector.getByText("~600 tokens", { exact: true })).toBeVisible()
    await expect(inspector.getByText("6,000 tokens", { exact: true })).toBeVisible()
    await expect(inspector.getByText("Stop reason", { exact: true }).filter({ visible: true })).toBeVisible()
    await expect(await scrollUntil(inspector, inspector.getByText(INSTRUCTION))).toBeVisible()
    await expect(inspector.getByRole("region", { name: "Response" }).getByText(RESPONSE)).toBeVisible()
    await expectLayout(page, info, `summary inspector ${width}`, { scope: "[data-request-inspector]" })

    await page.getByRole("link", { name: "Back to the summary" }).click()
    await expect(page.locator(`[data-summary="${seeded.summaryId}"]`)).toBeVisible()
  })
}
