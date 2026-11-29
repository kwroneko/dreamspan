// The account's theme and custom CSS on the page (owner, 2026-11-29). The account's display
// preferences hold both; this browser keeps only the last theme it showed, as a hint that
// `public/theme.js` reads before the first paint, so a reload doesn't flash the other theme.
import type { ThemeChoice } from "@dreamspan/shared/chatApi.ts"

/** The paint hint's key. `public/theme.js` reads the same one. */
export const THEME_HINT_KEY = "dreamspan.themeHint"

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

/** The hint this browser kept, as `theme.js` read it: light, dark or none (the system's). */
export const readThemeHint = (store: HintStore | null = storage()): "light" | "dark" | null => {
  try {
    const value = store?.getItem(THEME_HINT_KEY)
    return value === "light" || value === "dark" ? value : null
  } catch {
    return null
  }
}

const writeThemeHint = (choice: ThemeChoice, store: HintStore | null) => {
  try {
    if (choice === "system") store?.removeItem(THEME_HINT_KEY)
    else store?.setItem(THEME_HINT_KEY, choice)
  } catch {
    // Private windows and blocked storage: the account still holds the choice.
  }
}

/**
 * Puts the account's theme on the root: `data-theme` for light or dark, none for the system's.
 * It takes away only a `data-theme` it (or the paint hint) put there, so one set by other code
 * is left alone while the account follows the system.
 */
export class ThemeApplier {
  private applied: "light" | "dark" | null
  private readonly root: ThemeRoot
  private readonly store: HintStore | null
  constructor(root: ThemeRoot, store: HintStore | null = storage()) {
    this.root = root
    this.store = store
    this.applied = readThemeHint(store)
  }
  apply(choice: ThemeChoice) {
    if (choice === "system") {
      if (this.applied !== null && this.root.getAttribute("data-theme") === this.applied)
        this.root.removeAttribute("data-theme")
      this.applied = null
    } else {
      this.root.setAttribute("data-theme", choice)
      this.applied = choice
    }
    writeThemeHint(choice, this.store)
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
 * The account's CSS as a constructed stylesheet, last of the document's adopted sheets, so it
 * comes after the app's own and can override its tokens and rules. A constructed sheet is what
 * the page's CSP allows (it refuses `<style>` elements). Empty text takes it off the document.
 */
export class CustomCssSheet {
  private sheet: CSSStyleSheet | null = null
  private readonly host: SheetHost
  private readonly make: () => CSSStyleSheet
  constructor(host: SheetHost, make: () => CSSStyleSheet) {
    this.host = host
    this.make = make
  }
  apply(css: string) {
    const others = this.host.adoptedStyleSheets.filter((sheet) => sheet !== this.sheet)
    if (css.trim() === "") {
      if (this.sheet && others.length !== this.host.adoptedStyleSheets.length) this.host.adoptedStyleSheets = others
      return
    }
    this.sheet ??= this.make()
    // Rules it can't parse are dropped, as a stylesheet's are; @import isn't loaded.
    this.sheet.replaceSync(css)
    this.host.adoptedStyleSheets = [...others, this.sheet]
  }
}
