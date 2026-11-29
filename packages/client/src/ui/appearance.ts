// The account's theme and custom CSS on the page (owner, 2026-11-29). The account's display
// preferences hold both; this browser keeps only the last theme each account showed, as a hint
// that `public/theme.js` reads before the first paint, so a reload doesn't flash the other theme.
// theme.js runs before the app knows who is signed in, so the browser also keeps the account
// that's signed in; signing out forgets it, and the sign-in page follows the system.
import type { ThemeChoice } from "@dreamspan/shared/chatApi.ts"
import { type CustomCssImport, parseCustomCss } from "@dreamspan/shared/customCssSources.ts"

/** The paint hint's key for one account. `public/theme.js` reads the same one. */
export const themeHintKey = (userId: string) => `dreamspan.themeHint:${userId}`
/** The account signed in in this browser, whose hint `public/theme.js` paints with. */
export const THEME_USER_KEY = "dreamspan.themeUser"

interface ThemeRoot {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}
interface HintStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const storage = (): HintStore | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage
  } catch {
    return null
  }
}

const quietly = (run: () => void) => {
  try {
    run()
  } catch {
    // Private windows and blocked storage: the account still holds the choice.
  }
}

/** The account the paint hint is for, as `theme.js` reads it. */
export const readThemeUser = (store: HintStore | null = storage()): string | null => {
  try {
    return store?.getItem(THEME_USER_KEY) || null
  } catch {
    return null
  }
}

/** An account's hint in this browser, as `theme.js` reads it: light, dark or none (the system's). */
export const readThemeHint = (userId: string | null, store: HintStore | null = storage()): "light" | "dark" | null => {
  if (userId === null) return null
  try {
    const value = store?.getItem(themeHintKey(userId))
    return value === "light" || value === "dark" ? value : null
  } catch {
    return null
  }
}

/** Signed out: the next page load (the sign-in page) paints with no account's theme. */
export const forgetThemeUser = (store: HintStore | null = storage()) => quietly(() => store?.removeItem(THEME_USER_KEY))

/**
 * Puts the account's theme on the root: `data-theme` for light or dark, none for the system's.
 * It takes away only a `data-theme` it (or the paint hint) put there, so one set by other code
 * is left alone while the account follows the system.
 */
export class ThemeApplier {
  private applied: "light" | "dark" | null
  private userId: string | null
  private readonly root: ThemeRoot
  private readonly store: HintStore | null
  constructor(root: ThemeRoot, store: HintStore | null = storage()) {
    this.root = root
    this.store = store
    // What theme.js painted with.
    this.userId = readThemeUser(store)
    this.applied = readThemeHint(this.userId, store)
  }
  private show(theme: "light" | "dark" | null) {
    if (theme === null) {
      if (this.applied !== null && this.root.getAttribute("data-theme") === this.applied)
        this.root.removeAttribute("data-theme")
    } else this.root.setAttribute("data-theme", theme)
    this.applied = theme
  }
  /**
   * The signed-in account: kept for theme.js, and until its choice is read, its own hint on the
   * page, never one another account left (a sign-in after an expired session, say).
   */
  signIn(userId: string) {
    quietly(() => this.store?.setItem(THEME_USER_KEY, userId))
    if (this.userId === userId) return
    this.userId = userId
    this.show(readThemeHint(userId, this.store))
  }
  apply(choice: ThemeChoice) {
    this.show(choice === "system" ? null : choice)
    const userId = this.userId
    if (userId === null) return
    quietly(() => {
      if (choice === "system") this.store?.removeItem(themeHintKey(userId))
      else this.store?.setItem(themeHintKey(userId), choice)
    })
  }
  /** Signed out: the account's theme leaves the page, and the next load follows the system. */
  signOut() {
    this.show(null)
    this.userId = null
    forgetThemeUser(this.store)
  }
}

/**
 * `?customCss=off` on the address a page loaded with: that tab runs without the account's custom
 * CSS until it reloads without it, so a stylesheet that hides Settings can still be fixed.
 */
export const customCssSuspended = (search: string) => new URLSearchParams(search).get("customCss") === "off"

/** The stylesheet to apply: the account's, while it's on and the tab hasn't suspended it. */
export const customCssToApply = (prefs: { customCss: string; customCssEnabled: boolean }, suspended: boolean) =>
  prefs.customCssEnabled && !suspended ? prefs.customCss : ""

interface SheetHost {
  adoptedStyleSheets: ReadonlyArray<CSSStyleSheet> | CSSStyleSheet[]
}

/** Where the stylesheet's `@import`s go: shown in order, before the stylesheet itself. */
export interface ImportLinks {
  show(imports: ReadonlyArray<CustomCssImport>): void
}

/** Whether the browser meets an import's `supports(…)` condition. */
const supported = (condition: string) => {
  try {
    return CSS.supports(condition) || CSS.supports(`(${condition})`)
  } catch {
    return false
  }
}

/**
 * The imports as `<link rel="stylesheet">` elements at the end of the head, after the app's
 * stylesheet. Document stylesheets come before adopted ones, so they come before the account's
 * own rules too, where an `@import` would. A link that stays is kept, so typing doesn't reload it.
 * Cascade layers of an import aren't kept. Each link that loads calls `loaded`.
 */
export class DocumentImportLinks implements ImportLinks {
  private links: Array<{ readonly key: string; readonly element: HTMLLinkElement }> = []
  private readonly doc: Document
  private readonly loaded: () => void
  constructor(doc: Document, loaded: () => void = () => {}) {
    this.doc = doc
    this.loaded = loaded
  }
  show(imports: ReadonlyArray<CustomCssImport>) {
    const wanted = imports.filter((rule) => rule.supports === null || supported(rule.supports))
    const keys = wanted.map((rule) => JSON.stringify([rule.url, rule.media]))
    if (keys.length === this.links.length && keys.every((key, i) => this.links[i]!.key === key)) return
    const spare = [...this.links]
    this.links = wanted.map((rule, i) => {
      const at = spare.findIndex((link) => link.key === keys[i])
      if (at !== -1) return spare.splice(at, 1)[0]!
      const element = this.doc.createElement("link")
      element.rel = "stylesheet"
      element.referrerPolicy = "no-referrer"
      element.setAttribute("data-custom-css-import", "")
      if (rule.media !== "") element.media = rule.media
      element.addEventListener("load", this.loaded)
      element.href = rule.url
      return { key: keys[i]!, element }
    })
    for (const link of spare) link.element.remove()
    // At the end of the head, in order; links already in order aren't moved.
    for (const { element } of this.links) if (element.parentNode !== this.doc.head) this.doc.head.append(element)
    const inOrder = this.links.every(
      ({ element }, i) =>
        i === 0 ||
        (this.links[i - 1]!.element.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    )
    if (!inOrder) for (const { element } of this.links) this.doc.head.append(element)
  }
}

/**
 * The account's CSS as a constructed stylesheet, last of the document's adopted sheets, so it
 * comes after the app's own and can override its tokens and rules. A constructed sheet is what
 * the page's CSP allows (it refuses `<style>` elements). A constructed sheet drops `@import`, so
 * the leading imports go to `links` instead. Empty text takes both off the document.
 */
export class CustomCssSheet {
  private sheet: CSSStyleSheet | null = null
  private readonly host: SheetHost
  private readonly make: () => CSSStyleSheet
  private readonly links: ImportLinks | null
  constructor(host: SheetHost, make: () => CSSStyleSheet, links: ImportLinks | null = null) {
    this.host = host
    this.make = make
    this.links = links
  }
  apply(css: string) {
    const others = this.host.adoptedStyleSheets.filter((sheet) => sheet !== this.sheet)
    if (css.trim() === "") {
      this.links?.show([])
      if (this.sheet && others.length !== this.host.adoptedStyleSheets.length) this.host.adoptedStyleSheets = others
      return
    }
    const { imports, rules } = parseCustomCss(css)
    this.links?.show(imports)
    this.sheet ??= this.make()
    // Rules it can't parse are dropped, as a stylesheet's are.
    this.sheet.replaceSync(rules)
    this.host.adoptedStyleSheets = [...others, this.sheet]
  }
}
