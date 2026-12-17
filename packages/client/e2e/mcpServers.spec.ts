// Settings → Tools → MCP servers (spec/MCP.md §13.1), against a local fake MCP server:
// add, check, allow tools, sign-in, delete, and the layout of each surface at both widths and
// in both themes. Never a third-party server.
import { expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { stCardV2 } from "../../server/test/formats/support.ts"
import { type FakeAuthServer, startFakeAuthServer } from "../../server/test/support/fakeAuthServer.ts"
import { type FakeMcpServer, fakeTool, startFakeMcpServer } from "../../server/test/support/fakeMcpServer.ts"
import { expectLayout } from "./support/layoutAudit.ts"
import { openPanel } from "./support/panel.ts"
import { asUser, type Client } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
const KEY = "sk-mcp-e2e-synthetic-key-4321"
let mcp: FakeMcpServer
test.beforeAll(async () => {
  mcp = await startFakeMcpServer({
    key: KEY,
    tools: [
      fakeTool("search_notes", { title: "Search notes", annotations: { readOnlyHint: true } }),
      fakeTool("write_note", { annotations: { destructiveHint: true } }),
      { name: "broken", inputSchema: { type: "string" } }
    ]
  })
})
test.afterAll(async () => {
  await mcp.close()
})

const audit = async (page: Page, info: Parameters<typeof expectLayout>[1], name: string, width: number) => {
  if (!process.env.LAYOUT_AUDIT) return
  for (const colorScheme of ["light"] as const) {
    await page.emulateMedia({ colorScheme })
    await expectLayout(page, info, `${name}-${width}-${colorScheme}`)
  }
  await page.emulateMedia({ colorScheme: "light" })
}

for (const width of [1440])
  test(`add, check, allow tools and delete an MCP server at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/settings/mcp`)
    await expect(page.getByText("No MCP servers yet")).toBeVisible()
    await audit(page, info, "mcp-empty", width)
    mcp.reset()

    // The form says what's missing, and nothing is sent until it's added.
    await page.getByRole("link", { name: "Add a server" }).click()
    await page.getByLabel("Address", { exact: true }).fill("example dot com")
    await page.getByRole("button", { name: "Add and check" }).click()
    await expect(page.getByText("Enter a full address, such as https://example.com/mcp.")).toBeVisible()
    await audit(page, info, "mcp-new", width)
    expect(mcp.requests()).toHaveLength(0)

    const name = `Notes ${width}`
    await page.getByLabel("Name", { exact: true }).fill(name)
    await page.getByLabel("Address", { exact: true }).fill(mcp.streamableUrl)
    await page.getByLabel("Bearer token", { exact: true }).fill(KEY)
    await page.getByRole("button", { name: "Add and check" }).click()
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible()
    await expect(page.getByText("Token ending in 4321")).toBeVisible()
    expect(mcp.requests().every((request) => request.headers.authorization === `Bearer ${KEY}`)).toBe(true)

    // The tools as listed: usable ones on, the broken one marked and off.
    const tools = page.getByRole("list", { name: "Tools" })
    await expect(tools.getByRole("checkbox", { name: /Search notes/ })).toBeChecked()
    await expect(tools.getByRole("checkbox", { name: /write_note/ })).toBeChecked()
    await expect(tools.getByRole("checkbox", { name: /broken/ })).toBeDisabled()
    await expect(tools.getByText("Can't be used: Its parameters aren't valid.")).toBeVisible()
    await expect(tools.getByText("Only reads")).toBeVisible()
    await tools.getByRole("checkbox", { name: /write_note/ }).click()
    await expect(tools.getByRole("checkbox", { name: /write_note/ })).not.toBeChecked()

    // Sending its tools: Automatically to start; a choice is kept, and nothing is sent for it.
    const loading = page.locator("[data-mcp-loading]")
    const before = mcp.requests().length
    await expect(loading.getByRole("radio", { name: /Automatically/ })).toBeChecked()
    await loading.getByRole("radio", { name: /When the model asks/ }).click()
    await expect(loading.getByRole("radio", { name: /When the model asks/ })).toBeChecked()
    const instructions = loading.getByRole("switch", { name: "Use the server’s instructions" })
    await expect(instructions).toBeChecked()
    await expect(instructions).toHaveAccessibleDescription(
      "Click to stop sending the server's own instructions when the model loads its tools."
    )
    await instructions.click()
    await expect(instructions).not.toBeChecked()
    await page.reload()
    await expect(loading.getByRole("radio", { name: /When the model asks/ })).toBeChecked()
    await expect(loading.getByRole("switch", { name: "Use the server’s instructions" })).not.toBeChecked()
    expect(mcp.requests()).toHaveLength(before)

    // Check again: one request each, all recorded.
    await page.getByRole("button", { name: "Check now" }).click()
    await expect(page.getByText("It works")).toBeVisible()
    await expect(page.getByRole("list", { name: "Recent calls" }).getByText("List tools").first()).toBeVisible()
    await audit(page, info, "mcp-server", width)

    // The list shows it, ready.
    await page.goto(`${server().url}/settings/mcp`)
    await expect(page.getByRole("link", { name })).toBeVisible()
    await expect(page.getByText("Ready")).toBeVisible()
    await audit(page, info, "mcp-list", width)

    // Delete: to the bin, and off the list.
    await page.getByRole("link", { name }).click()
    await page.getByRole("button", { name: "Delete", exact: true }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
    await expect(page.getByText("No MCP servers yet")).toBeVisible()
    await page.goto(`${server().url}/bin`)
    await expect(page.getByText(name).first()).toBeVisible()
  })

test("share an MCP server at 1440px", async ({ browser }, info) => {
  const shareKey = "sk-team-key-4321"
  const shareMcp = await startFakeMcpServer({
    key: shareKey,
    tools: [fakeTool("search_notes", { title: "Search notes" })]
  })
  try {
    const width = 1440
    const handle = "pat1440"
    await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      api.CreateUser({ handle, displayName: "Pat 1440", role: "user", password: `${handle}-password-1` })
    )
    const created = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      api.CreateMcpConnection({
        settings: {
          name: "Team 1440",
          about: "Shared notes",
          transport: "streamable-http",
          url: `${shareMcp.streamableUrl}?space=hidden-part`,
          timeoutS: 5
        },
        apiKey: shareKey
      })
    )
    const id = created.connection.id

    const adminPage = await browser.newPage({ viewport: { width, height: 900 } })
    await apiLogin(adminPage.request, server(), ADMIN.handle, ADMIN.password)
    await adminPage.goto(`${server().url}/settings/mcp/${id}`)
    await expect(adminPage.getByText("Only you.")).toBeVisible()
    await adminPage.getByRole("button", { name: "Change", exact: true }).click()
    const dialog = adminPage.getByRole("dialog")
    await dialog.getByRole("radio", { name: /Chosen people/ }).click()
    await dialog.getByRole("checkbox", { name: /Pat 1440/ }).click()
    await audit(adminPage, info, "mcp-share-dialog", width)
    await dialog.getByRole("button", { name: "Save" }).click()
    await expect(dialog).toBeHidden()
    await expect(adminPage.getByText("1 person you chose.")).toBeVisible()
    await audit(adminPage, info, "mcp-share-owner", width)
    await adminPage.close()

    const userPage = await browser.newPage({ viewport: { width, height: 900 } })
    await apiLogin(userPage.request, server(), handle, `${handle}-password-1`)
    await userPage.goto(`${server().url}/settings/mcp`)
    await expect(userPage.getByText(/^Shared by /).first()).toBeVisible()
    await userPage.getByRole("link", { name: "Team 1440" }).click()
    await expect(userPage.getByRole("heading", { name: "Team 1440", level: 1 })).toBeVisible()
    await expect(userPage.locator("[data-mcp-shared-server]")).toBeVisible()
    await expect(userPage.getByRole("heading", { name: "Sharing" })).toHaveCount(0)
    await expect(userPage.getByRole("button", { name: "Check now" })).toHaveCount(0)
    await expect(userPage.getByText("hidden-part")).toHaveCount(0)
    await expect(userPage.getByText(shareKey.slice(-4))).toHaveCount(0)
    await expect(
      userPage.getByRole("list", { name: "Tools" }).getByRole("checkbox", { name: /Search notes/ })
    ).toBeVisible()
    await audit(userPage, info, "mcp-shared-user", width)
    await userPage.close()
  } finally {
    await shareMcp.close()
  }
})

test("sign in with an MCP server at 1440px", async ({ page }, info) => {
  const auth: FakeAuthServer = await startFakeAuthServer()
  const authMcp = await startFakeMcpServer({
    auth,
    tools: [fakeTool("search_notes", { title: "Search notes" })]
  })
  try {
    const width = 1440
    await page.setViewportSize({ width, height: 900 })
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/settings/mcp/new`)
    const name = "Signed 1440"
    await page.getByLabel("Name", { exact: true }).fill(name)
    await page.getByLabel("Address", { exact: true }).fill(authMcp.streamableUrl)
    await page.getByRole("button", { name: "Add and check" }).click()
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible()
    await expect(page.getByText(/asks you to sign in/).first()).toBeVisible()

    const block = page.locator("[data-mcp-sign-in]")
    await expect(block.getByText("Not signed in.")).toBeVisible()
    const signIn = block.getByRole("button", { name: "Sign in", exact: true })
    await expect(signIn).toHaveAccessibleDescription(/Opens 127\.0\.0\.1:\d+'s sign-in page in a new tab/)
    await audit(page, info, "mcp-sign-in-before", width)

    const [tab] = await Promise.all([page.waitForEvent("popup"), signIn.click()])
    await tab.waitForEvent("close")
    expect(auth.requests()).toContain("token:authorization_code")
    await expect(block.getByText(/Signed in/)).toBeVisible()
    await expect(
      page.getByRole("list", { name: "Tools" }).getByRole("checkbox", { name: /Search notes/ })
    ).toBeChecked()
    await audit(page, info, "mcp-sign-in-after", width)

    await block.getByRole("button", { name: "Sign out" }).click()
    await expect(block.getByText("Not signed in.")).toBeVisible()

    await page.goto(`${server().url}/mcp/oauth/callback?state=stale&code=x`)
    await expect(page.getByText("This sign-in has expired or was started elsewhere.", { exact: false })).toBeVisible()
    await audit(page, info, "mcp-sign-in-callback", width)
  } finally {
    await authMcp.close()
    await auth.close()
  }
})

for (const width of [1440, 390])
  test(`a story branch turns an MCP server on and back to the account's at ${width}px`, async ({ page }, info) => {
    test.setTimeout(120_000)
    const admin = <A>(use: (client: Client) => Effect.Effect<A, unknown>) =>
      asUser(server(), ADMIN.handle, ADMIN.password, use)
    const storyMcp = await startFakeMcpServer({
      tools: [fakeTool("lookup", { annotations: { destructiveHint: true } })]
    })
    try {
      const archiveName = `Archive ${width}`
      const emptyName = `Empty ${width}`
      const archive = await admin((api) =>
        Effect.gen(function* () {
          const settings = {
            about: "",
            transport: "streamable-http" as const,
            url: storyMcp.streamableUrl,
            timeoutS: 30
          }
          const created = (yield* api.CreateMcpConnection({ settings: { ...settings, name: archiveName } })).connection
            .id
          const empty = (yield* api.CreateMcpConnection({ settings: { ...settings, name: emptyName } })).connection
          yield* api.SetMcpUse({
            connectionId: empty.id,
            tools: { choices: { lookup: { on: false } }, reviewedRevision: empty.catalogRevision }
          })
          yield* api.SetMcpUse({ connectionId: created, stories: false })
          return created
        })
      )
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      const imported = await page.request.post(`${server().url}/library/import?name=synthetic.json`, {
        data: Buffer.from(JSON.stringify(stCardV2())),
        headers: { origin: server().url, "content-type": "application/octet-stream" }
      })
      expect(imported.status()).toBe(200)
      const entityId = (await imported.json()).library.ref.entityId as EntityId
      const { chat, slotId } = await admin((api) =>
        Effect.map(
          api.StartChat({
            cards: [entityId],
            persona: null,
            greeting: null,
            first: { _tag: "Send", content: "The lamp is lit.", speakerEntityId: null }
          }),
          (r) => ({ chat: r.chat, slotId: r.entry.slotId })
        )
      )
      const read = () => admin((api) => api.GetCast({ chatId: chat.id, slotId, forkId: chat.currentForkId }))
      storyMcp.reset()
      await page.goto(`${server().url}/chats/${chat.id}`)
      const settings = await openPanel(page, "This chat")
      await settings.getByRole("switch", { name: "Tools", exact: true }).click()
      const servers = settings.locator("[data-mcp-servers]")
      const box = servers.getByRole("checkbox", { name: new RegExp(`^${archiveName}`) })
      await expect(box).not.toBeChecked()
      await expect(servers).toContainText("1 tool")
      await expect(box).toHaveAccessibleDescription(
        new RegExp(
          `Click to let replies on this branch use ${archiveName}'s tools\\. Each call sends what the model writes in it to 127\\.0\\.0\\.1:\\d+\\.`
        )
      )
      const empty = servers.getByRole("checkbox", { name: new RegExp(`^${emptyName}`) })
      await expect(empty).toBeDisabled()
      await expect(servers).toContainText("None of its tools are allowed.")
      await expect(servers.getByRole("button", { name: "Reset" })).toHaveCount(0)
      await audit(page, info, `mcp-story-default-${width}`, width)

      await box.click()
      await expect(box).toBeChecked()
      await expect.poll(async () => (await read()).agentMcp?.[archive]).toBe(true)
      const reset = servers.getByRole("button", { name: "Reset" })
      await expect(reset).toHaveAccessibleDescription("Goes back to your account setting: off.")
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await audit(page, info, `mcp-story-chosen-${width}`, width)

      await reset.click()
      await expect(box).not.toBeChecked()
      await expect.poll(async () => (await read()).agentMcp).toBeUndefined()
      await expect(reset).toHaveCount(0)
      expect(storyMcp.requests()).toHaveLength(0)
    } finally {
      await storyMcp.close()
    }
  })
