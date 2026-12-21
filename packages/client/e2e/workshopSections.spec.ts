// The workshop preset's editable sections and a story preset's tool guidance
// (spec/WORKSHOP-PARITY.md D): starting one, adding the sections to an older preset, and editing.
import { expect, test } from "@playwright/test"
import type { PresetDoc } from "@dreamspan/shared/docs/preset.ts"
import { TOOL_GUIDANCE_PROMPT } from "@dreamspan/shared/agentInstructions.ts"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { saveRevision } from "./support/saveRevision.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
let cookie: string
const admin = <A>(use: Parameters<typeof withCookie<A>>[2]) => withCookie(server(), cookie, use)
const SECTIONS = ["workshopPurpose", "workshopAutonomy", "workshopTools", "workshopDelegation", "workshopCommunication"]

test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
})
test.beforeEach(async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
})

const docOf = (refId: string) =>
  admin((api) => Effect.map(api.OpenEditor({ refId: refId as never }), (s) => s.doc as unknown as PresetDoc))

const olderPreset = (replaced: boolean) => {
  const prompt = (identifier: string, content = "", marker = false) => ({
    identifier,
    name: identifier,
    role: "system",
    content,
    marker,
    system_prompt: marker || identifier === "main" || identifier === "workshopTurn"
  })
  const prompts = [
    prompt("main", "You help with the app."),
    prompt("charDefinitions", "", true),
    prompt("workspaceInstructions", "Keep cards short."),
    prompt("chatHistory", "", true),
    ...(replaced ? [prompt("workshopTurn", "My own instructions.")] : [])
  ]
  const order = prompts.map(({ identifier }) => ({ identifier, enabled: identifier !== "workshopTurn" }))
  return { temperature: 1, prompts, prompt_order: [{ character_id: 100001, order }] }
}

const upload = async (label: string, data: unknown) => {
  const response = await fetch(`${server().url}/library/import?name=${encodeURIComponent(label)}.json`, {
    method: "POST",
    headers: { origin: server().url, cookie, "content-type": "application/octet-stream" },
    body: JSON.stringify(data)
  })
  expect(response.status).toBe(200)
  const rows = await admin((api) => api.ListLibrary({ kind: "preset" }))
  return rows.find((r) => r.label === label)!.id
}

for (const width of [390, 1440, 2560])
  test(`a new preset can start as the Workshop one, and an older one gets its sections, at ${width}`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
    await page.goto(`${server().url}/library`)
    await page.getByRole("tab", { name: /^Presets/ }).click()
    await page.getByRole("button", { name: "New prompt preset", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "New prompt preset", exact: true })
    await dialog.getByRole("textbox", { name: "Name" }).fill(`Workshop ${width}`)
    await dialog.getByRole("button", { name: "Workshop", exact: true }).click()
    await expectLayout(page, info, `new-workshop-preset-${width}`, { scope: '[role="dialog"]' })
    await dialog.getByRole("button", { name: "Create", exact: true }).click()
    for (const id of [...SECTIONS.slice(1), "workspaceInstructions", "workshopFacts"])
      await expect(page.locator(`[data-prompt="${id}"]`)).toBeVisible()
    await expect(page.locator('[data-prompt="workshopFacts"]').getByRole("textbox")).toHaveCount(0)
    await expect(page.locator("[data-workshop-sections]")).toContainText("Restore inherited defaults")
    await page.locator('[data-prompt="workshopTools"]').scrollIntoViewIfNeeded()
    await expectLayout(page, info, `workshop-sections-${width}`, { scope: '[data-prompt="workshopTools"]' })
    await expectLayout(page, info, `workshop-facts-${width}`, { scope: '[data-prompt="workshopFacts"]' })

    // An older workshop preset, from before the sections; one of them with its own instructions.
    const replaced = width === 1440
    const older = await upload(`Older ${width}`, olderPreset(replaced))
    await page.goto(`${server().url}/library/${older}`)
    const row = page.locator("[data-workshop-sections]")
    await row.scrollIntoViewIfNeeded()
    await expect(row).toContainText(
      replaced
        ? "The Workshop turn prompt replaces the default instructions."
        : "This preset inherits the default Workshop instructions."
    )
    if (!replaced) {
      await expect(row.locator("summary")).toHaveCount(5)
      await row.getByText("Delegation", { exact: true }).click()
      await expect(row.getByText(/When you can start subagents/)).toBeVisible()
      expect((await docOf(older)).prompts.some((p) => p.dreamspan_workshop)).toBe(false)
    }
    await expectLayout(page, info, `workshop-sections-missing-${width}`, { scope: "[data-workshop-sections]" })
    await row.getByRole("button", { name: "Customize instructions" }).click()
    await expect(row).toContainText("Restore inherited defaults")
    await saveRevision(page)
    const added = await docOf(older)
    expect(added.order.slice(0, 9)).toEqual([
      { identifier: "main", enabled: true },
      { identifier: "charDefinitions", enabled: true },
      { identifier: "workspaceInstructions", enabled: true },
      ...SECTIONS.map((identifier) => ({ identifier, enabled: !replaced })),
      { identifier: "workshopFacts", enabled: true }
    ])
    expect(added.prompts.some((p) => p.content === "My own instructions.")).toBe(replaced)
    await page.reload()
    await row.getByRole("button", { name: "Restore inherited defaults" }).click()
    const confirm = page.getByRole("alertdialog")
    if (replaced) await expect(confirm).toContainText("Workshop turn override")
    await confirm.getByRole("button", { name: "Cancel" }).click()
    await expect(page.locator('[data-prompt="workshopPurpose"]')).toBeVisible()
    await row.getByRole("button", { name: "Restore inherited defaults" }).click()
    await confirm.getByRole("button", { name: "Restore defaults" }).click()
    await expect(row.locator("summary")).toHaveCount(5)
    await saveRevision(page)
    const restored = await docOf(older)
    expect(restored.prompts.some((p) => p.dreamspan_workshop || p.identifier === "workshopTurn")).toBe(false)
    expect(restored.order.some((e) => [...SECTIONS, "workshopFacts"].includes(e.identifier))).toBe(false)
    expect(restored.prompts.find((p) => p.identifier === "main")?.content).toBe("You help with the app.")
    expect(restored.prompts.find((p) => p.identifier === "workspaceInstructions")?.content).toBe("Keep cards short.")
  })

test("a story preset's tool guidance starts from the default and is kept", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const refId = await admin((api) => Effect.map(api.CreatePreset({ label: "Guided" }), (ref) => ref.id))
  await page.goto(`${server().url}/library/${refId}`)
  await page.getByRole("tab", { name: "Replies" }).click()
  await page
    .getByRole("button", { name: /Tool guidance/ })
    .first()
    .click()
  const section = page.locator("[data-tool-guidance]")
  await expect(section).toContainText("The default is sent")
  await expect(section.getByRole("textbox")).toHaveCount(0)
  await expectLayout(page, info, "tool-guidance-default", { scope: "[data-tool-guidance]" })
  await section.getByRole("button", { name: "Edit the default" }).click()
  const box = section.getByRole("textbox")
  await expect(box).toContainText("Before writing, you may use your tools when helpful.")
  await expectLayout(page, info, "tool-guidance-own", { scope: "[data-tool-guidance]" })
  await box.fill("Check the notes first.")
  await saveRevision(page)
  const doc = await docOf(refId)
  expect(doc.utility_prompts[TOOL_GUIDANCE_PROMPT.field]).toBe("Check the notes first.")
})

test("a legacy system override has no switch and can be deleted from the oldest preset", async ({ page }) => {
  const old = olderPreset(true)
  const ref = await upload("Legacy override", {
    ...old,
    prompts: old.prompts.filter((p) => p.identifier !== "workspaceInstructions")
  })
  await page.goto(`${server().url}/library/${ref}`)
  const override = page.locator('[data-prompt="workshopTurn"]')
  await expect(override).toContainText("Always sent in workshops when filled")
  await expect(override.getByRole("switch")).toHaveCount(0)
  await expect(page.locator('[data-outline-item="workshopTurn"]').getByRole("switch")).toHaveCount(0)
  await override.getByRole("button", { name: "Actions for workshopTurn" }).click()
  await page.getByRole("menuitem", { name: "Delete the prompt", exact: true }).click()
  await saveRevision(page)
  expect((await docOf(ref)).prompts.some((p) => p.identifier === "workshopTurn")).toBe(false)
  await page.reload()
  await page.locator("[data-workshop-sections]").getByRole("button", { name: "Customize instructions" }).click()
  await saveRevision(page)
  const added = await docOf(ref)
  for (const id of SECTIONS) expect(added.order.find((e) => e.identifier === id)?.enabled).toBe(true)
})
