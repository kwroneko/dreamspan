// Stand-in web sites for custom CSS copying (api/customCssCopies.ts), for browser tests and
// previews (with `FAKE_SAVED_MEDIA=on`): the real fetcher, with its checks, limits and type
// rules, over a transport that answers `*.example.test` addresses from synthetic files in the
// process and never touches the network. `private.example.test` resolves to a private address,
// so its refusal shows; every other site is "not found". The server tests use a real local
// HTTP server instead.
import { Effect, Layer } from "effect"
import { CustomCssCopies, makeCustomCssFetcher } from "../api/customCssCopies.ts"
import type { NetworkShape, TargetAddresses } from "../net/Network.ts"
import { SYNTHETIC_TTF } from "./syntheticFont.ts"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
)
const TTF = Buffer.from(SYNTHETIC_TTF.split(",")[1]!, "base64")
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>'
)

/** A web font service's stylesheet, as such services answer a browser: a font on another site. */
const FONT_CSS = [
  '@font-face { font-family: Wren; src: url(https://fontfiles.example.test/wren.ttf) format("truetype"); }',
  ".imported-mark { outline-color: rgb(1, 2, 3); }"
].join("\n")

const SHEETS: Readonly<Record<string, string>> = {
  "/unclosed.css": ".imported-unclosed { outline-color: rgb(4, 5, 6)",
  "/escape.css": "} .imported-escaped { outline-color: rgb(7, 8, 9) }",
  "/theme.css": ".layer-probe { outline-color: rgb(2, 2, 2) }"
}

const answer = (url: URL): Response => {
  const send = (type: string, body: Uint8Array) =>
    new Response(new Uint8Array(body), { status: 200, headers: { "content-type": type } })
  if (!url.hostname.endsWith(".example.test")) return new Response(null, { status: 404 })
  if (url.pathname.startsWith("/missing")) return new Response(null, { status: 404 })
  if (url.hostname === "fonts.example.test") return send("text/css; charset=utf-8", Buffer.from(FONT_CSS))
  // Stylesheets that end inside a rule, close more than they open, or fill a declared layer.
  if (url.hostname === "sheets.example.test") {
    const sheet = SHEETS[url.pathname]
    return sheet === undefined ? new Response(null, { status: 404 }) : send("text/css", Buffer.from(sheet))
  }
  if (url.pathname.endsWith(".ttf")) return send("font/ttf", TTF)
  if (url.pathname.endsWith(".svg")) return send("image/svg+xml", SVG)
  if (url.pathname.endsWith(".png")) return send("image/png", PNG)
  return new Response(null, { status: 404 })
}

/** The transport: each hop checked as Network checks it, then answered here. */
const syntheticSites: Pick<NetworkShape, "fetchFor"> = {
  fetchFor: (_override, _route, check?: TargetAddresses) =>
    (async (input: string | URL) => {
      const url = new URL(input)
      await check?.(url)
      return answer(url)
    }) as typeof fetch
}

export const fakeCustomCssSites = Layer.effectDiscard(
  Effect.flatMap(CustomCssCopies, (copies) =>
    copies.fetchers.register({
      id: "media.custom-css",
      fetch: makeCustomCssFetcher(syntheticSites, {
        interfaces: () => ({}),
        resolve: async (host) => (host === "private.example.test" ? ["10.0.0.7"] : ["93.184.216.34"])
      })
    })
  )
)
