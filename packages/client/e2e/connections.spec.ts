import { dispatcherConnectionTests } from "./support/dispatcherConnections.ts"
import { logoutFromSettings } from "./support/appMenu.ts"
import { expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import { chooseCustomServer, startProvider, type FakeProvider, chooseDefaultModelIfNone } from "./support/provider.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, type TestServer, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
let provider: FakeProvider
let other: FakeProvider
test.beforeAll(async () => {
  provider = await startProvider({
    unoRouterGroups: {
      "gemini-4-neon": {
        model_name: "gemini-4-neon",
        model_ratio: 1,
        completion_ratio: 2,
        enable_groups: ["zhen1-gemini-4-neon", "other-gemini-4-neon"],
        group_ratio: { "zhen1-gemini-4-neon": 0.5, "other-gemini-4-neon": 0.7 }
      },
      "saved-model": {
        model_name: "saved-model",
        model_ratio: 1,
        completion_ratio: 2,
        enable_groups: ["supplier-a", "supplier-b"],
        group_ratio: { "supplier-a": 0.5, "supplier-b": 1 }
      }
    }
  })
  other = await startProvider()
})
test.afterAll(async () => {
  await provider.stop()
  await other.stop()
})

const createConnection = async (page: Page, name: string, baseUrl: string, key: string) => {
  await page.goto(`${server().url}/settings/connections`)
  await page.getByRole("link", { name: "New connection" }).click()
  await chooseCustomServer(page)
  await page.getByLabel("Name", { exact: true }).fill(name)
  await page.getByLabel("Base URL", { exact: true }).fill(baseUrl)
  await page.getByLabel("API key", { exact: true }).fill(key)
  await chooseDefaultModelIfNone(page)
  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible()
}

const addUser = (s: TestServer, handle: string) =>
  asUser(s, ADMIN.handle, ADMIN.password, (api) =>
    api.CreateUser({ handle, displayName: handle, role: "user", password: `${handle}-password-1` })
  )

test("create, check, edit, route and delete a connection", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/connections`)
  await expect(page.getByText("No connections yet")).toBeVisible()

  // The form explains what's missing before anything is sent.
  await page.getByRole("link", { name: "New connection" }).click()
  await chooseCustomServer(page)
  await page.getByLabel("Base URL", { exact: true }).fill("localhost port 5001")
  await chooseDefaultModelIfNone(page)
  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByText("Enter a full URL, such as http://localhost:8000/v1.")).toBeVisible()
  // Focus goes to the first invalid field, and its description carries the error.
  await expect(page.getByLabel("Base URL", { exact: true })).toBeFocused()
  await expect(page.getByLabel("Base URL", { exact: true })).toHaveAccessibleDescription(/Enter a full URL/)
  await page.getByLabel("Base URL", { exact: true }).fill("")

  await createConnection(page, "Local fake", provider.baseUrl, "sk-fake-key-123456")
  await expect(page.getByText("Key ending in 3456")).toBeVisible()
  await expect(page.getByRole("tab", { name: "Suppliers" })).toHaveCount(0)

  await page.getByRole("button", { name: "Test", exact: true }).click()
  await expect(page.getByText("It works")).toBeVisible()
  await expect(page.getByText(/Route: direct/)).toBeVisible()
  expect(provider.keys).toContain("sk-fake-key-123456")

  await page.getByLabel("Name", { exact: true }).fill("Local fake renamed")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Local fake renamed", level: 1 })).toBeVisible()

  await page.getByRole("tab", { name: "Network", exact: true }).click()
  await page.getByRole("button", { name: "Add headers" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByLabel("Header 1 name").fill("X-Gateway-Token")
  await dialog.getByLabel("Header 1 value").fill("header-secret-value")
  await dialog.getByRole("button", { name: "Save headers" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole("list", { name: "Header names" })).toContainText("X-Gateway-Token")
  await expect(page.locator("body")).not.toContainText("header-secret-value")

  await page.getByRole("radio", { name: /Direct/ }).click()
  await page.getByRole("button", { name: "Save route" }).click()
  await expect(page.getByRole("button", { name: "Save route" })).toBeDisabled()
  await page.goto(`${server().url}/settings/connections`)
  await expect(page.getByText("direct", { exact: true })).toBeVisible()

  await page.getByRole("link", { name: "Local fake renamed" }).click()
  await page.getByRole("button", { name: "Delete connection", exact: true }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
  await expect(page).toHaveURL(`${server().url}/settings/connections`)
  await expect(page.getByText("No connections yet")).toBeVisible()
})

test("two tabs: a change made in the other is loaded, and the next try succeeds", async ({ page, context }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await createConnection(page, "Two tabs", provider.baseUrl, "sk-two-tabs-key-000111")
  const second = await context.newPage()
  await second.goto(page.url())

  // The other tab renames it while this one edits the concurrency.
  await page.getByRole("tab", { name: "Requests", exact: true }).click()
  await page.getByLabel("Concurrent requests", { exact: true }).fill("3")
  await second.getByLabel("Name", { exact: true }).fill("Renamed in the other tab")
  await second.getByRole("button", { name: "Save", exact: true }).click()
  await expect(second.getByRole("heading", { name: "Renamed in the other tab", level: 1 })).toBeVisible()

  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("changed since you opened it")
  await page.getByRole("button", { name: "Load the latest" }).click()
  await page.getByRole("tab", { name: "General", exact: true }).click()
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Renamed in the other tab")
  // The shared draft can already show that name before its asynchronous discard
  // finishes. Start the next edit only once the loaded form is clean.
  await expect(page.getByRole("button", { name: "Discard changes", exact: true })).toHaveCount(0)
  // The second tab may have opened the shared draft after concurrency was typed and
  // saved that visible value too. Make a fresh change after loading the latest version.
  await page.getByRole("tab", { name: "Requests", exact: true }).click()
  await page.getByLabel("Concurrent requests", { exact: true }).fill("4")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByLabel("Concurrent requests", { exact: true })).toHaveValue("4")
  await expect(page.getByRole("alert")).toHaveCount(0)

  // The field already held 4 before Save: wait for the write before reloading another tab.
  await expect
    .poll(() =>
      asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
        Effect.map(
          api.ListConnections(),
          (connections) => connections.find((c) => c.name === "Renamed in the other tab")?.maxConcurrent
        )
      )
    )
    .toBe(4)

  // A key typed against an address the other tab has since changed: refused, then reloaded.
  await second.reload()
  await second.getByLabel("Name", { exact: true }).fill("Renamed again")
  await second.getByRole("button", { name: "Save", exact: true }).click()
  await expect(second.getByRole("heading", { name: "Renamed again", level: 1 })).toBeVisible()
  await page.getByRole("tab", { name: "General", exact: true }).click()
  await page.getByRole("button", { name: "Enter a new key" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByLabel("Key", { exact: true }).fill("sk-two-tabs-key-222333")
  await dialog.getByRole("button", { name: "Save key" }).click()
  await expect(dialog.getByRole("alert")).toContainText("changed since you opened it")
  // Only possible with the reloaded row version.
  await dialog.getByRole("button", { name: "Save key" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText("Key ending in 2333")).toBeVisible()
  await second.close()
})

/** Another session points the named connection at another address, behind the page's back. */
const repoint = (name: string, baseUrl: string) =>
  asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const connection = (yield* api.ListConnections()).find((entry) => entry.name === name)!
      yield* api.UpdateConnection({
        connectionId: connection.id,
        expectedRowVersion: connection.rowVersion,
        settings: { ...connection, baseUrl }
      })
    })
  )

test("stale key and header dialogs refuse outdated row versions", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await createConnection(page, "Re-pointed", provider.baseUrl, "sk-repointed-first-0001")

  await page.getByRole("button", { name: "Enter a new key" }).click()
  let dialog = page.getByRole("dialog")
  await dialog.getByLabel("Key", { exact: true }).fill("sk-repointed-victim-0002")
  await repoint("Re-pointed", other.baseUrl)
  await dialog.getByRole("button", { name: "Save key" }).click()
  await expect(dialog.getByRole("alert")).toContainText("changed since you opened it")
  await dialog.getByRole("button", { name: "Cancel" }).click()

  await repoint("Re-pointed", provider.baseUrl)
  await page.reload()
  await page.getByRole("tab", { name: "Network", exact: true }).click()
  await page.getByRole("button", { name: "Add headers" }).click()
  dialog = page.getByRole("dialog")
  await dialog.getByLabel("Header 1 name").fill("X-Token")
  await dialog.getByLabel("Header 1 value").fill("header-victim-0003")
  await repoint("Re-pointed", other.baseUrl)
  await dialog.getByRole("button", { name: "Save headers" }).click()
  await expect(dialog.getByRole("alert")).toContainText("changed since you opened it")
  const saved = await asUser(server(), ADMIN.handle, ADMIN.password, (api) => api.ListConnections())
  expect(saved.find((entry) => entry.name === "Re-pointed")!.headerNames).toEqual([])
})

test("changing a connection's base URL keeps using its saved key without re-entering it", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await createConnection(page, "Moved", provider.baseUrl, "sk-moved-key-abcdef")
  await page.getByLabel("Base URL", { exact: true }).fill(other.baseUrl)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
  await page.getByRole("button", { name: "Test", exact: true }).click()
  await expect(page.getByText("It works")).toBeVisible()
  expect(other.keys).toContain("sk-moved-key-abcdef")
})

test("another user never sees someone's connections", async ({ browser }) => {
  await addUser(server(), "alice")
  await addUser(server(), "bob")
  const alice = await browser.newPage()
  await apiLogin(alice.request, server(), "alice", "alice-password-1")
  await createConnection(alice, "Alice's private gateway", provider.baseUrl, "sk-alice-secret-0001")
  const aliceUrl = alice.url()

  const bob = await browser.newPage()
  await apiLogin(bob.request, server(), "bob", "bob-password-1")
  await bob.goto(`${server().url}/settings/connections`)
  await expect(bob.getByText("No connections yet")).toBeVisible()
  await expect(bob.locator("body")).not.toContainText("Alice's private gateway")
  await bob.goto(aliceUrl)
  await expect(bob.getByText("This connection doesn't exist")).toBeVisible()
  await bob.goto(`${server().url}/settings/keys`)
  await expect(bob.getByText("No saved keys")).toBeVisible()

  // And the server agrees, whatever the page shows.
  const bobsView = await asUser(server(), "bob", "bob-password-1", (api) =>
    Effect.all([api.ListConnections(), api.ListCredentials()])
  )
  expect(bobsView).toEqual([[], []])
  await bob.close()

  // In the same tab: Alice logs out and Bob logs in. Nothing of hers is left behind.
  await alice.goto(`${server().url}/settings/connections`)
  await expect(alice.getByText("Alice's private gateway")).toBeVisible()
  await logoutFromSettings(alice)
  await alice.getByLabel("Handle", { exact: true }).fill("bob")
  await alice.getByLabel("Password", { exact: true }).fill("bob-password-1")
  await alice.getByRole("button", { name: "Log in" }).click()
  await alice.getByRole("link", { name: "Settings" }).click()
  await expect(alice.getByText("No connections yet")).toBeVisible()
  await expect(alice.locator("body")).not.toContainText("Alice's private gateway")
  await alice.close()
})

dispatcherConnectionTests()

const unoConnection = (name: string) =>
  asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.CreateConnection({
      kind: "unorouter",
      apiKey: "synthetic-gateway-0123",
      settings: {
        name,
        baseUrl: provider.baseUrl,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null
      }
    })
  )

test("UnoRouter aligns price limits and daily probes at the width of the form", async ({ page }, info) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const connection = await unoConnection("Synthetic UnoRouter")
  await page.goto(`${server().url}/settings/connections/${connection.id}?section=routing`)
  await page.getByText("Daily probe limits and prompt checks", { exact: true }).click()
  const fields = page.getByRole("group", { name: /UnoRouter routing & RouteGuard/ })
  const inputs = fields.locator('input:is([inputmode="decimal"], [inputmode="numeric"])')
  await expect(inputs).toHaveCount(8)
  for (const [width, columns] of [
    [1440, 4],
    [390, 2],
    [350, 1]
  ] as const) {
    await page.setViewportSize({ width, height: 900 })
    const boxes = await inputs.evaluateAll((elements) =>
      elements.map((el) => {
        const { x, y, right } = el.getBoundingClientRect()
        return { x, y, right }
      })
    )
    expect(new Set(boxes.map((box) => box.x)).size).toBe(columns)
    boxes.forEach((box, i) => {
      expect(box.y).toBe(boxes[i - (i % columns)]!.y)
      expect(box.x).toBe(boxes[i % columns]!.x)
      expect(box.right).toBeLessThanOrEqual(width)
    })
    if (process.env.SCREENSHOT_DIR) await fields.screenshot({ path: info.outputPath(`unorouter-${width}.png`) })
  }
})

test("UnoRouter keeps the access token form out of General and forgets cancelled edits", async ({ page }, info) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const connection = await unoConnection("Token test")
  await page.goto(`${server().url}/settings/connections/${connection.id}`)
  const add = page.getByRole("button", { name: "Add access token" })
  const manage = page.getByRole("button", { name: "Manage token" })
  const dialog = page.getByRole("dialog", { name: "UnoRouter access token" })
  const input = page.locator('input[name="accessToken"]')
  const help = page.getByText(/Generating a new token invalidates/)
  await expect(add).toBeVisible()
  await expect(input).toHaveCount(0)
  await expect(help).toHaveCount(0)
  await add.click()
  await expect(help).toBeVisible()
  await input.fill("synthetic-original-4567")
  await dialog.getByRole("button", { name: "Save token" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText("Access token saved (···4567)")).toBeVisible()
  await page.reload()
  await expect(manage).toBeVisible()
  await expect(input).toHaveCount(0)
  await expect(help).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Refresh balance" })).toBeVisible()
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath("saved.png"), fullPage: true })
  await manage.click()
  await expect(help).toBeHidden()
  await dialog.getByText("About access tokens").click()
  await expect(help).toBeVisible()
  await input.fill("synthetic-cancelled-6789")
  await page.keyboard.press("Escape")
  await expect(input).toHaveCount(0)
  await manage.click()
  await expect(input).toHaveValue("")
  await input.fill("synthetic-replacement-7890")
  await dialog.getByRole("button", { name: "Replace token" }).click()
  await expect(page.getByText("Access token saved (···7890)")).toBeVisible()
  await manage.click()
  await dialog.getByRole("button", { name: "Use same as API key" }).click()
  await expect(page.getByText("Access token saved (···0123)")).toBeVisible()
  await manage.click()
  await dialog.getByRole("button", { name: "Remove token" }).click()
  await expect(add).toBeVisible()
  await expect(input).toHaveCount(0)
})

test("UnoRouter supplier inspection has an aligned, separate tab that keeps its state", async ({ page }, info) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const connection = await unoConnection("Supplier test")
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.AddUserModel({
      connectionId: connection.id,
      key: "saved-model",
      overrides: { settings: { unorouter: { only: ["missing-group"] } } }
    })
  )
  await page.goto(`${server().url}/settings/connections/${connection.id}`)
  const suppliers = page.getByRole("tab", { name: "Suppliers" })
  const heading = page.getByRole("heading", { name: "Supplier health and pricing" })
  const input = page.getByLabel("Model ID", { exact: true })
  const inspect = page.getByRole("button", { name: "Inspect", exact: true })
  await expect(suppliers).toBeVisible()
  await expect(heading).toHaveCount(0)
  await suppliers.click()
  await expect(heading).toBeVisible()
  await expect(page).toHaveURL(/section=suppliers/)
  await page.reload()
  await expect(suppliers).toHaveAttribute("aria-selected", "true")
  await expect(input).toBeVisible()
  const summary = page.getByRole("button", { name: /saved-model/ })
  const issue = page.getByText(/No supplier group matches/)
  const groups = page.getByRole("columnheader", { name: "Supplier group" })
  await expect(issue).toBeVisible()
  await expect(summary).toHaveAttribute("aria-expanded", "false")
  await expect(summary).toContainText("Show groups")
  await expect(groups).toHaveCount(0)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    const field = (await input.boundingBox())!
    const button = (await inspect.boundingBox())!
    expect(button.y).toBe(field.y)
    expect(button.height).toBe(field.height)
    expect(button.x).toBeGreaterThan(field.x + field.width)
    expect(button.x + button.width).toBeLessThanOrEqual(width)
    const name = (await summary.getByText("saved-model").boundingBox())!
    const toggle = (await summary.getByText("Show groups").boundingBox())!
    const price = (await summary.getByText("$2 / $4").boundingBox())!
    expect(toggle.x).toBeGreaterThan(name.x + name.width)
    expect(toggle.x + toggle.width).toBeLessThanOrEqual(width)
    expect(price.x).toBe(name.x)
    expect(price.y).toBeGreaterThan(name.y)
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: info.outputPath(`suppliers-${width}.png`) })
  }
  await summary.getByText("saved-model").click()
  await expect(summary).toHaveAttribute("aria-expanded", "true")
  await expect(summary).toContainText("Hide groups")
  await expect(groups).toBeVisible()
  await summary.press("Enter")
  await expect(groups).toHaveCount(0)
  await expect(issue).toBeVisible()
  await input.fill("synthetic-model")
  await inspect.click()
  await expect(page.getByRole("button", { name: /synthetic-model/ })).toHaveAttribute("aria-expanded", "true")
  await expect(summary).toHaveAttribute("aria-expanded", "false")
  const issues = page.getByRole("button", { name: "With issues" })
  await issues.click()
  await page.getByRole("tab", { name: "General" }).click()
  await expect(heading).toBeHidden()
  await suppliers.click()
  await expect(issues).toHaveAttribute("aria-pressed", "true")
  await expect(page.getByRole("button", { name: /synthetic-model/ })).toHaveAttribute("aria-expanded", "true")
  await expect(summary).toHaveAttribute("aria-expanded", "false")
})

test("UnoRouter built-in blocks have independent, reversible exceptions", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const connection = await unoConnection("Built-in blocks")
  const key = "gemini-4-neon"
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.AddUserModel({
      connectionId: connection.id,
      key,
      overrides: { settings: { unorouter: { ignoreMode: "replace" } } }
    })
  )
  await page.goto(`${server().url}/settings/connections/${connection.id}?section=suppliers`)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByLabel("Model ID", { exact: true }).fill(key)
  await page.getByRole("button", { name: "Inspect", exact: true }).click()
  const row = page.getByRole("row").filter({ hasText: "zhen1" })
  await expect(row.getByRole("button", { name: "Unblock" })).toHaveCount(0)
  await row.getByRole("button", { name: /Excluded by Dreamspan/ }).click()
  const dialog = page.getByRole("dialog", { name: "Allow blocked supplier" })
  await expect(dialog).toContainText("other dishonest behavior")
  await dialog.getByRole("button", { name: "Allow supplier" }).click()
  await expect(row).toContainText("Model exception")
  await expect(row).toContainText("serving")
  await page.getByRole("button", { name: "Undo", exact: true }).click()
  await expect(row).toContainText("Dreamspan block")
  await page.setViewportSize({ width: 1366, height: 900 })
  await row.getByRole("button", { name: "Allow…" }).click()
  await dialog.getByText("All models on this connection").click()
  await dialog.getByRole("button", { name: "Allow supplier" }).click()
  await expect(row).toContainText("Connection exception")
  await page.getByRole("tab", { name: "Routing" }).click()
  await expect(page.getByPlaceholder(/a7-supplier-id/)).toHaveValue("")
  await page.getByRole("button", { name: /View list \(\d+\)/ }).click()
  await page.getByRole("button", { name: "Remove", exact: true }).click()
  await page.getByRole("button", { name: "Done", exact: true }).click()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("tab", { name: "Suppliers" }).click()
  await expect(row).toContainText("Dreamspan block")
  for (const enabled of [false, true]) {
    await page.getByRole("tab", { name: "Routing" }).click()
    await page.getByText("Use Dreamspan’s built-in blocklist", { exact: true }).click()
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await page.getByRole("tab", { name: "Suppliers" }).click()
    await expect(row).toContainText(enabled ? "Dreamspan block" : "Blocklist off")
  }
  await page.getByRole("tab", { name: "Models", exact: true }).click()
  await page.getByRole("button", { name: "Edit " + key }).click()
  const editor = page.getByRole("dialog", { name: "Edit " + key })
  await editor.getByText("Routing", { exact: true }).click()
  await editor.getByRole("row").filter({ hasText: "zhen1" }).getByRole("button", { name: "Pin", exact: true }).click()
  await dialog.getByRole("button", { name: "Allow and pin" }).click()
  await expect(editor.getByRole("button", { name: "Pinned", exact: true })).toBeVisible()
  await expect(editor.getByText("Model exception")).toBeVisible()
  await expect(editor.getByText("Saved.", { exact: true })).toBeVisible()
})
