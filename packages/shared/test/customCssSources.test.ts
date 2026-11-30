import { describe, expect, it } from "vitest"
import {
  applyCustomCss,
  closeCssBlocks,
  customCssAddresses,
  customCssCopying,
  customCssImportKey,
  NO_CUSTOM_CSS_COPIES,
  NOT_COPIED,
  parseCustomCss,
  remoteAddress,
  rewriteCssUrls,
  wrapImported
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
      "@import url('https://example.test/anon.css') layer;",
      ":root { --font-sans: Lora, serif; }"
    ].join("\n")
    const parts = parseCustomCss(css)
    expect(parts.imports).toEqual([
      { url: FONTS, media: "", supports: null, layer: null },
      {
        url: "https://example.test/print.css",
        media: "print, screen and (min-width: 40em)",
        supports: null,
        layer: null
      },
      { url: "https://example.test/grid.css", media: "screen", supports: "display: grid", layer: "grid" },
      { url: "https://example.test/anon.css", media: "", supports: null, layer: "" }
    ])
    expect(parts.rules).not.toContain("@import")
    expect(parts.rules).toContain("@layer base, theme;")
    expect(parts.rules).toContain(":root { --font-sans: Lora, serif; }")
    expect(parts.urls).toEqual([])
  })

  it("keeps a semicolon inside an import's address", () => {
    expect(parseCustomCss(`@import url("${FONTS}");body{}`).imports[0]!.url).toBe(FONTS)
    expect(parseCustomCss(`@import url(${FONTS}) screen; body {}`).imports).toEqual([
      { url: FONTS, media: "screen", supports: null, layer: null }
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
    for (let end = 0; end <= css.length; end++) {
      expect(() => parseCustomCss(css.slice(0, end))).not.toThrow()
      expect(() => applyCustomCss(css.slice(0, end), NO_CUSTOM_CSS_COPIES)).not.toThrow()
    }
  })
})

describe("remoteAddress", () => {
  it("names web addresses, absolute and without the fragment; relative ones only from a stylesheet", () => {
    expect(remoteAddress("https://Fonts.Test/a.woff2#x")).toBe("https://fonts.test/a.woff2")
    expect(remoteAddress("//img.test/a.png")).toBe("https://img.test/a.png")
    expect(remoteAddress("http://img.test/a.png")).toBe("http://img.test/a.png")
    expect(remoteAddress("../fonts/a.woff2", "https://cdn.test/css/x.css")).toBe("https://cdn.test/fonts/a.woff2")
    for (const local of ["img.png", "/library/media?id=1", "data:image/png;base64,AA", "#grain", "javascript:x", ""])
      expect(remoteAddress(local), local).toBeNull()
    expect(remoteAddress("data:font/woff2;base64,AA", "https://cdn.test/x.css")).toBeNull()
  })
})

describe("rewriteCssUrls", () => {
  it("rewrites url() tokens only, quoting the new value", () => {
    const css =
      'a { background: url(https://img.test/a.png) } /* url(https://img.test/a.png) */ b::after { content: "url(x)" }'
    expect(rewriteCssUrls(css, (value) => (value.startsWith("https:") ? '/media/css/a"b' : null))).toBe(
      'a { background: url("/media/css/a\\22 b") } /* url(https://img.test/a.png) */ b::after { content: "url(x)" }'
    )
  })
})

describe("applyCustomCss", () => {
  const css = [
    `@import url(${FONTS}) screen;`,
    "@font-face { font-family: Lark; src: url(https://type.test/lark.ttf); }",
    "body { background: url(//img.test/bg.png), url(data:image/png;base64,AA), url(/library/media?id=1); }",
    "p { background: url(https://img.test/later.png) }"
  ].join("\n")
  const rule = parseCustomCss(css).imports[0]!
  const copies = {
    source: css,
    imports: { [customCssImportKey(rule)]: [wrapImported("@font-face { src: url(/media/css/f) }", rule)] },
    files: { "https://type.test/lark.ttf": "/media/css/l", "https://img.test/bg.png": "/media/css/b" },
    failures: [{ url: "https://img.test/later.png", reason: "The site answered with an error (404)." }]
  }

  it("puts each import's copy in its place and points every web address at its copy", () => {
    const sheets = applyCustomCss(css, copies)
    expect(sheets).toHaveLength(2)
    expect(sheets[0]).toBe("@media screen {\n@font-face { src: url(/media/css/f) }\n}")
    const applied = sheets.join("\n")
    expect(applied).not.toContain("@import")
    expect(applied).toContain('url("/media/css/l")')
    expect(applied).toContain('url("/media/css/b")')
    expect(applied).toContain("url(data:image/png;base64,AA)")
    expect(applied).toContain("url(/library/media?id=1)")
    expect(applied).toContain(`url("${NOT_COPIED}")`)
    expect(applied).not.toMatch(/https?:|\/\/img/)
  })

  it("loads nothing from the web before the copies come", () => {
    const applied = applyCustomCss(css, NO_CUSTOM_CSS_COPIES).join("\n")
    expect(applied).not.toMatch(/https?:|\/\/img/)
    expect(customCssCopying(css, NO_CUSTOM_CSS_COPIES)).toBe(true)
    expect(customCssCopying(css, copies)).toBe(false)
    expect(customCssCopying(`${css}\nq { background: url(https://img.test/new.png) }`, copies)).toBe(true)
  })

  it("leaves CSS that loads nothing as it is", () => {
    const plain = ":root { --accent: #c0f; }"
    expect(applyCustomCss(plain, NO_CUSTOM_CSS_COPIES)).toEqual([plain])
    expect(customCssAddresses(plain)).toEqual({ imports: [], files: [] })
  })

  it("wraps an import in its layer, condition and media", () => {
    const [grid] = parseCustomCss(
      "@import url(https://x.test/g.css) layer(grid) supports(display: grid) print;"
    ).imports
    expect(wrapImported("a{}", grid!)).toBe("@layer grid {\n@supports (display: grid) {\n@media print {\na{}\n}\n}\n}")
  })

  it("keeps an unclosed imported sheet from eating the account's rules", () => {
    const text = "@import url(https://x.test/broken.css) print;\n:root { --accent: #c0f; }"
    const [broken] = parseCustomCss(text).imports
    const applied = applyCustomCss(text, {
      ...NO_CUSTOM_CSS_COPIES,
      source: text,
      imports: { [customCssImportKey(broken!)]: [wrapImported(".a { color: red", broken!)] }
    })
    // Its own sheet, its block closed inside the wrapper; the account's rules a sheet apart.
    expect(applied).toEqual(["@media print {\n.a { color: red}\n}", "\n:root { --accent: #c0f; }"])
  })

  it("keeps an imported sheet's stray } from escaping its conditions", () => {
    const [print] = parseCustomCss("@import url(https://x.test/a.css) print;").imports
    expect(wrapImported("} body { color: red } }", print!)).toBe("@media print {\n body { color: red } \n}")
    // A } inside parentheses or a quoted url() ends no block; what they leave open is closed.
    expect(closeCssBlocks("a { b: f(}) }")).toBe("a { b: f(}) }")
    expect(closeCssBlocks('a { b: url("x" }')).toBe('a { b: url("x" })}')
    expect(closeCssBlocks("a { b: url(x")).toBe("a { b: url(x)}")
    expect(closeCssBlocks("a { /* }")).toBe("a { /* }*/}")
    expect(closeCssBlocks('a { content: "}" } }')).toBe('a { content: "}" } ')
    // A condition that could reach its text isn't used at all.
    expect(wrapImported("a{}", { url: "x", media: "print } b", supports: null, layer: null })).toBe("")
    expect(wrapImported("a{}", { url: "x", media: "(print", supports: null, layer: null })).toBe("")
  })

  it("declares the author's layer order before the imported layers", () => {
    const text = [
      "@layer base, theme;",
      "@import url(https://x.test/theme.css) layer(theme);",
      "@layer extra;",
      "@import url(https://x.test/more.css);",
      "@layer base { a { color: red } }"
    ].join("\n")
    const parts = parseCustomCss(text)
    expect(parts.layers).toEqual([
      { text: "@layer base, theme;", before: 0 },
      { text: "@layer extra;", before: 1 }
    ])
    const [theme, more] = parts.imports
    const applied = applyCustomCss(text, {
      ...NO_CUSTOM_CSS_COPIES,
      source: text,
      imports: {
        [customCssImportKey(theme!)]: [wrapImported("a { color: blue }", theme!)],
        [customCssImportKey(more!)]: ["b {}"]
      }
    })
    expect(applied.slice(0, 4)).toEqual([
      "@layer base, theme;",
      "@layer theme {\na { color: blue }\n}",
      "@layer extra;",
      "b {}"
    ])
    expect(applied[4]).toContain("@layer base { a { color: red } }")
  })
})
