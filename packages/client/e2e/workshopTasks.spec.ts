// The workshop's task list (spec/WORKSHOP-PARITY.md F1) in the browser: the chip in the
// next-reply strip starts empty, follows what the assistant lists during its reply, and its popover
// adds, marks, edits, removes and clears entries, kept over a reload. Desktop light and phone dark,
// layout audit under LAYOUT_AUDIT=1. Synthetic data and a scripted loopback provider only.
import { resolve } from "node:path"
import { expect, test, type Page } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { nextReply } from "./support/strip.ts"
import { startWorkshopProvider } from "./support/workshopProvider.ts"

const audit = !!process.env.LAYOUT_AUDIT
const shots = process.env.SCREENSHOT_DIR
const chip = (page: Page) => nextReply(page).getByRole("button", { name: /^Tasks: / })

test.describe("workshop task list", () => {
  test.use({ actionTimeout: 10_000 })
  const server = serverPerFile(withAdmin)
  let provider: Awaited<ReturnType<typeof startWorkshopProvider>>
  test.beforeAll(async () => {
    provider = await startWorkshopProvider({
      perTask: true,
      answer: "The list is ready.",
      calls: [
        {
          name: "update_tasks",
          arguments: {
            add: [
              { text: "Read the lighthouse card", status: "done" },
              {
                text: "Rewrite the greeting so that it names the harbor",
                status: "active",
                refs: ["card: Lighthouse"]
              },
              { kind: "note", text: "The keeper never leaves the lamp unlit" }
            ]
          }
        }
      ]
    })
    await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        const connection = yield* api.CreateConnection({
          kind: "openai-chat",
          settings: {
            providerSettings: { toolLoading: "every" },
            name: "Synthetic workshop",
            baseUrl: provider.baseUrl,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const model = yield* api.AddUserModel({
          connectionId: connection.id,
          key: "workshop-small",
          overrides: { context: 131072, maxOutput: 4096 }
        })
        yield* api.SetGenerationDefaults({
          defaults: { model: { connection: connection.id, model: model.id }, preset: null, lcm: { enabled: false } }
        })
      })
    )
  })
  test.afterAll(() => provider.stop())

  for (const [width, theme] of [
    [1440, "light"],
    [390, "dark"]
  ] as const)
    test(`the task chip follows the assistant and takes changes at ${width} ${theme}`, async ({ page }, info) => {
      test.setTimeout(120_000)
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
      await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), theme)
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      const workshop = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
        api.CreateWorkshop({ title: `Tasks ${width} ${theme}` })
      )
      await page.goto(`${server().url}/chats/${workshop.id}`)
      await expect(chip(page)).toHaveAccessibleName(/^Tasks: none/)

      await page.getByLabel("Message", { exact: true }).fill("Plan the greeting rewrite.")
      await page.getByRole("button", { name: /^Send( as .+)?$/ }).click()
      await expect(chip(page)).toHaveAccessibleName(/^Tasks: 1 of 2 done/, { timeout: 30_000 })
      await expect(page.getByText("The list is ready.").last()).toBeVisible({ timeout: 30_000 })

      await chip(page).click()
      const popover = page.getByRole("dialog", { name: "Tasks" })
      await expect(popover.locator("[data-task-entry]")).toHaveCount(3)
      await expect(popover).toContainText("card: Lighthouse")
      if (shots) await page.screenshot({ path: resolve(shots, `tasks-${width}-${theme}.png`) })
      if (audit) await expectLayout(page, info, `tasks-popover-${width}-${theme}`, { scope: '[role="dialog"]' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

      // Added, marked done, edited and removed by hand.
      await popover.getByLabel("New task or note").fill("Check the spelling")
      await popover.getByRole("button", { name: "Add task" }).click()
      await expect(chip(page)).toContainText("1/3")
      await expect(popover.getByLabel("New task or note")).toHaveValue("")
      const added = popover.locator("[data-task-entry]").filter({ hasText: "Check the spelling" })
      await added.getByRole("combobox").click()
      await page.getByRole("option", { name: /^Done/ }).click()
      await expect(chip(page)).toContainText("2/3")
      await added.getByRole("button", { name: /^Edit/ }).click()
      await popover.getByLabel("Text of the task").fill("Check the spelling twice")
      await popover.getByRole("button", { name: "Save", exact: true }).click()
      await expect(popover).toContainText("Check the spelling twice")
      await popover
        .locator("[data-task-entry]")
        .filter({ hasText: "never leaves" })
        .getByRole("button", { name: /^Remove/ })
        .click()
      await expect(popover.locator("[data-task-entry]")).toHaveCount(3)

      await page.reload()
      await expect(chip(page)).toContainText("2/3")
      if (!(await popover.isVisible())) await chip(page).click()
      await expect(popover).toContainText("Check the spelling twice")
      await popover.getByRole("button", { name: "Clear all" }).click()
      await page
        .getByRole("alertdialog")
        .or(page.getByRole("dialog", { name: "Clear the task list?" }))
        .getByRole("button", { name: "Clear all" })
        .click()
      await expect(chip(page)).toHaveAccessibleName(/^Tasks: none/)
    })
})
