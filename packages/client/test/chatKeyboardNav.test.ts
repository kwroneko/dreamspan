// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { computeChatKeyScroll, shouldHandleChatKey } from "../src/features/chat/chatKeyboardNav.ts"

const keyEvent = (
  key: string,
  overrides: Partial<
    Pick<KeyboardEvent, "defaultPrevented" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "target">
  > = {}
) => ({
  key,
  defaultPrevented: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  target: document.body,
  ...overrides
})

describe("chat keyboard navigation", () => {
  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("handles ArrowUp, ArrowDown, PageUp, PageDown, Home, End when focus is on body or chat list", () => {
    const list = document.createElement("div")
    document.body.appendChild(list)

    for (const key of ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]) {
      expect(shouldHandleChatKey(keyEvent(key), list, false)).toBe(true)
    }
    expect(shouldHandleChatKey(keyEvent("Enter"), list, false)).toBe(false)
    expect(shouldHandleChatKey(keyEvent("ArrowDown", { ctrlKey: true }), list, false)).toBe(false)
    expect(shouldHandleChatKey(keyEvent("ArrowDown", { defaultPrevented: true }), list, false)).toBe(false)
  })

  it("never hijacks inputs, textareas, dialogs, menus, or sidebars", () => {
    const list = document.createElement("div")
    const input = document.createElement("input")
    const textarea = document.createElement("textarea")
    const aside = document.createElement("aside")
    const asideBtn = document.createElement("button")
    aside.appendChild(asideBtn)
    document.body.append(list, input, textarea, aside)

    expect(shouldHandleChatKey(keyEvent("ArrowUp", { target: input }), list, false)).toBe(false)
    expect(shouldHandleChatKey(keyEvent("PageDown", { target: textarea }), list, false)).toBe(false)
    expect(shouldHandleChatKey(keyEvent("ArrowDown", { target: asideBtn }), list, false)).toBe(false)

    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.appendChild(dialog)
    expect(shouldHandleChatKey(keyEvent("PageDown"), list, false)).toBe(false)
  })

  it("restricts embedded side-chats to events originating inside their own list", () => {
    const list = document.createElement("div")
    const child = document.createElement("article")
    list.appendChild(child)
    document.body.appendChild(list)

    expect(shouldHandleChatKey(keyEvent("ArrowDown", { target: document.body }), list, true)).toBe(false)
    expect(shouldHandleChatKey(keyEvent("ArrowDown", { target: child }), list, true)).toBe(true)
  })

  it("computes clamped offsets for line, page, Home, and End", () => {
    expect(computeChatKeyScroll("ArrowDown", 100, 600, 2000)).toEqual({ kind: "offset", top: 172, up: false })
    expect(computeChatKeyScroll("ArrowUp", 40, 600, 2000)).toEqual({ kind: "offset", top: 0, up: true })
    expect(computeChatKeyScroll("PageDown", 100, 600, 2000)).toEqual({ kind: "offset", top: 610, up: false })
    expect(computeChatKeyScroll("PageUp", 200, 600, 2000)).toEqual({ kind: "offset", top: 0, up: true })
    expect(computeChatKeyScroll("Home", 850, 600, 2000)).toEqual({ kind: "offset", top: 0, up: true })
    expect(computeChatKeyScroll("End", 200, 600, 2000)).toEqual({ kind: "end" })
  })
})
