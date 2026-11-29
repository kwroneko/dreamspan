// A plugin's own pages in the Settings sidebar (client:settingsPages), with synthetic plugins:
// their groups and URLs, saving a key, a broken page, opening without plugins, turning off.
import { expect, test, type Page, type TestInfo } from "@playwright/test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { expectLayout } from "./support/layoutAudit.ts"

const server = serverPerFile(withAdmin)
let cookie: Promise<string> | undefined
const admin = async <A>(use: Parameters<typeof withCookie<A>>[2]) =>
  withCookie(server(), await (cookie ??= loginCookie(server(), ADMIN.handle, ADMIN.password)), use)

const manifest = (id: string, worker: boolean, surfaces: ReadonlyArray<string>) =>
  JSON.stringify({
    id,
    name: id === "forecast" ? "Forecast" : id,
    api: 1,
    server: null,
    worker: worker ? "worker.ts" : null,
    client: "client.tsx",
    surfaces,
    overrides: [],
    replaces: [],
    network: false,
    base: null
  })
const forecast = {
  "dreamspan-plugin.json": manifest("forecast", true, ["worker:settingsRegistry", "client:settingsPages"]),
  "worker.ts": `import { Effect, Schema, type Activate } from "@dreamspan/plugin-api/worker"
export const activate: Activate = host => Effect.gen(function* () {
  yield* host.registries.settingsRegistry!.register({ id: "forecast/place", scope: "user", schema: Schema.String })
})`,
  "client.tsx": `import { ui, Switch, useState, type Activate, type SettingsSectionContext } from "@dreamspan/plugin-api/client"
function Place({ settings }: SettingsSectionContext) {
  const saved = settings.get("forecast/place")
  const [text, setText] = useState<string | null>(null)
  const [status, setStatus] = useState("")
  const value = text ?? (typeof saved?.value === "string" ? saved.value : "")
  return <>
    <ui.Field label="Place" description="Where the forecast in your chats is for.">
      <ui.Input value={value} onChange={(event) => { setText(event.currentTarget.value); setStatus("") }} />
    </ui.Field>
    <ui.Actions>
      <ui.Button hint="Saves the place for your account" disabled={settings.pending} onClick={async () => {
        const result = await settings.set("forecast/place", value)
        setText(null)
        setStatus(result.ok ? "Saved" : "Not saved")
      }}>Save</ui.Button>
      {status && <span role="status">{status}</span>}
    </ui.Actions>
  </>
}
function Units() {
  const [metric, setMetric] = useState(true)
  return <Switch checked={metric} onCheckedChange={setMetric} about="Temperatures in Celsius, distances in kilometres.">Metric units</Switch>
}
export const activate: Activate = host => {
  host.registries.settingsPages!.register({ id: "place", label: "Forecast", description: "Where the forecast in your chats is for.", group: "chatting", component: Place })
  host.registries.settingsPages!.register({ id: "units", label: "Forecast units", description: "How the forecast shows temperatures and distances.", component: Units })
}`
}
const broken = {
  "dreamspan-plugin.json": manifest("broken-page", false, ["client:settingsPages"]),
  "client.tsx": `import type { Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = host => {
  host.registries.settingsPages!.register({ id: "main", label: "Broken page", description: "Fails as it opens.", component: () => { throw new Error("synthetic") } })
}`
}
const url = (path: string) => `${server().url}${path}`
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Settings" })
const group = (page: Page, name: string) => sidebar(page).getByRole("region", { name, exact: true })
const shot = async (page: Page, info: TestInfo, name: string) => {
  // The app-wide plugin status read, so the shot is of the settled page.
  await expect(page.getByText("Reading plugin status…")).toHaveCount(0)
  await expectLayout(page, info, name)
  const dir = process.env.SCREENSHOT_DIR
  const path = dir ? join(dir, `plugin-settings-page-${name}.png`) : info.outputPath(`${name}.png`)
  if (dir) await mkdir(dir, { recursive: true })
  await page.screenshot({ path, fullPage: true, animations: "disabled" })
}
const sync = (page: Page) =>
  page.evaluate(async () => {
    const url = "/plugin-host.mjs"
    const host = (await import(/* @vite-ignore */ url)) as { syncClientPlugins: () => Promise<void> }
    await host.syncClientPlugins()
  })
const notFound = async (page: Page) => {
  await expect(page.getByRole("heading", { name: "Nothing here", exact: true })).toBeVisible()
  await expect(sidebar(page)).toHaveCount(0)
}

test.describe.configure({ mode: "serial" })
test.setTimeout(240_000)
const commits = new Map<string, string>()
test.beforeAll(async () => {
  for (const [id, files] of [
    ["forecast", forecast],
    ["broken-page", broken]
  ] as const) {
    const commit = await admin((api) => api.CreatePlugin({ scope: "instance", id, files }))
    commits.set(id, commit)
    expect(await admin((api) => api.EnablePlugin({ scope: "instance", id, commit, consent: true }))).toMatchObject({
      ok: true
    })
  }
})

test("a plugin's pages sit in the Settings sidebar at their own URLs and save its keys", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.setViewportSize({ width: 1250, height: 1000 })
  await page.goto(url("/settings/chats"))
  // The named group, and Plugins for a page that names none.
  await expect(group(page, "Chatting").getByRole("link", { name: "Forecast", exact: true })).toBeVisible()
  await expect(group(page, "Plugins").getByRole("link", { name: "Forecast units", exact: true })).toBeVisible()
  await group(page, "Chatting").getByRole("link", { name: "Forecast", exact: true }).click()
  await expect(page).toHaveURL(/\/settings\/forecast~place$/)
  await expect(page.getByRole("heading", { name: "Forecast", exact: true, level: 1 })).toBeVisible()
  await expect(page).toHaveTitle(/^Forecast · /)
  const field = page.getByLabel("Place", { exact: true })
  await field.fill("Lisbon")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible()
  await page.reload()
  await expect(page.getByLabel("Place", { exact: true })).toHaveValue("Lisbon")
  const stored = (await admin((api) => api.GetPluginSettings({ scope: "instance", id: "forecast" }))).find(
    (s) => s.key === "forecast/place"
  )!
  expect(stored).toMatchObject({ value: "Lisbon", revision: 1 })
  // An unknown settings URL and a page no plugin added show the same not-found page.
  await page.goto(url("/settings/forecast~nothing"))
  await notFound(page)
  await page.goto(url("/settings/nothing"))
  await notFound(page)
})

for (const width of [1250, 1920, 2560])
  for (const theme of ["light", "dark"] as const)
    test(`layout ${width} ${theme}`, async ({ page }, info) => {
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      await page.setViewportSize({ width, height: 1100 })
      await page.emulateMedia({ colorScheme: theme })
      await page.goto(url("/settings/forecast~place"))
      await expect(page.getByLabel("Place", { exact: true })).toBeVisible()
      await shot(page, info, `place-${width}-${theme}`)
      await page.goto(url("/settings/forecast~units"))
      await expect(page.getByRole("switch", { name: "Metric units" })).toBeVisible()
      await shot(page, info, `units-${width}-${theme}`)
    })

test("a broken page leaves the sidebar, and a plugin off or opened without plugins has none", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.setViewportSize({ width: 1250, height: 1000 })
  await page.goto(url("/settings/chats"))
  await expect(group(page, "Plugins").getByRole("link", { name: "Broken page", exact: true })).toBeVisible()
  await group(page, "Plugins").getByRole("link", { name: "Broken page", exact: true }).click()
  await expect(page.getByText("broken-page had a problem. One part is hidden.", { exact: true }).first()).toBeVisible()
  await notFound(page)
  await page.goto(url("/settings/chats"))
  await expect(group(page, "Plugins").getByRole("link", { name: "Forecast units", exact: true })).toBeVisible()

  await page.goto(url("/settings/chats?plugins=off"))
  await expect(group(page, "Chatting").getByRole("link", { name: "Chats", exact: true })).toBeVisible()
  await expect(sidebar(page).getByRole("link", { name: "Forecast", exact: true })).toHaveCount(0)
  await page.goto(url("/settings/forecast~place?plugins=off"))
  await notFound(page)

  // Turned off in this tab: its links go at once, and its URLs are unknown pages.
  await page.goto(url("/settings/plugins/instance~forecast"))
  await page.getByRole("button", { name: "Turn off", exact: true }).click()
  await expect(page.getByText("Every account · Off", { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(sidebar(page).getByRole("link", { name: "Forecast", exact: true })).toHaveCount(0)
  await expect(sidebar(page).getByRole("link", { name: "Forecast units", exact: true })).toHaveCount(0)
  await page.goto(url("/settings/forecast~place"))
  await notFound(page)

  // Turned on and off again while its page is open: it appears on the next visit and goes in place.
  const commit = commits.get("forecast")!
  await admin((api) => api.EnablePlugin({ scope: "instance", id: "forecast", commit, consent: true }))
  await page.goto(url("/settings/forecast~place"))
  await expect(page.getByLabel("Place", { exact: true })).toHaveValue("Lisbon")
  await admin((api) => api.DisablePlugin({ scope: "instance", id: "forecast" }))
  await sync(page)
  await notFound(page)
})
