// A page that needs several queries asks for them all at once, not one after another,
// and recovers after a slow WAN WebSocket drop instead of sticking on "Still loading…".
import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import { chooseCustomServer } from "./support/provider.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)

for (const path of ["/settings/keys", "/settings/connections", "/settings/connections/new"]) {
  test(`${path} requests its data together`, async ({ page }) => {
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const events: Array<string> = []
    const tags = new Map<string, string>()
    page.on("websocket", (socket) => {
      socket.on("framesent", ({ payload }) => {
        const message = JSON.parse(String(payload)) as { _tag: string; id?: string; tag?: string }
        if (message._tag !== "Request") return
        tags.set(message.id!, message.tag!)
        events.push(`request ${message.tag}`)
      })
      socket.on("framereceived", ({ payload }) => {
        const message = JSON.parse(String(payload)) as { _tag: string; requestId?: string }
        if (message._tag === "Exit") events.push(`reply ${tags.get(message.requestId!)}`)
      })
    })
    await page.goto(`${server().url}${path}`)
    await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible()
    await expect(page.getByRole("status").filter({ hasText: "Loading" })).toHaveCount(0)

    const data = ["ListProviderKinds", "ListProviders", "ListConnections", "ListCredentials"]
    const firstReply = events.findIndex((event) => data.some((tag) => event === `reply ${tag}`))
    const requestedBefore = events.slice(0, firstReply).filter((event) => event.startsWith("request "))
    expect(requestedBefore).toEqual(expect.arrayContaining(data.map((tag) => `request ${tag}`)))
  })
}

test("/settings/connections recovers after a WAN socket drop longer than the first retry delay", async ({ page }) => {
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    Effect.all([
      api.CreateConnection({
        provider: "anthropic",
        kind: "anthropic",
        settings: {
          name: "Anthropic WAN",
          baseUrl: null,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null,
          providerSettings: {}
        },
        apiKey: "sk-ant-wan-test-1234"
      }),
      api.CreateConnection({
        provider: "google",
        kind: "google",
        settings: {
          name: "Google WAN",
          baseUrl: null,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null,
          providerSettings: {}
        },
        apiKey: "AIza-wan-test-5678"
      })
    ])
  )

  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  let dropNext = false
  let outageUntil = 0
  await page.routeWebSocket(/\/rpc/, (wsRoute) => {
    if (Date.now() < outageUntil) {
      setTimeout(() => wsRoute.close({ code: 1006, reason: "WAN outage" }), 200)
      return
    }
    const upstream = wsRoute.connectToServer()
    wsRoute.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { _tag?: string; tag?: string }
      if (dropNext && parsed._tag === "Request" && parsed.tag === "ListConnections") {
        dropNext = false
        // Stay down past FailureView's first 1 s retry so the retry itself fails over WAN.
        outageUntil = Date.now() + 2_000
        setTimeout(() => wsRoute.close({ code: 1006, reason: "dropped" }), 100)
        return
      }
      setTimeout(() => upstream.send(msg), 120)
    })
    upstream.onMessage((msg) => {
      setTimeout(() => wsRoute.send(msg), 120)
    })
  })

  await page.goto(`${server().url}/bin`)
  await expect(page.getByRole("heading", { name: "Bin" })).toBeVisible()

  dropNext = true
  await page.getByRole("link", { name: "Settings" }).click()
  await expect(page.getByRole("link", { name: "Anthropic WAN" })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole("link", { name: "Google WAN" })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole("status").filter({ hasText: /^(Loading|Still loading)/ })).toHaveCount(0)
})

test("/settings/connections surfaces a retry alert during a prolonged WebSocket outage and recovers on reconnect", async ({
  page
}) => {
  await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
    api.CreateConnection({
      provider: "anthropic",
      kind: "anthropic",
      settings: {
        name: "Anthropic Reconnect",
        baseUrl: null,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null,
        providerSettings: {}
      },
      apiKey: "sk-ant-reconnect-1234"
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  let dropNext = false
  let outage = false
  await page.routeWebSocket(/\/rpc/, (wsRoute) => {
    if (outage) {
      setTimeout(() => wsRoute.close({ code: 1006, reason: "prolonged outage" }), 100)
      return
    }
    const upstream = wsRoute.connectToServer()
    wsRoute.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { _tag?: string; tag?: string }
      if (dropNext && parsed._tag === "Request" && parsed.tag === "ListConnections") {
        dropNext = false
        outage = true
        setTimeout(() => wsRoute.close({ code: 1006, reason: "dropped" }), 50)
        return
      }
      upstream.send(msg)
    })
    upstream.onMessage((msg) => wsRoute.send(msg))
  })

  await page.goto(`${server().url}/bin`)
  await expect(page.getByRole("heading", { name: "Bin" })).toBeVisible()

  dropNext = true
  await page.getByRole("link", { name: "Settings" }).click()
  // After exhausting the 5 auto-retries (~5 s), FailureView stops spinning and shows Try again.
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 15_000 })

  // Once the socket can reconnect again, rp:connected retries automatically without a click.
  outage = false
  await expect(page.getByRole("link", { name: "Anthropic Reconnect" })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0)
})

test("creating a connection waits for a brief WebSocket reconnect instead of failing", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  let currentSocket: { close: (options?: { code?: number; reason?: string }) => void } | null = null
  let outageUntil = 0
  await page.routeWebSocket(/\/rpc/, (wsRoute) => {
    if (Date.now() < outageUntil) {
      setTimeout(() => wsRoute.close({ code: 1006, reason: "brief reconnect" }), 150)
      return
    }
    currentSocket = wsRoute
    const upstream = wsRoute.connectToServer()
    wsRoute.onMessage((msg) => upstream.send(msg))
    upstream.onMessage((msg) => wsRoute.send(msg))
  })

  await page.goto(`${server().url}/settings/connections/new`)
  await chooseCustomServer(page)
  await page.getByLabel("Name", { exact: true }).fill("Reconnect Create")
  await page.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:9/v1")
  await page.getByLabel("Default model for new chats", { exact: true }).fill("test-model")

  // Drop the WebSocket right before submitting, holding reconnect for ~1.2 s while /healthz stays up.
  outageUntil = Date.now() + 1_200
  currentSocket!.close({ code: 1006, reason: "tab resume drop" })
  await page.waitForTimeout(100)

  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByRole("heading", { name: "Reconnect Create", level: 1 })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/Can't reach the server/)).toHaveCount(0)
})

test("creating a connection during a server outage shows the WebSocket failure detail", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  let currentSocket: { close: (options?: { code?: number; reason?: string }) => void } | null = null
  let outage = false
  await page.route("**/healthz", (route) => (outage ? route.abort("failed") : route.continue()))
  await page.routeWebSocket(/\/rpc/, (wsRoute) => {
    if (outage) {
      setTimeout(() => wsRoute.close({ code: 1006, reason: "server down" }), 50)
      return
    }
    currentSocket = wsRoute
    const upstream = wsRoute.connectToServer()
    wsRoute.onMessage((msg) => upstream.send(msg))
    upstream.onMessage((msg) => wsRoute.send(msg))
  })

  await page.goto(`${server().url}/settings/connections/new`)
  await chooseCustomServer(page)
  await page.getByLabel("Name", { exact: true }).fill("Outage Create")
  await page.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:9/v1")
  await page.getByLabel("Default model for new chats", { exact: true }).fill("test-model")

  outage = true
  currentSocket!.close({ code: 1006, reason: "server down" })
  await page.waitForTimeout(100)

  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByText(/Can't reach the server \(connection closed unexpectedly, code 1006/)).toBeVisible({
    timeout: 10_000
  })
})

test("creating a connection succeeds on a high-latency link that stalls keepalive past 5 seconds", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  let socketsOpened = 0
  // The form restores this user's saved draft (an earlier test may leave one); typing before
  // that slow read arrives would be refused as out of date, so wait for it first.
  const draftReads = new Set<string>()
  let draftLoaded!: () => void
  const draftRead = new Promise<void>((resolve) => (draftLoaded = resolve))
  await page.routeWebSocket(/\/rpc/, (wsRoute) => {
    socketsOpened += 1
    const upstream = wsRoute.connectToServer()
    wsRoute.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { _tag?: string; id?: string; tag?: string }
      if (parsed._tag === "Request" && parsed.tag === "GetUserDraft") draftReads.add(parsed.id!)
      // Delay Ping frames past Effect's old 5 s limit to mirror intercontinental/Tailscale jitter.
      if (parsed._tag === "Ping") {
        setTimeout(() => upstream.send(msg), 6_500)
        return
      }
      setTimeout(() => upstream.send(msg), 250)
    })
    upstream.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { _tag?: string; requestId?: string }
      setTimeout(() => {
        wsRoute.send(msg)
        if (parsed._tag === "Exit" && draftReads.has(parsed.requestId!)) draftLoaded()
      }, 250)
    })
  })

  await page.goto(`${server().url}/settings/connections/new`)
  await draftRead
  await chooseCustomServer(page)
  await page.getByLabel("Name", { exact: true }).fill("Intercontinental")
  await page.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:9/v1")
  await page.getByLabel("Default model for new chats", { exact: true }).fill("test-model")

  // Sit idle long enough to cross the old 5 s keepalive failure window before submitting.
  await page.waitForTimeout(6_500)
  await page.getByRole("button", { name: "Create connection" }).click()
  await expect(page.getByRole("heading", { name: "Intercontinental", level: 1 })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/Can't reach the server/)).toHaveCount(0)
  expect(socketsOpened).toBe(1)
})
