// Keyboard navigation for the active chat timeline (ArrowUp, ArrowDown, PageUp, PageDown,
// Home, End). Handles scrolling even when focus is outside the timeline element (e.g. on
// document.body or a neutral chat area), without ever hijacking text inputs, dialogs,
// menus, popovers, side panels, or modifier shortcuts.

const LINE_STEP_PX = 72
const PAGE_RATIO = 0.85

const INTERACTIVE_BLOCKERS = [
  "input",
  "textarea",
  "select",
  "[contenteditable]",
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='menu']",
  "[role='menubar']",
  "[role='listbox']",
  "[role='radiogroup']",
  "[role='slider']",
  "[role='tablist']",
  "[role='combobox']",
  "[role='tree']"
].join(", ")

export type ChatScrollKey = "ArrowUp" | "ArrowDown" | "PageUp" | "PageDown" | "Home" | "End"

const isChatScrollKey = (key: string): key is ChatScrollKey =>
  key === "ArrowUp" || key === "ArrowDown" || key === "PageUp" || key === "PageDown" || key === "Home" || key === "End"

/** Whether a keyboard event should scroll the active chat timeline. */
export const shouldHandleChatKey = (
  event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "target">,
  list: HTMLElement,
  embedded: boolean
): boolean => {
  if (event.defaultPrevented) return false
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  if (!isChatScrollKey(event.key)) return false
  // Don't hijack while any modal dialog or open popup owns keyboard focus.
  if (document.querySelector("[role='dialog'], [role='alertdialog']")) return false

  const active = document.activeElement
  const target = event.target instanceof Element ? event.target : active instanceof Element ? active : null

  if (embedded) {
    // An embedded side-chat only handles keys when focus is already inside its own list.
    return target !== null && list.contains(target)
  }

  if (target) {
    if (target.closest(INTERACTIVE_BLOCKERS)) return false
    // If focus is inside a separate sidebar, navigation drawer, or side panel, leave its keys alone.
    const outsideRegion = target.closest("aside, nav, [data-panel]")
    if (outsideRegion && !outsideRegion.contains(list)) return false
    // If focus is inside another scrollable element that isn't the chat list or an ancestor of it, let it scroll.
    const scrollHost = findScrollableAncestor(target)
    if (scrollHost && scrollHost !== list && !scrollHost.contains(list) && !list.contains(scrollHost)) return false
  }
  return true
}

const findScrollableAncestor = (el: Element): HTMLElement | null => {
  let node: Element | null = el
  while (node && node !== document.body && node !== document.documentElement) {
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 2) {
      const overflowY = getComputedStyle(node).overflowY
      if (overflowY === "auto" || overflowY === "scroll") return node
    }
    node = node.parentElement
  }
  return null
}

/** Compute the scroll action for one chat navigation key press. */
export const computeChatKeyScroll = (
  key: ChatScrollKey,
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number
): { readonly kind: "offset"; readonly top: number; readonly up: boolean } | { readonly kind: "end" } => {
  const maxTop = Math.max(0, scrollHeight - clientHeight)
  const pageStep = Math.max(120, Math.round(clientHeight * PAGE_RATIO))
  switch (key) {
    case "ArrowUp":
      return { kind: "offset", top: Math.max(0, scrollTop - LINE_STEP_PX), up: true }
    case "ArrowDown":
      return { kind: "offset", top: Math.min(maxTop, scrollTop + LINE_STEP_PX), up: false }
    case "PageUp":
      return { kind: "offset", top: Math.max(0, scrollTop - pageStep), up: true }
    case "PageDown":
      return { kind: "offset", top: Math.min(maxTop, scrollTop + pageStep), up: false }
    case "Home":
      return { kind: "offset", top: 0, up: true }
    case "End":
      return { kind: "end" }
  }
}
