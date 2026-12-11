import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import { chooseCustomServer, type FakeProvider, startProvider, chooseDefaultModelIfNone } from "./support/provider.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
let provider: FakeProvider
test.beforeAll(async () => {
  provider = await startProvider()
})
test.afterAll(async () => {
  await provider.stop()
})

test("save, rename, replace and delete a key, which never comes back out", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/keys`)
  await expect(page.getByText("No saved keys")).toBeVisible()

  await page.getByRole("button", { name: "Save a key" }).click()
  let dialog = page.getByRole("dialog")
  await dialog.getByLabel("Name", { exact: true }).fill("Shared gateway key")
  await dialog.getByLabel("Key", { exact: true }).fill("sk-shared-secret-9876")
  await dialog.getByRole("button", { name: "Save key" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText("Key ending in 9876")).toBeVisible()
  await expect(page.locator("body")).not.toContainText("sk-shared-secret")

  await page.getByRole("button", { name: "Rename" }).click()
  await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("Gateway key")
  await page.getByRole("dialog").getByRole("button", { name: "Rename" }).click()
  await expect(page.getByText("Gateway key", { exact: true })).toBeVisible()

  // A connection can reuse the saved key without declaring or re-typing origins.
  await page.goto(`${server().url}/settings/connections/new`)
  await chooseCustomServer(page)
  await page.getByLabel("Name", { exact: true }).fill("Uses the saved key")
  await page.getByLabel("Base URL", { exact: true }).fill(provider.baseUrl)
  await page.getByRole("button", { name: "Use a saved key instead" }).click()
  await chooseDefaultModelIfNone(page)
  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByText("saved as “Gateway key”")).toBeVisible()
  await page.getByRole("button", { name: "Test", exact: true }).click()
  await expect(page.getByText("It works")).toBeVisible()
  expect(provider.keys).toContain("sk-shared-secret-9876")

  await page.goto(`${server().url}/settings/keys`)
  await page.getByRole("button", { name: "Replace key" }).click()
  dialog = page.getByRole("dialog")
  await dialog.getByLabel("New key", { exact: true }).fill("sk-replaced-secret-5555")
  await dialog.getByRole("button", { name: "Replace key" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText("Key ending in 5555")).toBeVisible()

  const stored = await asUser(server(), ADMIN.handle, ADMIN.password, (api) => api.ListCredentials())
  expect(JSON.stringify(stored)).not.toContain("secret")

  await page.getByRole("button", { name: "Delete" }).click()
  await expect(page.getByRole("alertdialog")).toContainText("1 connection uses it")
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete key" }).click()
  await expect(page.getByText("No saved keys")).toBeVisible()
  const connections = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.ListConnections().pipe(Effect.map((list) => list.map((connection) => connection.hasKey)))
  )
  expect(connections).toEqual([false])
})

test("replacing a key updates every connection using it immediately", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/connections/new`)
  await chooseCustomServer(page)
  await page.getByLabel("Name", { exact: true }).fill("Rotated")
  await page.getByLabel("Base URL", { exact: true }).fill(provider.baseUrl)
  await page.getByLabel("API key", { exact: true }).fill("sk-rotated-key-0001")
  await chooseDefaultModelIfNone(page)
  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByRole("heading", { name: "Rotated", level: 1 })).toBeVisible()
  const connectionUrl = page.url()

  await page.goto(`${server().url}/settings/keys`)
  await page.getByRole("button", { name: "Replace key" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByLabel("New key", { exact: true }).fill("sk-rotated-key-0002")
  await dialog.getByRole("button", { name: "Replace key" }).click()
  await expect(dialog).toBeHidden()

  await page.goto(connectionUrl)
  await expect(page.getByText("Key ending in 0002")).toBeVisible()
  await page.getByRole("button", { name: "Test", exact: true }).click()
  await expect(page.getByText("It works")).toBeVisible()
  expect(provider.keys).toContain("sk-rotated-key-0002")
})
