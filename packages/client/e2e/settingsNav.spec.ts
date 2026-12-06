// Settings' navigation: groups in a column beside the page on a wide screen; on a phone the list,
// each page alone under a way back to it; every page at its own address; no Admin heading for
// a user who isn't one.
import { expect, test } from "@playwright/test"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)

test("beside the page: the groups, the first page at /settings, and a link lands on the page it names", async ({
  browser
}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  await apiLogin(context.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings`)
  await expect(page).toHaveURL(/\/settings\/connections$/)
  const nav = page.getByRole("navigation", { name: "Settings" })
  for (const [group, pages] of [
    ["Models", ["Connections", "Decisions", "Keys", "Costs", "Reply behaviour", "Network"]],
    ["Chatting", ["Chats", "Interface", "Regex scripts", "Notifications"]],
    ["Account", ["Account", "Users"]],
    ["Admin", ["Server status"]]
  ] as const) {
    const section = nav.getByRole("region", { name: group })
    // What's shown: each page's description is its tooltip here, not a line under it.
    await expect(section.getByRole("link")).toHaveText([...pages])
  }
  await nav.getByRole("link", { name: "Decisions", exact: true }).click()
  await expect(page).toHaveURL(/\/settings\/decisions$/)
  await expect(page.getByRole("heading", { level: 1, name: "Decisions" })).toBeVisible()
  await expect(page.getByText("Decision models", { exact: true })).toBeVisible()
  const keys = nav.getByRole("link", { name: "Keys", exact: true })
  await expect(keys).toHaveAccessibleDescription("Your API keys, and the addresses each may be sent to.")
  await keys.hover()
  await expect(
    page.getByText("Your API keys, and the addresses each may be sent to.", { exact: true }).filter({ visible: true })
  ).toBeVisible()

  await page.goto(`${server().url}/settings/chats`)
  await expect(nav.getByRole("link", { name: "Chats", exact: true })).toHaveAttribute("aria-current", "page")
  await page.goto(`${server().url}/settings/status`)
  await expect(page.getByRole("heading", { name: "Admin diagnostics" })).toBeVisible()
  await expect(page.getByText("No problems found at start", { exact: true })).toBeVisible()
  // The page's own title, not the list's.
  await expect(page).toHaveTitle(/^Server status/)
  await context.close()
})

test("beside a long page in a short window: the list scrolls on its own to its last link, the page stays put", async ({
  browser
}) => {
  const context = await browser.newContext({ viewport: { width: 1250, height: 700 }, colorScheme: "dark" })
  const page = await context.newPage()
  await apiLogin(context.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/settings/plugins`)
  const nav = page.getByRole("navigation", { name: "Settings" })
  const column = page.locator("[data-settings-nav-column]")
  const scroller = page.locator("[data-page-scroll]")
  const last = nav.getByRole("link").last()
  await expect(last).toBeAttached()
  const within = async () => {
    const [box, link, port] = await Promise.all([column.boundingBox(), last.boundingBox(), scroller.boundingBox()])
    return (
      box !== null &&
      link !== null &&
      port !== null &&
      link.y >= box.y - 0.5 &&
      link.y + link.height <= box.y + box.height + 0.5 &&
      box.y + box.height <= port.y + port.height + 0.5
    )
  }
  // The list is taller than the space beside the page here: it overflows its own column.
  expect(await column.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  expect(await within()).toBe(false)
  const box = (await column.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 2000)
  await expect.poll(within).toBe(true)
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0)

  // Opening the last page from its address shows its link, current, in the list.
  const href = await last.getAttribute("href")
  expect(href).toMatch(/^\/settings\//)
  await page.goto(`${server().url}${href}`)
  await expect(last).toHaveAttribute("aria-current", "page")
  await expect.poll(within).toBe(true)
  await context.close()
})

test("on a phone: the list, a page alone under the way back, and back to the list", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  await apiLogin(context.request, server(), ADMIN.handle, ADMIN.password)
  const main = page.getByRole("main")
  await page.goto(`${server().url}/settings`)
  await expect(main.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible()
  await expect(page).toHaveURL(/\/settings$/)
  // Each page's description under its name.
  const chats = main.getByRole("link", { name: "Chats", exact: true })
  await expect(chats).toContainText("What every chat starts from")
  await expect(chats).toHaveAccessibleDescription(/^What every chat starts from/)
  await chats.click()
  await expect(page).toHaveURL(/\/settings\/chats$/)
  await expect(main.getByRole("navigation", { name: "Settings" })).toBeHidden()
  await expect(main.getByRole("heading", { level: 1, name: "Chats" })).toBeVisible()
  await main.getByRole("link", { name: "Settings", exact: true }).click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(main.getByRole("navigation", { name: "Settings" })).toBeVisible()

  // A link from elsewhere opens its page directly.
  await page.goto(`${server().url}/settings/keys`)
  await expect(main.getByRole("heading", { level: 1, name: "Keys" })).toBeVisible()
  // A page inside one goes back to that page, not to the list.
  await page.goto(`${server().url}/settings/connections/new`)
  await expect(main.getByRole("heading", { name: "New connection" })).toBeVisible()
  await expect(main.getByRole("link", { name: "Settings", exact: true })).toHaveCount(0)
  await main.getByRole("link", { name: "Connections", exact: true }).click()
  await expect(page).toHaveURL(/\/settings\/connections$/)
  await expect(main.getByRole("heading", { level: 1, name: "Connections" })).toBeVisible()
  // A connection's page has one way back on a phone: the layout's, not its own as well.
  const connection = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.CreateConnection({
      kind: "openai-chat",
      settings: {
        name: "Workshop model",
        baseUrl: "http://127.0.0.1:9/v1",
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null
      },
      apiKey: "sk-settings-nav-test-0042"
    })
  )
  await page.goto(`${server().url}/settings/connections/${connection.id}`)
  await expect(main.getByRole("heading", { level: 1, name: "Workshop model" })).toBeVisible()
  await expect(main.getByRole("link", { name: /^(← )?Connections$/ })).toHaveCount(1)
  await context.close()
})

test("a user who isn't an admin sees no Admin group: the server's status is under Account, without diagnostics", async ({
  page
}) => {
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.CreateUser({ handle: "uma", displayName: "Uma", role: "user", password: "uma-password-1" })
  )
  await apiLogin(page.request, server(), "uma", "uma-password-1")
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`${server().url}/settings/status`)
  const nav = page.getByRole("navigation", { name: "Settings" })
  await expect(nav.getByRole("region", { name: "Account" }).getByRole("link")).toHaveText(["Account", "Server status"])
  await expect(nav.getByRole("region", { name: "Admin" })).toHaveCount(0)
  await expect(page.getByText(/^Running/)).toBeVisible()
  await expect(page.getByRole("heading", { name: "Admin diagnostics" })).toHaveCount(0)
})
