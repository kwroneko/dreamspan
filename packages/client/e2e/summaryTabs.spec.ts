// The chat's Messages and Summaries tabs (owner, 2026-11-18 and 2026-11-30, DESIGN §10.1): one
// bar that rests where the summarized part starts, sticks below the chat's header while that
// part scrolls under it and stops at its end; a switch keeps the reader's place and flashes what
// it lands on; each tab opens its view in the frame beside. A synthetic chat of 60 messages, six
// summaries over the first 48. The layout audit runs with LAYOUT_AUDIT; screenshots go to
// SCREENSHOT_DIR when set.
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, type Locator, type Page, test } from "@playwright/test"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import type { ChatId, PathEntry, SlotId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { type Client, loginCookie, withCookie } from "./support/rpc.ts"
import { type FixtureSummary, level1 } from "./support/summaries.ts"
import { expectLayout } from "./support/layoutAudit.ts"

const server = serverPerFile(withAdmin)
let cookie = ""
const admin = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => withCookie(server(), cookie, use)
test.beforeAll(async () => {
  cookie = await loginCookie(server(), ADMIN.handle, ADMIN.password)
})

const MESSAGES = 60
const PER_SUMMARY = 8
const SUMMARIES = 6
const line = (n: number) =>
  `Message ${n}. The harbour master counts the crates again, and the gulls argue over the nets while the tide turns. ` +
  `A second sentence keeps the message a few lines long, so the list has something to scroll through.`

interface Fixture {
  readonly id: ChatId
  readonly entries: ReadonlyArray<PathEntry>
  readonly summaries: ReadonlyArray<FixtureSummary>
}
const fixture = async (
  title: string,
  { messages = MESSAGES, per = PER_SUMMARY, count = SUMMARIES } = {}
): Promise<Fixture> => {
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title })
      let parent: SlotId | null = null
      for (let n = 1; n <= messages; n++) {
        const sent: SendResult = yield* api.SendMessage({
          chatId: chat.id,
          parentSlotId: parent,
          branch: false,
          content: line(n)
        })
        if (sent._tag !== "Posted") return yield* Effect.die("queued")
        parent = sent.entry.slotId
      }
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 100 })
      return { id: chat.id, entries: path.entries }
    })
  )
  expect(chat.entries).toHaveLength(messages)
  const summaries: FixtureSummary[] = []
  for (let i = 0; i < count; i++) {
    const from = i * per
    summaries.push(
      await level1(
        server().dataDir,
        chat.id,
        chat.entries.slice(from, from + per),
        `Messages ${from + 1} to ${from + per}: the crates are counted, the gulls argue, the tide turns.`
      )
    )
  }
  return { ...chat, summaries }
}

const open = async (page: Page, chat: Fixture, query: string, width = 1440, height = 1000) => {
  await page.setViewportSize({ width, height })
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chat.id}?${query}`)
}
const list = (page: Page | Locator) => page.getByTestId("messages").first()
const bar = (page: Page | Locator) => list(page).locator("[data-summary-bar]")
const article = (page: Page | Locator, slot: SlotId) => list(page).locator(`article[data-slot="${slot}"]`)
const summary = (page: Page | Locator, id: string) => list(page).locator(`[data-timeline-summary="${id}"]`)
const box = async (locator: Locator) => (await locator.boundingBox())!
/** Scrolls the list so `target`'s top is `at` px below the list's top. */
const scrollTo = (page: Page | Locator, target: Locator, at: number) =>
  target.evaluate((element, at) => {
    let scroller = element.parentElement
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement
    scroller!.scrollTop += element.getBoundingClientRect().top - scroller!.getBoundingClientRect().top - at
  }, at)
/** Two frames: the virtualizer has placed what the scroll shows. */
const settle = (page: Page) =>
  page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
/** A real wheel over the list: it stops holding to the chat's end, as for a reader scrolling up. */
const release = async (page: Page) => {
  const at = await box(list(page))
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
  await page.mouse.wheel(0, -300)
  await page.waitForTimeout(400)
}
/** Scrolls the list most of a screen at a time, up or down, until `target` is rendered. */
const reach = async (page: Page, target: Locator, up: boolean) => {
  for (let i = 0; i < 80 && (await target.count()) === 0; i++) {
    await list(page).evaluate((el, up) => (el.scrollTop += (up ? -0.8 : 0.8) * el.clientHeight), up)
    await settle(page)
  }
  await expect(target.first()).toBeAttached()
}

test("one bar: at rest where the summarized part starts, stuck below the header through it, stopped at its end", async ({
  page
}) => {
  test.setTimeout(120_000)
  const chat = await fixture("Sticky bar")
  await open(page, chat, "timeline=originals")
  const messages = list(page)
  await expect(bar(page)).toHaveCount(1)
  await expect(page.getByTestId("summary-tabs")).toHaveCount(1)
  // At rest: over the room kept for it above the first message, the same size, so nothing moves.
  await release(page)
  const room = messages.locator("[data-summary-bar-room]")
  await reach(page, room, true)
  await messages.evaluate((el) => (el.scrollTop = 0))
  await expect(room).toBeVisible()
  await expect(article(page, chat.entries[0]!.slotId)).toBeVisible()
  await settle(page)
  const rest = await box(bar(page))
  const roomBox = await box(room)
  expect(Math.abs(rest.y - roomBox.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(rest.height - roomBox.height)).toBeLessThanOrEqual(1)
  expect((await box(article(page, chat.entries[0]!.slotId))).y).toBeGreaterThanOrEqual(rest.y + rest.height)
  // Through the summarized part: stuck to the list's top, just below the chat's header.
  const listBox = await box(messages)
  const middle = article(page, chat.entries[20]!.slotId)
  await reach(page, middle, false)
  await scrollTo(page, middle, 200)
  await settle(page)
  await expect.poll(async () => Math.abs((await box(bar(page))).y - listBox.y)).toBeLessThanOrEqual(1)
  const header = await box(page.locator("[data-chat-main] [data-center-header]").first())
  expect(Math.abs((await box(bar(page))).y - (header.y + header.height))).toBeLessThanOrEqual(2)
  // Still stuck while the end of the part is further down.
  const divider = page.getByTestId("lcm-boundary")
  await reach(page, divider, false)
  await scrollTo(page, divider, 300)
  await settle(page)
  expect(Math.abs((await box(bar(page))).y - listBox.y)).toBeLessThanOrEqual(1)
  // At its end: the part's last message pushes the bar up and out, ending just above the divider.
  await scrollTo(page, divider, 16)
  await settle(page)
  const end = await box(bar(page))
  const dividerBox = await box(divider)
  expect(end.y).toBeLessThan(listBox.y - 10)
  expect(end.y + end.height).toBeLessThanOrEqual(dividerBox.y)
  expect(dividerBox.y - (end.y + end.height)).toBeLessThan(40)
  // Past it, the bar has scrolled away with the summarized part.
  await messages.evaluate((el) => (el.scrollTop = el.scrollHeight))
  await settle(page)
  await expect.poll(async () => (await bar(page).boundingBox())?.y ?? -Infinity).toBeLessThan(listBox.y - 30)
})

test("Messages to Summaries lands at the summary over the topmost message, flashing it", async ({ page }) => {
  test.setTimeout(120_000)
  const chat = await fixture("Switch to summaries")
  // Message 20 is in the third summary (17 to 24).
  const target = chat.entries[19]!
  await open(page, chat, `timeline=originals&slot=${target.slotId}`)
  await expect(article(page, target.slotId)).toBeVisible()
  // The jump's own flash is over first.
  await page.waitForTimeout(1600)
  await expect(list(page).locator("[data-flashing]")).toHaveCount(0, { timeout: 5000 })
  // Its top just under the stuck bar (36px): the message in front of the reader.
  await scrollTo(page, article(page, target.slotId), 40)
  await settle(page)
  await bar(page).getByRole("tab", { name: "Summaries", exact: true }).click()
  const landed = summary(page, chat.summaries[2]!.id)
  await expect(landed).toHaveAttribute("data-flashing", "")
  await expect
    .poll(async () => {
      const barBox = await box(bar(page))
      return Math.abs((await box(landed)).y - (barBox.y + barBox.height))
    })
    .toBeLessThanOrEqual(2)
  // Nothing else flashed: the reader's place, not a jump.
  await expect(list(page).locator("[data-flashing]")).toHaveCount(1)
})

test("Summaries to Messages lands at the top of the topmost summary's first message, flashing it", async ({ page }) => {
  test.setTimeout(120_000)
  const chat = await fixture("Switch to messages")
  await open(page, chat, "timeline=summaries")
  // The fourth summary (25 to 32), just under the bar.
  const shown = summary(page, chat.summaries[3]!.id)
  await release(page)
  await reach(page, shown, true)
  await scrollTo(page, shown, 40)
  await settle(page)
  await bar(page).getByRole("tab", { name: "Messages", exact: true }).click()
  await expect(list(page).locator("[data-timeline-summary]")).toHaveCount(0)
  // Its "↓" group line at the top, under the bar, the first message under it, flashing.
  const first = article(page, chat.entries[24]!.slotId)
  await expect(first).toHaveAttribute("data-flashing", "")
  await lineUnderBar(page, chat.summaries[3]!.id, chat.entries[24]!.slotId)
  // And back, the line on top belonging to the group below it: the summary over it again.
  await settle(page)
  await bar(page).getByRole("tab", { name: "Summaries", exact: true }).click()
  await expect(summary(page, chat.summaries[3]!.id)).toHaveAttribute("data-flashing", "")
  await expect
    .poll(async () => {
      const barBox = await box(bar(page))
      return Math.abs((await box(summary(page, chat.summaries[3]!.id))).y - (barBox.y + barBox.height))
    })
    .toBeLessThanOrEqual(2)
})

test("a switch with a message after the summarized part on top leaves it where it is", async ({ page }) => {
  test.setTimeout(120_000)
  const chat = await fixture("Switch outside")
  const after = chat.entries[49]!
  await open(page, chat, `timeline=originals&slot=${after.slotId}`)
  await expect(article(page, after.slotId)).toBeVisible()
  await page.waitForTimeout(1600)
  await expect(list(page).locator("[data-flashing]")).toHaveCount(0, { timeout: 5000 })
  // The bar pushed up by the end of the summarized part, still in sight; message 49 under it.
  await reach(page, page.getByTestId("lcm-boundary"), true)
  await scrollTo(page, page.getByTestId("lcm-boundary"), 24)
  await settle(page)
  expect((await box(bar(page))).y).toBeLessThan((await box(list(page))).y)
  const kept = article(page, chat.entries[48]!.slotId)
  // A pointer brings the tab wholly into view first, as a reader's would be.
  const tab = bar(page).getByRole("tab", { name: "Summaries", exact: true })
  await tab.hover()
  await settle(page)
  const before = (await box(kept)).y
  await tab.click()
  await expect(list(page).locator("[data-timeline-summary]").first()).toBeAttached()
  await expect.poll(async () => Math.abs((await box(kept)).y - before)).toBeLessThanOrEqual(2)
  await expect(list(page).locator("[data-flashing]")).toHaveCount(0)
})

test("each tab opens its view in the frame beside, using that frame again", async ({ page }) => {
  test.setTimeout(120_000)
  const chat = await fixture("Side by side")
  // In the summarized part, where the bar is in sight.
  await open(page, chat, `timeline=originals&slot=${chat.entries[20]!.slotId}`)
  const frames = page.locator("[data-frame]")
  await expect(frames).toHaveCount(1)
  const beside = (frame: Locator, view: "Messages" | "Summaries") =>
    bar(frame).getByRole("button", { name: `${view} beside`, exact: true })
  // Explained on hover.
  await beside(frames.nth(0), "Summaries").hover()
  await expect(page.getByText("Show the summaries in the frame beside this one.").first()).toBeVisible()
  // Message 21 on top: the summaries beside open at the one over it (17 to 24), under their bar.
  await scrollTo(page, article(page, chat.entries[20]!.slotId), 40)
  await settle(page)
  await beside(frames.nth(0), "Summaries").click()
  await expect(frames).toHaveCount(2)
  const over = summary(frames.nth(1), chat.summaries[2]!.id)
  await expect(over).toBeVisible()
  await expect
    .poll(async () => {
      const barBox = await box(bar(frames.nth(1)))
      return Math.abs((await box(over)).y - (barBox.y + barBox.height))
    })
    .toBeLessThanOrEqual(2)
  await expect(frames.nth(0).locator("[data-timeline-summary]")).toHaveCount(0)
  await expect(bar(frames.nth(0)).getByRole("tab", { name: "Messages", exact: true })).toHaveAttribute(
    "aria-selected",
    "true"
  )
  // Again from the left: the frame beside shows the messages now; no third frame.
  await beside(frames.nth(0), "Messages").click()
  await expect(frames).toHaveCount(2)
  await expect(frames.nth(1).locator("[data-timeline-summary]")).toHaveCount(0)
  await expect(bar(frames.nth(1)).getByRole("tab", { name: "Messages", exact: true })).toHaveAttribute(
    "aria-selected",
    "true"
  )
  // From the right: the frame on its left takes it.
  await beside(frames.nth(1), "Summaries").click()
  await expect(frames).toHaveCount(2)
  await expect(frames.nth(0).locator("[data-timeline-summary]").first()).toBeVisible()
})

test("arrow keys choose, and the focus stays on the chosen tab across the switch", async ({ page }) => {
  test.setTimeout(120_000)
  const chat = await fixture("Keys")
  await open(page, chat, `timeline=originals&slot=${chat.entries[20]!.slotId}`)
  const tab = (name: "Messages" | "Summaries") => bar(page).getByRole("tab", { name, exact: true })
  await tab("Messages").focus()
  await page.keyboard.press("ArrowRight")
  await expect(list(page).locator("[data-timeline-summary]").first()).toBeVisible()
  const focused = page.locator('[role="tab"]:focus')
  await expect(focused).toHaveAccessibleName("Summaries")
  await expect(focused).toHaveAttribute("aria-selected", "true")
  const ring = await focused.evaluate((el) => getComputedStyle(el).boxShadow)
  expect(ring).not.toBe("none")
  await page.keyboard.press("ArrowLeft")
  await expect(list(page).locator("[data-timeline-summary]")).toHaveCount(0)
  await expect(focused).toHaveAccessibleName("Messages")
  // The chosen tab is marked on the line the row hangs from, its button inside the marker.
  const hang = await bar(page)
    .getByRole("tablist")
    .evaluate((tabs) => {
      const group = tabs.querySelector("[data-tab-group]:has([data-active])")!
      return {
        line: getComputedStyle(tabs).borderTopWidth,
        marker: getComputedStyle(group).borderTopWidth,
        gap: group.getBoundingClientRect().top - tabs.getBoundingClientRect().top,
        holds: group.querySelector("[data-beside]") !== null
      }
    })
  expect(hang.line).toBe("1px")
  expect(hang.marker).toBe("2px")
  expect(Math.abs(hang.gap)).toBeLessThanOrEqual(1)
  expect(hang.holds).toBe(true)
})

// Owner, 2026-11-30, on the old two rows: "wonky: unexpected scrolling to random points, the top
// tab row disappearing so only the bottom one shows". Many switches, back and forth and right
// after scrolling, with summaries folded, open and one being edited: each lands as specified, the
// one bar shows, and nothing moves it afterwards (late rows: the layer, the group lines).

/** `target` stays where it is for a while: nothing moves the list after the landing. */
const still = async (page: Page, target: Locator) => {
  const ys: number[] = []
  for (let i = 0; i < 12; i++) {
    ys.push((await box(target)).y)
    await page.waitForTimeout(100)
  }
  expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(2)
}
/** `target` lands just below the bar, which is in sight at the list's top, and stays there. */
const landsUnderBar = async (page: Page, target: Locator) => {
  await expect(target).toBeVisible()
  await expect
    .poll(async () => {
      const at = await box(bar(page))
      return Math.abs((await box(target)).y - (at.y + at.height))
    })
    .toBeLessThanOrEqual(2)
  await expect(page.getByTestId("summary-tabs")).toHaveCount(1)
  expect(Math.abs((await box(bar(page))).y - (await box(list(page))).y)).toBeLessThanOrEqual(1)
  await still(page, target)
}
// The first message is outside the 60-message window loaded at the end.
for (const mode of ["originals", "summaries"])
  test(`one range click from the loaded end in ${mode}`, async ({ page }) => {
    const chat = await fixture("Range click", { messages: 80, per: 27, count: 1 })
    const first = chat.entries[0]!.slotId
    await open(page, chat, `timeline=${mode}&panel=summaries`)
    const panel = page.getByRole("tabpanel", { name: "Summaries" })
    const heading = panel.getByRole("button", { name: "Messages 1–27: show the first message" })
    await expect(heading).toBeVisible()
    await expect(article(page, chat.entries[79]!.slotId)).toBeInViewport()
    await settle(page)
    await heading.click()
    await expect(page).toHaveURL(new RegExp(`slot=${first}`))
    if (mode === "summaries") {
      await landsUnderBar(page, summary(page, chat.summaries[0]!.id))
      await expect(article(page, first)).toHaveCount(0)
    } else {
      await expect(article(page, first)).toBeInViewport({ ratio: 1 })
      await settle(page)
      await still(page, article(page, first))
    }
  })

/** A summary's group line over its first message in the Messages view, "↓ Summarized in …". */
const groupLine = (page: Page, summaryId: string) =>
  list(page).locator(`[data-summary-group="start"][data-summary-id="${summaryId}"]`)
/**
 * From the summaries (owner, 2026-11-30): the summary's "↓" line lands just below the bar, its
 * top at the bar's bottom within a pixel, stays there, and the summary's first message is under it.
 */
const lineUnderBar = async (page: Page, summaryId: string, first: SlotId) => {
  const line = groupLine(page, summaryId)
  await expect(line).toBeVisible()
  const gap = async () => {
    const at = await box(bar(page))
    return Math.abs((await box(line)).y - (at.y + at.height))
  }
  await expect.poll(gap).toBeLessThanOrEqual(1)
  await expect(page.getByTestId("summary-tabs")).toHaveCount(1)
  expect(Math.abs((await box(bar(page))).y - (await box(list(page))).y)).toBeLessThanOrEqual(1)
  for (let i = 0; i < 12; i++) {
    expect(await gap()).toBeLessThanOrEqual(1)
    await page.waitForTimeout(100)
  }
  const lineBox = await box(line)
  const message = await box(article(page, first))
  expect(message.y).toBeGreaterThanOrEqual(lineBox.y + lineBox.height)
  expect(message.y - (lineBox.y + lineBox.height)).toBeLessThan(24)
}
/** The topmost message or summary (`summaries`) in sight below the bar, as the reader sees it. */
/**
 * The message or summary (`summaries`) being read, as the reader sees it (the owner's rule,
 * switchAnchor.ts): the first whose top is in the upper half of the area under the bar, else the
 * one crossing a third of the way down.
 */
const topmostShown = (page: Page, summaries: boolean) =>
  list(page).evaluate((el, summaries) => {
    const box = el.getBoundingClientRect()
    const barBox = el.querySelector("[data-summary-bar]")?.getBoundingClientRect()
    const top = barBox && barBox.bottom > box.top ? Math.max(box.top, barBox.bottom) : box.top
    const items = [
      ...el.querySelectorAll<HTMLElement>(summaries ? "[data-timeline-summary]" : "article[data-slot]")
    ].filter((item) => !item.parentElement?.closest("[data-timeline-summary]"))
    const rects = items.map((item) => item.getBoundingClientRect())
    const half = top + (box.bottom - top) / 2
    const third = top + (box.bottom - top) / 3
    let at = rects.findIndex((r) => r.top >= top - 0.5 && r.top < half)
    if (at < 0) at = rects.findIndex((r) => r.top <= third && r.bottom > third)
    const shown = items[at]
    return (summaries ? shown?.dataset["timelineSummary"] : shown?.dataset["slot"]) ?? null
  }, summaries)
/** Scrolls so `previous`'s bottom shows `peek` px under the bar: the item after it is the one in front. */
const peekUnderBar = (page: Page, previous: Locator, peek: number) =>
  previous.evaluate((element, peek) => {
    const scroller = element.closest<HTMLElement>("[data-testid=messages]")!
    const barBottom = scroller.querySelector("[data-summary-bar]")!.getBoundingClientRect().bottom
    scroller.scrollTop += element.getBoundingClientRect().bottom - (barBottom + peek)
  }, peek)
const wheel = async (page: Page, dy: number) => {
  const at = await box(list(page))
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
  await page.mouse.wheel(0, dy)
}
const tab = (page: Page, name: "Messages" | "Summaries") => bar(page).getByRole("tab", { name, exact: true })
const SIX = { messages: 64, per: 6, count: 8 }

test("repeated switches back and forth land at the same place, with summaries folded, open and edited", async ({
  page
}) => {
  test.setTimeout(180_000)
  const chat = await fixture("Back and forth", SIX)
  const s = chat.summaries
  // The second and sixth summaries are open, the third is being edited.
  const sources = (id: string) => summary(page, id).locator(`button[aria-controls="summary-sources-${id}"]`)
  await open(page, chat, "timeline=summaries")
  await release(page)
  for (const i of [5, 1]) {
    const row = summary(page, s[i]!.id)
    await reach(page, row, true)
    await sources(s[i]!.id).click()
    await expect(row.locator("article[data-slot]").first()).toBeVisible()
  }
  const third = summary(page, s[2]!.id)
  await reach(page, third, true)
  await third.getByRole("button", { name: /^Edit the summary of messages 13/ }).click()
  await expect(third.getByRole("button", { name: /^Close the edit of the summary/ })).toBeVisible()
  // Opening the edit holds the summary in place until the reader scrolls: a turn of the wheel.
  await release(page)
  // The fifth summary (25 to 30) on top, under the bar.
  const fifth = summary(page, s[4]!.id)
  await reach(page, fifth, false)
  await scrollTo(page, fifth, 40)
  await settle(page)
  for (let round = 0; round < 3; round++) {
    await tab(page, "Messages").click()
    await lineUnderBar(page, s[4]!.id, chat.entries[24]!.slotId)
    await tab(page, "Summaries").click()
    await landsUnderBar(page, summary(page, s[4]!.id))
    // Still open, still edited: a switch changes no summary's state.
    await expect(sources(s[5]!.id)).toHaveAttribute("aria-expanded", "true")
  }
  // Back and forth at once, without waiting for a landing: the last one counts.
  await tab(page, "Messages").click()
  await tab(page, "Summaries").click()
  await tab(page, "Messages").click()
  await lineUnderBar(page, s[4]!.id, chat.entries[24]!.slotId)
  // Through all of it the summaries kept their state: the second open, the third edited.
  await tab(page, "Summaries").click()
  await landsUnderBar(page, summary(page, s[4]!.id))
  await reach(page, third, true)
  await expect(third.getByRole("button", { name: /^Close the edit of the summary/ })).toBeAttached()
  await reach(page, sources(s[1]!.id), true)
  await expect(sources(s[1]!.id)).toHaveAttribute("aria-expanded", "true")
})

test("a switch right after scrolling lands at what's in sight then, at the top, middle and end", async ({ page }) => {
  test.setTimeout(180_000)
  const chat = await fixture("After scrolling", SIX)
  const s = chat.summaries
  const summaryOf = (slot: string) => s[Math.floor(chat.entries.findIndex((e) => e.slotId === slot) / 6)]!
  await open(page, chat, `timeline=originals&slot=${chat.entries[30]!.slotId}`)
  await expect(article(page, chat.entries[30]!.slotId)).toBeVisible()
  await page.waitForTimeout(1600)
  // Middle: a turn of the wheel and the switch at once, both ways, a few times.
  for (const dy of [-450, 300, -700]) {
    await wheel(page, dy)
    await page.waitForTimeout(60)
    const slot = await topmostShown(page, false)
    expect(slot).not.toBeNull()
    await tab(page, "Summaries").click()
    await landsUnderBar(page, summary(page, summaryOf(slot!).id))
    await wheel(page, dy > 0 ? 120 : -120)
    await page.waitForTimeout(60)
    const shown = await topmostShown(page, true)
    expect(shown).not.toBeNull()
    await tab(page, "Messages").click()
    await lineUnderBar(page, shown!, s.find((x) => x.id === shown)!.firstSlotId as SlotId)
  }
  // Top: scrolled all the way up, the first summary, then its first message.
  for (let i = 0; i < 20 && (await list(page).evaluate((el) => el.scrollTop)) > 0; i++) await wheel(page, -3000)
  await page.waitForTimeout(60)
  await tab(page, "Summaries").click()
  await landsUnderBar(page, summary(page, s[0]!.id))
  await tab(page, "Messages").click()
  await lineUnderBar(page, s[0]!.id, chat.entries[0]!.slotId)
  // End: the bar pushed up by the part's end, the first message after it on top stays put.
  const divider = page.getByTestId("lcm-boundary")
  await reach(page, divider, false)
  await scrollTo(page, divider, 24)
  await wheel(page, 6)
  await page.waitForTimeout(60)
  for (const name of ["Summaries", "Messages", "Summaries"] as const) {
    await tab(page, name).hover()
    const kept = article(page, chat.entries[48]!.slotId)
    const before = (await box(kept)).y
    await tab(page, name).click()
    await expect.poll(async () => Math.abs((await box(kept)).y - before)).toBeLessThanOrEqual(2)
    await still(page, kept)
  }
})

// Owner, 2026-11-30: "topmost visible" picked the item whose bottom barely peeked in under the
// bar, so a switch aligned to the previous summary or message instead of the one being read.
test("a switch keys on the item in front, not the previous one peeking 40px under the bar", async ({ page }) => {
  test.setTimeout(180_000)
  const chat = await fixture("Peeking", SIX)
  const s = chat.summaries
  await open(page, chat, `timeline=originals&slot=${chat.entries[24]!.slotId}`)
  await expect(article(page, chat.entries[24]!.slotId)).toBeVisible()
  await page.waitForTimeout(1600)
  // Messages: message 24 (the fourth summary's last) shows 40px, message 25 (the fifth's first) in front.
  await reach(page, article(page, chat.entries[23]!.slotId), true)
  await peekUnderBar(page, article(page, chat.entries[23]!.slotId), 40)
  await settle(page)
  expect(await topmostShown(page, false)).toBe(chat.entries[24]!.slotId)
  await tab(page, "Summaries").click()
  await landsUnderBar(page, summary(page, s[4]!.id))
  // Summaries: the fourth summary shows 40px, the fifth in front.
  await peekUnderBar(page, summary(page, s[3]!.id), 40)
  await settle(page)
  expect(await topmostShown(page, true)).toBe(s[4]!.id)
  await tab(page, "Messages").click()
  await expect(article(page, chat.entries[24]!.slotId)).toHaveAttribute("data-flashing", "")
  await lineUnderBar(page, s[4]!.id, chat.entries[24]!.slotId)
})

test("no bar or boundary divider in a chat without summaries", async ({ page }) => {
  let lcmLoaded = false
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    const upstream = socket.connectToServer()
    socket.onMessage((data) => upstream.send(data))
    upstream.onMessage((data) => {
      if (typeof data === "string" && data.includes('"cursorDepth":')) lcmLoaded = true
      socket.send(data)
    })
  })
  const chat = await admin((api) =>
    Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "No summaries" })
      yield* api.SendMessage({ chatId: chat.id, parentSlotId: null, branch: false, content: "A lone message." })
      return chat
    })
  )
  await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
  await page.goto(`${server().url}/chats/${chat.id}`)
  await expect(page.getByText("A lone message.")).toBeVisible()
  await expect.poll(() => lcmLoaded).toBe(true)
  await expect(page.getByTestId("lcm-boundary")).toHaveCount(0)
  await expect(page.getByTestId("summary-tabs")).toHaveCount(0)
  await expect(page.locator("[data-summary-bar-room]")).toHaveCount(0)
})

for (const width of [1250, 1920, 2560])
  test(`the bar at ${width} dark: at rest, stuck, at the end, side by side`, async ({ page }) => {
    test.setTimeout(150_000)
    const chat = await fixture(`Shots ${width}`)
    await page.emulateMedia({ colorScheme: "dark" })
    await page.addInitScript(() => localStorage.setItem("dreamspan.theme", "dark"))
    await open(page, chat, `timeline=originals&slot=${chat.entries[0]!.slotId}`, width, width >= 2560 ? 1300 : 1000)
    await page.waitForTimeout(1600)
    await expect(list(page).locator("[data-flashing]")).toHaveCount(0, { timeout: 5000 })
    const dir = process.env.SCREENSHOT_DIR
    const shoot = async (name: string) => {
      await page.mouse.move(0, 0)
      await settle(page)
      if (dir) {
        mkdirSync(dir, { recursive: true })
        await page.screenshot({ path: join(dir, `summary-bar-${name}-${width}-dark.png`) })
      }
      if (process.env.LAYOUT_AUDIT) await expectLayout(page, test.info(), `summary-bar-${name}-${width}-dark`)
    }
    const messages = list(page)
    await messages.evaluate((el) => (el.scrollTop = 0))
    await expect(messages.locator("[data-summary-bar-room]")).toBeVisible()
    await shoot("rest")
    const middle = article(page, chat.entries[20]!.slotId)
    await reach(page, middle, false)
    await scrollTo(page, middle, 120)
    await shoot("stuck")
    await reach(page, page.getByTestId("lcm-boundary"), false)
    await scrollTo(page, page.getByTestId("lcm-boundary"), 300)
    await shoot("end")
    await bar(page).getByRole("tab", { name: "Summaries", exact: true }).click()
    await expect(messages.locator("[data-timeline-summary]").first()).toBeVisible()
    await shoot("summaries")
    await bar(page).getByRole("button", { name: "Messages beside", exact: true }).click()
    await expect(page.locator("[data-frame]")).toHaveCount(2)
    await expect(page.locator("[data-frame]").nth(1).getByTestId("messages").locator("article").first()).toBeVisible()
    await shoot("beside")
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  })
