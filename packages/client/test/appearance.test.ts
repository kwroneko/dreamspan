import { describe, expect, it } from "vitest"
import {
  CustomCssSheet,
  THEME_HINT_KEY,
  ThemeApplier,
  customCssSuspended,
  customCssToApply,
  readThemeHint
} from "../src/ui/appearance.ts"

const memoryStore = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial))
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key)
  }
}
const root = (theme?: string) => {
  const attributes = new Map<string, string>(theme === undefined ? [] : [["data-theme", theme]])
  return {
    attributes,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => void attributes.set(name, value),
    removeAttribute: (name: string) => void attributes.delete(name)
  }
}

describe("theme", () => {
  it("puts light or dark on the root and keeps it as the paint hint", () => {
    const store = memoryStore()
    const html = root()
    const theme = new ThemeApplier(html, store)
    theme.apply("dark")
    expect(html.attributes.get("data-theme")).toBe("dark")
    expect(store.items.get(THEME_HINT_KEY)).toBe("dark")
    theme.apply("light")
    expect(html.attributes.get("data-theme")).toBe("light")
    expect(readThemeHint(store)).toBe("light")
    theme.apply("system")
    expect(html.attributes.has("data-theme")).toBe(false)
    expect(store.items.has(THEME_HINT_KEY)).toBe(false)
  })

  it("takes away the hint's theme when the account follows the system", () => {
    // theme.js set dark from the hint before the page painted.
    const store = memoryStore({ [THEME_HINT_KEY]: "dark" })
    const html = root("dark")
    new ThemeApplier(html, store).apply("system")
    expect(html.attributes.has("data-theme")).toBe(false)
    expect(readThemeHint(store)).toBeNull()
  })

  it("leaves a data-theme it didn't set while the account follows the system", () => {
    const html = root("light")
    new ThemeApplier(html, memoryStore()).apply("system")
    expect(html.attributes.get("data-theme")).toBe("light")
  })

  it("reads only light or dark from the hint, and survives blocked storage", () => {
    expect(readThemeHint(memoryStore({ [THEME_HINT_KEY]: "sepia" }))).toBeNull()
    const blocked = {
      getItem: () => {
        throw new Error("blocked")
      },
      setItem: () => {
        throw new Error("blocked")
      },
      removeItem: () => {
        throw new Error("blocked")
      }
    }
    expect(readThemeHint(blocked)).toBeNull()
    const html = root()
    new ThemeApplier(html, blocked).apply("dark")
    expect(html.attributes.get("data-theme")).toBe("dark")
  })
})

describe("custom CSS", () => {
  it("applies only while on and not suspended by the address", () => {
    expect(customCssToApply({ customCss: "a{}", customCssEnabled: true }, false)).toBe("a{}")
    expect(customCssToApply({ customCss: "a{}", customCssEnabled: false }, false)).toBe("")
    expect(customCssToApply({ customCss: "a{}", customCssEnabled: true }, true)).toBe("")
    expect(customCssSuspended("?customCss=off")).toBe(true)
    expect(customCssSuspended("?panel=interface&customCss=off")).toBe(true)
    expect(customCssSuspended("?customCss=on")).toBe(false)
    expect(customCssSuspended("")).toBe(false)
  })

  it("keeps one sheet last among the document's, replacing its text, and takes it off when empty", () => {
    class Sheet {
      text = ""
      replaceSync(css: string) {
        this.text = css
      }
    }
    const app = new Sheet() as unknown as CSSStyleSheet
    const host = { adoptedStyleSheets: [app] as ReadonlyArray<CSSStyleSheet> }
    let made = 0
    const custom = new CustomCssSheet(host, () => {
      made++
      return new Sheet() as unknown as CSSStyleSheet
    })
    custom.apply("   ")
    expect(host.adoptedStyleSheets).toEqual([app])
    expect(made).toBe(0)
    custom.apply(":root { --accent: red; }")
    expect(host.adoptedStyleSheets).toHaveLength(2)
    const own = host.adoptedStyleSheets[1] as unknown as Sheet
    expect(own.text).toBe(":root { --accent: red; }")
    // Another sheet adopted after it (an editor's theme appended): it moves back to the end.
    const later = new Sheet() as unknown as CSSStyleSheet
    host.adoptedStyleSheets = [...host.adoptedStyleSheets, later]
    custom.apply("body { color: blue; }")
    expect(host.adoptedStyleSheets).toEqual([app, later, own])
    expect(own.text).toBe("body { color: blue; }")
    expect(made).toBe(1)
    custom.apply("")
    expect(host.adoptedStyleSheets).toEqual([app, later])
  })
})
