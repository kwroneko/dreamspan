// The account's theme, UI font scale and custom CSS on the page. The account's display
// preferences hold all three; this browser keeps only the last theme and font scale each account
// showed, as hints that `public/theme.js` reads before the first paint, so a reload doesn't flash
// the defaults. theme.js runs before the app knows who is signed in, so the browser also keeps the
// account that's signed in; signing out forgets it, and the sign-in page uses the defaults.
import { FONT_SCALE, type DisplayPrefs, type ThemeChoice } from "@dreamspan/shared/chatApi.ts"
import type { CSSProperties } from "react"

/** Chat text already inherits the UI scale through rem. Replace that factor when set. */
export function chatFontStyle({ chatFontScale, fontScale }: Pick<DisplayPrefs, "chatFontScale" | "fontScale">) {
  return chatFontScale === null ? undefined : ({ "--chat-font-ratio": chatFontScale / fontScale } as CSSProperties)
}

/** The paint hint's key for one account. `public/theme.js` reads the same one. */
export const themeHintKey = (userId: string) => `dreamspan.themeHint:${userId}`
/** The font scale paint hint's key for one account. `public/theme.js` reads the same one. */
export const fontScaleHintKey = (userId: string) => `dreamspan.fontScaleHint:${userId}`
/** The account signed in in this browser, whose hint `public/theme.js` paints with. */
export const THEME_USER_KEY = "dreamspan.themeUser"

interface ThemeRoot {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}
interface FontScaleRoot {
  readonly style: {
    getPropertyValue(name: string): string
    setProperty(name: string, value: string): void
    removeProperty(name: string): string | void
  }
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

const validFontScale = (value: number): number | null =>
  Number.isInteger(value) && value >= FONT_SCALE.min && value <= FONT_SCALE.max && value !== FONT_SCALE.default
    ? value
    : null

/** An account's font scale hint in this browser, as `theme.js` reads it: non-default percent or null. */
export const readFontScaleHint = (userId: string | null, store: HintStore | null = storage()): number | null => {
  if (userId === null) return null
  try {
    const raw = store?.getItem(fontScaleHintKey(userId))
    if (!raw || !/^\d+$/.test(raw)) return null
    return validFontScale(Number(raw))
  } catch {
    return null
  }
}

/**
 * Puts the account's UI font scale on the root as `--font-scale`, absent at the default (100%).
 * Leaves alone a `--font-scale` set by other code while the account is at the default.
 */
export class FontScaleApplier {
  private applied: number | null
  private userId: string | null
  private readonly root: FontScaleRoot
  private readonly store: HintStore | null
  constructor(root: FontScaleRoot, store: HintStore | null = storage()) {
    this.root = root
    this.store = store
    this.userId = readThemeUser(store)
    this.applied = readFontScaleHint(this.userId, store)
  }
  private show(scale: number | null) {
    if (scale === null) {
      if (
        this.applied !== null &&
        this.root.style.getPropertyValue("--font-scale").trim() === String(this.applied / 100)
      )
        this.root.style.removeProperty("--font-scale")
    } else this.root.style.setProperty("--font-scale", String(scale / 100))
    this.applied = scale
  }
  signIn(userId: string) {
    quietly(() => this.store?.setItem(THEME_USER_KEY, userId))
    if (this.userId === userId) return
    this.userId = userId
    this.show(readFontScaleHint(userId, this.store))
  }
  apply(scale: number) {
    const next = validFontScale(scale)
    this.show(next)
    const userId = this.userId
    if (userId === null) return
    quietly(() => {
      if (next === null) this.store?.removeItem(fontScaleHintKey(userId))
      else this.store?.setItem(fontScaleHintKey(userId), String(next))
    })
  }
  signOut() {
    this.show(null)
    this.userId = null
    forgetThemeUser(this.store)
  }
}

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

/**
 * The account's CSS as constructed stylesheets, in order, last of the document's adopted
 * sheets, so they come after the app's own and can override its tokens and rules. A
 * constructed sheet is what the page's CSP allows (it refuses `<style>` elements). Each text is
 * a sheet of its own (an imported stylesheet's copy, the account's rules), parsed apart, so
 * one's unbalanced text can't reach the next. Empty text takes them off the document.
 */
export class CustomCssSheet {
  private readonly sheets: Array<CSSStyleSheet> = []
  private readonly host: SheetHost
  private readonly make: () => CSSStyleSheet
  constructor(host: SheetHost, make: () => CSSStyleSheet) {
    this.host = host
    this.make = make
  }
  apply(css: string | ReadonlyArray<string>) {
    const texts = (typeof css === "string" ? [css] : css).filter((text) => text.trim() !== "")
    const others = this.host.adoptedStyleSheets.filter((sheet) => !this.sheets.includes(sheet))
    if (texts.length === 0) {
      if (others.length !== this.host.adoptedStyleSheets.length) this.host.adoptedStyleSheets = others
      return
    }
    while (this.sheets.length < texts.length) this.sheets.push(this.make())
    // Rules a sheet can't parse are dropped, as a stylesheet's are; @import isn't loaded.
    texts.forEach((text, i) => this.sheets[i]!.replaceSync(text))
    this.host.adoptedStyleSheets = [...others, ...this.sheets.slice(0, texts.length)]
  }
}
