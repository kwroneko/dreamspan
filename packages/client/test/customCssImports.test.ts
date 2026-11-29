// @vitest-environment jsdom
// Custom CSS's @import rules (owner, 2026-11-29): a constructed stylesheet drops them, so they go on
// the page as <link> elements after the app's stylesheet, before the account's own rules.
import { describe, expect, it } from "vitest"
import { CustomCssSheet, DocumentImportLinks } from "../src/ui/appearance.ts"

const FONTS = "https://fonts.example.test/css2?family=Wren"
const OTHER = "https://other.example.test/a.css"

class Sheet {
  text = ""
  replaceSync(css: string) {
    this.text = css
  }
}

const setup = () => {
  document.head.innerHTML = '<link rel="stylesheet" href="/assets/app.css" id="app">'
  const host = { adoptedStyleSheets: [] as ReadonlyArray<CSSStyleSheet> }
  const sheet = new CustomCssSheet(
    host,
    () => new Sheet() as unknown as CSSStyleSheet,
    new DocumentImportLinks(document)
  )
  const links = () =>
    [...document.head.querySelectorAll("link")].map((link) =>
      link.id === "app" ? "app" : `${link.getAttribute("href")}${link.media ? ` [${link.media}]` : ""}`
    )
  return { host, sheet, links }
}

describe("custom CSS imports", () => {
  it("puts the leading imports after the app's stylesheet, in order, and the rest in the sheet", () => {
    const { host, sheet, links } = setup()
    sheet.apply(`@import url(${FONTS});\n@import "${OTHER}" print;\n:root { --font-sans: Wren; }`)
    expect(links()).toEqual(["app", FONTS, `${OTHER} [print]`])
    const own = host.adoptedStyleSheets[0] as unknown as Sheet
    expect(own.text).not.toContain("@import")
    expect(own.text).toContain(":root { --font-sans: Wren; }")
    const link = document.head.querySelector<HTMLLinkElement>("link[data-custom-css-import]")!
    expect(link.rel).toBe("stylesheet")
    expect(link.referrerPolicy).toBe("no-referrer")
  })

  it("keeps a link that stays as the text changes, reorders, and removes the ones that go", () => {
    const { sheet, links } = setup()
    sheet.apply(`@import url(${FONTS}); @import url(${OTHER});`)
    const first = document.head.querySelector(`link[href="${FONTS}"]`)
    sheet.apply(`@import url(${FONTS}); @import url(${OTHER}); body { color: red }`)
    expect(document.head.querySelector(`link[href="${FONTS}"]`)).toBe(first)
    sheet.apply(`@import url(${OTHER}); @import url(${FONTS});`)
    expect(links()).toEqual(["app", OTHER, FONTS])
    expect(document.head.querySelector(`link[href="${FONTS}"]`)).toBe(first)
    sheet.apply(`@import url(${FONTS});`)
    expect(links()).toEqual(["app", FONTS])
    // An import after a rule isn't one, as in any stylesheet.
    sheet.apply(`body {} @import url(${OTHER});`)
    expect(links()).toEqual(["app"])
    sheet.apply(`@import url(${OTHER});`)
    sheet.apply("")
    expect(links()).toEqual(["app"])
  })
})
