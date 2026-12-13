// Composer-docked player HUD (spec/AGENTIC-RP.md §3): absent when no active HUD notes exist,
// renders a single-row bar for one HUD note, and compact inline-summary pills for multiple notes.
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { ChatId, EntityId } from "@dreamspan/shared/chat.ts"
import type { HudNote } from "@dreamspan/shared/chatSetupApi.ts"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { ChatHud, orderHudNotes } from "../src/features/chat/ChatHud.tsx"
import type { ChatView } from "../src/features/chat/session.ts"

const viewWith = (hudNotes?: ReadonlyArray<HudNote>, playedByMe: ReadonlyArray<EntityId> = []): ChatView =>
  ({
    chat: { id: "chat-1" as ChatId },
    cast: hudNotes ? { hudNotes, playedByMe } : { playedByMe }
  }) as unknown as ChatView

const hud = (id: string, title: string, content: string, summary?: string, card?: EntityId): HudNote => ({
  entityId: id as EntityId,
  refId: `ref-${id}` as RefId,
  revisionId: `rev-${id}` as RevisionId,
  ...(card ? { card } : {}),
  title,
  ...(summary ? { summary } : {}),
  content
})

describe("ChatHud", () => {
  it("renders nothing when there are no active HUD notes", () => {
    expect(renderToStaticMarkup(createElement(ChatHud, { view: viewWith(undefined) }))).toBe("")
    expect(renderToStaticMarkup(createElement(ChatHud, { view: viewWith([]) }))).toBe("")
  })

  it("renders a single-row bar with title and summary for one HUD note", () => {
    const html = renderToStaticMarkup(
      createElement(ChatHud, {
        view: viewWith([hud("e1", "Party", "## HP\n24/32", "HP 24/32 · AC 16")])
      })
    )
    expect(html).toContain("data-chat-hud")
    expect(html).toContain("Party")
    expect(html).toContain("HP 24/32 · AC 16")
    expect(html).not.toContain("data-chat-hud-drawer")
  })

  it("renders horizontally scrollable pills with inline summaries for multiple HUD notes", () => {
    const html = renderToStaticMarkup(
      createElement(ChatHud, {
        view: viewWith([
          hud("e1", "Combat", "| Enemy | HP |", "Rd 3 · Your turn"),
          hud("e2", "Party", "HP 17/32", "HP 17/32 · Slots 2/4"),
          hud("e3", "Quests", "- Escort Ireena")
        ])
      })
    )
    expect(html).toContain('role="tablist"')
    expect(html).toContain("Combat")
    expect(html).toContain("Rd 3 · Your turn")
    expect(html).toContain("Party")
    expect(html).toContain("HP 17/32 · Slots 2/4")
    expect(html).toContain("Quests")
  })

  it("orders HUD notes with the selected composer speaker first, then chat-wide, then other present party members", () => {
    const tobin = "card-tobin" as EntityId
    const aria = "card-aria" as EntityId
    const bram = "card-bram" as EntityId
    const input = [
      hud("e1", "Combat", "Rd 3", "Rd 3"),
      hud("e2", "Tobin", "HP 17/32", "HP 17/32", tobin),
      hud("e3", "Aria", "HP 28/28", "HP 28/28", aria),
      hud("e4", "Quests", "Escort Ireena"),
      hud("e5", "Bram", "HP 35/35", "HP 35/35", bram)
    ]

    expect(orderHudNotes(input, tobin).map((n) => n.title)).toEqual(["Tobin", "Combat", "Quests", "Aria", "Bram"])
    expect(orderHudNotes(input, aria).map((n) => n.title)).toEqual(["Aria", "Combat", "Quests", "Tobin", "Bram"])

    // Rendered pill order follows selectedSpeaker when switching who the user plays.
    const htmlAria = renderToStaticMarkup(
      createElement(ChatHud, { view: viewWith(input, [tobin, aria]), selectedSpeaker: aria })
    )
    expect(htmlAria.indexOf("Aria")).toBeLessThan(htmlAria.indexOf("Combat"))
    expect(htmlAria.indexOf("Combat")).toBeLessThan(htmlAria.indexOf("Tobin"))
  })
})
