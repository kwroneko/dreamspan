import { openPanel } from "./support/panel.ts"
// The composer's text as a server draft (DESIGN §6.2): it survives a reload and shows in
// another tab, a send ends it, it can be undone from the server's history, and text typed just
// before the page goes leaves with it, or stays in this browser when it's too long to send.
// Then the races: a request held on its way to the server while the user goes on, each time
// text has to stay where it was typed (ARCHITECTURE §3.10).
import { expect, type Page, test } from "@playwright/test"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { Effect } from "effect"
import { typeInto } from "./support/composer.ts"
import { messageMenu } from "./support/message.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { expectTextBox } from "./support/textbox.ts"

const server = serverPerFile({ ...withAdmin, FAKE_GENERATOR_TPS: "200", FAKE_GENERATOR_TOKENS: "40" })

/** One login for the file: the server allows an address 50 in 15 minutes. */
let adminCookie: Promise<string> | null = null
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => {
  adminCookie ??= loginCookie(server(), ADMIN.handle, ADMIN.password)
  return adminCookie.then((cookie) => withCookie(server(), cookie, use))
}

const box = (page: Page) => page.getByLabel("Message", { exact: true })

/**
 * A new chat, open, and its id. Made before its first message, as the saved composer is what's
 * tested here (the Chats page's New chat makes nothing until the first send).
 */
const newChat = async (page: Page, title: string) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await admin((api) => api.CreateChat({ title }))
  await page.goto(`${server().url}/chats/${chat.id}`)
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible()
  await expect(box(page)).toBeEditable()
  return chat.id as ChatId
}

/** The composer's text on the server, of a fork (null: the current one). */
const onServer = (chatId: ChatId, forkId: ForkId | null) =>
  admin((api) => api.OpenComposer({ chatId, forkId })).then((draft) => (draft.status === "active" ? draft.content : ""))

const leaf = (chatId: ChatId) => admin((api) => api.GetChat({ chatId })).then((chat) => chat.activeLeafSlotId)

for (const [database, storeName] of [
  ["dreamspan-editor-copies", "copies"],
  ["dreamspan.message-images", "images"]
] as const) {
  test(`after Generate, a text send can finish while ${database} is busy`, async ({ page }) => {
    await newChat(page, "Busy browser storage")
    const generate = page.getByRole("button", { name: "Generate", exact: true })
    await expect(generate).toBeEnabled()
    // Hold a real write transaction across the tip change and send. Subsequent reads
    // of this store must wait, while swipes and other server calls can still proceed.
    const held = await page.evaluateHandle(
      async ({ database, storeName }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const open = indexedDB.open(database)
          open.onsuccess = () => resolve(open.result)
          open.onerror = () => reject(open.error)
        })
        const tx = db.transaction(storeName, "readwrite")
        const store = tx.objectStore(storeName)
        const keepAlive = () => {
          store.count().onsuccess = keepAlive
        }
        keepAlive()
        db.close()
        return tx
      },
      { database, storeName }
    )
    try {
      await generate.click()
      const replies = page.getByRole("article", { name: "Reply" })
      await expect(replies).toHaveCount(1)
      await expect(page.getByText("generating", { exact: true })).toHaveCount(0)
      await box(page).fill("Sent after Generate")
      const send = page.getByRole("button", { name: "Send", exact: true })
      await send.click()
      await expect(page.getByRole("article", { name: "Your message" })).toContainText("Sent after Generate")
      await expect(replies).toHaveCount(2)
      await expect(generate).toBeEnabled()
    } finally {
      await held.evaluate((tx) => tx.abort())
    }
  })
}

test("the composer's text is on the server: a reload and another tab show it, and sending ends it", async ({
  page,
  context
}) => {
  const chatId = await newChat(page, "Harbor")
  await box(page).fill("Half a thought about the harbor")
  await expect.poll(() => onServer(chatId, null)).toBe("Half a thought about the harbor")
  await page.reload()
  await expectTextBox(box(page), "Half a thought about the harbor")

  const other = await context.newPage()
  await other.goto(page.url())
  await expectTextBox(box(other), "Half a thought about the harbor")
  await other.close()

  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.getByRole("article", { name: "Your message" })).toHaveText(/Half a thought/)
  await expect(page.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 20_000 })
  // Typed while the reply came: it moves on with the chat, and stays after a reload.
  await box(page).fill("And then")
  await expect.poll(async () => onServer(chatId, null)).toBe("And then")
  await page.reload()
  await expectTextBox(box(page), "And then")
  await box(page).fill("")
  await expect.poll(async () => onServer(chatId, null)).toBe("")
  await page.reload()
  await expectTextBox(box(page), "")
})

test("typing, sending and reopening the chat moves nothing to the bin and says nothing about it", async ({ page }) => {
  const chatId = await newChat(page, "Quiet harbor")
  const opening = "The ferry leaves the harbor before dawn, lights low."
  await box(page).pressSequentially(opening.slice(0, 30), { delay: 20 })
  await expect.poll(() => onServer(chatId, null)).toBe(opening.slice(0, 30))
  await box(page).pressSequentially(opening.slice(30), { delay: 20 })
  await expect.poll(() => onServer(chatId, null)).toBe(opening)
  // The page hides and comes back as it was (the back-forward cache), sending its text as it goes.
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })))
  await box(page).press("Backspace")
  await box(page).pressSequentially(", engines humming.", { delay: 20 })
  const typed = `${opening.slice(0, -1)}, engines humming.`
  await expect.poll(() => onServer(chatId, null)).toBe(typed)
  // All of it cut, then pasted back with a line more.
  await box(page).fill("")
  await expect.poll(() => onServer(chatId, null)).toBe("")
  const sent = `${typed} Gulls follow.`
  await box(page).fill(sent)
  await expect.poll(() => onServer(chatId, null)).toBe(sent)
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.getByRole("article", { name: "Your message" })).toHaveText(/Gulls follow/)
  await expect(page.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 20_000 })
  await box(page).fill("Next")
  await expect.poll(() => onServer(chatId, null)).toBe("Next")
  await page.reload()
  await expectTextBox(box(page), "Next")
  // Nothing was lost, so nothing is in the bin, and neither the composer nor a toast mentions it.
  await expect(page.getByText(/Recovered text|moved to the bin|kept when the page closed/)).toHaveCount(0)
  await expect(page.locator("[data-toast]")).toHaveCount(0)
  const recovered = await admin((api) => api.ListRecoveredTexts({ limit: 100, before: null }))
  expect(recovered.filter((text) => text.sourceId === chatId)).toEqual([])
})

test("an earlier text comes back from the server's history", async ({ page }) => {
  const chatId = await newChat(page, "History")
  const long = "A long paragraph about the lighthouse keeper and the storm. ".repeat(5).trim()
  await box(page).fill(long)
  await expect.poll(() => onServer(chatId, null)).toBe(long)
  // Select-all and a stray key.
  await box(page).fill("x")
  await expect.poll(() => onServer(chatId, null)).toBe("x")
  await page.getByRole("button", { name: "Earlier text in this box" }).click()
  await page
    .getByRole("dialog", { name: "Earlier text" })
    .getByRole("button")
    .filter({ hasText: `${long.length} characters` })
    .click()
  await expectTextBox(box(page), long)
  await expect.poll(() => onServer(chatId, null)).toBe(long)
})

/** Records each request to /library/drafts: whether it was sent with `keepalive`. */
const recordBeacons = (page: Page) =>
  page.evaluate(() => {
    const original = window.fetch
    const sent: Array<boolean> = []
    Object.assign(window, { __beacons: sent })
    window.fetch = (input, init) => {
      if (input === "/library/drafts") sent.push(init?.keepalive === true)
      return original(input, init)
    }
  })

const beacons = (page: Page) => page.evaluate(() => (window as unknown as { __beacons: Array<boolean> }).__beacons)

test("text typed just before closing the tab leaves with it, after a warning", async ({ page }) => {
  const chatId = await newChat(page, "Closing")
  await recordBeacons(page)
  await box(page).fill("Typed in the last moment.")
  const warned = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(warned).toBe(true)
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")))
  expect(await beacons(page)).toEqual([true])
  await page.close()
  await expect.poll(() => onServer(chatId, null)).toBe("Typed in the last moment.")
})

test("text too long to send as the page goes comes back from this browser on a reload", async ({ page }) => {
  // The server never hears of the text before the page goes (a connection gone bad, say).
  let blocked = false
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      if (!(blocked && typeof data === "string" && data.includes('"SaveComposer"'))) upstream.send(data)
    })
  })
  const chatId = await newChat(page, "Long")
  page.on("dialog", (dialog) => void dialog.accept())
  const long = "y".repeat(70_000)
  blocked = true
  await box(page).fill(long)
  await page.waitForTimeout(1000)
  expect(await onServer(chatId, null)).toBe("")
  blocked = false
  await page.reload()
  // Back in the box as it was typed, which needs no word.
  await expectTextBox(box(page), long)
  await expect.poll(() => onServer(chatId, null)).toBe(long)
})

// --- Races

/** Sends `content` under `parent` (a branch when it isn't the leaf), and returns its slot. */
const send = (api: Client, chatId: ChatId, parent: SlotId | null, content: string, branch = false) =>
  Effect.map(sendIn(api, chatId, parent, content, branch), (sent) => sent.slot)

/** Sends as `send` does, and returns its slot and the fork it went to. */
const sendIn = (api: Client, chatId: ChatId, parent: SlotId | null, content: string, branch = false) =>
  Effect.map(api.SendMessage({ chatId, parentSlotId: parent, branch, content }), (result: SendResult) => {
    if (result._tag !== "Posted") throw new Error("expected it to post")
    return { slot: result.entry.slotId, fork: result.chat.currentForkId! }
  })

/**
 * Holds the first `tag` request the page sends once armed (and `when` its payload), until
 * released. Set up before the page opens.
 */
const holdRequest = async (
  page: Page,
  tag: string,
  when: (payload: Record<string, unknown>) => boolean = () => true
) => {
  let armed = false
  let held: (() => void) | null = null
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      if (armed && held === null && typeof data === "string") {
        const message = JSON.parse(data) as { tag?: string; payload?: Record<string, unknown> }
        if (message.tag === tag && when(message.payload ?? {})) {
          held = () => upstream.send(data)
          return
        }
      }
      upstream.send(data)
    })
  })
  return {
    arm: () => void (armed = true),
    held: () => held !== null,
    release: () => held!()
  }
}

const message = (page: Page, text: string) =>
  page.getByRole("article", { name: "Your message" }).filter({ hasText: text })

const replied = (page: Page) =>
  expect(page.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 20_000 })

test("Chat actions can copy debug info before submit and after a fast reply without a slow notice", async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const hold = await holdRequest(page, "GetComposerImages")
  hold.arm()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string) => {
          document.documentElement.dataset.copied = value
        }
      }
    })
  })
  const id = await newChat(page, "Private title canary")
  await expect.poll(hold.held).toBe(true)
  await box(page).fill("Private message canary")
  const send = page.getByRole("button", { name: "Send", exact: true })
  await expect(send).toBeDisabled()
  await box(page).press("Control+Enter")
  const openReport = async () => {
    await expect(page.getByRole("button", { name: "Copy debug info" })).toHaveCount(0)
    await page.getByRole("button", { name: "Chat actions" }).click()
    await page.getByRole("menuitem", { name: /Debug info/ }).click()
    return page.getByRole("dialog", { name: "Debug info", exact: true })
  }
  // With the attachment read still pending, opening the report needs no further network access.
  await page.route("**/*", (route) => route.abort())
  const dialog = await openReport()
  const preview = dialog.locator("pre")
  await expect(preview).toContainText("Waiting for attachments")
  await expect(preview).toContainText("Blocked Enter")
  await expect(preview).toContainText("No composer submission recorded")
  await page.unroute("**/*")
  hold.release()
  await expect
    .poll(async () => {
      await dialog.getByRole("button", { name: "Refresh" }).click()
      return preview.textContent()
    })
    .toContain("Composer: Ready")
  await page.keyboard.press("Escape")
  await send.click()
  await expect(message(page, "Private message canary")).toBeVisible()
  await expect(page.getByRole("article", { name: "Reply" })).toHaveCount(1)
  await replied(page)
  await openReport()
  await expect(preview).toContainText("Action Send")
  await expect(preview).toContainText("ms Generate")
  await expect(preview).toContainText("Stream")
  await expect(preview).toContainText("Last server check")
  const report = await preview.textContent()
  expect(report).not.toContain("canary")
  expect(report).not.toContain(id)
  expect(report).not.toContain(server().url)
  await dialog.getByRole("button", { name: "Copy debug info" }).click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.copied)).toBe(report)
})

for (const tag of ["SaveComposer", "SendMessage", "Generate"] as const) {
  test(`a delayed ${tag} offers a private debug report during and after the wait`, async ({ page }) => {
    const hold = await holdRequest(page, tag)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (value: string) => {
            document.documentElement.dataset.copied = value
          }
        }
      })
    })
    if (tag === "Generate") await page.setViewportSize({ width: 390, height: 844 })
    const chatId = await newChat(page, "Private title canary")
    const copy = page.getByRole("button", { name: "Copy debug info" })
    const copied = () => page.evaluate(() => document.documentElement.dataset.copied)
    await expect(copy).toHaveCount(0)
    hold.arm()
    if (tag !== "Generate") {
      await box(page).fill("Private message canary")
      if (tag === "SaveComposer") await expect.poll(hold.held).toBe(true)
      await page.getByRole("button", { name: "Send", exact: true }).click()
    } else await page.getByRole("button", { name: "Generate", exact: true }).click()
    await expect.poll(hold.held).toBe(true)
    await expect(copy).toBeVisible()
    await copy.click()
    await expect.poll(copied).toContain("pending")
    const pending = await copied()
    expect(pending).toContain(`ms ${tag} (`)
    expect(pending).toMatch(new RegExp(`Tab chat RPCs pending: .*${tag} [0-9]+ms`))
    expect(pending).toContain("Last server check")
    if (tag === "SaveComposer") {
      expect(pending).toContain("Draft queue")
      expect(pending).not.toContain("SendMessage")
    }
    expect(pending).not.toContain(chatId)
    expect(pending).not.toContain("canary")
    hold.release()
    await expect(page.getByText("Your last slow request finished.")).toBeVisible()
    await copy.click()
    await expect.poll(copied).toContain("finished")
    const complete = await copied()
    expect(complete).toContain("ms Posted")
    expect(complete).toMatch(/server ms: prepare=\d+ write=\d+ start=\d+ publish=\d+/)
    expect(complete).not.toContain(chatId)
    expect(complete).not.toContain("canary")
    expect(complete).not.toContain(server().url)
    if (tag === "Generate") {
      await page.evaluate(() => {
        navigator.clipboard.writeText = async () => {
          throw new Error("Clipboard denied")
        }
        document.execCommand = () => false
      })
      await copy.click()
      await expect(page.getByText("Clipboard unavailable.", { exact: false })).toBeVisible()
      const manual = page.locator("pre").filter({ hasText: "Dreamspan composer" })
      await expect(manual).toContainText(
        complete!.slice(complete!.indexOf("Dreamspan composer"), complete!.indexOf("Last server check")).trim()
      )
      await expect(manual).toContainText("Slow Generate")
      await expect(manual).not.toContainText("canary")
    }
    await page.getByRole("button", { name: "Dismiss debug info" }).click()
    await expect(copy).toHaveCount(0)
  })
}

test("a send takes the text as it was at the click; typing while it's saved is the next message", async ({ page }) => {
  const save = await holdRequest(page, "SaveComposer")
  const chatId = await newChat(page, "Typing on")
  const long = "This is the message as it was when Send was clicked. ".repeat(10).trim()
  await box(page).fill(long)
  save.arm()
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect.poll(save.held).toBe(true)
  await box(page).fill("x")
  save.release()
  await expect(message(page, "This is the message")).toContainText(long)
  await replied(page)
  await expectTextBox(box(page), "x")
  await expect.poll(async () => onServer(chatId, null)).toBe("x")
})

test("a send whose branch changed before it went isn't sent, and stays in that branch's composer", async ({ page }) => {
  const setup = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Switched" })
      const root = yield* send(api, chat.id, null, "root")
      const a = (yield* sendIn(api, chat.id, root, "branch A")).fork
      const b = (yield* sendIn(api, chat.id, root, "branch B", true)).fork
      yield* typeInto(api, chat.id, a, "saved draft A")
      yield* typeInto(api, chat.id, b, "saved draft B")
      return { chatId: chat.id, a, b }
    })
  )
  const save = await holdRequest(page, "SaveComposer")
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${setup.chatId}`)
  await expectTextBox(box(page), "saved draft B")
  save.arm()
  await box(page).fill("new typing for B")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect.poll(save.held).toBe(true)
  await page.getByRole("button", { name: "Previous branch" }).click()
  await expect(message(page, "branch A")).toBeVisible()
  save.release()
  await expect(page.getByRole("alert")).toContainText("The branch changed before this was sent")
  await expectTextBox(box(page), "saved draft A")
  await expect.poll(() => onServer(setup.chatId, setup.b)).toBe("new typing for B")
  expect(await onServer(setup.chatId, setup.a)).toBe("saved draft A")
  await expect(message(page, "new typing for B")).toHaveCount(0)
})

test("a tab that typed nothing takes another tab's newer text when the leaf moves on", async ({ page }) => {
  const setup = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Idle" })
      const root = yield* send(api, chat.id, null, "root")
      return { chatId: chat.id, root, draft: yield* typeInto(api, chat.id, null, "alpha") }
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${setup.chatId}`)
  await expectTextBox(box(page), "alpha")
  const appended = await admin((api) =>
    Effect.gen(function* () {
      yield* typeInto(api, setup.chatId, null, "alpha plus", setup.draft)
      return yield* send(api, setup.chatId, setup.root, "from the other tab")
    })
  )
  await expect(message(page, "from the other tab")).toBeVisible()
  await expectTextBox(box(page), "alpha plus")
  await page.waitForTimeout(1000)
  void appended
  expect(await onServer(setup.chatId, null)).toBe("alpha plus")
})

test("going through branches quickly saves each text on the branch it was typed on", async ({ page }) => {
  const setup = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Quick" })
      const root = yield* send(api, chat.id, null, "common root")
      const a = (yield* sendIn(api, chat.id, root, "branch A")).fork
      const b = (yield* sendIn(api, chat.id, root, "branch B", true)).fork
      yield* send(api, chat.id, root, "branch C", true)
      return { chatId: chat.id, a, b }
    })
  )
  const open = await holdRequest(page, "OpenComposer", (payload) => payload.forkId === setup.b)
  open.arm()
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  // On branch A's fork, which isn't the current one.
  await page.goto(`${server().url}/chats/${setup.chatId}?fork=${setup.a}`)
  await expect(box(page)).toBeEditable()
  await box(page).fill("unsaved typing for A")
  await page.getByRole("button", { name: "Next branch" }).click()
  await expect.poll(open.held).toBe(true)
  await expect(page.getByRole("group", { name: "Branches: 2 of 3" })).toBeVisible()
  await page.getByRole("button", { name: "Next branch" }).click()
  await expect(page.getByRole("group", { name: "Branches: 3 of 3" })).toBeVisible()
  open.release()
  await expect(box(page)).toBeEditable()
  await expectTextBox(box(page), "")
  expect(await onServer(setup.chatId, setup.a)).toBe("unsaved typing for A")
  expect(await onServer(setup.chatId, setup.b)).toBe("")
})

test("a send that another tab typed past keeps that tab's text in the composer", async ({ page }) => {
  const sending = await holdRequest(page, "SendMessage")
  const chatId = await newChat(page, "Past")
  await box(page).fill("text sent from this tab")
  await expect.poll(() => onServer(chatId, null)).toBe("text sent from this tab")
  sending.arm()
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect.poll(sending.held).toBe(true)
  const newer = "newer text typed in another tab"
  await admin((api) => typeInto(api, chatId, null, newer))
  sending.release()
  await expect(message(page, "text sent from this tab")).toBeVisible()
  await replied(page)
  await expectTextBox(box(page), newer)
  await page.waitForTimeout(1000)
  expect(await onServer(chatId, null)).toBe(newer)
})

test("text typed while an earlier text is being restored stays, on top of it", async ({ page }) => {
  const restore = await holdRequest(page, "RestoreComposer")
  const chatId = await newChat(page, "Restoring")
  const long = "A long paragraph about the lighthouse keeper and the storm. ".repeat(5).trim()
  await box(page).fill(long)
  await expect.poll(() => onServer(chatId, null)).toBe(long)
  await box(page).fill("x")
  await expect.poll(() => onServer(chatId, null)).toBe("x")
  restore.arm()
  await page.getByRole("button", { name: "Earlier text in this box" }).click()
  await page
    .getByRole("dialog", { name: "Earlier text" })
    .getByRole("button")
    .filter({ hasText: `${long.length} characters` })
    .click()
  await expect.poll(restore.held).toBe(true)
  await box(page).fill("x, and typed on")
  restore.release()
  await expect.poll(() => onServer(chatId, null)).toBe("x, and typed on")
  await expectTextBox(box(page), "x, and typed on")
})

test("going back to a branch's tip shows its own composer, not the one typed in on the way", async ({ page }) => {
  const chatId = await newChat(page, "Back")
  await box(page).fill("a message made in this tab")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(message(page, "a message made in this tab")).toBeVisible()
  await replied(page)
  await box(page).fill("draft at the tip")
  await expect.poll(async () => onServer(chatId, null)).toBe("draft at the tip")
  await messageMenu(message(page, "a message made in this tab"), "Branch from here")
  await expect(box(page)).toBeEditable()
  await box(page).fill("draft for a branch from the first message")
  // Back goes to the fork it was made from.
  await page.goBack()
  await expect(message(page, "a message made in this tab")).toBeVisible()
  await expect(box(page)).toBeEditable()
  await expectTextBox(box(page), "draft at the tip")
})

test("starting a branch copies the composer into it", async ({ page }) => {
  const setup = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Copied" })
      const root = yield* send(api, chat.id, null, "root to branch from")
      const tip = yield* sendIn(api, chat.id, root, "the current end")
      yield* typeInto(api, chat.id, null, "half typed continuation")
      return { chatId: chat.id, root, tip: tip.fork }
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${setup.chatId}`)
  await expectTextBox(box(page), "half typed continuation")
  await messageMenu(message(page, "root to branch from"), "Branch from here")
  await expect(box(page)).toBeEditable()
  await expectTextBox(box(page), "half typed continuation")
  // In the fork made, which is the current one now.
  expect(await onServer(setup.chatId, null)).toBe("half typed continuation")
  // A copy: the fork it came from keeps its own.
  expect(await onServer(setup.chatId, setup.tip)).toBe("half typed continuation")
})

test("closing while a send is out keeps what was typed after it", async ({ page }) => {
  // Once the send leaves, nothing more comes back from the server before the page goes.
  let armed = false
  let cut = false
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => {
      if (armed && typeof data === "string" && (JSON.parse(data) as { tag?: string }).tag === "SendMessage") cut = true
      upstream.send(data)
    })
    upstream.onMessage((data) => {
      if (!cut) socket.send(data)
    })
  })
  const chatId = await newChat(page, "Closing mid-send")
  await box(page).fill("the first message")
  await expect.poll(() => onServer(chatId, null)).toBe("the first message")
  armed = true
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect.poll(() => cut).toBe(true)
  await box(page).fill("the next message")
  await expect.poll(() => leaf(chatId)).not.toBeNull()
  // Without this browser's copy, as on another device: the request sent as the page goes keeps it.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open("dreamspan-editor-copies", 1)
        request.onsuccess = () => {
          const transaction = request.result.transaction("copies", "readwrite")
          transaction.objectStore("copies").clear()
          transaction.oncomplete = () => resolve()
        }
      })
  )
  page.on("dialog", (dialog) => void dialog.accept())
  armed = false
  cut = false
  await page.reload()
  await expectTextBox(box(page), "the next message")
  expect(await onServer(chatId, null)).toBe("the next message")
})

test("a copy this browser kept of another chat's composer is saved when a composer opens", async ({ page }) => {
  const setup = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Elsewhere" })
      return { chatId: chat.id, draft: yield* typeInto(api, chat.id, null, "on the server"), user: yield* api.Whoami() }
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats`)
  const { draft } = setup
  await page.evaluate(
    (copy) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open("dreamspan-editor-copies", 1)
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore("copies", { keyPath: "key" })
          store.createIndex("userId", "userId")
          store.createIndex("ref", ["userId", "refId"])
        }
        request.onsuccess = () => {
          const db = request.result
          const transaction = db.transaction("copies", "readwrite")
          transaction.objectStore("copies").put({ ...copy, key: copy.save.payload.operationId, ancestors: [] })
          transaction.oncomplete = () => {
            db.close()
            resolve()
          }
        }
      }),
    {
      userId: setup.user.id,
      refId: `composer:${setup.chatId}`,
      field: draft.id,
      content: "kept in this browser",
      save: {
        kind: "composer",
        payload: {
          chatId: setup.chatId,
          draftId: draft.id,
          content: "kept in this browser",
          rowVersion: draft.rowVersion,
          session: draft.session,
          next: false,
          operationId: crypto.randomUUID()
        }
      },
      // From a page closed a while ago, before the server had it.
      at: Date.now() - 60_000
    }
  )
  await newChat(page, "Somewhere else")
  await expect.poll(() => onServer(setup.chatId, null)).toBe("kept in this browser")
})

test("a reply waiting on an editor can be cancelled without sending later", async ({ page }) => {
  const hold = await holdRequest(page, "SaveEditorDraft")
  const id = await newChat(page, "Slow editor")
  const notes = await openPanel(page, "Notes")
  await notes
    .getByRole("region", { name: "This chat's notes" })
    .getByRole("button", { name: "Add note", exact: true })
    .click()
  const note = notes.getByRole("region", { name: "Note Note" })
  hold.arm()
  await note.getByRole("textbox", { name: /^Text of/ }).fill("Private note canary")
  await expect.poll(hold.held).toBe(true)
  await box(page).fill("Pending message")
  const send = page.getByRole("button", { name: "Send", exact: true })
  await send.click()
  await expect(page.getByRole("button", { name: "Copy debug info" })).toBeVisible()
  await page.getByRole("button", { name: "Chat actions" }).click()
  await page.getByRole("menuitem", { name: /Debug info/ }).click()
  const preview = page.getByRole("dialog", { name: "Debug info", exact: true }).locator("pre")
  await expect(preview).toContainText("pending: text editors")
  await expect(preview).toContainText(/Tab chat RPCs pending: .*SaveEditorDraft \d+ms/)
  await expect(preview).not.toContainText("canary")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("button", { name: "Cancel send" })).toBeVisible()
  await page.getByRole("button", { name: "Dismiss debug info" }).click()
  await page.getByRole("button", { name: "Chat actions" }).click()
  await page.getByRole("menuitem", { name: /Debug info/ }).click()
  await page
    .getByRole("dialog", { name: "Debug info", exact: true })
    .getByRole("button", { name: "Cancel send" })
    .click()
  await expectTextBox(box(page), "Pending message")
  await expect(send).toBeEnabled()
  hold.release()
  await box(page).fill("Second attempt")
  await send.click()
  await expect(message(page, "Second attempt")).toBeVisible()
  await replied(page)
  expect(await leaf(id)).not.toBeNull()
  await expect(page.getByRole("article", { name: "Your message" })).toHaveCount(1)
})

test("a disabled phone composer offers a report and keeps the stalled request after recovery", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const hold = await holdRequest(page, "GetComposerImages")
  hold.arm()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string) => {
          document.documentElement.dataset.copied = value
        }
      }
    })
  })
  const id = await newChat(page, "Private canary")
  await expect.poll(hold.held).toBe(true)
  await box(page).fill("Private canary")
  const send = page.getByRole("button", { name: "Send", exact: true })
  await expect(send).toBeDisabled()
  await expect(page.getByText("Still preparing the message box.")).toBeVisible()
  const copy = page.getByRole("button", { name: "Copy debug info" })
  await expect(copy).toBeInViewport()
  hold.release()
  await expect(send).toBeEnabled()
  await expect(page.getByText("Your last slow request finished.")).toBeVisible()
  await copy.click()
  const copied = () => page.evaluate(() => document.documentElement.dataset.copied)
  await expect.poll(copied).toContain("Slow Composer setup")
  const report = await copied()
  expect(report).toMatch(/Slow Composer setup.*Waiting for attachments/)
  expect(report).toMatch(/Tab chat RPCs pending: .*GetComposerImages \d+ms/)
  expect(report).toContain("Composer: Ready")
  expect(report).not.toContain("canary")
  expect(report).not.toContain(id)
  await page.getByRole("button", { name: "Dismiss debug info" }).click()
  await expect(copy).toHaveCount(0)
})
