// Workflows supply instructions and limits. Presets control the placement of stage text.
// Exercise the same synthetic chat in the side panel and a Library copy of Story tools.
import { expect, test } from "@playwright/test"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { DEFAULT_REQUEST_CAP, MAX_REQUEST_CAP } from "@dreamspan/shared/agentLimits.ts"
import type { WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { expectSaveState, saveButton, saveRevision } from "./support/saveRevision.ts"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { openPanel } from "./support/panel.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { syntheticPreset } from "./support/syntheticPreset.ts"

const server = serverPerFile(withAdmin)
let cookie: string

const admin = <A>(use: Parameters<typeof withCookie<A>>[2]) => withCookie(server(), cookie, use)

const upload = async (name: string, data: unknown) => {
  const response = await fetch(`${server().url}/library/import?name=${encodeURIComponent(name)}.json`, {
    method: "POST",
    headers: { origin: server().url, cookie, "content-type": "application/octet-stream" },
    body: JSON.stringify(data)
  })
  expect(response.status).toBe(200)
}

test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  await upload("Mira", {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: { name: "Mira", description: "Mira keeps the harbour ledger." }
  })
})

test.beforeEach(async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
})

for (const width of [1440]) {
  test(`an imported preset can place stage handoffs before workflow instructions, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
    const name = `Imported ${width}`
    await upload(name, syntheticPreset())
    const refId = await admin((api) =>
      Effect.map(api.ListLibrary({ kind: "preset" }), (rows) => rows.find((r) => r.label === name)!.id)
    )
    await page.goto(`${server().url}/library/${refId}`)
    await page.getByRole("button", { name: "Add Workflow / stage instructions" }).click()
    await page.getByRole("button", { name: "Add Stage handoffs" }).click()
    const markers = page.locator('[data-prompt="agentInstructions"], [data-prompt="stageHandoffs"]')
    await expect(markers).toHaveCount(2)
    await expect(markers.first()).toContainText("Stage handoffs")
    await expect(markers.last()).toContainText("Workflow / stage instructions")
    await expect(markers.getByRole("textbox")).toHaveCount(0)
    await page.mouse.move(0, 0)
    await expectLayout(page, test.info(), `agent-instructions-added-${width}`, {
      scope: '[data-prompt="agentInstructions"]'
    })
  })

  test(`Reply request cap survives a failed workflow save, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
    const { chatId, refId } = await admin((api) =>
      Effect.gen(function* () {
        const workflow = yield* api.DuplicateBuiltinWorkflow({ id: "story-tools", copyCustomBindings: true })
        yield* api.ChangeGenerationDefaults({ change: { workflow: workflow.id } })
        const mira = (yield* api.ListCards()).find((card) => card.name === "Mira")!.entityId as EntityId
        const started = yield* api.StartChat({
          cards: [mira],
          persona: null,
          greeting: null,
          greeters: [],
          first: { _tag: "Send", content: "Evening.", speakerEntityId: null }
        })
        return { chatId: started.chat.id, refId: workflow.id }
      })
    )
    const capOf = () =>
      admin((api) =>
        Effect.map(
          api.OpenEditor({ refId }),
          (snapshot) => (snapshot.doc as WorkflowDoc).stages.find((s) => s.kind === "reply")?.requestCap
        )
      )
    let refused = false
    await page.routeWebSocket(/\/rpc$/, (socket) => {
      const upstream = socket.connectToServer()
      socket.onMessage((data) => {
        const request = typeof data === "string" ? JSON.parse(data) : null
        if (refused || request?.tag !== "CommitEditorDrafts" || request.payload?.refId !== refId)
          return upstream.send(data)
        refused = true
        socket.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: {
              _tag: "Failure",
              cause: [{ _tag: "Fail", error: { _tag: "ServerError", message: "Synthetic cap write failure" } }]
            }
          })
        )
      })
    })
    await page.goto(`${server().url}/chats/${chatId}`)
    const openReply = async () => {
      const panel = await openPanel(page, "Workflow")
      const reply = panel.getByRole("article", { name: "Reply", exact: true })
      const toggle = reply.getByRole("button", { name: /After: Start/ })
      await expect(toggle).toBeVisible()
      if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
      return { panel, field: reply.getByRole("spinbutton", { name: /Request cap/ }) }
    }
    const { panel, field } = await openReply()
    await expect(field).toHaveValue(String(DEFAULT_REQUEST_CAP))
    await expect(field).toHaveAttribute("min", "1")
    await expect(field).toHaveAttribute("max", String(MAX_REQUEST_CAP))
    await field.fill("3")
    await field.blur()
    await saveButton(panel).click()
    await expectSaveState(panel, "failed")
    await expect(field).toHaveValue("3")
    expect(await capOf()).toBe(DEFAULT_REQUEST_CAP)
    await page.reload()
    const restored = await openReply()
    await expect(restored.field).toHaveValue("3")
    await saveRevision(restored.panel)
    await expect.poll(capOf).toBe(3)
    await restored.field.fill("0")
    await restored.field.blur()
    await expect(restored.field).toHaveValue("3")
    await page.mouse.move(0, 0)
    await expectLayout(page, test.info(), `request-cap-${width}`, {
      scope: '[role="tabpanel"][aria-label="Workflow"]'
    })
    await page.reload()
    await expect((await openReply()).field).toHaveValue("3")
  })
}
