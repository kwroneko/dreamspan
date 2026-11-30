// The app's copies of what an account's custom CSS loads from the web (DESIGN §7.4 [D], owner
// 2026-11-29): when the CSS is saved, the server downloads every stylesheet it imports (and what
// those import and name), every font and every image, stores them in the media store and serves
// them from `GET /media/css/<sha256>`. The page applies the text with each address pointing at
// its copy (`applyCustomCss`), so it keeps the app's own Content-Security-Policy and never asks
// another site for anything.
//
// When: a save of the CSS (Settings, or anything that writes it) asks for copies; they're made
// once the text has stopped changing for `SETTLE_MS`, so the editor's autosave (400 ms after a
// key) doesn't ask sites for every half-typed address. The assistant's change waits for its
// copies. An address is downloaded once per account: an unchanged one is the stored copy, and
// one that failed is asked again only when the text changes and `RETRY_FAILED_MS` have passed.
//
// The downloads use the external media fetcher (public addresses only, every hop's address
// checked and pinned, fixed headers, a deadline and a size cap), with no transaction open.
import { createHash } from "node:crypto"
import { open, readFile } from "node:fs/promises"
import { join } from "node:path"
import { CurrentUser } from "@dreamspan/shared/api.ts"
import { CustomCssApi, type CustomCssCopies as Copies } from "@dreamspan/shared/chatApi.ts"
import {
  type CustomCssImport,
  customCssImportKey,
  importedSheets,
  NO_CUSTOM_CSS_COPIES,
  NOT_COPIED,
  parseCustomCss,
  remoteAddress,
  rewriteCssUrls,
  wrapImported
} from "@dreamspan/shared/customCssSources.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { makeRegistry } from "@dreamspan/shared/registry.ts"
import { Context, Effect, Layer, Option, Semaphore } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Accounts } from "../auth/Accounts.ts"
import { Notices } from "../chat/Notices.ts"
import { AppConfig } from "../config.ts"
import { Reader, Writer } from "../db/Database.ts"
import { isMediaPath, mediaPath } from "../db/media.ts"
import type { CustomCssFileRow } from "../db/ops.ts"
import { MediaHolds } from "../importer/MediaHolds.ts"
import { storeMedia } from "../importer/mediaFiles.ts"
import { ExternalMediaRefused, makeExternalFetcher, sniffMediaFile } from "../net/externalMedia.ts"
import { Network, RedirectRefused } from "../net/Network.ts"
import { internal } from "./internal.ts"

const KiB = 1024
const MiB = 1024 * KiB
/** How long the text must stay the same before its addresses are copied. */
export const SETTLE_MS = 1_500
/** A failed address is asked again on a later change, but not sooner than this. */
export const RETRY_FAILED_MS = 30_000
/** Addresses an account's CSS may have copied: stylesheets, fonts and images together. */
export const MAX_FILES = 64
/** What an account's copies may take together. */
export const MAX_TOTAL_BYTES = 32 * MiB
export const MAX_STYLESHEET_BYTES = 512 * KiB
export const MAX_FONT_BYTES = 4 * MiB
export const MAX_IMAGE_BYTES = 8 * MiB
/** The imported stylesheets' text, copied, at most. */
const MAX_IMPORTED_TEXT = 512 * KiB
/** Distinct stylesheets one stylesheet (or the account's CSS) may import. */
const MAX_IMPORTS_PER_SHEET = 16
/** Distinct stylesheets one copying inlines, every depth together. */
const MAX_IMPORTS = 32
/** An import's import's import, and no deeper. */
const MAX_IMPORT_DEPTH = 3
/** One copying of an account's CSS, every download included. */
const RUN_MS = 60_000
const PER_RUN_DOWNLOADS = 4
/**
 * Copyings running at once across accounts; more wait their turn. Each holds at most
 * `MAX_TOTAL_BYTES` of downloads in memory until stored, so together at most twice that.
 */
const MAX_CONCURRENT_RUNS = 2
/** Downloads at once across accounts, every copying's together. */
export const MAX_CONCURRENT_DOWNLOADS = 6
/** What an account's copyings may download in an hour, failed downloads included. */
export const MAX_HOURLY_BYTES = 64 * MiB
const HOUR_MS = 60 * 60_000

/** At most `size` holders at once; the others wait, first come first served. */
export class Limiter {
  private running = 0
  private readonly waiting: Array<() => void> = []
  private readonly size: number
  constructor(size: number) {
    this.size = size
  }
  async take(): Promise<() => void> {
    while (this.running >= this.size) await new Promise<void>((resume) => this.waiting.push(resume))
    this.running++
    let released = false
    return () => {
      if (released) return
      released = true
      this.running--
      this.waiting.shift()?.()
    }
  }
}

/** Where the page reads a copy. */
export const CUSTOM_CSS_ROUTE = "/media/css/"
const copyPath = (sha256: string) => `${CUSTOM_CSS_ROUTE}${sha256}`

const FONT_TYPES: ReadonlySet<string> = new Set(["font/woff2", "font/woff", "font/ttf", "font/otf"])
const IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml"
])
/** What `/media/css/` serves: fonts and images, never a stylesheet or a page. */
export const CUSTOM_CSS_SERVED: ReadonlySet<string> = new Set([...FONT_TYPES, ...IMAGE_TYPES])

/**
 * A current browser's User-Agent: web font services pick the format by it (Google Fonts sends
 * WOFF2 only to browsers it knows), and some sites refuse requests without one.
 */
const BROWSER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

export type CopyKind = "stylesheet" | "file"

const head = async (path: string, size: number, bytes: number) => {
  const file = await open(path, "r")
  try {
    const sample = Buffer.alloc(Math.min(bytes, size))
    await file.read(sample, 0, sample.length, 0)
    return sample
  } finally {
    await file.close()
  }
}

/** Whether text starts as an SVG document: an `<svg` root after any prolog, comments or doctype. */
export const looksLikeSvg = (text: string) =>
  /^(?:\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg[^>]*>)*<svg[\s>]/i.test(text.replace(/^﻿/, ""))

/** A stylesheet: declared as CSS, UTF-8 text, not a page. */
const classifyStylesheet = async (file: { path: string; size: number; declared: string }) => {
  if (file.declared !== "text/css") throw new ExternalMediaRefused("not a stylesheet")
  const text = await readFile(file.path)
  let decoded: string
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(text)
  } catch {
    throw new ExternalMediaRefused("not a stylesheet")
  }
  if (/^\s*</.test(decoded.replace(/^﻿/, ""))) throw new ExternalMediaRefused("not a stylesheet")
  return "text/css"
}

/** A font or an image, by its bytes (hosts often send fonts as `application/octet-stream`). */
const classifyFile = async (file: { path: string; size: number; declared: string }) => {
  const sniffed = await sniffMediaFile(file.path, file.size).catch(() => "")
  if (FONT_TYPES.has(sniffed) || (IMAGE_TYPES.has(sniffed) && sniffed !== "image/svg+xml")) return sniffed
  // SVG is text: it's kept when its bytes are an SVG document. Served sandboxed, as an image.
  if (looksLikeSvg((await head(file.path, file.size, 4 * KiB)).toString("utf8"))) return "image/svg+xml"
  throw new ExternalMediaRefused("not a font or image")
}

export interface CustomCssFetch {
  readonly id: string
  readonly fetch: (
    url: string,
    kind: CopyKind,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ) => Promise<{ readonly path: string; readonly mime: string; readonly dispose: () => Promise<void> }>
}

/** The downloads, by the external media fetcher, refusing what isn't a stylesheet, font or image. */
export const makeCustomCssFetcher = (
  network: Parameters<typeof makeExternalFetcher>[0],
  limits: Parameters<typeof makeExternalFetcher>[1] = {}
): CustomCssFetch["fetch"] => {
  const stylesheets = makeExternalFetcher(network, {
    maxBytes: MAX_STYLESHEET_BYTES,
    classify: classifyStylesheet,
    headers: { "user-agent": BROWSER_AGENT, accept: "text/css,*/*;q=0.1" },
    httpsOnly: true,
    ...limits
  })
  const files = makeExternalFetcher(network, {
    maxBytes: MAX_IMAGE_BYTES,
    maxBytesFor: (mime) => (FONT_TYPES.has(mime) ? MAX_FONT_BYTES : MAX_IMAGE_BYTES),
    classify: classifyFile,
    headers: {
      "user-agent": BROWSER_AGENT,
      accept: "font/woff2,font/woff,image/avif,image/webp,image/svg+xml,image/*;q=0.8,*/*;q=0.5"
    },
    httpsOnly: true,
    ...limits
  })
  // Redirects to another site are followed: every hop's address is checked as the first's.
  const anySite = () => true
  return (url, kind, signal, onBytes) =>
    (kind === "stylesheet" ? stylesheets : files)(url, signal, { allowHost: anySite, onBytes })
}

class Budget extends Error {}

/** Why an address wasn't copied, briefly, for the user. */
export const failureReason = (error: unknown, kind: CopyKind): string => {
  if (error instanceof Budget) return error.message
  if (error instanceof RedirectRefused) return "It moved to an address that can't be copied."
  if (error instanceof ExternalMediaRefused) {
    const message = error.message
    if (error.status !== undefined) return `The site answered with an error (${error.status}).`
    if (/Only HTTPS/.test(message)) return "It moved to an address that isn't https."
    if (/not public|Only public/.test(message)) return "Its address isn't a public web address."
    if (/too large|size limit/.test(message)) return "The file is too large."
    if (/too long/.test(message)) return "The site took too long to answer."
    return kind === "stylesheet" ? "It isn't a stylesheet." : "It isn't a font or an image."
  }
  if (error instanceof Error && /redirects/.test(error.message)) return "It moved too many times."
  if (error instanceof Error && error.name === "AbortError") return "Copying took too long."
  return "The site couldn't be reached."
}

export interface CopyInputs {
  /** The account's rows, by address: earlier copies and failures. */
  readonly known: ReadonlyMap<string, CustomCssFileRow>
  /** A stored copy's bytes (an imported stylesheet's text). */
  readonly readStored: (sha256: string) => Promise<Uint8Array>
  /** Null when copying is turned off. */
  readonly fetch: CustomCssFetch["fetch"] | null
  readonly signal: AbortSignal
  readonly now: () => number
  /** The downloads every copying shares (`MAX_CONCURRENT_DOWNLOADS`); this copying's alone if absent. */
  readonly downloads?: Limiter
  /** What the account may still download (`MAX_HOURLY_BYTES` less the last hour's); no limit if absent. */
  readonly allowance?: number
}

export interface CopyResult {
  /** Every byte downloaded, failed downloads included, for the account's hourly allowance. */
  readonly downloaded: number
  readonly copies: Copies
  /** Every address the text uses, its copy or failure: the account's rows from now on. */
  readonly rows: ReadonlyArray<CustomCssFileRow>
  /** Downloaded bytes to store, by SHA-256. */
  readonly fresh: ReadonlyMap<string, Uint8Array>
}

/** The copies for `source`: downloads what the account doesn't have, reuses what it has. */
export const makeCopies = async (source: string, inputs: CopyInputs): Promise<CopyResult> => {
  const { known, now } = inputs
  const rows = new Map<string, Promise<CustomCssFileRow>>()
  const fresh = new Map<string, Uint8Array>()
  const extra: Array<{ url: string; reason: string }> = []
  let files = 0
  let bytes = 0
  let downloaded = 0
  const allowance = inputs.allowance ?? Number.POSITIVE_INFINITY
  const perRun = new Limiter(PER_RUN_DOWNLOADS)
  // This copying's turn first, then one of the downloads every copying shares.
  const slot = async () => {
    const mine = await perRun.take()
    const shared = await inputs.downloads?.take()
    return () => {
      shared?.()
      mine()
    }
  }
  const failed = (url: string, reason: string): CustomCssFileRow => ({
    url,
    file: null,
    failure: reason,
    fetchedAt: now()
  })
  const download = async (url: string, kind: CopyKind): Promise<CustomCssFileRow> => {
    if (!inputs.fetch) return failed(url, "Copying files from the web is turned off.")
    const release = await slot()
    let received = 0
    try {
      inputs.signal.throwIfAborted()
      // Every byte received counts, also of a download refused afterwards (wrong type, too large).
      const file = await inputs.fetch(url, kind, inputs.signal, (chunk) => {
        received += chunk
        bytes += chunk
        downloaded += chunk
        if (bytes > MAX_TOTAL_BYTES) throw new Budget(`Your copies would take more than ${MAX_TOTAL_BYTES / MiB} MB.`)
        if (downloaded > allowance) throw new Budget("You've copied a lot from the web this hour. Try again later.")
      })
      try {
        const data = await readFile(file.path)
        const sha256 = createHash("sha256").update(data).digest("hex")
        fresh.set(sha256, data)
        bytes += data.byteLength - received
        return { url, file: { sha256, mime: file.mime, byteSize: data.byteLength }, failure: null, fetchedAt: now() }
      } finally {
        await file.dispose()
      }
    } catch (error) {
      return failed(url, inputs.signal.aborted ? "Copying took too long." : failureReason(error, kind))
    } finally {
      release()
    }
  }
  const row = (url: string, kind: CopyKind): Promise<CustomCssFileRow> => {
    const existing = rows.get(url)
    if (existing) return existing
    const made = (async () => {
      if (!url.startsWith("https:")) return failed(url, "Only https addresses are copied.")
      if (++files > MAX_FILES) return failed(url, `Too many files: at most ${MAX_FILES} are copied.`)
      const old = known.get(url)
      if (old?.file && (kind === "stylesheet") === (old.file.mime === "text/css")) {
        if (bytes + old.file.byteSize > MAX_TOTAL_BYTES)
          return failed(url, `Your copies would take more than ${MAX_TOTAL_BYTES / MiB} MB.`)
        bytes += old.file.byteSize
        return old
      }
      if (old && old.file === null && now() - old.fetchedAt < RETRY_FAILED_MS) return old
      return download(url, kind)
    })()
    rows.set(url, made)
    return made
  }
  const textOf = async (copy: CustomCssFileRow) => {
    const sha256 = copy.file!.sha256
    const data = fresh.get(sha256) ?? (await inputs.readStored(sha256))
    return new TextDecoder().decode(data).replace(/^﻿/, "")
  }
  const rewrite = async (css: string, base: string | undefined) => {
    const { urls } = parseCustomCss(css)
    const addresses = [...new Set(urls.flatMap((value) => remoteAddress(value, base) ?? []))]
    const copies = new Map<string, string>()
    await Promise.all(
      addresses.map(async (address) => {
        const copy = await row(address, "file")
        if (copy.file) copies.set(address, copyPath(copy.file.sha256))
      })
    )
    return {
      css: rewriteCssUrls(css, (value) => {
        const address = remoteAddress(value, base)
        return address === null ? null : (copies.get(address) ?? NOT_COPIED)
      }),
      copies
    }
  }
  // Each distinct stylesheet is inlined once per run: a repeat import of one already inlined (or
  // being inlined: a cycle) takes nothing, so no stylesheet can make the work grow faster than
  // the text it adds. The text is counted as it's made, and nothing is read past the cap.
  const inlined = new Set<string>()
  let sheets = 0
  let importedText = 0
  const tooLarge = "The imported stylesheets are too large together."
  /** The imports of a stylesheet to inline: its first `MAX_IMPORTS_PER_SHEET` distinct new ones. */
  const importsOf = (rules: ReadonlyArray<CustomCssImport>, base: string | undefined) => {
    const seen = new Set<string>()
    const out: Array<{ rule: CustomCssImport; address: string }> = []
    for (const rule of rules) {
      const address = remoteAddress(rule.url, base)
      if (address === null) continue
      if (seen.has(address) || inlined.has(address)) {
        out.push({ rule, address })
        continue
      }
      seen.add(address)
      if (seen.size > MAX_IMPORTS_PER_SHEET)
        extra.push({ url: address, reason: `A stylesheet imports more than ${MAX_IMPORTS_PER_SHEET} others.` })
      else out.push({ rule, address })
    }
    return out
  }
  /**
   * An import's conditions for wrapping one of its sheets: an anonymous layer gets a name of
   * its own, so its sheets share the one layer the import made.
   */
  let anonymous = 0
  const layered = (rule: CustomCssImport): CustomCssImport =>
    rule.layer === "" ? { ...rule, layer: `dreamspan-anonymous-${++anonymous}` } : rule
  /**
   * An imported stylesheet as the stylesheets that take its import's place, in order (each
   * parsed apart: its imports', then its own rules): none when it's inlined elsewhere already,
   * null if it wasn't copied.
   */
  const sheet = async (url: string, depth: number): Promise<Array<string> | null> => {
    if (inlined.has(url)) return []
    inlined.add(url)
    if (++sheets > MAX_IMPORTS) {
      extra.push({ url, reason: `Too many imported stylesheets: at most ${MAX_IMPORTS} are copied.` })
      return null
    }
    let copy = await row(url, "stylesheet")
    if (!copy.file) return null
    let text: string
    try {
      text = await textOf(copy)
    } catch {
      // The stored copy is gone: download it again.
      rows.delete(url)
      files--
      bytes -= copy.file.byteSize
      copy = await download(url, "stylesheet")
      rows.set(url, Promise.resolve(copy))
      files++
      if (!copy.file) return null
      text = await textOf(copy)
    }
    if (inputs.signal.aborted) {
      extra.push({ url, reason: "Copying took too long." })
      return null
    }
    if (importedText + text.length > MAX_IMPORTED_TEXT) {
      extra.push({ url, reason: tooLarge })
      return null
    }
    // Let other requests run between stylesheets.
    await new Promise<void>((resume) => setImmediate(resume))
    const parts = parseCustomCss(text)
    const children = importsOf(parts.imports, url)
    if (depth >= MAX_IMPORT_DEPTH) {
      for (const { address } of children)
        if (!inlined.has(address)) extra.push({ url: address, reason: "Its stylesheets import each other too deeply." })
      children.length = 0
    }
    // Downloads start together; the stylesheets are inlined in order, so the result doesn't
    // depend on which site answers first.
    let ahead = MAX_IMPORTS - sheets
    for (const { address } of children) if (!inlined.has(address) && ahead-- > 0) void row(address, "stylesheet")
    // Each import's sheets by its rule, so they keep their place among the `@layer` statements.
    const nested = new Map<CustomCssImport, Array<string>>()
    for (const { rule, address } of children) {
      const inner = await sheet(address, depth + 1)
      const conditions = layered(rule)
      if (inner)
        nested.set(
          rule,
          inner.map((text) => wrapImported(text, conditions))
        )
    }
    const { css } = await rewrite(parts.rules.replace(/^\s*@charset\s+[^;]*;/i, ""), url)
    importedText += css.length
    if (importedText > MAX_IMPORTED_TEXT) {
      extra.push({ url, reason: tooLarge })
      return null
    }
    return [...importedSheets(parts, (rule) => nested.get(rule) ?? []), css]
  }

  const parts = parseCustomCss(source)
  const imports: Record<string, ReadonlyArray<string>> = {}
  for (const { rule, address } of importsOf(parts.imports, undefined)) {
    const made = await sheet(address, 1)
    if (made === null) continue
    const conditions = layered(rule)
    imports[customCssImportKey(rule)] = made
      .map((text) => wrapImported(text, conditions))
      .filter((text) => text.trim() !== "")
  }
  const own = await rewrite(parts.rules, undefined)
  const used = await Promise.all(rows.values())
  const failures = [
    ...used.flatMap((copy) => (copy.failure === null ? [] : [{ url: copy.url, reason: copy.failure }])),
    ...extra
  ].filter((failure, i, all) => all.findIndex((other) => other.url === failure.url) === i)
  return {
    copies: { source, imports, files: Object.fromEntries(own.copies), failures },
    rows: used,
    fresh,
    downloaded
  }
}

interface CustomCssCopiesShape {
  /** The downloads' transport, replaceable or disableable (`media.custom-css`). */
  readonly fetchers: ReturnType<typeof makeRegistry<CustomCssFetch>>
  /**
   * Copies the account's CSS once it has stopped changing for `SETTLE_MS`: a change (`postpone`,
   * the default) starts the wait again; a read only makes sure one is coming.
   */
  readonly schedule: (userId: UserId, postpone?: boolean) => Effect.Effect<void>
  /** Copies the account's CSS now, waiting for every download, and answers the copies made. */
  readonly copyNow: (userId: UserId) => Effect.Effect<Copies, unknown>
  /** Every scheduled copying finished (tests). */
  readonly settle: Effect.Effect<void>
}

export class CustomCssCopies extends Context.Service<CustomCssCopies, CustomCssCopiesShape>()("rp/CustomCssCopies") {
  static readonly layer = Layer.effect(
    CustomCssCopies,
    Effect.gen(function* () {
      const reader = yield* Reader
      const writer = yield* Writer
      const config = yield* AppConfig
      const holds = yield* MediaHolds
      const notices = yield* Notices
      const network = yield* Network
      const scope = yield* Effect.scope
      const fetchers = makeRegistry<CustomCssFetch>([{ id: "media.custom-css", fetch: makeCustomCssFetcher(network) }])
      const locks = new Map<string, Semaphore.Semaphore>()
      const lockOf = (userId: string) => {
        let lock = locks.get(userId)
        if (!lock) locks.set(userId, (lock = Semaphore.makeUnsafe(1)))
        return lock
      }
      const due = new Map<string, number>()
      let active = 0
      // Across accounts: copyings at once (what they hold in memory with them), and downloads.
      const runs = Semaphore.makeUnsafe(MAX_CONCURRENT_RUNS)
      const downloads = new Limiter(MAX_CONCURRENT_DOWNLOADS)
      /** Each account's downloads of the last hour: when, and how many bytes. */
      const spent = new Map<string, Array<{ readonly at: number; readonly bytes: number }>>()
      const allowanceOf = (userId: string, now: number) => {
        const recent = (spent.get(userId) ?? []).filter((entry) => now - entry.at < HOUR_MS)
        if (recent.length === 0) spent.delete(userId)
        else spent.set(userId, recent)
        return MAX_HOURLY_BYTES - recent.reduce((total, entry) => total + entry.bytes, 0)
      }
      const spend = (userId: string, bytes: number) => {
        if (bytes > 0) spent.set(userId, [...(spent.get(userId) ?? []), { at: Date.now(), bytes }])
      }

      /** One copying: false when the text changed meanwhile (its own copying records it). */
      const once = (userId: UserId) =>
        Effect.gen(function* () {
          const prefs = yield* reader.GetDisplayPrefs({ userId })
          const state = yield* reader.GetCustomCssCopies({ userId })
          const source = prefs.customCss
          if (state.copies?.source === source) return state.copies
          if (source === "" && state.copies === null && state.files.length === 0) return NO_CUSTOM_CSS_COPIES
          // Held until the downloads are stored: the copying's bytes are in memory till then.
          return yield* runs.withPermits(1)(copy(userId, source, state.files))
        })

      const copy = (userId: UserId, source: string, files: ReadonlyArray<CustomCssFileRow>) =>
        Effect.gen(function* () {
          const fetcher = fetchers.get("media.custom-css")
          const made = yield* Effect.tryPromise({
            try: (signal) => {
              const run = AbortSignal.any([signal, AbortSignal.timeout(RUN_MS)])
              return makeCopies(source, {
                known: new Map(files.map((file) => [file.url, file])),
                readStored: (sha256) => readFile(join(config.dataDir, mediaPath(sha256))),
                fetch: fetcher?.fetch ?? null,
                signal: run,
                now: Date.now,
                downloads,
                allowance: allowanceOf(userId, Date.now())
              })
            },
            catch: (error) => error
          })
          spend(userId, made.downloaded)
          const hashes = [...made.fresh.keys()]
          const recorded = yield* holds.holding(
            hashes,
            Effect.gen(function* () {
              for (const [sha256, bytes] of made.fresh) yield* storeMedia(config.dataDir, sha256, bytes)
              return yield* writer.RecordCustomCssCopies({
                userId,
                source,
                files: made.rows,
                copies: made.copies,
                at: Date.now()
              })
            })
          )
          if (!recorded) return null
          notices.publish(userId, { _tag: "DisplayPrefsChanged" })
          return made.copies
        })

      const copyNow = (userId: UserId) =>
        lockOf(userId).withPermits(1)(
          Effect.gen(function* () {
            for (let attempt = 0; attempt < 3; attempt++) {
              const copies = yield* once(userId)
              if (copies !== null) return copies
            }
            return (yield* reader.GetCustomCssCopies({ userId })).copies ?? NO_CUSTOM_CSS_COPIES
          })
        )

      const waitThenCopy = (userId: UserId) =>
        Effect.gen(function* () {
          for (;;) {
            const at = due.get(userId)
            if (at === undefined) return
            const left = at - Date.now()
            if (left <= 0) break
            yield* Effect.sleep(left)
          }
          due.delete(userId)
          yield* copyNow(userId)
        }).pipe(
          Effect.catch((error) => Effect.logWarning("copying custom CSS files failed", error)),
          Effect.ensuring(Effect.sync(() => active--))
        )

      const schedule = (userId: UserId, postpone = true) =>
        Effect.suspend(() => {
          const waiting = due.has(userId)
          if (waiting && !postpone) return Effect.void
          due.set(userId, Date.now() + SETTLE_MS)
          if (waiting) return Effect.void
          active++
          return Effect.asVoid(Effect.forkIn(waitThenCopy(userId), scope))
        })

      const settle = Effect.gen(function* () {
        while (active > 0) yield* Effect.sleep(10)
      })

      return CustomCssCopies.of({ fetchers, schedule, copyNow, settle })
    })
  )
}

export const makeCustomCssHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const copier = yield* CustomCssCopies
  return {
    /**
     * The account's copies, for the page. Text they weren't made for (a change no save asked
     * copies for: an undo, an agent's write) is copied too.
     */
    GetCustomCssCopies: () =>
      Effect.flatMap(CurrentUser, ({ id: userId }) =>
        Effect.gen(function* () {
          const prefs = yield* reader.GetDisplayPrefs({ userId })
          const state = yield* reader.GetCustomCssCopies({ userId })
          if ((state.copies?.source ?? "") !== prefs.customCss) yield* copier.schedule(userId, false)
          return state.copies ?? NO_CUSTOM_CSS_COPIES
        })
      ).pipe(internal("reading custom CSS copies"))
  } satisfies Parameters<typeof CustomCssApi.of>[0]
})

const notFound = () =>
  HttpServerResponse.text("Not found", {
    status: 404,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" }
  })

/**
 * A copy the signed-in account's custom CSS names, by its SHA-256: a font or an image, never a
 * page. Its bytes never change, so the browser keeps it. Sandboxed with no sources, so an SVG
 * opened by itself runs nothing; as a CSS image it never does.
 */
export const customCssRoute = Layer.unwrap(
  Effect.gen(function* () {
    const accounts = yield* Accounts
    const reader = yield* Reader
    const config = yield* AppConfig
    return HttpRouter.add(
      "GET",
      `${CUSTOM_CSS_ROUTE}:sha256`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const session = yield* Effect.option(accounts.resolve(request.headers))
        if (Option.isNone(session))
          return HttpServerResponse.text("Login required", { status: 401, headers: { "cache-control": "no-store" } })
        const sha256 = (yield* HttpRouter.params).sha256 ?? ""
        if (!/^[0-9a-f]{64}$/.test(sha256)) return notFound()
        const file = yield* reader.GetCustomCssFile({ userId: session.value.user.id, sha256 })
        if (file === null || !isMediaPath(file.path) || !CUSTOM_CSS_SERVED.has(file.mime)) return notFound()
        const headers = {
          "cache-control": "private, max-age=31536000, immutable",
          vary: `Cookie, ${config.authProxyHeader}`,
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
          "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
          "content-disposition": "attachment",
          etag: `"${sha256}"`
        }
        if (
          request.headers["if-none-match"]?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === `"${sha256}"`)
        )
          return HttpServerResponse.empty({ status: 304, headers })
        return yield* HttpServerResponse.file(join(config.dataDir, file.path), {
          contentType: file.mime,
          chunkSize: 64 * 1024,
          headers
        }).pipe(Effect.orElseSucceed(notFound))
      }).pipe(Effect.catchTag("StorageError", () => Effect.succeed(notFound())))
    )
  })
)
