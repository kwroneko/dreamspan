// Cached PDF text & outline extraction via `pdfjs-dist` (spec/AGENTIC-RP.md §5.1).
// Extracts per-page text and bookmark outlines once per file content hash (SHA-256) into
// `DATA_DIR/pdf-cache/<sha256>.json` so repeated page reads and searches across turns take ms.
import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

interface PdfOutlineItem {
  readonly title: string
  readonly page: number | null
  readonly level: number
}

export interface ExtractedPdf {
  readonly version: 1
  readonly pageCount: number
  readonly outline: ReadonlyArray<PdfOutlineItem>
  /** The text of the pages read, from the first: fewer than `pageCount` in a very long PDF. */
  readonly pages: ReadonlyArray<string>
  /** The bookmarks go on past `outline`. Absent in an older cache entry: `outlineCut` tells. */
  readonly outlineCut?: true
}

const MAX_PDF_BYTES = 64 * 1024 * 1024
const MAX_PAGES_EXTRACT = 2_000
const MAX_PAGES_PER_READ = 15
const MAX_OUTLINE_ITEMS = 400

interface PdfJsItem {
  readonly str?: string
  readonly hasEOL?: boolean
  readonly transform?: ReadonlyArray<number>
}

interface PdfJsOutlineNode {
  readonly title?: string
  readonly dest?: string | ReadonlyArray<unknown> | null
  readonly items?: ReadonlyArray<PdfJsOutlineNode>
}

interface PdfJsDocument {
  readonly numPages: number
  getPage(pageNumber: number): Promise<{
    getTextContent(): Promise<{ readonly items: ReadonlyArray<PdfJsItem> }>
    cleanup?: () => void
  }>
  getOutline(): Promise<ReadonlyArray<PdfJsOutlineNode> | null>
  getDestination(id: string): Promise<ReadonlyArray<unknown> | null>
  readonly getPageIndex: (ref: unknown) => Promise<number>
  readonly destroy?: () => Promise<void>
}

interface PdfJsModule {
  getDocument(src: Record<string, unknown>): {
    readonly promise: Promise<PdfJsDocument>
    readonly destroy?: () => Promise<void>
  }
}

let pdfjsPromise: Promise<PdfJsModule> | null = null
const loadPdfJs = (): Promise<PdfJsModule> =>
  (pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as Promise<PdfJsModule>)

/** Converts pdfjs text items into readable lines using EOL markers and Y-coordinate jumps. */
const pageItemsToText = (items: ReadonlyArray<PdfJsItem>): string => {
  const lines: Array<string> = []
  let current = ""
  let lastY: number | null = null
  for (const item of items) {
    const str = typeof item.str === "string" ? item.str : ""
    const y = Array.isArray(item.transform) && typeof item.transform[5] === "number" ? item.transform[5] : null
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 3 && current.length > 0) {
      lines.push(current.trimEnd())
      current = ""
    }
    if (str) {
      if (current && !current.endsWith(" ") && !str.startsWith(" ")) {
        // Insert space between adjacent chunks unless hyphenated line wrap.
        current += str
      } else {
        current += str
      }
    }
    if (item.hasEOL) {
      lines.push(current.trimEnd())
      current = ""
      lastY = null
    } else if (y !== null) {
      lastY = y
    }
  }
  if (current.trimEnd()) lines.push(current.trimEnd())
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

const resolveDestPage = async (doc: PdfJsDocument, dest: PdfJsOutlineNode["dest"]): Promise<number | null> => {
  try {
    const resolved = typeof dest === "string" ? await doc.getDestination(dest) : dest
    if (!Array.isArray(resolved) || resolved.length === 0) return null
    const ref = resolved[0]
    if (typeof ref === "number" && Number.isInteger(ref) && ref >= 0) return ref + 1
    if (ref && typeof ref === "object") {
      const idx = await doc.getPageIndex(ref)
      return Number.isInteger(idx) && idx >= 0 ? idx + 1 : null
    }
  } catch {
    return null
  }
  return null
}

const flattenOutline = async (
  doc: PdfJsDocument,
  nodes: ReadonlyArray<PdfJsOutlineNode>,
  level: number,
  out: Array<PdfOutlineItem>
): Promise<boolean> => {
  let cut = false
  for (const node of nodes) {
    if (out.length >= MAX_OUTLINE_ITEMS) return true
    const title = (node.title ?? "").replace(/\s+/g, " ").trim().slice(0, 160)
    if (title) {
      const page = await resolveDestPage(doc, node.dest)
      out.push({ title, page, level })
    }
    if (node.items?.length && (level >= 5 || (await flattenOutline(doc, node.items, level + 1, out)))) cut = true
  }
  return cut
}

/** Whether the outline was cut; for a cache entry that doesn't say, a full one counts as cut. */
export const outlineCut = (doc: ExtractedPdf) => doc.outlineCut === true || doc.outline.length >= MAX_OUTLINE_ITEMS

const isValidCache = (raw: unknown): raw is ExtractedPdf => {
  if (!raw || typeof raw !== "object") return false
  const obj = raw as Record<string, unknown>
  return (
    obj.version === 1 && typeof obj.pageCount === "number" && Array.isArray(obj.outline) && Array.isArray(obj.pages)
  )
}

const pendingPdfs = new Map<string, Promise<ExtractedPdf>>()

/** Extracts (or loads cached) PDF text and bookmark outline keyed by SHA-256 of `bytes`. */
export const extractPdf = async (bytes: Buffer, cacheDir?: string): Promise<ExtractedPdf> => {
  if (bytes.byteLength > MAX_PDF_BYTES)
    throw new Error(`PDF is too large to extract (${Math.round(bytes.byteLength / (1024 * 1024))} MiB; max 64 MiB).`)

  const sha = createHash("sha256").update(bytes).digest("hex")
  const cachePath = cacheDir ? join(cacheDir, `${sha}.json`) : null
  const key = cachePath ?? sha
  const existing = pendingPdfs.get(key)
  if (existing) return existing
  const pending = extractOnce(bytes, sha, cachePath, cacheDir)
  pendingPdfs.set(key, pending)
  try {
    return await pending
  } finally {
    pendingPdfs.delete(key)
  }
}

const extractOnce = async (
  bytes: Buffer,
  sha: string,
  cachePath: string | null,
  cacheDir?: string
): Promise<ExtractedPdf> => {
  if (cachePath) {
    try {
      const cached: unknown = JSON.parse(await readFile(cachePath, "utf8"))
      if (isValidCache(cached)) return cached
    } catch {
      // Cache miss or corrupt entry — re-extract cleanly.
    }
  }

  const pdfjs = await loadPdfJs()
  const loading = pdfjs.getDocument({
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0
  })
  const doc = await loading.promise
  try {
    const pageCount = Math.min(doc.numPages, MAX_PAGES_EXTRACT)
    const outline: Array<PdfOutlineItem> = []
    const rawOutline = await doc.getOutline().catch(() => null)
    const cut = rawOutline?.length ? await flattenOutline(doc, rawOutline, 0, outline) : false

    const pages: Array<string> = []
    for (let n = 1; n <= pageCount; n++) {
      const page = await doc.getPage(n)
      try {
        const content = await page.getTextContent()
        pages.push(pageItemsToText(content.items))
      } finally {
        page.cleanup?.()
      }
    }

    const extracted: ExtractedPdf = {
      version: 1,
      pageCount: doc.numPages,
      outline,
      pages,
      ...(cut ? { outlineCut: true as const } : {})
    }
    if (cacheDir && cachePath) {
      try {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 })
        const tmp = join(cacheDir, `.${sha}.${randomBytes(6).toString("hex")}.tmp`)
        await writeFile(tmp, JSON.stringify(extracted), "utf8")
        await rename(tmp, cachePath).catch(async () => {
          await unlink(tmp).catch(() => undefined)
        })
      } catch {
        // Non-fatal: extraction succeeded even if cache write couldn't complete.
      }
    }
    return extracted
  } finally {
    await doc.destroy?.().catch(() => undefined)
    await loading.destroy?.().catch(() => undefined)
  }
}

/** Parses page specs like "5", "1-5", "1-3, 12, 20-22" into sorted unique 1-based page numbers. */
export const parsePageSpec = (
  spec: string,
  pageCount: number,
  maxPages = MAX_PAGES_PER_READ
): { readonly ok: true; readonly pages: ReadonlyArray<number> } | { readonly ok: false; readonly error: string } => {
  if (pageCount <= 0) return { ok: false, error: "This PDF has no readable pages." }
  const clean = spec.trim()
  if (!clean) return { ok: false, error: "Give a page number or range, such as '1-5' or '12'." }
  const set = new Set<number>()
  for (const part of clean.split(",")) {
    const token = part.trim()
    if (!token) continue
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(token)
    if (range) {
      const start = Number.parseInt(range[1]!, 10)
      const end = Number.parseInt(range[2]!, 10)
      if (start < 1 || end < start || start > pageCount)
        return { ok: false, error: `Invalid page range "${token}" (PDF has ${pageCount} pages).` }
      const cappedEnd = Math.min(end, pageCount)
      for (let p = start; p <= cappedEnd; p++) {
        set.add(p)
        if (set.size > maxPages)
          return { ok: false, error: `Read at most ${maxPages} PDF pages per call (requested "${spec}").` }
      }
      continue
    }
    const single = /^(\d+)$/.exec(token)
    if (single) {
      const p = Number.parseInt(single[1]!, 10)
      if (p < 1 || p > pageCount) return { ok: false, error: `Page ${p} is out of range (PDF has ${pageCount} pages).` }
      set.add(p)
      if (set.size > maxPages)
        return { ok: false, error: `Read at most ${maxPages} PDF pages per call (requested "${spec}").` }
      continue
    }
    return { ok: false, error: `Invalid page specifier "${token}". Use forms like "5" or "1-5, 12".` }
  }
  if (set.size === 0) return { ok: false, error: "Give a page number or range, such as '1-5' or '12'." }
  return { ok: true, pages: [...set].sort((a, b) => a - b) }
}

export const formatPdfOutline = (doc: ExtractedPdf, label: string): string => {
  const header = `PDF: ${label} (${doc.pageCount} pages)`
  if (doc.outline.length > 0) {
    const rows = doc.outline.map(
      (item) => `${"  ".repeat(item.level)}- ${item.title}${item.page ? ` (p. ${item.page})` : ""}`
    )
    return `${header}\n\nTable of Contents:\n${rows.join("\n")}`
  }
  const preview = doc.pages
    .slice(0, 3)
    .map((text, idx) => `--- Page ${idx + 1} preview ---\n${text.slice(0, 500)}${text.length > 500 ? "…" : ""}`)
    .join("\n\n")
  return `${header}\n\nNo PDF bookmark outline found. Preview of opening pages:\n\n${preview}`
}

export const formatPdfPages = (doc: ExtractedPdf, pages: ReadonlyArray<number>): string =>
  pages
    .map((p) => {
      const text = doc.pages[p - 1]
      const missing =
        text === undefined
          ? `(not read: only the first ${doc.pages.length} pages of a PDF this long are)`
          : "(no extractable text on this page)"
      return `--- Page ${p} of ${doc.pageCount} ---\n${text || missing}`
    })
    .join("\n\n")

export interface PdfSearchHit {
  readonly page: number
  readonly excerpt: string
}

/** Case-insensitive multi-word search across extracted PDF pages. */
export const searchPdf = (doc: ExtractedPdf, query: string, maxMatches = 15): ReadonlyArray<PdfSearchHit> => {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0)
  if (words.length === 0) return []
  const hits: Array<PdfSearchHit> = []
  for (let i = 0; i < doc.pages.length && hits.length < maxMatches; i++) {
    const text = doc.pages[i] ?? ""
    if (!text) continue
    const lower = text.toLowerCase()
    if (!words.every((w) => lower.includes(w))) continue
    const first = lower.indexOf(words[0]!)
    const start = Math.max(0, first - 90)
    const end = Math.min(text.length, first + 180)
    const snippet = text.slice(start, end).replace(/\s+/g, " ").trim()
    hits.push({
      page: i + 1,
      excerpt: `${start > 0 ? "…" : ""}${snippet}${end < text.length ? "…" : ""}`
    })
  }
  return hits
}
