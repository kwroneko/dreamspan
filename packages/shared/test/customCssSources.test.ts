import { describe, expect, it } from "vitest"
import {
  CUSTOM_CSS_SITES_MAX,
  customCssSites,
  httpsOrigin,
  NO_CUSTOM_CSS_SITES,
  parseCustomCss
} from "../src/customCssSources.ts"

const FONTS = "https://fonts.googleapis.com/css2?family=Lora:wght@400;700&display=swap"

describe("parseCustomCss", () => {
  it("takes the leading imports out, in order, with their conditions", () => {
    const css = [
      '@charset "utf-8";',
      "@layer base, theme;",
      `@import url(${FONTS});`,
      "/* a comment */",
      '@import "https://example.test/print.css" print, screen and (min-width: 40em);',
      "@import url('https://example.test/grid.css') layer(grid) supports(display: grid) screen;",
      ":root { --font-sans: Lora, serif; }"
    ].join("\n")
    const parts = parseCustomCss(css)
    expect(parts.imports).toEqual([
      { url: FONTS, media: "", supports: null },
      { url: "https://example.test/print.css", media: "print, screen and (min-width: 40em)", supports: null },
      { url: "https://example.test/grid.css", media: "screen", supports: "display: grid" }
    ])
    expect(parts.rules).not.toContain("@import")
    expect(parts.rules).toContain("@layer base, theme;")
    expect(parts.rules).toContain(":root { --font-sans: Lora, serif; }")
    expect(parts.urls).toEqual([])
  })

  it("keeps a semicolon inside an import's address", () => {
    expect(parseCustomCss(`@import url("${FONTS}");body{}`).imports[0]!.url).toBe(FONTS)
    expect(parseCustomCss(`@import url(${FONTS}) screen; body {}`).imports).toEqual([
      { url: FONTS, media: "screen", supports: null }
    ])
  })

  it("ignores imports after another rule, as browsers do", () => {
    const parts = parseCustomCss('body { color: red; }\n@import url("https://late.test/a.css");')
    expect(parts.imports).toEqual([])
    expect(parts.rules).toContain("@import")
    expect(parseCustomCss('@layer x { a {} }\n@import "https://late.test/a.css";').imports).toEqual([])
  })

  it("lists every url() of the rules, quoted, unquoted and escaped, not in comments or strings", () => {
    const css = [
      "@font-face { font-family: Wren; src: url(https://fonts.test/wren.woff2) format('woff2'), url( 'https://fonts.test/wren.ttf' ); }",
      'body { background: URL("https://img.test/bg.png") no-repeat; }',
      "/* url(https://comment.test/x.png) */",
      'a::after { content: "url(https://string.test/x.png)"; }',
      "b { background-image: url(https://esc.test/\\28 x\\29.png); }",
      "c { --notaurl: myurl(https://ident.test/x.png); }"
    ].join("\n")
    expect(parseCustomCss(css).urls).toEqual([
      "https://fonts.test/wren.woff2",
      "https://fonts.test/wren.ttf",
      "https://img.test/bg.png",
      "https://esc.test/(x).png"
    ])
  })

  it("survives text cut off anywhere", () => {
    const css = `@import url(${FONTS}); @font-face { src: url("https://fonts.test/a.woff2"); } /* end`
    for (let end = 0; end <= css.length; end++) expect(() => parseCustomCss(css.slice(0, end))).not.toThrow()
  })
})

describe("httpsOrigin", () => {
  it("names https origins only, as a policy can", () => {
    expect(httpsOrigin("https://Fonts.GoogleAPIs.com/css2?x=1")).toBe("https://fonts.googleapis.com")
    expect(httpsOrigin("//img.test:8443/a.png")).toBe("https://img.test:8443")
    expect(httpsOrigin("https://xn--bcher-kva.example/a")).toBe("https://xn--bcher-kva.example")
    expect(httpsOrigin("https://bücher.example/a")).toBe("https://xn--bcher-kva.example")
    for (const refused of [
      "http://img.test/a.png",
      "img.png",
      "/library/media/x",
      "data:image/png;base64,AA",
      "https://[::1]/a",
      "javascript:alert(1)",
      "https://a b/"
    ])
      expect(httpsOrigin(refused), refused).toBeNull()
  })
})

describe("customCssSites", () => {
  it("adds nothing for CSS that loads nothing", () => {
    expect(customCssSites(":root { --accent: #c0f; }")).toBe(NO_CUSTOM_CSS_SITES)
    expect(customCssSites("body { background: url(data:image/png;base64,AA) }")).toEqual(NO_CUSTOM_CSS_SITES)
  })

  it("names the imports' sites for styles, every site for media, and any font site after an import", () => {
    const sites = customCssSites(
      `@import url(${FONTS});\nbody { background: url(https://img.test/bg.png); }\nbody { background: url(https://img.test/other.png); }`
    )
    expect(sites).toEqual({
      style: ["https://fonts.googleapis.com"],
      media: ["https://fonts.googleapis.com", "https://img.test"],
      anyFont: true
    })
    expect(customCssSites("@font-face { src: url(https://fonts.test/a.woff2) }")).toEqual({
      style: [],
      media: ["https://fonts.test"],
      anyFont: false
    })
  })

  it("stops at the cap", () => {
    const css = Array.from({ length: 50 }, (_, i) => `.x${i} { background: url(https://s${i}.test/a.png) }`).join("\n")
    expect(customCssSites(css).media).toHaveLength(CUSTOM_CSS_SITES_MAX)
  })
})
