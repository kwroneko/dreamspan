// The center column's state for one signed-in user: the layout (model.ts), each tab's own
// history, and the browser's URL kept on the focused tab (owner, 2026-11-05: links, Back and
// Forward and new browser tabs keep working).
//
// Every tab has an in-memory history its own router reads. A navigation inside a tab to the
// same item stays in it; to another item it opens that item (as a link would) unless it
// replaces (a chat being saved becomes its chat). While a tab is focused, its navigations are
// copied to the browser's history, and the browser's (the sidebar's links, Back, Forward)
// come back into the workbench: the focused tab's own item navigates it, another opens.
import type { RouterHistory } from "@tanstack/react-router"
import type { ReactNode } from "react"
import type { DropZone } from "./dropOpen.ts"
import {
  besideAt,
  current,
  decodeHistory,
  decodeOrder,
  destination,
  encodeHistory,
  freshHistory,
  matchSaved,
  replace,
  type ScrollMark,
  type TabHistory
} from "./history.ts"
import { affinityOf, defaultTitle, itemKey, shellKeys } from "./kinds.ts"
import {
  affinityFrame,
  allTabs,
  closeFrame,
  closeTab,
  closeTabs,
  type CloseWhich,
  maximizeFrame,
  stickTab,
  findTab,
  focusFrame,
  focusTab,
  focusedFrame,
  focusedTab,
  frameOfTab,
  frames,
  hasRoom,
  initialLayout,
  type Layout,
  type LayoutAction,
  minSize,
  moveTab,
  moveToNewFrame,
  neighbours,
  newId,
  type OpenOptions,
  openTab,
  openTabAt,
  pinTab,
  resizeSplit,
  restoreLayout,
  setTabHref,
  splitFrame,
  type Direction
} from "./model.ts"
import { layoutKeys, readLayoutParam, withoutLayoutParams } from "../../tabLayoutParams.ts"
import { middleWidthGrowth } from "../../ui/columnLayout.ts"
import { tabRouterHistory } from "./tabRouterHistory.ts"

export type HistoryState = Record<string, unknown>
type Action = "PUSH" | "REPLACE"

/** The history keys of TanStack's own, never copied between histories. */
const clean = (state: unknown): HistoryState => {
  if (typeof state !== "object" || state === null) return {}
  const { __TSR_index: _i, __TSR_key: _k, key: _key, ...rest } = state as Record<string, unknown>
  return rest
}

/** What a tab's view says about itself (`useTitle`, a chat's faces). */
export interface TabMeta {
  readonly title?: string
  readonly decoration?: { readonly key: string; readonly node: ReactNode }
  /** What the tab holds, as a named region (an editor: "Preset editor"). */
  readonly region?: string
}

const HOME = "/"

/** The browser tab's session storage, or null where it can't be used (spec/TAB-HISTORY.md §6). */
const session = (): Storage | null => {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage
  } catch {
    return null
  }
}
const readSession = (key: string) => {
  try {
    return session()?.getItem(key) ?? null
  } catch {
    return null
  }
}
const writeSession = (key: string, value: string | null) => {
  try {
    if (value === null) session()?.removeItem(key)
    else session()?.setItem(key, value)
  } catch {
    // Full or refused: the history lasts as long as the page.
  }
}
/** The keys in session storage that start with `prefix`. */
const sessionKeys = (prefix: string) => {
  const keys: Array<string> = []
  try {
    const store = session()
    if (!store) return keys
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key?.startsWith(prefix)) keys.push(key)
    }
  } catch {
    // As above.
  }
  return keys
}

/**
 * The sidebar's keys (`shellSearchKeys`) that differ from `before` in `after`, with their new
 * values (null: cleared); with no `before`, all of them as `after` has them.
 */
const shellDiff = (before: string | null, after: string) => {
  const was = before === null ? null : new URL(before, "http://tab.invalid").searchParams
  const now = new URL(after, "http://tab.invalid").searchParams
  const change = new Map<string, string | null>()
  for (const key of shellKeys()) {
    const value = now.get(key)
    if (was === null || was.get(key) !== value) change.set(key, value)
  }
  return change
}

/**
 * The sidebar's place a link carries when it opens beside or as a bare link: the params it
 * names, the rest as the sidebar has them; a link naming the scope (`character`, `forks`,
 * `side`) sets it whole, as the openers that scope it do (`sidebarCleared`).
 */
const SCOPE = ["character", "forks", "side"]
const shellCarried = (href: string) => {
  const now = new URL(href, "http://tab.invalid").searchParams
  const change = new Map<string, string | null>()
  for (const key of shellKeys()) if (now.has(key)) change.set(key, now.get(key))
  if (SCOPE.some((key) => change.has(key))) for (const key of SCOPE) if (!change.has(key)) change.set(key, null)
  return change
}

export class WorkbenchStore {
  layout: Layout
  private readonly listeners = new Set<() => void>()
  private readonly histories = new Map<string, RouterHistory>()
  /** Where a tab not yet mounted starts: its URL's history state. */
  private readonly initialState = new Map<string, HistoryState>()
  /** Where a new tab was opened from: its history's entry before its own, so Back returns. */
  private readonly openedFrom = new Map<string, string>()
  private readonly meta = new Map<string, { readonly item: string; readonly meta: TabMeta }>()
  private readonly metaListeners = new Set<() => void>()
  /** Tabs whose views show the side panel (chats), most recent decides who shows it. */
  private readonly panelTabs = new Set<string>()
  /** The sidebar's keys a tab's own navigation set or cleared, for the next mirror. */
  private shellChange: ReadonlyMap<string, string | null> | null = null
  private mirroring = false
  private applying = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private unsubscribe: (() => void) | null = null
  /** Tabs closed in this page, the last first, for Reopen closed tab (at most 20). */
  private closed: Array<{ readonly href: string; readonly frameId: string | undefined }> = []
  /** Tabs whose views have changes not yet saved (`UnsavedTracker`), for the tab's dot. */
  private readonly unsavedTabs = new Set<string>()
  /** The frames' room in px (Workbench.tsx), 0 while unmeasured or on a phone: no split is refused. */
  private room = { width: 0, height: 0 }
  /** Each tab's back and forward (history.ts), kept in session storage per browser tab. */
  private readonly tabHistories = new Map<string, TabHistory>()
  /** The place a tab's view names for the entry it shows (Home's search), for the hovers. */
  private readonly places = new Map<string, string>()
  private readonly entrySaves = new Map<string, () => void>()
  private readonly historyListeners = new Set<() => void>()
  /** Tabs whose history changed since it was last written. */
  private readonly unwritten = new Set<string>()
  private writeTimer: ReturnType<typeof setTimeout> | null = null
  private readonly historyKey: string

  readonly userId: string
  private readonly browser: RouterHistory
  private readonly save: (layout: Layout, deferSync?: boolean) => void
  /** Frames side by side (not a phone): only then do kinds open where their kind shows. */
  private readonly wide: () => boolean

  constructor(
    userId: string,
    browser: RouterHistory,
    saved: unknown,
    save: (layout: Layout, deferSync?: boolean) => void,
    wide: () => boolean = () => typeof matchMedia === "function" && matchMedia("(min-width: 1024px)").matches
  ) {
    this.userId = userId
    this.browser = browser
    this.save = save
    this.wide = wide
    // The browser tab's layout params stay on the browser's URL (tabLayoutParams.ts).
    const href = withoutLayoutParams(browser.location.href)
    const restored = restoreLayout(saved)
    this.layout = restored ? openTab(restored, href, itemKey) : initialLayout(href)
    const tab = focusedTab(this.layout)
    if (tab) this.initialState.set(tab.id, clean(browser.location.state))
    this.historyKey = `dreamspan.tabHistory.${userId}.`
    this.restoreHistories()
  }

  /**
   * A reload made the tab ids afresh: each restored tab takes the saved history of its place in
   * the saved order (same item, in layout order), its URL the layout's; the rest are dropped.
   */
  private restoreHistories() {
    const order = decodeOrder(readSession(`${this.historyKey}order`))
    const tabs = allTabs(this.layout)
    const matches = matchSaved(order, tabs, itemKey)
    const saved = new Map<string, TabHistory>()
    for (const [tabId, savedId] of matches) {
      const history = decodeHistory(readSession(`${this.historyKey}${savedId}`))
      if (history) saved.set(tabId, history)
    }
    for (const key of sessionKeys(this.historyKey)) writeSession(key, null)
    for (const tab of tabs) {
      const history = saved.get(tab.id)
      if (!history) continue
      const shown = current(history)
      this.tabHistories.set(tab.id, shown.href === tab.href ? history : replace(history, { href: tab.href }))
      this.unwritten.add(tab.id)
    }
  }

  /** Follows the browser's history; the returned function stops. */
  start() {
    // Sidebar actions can navigate through the browser router before the workbench sees the new URL.
    const unblock = this.browser.block({
      blockerFn: ({ currentLocation, nextLocation, action }) => {
        if (action === "PUSH" && nextLocation.href !== currentLocation.href) {
          const outgoing = focusedTab(this.layout)
          if (outgoing) this.flushEntry(outgoing.id)
        }
        return false
      },
      enableBeforeUnload: false
    })
    this.unsubscribe = this.browser.subscribe(({ location, action }) => {
      if (this.mirroring) return
      const traversal =
        action.type === "GO" ? action.index : action.type === "BACK" ? -1 : action.type === "FORWARD" ? 1 : 0
      this.fromBrowser(location.href, clean(location.state), action.type === "PUSH" ? "PUSH" : "REPLACE", traversal)
    })
    // The focused tab's URL, as its view settled it: the browser shows the same.
    this.mirror("REPLACE")
    // A fresh URL may have discarded this tab's previous frames without another change.
    // Keep the initial layout too, so a reload cannot bring those old frames back.
    this.flush()
    const leave = () => {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer)
        this.flush()
      }
      this.writeHistories()
    }
    window.addEventListener("pagehide", leave)
    return () => {
      window.removeEventListener("pagehide", leave)
      unblock()
      this.unsubscribe?.()
      if (this.saveTimer) {
        clearTimeout(this.saveTimer)
        this.flush()
      }
      this.writeHistories()
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }
  snapshot = () => this.layout

  /** The room the frames share now, measured by the view; splits that wouldn't fit are refused. */
  setRoom(width: number, height: number) {
    const next = { width: Math.round(width), height: Math.round(height) }
    if (next.width === this.room.width && next.height === this.room.height) return
    this.room = next
    for (const listener of this.listeners) listener()
  }
  /** Whether `next` leaves the frames it adds or shrinks room for their strips (`hasRoom`). */
  private fits(next: Layout) {
    const { width, height } = this.room
    const minimum = minSize(next.root, "x")
    const extra = width > 0 && minimum > width ? middleWidthGrowth(minimum) : 0
    return hasRoom(this.layout, next, width + extra, height)
  }
  /** Whether splitting a frame leaves both halves room for their strips. */
  canSplit = (frameId: string, direction: Direction) =>
    this.fits(splitFrame(this.layout, frameId, direction, { empty: true }))
  /** Whether a tab moved to a new frame beside one (its own by default) leaves room for both. */
  canMoveToSplit = (tabId: string, direction: Direction, frameId?: string, before = false) =>
    this.fits(moveToNewFrame(this.layout, tabId, direction, { ...(frameId ? { frameId } : {}), before }))
  /** An edge drop must leave room after any empty source frame closes. */
  canDrop = (frameId: string, zone: DropZone, tabId?: string) => {
    if (zone === "center") return true
    const direction = zone === "left" || zone === "right" ? "row" : "column"
    return tabId
      ? this.canMoveToSplit(tabId, direction, frameId, zone === "left" || zone === "top")
      : this.canSplit(frameId, direction)
  }

  private set(next: Layout, action: Action = "REPLACE", saveAfter = 0) {
    if (next === this.layout) return
    const before = focusedTab(this.layout)
    this.layout = next
    // Closing the last tab leaves Home, so the column and the URL always show something.
    if (allTabs(next).length === 0) {
      this.layout = openTab(next, HOME, itemKey)
    }
    // Closed views must not keep their pictures, reading state or deferred navigation alive.
    const live = new Set(allTabs(this.layout).map((tab) => tab.id))
    for (const values of [this.meta, this.initialState, this.openedFrom, this.unsavedTabs, this.places]) {
      for (const id of values.keys()) if (!live.has(id)) values.delete(id)
    }
    for (const id of this.tabHistories.keys())
      if (!live.has(id)) {
        this.tabHistories.delete(id)
        this.unwritten.delete(id)
        writeSession(`${this.historyKey}${id}`, null)
      }
    for (const listener of this.listeners) listener()
    this.schedule(saveAfter)
    const after = focusedTab(this.layout)
    if (after && (after.id !== before?.id || after.href !== before?.href)) {
      // The browser path stands for the focused tab in the saved layout. Publish both together
      // so reloading this navigation can't assign the new path to the previously focused tab.
      this.save(this.layout, true)
      this.mirror(action)
    }
  }

  /**
   * Saves the layout: at once for what the user did and a tab's URL change (a reload right after
   * keeps it), a moment later for a stream of changes (a divider dragged).
   */
  private schedule(after = 400) {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.flush(), after)
  }
  private flush() {
    this.saveTimer = null
    this.save(this.layout)
    // Which saved history is which tab's after a reload (the layout's ids are made afresh).
    const order = allTabs(this.layout).map((tab) => [tab.id, itemKey(tab.href)])
    writeSession(`${this.historyKey}order`, JSON.stringify(order))
    this.writeHistories()
  }

  // --- Each tab's history.

  /** A view can save its own history state while the outgoing entry still exists. */
  saveEntryOnLeave(tabId: string, save: () => void) {
    this.entrySaves.set(tabId, save)
    return () => {
      if (this.entrySaves.get(tabId) === save) this.entrySaves.delete(tabId)
    }
  }

  private flushEntry(tabId: string, mirror = true) {
    const save = this.entrySaves.get(tabId)
    if (!save) return
    const shellChange = this.shellChange
    const applying = this.applying
    this.shellChange = null
    this.applying ||= !mirror
    try {
      save()
      // A push in the same task would otherwise coalesce this replacement into the new entry.
      if (mirror && focusedTab(this.layout)?.id === tabId) this.browser.flush()
    } finally {
      this.applying = applying
      this.shellChange = shellChange
    }
  }

  /** A tab's router mounted with this history; the returned function forgets it. */
  attach(tabId: string, history: RouterHistory) {
    this.histories.set(tabId, history)
    const state = this.initialState.get(tabId)
    this.initialState.delete(tabId)
    const tab = findTab(this.layout, tabId)
    if (tab && (state || tab.href !== history.location.href)) this.apply(tabId, tab.href, state ?? {}, "REPLACE")
    const unsubscribe = history.subscribe(({ location, action }) => {
      if (this.applying) return
      this.fromTab(tabId, location.href, action.type === "PUSH" ? "PUSH" : "REPLACE")
    })
    return () => {
      unsubscribe()
      if (this.histories.get(tabId) === history) this.histories.delete(tabId)
    }
  }

  /**
   * The router history a tab's view runs on: its own back and forward (spec/TAB-HISTORY.md), from
   * session storage after a reload, else at its URL after the entry it was opened from (so a
   * page's own Back returns there). `scroll` takes the tab's scroll positions as it leaves an entry.
   */
  createHistory(tabId: string, scroll: () => ReadonlyArray<ScrollMark>): RouterHistory {
    if (!this.tabHistories.has(tabId)) {
      const href = findTab(this.layout, tabId)?.href ?? HOME
      this.tabHistories.set(tabId, freshHistory(href, this.openedFrom.get(tabId)))
      this.openedFrom.delete(tabId)
      this.historyChanged(tabId)
    }
    return tabRouterHistory({
      get: () => this.tabHistories.get(tabId) ?? freshHistory(HOME),
      set: (next) => this.setHistory(tabId, next),
      leaving: () => {
        const label = this.places.get(tabId) ?? this.metaOf(tabId)?.title
        return { scroll: scroll(), ...(label !== undefined ? { label } : {}) }
      }
    })
  }

  private setHistory(tabId: string, next: TabHistory) {
    if (!findTab(this.layout, tabId)) return
    // Another item's entry: what the view named for the last one isn't this one's (the same
    // item's view stays and names its new place itself).
    const before = this.tabHistories.get(tabId)
    if (!before || itemKey(current(before).href) !== itemKey(current(next).href)) this.places.delete(tabId)
    this.tabHistories.set(tabId, next)
    this.historyChanged(tabId)
  }

  private historyChanged(tabId: string) {
    this.unwritten.add(tabId)
    this.writeTimer ??= setTimeout(() => this.writeHistories(), 150)
    for (const listener of this.historyListeners) listener()
  }

  private writeHistories() {
    if (this.writeTimer) clearTimeout(this.writeTimer)
    this.writeTimer = null
    for (const id of this.unwritten) {
      const history = this.tabHistories.get(id)
      writeSession(`${this.historyKey}${id}`, history ? encodeHistory(history) : null)
    }
    this.unwritten.clear()
  }

  subscribeHistory = (listener: () => void) => {
    this.historyListeners.add(listener)
    return () => void this.historyListeners.delete(listener)
  }

  /** What the arrow `delta` steps from the tab would go to, as its hover names it; null: nowhere. */
  stepLabel = (tabId: string, delta: -1 | 1) => {
    const history = this.tabHistories.get(tabId)
    const entry = history && destination(history, delta)
    return entry ? (entry.label ?? defaultTitle(entry.href)) : null
  }

  /** The place the view names for the entry it shows (Home's search); undefined: its title. */
  setPlace(tabId: string, label: string | undefined) {
    if (label === undefined) this.places.delete(tabId)
    else this.places.set(tabId, label)
  }

  /** The entry the tab shows: its history state and the scroll positions taken when it was left. */
  shownEntry = (tabId: string) => {
    const history = this.tabHistories.get(tabId)
    return history ? current(history) : undefined
  }

  /**
   * ← or → in the tab's frame: the tab shows the entry `delta` steps away, focused. An item another
   * tab of its frame shows is revealed there instead, as a link to it would (one tab per item).
   */
  step(tabId: string, delta: -1 | 1) {
    const history = this.tabHistories.get(tabId)
    const entry = history && destination(history, delta)
    const router = this.histories.get(tabId)
    if (!entry || !router) return
    const frame = frameOfTab(this.layout, tabId)
    const twin = frame?.tabs.find((t) => t.id !== tabId && itemKey(t.href) === itemKey(entry.href))
    if (twin) {
      this.focusTab(twin.id)
      return
    }
    if (focusedTab(this.layout)?.id !== tabId) this.focusTab(tabId)
    // The tab's own subscriber takes it from here (fromTab): the tab's URL, and the browser's
    // replaced rather than pushed, so the browser's Back is as it was.
    this.flushEntry(tabId)
    router.go(delta)
  }

  /**
   * The browser went back or forward to `href`: when that's the entry right beside the one the
   * tab shows, the tab moves there instead of writing over the entry it shows.
   */
  private traverse(tabId: string, href: string, traversal: number) {
    const history = this.tabHistories.get(tabId)
    const router = this.histories.get(tabId)
    const delta = history ? besideAt(history, href, traversal) : 0
    if (!router || delta === 0) return false
    this.applying = true
    try {
      router.go(delta)
    } finally {
      this.applying = false
    }
    return true
  }

  /** Whether a navigation inside a tab leaves for another item: it opens there instead. */
  leaves(tabId: string, href: string, state: unknown, action: string) {
    if (this.applying) return false
    const tab = findTab(this.layout, tabId)
    if (!tab || action !== "PUSH") return false
    if (href !== tab.href) this.flushEntry(tabId)
    if (itemKey(href) === itemKey(tab.href)) return false
    // A link in a tab opens in that tab's frame, never in another (VS Code opens in the group
    // clicked in): another frame showing the item keeps its place and scroll.
    const frame = frameOfTab(this.layout, tabId)
    if (!frame) return false
    // A preview tab goes there itself, as navigating did before tabs (fromTab), unless another
    // tab of its frame has that item open.
    const twin = frame.tabs.some((t) => itemKey(t.href) === itemKey(href))
    // An item whose kind is showing in another frame opens there; this tab stays as it is.
    const affine = this.wide() ? affinityFrame(this.layout, href, itemKey, affinityOf) : undefined
    // An item of a kind that opens where it's shown (the request inspector) never takes over a
    // tab of another kind (owner, 2026-11-23: the inspector opens in a new tab beside the chat):
    // an italic opener is kept first, so the item opens beside it or in the frame's other preview.
    const group = this.wide() ? affinityOf(href) : null
    const besideOpener = group !== null && affinityOf(tab.href) !== group
    if (tab.preview && !twin && !besideOpener && (!affine || affine.id === frame.id)) return false
    if (besideOpener && tab.preview && !twin && !affine) this.layout = pinTab(this.layout, tabId)
    // The view navigated to that URL whole: its sidebar keys are what the sidebar shows next.
    this.shellChange = shellDiff(null, href)
    this.open(href, { state: clean(state), frame: frame.id })
    this.shellChange = null
    return true
  }

  private apply(tabId: string, href: string, state: HistoryState, action: Action) {
    const history = this.histories.get(tabId)
    if (!history) {
      this.initialState.set(tabId, state)
      return
    }
    this.applying = true
    try {
      if (action === "PUSH") history.push(href, state, { ignoreBlocker: true })
      else history.replace(href, state, { ignoreBlocker: true })
    } finally {
      this.applying = false
    }
  }

  private fromTab(tabId: string, href: string, action: Action) {
    const key = itemKey(href)
    // Became an item another tab of its frame has open (a replace): that tab shows it instead.
    const twin = frameOfTab(this.layout, tabId)?.tabs.find((t) => t.id !== tabId && itemKey(t.href) === key)
    if (twin) {
      const next = focusTab(setTabHref(closeTab(this.layout, tabId), twin.id, href), twin.id)
      this.apply(twin.id, href, {}, "REPLACE")
      this.set(next)
      return
    }
    const focused = focusedTab(this.layout)?.id === tabId
    const before = this.layout
    // An item opened in a preview takes the link's sidebar scope, even if that same scope
    // was already in the tab's old URL and the shared sidebar has moved elsewhere.
    if (focused) {
      const previous = findTab(before, tabId)?.href ?? null
      const change = shellDiff(previous, href)
      if (action === "PUSH" && previous !== null && itemKey(previous) !== key)
        for (const [param, value] of shellCarried(href)) change.set(param, value)
      this.shellChange = change
    }
    this.layout = setTabHref(this.layout, tabId, href)
    if (before !== this.layout) {
      for (const listener of this.listeners) listener()
      // At once (after this tick's other changes): a reload right after an unfocused tab's change
      // (an entry opened in the panel beside) keeps it. The focused tab's URL is the browser's,
      // so its changes leave the saved layout as it was.
      this.schedule(0)
    }
    if (focused) this.mirror(action)
  }

  private fromBrowser(browserHref: string, state: HistoryState, action: Action, traversal: number) {
    const href = withoutLayoutParams(browserHref)
    const focused = focusedTab(this.layout)
    // The browser has already moved. Only the outgoing tab history still shows the entry to save.
    if (traversal && focused) this.flushEntry(focused.id, false)
    if (focused && itemKey(focused.href) === itemKey(href)) {
      // The tab first, so the browser's URL (Back's place) isn't copied back over it.
      if (!traversal || !this.traverse(focused.id, href, traversal)) this.apply(focused.id, href, state, action)
      this.set(setTabHref(this.layout, focused.id, href))
      return
    }
    // The browser has its entry already: the URL is corrected in place, not pushed again.
    this.open(href, { state, mirror: "REPLACE", traversal })
  }

  /** The browser's URL: the focused tab's, with the sidebar's place as the browser has it. */
  private mirror(action: Action) {
    const tab = focusedTab(this.layout)
    if (!tab) return
    const history = this.histories.get(tab.id)
    const location = history?.location
    const href = this.withShellParams(location?.href ?? tab.href)
    let state = clean(location?.state)
    if (href === this.browser.location.href) {
      // The same place: only what the view keeps in its history state (a chat's reading place).
      const browserState = clean(this.browser.location.state)
      const same = (key: string, value: unknown) => JSON.stringify(browserState[key]) === JSON.stringify(value)
      if (Object.entries(state).every(([key, value]) => same(key, value))) return
      state = { ...browserState, ...state }
      action = "REPLACE"
    }
    this.mirroring = true
    try {
      if (action === "PUSH") this.browser.push(href, state, { ignoreBlocker: true })
      else this.browser.replace(href, state, { ignoreBlocker: true })
    } finally {
      this.mirroring = false
    }
  }

  private withShellParams(href: string) {
    const keys = shellKeys()
    const layout = layoutKeys()
    const change = this.shellChange
    this.shellChange = null
    if (keys.size === 0 && layout.size === 0) return href
    const url = new URL(href, "http://tab.invalid")
    const current = new URL(this.browser.location.href, "http://tab.invalid")
    for (const key of [...keys, ...layout]) url.searchParams.delete(key)
    for (const key of keys) {
      const value = change?.has(key) ? change.get(key) : current.searchParams.get(key)
      if (value !== null && value !== undefined) url.searchParams.set(key, value)
    }
    // The layout is the browser tab's, as the page holds it (tabLayoutParams.ts).
    for (const key of layout) {
      const value = readLayoutParam(key)
      if (value !== null) url.searchParams.set(key, value)
    }
    const search = url.searchParams.toString()
    return `${url.pathname}${search ? `?${search}` : ""}${url.hash}`
  }

  // --- What the user does.

  /**
   * Opens an item (model.ts `openTab`), at its URL's history state. A plain open: an item whose
   * kind opens where it's shown goes there (`TabKind.opensWhereShown`), where frames sit side by
   * side, unless `affinity` is false (Open beside, a drop, a tab reopened in its frame).
   */
  open(
    link: string,
    options: Omit<OpenOptions, "affinity"> & {
      state?: HistoryState
      mirror?: Action
      affinity?: boolean
      /** The browser's history delta: a tab whose entry beside is this moves there. */
      traversal?: number
    } = {}
  ) {
    const href = withoutLayoutParams(link)
    const { state, mirror = "PUSH", affinity = true, near, traversal = 0, ...rest } = options
    const outgoing = focusedTab(this.layout)
    if (mirror === "PUSH" && outgoing && outgoing.href !== href) this.flushEntry(outgoing.id)
    const { layout: next, tabId } = openTabAt(this.layout, href, itemKey, {
      ...rest,
      ...(affinity && this.wide() ? { affinity: affinityOf } : {}),
      // A phone opens in place: affinity is for frames side by side.
      ...(near && this.wide() ? { near } : {}),
      id: rest.id ?? newId("t")
    })
    // A tab already mounted (the item's own, or the preview taking it) navigates in place.
    if (findTab(this.layout, tabId)) {
      if (!traversal || !this.traverse(tabId, href, traversal)) this.apply(tabId, href, state ?? {}, "PUSH")
    } else {
      if (state && Object.keys(state).length > 0) this.initialState.set(tabId, state)
      // Back inside the new tab (an Import page's own Back) returns to where it was opened.
      const from = focusedTab(this.layout)
      const fromHref = from && (this.histories.get(from.id)?.location.href ?? from.href)
      if (fromHref && itemKey(fromHref) !== itemKey(href)) this.openedFrom.set(tabId, fromHref)
    }
    // Opening pushes a place in the browser's history, so Back returns to what was shown.
    this.set(next, mirror)
    return tabId
  }

  focusTab(tabId: string) {
    this.set(focusTab(this.layout, tabId))
  }
  focusFrame(frameId: string) {
    this.set(focusFrame(this.layout, frameId))
  }
  pin(tabId: string) {
    this.set(pinTab(this.layout, tabId))
  }
  /** The tab with this item, kept open (a double click where it was opened): the focused one's. */
  pinItem(href: string) {
    const key = itemKey(href)
    const focused = focusedTab(this.layout)
    const tab =
      focused && itemKey(focused.href) === key ? focused : allTabs(this.layout).find((t) => itemKey(t.href) === key)
    if (tab) this.pin(tab.id)
  }
  close(tabId: string) {
    this.closing(closeTab(this.layout, tabId))
  }
  closeOthers(tabId: string) {
    this.closeTabs(tabId, "others")
  }
  /** Close others, to the right, all, or saved, in the tab's frame; pinned tabs stay. */
  closeTabs(tabId: string, which: CloseWhich) {
    this.closing(closeTabs(this.layout, tabId, which, (id) => this.unsavedTabs.has(id)))
  }
  closeFrame(frameId: string) {
    this.closing(closeFrame(this.layout, frameId))
  }
  /** Sets a layout that closed tabs, remembering them for Reopen closed tab. */
  private closing(next: Layout) {
    const kept = new Set(allTabs(next).map((t) => t.id))
    const gone = frames(this.layout.root).flatMap((f) =>
      f.tabs.filter((t) => !kept.has(t.id)).map((t) => ({ href: t.href, frameId: f.id }))
    )
    this.closed = [...gone.reverse(), ...this.closed].slice(0, 20)
    this.set(next)
  }
  get canReopen() {
    return this.closed.length > 0
  }
  /** Opens the tab closed last again, in its frame if that's still there (kept). */
  reopenClosed() {
    const [last, ...rest] = this.closed
    if (!last) return
    this.closed = rest
    const frame = this.frames().some((f) => f.id === last.frameId) ? last.frameId : undefined
    this.open(last.href, { preview: false, affinity: false, ...(frame ? { frame } : {}) })
  }
  stick(tabId: string, sticky: boolean) {
    this.set(stickTab(this.layout, tabId, sticky))
  }
  /** Shows a frame alone, or every frame again (`null`). */
  maximize(frameId: string | null) {
    this.set(maximizeFrame(this.layout, frameId))
  }
  setUnsaved(tabId: string, unsaved: boolean) {
    if (this.unsavedTabs.has(tabId) === unsaved) return
    if (unsaved) this.unsavedTabs.add(tabId)
    else this.unsavedTabs.delete(tabId)
    for (const listener of this.metaListeners) listener()
  }
  isUnsaved = (tabId: string) => this.unsavedTabs.has(tabId)
  /** Splits a frame; the new frame shows the shown tab's item too, at the same place. */
  split(frameId: string, direction: Direction) {
    if (!this.canSplit(frameId, direction)) return
    const frame = this.frames().find((f) => f.id === frameId)
    const shown = frame?.active ? this.histories.get(frame.active) : undefined
    const copyId = newId("t")
    if (shown) this.initialState.set(copyId, clean(shown.location.state))
    this.set(splitFrame(this.layout, frameId, direction, { copyId }))
  }
  /** Does what a tab's menu item names (`canApply` says whether it changes anything). */
  act(action: LayoutAction) {
    if (action.type === "split") this.split(action.frameId, action.direction)
    else if (action.type === "move") {
      if (action.frameId) this.move(action.tabId, action.frameId)
    } else this.moveToSplit(action.tabId, action.direction, undefined, action.before ?? false)
  }
  move(tabId: string, frameId: string, index?: number) {
    this.set(moveTab(this.layout, tabId, frameId, index, itemKey))
  }
  /**
   * Opens an item from inside a frame (a link in one of its tabs): in that frame, never another,
   * so a frame showing the same item elsewhere keeps its place. Unknown frames open as `open`.
   */
  openIn(frameId: string | undefined, href: string, options: Omit<OpenOptions, "affinity"> & { whole?: boolean } = {}) {
    const { whole = false, ...rest } = options
    const frame = frames(this.layout.root).find((f) => f.id === frameId)?.id
    // `whole`: a link followed as a whole URL, its sidebar place included.
    if (whole) this.shellChange = shellCarried(href)
    try {
      return this.open(href, { ...rest, ...(frame ? { frame } : {}) })
    } finally {
      this.shellChange = null
    }
  }
  /** A middle-click keeps the destination behind the current tab, even when reading a preview. */
  openInBackground(frameId: string | undefined, href: string) {
    const frame = this.frames().find((f) => f.id === frameId) ?? focusedFrame(this.layout)
    const shown = frame.tabs.find((t) => t.id === frame.active)
    // A frame has one tab per item. Leave a second view of the shown item (e.g. another
    // branch of this chat) to the browser so we never navigate the reader away.
    if (shown && itemKey(shown.href) === itemKey(href)) return false
    this.open(href, { frame: frame.id, background: true, affinity: false, mirror: "REPLACE" })
    return true
  }
  /** The frame a tab is in. */
  frameOf(tabId: string) {
    return frameOfTab(this.layout, tabId)?.id
  }
  /**
   * Opens an item to the side (VS Code's Open to the Side): in the frame on the right of the
   * focused one, else in a new frame there. Kept, as a deliberate open. `preview` (a card's page
   * beside, to read card after card): it takes that frame's preview tab, and focus stays where it
   * was, so the next one beside replaces it rather than splitting again.
   */
  openBeside(href: string, { preview = false }: { readonly preview?: boolean } = {}) {
    const focused = focusedFrame(this.layout)
    const near = neighbours(this.layout, focused.id)
    let frame = near.right
    if (!frame && this.canSplit(focused.id, "row")) {
      frame = newId("f")
      this.layout = splitFrame(this.layout, focused.id, "row", { newFrameId: frame, empty: true })
    }
    // No room for another frame: the frame on the left, else any other, else this one.
    frame ??= near.left ?? this.frames().find((f) => f.id !== focused.id)?.id ?? focused.id
    // The link's sidebar place comes with it, as a click on it would bring it (a character's
    // tile scopes the sidebar to the character's chats).
    this.shellChange = shellCarried(href)
    try {
      const tabId = this.open(href, { frame, preview, affinity: false, mirror: preview ? "REPLACE" : "PUSH" })
      if (preview) this.set(focusFrame(this.layout, focused.id))
      return tabId
    } finally {
      this.shellChange = null
    }
  }
  /**
   * Opens an item beside a frame, never in it (a workshop popped out of a story's side panel):
   * focuses the item's tab if one is open anywhere; else opens it as a kept tab in a neighbouring
   * frame (the right one first), splitting the frame when it's alone. The frame's tabs stay.
   */
  openBesideOf(frameId: string | undefined, href: string) {
    const key = itemKey(href)
    const existing = allTabs(this.layout).find((t) => itemKey(t.href) === key)
    if (existing) {
      this.focusTab(existing.id)
      return existing.id
    }
    return this.openNextTo(frameId, href)
  }
  /**
   * Opens an item in the frame next to a frame, even one the frame itself shows (the chat's
   * messages beside its summaries, owner 2026-11-30): a neighbouring frame (the right one first)
   * is used again rather than another split, its tab of the item shown at the new URL if it has
   * one; with none, the frame is split to the right. The frame's own tabs stay. `state`: the
   * history state the item opens with (a chat's place to open at).
   */
  openNextTo(frameId: string | undefined, href: string, state?: HistoryState) {
    const from = (frameId && this.frames().find((f) => f.id === frameId)?.id) || focusedFrame(this.layout).id
    const near = neighbours(this.layout, from)
    let frame = near.right ?? near.left ?? near.down ?? near.up ?? this.frames().find((f) => f.id !== from)?.id
    if (!frame && this.canSplit(from, "row")) {
      frame = newId("f")
      this.layout = splitFrame(this.layout, from, "row", { newFrameId: frame, empty: true })
    }
    // No room beside it: in the frame itself.
    frame ??= from
    // Beside what that frame shows, never in place of its preview tab (as `dropOpen`).
    const preview = this.frames()
      .find((f) => f.id === frame)
      ?.tabs.find((t) => t.preview)
    if (preview) this.layout = pinTab(this.layout, preview.id)
    return this.open(href, { frame, preview: false, affinity: false, ...(state ? { state } : {}) })
  }
  /**
   * Moves a tab into a new frame beside a frame (its own by default): `before` puts it on the
   * left or above, as a tab dropped on that edge does. A frame's only tab leaves its frame
   * first (`moveToNewFrame`).
   */
  moveToSplit(tabId: string, direction: Direction, frameId?: string, before = false) {
    if (!this.canMoveToSplit(tabId, direction, frameId, before)) return
    this.set(moveToNewFrame(this.layout, tabId, direction, { ...(frameId ? { frameId } : {}), before }))
  }
  /**
   * Opens an item dropped on a frame (a picture dragged from the portrait column), kept: into
   * the frame beside its tabs (its preview tab is kept too), at `index` in its strip when
   * dropped there, or into a new frame on that side.
   */
  dropOpen(href: string, frameId: string, zone: DropZone, index?: number) {
    const frame = this.frames().find((f) => f.id === frameId)
    if (!frame) return
    if (zone === "center") {
      // Put beside what the frame shows, never in place of its preview tab.
      const preview = frame.tabs.find((t) => t.preview)
      if (preview) this.layout = pinTab(this.layout, preview.id)
      const tabId = this.open(href, { frame: frameId, preview: false, affinity: false })
      if (index !== undefined) {
        // The drop names a boundary before opening added the tab. Follow the tab on its
        // right, whose index may have shifted, so moving uses the current strip's boundary.
        const before = frame.tabs[index]
        const tabs = frameOfTab(this.layout, tabId)!.tabs
        this.move(tabId, frameId, before ? tabs.findIndex((t) => t.id === before.id) : tabs.length)
      }
      return
    }
    if (!this.canDrop(frameId, zone)) return
    const id = newId("f")
    this.layout = splitFrame(this.layout, frameId, zone === "left" || zone === "right" ? "row" : "column", {
      newFrameId: id,
      before: zone === "left" || zone === "top",
      empty: true
    })
    this.open(href, { frame: id, preview: false, affinity: false })
  }
  resize(splitId: string, sizes: ReadonlyArray<number>) {
    this.set(resizeSplit(this.layout, splitId, sizes), "REPLACE", 400)
  }

  // --- What views say about themselves.

  setMeta(tabId: string, meta: TabMeta) {
    // What a view said is about the item it showed: a tab that took another item starts over.
    const tab = findTab(this.layout, tabId)
    if (!tab) return
    const item = itemKey(tab.href)
    const stored = this.meta.get(tabId)
    const before = stored?.item === item ? stored.meta : undefined
    if (
      before &&
      (meta.title === undefined || before.title === meta.title) &&
      (meta.decoration === undefined || before.decoration?.key === meta.decoration.key) &&
      (meta.region === undefined || before.region === meta.region)
    )
      return
    this.meta.set(tabId, { item, meta: { ...before, ...meta } })
    for (const listener of this.metaListeners) listener()
  }
  /** What the tab's view says about the item it shows now. */
  metaOf = (tabId: string) => {
    const stored = this.meta.get(tabId)
    const tab = findTab(this.layout, tabId)
    return stored && tab && stored.item === itemKey(tab.href) ? stored.meta : undefined
  }
  subscribeMeta = (listener: () => void) => {
    this.metaListeners.add(listener)
    return () => void this.metaListeners.delete(listener)
  }

  /** A view that shows the side panel while mounted; the returned function stops. */
  addPanelTab(tabId: string) {
    this.panelTabs.add(tabId)
    for (const listener of this.listeners) listener()
    return () => {
      this.panelTabs.delete(tabId)
      for (const listener of this.listeners) listener()
    }
  }
  /**
   * The tab whose side panel shows (owner direction, 2026-11-05: the panels follow the frame
   * last focused): the chat focused last among those shown, or the chat an editor shown was
   * opened from; on a phone only the tab shown has one.
   */
  panelOwner(wide: boolean) {
    if (!wide) {
      const tab = focusedTab(this.layout)
      return tab && this.panelTabs.has(tab.id) ? tab.id : null
    }
    // The tab focused last that is a chat, or an editor opened from a chat (its `?chat=`): that
    // chat's panel, even once another tab shows over it in its frame (owner, 2026-11-07: "Why
    // can't it remain attached to the chat it was on before?"). Pictures, library pages, Home
    // and other tabs never take it; it hides only when no chat is open.
    for (const id of this.layout.recent) {
      const tab = findTab(this.layout, id)
      if (!tab) continue
      if (this.panelTabs.has(id)) return id
      const url = new URL(tab.href, "http://tab.invalid")
      const params = url.searchParams
      const chat = params.get("chat")
      if (!chat) continue
      const key = itemKey(`/chats/${chat}`)
      const fork = params.get("chatFork")
      const matches = (candidate: typeof tab) =>
        this.panelTabs.has(candidate.id) &&
        itemKey(candidate.href) === key &&
        (fork === null || new URL(candidate.href, url).searchParams.get("fork") === fork)
      const sourceId = params.get("chatTab")
      const source = sourceId ? findTab(this.layout, sourceId) : undefined
      if (source && matches(source)) return source.id
      const owner = allTabs(this.layout).find(matches)
      if (owner) return owner.id
    }
    return null
  }

  frames() {
    return frames(this.layout.root)
  }
}
