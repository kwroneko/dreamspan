// Workshop subagent models in the shared model picker's Subagents tab and Settings → Assistant
// tools (spec/SUBAGENTS.md SA2, SA3): shown as a tab inside the Model picker in pending and saved
// workshops whenever the `subagents` capability isn't Off (no separate composer chip); a
// multiselect whose changes go to the account while unlocked and to the chat once locked; warns
// when empty; its footer opens the settings page, where a model's name and limits are saved.
// Layout audit on the popover and the page at 1440 and 390, light and dark. Synthetic data and a
// loopback provider only; nothing is generated.
import { expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser, type Client } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { startSubagentProvider } from "./support/subagentProvider.ts"

const server = serverPerFile(withAdmin)
let provider: Awaited<ReturnType<typeof startSubagentProvider>>
let extra = ""
/** A model that reasons, but not at the two highest levels. */
let thinker = ""
const admin = <A>(use: (client: Client) => Effect.Effect<A, unknown>) =>
  asUser(server(), ADMIN.handle, ADMIN.password, use)

test.beforeAll(async () => {
  provider = await startSubagentProvider()
  extra = await admin((api) =>
    Effect.gen(function* () {
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Synthetic subagents",
          baseUrl: provider.baseUrl,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        }
      })
      const model = yield* api.AddUserModel({ connectionId: connection.id, key: "workshop-small", overrides: {} })
      // Marked non-reasoning: a model whose reasoning nobody reports is assumed to reason.
      const other = yield* api.AddUserModel({
        connectionId: connection.id,
        key: "lookup-tiny",
        overrides: { reasoning: false }
      })
      const thinking = yield* api.AddUserModel({
        connectionId: connection.id,
        key: "think-mini",
        overrides: { reasoning: true, thinkingLevels: { xhigh: null, max: null } }
      })
      thinker = `${connection.id} ${thinking.id}`
      yield* api.SetGenerationDefaults({
        defaults: { model: { connection: connection.id, model: model.id }, preset: null }
      })
      return `${connection.id} ${other.id}`
    })
  )
})
test.afterAll(async () => {
  await provider.stop()
})

// One account's settings: the cases run one after another, each from the defaults.
test.describe.configure({ mode: "serial" })
const reset = () =>
  admin((api) =>
    api.ChangeSubagentSettings({
      picks: ["same"],
      rows: {
        same: { alias: "same", note: "The model you're running on." },
        [extra]: { alias: "lookup-tiny", note: "" },
        [thinker]: { alias: "think-mini", note: "" }
      },
      limits: null
    })
  )
const modelChip = (page: Page) => page.getByRole("button", { name: /^Model: / })
const subagentsTab = (page: Page) =>
  page.getByRole("group", { name: "Model slots" }).getByRole("button", { name: /^Subagents/ })

const open = async (page: Page, width: number, scheme: "light" | "dark") => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
}

for (const width of [1440, 390])
  for (const scheme of [width === 390 ? "dark" : "light"] as const)
    test(`workshop subagent models tab in the model picker and its settings at ${width}, ${scheme}`, async ({
      page
    }, info) => {
      test.setTimeout(120_000)
      await reset()
      await open(page, width, scheme)

      // A workshop not made yet: no separate Subagent models chip; Subagents lives in the Model picker.
      await page.goto(`${server().url}/new/workshop`)
      await expect(modelChip(page)).toBeVisible({ timeout: 30_000 })
      await expect(page.getByRole("button", { name: /^Subagent models: / })).toHaveCount(0)
      await modelChip(page).click()
      await expect(subagentsTab(page)).toBeVisible()
      await subagentsTab(page).click()
      await expect(page.locator("[data-subagent-model-picker]")).toBeVisible()
      await expect(page.getByRole("checkbox", { name: "Same as this chat's model" })).toBeChecked()

      // A saved workshop.
      const workshop = await admin((api) => api.CreateWorkshop({ title: `Subagent models ${width} ${scheme}` }))
      await page.goto(`${server().url}/chats/${workshop.id}`)
      await expect(page.getByTestId("composer")).toBeVisible()
      await expect(page.getByRole("button", { name: /^Subagent models: / })).toHaveCount(0)
      await expect(modelChip(page)).toContainText("workshop-small")
      await modelChip(page).click()
      const modelSettings = page.getByRole("button", { name: "Model settings…" })
      await expect(modelSettings).toBeVisible()
      const mainFooterBox = await modelSettings.boundingBox()
      await subagentsTab(page).click()
      const picker = page.locator("[data-subagent-model-picker]")
      await expect(picker).toBeVisible()
      await expect(picker.getByRole("checkbox", { name: "Same as this chat's model" })).toBeChecked()
      await expect(picker.getByRole("checkbox", { name: "This chat's summary model" })).not.toBeChecked()
      const subagentSettings = page.getByRole("button", { name: "Subagent settings…" })
      await expect(subagentSettings).toBeVisible()
      const subModelSettingsBox = await modelSettings.boundingBox()
      const subagentSettingsBox = await subagentSettings.boundingBox()
      expect(mainFooterBox).not.toBeNull()
      expect(subModelSettingsBox).not.toBeNull()
      expect(subagentSettingsBox).not.toBeNull()
      // Model settings… and Subagent settings… share one footer row so switching tabs adds no footer height.
      expect(Math.abs(subModelSettingsBox!.y - subagentSettingsBox!.y)).toBeLessThan(2)
      expect(Math.abs(subModelSettingsBox!.height - mainFooterBox!.height)).toBeLessThan(2)
      expect(subagentSettingsBox!.x).toBeGreaterThan(subModelSettingsBox!.x + subModelSettingsBox!.width)
      const add = picker.locator(`[data-subagent-add="${extra}"]`)
      await expect(add).toContainText("lookup-tiny")
      await expectLayout(page, info, `subagent-models-picker-${width}-${scheme}`, {
        scope: "[data-layout-overlay]"
      })

      // Unlocked: adding one changes the account's picks and marks the Model chip with +1.
      await add.click()
      await expect(modelChip(page)).toContainText("workshop-small · +1")
      await expect
        .poll(() => admin((api) => Effect.map(api.GetSubagentSettings({}), (s) => s.models.picks)))
        .toEqual(["same", extra])
      const added = picker.getByRole("checkbox", { name: /lookup-tiny/ })
      await expect(added).toBeChecked()
      await expect(added).toHaveAccessibleDescription(/Synthetic subagents/)

      // Locked: this chat keeps its own picks; the account's stay as they were.
      await picker.getByRole("switch", { name: "Lock for this chat" }).click()
      await expect(subagentsTab(page).getByRole("img", { name: "Locked for this chat" })).toBeVisible()
      await added.click()
      await expect(modelChip(page)).toContainText(/workshop-small$/)
      await expect
        .poll(() =>
          admin((api) =>
            Effect.gen(function* () {
              const chat = yield* api.GetChat({ chatId: workshop.id })
              const cast = yield* api.GetCast({ chatId: workshop.id, slotId: chat.activeLeafSlotId })
              return cast.subagentModels ?? null
            })
          )
        )
        .toEqual(["same"])
      expect(await admin((api) => Effect.map(api.GetSubagentSettings({}), (s) => s.models.picks))).toEqual([
        "same",
        extra
      ])

      // Empty picks warn on the tab, inside the picker, and on the Model chip.
      const sameCheckbox = picker.getByRole("checkbox", { name: "Same as this chat's model" })
      await sameCheckbox.click()
      await expect(sameCheckbox).not.toBeChecked()
      await expect(picker.getByText(/No model is picked/)).toBeVisible()
      await expect(subagentsTab(page).getByRole("img", { name: "No models picked" })).toBeVisible()
      await expect(modelChip(page).getByRole("img", { name: "No subagent models picked" })).toBeVisible()
      await sameCheckbox.click()
      await expect(sameCheckbox).toBeChecked()
      await expect(modelChip(page).getByRole("img", { name: "No subagent models picked" })).toHaveCount(0)

      // The footer opens Settings → Assistant tools.
      await page.getByRole("button", { name: "Subagent settings…" }).click()
      await expect(page).toHaveURL(/\/settings\/assistant-tools$/)
      const models = page.locator("[data-subagent-models]")
      await expect(models).toBeVisible()
      const row = models.locator(`[data-subagent-model-row="${extra}"]`)
      await expect(row).toContainText("lookup-tiny")
      await expect(row).toContainText("Picked")
      await expect(
        models.locator('[data-subagent-model-row="same"]').getByLabel("Name", { exact: true })
      ).toBeDisabled()
      await row.getByLabel("Name", { exact: true }).fill("tiny")
      await row.getByLabel("What it's for", { exact: true }).fill("Quick lookups.")
      // Effort only where the model reasons: Same tracks each chat's model, so it has every level;
      // lookup-tiny doesn't reason, so it has none.
      await expect(row.locator("[data-subagent-model-effort]")).toHaveCount(0)
      const same = models.locator('[data-subagent-model-row="same"]')
      await same.getByRole("combobox", { name: "Reasoning effort" }).click()
      await page.getByRole("option", { name: "High", exact: true }).click()
      await expect(same.getByRole("combobox", { name: "Reasoning effort" })).toContainText("High")
      await models.getByRole("button", { name: "Save" }).click()
      await expect(models.getByRole("status").filter({ hasText: "Saved." })).toBeVisible()
      const rows = await admin((api) => Effect.map(api.GetSubagentSettings({}), (s) => s.models.rows))
      expect(rows[extra]).toEqual({ alias: "tiny", note: "Quick lookups." })
      expect(rows["same"]).toEqual({ alias: "same", note: "The model you're running on.", effort: "high" })

      const limits = page.locator("[data-subagent-limits]")
      await limits.getByLabel("Running at once in your account", { exact: true }).fill("3")
      await limits.getByRole("group", { name: "Each subagent" }).getByLabel("Tokens", { exact: true }).fill("lots")
      await limits.getByRole("button", { name: "Save" }).click()
      await expect(limits.getByRole("alert")).toContainText("Tokens: enter a number")
      await limits.getByRole("group", { name: "Each subagent" }).getByLabel("Tokens", { exact: true }).fill("")
      await limits.getByRole("button", { name: "Save" }).click()
      await expect(limits.getByRole("status").filter({ hasText: "Saved." })).toBeVisible()
      expect(await admin((api) => Effect.map(api.GetSubagentSettings({}), (s) => s.limits))).toEqual({
        accountConcurrent: 3
      })
      await expectLayout(page, info, `assistant-tools-${width}-${scheme}`)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

      // A picked model that reasons offers the levels it takes, and no others.
      await admin((api) => api.ChangeSubagentSettings({ picks: ["same", extra, thinker] }))
      await page.reload()
      const thinking = page.locator(`[data-subagent-model-row="${thinker}"]`)
      const effort = thinking.getByRole("combobox", { name: "Reasoning effort" })
      await expect(effort).toBeVisible({ timeout: 30_000 })
      await expect(effort).toContainText("The model's own")
      await effort.click()
      await expect(page.getByRole("option", { name: "High", exact: true })).toBeVisible()
      await expect(page.getByRole("option", { name: "Max", exact: true })).toHaveCount(0)
      await expect(page.getByRole("option", { name: "Extra high", exact: true })).toHaveCount(0)
      await expectLayout(page, info, `subagent-model-effort-${width}-${scheme}`)
      await page.getByRole("option", { name: "Low", exact: true }).click()
      await page.locator("[data-subagent-models]").getByRole("button", { name: "Save" }).click()
      await expect
        .poll(() => admin((api) => Effect.map(api.GetSubagentSettings({}), (s) => s.models.rows[thinker]?.effort)))
        .toBe("low")
      const limitsAgain = page.locator("[data-subagent-limits]")

      await limitsAgain.getByRole("button", { name: "Use the defaults" }).click()
      await expect.poll(() => admin((api) => Effect.map(api.GetSubagentSettings({}), (s) => s.limits))).toEqual({})

      // Turning the workshop's `subagents` capability Off hides the Subagents tab from the Model picker.
      if (width === 1440) {
        await admin((api) => api.SetWorkshopGrant({ chatId: workshop.id, capability: "subagents", mode: "off" }))
        await page.goto(`${server().url}/chats/${workshop.id}`)
        await expect(modelChip(page)).toBeVisible({ timeout: 30_000 })
        await modelChip(page).click()
        await expect(page.getByRole("group", { name: "Model slots" })).toHaveCount(0)
      }
    })
