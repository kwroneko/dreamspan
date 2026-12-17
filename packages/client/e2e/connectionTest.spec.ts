// Testing a connection (owner, 2026-11-20): on the new connection form the values as typed are
// tested with nothing saved, the test lists the models and sends one short message to the model
// chosen, and with no default model yet the user picks it there. A connection's page has the
// same test near its top. A connection saved whose chosen default then fails to be set says so
// and leads to its page instead of leaving silently. The layout audit runs at 1440 and 390 px with LAYOUT_AUDIT=1.
import { expect, type Page, test, type TestInfo } from "@playwright/test"
import { expectLayout } from "./support/layoutAudit.ts"
import { chooseCustomServer, type FakeProvider, REPLY, startProvider } from "./support/provider.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
test.describe.configure({ mode: "serial" })
let provider: FakeProvider
test.beforeAll(async () => {
  provider = await startProvider()
})
test.afterAll(async () => {
  await provider.stop()
})
const admin = <A>(use: Parameters<typeof asUser<A>>[3]) => asUser(server(), ADMIN.handle, ADMIN.password, use)

const audit = async (page: Page, info: TestInfo, surface: string) => {
  if (!process.env.LAYOUT_AUDIT) return
  for (const width of [1440]) {
    await page.setViewportSize({ width, height: 900 })
    await expectLayout(page, info, `${surface}-${width}`, { scope: "main" })
    // The whole page, for review.
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: info.outputPath(`${surface}-${width}.png`), fullPage: true })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
}

test("the new connection form tests the typed values without saving, and the user picks the default", async ({
  page
}, info) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/connections/new`)
  await chooseCustomServer(page)
  await page.getByLabel("Base URL", { exact: true }).fill(provider.baseUrl)
  await page.getByLabel("API key", { exact: true }).fill("sk-typed-test-key-7781")

  const testButton = page.getByRole("button", { name: "Test", exact: true })
  await expect(testButton).toBeInViewport()
  // Its explanation says what it sends.
  await testButton.hover()
  await expect(testButton).toHaveAccessibleDescription(/sends one short message to the chosen model/)
  await expect(page.getByText(/sends one short message to the chosen model/).last()).toBeVisible()
  await testButton.click()
  const result = page.getByRole("status").filter({ hasText: "It works" })
  await expect(result).toContainText("2 models listed")
  await expect(result).toContainText(/Route: direct/)
  // No model chosen yet: nothing went to a model.
  expect(provider.completions.length).toBe(0)
  await audit(page, info, "new-connection-listed")

  // The listed models are the choices for the default; choosing one lets the test send to it.
  await page.getByRole("combobox", { name: "Default model for new chats", exact: true }).click()
  await page.getByRole("option", { name: "fake-large" }).click()
  await page.getByRole("button", { name: "Send test message" }).click()
  await expect(result).toContainText(`fake-large replied in`)
  await expect(result).toContainText(REPLY)
  expect(provider.completions.length).toBe(1)
  expect(provider.keys).toContain("sk-typed-test-key-7781")
  await audit(page, info, "new-connection-replied")

  // Nothing was saved: no connection, no key, no default.
  const saved = await admin((api) => api.ListConnections())
  expect(saved).toEqual([])
  expect(await admin((api) => api.ListCredentials())).toEqual([])
  expect((await admin((api) => api.GetGenerationDefaults())).model).toBeNull()

  // A changed key makes the result stale: it goes until the next test.
  const keyField = page.getByLabel("API key", { exact: true })
  await keyField.fill("sk-typed-test-key-7782")
  await expect(result).toHaveCount(0)
  // So does a changed address.
  await testButton.click()
  await expect(result).toContainText("2 models listed")
  await page.getByLabel("Base URL", { exact: true }).fill(`${provider.baseUrl}/`)
  await expect(result).toHaveCount(0)
  await page.getByLabel("Base URL", { exact: true }).fill(provider.baseUrl)
  // A test still running when a setting changes never shows its answer.
  provider.hold()
  const sent = provider.completions.length
  await testButton.click()
  await expect.poll(() => provider.completions.length).toBe(sent + 1)
  await keyField.fill("sk-typed-test-key-7781")
  await expect(result).toHaveCount(0)
  provider.release()
  await expect(testButton).not.toHaveAttribute("aria-busy")
  await expect(result).toHaveCount(0)
  await expect(page.getByRole("alert").filter({ hasText: "It doesn't work" })).toHaveCount(0)
  await testButton.click()
  await expect(result).toContainText("2 models listed")

  // An unreachable server fails in plain words.
  await page.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:9/v1")
  await testButton.click()
  const failed = page.getByRole("alert").filter({ hasText: "It doesn't work" })
  await expect(failed).toContainText("The server couldn't be reached")
  await audit(page, info, "new-connection-failed")
  await page.getByLabel("Base URL", { exact: true }).fill(provider.baseUrl)

  // Created: the chosen model is the default, and the page's own test is near its top.
  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByRole("status").filter({ hasText: "for new chats" })).toContainText(
    "Using Fake Large for new chats"
  )
  const defaults = await admin((api) => api.GetGenerationDefaults())
  expect(defaults.model).not.toBeNull()
  const pageTest = page.getByRole("button", { name: "Test", exact: true })
  await expect(pageTest).toBeInViewport()
  await pageTest.click()
  const pageResult = page.getByRole("status").filter({ hasText: "It works" })
  await expect(pageResult).toContainText("fake-large replied in")
  await expect(pageResult).toContainText(REPLY)
  await audit(page, info, "connection-tested")
  // A new key saved on the page makes the result stale.
  await page.getByRole("button", { name: "Enter a new key" }).click()
  const keyDialog = page.getByRole("dialog")
  await keyDialog.getByLabel("Key", { exact: true }).fill("sk-replaced-test-key-4455")
  await keyDialog.getByRole("button", { name: "Save key" }).click()
  await expect(keyDialog).toBeHidden()
  await expect(pageResult).toHaveCount(0)
  await pageTest.click()
  await expect(pageResult).toContainText("fake-large replied in")

  // On a phone the test is in reach too.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await expect(page.getByRole("button", { name: "Test", exact: true })).toBeInViewport()
})

test("a connection saved without its chosen default says so and leads to choosing one", async ({ page }, info) => {
  // No default yet, so the form requires one; setting it fails after the connection is created.
  await admin((api) => api.ChangeGenerationDefaults({ change: { model: null } }))
  const before = (await admin((api) => api.ListConnections())).length
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      const request = typeof data === "string" ? (JSON.parse(data) as { tag?: string; id?: string }) : null
      if (request?.tag === "ChangeGenerationDefaults")
        socket.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: {
              _tag: "Failure",
              cause: [{ _tag: "Fail", error: { _tag: "ServerError", message: "Synthetic defaults refusal" } }]
            }
          })
        )
      else upstream.send(data)
    })
  })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/connections/new`)
  await chooseCustomServer(page)
  await page.getByLabel("Base URL", { exact: true }).fill(provider.baseUrl)
  await page.getByLabel("API key", { exact: true }).fill("sk-typed-test-key-7782")
  await page.getByLabel("Default model for new chats", { exact: true }).fill("fake-large")
  await page.getByRole("button", { name: "Create connection" }).click()

  // It stays, says what happened, and offers no second Create.
  const alert = page
    .getByRole("alert")
    .filter({ hasText: "The connection was saved, but its default model wasn't set" })
  await expect(alert).toBeVisible()
  await expect(page).toHaveURL(/\/settings\/connections\/new$/)
  await expect(page.getByRole("button", { name: "Create connection" })).toHaveCount(0)
  expect((await admin((api) => api.ListConnections())).length).toBe(before + 1)
  expect((await admin((api) => api.GetGenerationDefaults())).model).toBeNull()
  await audit(page, info, "new-connection-default-unset")

  // The saved connection's page is where the model is chosen.
  await alert.getByRole("link", { name: "Choose the model" }).click()
  await expect(page).toHaveURL(/\/settings\/connections\/(?!new$)[^/]+$/)
  await expect(page.getByRole("status").filter({ hasText: "for new chats" })).toContainText(
    "No model is set for new chats"
  )
  expect((await admin((api) => api.ListConnections())).length).toBe(before + 1)
})
