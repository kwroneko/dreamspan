// "Revert all of this reply" in a side chat's Changes: nothing on it moves. Each row keeps its
// height and place, its state standing where its button was, and so does the reply's head. At a
// laptop's, a 4K screen's and a phone's width. Synthetic data only.
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { devices, expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { SIDE_ANSWER, sidePanel, useSideChatProvider } from "./support/workshopSideChat.ts"

const shots = process.env.SCREENSHOT_DIR
const { defaultBrowserType: _browser, ...phone } = devices["Pixel 7"]
const screens = [
  { name: "1250", use: { viewport: { width: 1250, height: 900 } }, theme: "dark" },
  { name: "3840", use: { viewport: { width: 3840, height: 2160 } }, theme: "light" },
  { name: "phone", use: phone, theme: "dark" }
] as const
const server = serverPerFile(withAdmin)
const calls: Array<{ name: string; arguments: object }> = []

const story = (title: string) =>
  asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title })
      yield* api.SendMessage({
        chatId: chat.id,
        parentSlotId: null,
        branch: false,
        content: "The harbor bell rings twice.",
        reply: false
      })
      const workshop = yield* api.CreateWorkshop({
        attachTo: chat.id,
        grants: (
          ["chats.setup", "library.presets", "library.cards", "library.lorebooks", "library.write"] as const
        ).map((capability) => ({ capability, mode: "allow" as const }))
      })
      const preset = yield* api.CreatePreset({ label: `The long tide of the northern harbor, second draft ${title}` })
      const book = yield* api.CreateLorebook({ label: `Tide tables ${title}` })
      const ren = yield* api.CreateCard({ label: `Ren ${title}`, name: "Ren" })
      return { chat, workshop, preset, book, ren }
    })
  )

/** The side chat makes its `calls`; then its Changes are open. */
const answered = async (page: Page, f: Awaited<ReturnType<typeof story>>) => {
  await page.goto(`${server().url}/chats/${f.chat.id}?panel=workshop&workshop=${f.workshop.id}`)
  const side = sidePanel(page).locator("[data-side-chat]")
  await side.getByLabel("Message", { exact: true }).fill("Change the setup.")
  await side.getByRole("button", { name: /^Send( as .+)?$/ }).click()
  await expect(side.getByRole("article").filter({ hasText: SIDE_ANSWER })).toHaveCount(1, { timeout: 30_000 })
  await side.getByRole("button", { name: "Changes", exact: true }).click()
  return side.locator("[data-side-chat-changes]")
}

/** Where the reply's head and each row are, and how high. */
const boxes = (page: Page) =>
  page.locator("[data-side-chat-changes] [data-reply-changes]").evaluate((reply) => {
    const top = reply.getBoundingClientRect().top
    const rows = [...reply.querySelectorAll("[data-effect]")]
    return [reply.firstElementChild!, ...rows].map((element) => {
      const box = element.getBoundingClientRect()
      const title = element.querySelector("span")!.getBoundingClientRect()
      return { top: box.top - top, height: box.height, title: title.height }
    })
  })

test.describe("a reply's changes", () => {
  useSideChatProvider(server, { calls })
  test("one made and in use says where before it goes to the bin", async ({ page }) => {
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const f = await story("In use")
    calls.splice(0, calls.length, { name: "create_lorebook", arguments: { label: "Harbor charts" } })
    const changes = await answered(page, f)
    await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        const book = (yield* api.ListLibrary({ kind: "lorebook" })).find((one) => one.label === "Harbor charts")!
        const { currentForkId, activeLeafSlotId } = yield* api.GetChat({ chatId: f.chat.id })
        yield* api.ChangeCast({
          chatId: f.chat.id,
          forkId: currentForkId,
          slotId: activeLeafSlotId,
          change: { _tag: "Lorebook", ref: book.id, active: true }
        })
      })
    )
    const row = changes.locator("[data-effect]")
    await row.getByRole("button", { name: "Undo", exact: true }).click()
    const ask = page.getByRole("alertdialog", { name: "Move it to the bin?" })
    await expect(ask).toContainText("It is still in use: “In use”. Move it to the bin anyway?")
    await ask.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(row.getByRole("button", { name: "Undo", exact: true })).toBeVisible()
    await row.getByRole("button", { name: "Undo", exact: true }).click()
    await ask.getByRole("button", { name: "Move to the bin", exact: true }).click()
    await expect(row).toContainText("Undone")
  })
  for (const screen of screens)
    test.describe(`at ${screen.name}`, () => {
      test.use(screen.use)
      test("stay where they are when all are taken back", async ({ page }, info) => {
        test.setTimeout(90_000)
        await page.emulateMedia({ colorScheme: screen.theme, reducedMotion: "reduce" })
        await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), screen.theme)
        await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
        const f = await story(screen.name)
        const change = (value: object) => ({ name: "change_chat", arguments: { chat: f.chat.id, change: value } })
        calls.splice(
          0,
          calls.length,
          change({ _tag: "Preset", ref: f.preset.id }),
          change({ _tag: "Join", entityId: f.ren.entityId }),
          change({ _tag: "Lorebook", ref: f.book.id, active: true }),
          { name: "set_chat_pin", arguments: { chat: f.chat.id, pinned: true } },
          { name: "create_lorebook", arguments: { label: "Harbor lore" } },
          {
            name: "edit_preset",
            arguments: { preset: f.preset.id, changes: [{ prompt: "main", text: "Write about the tide." }] }
          }
        )
        const changes = await answered(page, f)
        const rows = changes.locator("[data-effect]")
        await expect(rows).toHaveCount(calls.length)
        const shoot = async (name: string) => {
          if (!shots) return
          mkdirSync(shots, { recursive: true })
          await page.waitForTimeout(250)
          await page.screenshot({ path: resolve(shots, `${name}-${screen.name}.png`) })
        }
        await expectLayout(page, info, `revert-all-offered-${screen.name}`, { scope: "[data-side-chat-changes]" })
        const before = await boxes(page)
        await shoot("revert-all-before")
        await changes.getByRole("button", { name: "Revert all of this reply" }).click()
        await expect(changes.getByText(`Took back ${calls.length} changes.`)).toBeVisible()
        await expect(rows.getByText(/^(Undone|Reverted)$/)).toHaveCount(calls.length)
        await expect(changes.getByText("All undone", { exact: true })).toBeVisible()
        await page.mouse.move(1, 1)
        await shoot("revert-all-after")
        expect(await boxes(page)).toEqual(before)
        await expectLayout(page, info, `revert-all-${screen.name}`, { scope: "[data-side-chat-changes]" })
      })
    })
})
