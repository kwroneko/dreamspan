import { describe, expect, it } from "vitest"
import { CUSTOM_CSS_MAX, FONT_SCALE } from "@dreamspan/shared/chatApi.ts"
import {
  CustomCssSheet,
  FontScaleApplier,
  THEME_USER_KEY,
  ThemeApplier,
  customCssSuspended,
  customCssToApply,
  fontScaleHintKey,
  forgetThemeUser,
  readFontScaleHint,
  readThemeHint,
  readThemeUser,
  themeHintKey
} from "../src/ui/appearance.ts"
import { CustomCssBackups, customCssBackupKey } from "../src/ui/customCssBackup.ts"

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
const styleRoot = (fontScale?: string) => {
  const props = new Map<string, string>(fontScale === undefined ? [] : [["--font-scale", fontScale]])
  return {
    props,
    style: {
      getPropertyValue: (name: string) => props.get(name) ?? "",
      setProperty: (name: string, value: string) => void props.set(name, value),
      removeProperty: (name: string) => {
        const previous = props.get(name) ?? ""
        props.delete(name)
        return previous
      }
    }
  }
}

describe("theme", () => {
  it("puts light or dark on the root and keeps it as the signed-in account's paint hint", () => {
    const store = memoryStore()
    const html = root()
    const theme = new ThemeApplier(html, store)
    theme.signIn("ann")
    expect(readThemeUser(store)).toBe("ann")
    theme.apply("dark")
    expect(html.attributes.get("data-theme")).toBe("dark")
    expect(store.items.get(themeHintKey("ann"))).toBe("dark")
    theme.apply("light")
    expect(html.attributes.get("data-theme")).toBe("light")
    expect(readThemeHint("ann", store)).toBe("light")
    theme.apply("system")
    expect(html.attributes.has("data-theme")).toBe(false)
    expect(store.items.has(themeHintKey("ann"))).toBe(false)
  })

  it("takes away the hint's theme when the account follows the system", () => {
    // theme.js set dark from the hint before the page painted.
    const store = memoryStore({ [THEME_USER_KEY]: "ann", [themeHintKey("ann")]: "dark" })
    const html = root("dark")
    const theme = new ThemeApplier(html, store)
    theme.signIn("ann")
    expect(html.attributes.get("data-theme")).toBe("dark")
    theme.apply("system")
    expect(html.attributes.has("data-theme")).toBe(false)
    expect(readThemeHint("ann", store)).toBeNull()
  })

  it("keeps each account's hint apart, and never shows another's", () => {
    // Ann left dark as the hint; Bea signs in without Ann signing out first (an expired session).
    const store = memoryStore({
      [THEME_USER_KEY]: "ann",
      [themeHintKey("ann")]: "dark",
      [themeHintKey("bea")]: "light"
    })
    const html = root("dark")
    const theme = new ThemeApplier(html, store)
    theme.signIn("bea")
    expect(html.attributes.get("data-theme")).toBe("light")
    expect(readThemeUser(store)).toBe("bea")
    theme.apply("system")
    expect(readThemeHint("ann", store)).toBe("dark")
    expect(readThemeHint("bea", store)).toBeNull()
    // Ann's hint painted, Bea with none: nothing on the page.
    const page = root("dark")
    new ThemeApplier(page, memoryStore({ [THEME_USER_KEY]: "ann", [themeHintKey("ann")]: "dark" })).signIn("bea")
    expect(page.attributes.has("data-theme")).toBe(false)
  })

  it("on sign-out takes its theme off the page and forgets the account for the next load", () => {
    const store = memoryStore()
    const html = root()
    const theme = new ThemeApplier(html, store)
    theme.signIn("ann")
    theme.apply("dark")
    theme.signOut()
    expect(html.attributes.has("data-theme")).toBe(false)
    expect(readThemeUser(store)).toBeNull()
    // The account's own hint stays for its next sign-in.
    expect(readThemeHint("ann", store)).toBe("dark")
    theme.signIn("ann")
    expect(html.attributes.get("data-theme")).toBe("dark")
    forgetThemeUser(store)
    expect(store.items.has(THEME_USER_KEY)).toBe(false)
  })

  it("leaves a data-theme it didn't set while the account follows the system, and on sign-out", () => {
    const html = root("light")
    const theme = new ThemeApplier(html, memoryStore())
    theme.signIn("ann")
    theme.apply("system")
    expect(html.attributes.get("data-theme")).toBe("light")
    theme.signOut()
    expect(html.attributes.get("data-theme")).toBe("light")
  })

  it("reads only light or dark from the hint, and survives blocked storage", () => {
    expect(readThemeHint("ann", memoryStore({ [themeHintKey("ann")]: "sepia" }))).toBeNull()
    expect(readThemeHint(null, memoryStore({ [themeHintKey("ann")]: "dark" }))).toBeNull()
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
    expect(readThemeHint("ann", blocked)).toBeNull()
    expect(readThemeUser(blocked)).toBeNull()
    const html = root()
    const theme = new ThemeApplier(html, blocked)
    theme.signIn("ann")
    theme.apply("dark")
    expect(html.attributes.get("data-theme")).toBe("dark")
    theme.signOut()
    expect(html.attributes.has("data-theme")).toBe(false)
  })
})

describe("font scale", () => {
  it("puts --font-scale on the root and keeps it as the signed-in account's paint hint", () => {
    const store = memoryStore()
    const html = styleRoot()
    const scale = new FontScaleApplier(html, store)
    scale.signIn("ann")
    expect(readThemeUser(store)).toBe("ann")
    scale.apply(125)
    expect(html.props.get("--font-scale")).toBe("1.25")
    expect(store.items.get(fontScaleHintKey("ann"))).toBe("125")
    scale.apply(85)
    expect(html.props.get("--font-scale")).toBe("0.85")
    expect(readFontScaleHint("ann", store)).toBe(85)
    scale.apply(FONT_SCALE.default)
    expect(html.props.has("--font-scale")).toBe(false)
    expect(store.items.has(fontScaleHintKey("ann"))).toBe(false)
  })

  it("takes away the hint's scale when the account uses the default", () => {
    const store = memoryStore({ [THEME_USER_KEY]: "ann", [fontScaleHintKey("ann")]: "125" })
    const html = styleRoot("1.25")
    const scale = new FontScaleApplier(html, store)
    scale.signIn("ann")
    expect(html.props.get("--font-scale")).toBe("1.25")
    scale.apply(FONT_SCALE.default)
    expect(html.props.has("--font-scale")).toBe(false)
    expect(readFontScaleHint("ann", store)).toBeNull()
  })

  it("keeps each account's hint apart, and never shows another's", () => {
    const store = memoryStore({
      [THEME_USER_KEY]: "ann",
      [fontScaleHintKey("ann")]: "125",
      [fontScaleHintKey("bea")]: "90"
    })
    const html = styleRoot("1.25")
    const scale = new FontScaleApplier(html, store)
    scale.signIn("bea")
    expect(html.props.get("--font-scale")).toBe("0.9")
    expect(readThemeUser(store)).toBe("bea")
    scale.apply(FONT_SCALE.default)
    expect(readFontScaleHint("ann", store)).toBe(125)
    expect(readFontScaleHint("bea", store)).toBeNull()
    const page = styleRoot("1.25")
    new FontScaleApplier(page, memoryStore({ [THEME_USER_KEY]: "ann", [fontScaleHintKey("ann")]: "125" })).signIn("bea")
    expect(page.props.has("--font-scale")).toBe(false)
  })

  it("on sign-out takes its scale off the page and forgets the account for the next load", () => {
    const store = memoryStore()
    const html = styleRoot()
    const scale = new FontScaleApplier(html, store)
    scale.signIn("ann")
    scale.apply(120)
    scale.signOut()
    expect(html.props.has("--font-scale")).toBe(false)
    expect(readThemeUser(store)).toBeNull()
    expect(readFontScaleHint("ann", store)).toBe(120)
    scale.signIn("ann")
    expect(html.props.get("--font-scale")).toBe("1.2")
  })

  it("leaves a --font-scale it didn't set while the account is at the default, and on sign-out", () => {
    const html = styleRoot("1.1")
    const scale = new FontScaleApplier(html, memoryStore())
    scale.signIn("ann")
    scale.apply(FONT_SCALE.default)
    expect(html.props.get("--font-scale")).toBe("1.1")
    scale.signOut()
    expect(html.props.get("--font-scale")).toBe("1.1")
  })

  it("reads only valid in-range non-default integers from the hint, and survives blocked storage", () => {
    expect(readFontScaleHint("ann", memoryStore({ [fontScaleHintKey("ann")]: "100" }))).toBeNull()
    expect(readFontScaleHint("ann", memoryStore({ [fontScaleHintKey("ann")]: "50" }))).toBeNull()
    expect(readFontScaleHint("ann", memoryStore({ [fontScaleHintKey("ann")]: "200" }))).toBeNull()
    expect(readFontScaleHint("ann", memoryStore({ [fontScaleHintKey("ann")]: "120.5" }))).toBeNull()
    expect(readFontScaleHint("ann", memoryStore({ [fontScaleHintKey("ann")]: "big" }))).toBeNull()
    expect(readFontScaleHint(null, memoryStore({ [fontScaleHintKey("ann")]: "125" }))).toBeNull()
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
    expect(readFontScaleHint("ann", blocked)).toBeNull()
    const html = styleRoot()
    const scale = new FontScaleApplier(html, blocked)
    scale.signIn("ann")
    scale.apply(130)
    expect(html.props.get("--font-scale")).toBe("1.3")
    scale.signOut()
    expect(html.props.has("--font-scale")).toBe(false)
  })
})

describe("custom CSS browser copy", () => {
  it("keeps each keystroke and takes it away once the server has that exact text", () => {
    const store = memoryStore()
    const tab = new CustomCssBackups(store, "tab-1")
    tab.keep("ann", "a", "")
    tab.keep("ann", "ab", "a")
    expect(tab.read("ann")?.text).toBe("ab")
    tab.sent("ann", "a")
    // An earlier text acknowledged: the newer one stays.
    tab.saved("ann", "a")
    expect(tab.read("ann")?.text).toBe("ab")
    tab.sent("ann", "ab")
    tab.saved("ann", "ab")
    expect(store.items.has(customCssBackupKey("ann"))).toBe(false)
  })

  it("restores text left behind when a reload came before an earlier save resolved", () => {
    const store = memoryStore()
    const before = new CustomCssBackups(store, "old-page")
    before.keep("ann", "a {", "")
    before.sent("ann", "a {")
    before.keep("ann", "a { color: red; }", "a {")
    // The page went away: the first save may or may not have arrived, the second never left.
    const after = new CustomCssBackups(store, "new-page")
    expect(after.toRestore("ann", "")?.text).toBe("a { color: red; }")
    expect(after.toRestore("ann", "a {")?.text).toBe("a { color: red; }")
    // Another user's copy is apart.
    expect(after.toRestore("bea", "")).toBeNull()
    const copy = after.toRestore("ann", "a {")!
    after.drop("ann", copy)
    expect(store.items.has(customCssBackupKey("ann"))).toBe(false)
  })

  it("drops a copy already saved, too long to save, or typed over a value the account moved on from", () => {
    const store = memoryStore()
    const page = new CustomCssBackups(store, "old-page")
    page.keep("ann", "b", "a")
    const next = new CustomCssBackups(store, "new-page")
    expect(next.toRestore("ann", "b")).toBeNull()
    expect(store.items.size).toBe(0)
    page.keep("ann", "b", "a")
    // Another device saved "z" since.
    expect(next.toRestore("ann", "z")).toBeNull()
    expect(store.items.size).toBe(0)
    page.keep("ann", "x".repeat(CUSTOM_CSS_MAX + 1), "a")
    expect(next.toRestore("ann", "a")).toBeNull()
    expect(store.items.size).toBe(0)
  })

  it("lets a tab take away only its own copy", () => {
    const store = memoryStore()
    const one = new CustomCssBackups(store, "one")
    const two = new CustomCssBackups(store, "two")
    one.keep("ann", "same", "")
    two.keep("ann", "same", "")
    one.saved("ann", "same")
    expect(two.read("ann")?.tab).toBe("two")
    // A send by a tab whose copy was replaced doesn't touch the other's.
    one.sent("ann", "other")
    expect(two.read("ann")?.over).toHaveLength(1)
    two.saved("ann", "same")
    expect(store.items.size).toBe(0)
  })

  it("survives blocked or garbled storage", () => {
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
    const tab = new CustomCssBackups(blocked, "tab")
    tab.keep("ann", "a", "")
    tab.sent("ann", "a")
    tab.saved("ann", "a")
    expect(tab.toRestore("ann", "")).toBeNull()
    const garbled = new CustomCssBackups(memoryStore({ [customCssBackupKey("ann")]: "{not json" }), "tab")
    expect(garbled.toRestore("ann", "")).toBeNull()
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

    // Imported copies and the account's rules: a sheet each, in order, after the others.
    custom.apply(["@media print {\n.a { color: red}\n}", "", ":root { --accent: red; }"])
    expect(host.adoptedStyleSheets).toHaveLength(4)
    expect(host.adoptedStyleSheets.slice(2).map((sheet) => (sheet as unknown as Sheet).text)).toEqual([
      "@media print {\n.a { color: red}\n}",
      ":root { --accent: red; }"
    ])
    custom.apply([":root { --accent: blue; }"])
    expect(host.adoptedStyleSheets).toHaveLength(3)
    expect((host.adoptedStyleSheets[2] as unknown as Sheet).text).toBe(":root { --accent: blue; }")
    expect(made).toBe(2)
    custom.apply([])
    expect(host.adoptedStyleSheets).toEqual([app, later])
  })
})
