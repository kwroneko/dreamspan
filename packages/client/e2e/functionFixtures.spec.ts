// Testing a stored function in its editor (spec/JAVASCRIPT.md §9, Editor; §10, JS4), against the
// real server and its JavaScript runtime: a tool without a result stops the test in plain sight,
// and with one the function returns. The tool is one that writes, and nothing is written.
// Synthetic data only, and no model.
import { expect, type Locator, test } from "@playwright/test"
import { openPanel } from "./support/panel.ts"
import { asPage } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { expectTextBox } from "./support/textbox.ts"

const server = serverPerFile({ ...withAdmin, JAVASCRIPT_TOOLS: "on" })

const PARAMETERS = JSON.stringify({
  type: "object",
  properties: { place: { type: "string" } },
  required: ["place"],
  additionalProperties: false
})
const BODY = `const { data } = await tools.write_note({ title: args.place, content: "Fog until noon." })
return { place: args.place, note: data.note.id }`

/** Types over a box's whole text. */
const write = async (box: Locator, text: string) => {
  await box.fill(text)
  await expectTextBox(box, text)
}

test("a function's test stops at a missing tool result, then returns with the one added", async ({ page }) => {
  test.setTimeout(120_000)
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await asPage(page, server(), (api) => api.CreateChat({ title: "Synthetic story" }))
  const notes = () => asPage(page, server(), (api) => api.ListChatNotes({ chatId: chat.id, slotId: null }))
  const notesBefore = await notes()

  await page.goto(`${server().url}/chats/${chat.id}`)
  const stage = (await openPanel(page, "Workflow")).locator("article").first()
  await stage.locator("button[aria-expanded]").first().click()
  await stage.getByRole("button", { name: "Functions", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Functions for Writer", exact: true })
  await dialog.getByRole("button", { name: "New", exact: true }).click()
  const box = (name: string) => dialog.getByRole("textbox", { name, exact: true })
  await write(box("Name"), "log_weather")
  await write(box("Input"), PARAMETERS)
  await write(box("Code"), BODY)
  // Listed once the boxes together make a valid function.
  await expect(dialog.getByRole("region", { name: "What it calls", exact: true })).toContainText("tools.write_note")

  await dialog.locator("summary").getByText("Test", { exact: true }).click()
  await write(box("Test input"), '{ "place": "Harbor" }')
  const run = dialog.getByRole("button", { name: "Run test", exact: true })
  const result = dialog.getByRole("region", { name: "Test result", exact: true })
  const call = result.locator('[data-call="write_note"]')
  await run.click()
  // The first run on a server starts its JavaScript runtime.
  await expect(result.getByRole("alert")).toContainText("No result for call 1 of tools.write_note", {
    timeout: 30_000
  })
  await expect(call).toHaveCount(1)
  await expect(call).toContainText("No result")
  await expect(result.getByLabel("Returned", { exact: true })).toHaveCount(0)

  // The result it asks for, added from there: an empty one, ready to type in.
  await result.getByRole("button", { name: "Add a result", exact: true }).click()
  const fixture = dialog
    .getByRole("region", { name: "Results of tools.write_note", exact: true })
    .getByRole("group", { name: "Result 1", exact: true })
  const text = fixture.getByRole("textbox", { name: "Text", exact: true })
  await expect(text).toBeFocused()
  await write(text, "Synthetic note.")
  await write(fixture.getByRole("textbox", { name: "Data", exact: true }), '{ "note": { "id": "fixture-note" } }')
  await expect(result.getByRole("alert")).toContainText("That call has a result now")
  await expect(result.getByRole("status")).toContainText("Changed since this run")

  await run.click()
  await expect(result.getByLabel("Returned", { exact: true })).toHaveText(
    '{ "place": "Harbor", "note": "fixture-note" }',
    { timeout: 30_000 }
  )
  await expect(result.getByRole("alert")).toHaveCount(0)
  await expect(result.getByText("Changed since this run")).toHaveCount(0)
  await expect(result.getByRole("heading", { name: "1 call", exact: true })).toBeVisible()
  await expect(call).toHaveCount(1)
  await expect(call).toContainText("Returned")
  await call.locator("summary").click()
  await expect(call.getByLabel("Given", { exact: true })).toHaveText(
    '{ "title": "Harbor", "content": "Fog until noon." }'
  )
  // The made-up call id is a test's own: no real tool gave this.
  await expect(call.getByLabel("Gave back", { exact: true })).toHaveText(
    '{ "callId": "test-write_note-1", "text": "Synthetic note.", "data": { "note": { "id": "fixture-note" } } }'
  )

  // The real tool would have left a note in the chat, and testing saved no function either.
  expect(await notes()).toEqual(notesBefore)
  const functions = await asPage(page, server(), (api) =>
    api.ListBranchFunctions({ chatId: chat.id, forkId: null, status: "any" })
  )
  expect(functions.total).toBe(0)
})
