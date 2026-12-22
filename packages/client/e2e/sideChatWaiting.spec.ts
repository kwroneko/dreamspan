// A side chat's step while its question is open: it names the story, never the story's id, from the
// moment it shows until it is done. Synthetic data only.
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { devices, expect, test } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { SIDE_ANSWER, sidePanel, useSideChatProvider } from "./support/workshopSideChat.ts"

const shots = process.env.SCREENSHOT_DIR
const { defaultBrowserType: _browser, ...phone } = devices["Pixel 7"]
const screens = [
  { name: "1250", use: { viewport: { width: 1250, height: 900 } } },
  { name: "phone", use: phone }
] as const
const server = serverPerFile(withAdmin)
const calls: Array<{ name: string; arguments: object }> = []

test.describe("a waiting step", () => {
  useSideChatProvider(server, { calls })
  for (const screen of screens)
    test.describe(`at ${screen.name}`, () => {
      test.use(screen.use)
      test("names the story it changes", async ({ page }, info) => {
        await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
        await page.addInitScript(() => localStorage.setItem("dreamspan.theme", "dark"))
        await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
        const title = `The northern harbor ${screen.name}`
        const f = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
          Effect.gen(function* () {
            const chat = yield* api.CreateChat({ title })
            yield* api.SendMessage({
              chatId: chat.id,
              parentSlotId: null,
              branch: false,
              content: "The harbor bell rings twice.",
              reply: false
            })
            const own = yield* api.CreatePreset({ label: `Second draft ${screen.name}` })
            const house = yield* api.CreatePreset({ label: `House style ${screen.name}` })
            yield* api.ChangeGenerationDefaults({ change: { preset: house.id } })
            const { currentForkId, activeLeafSlotId } = yield* api.GetChat({ chatId: chat.id })
            yield* api.ChangeCast({
              chatId: chat.id,
              forkId: currentForkId,
              slotId: activeLeafSlotId,
              change: { _tag: "Preset", ref: own.id }
            })
            return { chat, workshop: yield* api.CreateWorkshop({ attachTo: chat.id, grants: [] }) }
          })
        )
        calls.splice(0, calls.length, {
          name: "change_chat",
          arguments: { chat: f.chat.id, change: { _tag: "DefaultPreset" } }
        })
        await page.goto(`${server().url}/chats/${f.chat.id}?panel=workshop&workshop=${f.workshop.id}`)
        const side = sidePanel(page).locator("[data-side-chat]")
        await side.getByLabel("Message", { exact: true }).fill("Go back to the house style.")
        await side.getByRole("button", { name: /^Send( as .+)?$/ }).click()
        await expect(side.getByText(/It wants to unlock the preset/)).toBeVisible({ timeout: 30_000 })
        const trace = side.locator("[data-workshop-trace]").last()
        await expect(trace).toContainText(`“${title}”`)
        await expect(trace).not.toContainText(f.chat.id.slice(0, 13))
        await expectLayout(page, info, `waiting-step-${screen.name}`, { scope: "[data-side-chat]" })
        if (shots) {
          mkdirSync(shots, { recursive: true })
          await page.screenshot({ path: resolve(shots, `waiting-step-${screen.name}.png`) })
        }
        await side.getByRole("button", { name: "Allow", exact: true }).first().click()
        await expect(side.getByRole("article").filter({ hasText: SIDE_ANSWER })).toHaveCount(1, { timeout: 30_000 })
        const toggle = trace.getByRole("button", { name: /^1 step/ })
        if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click()
        await expect(trace).toContainText(`“${title}”`)
      })
    })
})
