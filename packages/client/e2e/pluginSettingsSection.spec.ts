// A plugin's own Settings card on its Settings → Plugins page (client:settingsSections), with
// synthetic plugins: its keys, revision conflicts, the page link, a broken card, and turning off.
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
    name: id === "tuned" ? "Tuned greetings" : id,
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
const tuned = {
  "dreamspan-plugin.json": manifest("tuned", true, [
    "worker:settingsRegistry",
    "client:settingsSections",
    "client:routes"
  ]),
  "worker.ts": `import { Effect, Schema, type Activate } from "@dreamspan/plugin-api/worker"
export const activate: Activate = host => Effect.gen(function* () {
  yield* host.registries.settingsRegistry!.register({ id: "tuned/greeting", scope: "user", schema: Schema.String })
  yield* host.registries.settingsRegistry!.register({ id: "tuned/tone", scope: "app", schema: Schema.Literals(["calm", "bold"]) })
})`,
  "client.tsx": `import { ui, useState, type Activate, type SettingsSectionContext } from "@dreamspan/plugin-api/client"
function Section({ settings }: SettingsSectionContext) {
  const saved = settings.get("tuned/greeting")
  const tone = settings.get("tuned/tone")
  const [text, setText] = useState<string | null>(null)
  const [status, setStatus] = useState("")
  const value = text ?? (typeof saved?.value === "string" ? saved.value : "")
  return <>
    <ui.Field label="Greeting" description="Shown when a chat opens.">
      <ui.Input value={value} onChange={(event) => { setText(event.currentTarget.value); setStatus("") }} />
    </ui.Field>
    <ui.Field label="Tone">
      <ui.Select items={[{ value: "calm", label: "Calm" }, { value: "bold", label: "Bold" }]} value={tone?.value === "bold" ? "bold" : "calm"} disabled={!tone?.writable} onValueChange={(next) => void settings.set("tuned/tone", next)} />
    </ui.Field>
    <ui.Actions>
      <ui.Button hint="Saves the greeting for your account" disabled={settings.pending} onClick={async () => {
        const result = await settings.set("tuned/greeting", value)
        setText(null)
        setStatus(result.ok ? "Saved" : result.reason === "changed" ? "Changed elsewhere" : "Not saved")
      }}>Save</ui.Button>
      {status && <span role="status">{status}</span>}
    </ui.Actions>
  </>
}
export const activate: Activate = host => {
  host.registries.routes!.register({ id: "tuned.page", path: "/extensions/tuned", component: () => <p>Tuned page</p> })
  host.registries.settingsSections!.register({ id: host.id, page: "/extensions/tuned", component: Section })
}`
}
const broken = {
  "dreamspan-plugin.json": manifest("broken-card", false, ["client:settingsSections"]),
  "client.tsx": `import type { Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = host => {
  host.registries.settingsSections!.register({ id: host.id, component: () => { throw new Error("synthetic") } })
}`
}
const details = (id: string, search = "") => `${server().url}/settings/plugins/instance~${id}${search}`
const card = (page: Page) => page.locator("[data-plugin-settings]")
const shot = async (page: Page, info: TestInfo, name: string) => {
  await expectLayout(page, info, name)
  const dir = process.env.SCREENSHOT_DIR
  const path = dir ? join(dir, `plugin-settings-${name}.png`) : info.outputPath(`${name}.png`)
  if (dir) await mkdir(dir, { recursive: true })
  await page.screenshot({ path, fullPage: true, animations: "disabled" })
}

test.describe.configure({ mode: "serial" })
test.setTimeout(240_000)
test.beforeAll(async () => {
  for (const [id, files] of [
    ["tuned", tuned],
    ["broken-card", broken]
  ] as const) {
    const commit = await admin((api) => api.CreatePlugin({ scope: "instance", id, files }))
    expect(await admin((api) => api.EnablePlugin({ scope: "instance", id, commit, consent: true }))).toMatchObject({
      ok: true
    })
  }
})

test("a plugin's own Settings card saves its keys, reports a conflict and links its page", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.setViewportSize({ width: 1250, height: 1000 })
  await page.goto(details("tuned"))
  await expect(card(page).getByRole("heading", { name: "Settings", exact: true })).toBeVisible()
  // Above the management details.
  const cardTop = (await card(page).boundingBox())!.y
  const pluginTop = (await page.getByRole("heading", { name: "Plugin", exact: true }).boundingBox())!.y
  expect(cardTop).toBeLessThan(pluginTop)
  const greeting = card(page).getByLabel("Greeting", { exact: true })
  await greeting.fill("Hello there")
  await card(page).getByRole("button", { name: "Save", exact: true }).click()
  await expect(card(page).getByRole("status")).toHaveText("Saved")
  await page.reload()
  await expect(card(page).getByLabel("Greeting", { exact: true })).toHaveValue("Hello there")
  const stored = (await admin((api) => api.GetPluginSettings({ scope: "instance", id: "tuned" }))).find(
    (s) => s.key === "tuned/greeting"
  )!
  expect(stored).toMatchObject({ value: "Hello there", revision: 1 })
  // Another tab saves first: this card's save is refused and shows the newer value.
  await admin((api) =>
    api.SetPluginSetting({
      scope: "instance",
      id: "tuned",
      key: "tuned/greeting",
      value: "Elsewhere",
      expectedRevision: 1
    })
  )
  await card(page).getByLabel("Greeting", { exact: true }).fill("Mine")
  await card(page).getByRole("button", { name: "Save", exact: true }).click()
  await expect(card(page).getByRole("status")).toHaveText("Changed elsewhere")
  await expect(card(page).getByLabel("Greeting", { exact: true })).toHaveValue("Elsewhere")
  await card(page).getByRole("link", { name: "Open page", exact: true }).click()
  await expect(page).toHaveURL(/\/extensions\/tuned$/)
  await expect(page.getByText("Tuned page", { exact: true })).toBeVisible()
})

for (const width of [1250, 1920, 2560])
  for (const theme of ["light", "dark"] as const)
    test(`layout ${width} ${theme}`, async ({ page }, info) => {
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      await page.setViewportSize({ width, height: 1100 })
      await page.emulateMedia({ colorScheme: theme })
      await page.goto(details("tuned"))
      await expect(card(page).getByLabel("Greeting", { exact: true })).toBeVisible()
      await shot(page, info, `${width}-${theme}`)
    })

// A private plugin has no server code: its manifest declares the setting, saved for this account.
const keepsake = {
  "dreamspan-plugin.json": JSON.stringify({
    ...JSON.parse(manifest("keepsake", false, ["client:settingsSections"])),
    settings: [{ key: "note", label: "Note", type: "string", maxLength: 40, default: "Nothing yet" }]
  }),
  "client.tsx": `import { ui, useState, type Activate, type SettingsSectionContext } from "@dreamspan/plugin-api/client"
function Section({ settings }: SettingsSectionContext) {
  const saved = settings.get("note")
  const [text, setText] = useState<string | null>(null)
  const [status, setStatus] = useState("")
  const value = text ?? (typeof saved?.value === "string" ? saved.value : "")
  return <>
    <ui.Field label={saved?.label ?? "Note"}>
      <ui.Input value={value} onChange={(event) => { setText(event.currentTarget.value); setStatus("") }} />
    </ui.Field>
    <ui.Actions>
      <ui.Button hint="Saves the note for your account" disabled={!saved || settings.pending} onClick={async () => {
        const result = await settings.set("note", value)
        setText(null)
        setStatus(result.ok ? "Saved" : "Not saved")
      }}>Save</ui.Button>
      {status && <span role="status">{status}</span>}
    </ui.Actions>
  </>
}
export const activate: Activate = host => { host.registries.settingsSections!.register({ id: host.id, component: Section }) }`
}
test("a private plugin saves a declared setting and still has it after a reload", async ({ page }) => {
  const commit = await admin((api) => api.CreatePlugin({ scope: "user", id: "keepsake", files: keepsake }))
  expect(
    await admin((api) => api.EnablePlugin({ scope: "user", id: "keepsake", commit, consent: true }))
  ).toMatchObject({ ok: true })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.setViewportSize({ width: 1250, height: 1000 })
  await page.goto(`${server().url}/settings/plugins/user~keepsake`)
  const note = card(page).getByLabel("Note", { exact: true })
  await expect(note).toHaveValue("Nothing yet")
  await note.fill("Remember the lighthouse")
  await card(page).getByRole("button", { name: "Save", exact: true }).click()
  await expect(card(page).getByRole("status")).toHaveText("Saved")
  await page.reload()
  await expect(card(page).getByLabel("Note", { exact: true })).toHaveValue("Remember the lighthouse")
  // Its saved value is listed with its size among the plugin's stored data.
  await expect(page.getByText(/^Setting note · /)).toBeVisible()
  expect(await admin((api) => api.GetPluginSettings({ scope: "user", id: "keepsake" }))).toMatchObject([
    { key: "note", value: "Remember the lighthouse", revision: 1 }
  ])
})

test("a broken card hides alone, and a plugin off or opened without plugins shows none", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.setViewportSize({ width: 1250, height: 1000 })
  await page.goto(details("broken-card"))
  await expect(page.getByRole("heading", { name: "Versions", exact: true })).toBeVisible()
  await expect(page.getByText("broken-card had a problem. One part is hidden.", { exact: true })).toBeVisible()
  await expect(card(page)).toHaveCount(0)

  await page.goto(details("tuned", "?plugins=off"))
  await expect(page.getByRole("heading", { name: "Versions", exact: true })).toBeVisible()
  await expect(card(page)).toHaveCount(0)

  await page.goto(details("tuned"))
  await expect(card(page)).toBeVisible()
  await page.getByRole("button", { name: "Turn off", exact: true }).click()
  await expect(page.getByText("Every account · Off", { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(card(page)).toHaveCount(0)
})

// A version whose settings declaration is malformed lists with the reason and can't be turned on.
const misdeclared = (settings: unknown) => ({
  "dreamspan-plugin.json": JSON.stringify({
    ...JSON.parse(manifest("misdeclared", false, ["client:settingsSections"])),
    settings
  }),
  "client.tsx": `import type { Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = () => {}`
})
const badReason = /^The setting key "Greeting" isn't allowed\. A key starts with a lowercase letter/
const malformedPage = async (page: Page, width: number, theme: "light" | "dark") => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.setViewportSize({ width, height: 1100 })
  await page.emulateMedia({ colorScheme: theme })
  await page.goto(details("misdeclared"))
  const row = page.getByRole("listitem").filter({ hasText: "A version with a bad setting" })
  await expect(row.getByText(/^Can't be turned on\. The setting key "Greeting" isn't allowed\./)).toBeVisible()
  await expect(row.getByRole("button", { name: "Turn on", exact: true })).toBeDisabled()
  return row
}
test.describe("a malformed settings declaration", () => {
  test.beforeAll(async () => {
    const good = [{ key: "greeting", label: "Greeting", type: "boolean", default: true }]
    await admin((api) => api.CreatePlugin({ scope: "instance", id: "misdeclared", files: misdeclared(good) }))
    const bad = [{ key: "Greeting", label: "Greeting", type: "boolean", default: true }]
    const commit = await admin((api) =>
      api.CommitPlugin({
        scope: "instance",
        id: "misdeclared",
        files: misdeclared(bad),
        message: "A version with a bad setting"
      })
    )
    const report = await admin((api) => api.CheckPlugin({ scope: "instance", id: "misdeclared", commit }))
    expect(report).toMatchObject({ ok: false, step: "manifest" })
    expect(report.detail).toMatch(badReason)
  })

  test("its version shows why it can't be turned on, and Checks shows the detail", async ({ page }) => {
    const row = await malformedPage(page, 1250, "light")
    // The earlier, well-formed version can still be turned on.
    await expect(
      page
        .getByRole("listitem")
        .filter({ hasNotText: "A version with a bad setting" })
        .filter({ has: page.getByRole("button", { name: "Turn on", exact: true }) })
        .getByRole("button", { name: "Turn on", exact: true })
    ).toBeEnabled()
    await expect(row.getByText("Can't be turned on.", { exact: false })).toHaveCount(1)
    const checks = page.locator("section, div").filter({
      has: page.getByRole("heading", { name: "Checks", exact: true })
    })
    await expect(checks.getByText("Checks failed", { exact: true }).first()).toBeVisible()
    await expect(checks.getByText(badReason).first()).toBeVisible()
  })

  for (const width of [1250, 1920, 2560])
    for (const theme of ["light", "dark"] as const)
      test(`layout ${width} ${theme}`, async ({ page }, info) => {
        await malformedPage(page, width, theme)
        await expect(page.getByText("Checks failed", { exact: true })).toBeVisible()
        await shot(page, info, `malformed-${width}-${theme}`)
      })
})
