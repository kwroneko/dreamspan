// Who receives a note, in the Notes panel (spec/NOTE-AUDIENCES.md §2): the agents' tabs, a note
// made for one agent, the audience in a note's header, Only, Undo, and a note taken off the tab's
// agent staying until it's collapsed. The workflow, cards and notes are made up.
import { expect, type Page, test } from "@playwright/test"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { Effect } from "effect"
import { closeNoteBlock, noteBlock, noteToggle, openNoteBlock } from "./support/notes.ts"
import { openPanel } from "./support/panel.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
const admin = <A>(use: Parameters<typeof asUser<A>>[3]) => asUser(server(), ADMIN.handle, ADMIN.password, use)

const stage = (id: string, name: string, kind: "stage" | "reply" = "stage"): WorkflowStage => ({
  id,
  name,
  kind,
  enabled: true,
  after: kind === "reply" ? ["researcher"] : [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: []
})
const crew: WorkflowDoc = {
  schema_version: WORKFLOW_SCHEMA_VERSION,
  description: "",
  slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
  stages: [stage("researcher", "Researcher"), stage("reply", "Reply", "reply")]
}

const setUp = async (page: Page, workflow = true) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const made = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Harbour crew" })
      const at = { chatId: chat.id, slotId: null }
      const crewed = yield* api.CreateWorkflow({ label: "Crew", doc: crew })
      if (workflow) yield* api.ChangeCast({ ...at, change: { _tag: "Workflow", ref: crewed.id } })
      const notes = []
      for (const title of ["Tide", "Floor plan"]) {
        const note = yield* api.CreateChatNote({ chatId: chat.id, title })
        yield* api.ChangeCast({ ...at, change: { _tag: "Note", entityId: note.entityId, active: true } })
        notes.push(note.entityId)
      }
      return { chat, notes }
    })
  )
  const agentsOf = (note: string) =>
    admin((api) =>
      Effect.map(
        api.ListChatNotes({ chatId: made.chat.id, slotId: null }),
        (notes) => notes.find((n) => n.ref.entityId === note)?.agents
      )
    )
  await page.goto(`${server().url}/chats/${made.chat.id}`)
  return { ...made, agentsOf, tab: await openPanel(page, "Notes") }
}

/** Whole-window evidence, when SCREENSHOT_DIR names a folder outside the checkout. */
const shoot = async (page: Page, name: string) => {
  if (process.env.SCREENSHOT_DIR)
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/note-audiences-${name}.png` })
}

for (const width of [1440, 390])
  test.describe(`${width}`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 900 } })

    test("Only, then Undo from the tab it left, with the text being typed kept", async ({ page }) => {
      const { tab, notes, agentsOf } = await setUp(page)
      const tabs = tab.getByRole("group", { name: "Notes by agent" })
      await tabs.getByRole("button", { name: "Researcher" }).click()
      const block = noteBlock(tab, "Floor plan")
      const text = await openNoteBlock(block, "Floor plan")
      await text.fill("The lift is on the east wall.")

      await block.getByRole("button", { name: "Who receives Floor plan: All agents" }).click()
      const picker = page.getByRole("dialog", { name: "Who receives this note?" })
      await shoot(page, `picker-${width}`)
      await picker.getByRole("button", { name: "Only Writer" }).click()
      await expect.poll(() => agentsOf(notes[1]!)).toEqual(["main"])
      // The one left can't be cleared: the note's switch stops it.
      await expect(picker.getByRole("checkbox", { name: "Writer" })).toBeDisabled()
      await page.keyboard.press("Escape")
      await expect(picker).toBeHidden()

      await expect(block.getByText("Removed from Researcher. Stays here until collapsed.")).toBeVisible()
      await expect(text).toHaveText("The lift is on the east wall.")
      await shoot(page, `removed-${width}`)
      await block.getByRole("button", { name: "Undo", exact: true }).click()
      await expect.poll(() => agentsOf(notes[1]!)).toBeNull()
      await expect(block.locator("[data-note-removed]")).toHaveCount(0)
      await expect(block.getByRole("button", { name: /^Who receives Floor plan/ })).toBeFocused()
    })

    test("collapsing a note the agent no longer receives takes it off the tab, not off All", async ({ page }) => {
      const { tab } = await setUp(page)
      const tabs = tab.getByRole("group", { name: "Notes by agent" })
      await tabs.getByRole("button", { name: "Researcher" }).click()
      const block = noteBlock(tab, "Tide")
      await openNoteBlock(block, "Tide")
      await block.getByRole("button", { name: /^Who receives Tide/ }).click()
      await page.getByRole("checkbox", { name: "Researcher" }).click()
      await page.keyboard.press("Escape")
      await expect(block.locator("[data-note-removed]")).toBeVisible()
      await noteToggle(tab, "Tide").click()
      await expect(block).toHaveCount(0)
      await expect(noteToggle(tab, "Floor plan")).toBeFocused()
      await tabs.getByRole("button", { name: "All", exact: true }).click()
      await expect(block.getByRole("button", { name: "Who receives Tide: Writer" })).toBeVisible()
      await shoot(page, `all-${width}`)
    })

    test("a note added from an agent's tab is that agent's alone", async ({ page }) => {
      const { tab } = await setUp(page)
      const tabs = tab.getByRole("group", { name: "Notes by agent" })
      await tabs.getByRole("button", { name: "Researcher" }).click()
      const own = tab.getByRole("region", { name: "This chat's notes" })
      await own.getByRole("button", { name: "Add note", exact: true }).click()
      await expect(own.getByRole("button", { name: "Who receives Note: Researcher" })).toBeVisible()
      await tabs.getByRole("button", { name: "Writer" }).click()
      await expect(noteBlock(own, "Floor plan")).toBeVisible()
      await expect(noteBlock(own, "Note")).toHaveCount(0)
    })
  })

test("a chat with one agent has no agent tabs or audiences", async ({ page }) => {
  const { tab } = await setUp(page, false)
  const block = noteBlock(tab, "Tide")
  await expect(block).toBeVisible()
  await expect(tab.getByRole("group", { name: "Notes by agent" })).toHaveCount(0)
  await expect(tab.locator("[data-note-audience]")).toHaveCount(0)
  await openNoteBlock(block, "Tide")
  await closeNoteBlock(block, "Tide")
  await expect(block).toBeVisible()
})

test("an agent's summary tab and history browser share the branch and agent across reloads", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Research at the harbour" })
      const workflow = yield* api.CreateWorkflow({
        label: "Harbour research",
        doc: {
          ...crew,
          stages: crew.stages.map((stage) =>
            stage.kind === "reply" ? stage : { ...stage, continuity: "persistent" as const }
          )
        }
      })
      yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Workflow", ref: workflow.id } })
      yield* api.SendMessage({
        chatId: chat.id,
        parentSlotId: null,
        branch: false,
        content: "The harbour clock struck twelve."
      })
      return chat
    })
  )
  await page.goto(`${server().url}/chats/${chat.id}`)
  const panel = await openPanel(page, "Summaries")
  await panel.getByTestId("summary-stages").getByText("Researcher", { exact: true }).click()
  await expect(page).toHaveURL(/summaryStage=researcher/)
  await panel.getByRole("button", { name: "Settings", exact: true }).click()
  const follows = panel.getByTestId("agent-follows")
  await expect(follows).toContainText("Follows the Writer")
  await panel.getByRole("combobox", { name: "This agent's summary model" }).click()
  await page.getByRole("option", { name: "This agent's model", exact: true }).click()
  await expect(follows).toContainText("1 setting of its own")
  const stages = panel.getByTestId("summary-stages")
  await stages.getByText("Writer", { exact: true }).click()
  await expect(follows).toBeHidden()
  await stages.getByText("Researcher", { exact: true }).click()
  await expect(follows).toContainText("1 setting of its own")
  await panel.getByRole("button", { name: "Follow the Writer", exact: true }).click()
  await expect(follows).toContainText("Follows the Writer")
  const history = panel.getByRole("link", { name: /Agent history/ })
  await expect(history).toHaveAttribute("href", /summaryStage=researcher/)
  await page.goto(new URL((await history.getAttribute("href"))!, page.url()).href)
  await expect(page.getByText("The harbour clock struck twelve.", { exact: true }).first()).toBeVisible()
  await page.reload()
  await expect(page.getByText("Researcher", { exact: true }).first()).toBeVisible()
  await page.getByText("Summaries", { exact: true }).first().click()
  await expect(page.getByText("Nothing is summarized yet")).toBeVisible()
  await expect(page).toHaveURL(/summaryStage=researcher/)
})
