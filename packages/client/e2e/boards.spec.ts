import type { ChatId } from "@dreamspan/shared/chat.ts"
import { join } from "node:path"
import { expect, test, type Page } from "@playwright/test"
import { openPanel } from "./support/panel.ts"
import { loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
const shot = async (page: Page, name: string) => {
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, name + ".png") })
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const map = (page: Page) => page.getByRole("complementary", { name: "Story maps" })
const surface = (page: Page) => map(page).getByRole("application")
async function start(page: Page, width: number) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
  const cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  const chat = await withCookie(server(), cookie, (api) => api.CreateChat({ title: "The old road" }))
  await withCookie(server(), cookie, (api) =>
    api.SendMessage({
      chatId: chat.id,
      parentSlotId: null,
      branch: false,
      content: "Bram checks the chapel door while Elena keeps watch.",
      reply: false
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const url = server().url + "/chats/" + chat.id
  await page.goto(url)
  await button(page, "Chat actions").click()
  await page.getByRole("menuitem", { name: /^Maps/ }).click()
  await expect(button(page, "Ruined chapel")).toBeVisible()
  return url
}
async function checkInline(page: Page) {
  const messages = page.getByTestId("messages")
  const composer = page.getByRole("textbox", { name: "Message", exact: true })
  await expect(messages.getByText("Bram checks", { exact: false })).toBeInViewport()
  await expect(composer).toBeEditable()
  const chatBounds = await messages.boundingBox()
  const boardBounds = await map(page).boundingBox()
  const input = await composer.boundingBox()
  expect(chatBounds!.y + chatBounds!.height).toBeLessThanOrEqual(boardBounds!.y + 1)
  expect(boardBounds!.y + boardBounds!.height).toBeLessThanOrEqual(input!.y)
  const handle = page.getByRole("separator", { name: "Resize map" })
  await handle.press("ArrowUp")
  await expect.poll(async () => (await map(page).boundingBox())!.height).toBeGreaterThan(boardBounds!.height)
  await handle.dblclick()
  await expect.poll(async () => (await map(page).boundingBox())!.height).toBeCloseTo(boardBounds!.height, 0)
}

test("a map opens above the composer, measures an encounter and follows another tab", async ({ page, context }) => {
  test.setTimeout(110_000)
  const url = await start(page, 1500)
  await shot(page, "library")
  await button(page, "Ruined chapel").click()
  await expect(surface(page)).toBeVisible()
  await expect(map(page)).toContainText("Guard")
  const name = page.getByRole("textbox", { name: "Map name" })
  await name.fill("Old chapel")
  await shot(page, "editor")
  await page.reload()
  await expect(name).toHaveValue("Old chapel")
  await button(page, "Close and keep draft").click()
  await button(page, "Continue editing Old chapel").click()
  await expect(name).toHaveValue("Old chapel")
  await button(page, "Save").click()
  await expect(button(page, "Measure route")).toBeVisible()
  await expect(map(page)).not.toContainText("Guard")
  await checkInline(page)
  const composer = page.getByRole("textbox", { name: "Message", exact: true })
  await composer.fill("Go to")
  await map(page).getByRole("button", { name: /Bram/ }).click()
  await button(page, "Measure route").click()
  await surface(page).press("ArrowRight")
  await surface(page).press("Enter")
  await expect(map(page)).toContainText("5 ft by path")
  await shot(page, "play")
  await button(page, "Add to chat").click()
  await expect
    .poll(() => composer.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : el.textContent)))
    .toContain("Go to [Old chapel · Bram · G12 → H12")
  const other = await context.newPage()
  await other.goto(url)
  await button(other, "Old chapel").click()
  await button(other, "Zoom in").click()
  await map(other).getByRole("button", { name: /Bram/ }).click()
  await button(page, "Edit map and see hidden pieces").click()
  await name.fill("New chapel")
  await button(page, "Save").click()
  await expect(surface(other)).toHaveAccessibleName(/Map of New chapel/)
  await expect(button(other, "Fit map")).toHaveText("145%")
  await expect(button(other, "Add to chat")).toBeVisible()
  await button(other, "Edit map and see hidden pieces").click()
  await other.getByRole("textbox", { name: "Map name" }).fill("Sanctuary")
  await button(page, "Map library").click()
  await button(page, "Put away").click()
  await expect(button(other, "Save copy")).toBeVisible()
  await button(other, "Save copy").click()
  await expect(map(other)).toContainText("Sanctuary copy")
  await expect(map(page)).toContainText("Sanctuary copy")
  await button(other, "Undo last saved map change").click()
  await expect(map(page)).not.toContainText("Sanctuary copy")
  await other.close()
})
test("phone imports, aligns and saves a background and draws a token", async ({ page }) => {
  const url = await start(page, 390)
  await button(page, "Blank or image").click()
  const png = await page.evaluate(() => {
    const c = document.createElement("canvas")
    c.width = 160
    c.height = 100
    const g = c.getContext("2d")!
    g.fillStyle = "#48736d"
    g.fillRect(0, 0, 160, 100)
    g.fillStyle = "#dac899"
    g.fillRect(20, 18, 120, 64)
    return c.toDataURL().split(",")[1]!
  })
  await map(page)
    .locator('input[type="file"]')
    .setInputFiles({ name: "map.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") })
  await page.getByRole("spinbutton", { name: "Left", exact: true }).fill("1")
  await expect(surface(page).locator("image")).toHaveCount(1)
  await shot(page, "mobile-edit")
  await page.getByRole("combobox", { name: "Drawing tool" }).click()
  await page.getByRole("option", { name: "Token", exact: true }).click()
  await surface(page).click()
  await page.getByRole("textbox", { name: "Label", exact: true }).fill("Mira")
  await button(page, "Save").click()
  await expect(button(page, "Measure route")).toBeVisible()
  await page.goto(url)
  await button(page, "New map").click()
  await expect(surface(page).locator("image")).toHaveCount(1)
  await expect(map(page).getByRole("button", { name: /Mira/ })).toBeVisible()
  await checkInline(page)
  await shot(page, "mobile-play")
  await button(page, "Edit map and see hidden pieces").click()
  await expect(page.getByRole("spinbutton", { name: "Left", exact: true })).toHaveValue("1")
  await button(page, "Discard").click()
  await button(page, "Map library").click()
  await button(page, "Ruined chapel").click()
  await page.getByRole("checkbox", { name: "Show in chat after saving" }).uncheck()
  await button(page, "Save").click()
  await expect(map(page)).toContainText("Offstage")
  await button(page, "Back to map").click()
  await expect(surface(page)).toHaveAccessibleName(/Map of New map/)
  await button(page, "Close maps").click()
  await expect(map(page)).toHaveCount(0)
})

test("map tabs keep the story branch, the live composer and the regular chat panel", async ({ page }) => {
  test.setTimeout(95_000)
  await start(page, 1600)
  await button(page, "Ruined chapel").click()
  await button(page, "Save").click()
  await expect(surface(page)).toBeVisible()
  const panel = await openPanel(page, "This chat")
  await expect(panel).toBeVisible()
  await expect(surface(page)).toBeVisible()
  await checkInline(page)
  await shot(page, "inline-panel")
  await button(page, "Open map beside chat").click()
  const frames = page.locator("[data-frame]")
  await expect(frames).toHaveCount(2)
  await expect(page.locator("[data-map-tab]")).toBeVisible()
  await expect(page.locator("[data-chat-main]")).toHaveCount(1)
  await expect(map(page)).toHaveCount(1)
  await expect(panel).toBeVisible()
  const composer = page.getByRole("textbox", { name: "Message", exact: true })
  await composer.fill("Go to")
  await map(page).getByRole("button", { name: /Bram/ }).click()
  await button(page, "Add to chat").click()
  await expect
    .poll(() => composer.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : el.textContent)))
    .toContain("Go to [Ruined chapel · Bram · G12")
  await shot(page, "beside")
  await page.reload()
  await expect(surface(page)).toBeVisible()
  await expect(frames).toHaveCount(2)
  await expect(map(page)).toHaveCount(1)
  await button(page, "Edit map and see hidden pieces").click()
  await page.getByRole("textbox", { name: "Map name", exact: true }).fill("Vault")
  await button(page, "Save").click()
  await expect(button(page, "Vault")).toBeVisible()
  await button(page, "Close maps").click()
  await expect(frames).toHaveCount(1)
  await button(page, "Vault").click()
  await button(page, "Open map in new tab").click()
  const chatTab = page.getByRole("tab", { name: "The old road", exact: true })
  const mapTab = page.getByRole("tab", { name: /^Vault/ })
  await expect(mapTab).toBeVisible()
  await expect(frames).toHaveCount(1)
  await chatTab.click()
  await expect(button(page, "Vault")).toBeVisible()
  await mapTab.click()
  await button(page, "Close The old road").click()
  await expect(chatTab).toHaveCount(0)
  await page.reload()
  await expect(surface(page)).toHaveAccessibleName(/Map of Vault/)
  await expect(page.locator("[data-chat-main]")).toHaveCount(0)
  await button(page, "Edit map and see hidden pieces").click()
  await expect(page.getByRole("textbox", { name: "Map name", exact: true })).toHaveValue("Vault")
})

test("a pinned map stays with its own branch when the chat changes branch", async ({ page }) => {
  await page.setViewportSize({ width: 1550, height: 900 })
  const cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  const chat = await withCookie(server(), cookie, (api) => api.CreateChat({ title: "Two roads" }))
  const chatId = chat.id
  const root = await withCookie(server(), cookie, (api) =>
    api.SendMessage({ chatId, parentSlotId: null, branch: false, content: "At the crossroads.", reply: false })
  )
  if (root._tag !== "Posted") throw new Error("Expected first message")
  const left = await withCookie(server(), cookie, (api) =>
    api.SendMessage({
      chatId,
      parentSlotId: root.entry.slotId,
      branch: false,
      content: "Take the left path.",
      reply: false
    })
  )
  if (left._tag !== "Posted") throw new Error("Expected left branch")
  await withCookie(server(), cookie, (api) =>
    api.SendMessage({
      chatId,
      parentSlotId: root.entry.slotId,
      branch: true,
      content: "Take the right path.",
      reply: false
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(server().url + "/chats/" + chatId + "?fork=" + left.chat.currentForkId)
  await button(page, "Chat actions").click()
  await page.getByRole("menuitem", { name: /^Maps/ }).click()
  await button(page, "Ruined chapel").click()
  await button(page, "Save").click()
  await button(page, "Open map beside chat").click()
  await page.getByRole("tab", { name: /^Ruined chapel/ }).click({ button: "right" })
  await page.getByRole("menuitem", { name: "Pin tab", exact: true }).click()
  await button(page, "Zoom in").click()
  await map(page).getByRole("button", { name: /Bram/ }).click()
  await button(page, "Next branch").click()
  await expect(page.getByTestId("messages")).toContainText("Take the right path.")
  await expect(surface(page)).toHaveAccessibleName(/Map of Ruined chapel/)
  await expect(button(page, "Ruined chapel")).toHaveCount(0)
  await expect(button(page, "Fit map")).toHaveText("145%")
  await expect(button(page, "Add to chat")).toBeVisible()
  await expect(map(page).locator("h2 span")).toHaveText(/.+/)
  await button(page, "Edit map and see hidden pieces").click()
  await page.getByRole("textbox", { name: "Map name", exact: true }).fill("Left chapel")
  await button(page, "Save").click()
  await expect(surface(page)).toHaveAccessibleName(/Map of Left chapel/)
  await expect(button(page, "Left chapel")).toHaveCount(0)
  await button(page, "Previous branch").click()
  await expect(button(page, "Left chapel")).toBeVisible()
})

async function chapel(page: Page) {
  const url = await start(page, 1600)
  await button(page, "Ruined chapel").click()
  await button(page, "Save").click()
  await expect(button(page, "Measure route")).toBeVisible()
  return url
}

test("inline maps keep keyboard input, their size and the active frame on reload", async ({ page }) => {
  let regenerations = 0
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      if (payload.toString().includes("Regenerate")) regenerations++
    })
  )
  await chapel(page)
  await button(page, "Close maps").click()
  await button(page, "Ruined chapel").click()
  await expect(surface(page)).toBeFocused()
  await page.keyboard.press("ArrowRight")
  await expect(map(page).getByText("B1", { exact: true })).toBeVisible()
  await map(page).focus()
  await page.keyboard.press("ArrowRight")
  const grip = page.getByRole("separator", { name: "Resize map" })
  await grip.press("End")
  await expect(page).toHaveURL(/mapHeight=/)
  const size = await grip.getAttribute("aria-valuenow")
  await page.reload()
  await expect(grip).toHaveAttribute("aria-valuenow", size!)
  expect(regenerations).toBe(0)
  for (const [width, height] of [
    [390, 400],
    [844, 390]
  ] as const) {
    await page.setViewportSize({ width, height })
    await expect(surface(page)).toBeInViewport()
    await expect.poll(async () => (await surface(page).boundingBox())!.height).toBeGreaterThan(50)
  }
  await page.setViewportSize({ width: 1600, height: 900 })
  await button(page, "Split right").click()
  const right = page.locator("[data-frame]").nth(1)
  await right.getByRole("button", { name: "Close maps" }).click()
  await right.getByRole("textbox", { name: "Message", exact: true }).focus()
  await expect(page).not.toHaveURL(/[?&]open=/)
  await page.reload()
  await expect(surface(page)).toBeVisible()
  await expect(page).not.toHaveURL(/[?&]open=/)
  await expect(right).toHaveAttribute("data-focused", "")
  await expect(map(page)).not.toBeFocused()
  await expect(surface(page)).not.toBeFocused()
})

test("a detached map keeps selection, appends to another window's draft and closes on deletion", async ({
  page,
  context
}) => {
  const url = await chapel(page)
  const chatId = url.split("/").at(-1)! as ChatId
  await button(page, "Open map beside chat").click()
  await button(page, "Zoom in").click()
  await map(page).getByRole("button", { name: /Bram/ }).click()
  await button(page, "Close The old road").click()
  await expect(page.locator("[data-chat-main]")).toHaveCount(0)
  const other = await context.newPage()
  await other.goto(url)
  const composer = other.getByRole("textbox", { name: "Message", exact: true })
  await composer.fill("Go to")
  const cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
  const read = () =>
    withCookie(server(), cookie, (api) => api.OpenComposer({ chatId, forkId: null })).then((d) => d.content)
  await expect.poll(read).toBe("Go to")
  await expect(button(page, "Fit map")).toHaveText("145%")
  await button(page, "Add to chat").click()
  await expect.poll(read).toBe("Go to [Ruined chapel · Bram · G12]")
  await other.close()
  await withCookie(server(), cookie, (api) => api.DeleteChat({ chatId }))
  await expect(map(page)).toHaveCount(0)
  await expect(page.getByText("This chat no longer exists.")).toBeVisible()
})

test("opening the library in a tab and revisiting an editor preserve the chosen place", async ({ page }) => {
  await chapel(page)
  await button(page, "Map library").click()
  await button(page, "Open map in new tab").click()
  await expect(button(page, "Back to map")).toBeVisible()
  await button(page, "Back to map").click()
  await button(page, "Edit map and see hidden pieces").click()
  const name = page.getByRole("textbox", { name: "Map name" })
  await name.fill("Draft chapel")
  await expect(button(page, "Undo map edit")).toBeEnabled()
  await page.getByRole("tab", { name: "The old road", exact: true }).click()
  await button(page, "Ruined chapel").click()
  await button(page, "Open map in new tab").click()
  await expect(name).toHaveValue("Draft chapel")
  await expect(button(page, "Undo map edit")).toBeEnabled()
  await button(page, "Close The old road").click()
  await expect(button(page, "Undo map edit")).toBeEnabled()
  await button(page, "Undo map edit").click()
  await expect(name).not.toHaveValue("Draft chapel")
})
