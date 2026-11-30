// The custom CSS's copies (DESIGN §7.4 [D], owner 2026-11-29) through real sockets, worker
// transactions and a local HTTP server with synthetic files: no request leaves the machine.
// Host names resolve through a test resolver; the transport sends each checked hop to the local
// server, as Network does (a hop to a private address is refused before any connection).
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { applyCustomCss } from "@dreamspan/shared/customCssSources.ts"
import { Effect } from "effect"
import {
  CustomCssCopies,
  type CopyInputs,
  Limiter,
  looksLikeSvg,
  makeCopies,
  makeCustomCssFetcher,
  MAX_CONCURRENT_DOWNLOADS,
  MAX_FILES,
  MAX_HOURLY_BYTES,
  RETRY_FAILED_MS
} from "../src/api/customCssCopies.ts"
import { ExternalMediaRefused } from "../src/net/externalMedia.ts"
import type { ToolContext } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import type { NetworkShape, TargetAddresses } from "../src/net/Network.ts"
import { client, serverLayer, serverPort, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
  "base64"
)
const WOFF2 = Buffer.concat([Buffer.from("wOF2"), Buffer.from([0, 1, 0, 0]), Buffer.alloc(64, 7)])
const SVG = Buffer.from(
  '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'
)
const PUBLIC = "93.184.216.34"
const MiB = 1024 * 1024

interface Seen {
  readonly host: string
  readonly path: string
  readonly agent: string
}

/** The synthetic sites, all one local server: the forwarded Host header names the site. */
const sites = () => {
  const seen: Seen[] = []
  const server: Server = createServer((request, response) => {
    const host = String(request.headers["x-test-host"] ?? "")
    const path = request.url ?? "/"
    seen.push({ host, path, agent: String(request.headers["user-agent"] ?? "") })
    const send = (type: string, body: Buffer) => response.writeHead(200, { "content-type": type }).end(body)
    // A web font service: its stylesheet names fonts on another site, as Google Fonts' does,
    // and (for a browser it knows) WOFF2 ones.
    if (host === "fonts.test" && path.startsWith("/css2"))
      send(
        "text/css; charset=utf-8",
        Buffer.from(
          [
            '@charset "utf-8";',
            "@import url(/extra.css);",
            "/* latin */",
            `@font-face { font-family: 'Wren'; src: url(https://static.test/s/wren.${String(request.headers["user-agent"]).includes("Chrome/") ? "woff2" : "ttf"}) format('woff2'); unicode-range: U+0000-00FF; }`
          ].join("\n")
        )
      )
    else if (host === "fonts.test" && path === "/extra.css")
      send("text/css", Buffer.from(".mark { background: url(img/dot.png) } .gone { background: url(/missing.png) }"))
    else if (path === "/octet.woff2") send("application/octet-stream", WOFF2)
    else if (path.endsWith(".woff2")) send("font/woff2", WOFF2)
    else if (path.endsWith("dot.png") || path.split("?")[0] === "/bg.png") send("image/png", PNG)
    else if (path === "/shape.svg") send("image/svg+xml", SVG)
    else if (path === "/page.png") send("image/png", Buffer.from("<!doctype html><title>not an image</title>"))
    else if (path === "/page.css") send("text/css", Buffer.from("<!doctype html><title>not a stylesheet</title>"))
    else if (path === "/big.png") send("image/png", Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024, 1)]))
    else if (path === "/unclosed.css") send("text/css", Buffer.from(".u { color: red"))
    else if (path === "/escape.css") send("text/css", Buffer.from("} .esc { color: red } }"))
    else if (path === "/layered.css")
      send(
        "text/css",
        Buffer.from("@layer low, high;\n@import url(/high.css) layer(high);\n@layer low { .l { color: red } }")
      )
    else if (path === "/high.css") send("text/css", Buffer.from(".l { color: blue }"))
    else if (path === "/to-private.png") response.writeHead(302, { location: "https://private.test/bg.png" }).end()
    else if (path === "/to-http.png") response.writeHead(302, { location: "http://img.test/bg.png" }).end()
    else if (path === "/elsewhere.png") response.writeHead(302, { location: "https://cdn.test/bg.png" }).end()
    else response.writeHead(404).end()
  })
  return { server, seen }
}

/** A transport that checks every hop as Network does, then sends it to the local server. */
const forwarding = (port: number): Pick<NetworkShape, "fetchFor"> => ({
  fetchFor: (_override, _route, check?: TargetAddresses, crossOrigin?: (next: URL) => boolean) =>
    (async (input: string | URL, init: RequestInit = {}) => {
      let url = new URL(input)
      for (let hop = 0; ; hop++) {
        await check?.(url)
        const response = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
          ...init,
          redirect: "manual",
          headers: { ...(init.headers as Record<string, string>), "x-test-host": url.hostname }
        })
        const location = response.headers.get("location")
        if (!location) return response
        await response.body?.cancel()
        const next = new URL(location, url)
        if (next.origin !== url.origin && !crossOrigin?.(next)) throw new Error("cross-origin")
        if (hop >= 5) throw new Error("more than 5 redirects")
        url = next
      }
    }) as typeof fetch
})

const listen = Effect.gen(function* () {
  const { server, seen } = sites()
  yield* Effect.acquireRelease(
    Effect.promise(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done))),
    () => Effect.promise(() => new Promise<void>((done) => server.close(() => done())))
  )
  const copier = yield* CustomCssCopies
  yield* copier.fetchers.register({
    id: "media.custom-css",
    fetch: makeCustomCssFetcher(forwarding((server.address() as { port: number }).port), {
      interfaces: () => ({}),
      resolve: async (host) => (host === "private.test" ? ["10.0.0.7"] : [PUBLIC])
    })
  })
  return { seen, copier }
})

const CSS = [
  "@import url(https://fonts.test/css2?family=Wren&display=swap) screen;",
  "@font-face { font-family: Lark; src: url(https://type.test/octet.woff2) format('woff2'); }",
  "body { background-image: url(https://img.test/bg.png), url(https://img.test/shape.svg); }",
  ".a { background: url(https://img.test/page.png) }",
  ".b { background: url(https://img.test/big.png) }",
  ".c { background: url(https://private.test/bg.png) }",
  ".d { background: url(https://img.test/to-private.png) }",
  ".e { background: url(http://img.test/bg.png) }",
  ".f { background: url(https://img.test/missing.png) }",
  ".g { background: url(https://img.test/elsewhere.png) }",
  ":root { --accent: #c0f; }"
].join("\n")

const get = (port: number, path: string, user?: string) =>
  Effect.promise(() => fetch(`http://127.0.0.1:${port}${path}`, user ? { headers: { "Remote-User": user } } : {}))

describe("custom CSS copies", () => {
  it("tells an SVG document from other text", () => {
    assert.isTrue(looksLikeSvg("﻿<?xml version='1.0'?><!-- x --><!DOCTYPE svg><svg viewBox='0 0 1 1'/>"))
    assert.isFalse(looksLikeSvg("<!doctype html><svg></svg>"))
    assert.isFalse(looksLikeSvg("svg"))
  })

  it.live("copies imports, fonts and images when the CSS is saved, and lists what it couldn't", () =>
    Effect.gen(function* () {
      const { seen, copier } = yield* listen
      const alice = yield* client({ "Remote-User": "alice" })
      const bob = yield* client({ "Remote-User": "bob" })
      yield* alice.Whoami()
      yield* bob.Whoami()
      yield* alice.SetDisplayPrefs({ prefs: { customCss: CSS } })
      yield* copier.settle
      const copies = yield* alice.GetCustomCssCopies({})
      assert.strictEqual(copies.source, CSS)

      // The web font's stylesheet, its own import (relative to it) and its WOFF2 font are copied;
      // the font service was asked as a browser.
      const imports = Object.values(copies.imports)
      assert.lengthOf(imports, 1)
      // Its own import's sheet, then its own: each a sheet apart, under the import's media.
      assert.lengthOf(imports[0]!, 2)
      for (const sheet of imports[0]!) assert.match(sheet, /^@media screen \{/)
      const imported = imports[0]!.join("\n")
      assert.notInclude(imported, "@import")
      assert.notInclude(imported, "@charset")
      assert.match(imported, /font-family: 'Wren'; src: url\("\/media\/css\/[0-9a-f]{64}"\)/)
      assert.match(imported, /\.mark \{ background: url\("\/media\/css\/[0-9a-f]{64}"\) \}/)
      assert.include(imported, '.gone { background: url("data:,") }')
      assert.notMatch(imported, /https?:/)
      assert.isTrue(seen.find((s) => s.path.startsWith("/css2"))!.agent.includes("Chrome/"))
      assert.isTrue(seen.some((s) => s.host === "static.test" && s.path === "/s/wren.woff2"))
      assert.isTrue(seen.some((s) => s.host === "fonts.test" && s.path === "/img/dot.png"))

      // The account's own @font-face font (sent as octet-stream: its bytes decide), its PNG and
      // SVG backgrounds, and the redirect to another public site.
      for (const address of [
        "https://type.test/octet.woff2",
        "https://img.test/bg.png",
        "https://img.test/shape.svg",
        "https://img.test/elsewhere.png"
      ])
        assert.match(copies.files[address] ?? "", /^\/media\/css\/[0-9a-f]{64}$/, address)

      const reason = (url: string) => copies.failures.find((failure) => failure.url === url)?.reason
      assert.strictEqual(reason("https://img.test/page.png"), "It isn't a font or an image.")
      assert.strictEqual(reason("https://img.test/big.png"), "The file is too large.")
      assert.strictEqual(reason("https://private.test/bg.png"), "Its address isn't a public web address.")
      assert.strictEqual(reason("https://img.test/to-private.png"), "Its address isn't a public web address.")
      assert.strictEqual(reason("http://img.test/bg.png"), "Only https addresses are copied.")
      assert.strictEqual(reason("https://img.test/missing.png"), "The site answered with an error (404).")
      assert.strictEqual(reason("https://fonts.test/missing.png"), "The site answered with an error (404).")
      // Nothing ever reached the private site.
      assert.isFalse(seen.some((s) => s.host === "private.test"))

      // The page's stylesheet names only the app's own files.
      const applied = applyCustomCss(CSS, copies).join("\n")
      assert.notMatch(applied.replace(/http:\/\/www\.w3\.org/g, ""), /https?:\/\//)

      // Served to the account from the app, cached for good, never as a page; nobody else's.
      const port = yield* serverPort
      const svgPath = copies.files["https://img.test/shape.svg"]!
      const fontPath = copies.files["https://type.test/octet.woff2"]!
      assert.strictEqual((yield* get(port, `${svgPath.slice(0, -1)}0`, "alice")).status, 404)
      const own = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${svgPath}`, { headers: { "Remote-User": "alice" } })
      )
      assert.strictEqual(own.status, 200)
      assert.strictEqual(own.headers.get("content-type"), "image/svg+xml")
      assert.strictEqual(own.headers.get("cache-control"), "private, max-age=31536000, immutable")
      assert.strictEqual(own.headers.get("x-content-type-options"), "nosniff")
      assert.include(own.headers.get("content-security-policy") ?? "", "sandbox")
      assert.include(own.headers.get("content-security-policy") ?? "", "default-src 'none'")
      assert.strictEqual(Buffer.from(yield* Effect.promise(() => own.arrayBuffer())).toString(), SVG.toString())
      const font = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${fontPath}`, { headers: { "Remote-User": "alice" } })
      )
      assert.strictEqual(font.headers.get("content-type"), "font/woff2")
      const theirs = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${fontPath}`, { headers: { "Remote-User": "bob" } })
      )
      assert.strictEqual(theirs.status, 404)
      assert.deepStrictEqual((yield* bob.GetCustomCssCopies({})).files, {})

      // Saving again with other text asks no site for the addresses already copied, and asks
      // a failed one again only after a while.
      const asked = seen.length
      yield* alice.SetDisplayPrefs({ prefs: { customCss: `${CSS}\n.h { color: red }` } })
      yield* copier.settle
      assert.strictEqual(seen.length, asked)
      assert.strictEqual(
        (yield* alice.GetCustomCssCopies({})).files["https://img.test/bg.png"],
        copies.files["https://img.test/bg.png"]
      )
      assert.isAbove(RETRY_FAILED_MS, 1000)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig({ authMode: "proxy" }))))
  )

  it.live("waits for typing to pause, and lets go of copies the CSS no longer names", () =>
    Effect.gen(function* () {
      const { seen, copier } = yield* listen
      const alice = yield* client({ "Remote-User": "alice" })
      const user = yield* alice.Whoami()
      const reader = yield* Reader
      // Half-typed addresses saved one after another: only the last text is copied.
      for (const end of ["https://img.test/b", "https://img.test/bg.p", "https://img.test/bg.png"])
        yield* alice.SetDisplayPrefs({ prefs: { customCss: `body { background: url(${end}) }` } })
      yield* copier.settle
      assert.deepStrictEqual(
        seen.map((s) => s.path),
        ["/bg.png"]
      )
      const first = yield* alice.GetCustomCssCopies({})
      const sha = first.files["https://img.test/bg.png"]!.split("/").pop()!
      assert.isNotNull(yield* reader.GetCustomCssFile({ userId: user.id, sha256: sha }))

      yield* alice.SetDisplayPrefs({ prefs: { customCss: ":root { --accent: #c0f; }" } })
      yield* copier.settle
      const after = yield* alice.GetCustomCssCopies({})
      assert.deepStrictEqual(after.files, {})
      assert.isNull(yield* reader.GetCustomCssFile({ userId: user.id, sha256: sha }))
      assert.deepStrictEqual((yield* reader.GetCustomCssCopies({ userId: user.id })).files, [])
      // Nothing else holds the bytes, so the store's row went too and the sweep removes the file.
      assert.isFalse(yield* reader.IsMediaRecorded({ sha256: sha }))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("keeps imported sheets apart, their blocks closed and the author's layer order first", () =>
    Effect.gen(function* () {
      const { seen, copier } = yield* listen
      const alice = yield* client({ "Remote-User": "alice" })
      yield* alice.Whoami()
      const css = [
        "@import url(https://sheets.test/unclosed.css) print;",
        "@import url(https://sheets.test/escape.css) print;",
        "@import url(https://sheets.test/layered.css);",
        ".h { background: url(https://img.test/to-http.png) }",
        ":root { --accent: #c0f; }"
      ].join("\n")
      yield* alice.SetDisplayPrefs({ prefs: { customCss: css } })
      yield* copier.settle
      const copies = yield* alice.GetCustomCssCopies({})
      const sheets = applyCustomCss(css, copies)
      assert.deepStrictEqual(sheets.slice(0, 5), [
        // An unclosed rule closed inside its own sheet's wrapper.
        "@media print {\n.u { color: red}\n}",
        // A stray } can't leave its media.
        "@media print {\n .esc { color: red } \n}",
        // The imported sheet's layer statement before the layer it imports.
        "@layer low, high;",
        "@layer high {\n.l { color: blue }\n}",
        // Its own rules: the statement again (declaring it twice changes nothing).
        "@layer low, high;\n\n@layer low { .l { color: red } }"
      ])
      // The account's rules: a sheet of their own, whole.
      assert.include(sheets[5]!, ":root { --accent: #c0f; }")
      // A redirect to http is refused before any request goes there.
      assert.strictEqual(
        copies.failures.find((failure) => failure.url === "https://img.test/to-http.png")?.reason,
        "It moved to an address that isn't https."
      )
      assert.isFalse(seen.some((s) => s.path === "/bg.png"))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("counts refused downloads' bytes, keeps to the account's hourly allowance and shares download slots", () =>
    Effect.gen(function* () {
      const base = {
        known: new Map(),
        readStored: () => Promise.reject(new Error("none stored")),
        signal: new AbortController().signal,
        now: Date.now
      }
      const urls = (n: number, tag: string) =>
        Array.from({ length: n }, (_, i) => `.${tag}${i} { background: url(https://img.test/${tag}${i}.png) }`).join(
          "\n"
        )
      const reasonOf = (made: Awaited<ReturnType<typeof makeCopies>>, url: string) =>
        made.copies.failures.find((failure) => failure.url === url)?.reason

      // Two downloads of 20 MiB each, the first refused for its type: its bytes still count.
      const refused = yield* Effect.promise(() =>
        makeCopies(urls(2, "t"), {
          ...base,
          fetch: async (_url, _kind, _signal, onBytes) => {
            onBytes(20 * MiB)
            throw new ExternalMediaRefused("not a font or image")
          }
        })
      )
      assert.strictEqual(reasonOf(refused, "https://img.test/t0.png"), "It isn't a font or an image.")
      assert.strictEqual(reasonOf(refused, "https://img.test/t1.png"), "Your copies would take more than 32 MB.")
      assert.strictEqual(refused.downloaded, 40 * MiB)

      // Past the account's allowance for the hour, a download stops.
      const hourly = yield* Effect.promise(() =>
        makeCopies(urls(1, "h"), {
          ...base,
          allowance: 10 * MiB,
          fetch: async (_url, _kind, _signal, onBytes) => {
            onBytes(6 * MiB)
            onBytes(6 * MiB)
            throw new Error("unreachable")
          }
        })
      )
      assert.include(reasonOf(hourly, "https://img.test/h0.png") ?? "", "this hour")
      assert.strictEqual(hourly.downloaded, 12 * MiB)
      assert.isAbove(MAX_HOURLY_BYTES, 32 * MiB)

      // Two accounts' copyings at once share the server's download slots.
      const shared = new Limiter(3)
      let running = 0
      let peak = 0
      const slow: Parameters<typeof makeCopies>[1]["fetch"] = async () => {
        peak = Math.max(peak, ++running)
        await new Promise((resume) => setTimeout(resume, 20))
        running--
        throw new ExternalMediaRefused("not a font or image")
      }
      yield* Effect.promise(() =>
        Promise.all([
          makeCopies(urls(4, "a"), { ...base, fetch: slow, downloads: shared }),
          makeCopies(urls(4, "b"), { ...base, fetch: slow, downloads: shared })
        ])
      )
      assert.strictEqual(peak, 3)
      assert.isBelow(MAX_CONCURRENT_DOWNLOADS, 2 * 4 + 1)
    })
  )

  it.live("copies at most so many files", () =>
    Effect.gen(function* () {
      const { copier } = yield* listen
      const alice = yield* client({ "Remote-User": "alice" })
      yield* alice.Whoami()
      const css = Array.from(
        { length: MAX_FILES + 2 },
        (_, i) => `.x${i} { background: url(https://img.test/bg.png?${i}) }`
      ).join("\n")
      yield* alice.SetDisplayPrefs({ prefs: { customCss: css } })
      yield* copier.settle
      const copies = yield* alice.GetCustomCssCopies({})
      assert.lengthOf(Object.keys(copies.files), MAX_FILES)
      assert.lengthOf(copies.failures, 2)
      assert.include(copies.failures[0]!.reason, "Too many files")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("copies the assistant's change to the CSS before the change answers", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { seen } = yield* listen
      const api = yield* client()
      const user = yield* api.Whoami()
      const chat = yield* api.CreateWorkshop({})
      const rolloutId = `op-${chat.id}`
      yield* fixtureSql(config.dataDir, [
        {
          sql: "INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at) VALUES (?,?,'workshop','running','assistant','interactive',1,1)",
          params: [rolloutId, chat.id]
        }
      ])
      const reader = yield* Reader
      const writer = yield* Writer
      const registry = yield* ExecutionRegistry
      const context: ToolContext = {
        userId: user.id,
        chatId: chat.id,
        forkId: chat.currentForkId,
        slotId: chat.activeLeafSlotId as SlotId,
        versionId: "unused" as VersionId,
        rolloutId,
        toolCallId: "css",
        leafSlotId: null,
        viewers: null,
        reader,
        writer,
        cache: new Map()
      }
      const prefs = yield* api.GetDisplayPrefs({})
      const css =
        "body { background: url(https://img.test/bg.png) } .f { background: url(https://img.test/missing.png) }"
      const result = yield* toolForKind(registry, "workshop", "change_setting")!.execute(context, {
        key: "display",
        value: { ...prefs, customCss: css }
      } as never)
      assert.isUndefined(result.isError, result.text)
      // Copied by the time the change answered, and the failure told to the assistant.
      assert.isTrue(seen.some((s) => s.path === "/bg.png"))
      assert.include(result.text, "The site answered with an error (404).")
      const copies = (yield* reader.GetCustomCssCopies({ userId: user.id })).copies!
      assert.strictEqual(copies.source, css)
      assert.match(copies.files["https://img.test/bg.png"]!, /^\/media\/css\//)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  describe("imports that repeat or fan out", () => {
    /** Copies `source` with stylesheets served from `sheets` by address, counting downloads. */
    const copyWith = async (source: string, sheets: (url: string) => string) => {
      const fetched: Array<string> = []
      const inputs: CopyInputs = {
        known: new Map(),
        readStored: () => Promise.reject(new Error("none")),
        fetch: async (url) => {
          fetched.push(url)
          const dir = await mkdtemp(join(tmpdir(), "css-copies-"))
          const path = join(dir, "f")
          await writeFile(path, sheets(url))
          return { path, mime: "text/css", dispose: () => rm(dir, { recursive: true, force: true }) }
        },
        signal: new AbortController().signal,
        now: Date.now
      }
      const started = performance.now()
      const result = await makeCopies(source, inputs)
      return { result, fetched, ms: performance.now() - started }
    }
    const filler = (bytes: number) => ".a{color:red}\n".repeat(Math.ceil(bytes / 14))
    const total = (imports: Readonly<Record<string, ReadonlyArray<string>>>) =>
      Object.values(imports).reduce((sum, sheets) => sum + sheets.join("").length, 0)

    it("inlines a stylesheet that imports itself many times once", async () => {
      // A 200 KB stylesheet importing itself 60 times took 45 s and 2.6 GB before.
      const self = "https://evil.test/s.css"
      const text = `${`@import url(${self});\n`.repeat(60)}${filler(200_000)}`
      const { result, fetched, ms } = await copyWith(`@import url(${self});`, () => text)
      assert.deepStrictEqual(fetched, [self])
      assert.isBelow(ms, 2_000)
      const imports = Object.values(result.copies.imports)
      assert.strictEqual(imports.length, 1)
      // One sheet: the repeats take none.
      assert.strictEqual(imports[0]!.length, 1)
      assert.isBelow(imports[0]![0]!.length, 210_000)
      assert.notInclude(imports[0]![0]!, "@import")
      assert.deepStrictEqual(result.copies.failures, [])
    })

    it("breaks cycles and drops repeats, inlining each stylesheet once in order", async () => {
      const sheets: Record<string, string> = {
        "https://a.test/a.css": "@import url(b.css); @import url(c.css); .a{}",
        "https://a.test/b.css": "@import url(a.css); @import url(c.css); .b{}",
        "https://a.test/c.css": "@import url(b.css); .c{}"
      }
      const { result } = await copyWith(
        "@import url(https://a.test/a.css); @import url(https://a.test/c.css) print;",
        (url) => sheets[url]!
      )
      const [first, second] = Object.values(result.copies.imports)
      assert.deepStrictEqual(
        first!.map((sheet) => sheet.replace(/\s+/g, "")),
        [".c{}", ".b{}", ".a{}"]
      )
      // Already inlined by the first import, so the second takes nothing (but is answered).
      assert.deepStrictEqual(second, [])
      assert.deepStrictEqual(result.copies.failures, [])
    })

    it("caps the imports and their text as it's made", async () => {
      // Each stylesheet imports 40 others of 100 KB: the per-sheet, total and size caps stop it.
      const fan = (prefix: string) =>
        Array.from({ length: 40 }, (_, i) => `@import url(https://f.test/${prefix}${i}.css);`).join("\n")
      const { result, fetched, ms } = await copyWith(fan("t"), (url) => `${fan(url.slice(15, -4))}\n${filler(100_000)}`)
      assert.isBelow(ms, 2_000)
      assert.isAtMost(fetched.length, MAX_FILES)
      assert.isAtMost(total(result.copies.imports), 520 * 1024)
      const reasons = new Set(result.copies.failures.map((failure) => failure.reason))
      assert.isTrue(reasons.has("A stylesheet imports more than 16 others."))
      assert.isTrue(reasons.has("The imported stylesheets are too large together."))
    })
  })
})
