import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import { openPanel } from "./support/panel.ts"
import { asUser } from "./support/rpc.ts"
import { expectSaveState, saveCluster, saveRevision, UNSAVED } from "./support/saveRevision.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { expectTextBox } from "./support/textbox.ts"

const server = serverPerFile(withAdmin)
const admin = <A>(use: Parameters<typeof asUser<A>>[3]) => asUser(server(), ADMIN.handle, ADMIN.password, use)
const screens = process.env.SCREENSHOT_DIR
const before = "A quiet harbor.\nThe lamp burns.\n" + "Keep this unchanged line.\n".repeat(90) + "End of original."
const after = before.replace("burns", "flickers").replace("End of original.", "End of revision.")

test("revision message and failure fit the minimum-width preset panel", async ({ page }) => {
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const preset = yield* api.CreatePreset({ label: "Narrow save panel" })
      yield* api.ChangeGenerationDefaults({ change: { preset: preset.id } })
      return yield* api.CreateChat({ title: "Narrow save panel" })
    })
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      if (typeof data === "string" && data.includes('"CommitEditorDrafts"')) {
        const frame = JSON.parse(data)
        frame.payload.refId = "00000000-0000-0000-0000-000000000000"
        upstream.send(JSON.stringify(frame))
      } else upstream.send(data)
    })
  })
  await page.goto(`${server().url}/chats/${chat.id}?cpw=260`)
  const panel = await openPanel(page, "Prompt preset")
  const cluster = saveCluster(panel)
  const sidePanel = page.getByRole("complementary", { name: "Chat panel" })
  expect((await sidePanel.boundingBox())!.width).toBeCloseTo(260)
  await panel.getByRole("switch", { name: "Send Main Prompt", exact: true }).click()
  await expectSaveState(panel, UNSAVED)
  const buttons = await cluster.boundingBox()
  await cluster.getByRole("button", { name: "Save with message…", exact: true }).click()
  const input = panel.getByRole("textbox", { name: "Revision message", exact: true })
  await expect.soft(input).toBeInViewport({ ratio: 1, timeout: 1000 })
  expect(await cluster.boundingBox()).toEqual(buttons)
  await input.fill("Describe the revision")
  await input.press("Enter")
  await expectSaveState(panel, "failed")
  await input.press("Escape")
  const failure = cluster.getByRole("status")
  await expect(failure).toContainText("Couldn't save:")
  await expect(failure).toBeInViewport({ ratio: 1 })
  expect(await cluster.boundingBox()).toEqual(buttons)
})

for (const width of [1440, 390])
  for (const theme of [width === 390 ? "dark" : "light"] as const)
    for (const kind of ["note", "preset"] as const)
      test(`${kind} full save and history comparisons ${width} ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 960 })
        await page.emulateMedia({ colorScheme: theme })
        await page.addInitScript((value) => localStorage.setItem("dreamspan.theme", value), theme)
        await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
        let id: string
        if (kind === "note") {
          id = (await admin((api) => api.CreateSharedNote({ title: "Harbor note", content: before }))).id
        } else {
          const preset = JSON.parse(
            await readFile(new URL("../../server/test/fixtures/presets/default.json", import.meta.url), "utf8")
          )
          preset.prompts.find((prompt: { identifier: string }) => prompt.identifier === "main").content = before
          const name = `Harbor preset ${width} ${theme}`
          const response = await page.request.post(
            `${server().url}/library/import?name=${encodeURIComponent(name)}.json`,
            {
              data: Buffer.from(JSON.stringify(preset)),
              headers: { origin: server().url, "content-type": "application/octet-stream" }
            }
          )
          expect(response.status()).toBe(200)
          id = (await admin((api) => api.ListLibrary({ kind: "preset" }))).find((ref) => ref.label === name)!.id
        }
        await page.goto(`${server().url}/library/${id}`)
        const box = page.getByRole("textbox", {
          name: kind === "note" ? "Content" : "Prompt: Main Prompt",
          exact: true
        })
        await expectTextBox(box, before)
        // Select through the editor so replacement uses CodeMirror's document
        // selection rather than fill()'s DOM selection.
        await box.focus()
        await box.press("ControlOrMeta+a")
        await page.keyboard.insertText(after)
        await expectTextBox(box, after)
        // Save asks nothing; what it saved is in History's comparison below.
        await saveRevision(page)
        await expect(page.getByRole("dialog")).toHaveCount(0)
        if (screens) await mkdir(screens, { recursive: true })
        if (screens)
          await page.screenshot({ animations: "disabled", path: join(screens, `${kind}-saved-${width}-${theme}.png`) })
        await page.getByRole("button", { name: "History", exact: true }).click()
        const history = page.getByRole("dialog", { name: "History", exact: true })
        const revisions = history.getByRole("list", { name: "Revisions" }).getByRole("listitem")
        await revisions
          .first()
          .getByRole("button", { name: /^Revision \d+ / })
          .click()
        const selectedName = await revisions.first().locator("span.font-semibold").innerText()
        const parentName = await revisions.nth(1).locator("span.font-semibold").innerText()
        const change = history.locator("details").first()
        await expect(change).toBeVisible()
        // Closed fields must not allocate merge editors for the whole revision.
        await expect(history.locator(".cm-editor")).toHaveCount(0)
        await change.locator("summary").click()
        await expectTextBox(
          change.getByRole("textbox", { name: width > 639 ? selectedName : "Changes", exact: true }),
          after
        )
        if (width > 639) await expectTextBox(change.getByRole("textbox", { name: parentName, exact: true }), before)
        else await expect(change.locator(".cm-deletedChunk").first()).toContainText("burns")
        await change.locator("summary").click()
        await expect(history.locator(".cm-editor")).toHaveCount(0)
        await change.locator("summary").click()
        if (screens)
          await page.screenshot({
            animations: "disabled",
            path: join(screens, `${kind}-history-${width}-${theme}.png`)
          })
        await history.getByRole("tab", { name: "Changes from current state" }).click()
        await expect(
          history
            .getByRole("tabpanel", { name: "Changes from current state", exact: true })
            .getByText("No fields differ.", { exact: true })
        ).toBeVisible()
        await revisions
          .first()
          .getByRole("button", { name: /^Revision \d+ / })
          .click()
        await expect(history.getByRole("tab")).toHaveCount(0)
        await expect(revisions.first().getByRole("button", { name: /^Restore to revision / })).toBeDisabled()
        await revisions
          .nth(1)
          .getByRole("button", { name: `Restore to ${parentName.toLowerCase()}`, exact: true })
          .click()
        await history.getByRole("button", { name: "Close", exact: true }).click()
        await expectTextBox(box, before)
        await page.reload()
        await expectTextBox(box, before)
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
      })
