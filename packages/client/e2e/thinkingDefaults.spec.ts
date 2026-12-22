// Settings → Chats → Thinking preservation: the account's defaults are saved and still chosen after
// a reload, and a refused save says so and leaves the saved choice shown.
import { expect, test, type Page } from "@playwright/test"
import { asPage } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)
const mode = (page: Page, kind: "roleplay" | "workshop", name: string) =>
  page
    .getByRole("group", { name: `${kind === "roleplay" ? "Roleplay" : "Workshop"} thinking mode` })
    .getByRole("button", { name, exact: true })
const saved = async (page: Page) =>
  (await asPage(page, server(), (api) => api.GetGenerationDefaults())).thinkingDefaults ?? null

test("the thinking defaults survive a reload, and a refused save is reported", async ({ page }) => {
  let refuse = false
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      const request = typeof data === "string" ? (JSON.parse(data) as { tag?: string; id?: string }) : null
      if (refuse && request?.tag === "ChangeGenerationDefaults")
        socket.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: {
              _tag: "Failure",
              cause: [{ _tag: "Fail", error: { _tag: "ServerError", message: "Synthetic refusal" } }]
            }
          })
        )
      else upstream.send(data)
    })
    upstream.onMessage((data) => socket.send(data))
  })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/chats`)
  // The defaults are loaded: until then a click changes nothing.
  await expect(page.getByRole("switch", { name: "New chats summarize older messages", exact: true })).toBeEnabled()
  await expect(mode(page, "roleplay", "Off")).toHaveAttribute("aria-pressed", "true")
  await expect(mode(page, "workshop", "All turns")).toHaveAttribute("aria-pressed", "true")
  expect(await saved(page)).toBeNull()

  await mode(page, "roleplay", "Last N").click()
  await expect(mode(page, "roleplay", "Last N")).toHaveAttribute("aria-pressed", "true")
  const count = page.getByLabel("Number of recent replies")
  await expect(count).toBeEnabled()
  await count.fill("3")
  await count.blur()
  await expect.poll(() => saved(page)).toEqual({ rp: { mode: "last_n", lastN: 3 } })
  await expect(count).toBeEnabled()
  await mode(page, "workshop", "Off").click()
  await expect(mode(page, "workshop", "Off")).toHaveAttribute("aria-pressed", "true")
  const chosen = { rp: { mode: "last_n", lastN: 3 }, workshop: { mode: "off" } }
  await expect.poll(() => saved(page)).toEqual(chosen)

  await page.reload()
  await expect(mode(page, "roleplay", "Last N")).toHaveAttribute("aria-pressed", "true")
  await expect(count).toHaveValue("3")
  await expect(mode(page, "workshop", "Off")).toHaveAttribute("aria-pressed", "true")

  refuse = true
  await mode(page, "roleplay", "All turns").click()
  await expect(page.getByRole("alert").filter({ hasText: "Something failed on the server." })).toBeVisible()
  if (process.env.SCREENSHOT_DIR)
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/refused.png`, fullPage: true })
  await expect(mode(page, "roleplay", "Last N")).toHaveAttribute("aria-pressed", "true")
  expect(await saved(page)).toEqual(chosen)
})
