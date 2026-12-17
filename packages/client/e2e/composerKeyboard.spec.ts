// Synthetic replies only: keyboard controls must preserve drafts and share visible actions.
import { devices, expect, test } from "@playwright/test"
import { Effect } from "effect"
import { typeInto } from "./support/composer.ts"
import { startContinueProvider } from "./support/continueProvider.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { expectTextBox } from "./support/textbox.ts"

const server = serverPerFile(withAdmin)
let provider: Awaited<ReturnType<typeof startContinueProvider>>
test.beforeAll(async () => {
  provider = await startContinueProvider()
})
test.afterAll(async () => {
  await provider.stop()
})
let cookie: Promise<string> | null = null
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => {
  cookie ??= loginCookie(server(), ADMIN.handle, ADMIN.password)
  return cookie.then((value) => withCookie(server(), value, use))
}

test("composer undo belongs to the branch draft where the text was typed", async ({ page }) => {
  const { chat, root, fork } = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Composer undo" })
      const root = chat.currentForkId!
      const sent = yield* api.SendMessage({
        chatId: chat.id,
        forkId: root,
        parentSlotId: null,
        branch: false,
        content: "The fork point",
        reply: false
      })
      if (sent._tag !== "Posted") throw new Error("Expected a posted message")
      const { fork } = yield* api.CreateFork({ chatId: chat.id, fromForkId: root, atSlotId: sent.entry.slotId })
      yield* api.NameFork({ forkId: fork.id, name: "Existing draft branch" })
      yield* typeInto(api, chat.id, fork.id, "abcdef")
      return { chat, root, fork }
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chat.id}?fork=${root}`)
  const box = page.getByTestId("composer")
  await expect(box).toBeEditable()
  await box.focus()
  await page.keyboard.insertText("abc")
  await expectTextBox(box, "abc")

  await page.getByRole("button", { name: /^Branch:.*switch branch$/ }).click()
  await page
    .getByRole("dialog", { name: "Branches of this chat" })
    .getByRole("link", { name: /^Existing draft branch/ })
    .click()
  await expectTextBox(box, "abcdef")
  await box.press("ControlOrMeta+z")
  await expectTextBox(box, "abcdef")
  expect((await admin((api) => api.OpenComposer({ chatId: chat.id, forkId: fork.id }))).content).toBe("abcdef")
})

test("quick guidance toggles keep the selection when focus returns to the composer", async ({ page }) => {
  const chat = await admin((api) => api.CreateChat({ title: "Composer selection" }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chat.id}`)
  const box = page.getByTestId("composer")
  const toggle = page.getByRole("switch", { name: "Guidance", exact: true })
  await expect(toggle).toBeEnabled()
  await box.fill("Selected draft text")
  await box.press("ControlOrMeta+a")
  await box.evaluate(async (editor) => {
    const toggle = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Guidance"]')!
    for (const type of ["pointerdown", "pointerup"])
      editor.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true, pointerId: 1 }))
    toggle.focus()
    toggle.click()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    editor.focus()
  })
  await expect(toggle).toHaveAttribute("aria-checked", "true")
  await page.keyboard.insertText("Replacement")
  await expectTextBox(box, "Replacement")
})

test("mobile composer lives in light DOM with prose autocorrect and touch tap focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const chat = await admin((api) => api.CreateChat({ title: "Mobile composer" }))
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chat.id}`)
  const box = page.getByTestId("composer")
  await expect(box).toBeEditable()

  // Light DOM with prose autocorrect/autocapitalize attributes and no injected `<style>` tags.
  const attrs = await box.evaluate((element) => ({
    inLightDom: element.getRootNode() === document,
    contenteditable: element.getAttribute("contenteditable"),
    spellcheck: element.getAttribute("spellcheck"),
    autocorrect: element.getAttribute("autocorrect"),
    autocapitalize: element.getAttribute("autocapitalize"),
    writingsuggestions: element.getAttribute("writingsuggestions"),
    injectedStyles: document.querySelectorAll("style").length,
    adoptedSheets: document.adoptedStyleSheets.length
  }))
  expect(attrs).toEqual({
    inLightDom: true,
    contenteditable: "true",
    spellcheck: "true",
    autocorrect: "on",
    autocapitalize: "sentences",
    writingsuggestions: "true",
    injectedStyles: 0,
    adoptedSheets: expect.any(Number)
  })
  expect(attrs.adoptedSheets).toBeGreaterThan(0)

  // Tapping the composer text wrapper's padding focuses the editor.
  await page.locator("body").click({ position: { x: 10, y: 10 } })
  const wrapper = page.locator('[data-testid="composer-box"] > div:has([data-composer-text])')
  await wrapper.click({ position: { x: 2, y: 2 } })
  await expect(box).toBeFocused()

  // Touch focus arrives after pointerup: a touch tap places the caret where tapped instead of
  // snapping back to the previous selection.
  await box.fill("hello world")
  await box.press("ControlOrMeta+End")
  await page.getByRole("switch", { name: "Guidance", exact: true }).focus()
  await expect(box).not.toBeFocused()
  await box.evaluate((editor) => {
    const line = editor.querySelector(".cm-line")!
    const text = line.firstChild!
    editor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, pointerType: "touch" }))
    editor.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 7, pointerType: "touch" }))
    const selection = document.getSelection()!
    const range = document.createRange()
    range.setStart(text, 2)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    editor.focus()
  })
  await expect(box).toBeFocused()
  await page.keyboard.insertText("X")
  await expectTextBox(box, "heXllo world")
})

test("a real touch tap on a phone focuses the composer, places its caret and keeps themes mounted", async ({
  browser
}) => {
  const chat = await admin((api) => api.CreateChat({ title: "Touch composer" }))
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2
  })
  const page = await context.newPage()
  try {
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.goto(`${server().url}/chats/${chat.id}`)
    const box = page.getByTestId("composer")
    await expect(box).toBeEditable()
    // The editor's themes reach it through document.adoptedStyleSheets (CodeEditorView's
    // mountStyles redirect): the base theme lays the editor out as a column, the bare composer
    // theme pads the content (0.5rem) and not the lines (the base theme's would be 6px). None of
    // it holds if style-mod fell back to a (CSP-refused) `<style>` element.
    const styles = await box.evaluate((element) => ({
      editor: getComputedStyle(element.closest(".cm-editor")!).flexDirection,
      content: getComputedStyle(element).paddingLeft,
      line: getComputedStyle(element.querySelector(".cm-line")!).paddingLeft,
      injected: document.querySelectorAll("style").length,
      adopted: [...document.adoptedStyleSheets].some((sheet) =>
        [...sheet.cssRules].some((rule) => rule.cssText.includes(".cm-content"))
      )
    }))
    expect(styles).toEqual({ editor: "column", content: "8px", line: "0px", injected: 0, adopted: true })

    // A tap opens the keyboard only if it focuses the contenteditable itself.
    await box.tap()
    await expect(box).toBeFocused()
    await page.keyboard.insertText("hello world")
    await expectTextBox(box, "hello world")

    // Away and back: the tap's own caret, not the old one at the end.
    await page.getByRole("heading", { level: 1 }).tap()
    await expect(box).not.toBeFocused()
    const at = await box.evaluate((element) => {
      const text = element.querySelector(".cm-line")!.firstChild!
      const range = document.createRange()
      range.setStart(text, 2)
      range.setEnd(text, 2)
      const rect = range.getBoundingClientRect()
      const own = element.getBoundingClientRect()
      return { x: rect.left - own.left + 1, y: rect.top - own.top + rect.height / 2 }
    })
    await box.tap({ position: at })
    await expect(box).toBeFocused()
    await page.keyboard.insertText("X")
    await expectTextBox(box, "heXllo world")
  } finally {
    await context.close()
  }
})

const setup = (human = false) =>
  admin((api) =>
    Effect.gen(function* () {
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Keyboard fixture",
          baseUrl: provider.baseUrl,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        }
      })
      const model = yield* api.AddUserModel({
        connectionId: connection.id,
        key: "native-prefill",
        overrides: { prefill: "assistant" }
      })
      yield* api.SetGenerationDefaults({
        defaults: { model: { connection: connection.id, model: model.id }, preset: null }
      })
      const chat = yield* api.CreateChat({ title: "Keyboard fixture" })
      const sent = human
        ? yield* api.SendMessage({ chatId: chat.id, parentSlotId: null, branch: false, content: "Human fixture" })
        : null
      yield* api.Generate({
        chatId: chat.id,
        parentSlotId: sent?._tag === "Posted" ? sent.entry.slotId : null,
        branch: false
      })
      return chat
    })
  )

test("Alt+Enter continues without sending or consuming composer text, including guidance", async ({ page }) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await setup()
  // Delay both ways the capability can arrive, so completion alone cannot make the
  // shortcut ready. Releasing after the keypress reproduces the next-context race.
  let holdContext = true
  const held: Array<() => void> = []
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    const contextReads = new Set<number>()
    socket.onMessage((data) => {
      if (typeof data === "string") {
        const frame = JSON.parse(data)
        if (frame.tag === "GetNextContext") contextReads.add(frame.id)
      }
      upstream.send(data)
    })
    upstream.onMessage((data) => {
      if (
        holdContext &&
        typeof data === "string" &&
        (contextReads.has(JSON.parse(data).requestId) || data.includes('"_tag":"Cache"'))
      )
        held.push(() => socket.send(data))
      else socket.send(data)
    })
  })
  await page.goto(`${server().url}/chats/${chat.id}`)
  const reply = page.getByRole("article").last()
  await expect(reply.locator(".markdown").last()).toContainText("The ledger")
  await expect(reply.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 30_000 })
  for (const guidance of [false, true]) {
    if (guidance) await page.getByRole("switch", { name: "Guidance", exact: true }).click()
    const box = page.getByTestId("composer")
    await box.fill("UNSENT SYNTHETIC DRAFT")
    const requests = provider.requests.length
    await box.press("Alt+Enter")
    if (!guidance) {
      // The action must resume on readiness without another keypress.
      holdContext = false
      for (const release of held) release()
    }
    await expect.poll(() => provider.requests.length).toBe(requests + 1)
    expect(JSON.stringify(provider.requests.at(-1))).not.toContain("UNSENT SYNTHETIC DRAFT")
    expect(provider.requests.at(-1)!.messages.at(-1)!.role).toBe("assistant")
    await expectTextBox(box, "UNSENT SYNTHETIC DRAFT")
    await expect(page.getByRole("article")).toHaveCount(1)
    await expect(reply.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 30_000 })
  }
})

test("editing, saving and version arrows share visible actions and ignore typing, IME and dialogs", async ({
  page
}) => {
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await setup(true)
  await page.goto(`${server().url}/chats/${chat.id}`)
  const box = page.getByTestId("composer")
  const reply = page.getByRole("article").last()
  await expect(reply.locator(".markdown").last()).toContainText("The ledger")
  await expect(reply.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 30_000 })
  await box.fill("typing")
  await box.press("ArrowUp")
  await box.press("Control+ArrowUp")
  await box.press("ArrowRight")
  await expect(page.getByRole("textbox", { name: "Message text", exact: true })).toHaveCount(0)
  await box.fill("")
  await box.dispatchEvent("keydown", { key: "ArrowUp", isComposing: true })
  await expect(page.getByRole("textbox", { name: "Message text", exact: true })).toHaveCount(0)
  await box.press("ArrowUp")
  const editor = page.getByRole("textbox", { name: "Message text", exact: true })
  await expect(editor).toBeVisible()
  await expect(reply.getByRole("button", { name: "Save", exact: true })).toBeVisible()
  await editor.fill("Edited synthetic reply")
  await editor.press("Control+Enter")
  await expect(editor).toHaveCount(0)
  await expect(reply.locator(".markdown").last()).toContainText("Edited synthetic reply")
  await box.press("Control+ArrowUp")
  await expect(
    page.getByRole("article").first().getByRole("textbox", { name: "Message text", exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await box.focus()
  await box.blur()
  await page.keyboard.press("ArrowLeft")
  await expect(reply.locator(".markdown").last()).toContainText("The ledger")
  await page.keyboard.press("ArrowRight")
  await expect(reply.locator(".markdown").last()).toContainText("Edited synthetic reply")
  const requests = provider.requests.length
  await page.keyboard.press("ArrowRight")
  await expect.poll(() => provider.requests.length).toBe(requests + 1)
  await expect(reply.getByText("generating", { exact: true })).toHaveCount(0, { timeout: 30_000 })
  await reply.getByRole("button", { name: /choose a swipe/ }).click()
  const dialog = page.getByRole("dialog", { name: /Swipes of message/ })
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Alt+Enter")
  await expect.poll(() => provider.requests.length).toBe(requests + 1)
  await page.keyboard.press("Escape")
})

test("Enter sends is visible, persists and controls saved and pending composers", async ({ page }) => {
  test.setTimeout(120_000)
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await setup()
  await page.goto(`${server().url}/settings/interface`)
  await page.getByRole("radio", { name: /^Never/ }).click()
  await expect.poll(async () => (await admin((api) => api.GetDisplayPrefs({}))).enterSends).toBe("never")
  await page.reload()
  await expect(page.getByRole("radio", { name: /^Never/ })).toBeChecked()
  const card = await admin((api) => api.CreateCard({ label: "Keyboard pending", name: "Keyboard pending" }))
  for (const url of [`/chats/${chat.id}`, `/cards/${card.entityId}/chat`]) {
    await page.goto(`${server().url}${url}`)
    const box = page.getByTestId("composer")
    await expect(box).toBeEditable()
    await box.fill("first line")
    await box.press("Enter")
    await expectTextBox(box, "first line\n")
    await box.press("Alt+Enter") // Pending chats have nothing to continue; never send the draft.
    await expectTextBox(box, "first line\n")
    await box.press("Control+Enter")
    await expect(page.getByRole("article").filter({ hasText: "first line" })).toBeVisible()
    await expectTextBox(page.getByTestId("composer"), "")
  }
  await page.goto(`${server().url}/settings/interface`)
  await page.getByRole("radio", { name: /^Automatic/ }).click()
})

test("edit-own and version shortcuts follow the cast like the visible message controls", async ({ page }) => {
  test.setTimeout(120_000)
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await setup()
  await page.goto(`${server().url}/chats/${chat.id}`)
  await expect(page.getByRole("article").last().getByText("generating", { exact: true })).toHaveCount(0)
  const character = await admin((api) =>
    Effect.gen(function* () {
      const persona = yield* api.CreateCard({ label: "Keyboard persona", name: "Keyboard persona" })
      const character = yield* api.CreateCard({ label: "Keyboard character", name: "Keyboard character" })
      for (const card of [persona, character])
        yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: card.entityId } })
      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: null,
        change: { _tag: "PlayedByMe", entityIds: [persona.entityId] }
      })
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 1 })
      yield* api.Generate({
        chatId: chat.id,
        parentSlotId: path.entries.at(-1)!.slotId,
        branch: false,
        speakerEntityId: persona.entityId
      })
      return character
    })
  )
  await expect(page.getByRole("article")).toHaveCount(2)
  await expect(page.getByRole("article").last().getByText("generating", { exact: true })).toHaveCount(0)
  await admin((api) =>
    Effect.gen(function* () {
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 1 })
      yield* api.SendMessage({
        chatId: chat.id,
        parentSlotId: path.entries.at(-1)!.slotId,
        branch: false,
        speakerEntityId: character.entityId,
        content: "A human-written character turn"
      })
    })
  )
  await expect(page.getByRole("article")).toHaveCount(3)
  const own = page.getByRole("article").nth(1)
  const last = page.getByRole("article").last()
  await expect(own).toHaveAccessibleName("Your message")
  await expect(last).toHaveAccessibleName("Reply")
  const box = page.getByTestId("composer")
  await box.press("Control+ArrowUp")
  await expect(own.getByRole("textbox", { name: "Message text", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await box.focus()
  await box.blur()
  const requests = provider.requests.length
  await page.keyboard.press("ArrowRight")
  await expect.poll(() => provider.requests.length).toBe(requests + 1)
  await expect(last.getByText("generating", { exact: true })).toHaveCount(0)
  await expect(last.locator(".markdown").last()).toContainText("The ledger")
  // The persona turn must still be editable after it falls outside the initial 60-row window.
  await admin((api) =>
    Effect.gen(function* () {
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 1 })
      let parentSlotId = path.entries.at(-1)!.slotId
      for (let i = 0; i < 65; i++) {
        const sent = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId,
          branch: false,
          speakerEntityId: character.entityId,
          content: `Synthetic character turn ${i}`
        })
        if (sent._tag !== "Posted") throw new Error("Expected a posted fixture turn")
        parentSlotId = sent.entry.slotId
      }
    })
  )
  await page.reload()
  await expect(page.getByRole("article").filter({ hasText: "Keyboard persona" })).toHaveCount(0)
  // The absence assertion also succeeds before the path/cast has loaded after a reload.
  // Wait for the character role, as in the first shortcut check above.
  await expect(page.getByRole("article").last()).toHaveAccessibleName("Reply")
  await box.press("Control+ArrowUp")
  await expect(
    page
      .getByRole("article", { name: "Your message", exact: true })
      .filter({ hasText: "Keyboard persona" })
      .getByRole("textbox", { name: "Message text", exact: true })
  ).toBeVisible()
})

test("composer and Enter sends display at desktop and phone widths in both themes", async ({ page }) => {
  test.skip(!process.env.RP_SCREENS, "Screenshot capture requested through RP_SCREENS")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(process.env.RP_SCREENS!, { recursive: true })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  const chat = await admin((api) =>
    Effect.gen(function* () {
      yield* api.SetDisplayPrefs({ prefs: { enterSends: "never" } })
      const card = yield* api.CreateCard({ label: "Screenshot Mira", name: "Mira" })
      const chat = yield* api.CreateChat({ title: "The lantern keeper" })
      yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: card.entityId } })
      yield* api.SendMessage({
        chatId: chat.id,
        parentSlotId: null,
        branch: false,
        content: "The lantern keeper pauses by the harbor. Rain taps against the glass.",
        speakerEntityId: card.entityId
      })
      return chat
    })
  )
  for (const width of [1440, 390])
    for (const theme of [width === 390 ? "dark" : "light"]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.emulateMedia({ colorScheme: theme as "light" | "dark" })
      await page.goto(`${server().url}/chats/${chat.id}`)
      await page.evaluate((theme) => localStorage.setItem("dreamspan.theme", theme), theme)
      await page.reload()
      await expect(page.getByTestId("composer")).toBeEditable()
      await page.getByTestId("composer").fill("We should leave before the watch changes.\nThere is still time.")
      await page.screenshot({ path: `${process.env.RP_SCREENS}/composer-${width}-${theme}.png` })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.goto(`${server().url}/settings/interface`)
      await expect(page.getByRole("radio", { name: /^Never/ })).toBeChecked()
      await page.screenshot({ path: `${process.env.RP_SCREENS}/enter-sends-${width}-${theme}.png` })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
})

// Android Chrome: CodeMirror's Android path would bind an EditContext to the editor, which on
// real phones left the virtual keyboard closed on a tap. Editors use the contenteditable path.
test("on Android Chrome a tap focuses the composer and a side-panel editor without an EditContext", async ({
  browser
}) => {
  const { chat, card } = await admin((api) =>
    Effect.gen(function* () {
      const card = yield* api.CreateCard({ label: "Android card", name: "Android card" })
      const chat = yield* api.CreateChat({ title: "Android composer" })
      yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Join", entityId: card.entityId } })
      return { chat, card }
    })
  )
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"]
  const context = await browser.newContext(pixel)
  const page = await context.newPage()
  try {
    expect(await page.evaluate(() => /Android\b/.test(navigator.userAgent) && "EditContext" in window)).toBe(true)
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    for (const [path, box, text] of [
      [`/chats/${chat.id}`, page.getByTestId("composer"), "Typed on a phone"],
      [
        `/chats/${chat.id}?panel=card:${card.entityId}`,
        page.getByRole("textbox", { name: "Description", exact: true }),
        "A described card"
      ]
    ] as const) {
      await page.goto(`${server().url}${path}`)
      await expect(box).toBeEditable()
      expect(await box.evaluate((element) => "editContext" in element && element.editContext !== null)).toBe(false)
      await box.tap()
      await expect(box).toBeFocused()
      expect(await box.evaluate((element) => element.classList.contains("cm-content"))).toBe(true)
      await page.keyboard.insertText(text)
      await expectTextBox(box, text)
    }
  } finally {
    await context.close()
  }
})
