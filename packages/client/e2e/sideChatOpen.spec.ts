// "Open" on a side chat's change rows, and what the story's timeline calls the user's own workflow
// and stage preset. Viewing "Original" while the chat's current branch is "Other road", the
// scripted assistant changes the story's setup: Open stays on the branch changed with the side chat
// open, and comes back to it from the other one. A chat note's undone delete opens the note in the
// story's Notes tab. At a laptop's, a 4K screen's and a phone's width. Synthetic data only.
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import { devices, expect, type Page, test } from "@playwright/test"
import { Effect } from "effect"
import { expectLayout } from "./support/layoutAudit.ts"
import { asUser, type Client } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { SIDE_ANSWER, sidePanel, useSideChatProvider } from "./support/workshopSideChat.ts"

const shots = process.env.SCREENSHOT_DIR
const { defaultBrowserType: _browser, ...phone } = devices["Pixel 7"]
const screens = [
  { name: "1250", use: { viewport: { width: 1250, height: 900 } }, themes: ["dark"] },
  { name: "3840", use: { viewport: { width: 3840, height: 2160 } }, themes: ["light"] },
  { name: "phone", use: phone, themes: ["dark"] }
] as const

const server = serverPerFile(withAdmin)
const calls: Array<{ name: string; arguments: object }> = []
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) =>
  asUser(server(), ADMIN.handle, ADMIN.password, use)

/** "Original", then "Other road", which the chat opens on; a workshop goes with each. */
const story = (title: string) =>
  admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title })
      const say = (content: string, parentSlotId: SlotId | null, branch: boolean) =>
        Effect.gen(function* () {
          const sent = yield* api.SendMessage({ chatId: chat.id, parentSlotId, branch, content, reply: false })
          if (sent._tag !== "Posted") return yield* Effect.die("unexpected queue")
          return sent.entry.slotId as SlotId
        })
      const first = yield* say("The harbor bell rings twice.", null, false)
      yield* say("Down the harbor road.", first, false)
      const original = (yield* api.GetChat({ chatId: chat.id })).currentForkId!
      const workshop = yield* api.CreateWorkshop({
        attachTo: chat.id,
        attachFork: original,
        grants: (["chats.setup", "library.presets"] as const).map((capability) => ({
          capability,
          mode: "allow" as const
        }))
      })
      yield* say("Down the other road.", first, true)
      const other = (yield* api.GetChat({ chatId: chat.id })).currentForkId!
      yield* api.NameFork({ forkId: other, name: "Other road" })
      const label = (name: string) => `${name} ${title}`
      const preset = yield* api.CreatePreset({ label: label("Harbor rules") })
      const agent = yield* api.CreatePreset({ label: label("Agent rules") })
      const workflow = yield* api.CreateWorkflow({
        label: label("House rules"),
        doc: getBuiltinWorkflow("ttrpg-gm")!.doc
      })
      const note = yield* api.CreateChatNote({ chatId: chat.id, title: "Weather", content: "It rains." })
      return { chat, original, other, workshop, preset, agent, workflow, note }
    })
  )

const reads = (page: Page, branch: string) =>
  expect(sidePanel(page).locator("[data-side-chat-reading]")).toContainText(`Reads “${branch}”`)

test.describe("a side chat's change rows", () => {
  useSideChatProvider(server, { calls })
  for (const screen of screens)
    test.describe(`at ${screen.name}`, () => {
      test.use(screen.use)
      for (const theme of shots ? (["dark", "light"] as const) : screen.themes) {
        const ready = async (page: Page) => {
          await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
          await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), theme)
          await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
        }
        const shoot = async (page: Page, name: string) => {
          if (!shots) return
          mkdirSync(shots, { recursive: true })
          await page.waitForTimeout(250)
          await page.screenshot({ path: resolve(shots, `${name}-${screen.name}-${theme}.png`) })
        }
        const beside = async (page: Page, f: Awaited<ReturnType<typeof story>>, script: typeof calls) => {
          calls.splice(0, calls.length, ...script)
          await page.goto(
            `${server().url}/chats/${f.chat.id}?fork=${f.original}&panel=workshop&workshop=${f.workshop.id}`
          )
          const side = sidePanel(page).locator("[data-side-chat]")
          await reads(page, "Original")
          await side.getByLabel("Message", { exact: true }).fill("Change the setup.")
          await side.getByRole("button", { name: /^Send( as .+)?$/ }).click()
          await expect(side.getByRole("article").filter({ hasText: SIDE_ANSWER })).toHaveCount(1, { timeout: 30_000 })
          await side.getByRole("button", { name: "Changes", exact: true }).click()
          return side.locator("[data-side-chat-changes]")
        }

        test(`opens the branch changed, beside the side chat, and names what was chosen, ${theme}`, async ({
          page
        }, info) => {
          test.setTimeout(90_000)
          await ready(page)
          const f = await story(`Roads ${screen.name} ${theme}`)
          const change = (change: object) => ({ name: "change_chat", arguments: { chat: f.chat.id, change } })
          const changes = await beside(page, f, [
            change({ _tag: "Preset", ref: f.preset.id }),
            change({ _tag: "Workflow", ref: f.workflow.id }),
            change({ _tag: "SlotPreset", stage: "Game Master", ref: f.agent.id })
          ])
          const row = changes
            .locator('[data-effect-kind="chat.change"]')
            .filter({ hasText: "Changed the chat's preset" })
          const open = row.getByRole("link", { name: "Open", exact: true })
          const places = [f.original, f.other].map((fork) => new RegExp(`[?&]fork=${fork}(&|$)`))
          await expect(row).toContainText("Original")
          await open.hover()
          await expect(page.getByText("Opens the branch it changed.", { exact: true })).toBeVisible()
          await shoot(page, "open-hover")
          await open.click()
          await expect(page).toHaveURL(places[0]!)
          await reads(page, "Original")
          await expect(changes).toBeVisible()

          // From the other branch, back to the one changed, with the same workshop and its Changes.
          const url = new URL(page.url())
          url.searchParams.set("fork", f.other)
          await page.goto(url.href)
          await reads(page, "Other road")
          await open.click()
          await expect(page).toHaveURL(places[0]!)
          await reads(page, "Original")
          await expect(row).toBeVisible()
          await shoot(page, "opened-branch")

          await page.goto(`${server().url}/chats/${f.chat.id}?fork=${f.original}`)
          const marker = page.locator("[data-state-markers]")
          await marker.getByRole("button", { name: /^\d+ changes/ }).click()
          await expect(marker.locator('[data-state-change="workflow"]')).toHaveText(`Workflow: ${f.workflow.label}`)
          await expect(marker.locator('[data-state-change="builtin:preset:agent"]')).toHaveText(
            `Agent preset: ${f.agent.label}`
          )
          await expectLayout(page, info, `own-names-${screen.name}-${theme}`, { scope: '[data-testid="messages"]' })
          await shoot(page, "timeline-names")
        })

        test(`opens a chat note taken back out of the bin in the story's notes, ${theme}`, async ({ page }) => {
          test.setTimeout(90_000)
          await ready(page)
          const f = await story(`Notes ${screen.name} ${theme}`)
          const changes = await beside(page, f, [
            { name: "delete_chat_note", arguments: { chat: f.chat.id, note: f.note.id } }
          ])
          const row = changes.locator('[data-effect-kind="library.delete"]')
          await row.getByRole("button", { name: "Undo", exact: true }).click()
          await expect(row).toContainText("Undone")
          await row.getByRole("link", { name: "Open", exact: true }).click()
          const notes = page.getByRole("tabpanel", { name: "Notes" })
          await expect(notes.getByRole("textbox", { name: "Text of Weather" })).toHaveText("It rains.")
          await expect(page).toHaveURL(new RegExp(`/chats/${f.chat.id}\\?.*fork=${f.original}`))
          await expect(page.getByText("No chat uses it yet.")).toHaveCount(0)
          await shoot(page, "opened-note")
        })

        test(`opens a chat note it made in the story's notes, on that branch, ${theme}`, async ({ page }) => {
          test.setTimeout(90_000)
          await ready(page)
          const f = await story(`Made ${screen.name} ${theme}`)
          const changes = await beside(page, f, [
            { name: "create_chat_note", arguments: { chat: f.chat.id, title: "Tide", content: "Low water." } }
          ])
          const row = changes.locator('[data-effect-kind="library.create"]')
          await row.getByRole("link", { name: "Open", exact: true }).click()
          const notes = page.getByRole("tabpanel", { name: "Notes" })
          await expect(notes.getByRole("textbox", { name: "Text of Tide" })).toHaveText("Low water.")
          await expect(page).toHaveURL(new RegExp(`/chats/${f.chat.id}\\?.*fork=${f.original}`))
          await expect(page.getByText("No chat uses it yet.")).toHaveCount(0)
          await shoot(page, "opened-made-note")
        })
      }
    })
})
