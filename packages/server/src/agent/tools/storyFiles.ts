// Strictly read-only reference folder tools for story chats (spec/AGENTIC-RP.md §5.2).
// Scoped to the branch's attached `story.reference_folder` inside the user's `/files` tree,
// walking exclusively through `safePath.ts` (O_NOFOLLOW, no links, no writes, 100% swipe/branch-safe).
import { extname, join } from "node:path"
import { Type } from "@earendil-works/pi-ai"
import { FILES_TOP } from "@dreamspan/shared/files.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import type { ImageSource } from "../../db/imageSource.ts"
import { accountEnv } from "../../files/environment.ts"
import {
  extractPdf,
  formatPdfOutline,
  formatPdfPages,
  outlineCut,
  parsePageSpec,
  searchPdf
} from "../../files/pdfReader.ts"
import { folderIdentity, holdsPicture, isFolder, nullIfGone, PICTURE_MAX_BYTES } from "../../files/imageSource.ts"
import { FilePathRefused, listFolder, readRegularFile, segmentsOf, statPath } from "../../files/safePath.ts"
import { imageSourceCheck, type ImageSourceContext, parallelRead, type RolloutTool, type ToolOutput } from "../tools.ts"
import { safely } from "./history.ts"

const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_PDF_BYTES = 64 * 1024 * 1024
const MAX_LIST_ENTRIES = 200
const MAX_SEARCH_FILES = 150
const MAX_SEARCH_MATCHES = 30
const MAX_MANIFEST_ENTRIES = 80
const MAX_MANIFEST_CHARS = 3_200

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
}

const SKIP_DIRS = new Set([".git", "node_modules", ".subagents", ".trash"])

const formatSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`

const baseSegmentsOf = (folderPath: string): ReadonlyArray<string> => {
  const trimmed = folderPath.trim()
  if (trimmed === FILES_TOP || trimmed === `${FILES_TOP}/` || trimmed === "" || trimmed === "/") return []
  const rel = trimmed.startsWith(`${FILES_TOP}/`) ? trimmed.slice(FILES_TOP.length + 1) : trimmed
  return segmentsOf(rel)
}

const resolveRelative = (base: ReadonlyArray<string>, sub: string | undefined): ReadonlyArray<string> => {
  const clean = (sub ?? "").trim().replace(/^\/+/, "")
  if (!clean) return base
  return [...base, ...segmentsOf(clean)]
}

/** A path as the tools take it: from the reference folder's own top. */
const refPath = (...parts: ReadonlyArray<string | undefined>) =>
  parts.flatMap((part) => (part ?? "").trim().split("/").filter(Boolean)).join("/")

const isLikelyText = (bytes: Buffer): boolean => {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return false
  }
  return true
}

/** What a walk left out: entries over the cap, and what is in folders at the depth it stops at. */
interface WalkLimits {
  readonly capped: boolean
  readonly unopened: boolean
}

const walkTree = async (
  filesRoot: string,
  baseSegments: ReadonlyArray<string>,
  prefixSegments: ReadonlyArray<string>,
  maxDepth: number,
  maxEntries: number,
  out: Array<{ readonly rel: string; readonly kind: "file" | "folder"; readonly size: number }>
): Promise<WalkLimits> => {
  let unopened = false
  const listed = await listFolder(filesRoot, [...baseSegments, ...prefixSegments], maxEntries - out.length + 1)
  let capped = listed.more
  for (const entry of listed.entries) {
    if (out.length >= maxEntries) return { capped: true, unopened }
    if (entry.kind === "link" || entry.kind === "other") continue
    if (entry.kind === "folder" && SKIP_DIRS.has(entry.name)) continue
    const rel = [...prefixSegments, entry.name].join("/")
    out.push({ rel, kind: entry.kind, size: entry.size })
    if (entry.kind !== "folder") continue
    if (prefixSegments.length + 1 < maxDepth) {
      const sub = await walkTree(filesRoot, baseSegments, [...prefixSegments, entry.name], maxDepth, maxEntries, out)
      if (sub.capped) capped = true
      if (sub.unopened) unopened = true
    } else unopened = true
  }
  return { capped, unopened }
}

export const STORY_REF_TOOLS = ["ref_list_files", "ref_search_files", "ref_read_file"] as const

export interface StoryFilesHost {
  readonly tools: ReadonlyArray<RolloutTool<never>>
  readonly manifestFor: (
    userId: string,
    stored: { readonly path: string; readonly inode: number | null }
  ) => Effect.Effect<string | null>
}

export const makeStoryFileTools = (deps: {
  readonly filesDir: string
  readonly homesDir: string
  readonly dataDir: string
  readonly locateFolder: (
    userId: string,
    stored: { readonly path: string; readonly inode: number | null }
  ) => Effect.Effect<string | null>
  /** The same for the check of a picture: fails where it can't be read whether the folder is there. */
  readonly locateFolderStrictly: (
    userId: string,
    stored: { readonly path: string; readonly inode: number | null }
  ) => Effect.Effect<string | null, unknown>
}): StoryFilesHost => {
  const pdfCacheDir = join(deps.dataDir, "pdf-cache")

  const resolveStoryFolder = (
    context: ImageSourceContext,
    locate: typeof deps.locateFolderStrictly = deps.locateFolder
  ) =>
    Effect.gen(function* () {
      const events = yield* context.reader.StateEventsAt({
        userId: context.userId,
        chatId: context.chatId,
        forkId: context.forkId,
        slotId: context.slotId,
        reply: true
      })
      const stored = foldState(events).storyReferenceFolder
      if (!stored) return { ok: false as const, error: "No reference folder is attached to this chat." }
      const located = yield* locate(context.userId, stored)
      if (!located)
        return {
          ok: false as const,
          error: `The attached reference folder (${stored.path}) was not found in Files.`
        }
      const env = accountEnv({ filesDir: deps.filesDir, homesDir: deps.homesDir }, context.userId)
      return {
        ok: true as const,
        filesRoot: env.filesRoot,
        displayPath: located,
        baseSegments: baseSegmentsOf(located)
      }
    })

  /**
   * Whether a picture `ref_read_file` gave is still one of the story's (`imageSourceCheck`): the
   * folder attached here now is the one it came from, wherever it was moved, and still has the file
   * with the bytes that were read.
   */
  const pictureStands = (context: ImageSourceContext, source: ImageSource): Effect.Effect<boolean, unknown> =>
    Effect.gen(function* () {
      if (source.kind !== "reference" || source.accountId !== context.userId) return false
      const folder = yield* resolveStoryFolder(context, deps.locateFolderStrictly)
      if (!folder.ok) return false
      return yield* Effect.tryPromise({
        try: async () => {
          const info = await statPath(folder.filesRoot, folder.baseSegments).catch(nullIfGone)
          return (
            isFolder(source.folder, info) &&
            (await holdsPicture(folder.filesRoot, [...folder.baseSegments, ...source.file], source.sha256))
          )
        },
        catch: (error) => error
      })
    })

  const offerWhenAttached =
    (getTool: () => RolloutTool<never>): NonNullable<RolloutTool<never>["offerFor"]> =>
    (context) =>
      context.reader
        .StateEventsAt({
          userId: context.userId,
          chatId: context.chatId,
          forkId: context.forkId,
          slotId: context.replySlotId ?? context.leafSlotId,
          ...(context.replySlotId ? { reply: true as const } : {})
        })
        .pipe(
          Effect.map((events) => (foldState(events).storyReferenceFolder !== undefined ? getTool() : null)),
          Effect.orElseSucceed(() => null)
        )

  const refListFiles: RolloutTool<{ readonly path?: string; readonly depth?: number }> = {
    source: import.meta.url,
    id: "ref_list_files",
    label: "Listed reference files",
    explanation: "List files in the attached read-only reference folder",
    effect: "read",
    [parallelRead]: true,
    offerFor: offerWhenAttached(() => refListFiles as RolloutTool<never>),
    description: "List files/folders in the chat's read-only reference folder.",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Relative subfolder." })),
      depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, description: "Max depth (default 3)." }))
    }),
    returns: "{folder, entries:[{path, kind:'file'|'folder', bytes?}]}",
    summarize: ({ path }) => path || "reference folder",
    execute: (context, args) =>
      safely(
        "ref_list_files",
        Effect.gen(function* () {
          const folder = yield* resolveStoryFolder(context)
          if (!folder.ok) return { text: folder.error, isError: true }
          return yield* Effect.tryPromise({
            try: async (): Promise<ToolOutput> => {
              const target = resolveRelative(folder.baseSegments, args.path)
              const items: Array<{ readonly rel: string; readonly kind: "file" | "folder"; readonly size: number }> = []
              const { capped, unopened } = await walkTree(
                folder.filesRoot,
                target,
                [],
                Math.min(5, Math.max(1, args.depth ?? 3)),
                MAX_LIST_ENTRIES,
                items
              )
              const data = {
                folder: folder.displayPath,
                entries: items.map((item) => ({
                  path: refPath(args.path, item.rel),
                  kind: item.kind,
                  ...(item.kind === "file" ? { bytes: item.size } : {})
                }))
              }
              if (items.length === 0) return { text: `No files found in ${args.path || folder.displayPath}.`, data }
              const lines = items.map((item) =>
                item.kind === "folder" ? `${item.rel}/` : `${item.rel} (${formatSize(item.size)})`
              )
              return {
                text:
                  `Reference folder: ${folder.displayPath}${args.path ? `/${args.path.replace(/^\/+/, "")}` : ""}\n` +
                  lines.join("\n") +
                  (capped ? `\n[List capped at ${MAX_LIST_ENTRIES} entries; pass a subfolder path to see more.]` : ""),
                data,
                // A depth the call chose is what it asked for; the default one leaves folders unopened.
                ...(capped || (unopened && args.depth === undefined) ? { truncated: true as const } : {}),
                dataOnly: true
              }
            },
            catch: (error) => (error instanceof FilePathRefused ? error.message : "Could not list reference files.")
          }).pipe(Effect.catch((msg) => Effect.succeed<ToolOutput>({ text: msg, isError: true })))
        })
      )
  }

  const refReadFile: RolloutTool<{
    readonly path: string
    readonly offset?: number
    readonly limit?: number
    readonly pages?: string
    readonly outline?: boolean
  }> = {
    source: import.meta.url,
    id: "ref_read_file",
    label: "Read a reference file",
    explanation: "Read text, PDFs, or images from the attached read-only reference folder",
    effect: "read",
    [parallelRead]: true,
    [imageSourceCheck]: pictureStands,
    offerFor: offerWhenAttached(() => refReadFile as RolloutTool<never>),
    description:
      "Read a file from the reference folder: text/Markdown lines (`offset`/`limit`), PDF (`outline=true` or `pages='1-5'`), or image (vision).",
    parameters: Type.Object({
      path: Type.String({ description: "Relative file path." }),
      offset: Type.Optional(Type.Integer({ minimum: 1, description: "Text: 1-based start line." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Text: max lines (default 300)." })),
      pages: Type.Optional(Type.String({ description: "PDF: page/range, e.g. '1-5'." })),
      outline: Type.Optional(Type.Boolean({ description: "PDF: return outline & page count." }))
    }),
    returns:
      "{path, kind:'text', fromLine, toLine, totalLines, nextOffset:number|null, content} | {path, kind:'pdf', pageCount, outline:[{title, page, level}]} | {path, kind:'pdf', pageCount, pages:[{page, text:string|null}]} | {path, kind:'image', mimeType, bytes}",
    summarize: ({ path, pages, outline }) => (outline ? `${path} (outline)` : pages ? `${path} (p. ${pages})` : path),
    execute: (context, args) =>
      safely(
        "ref_read_file",
        Effect.gen(function* () {
          const folder = yield* resolveStoryFolder(context)
          if (!folder.ok) return { text: folder.error, isError: true }
          return yield* Effect.tryPromise({
            try: async (): Promise<ToolOutput> => {
              const rel = args.path.trim().replace(/^\/+/, "")
              if (!rel) return { text: "Give a file path inside the reference folder.", isError: true }
              const segs = resolveRelative(folder.baseSegments, rel)
              const ext = extname(rel).toLowerCase()

              // Image file (maps, handouts, artwork)
              if (ext in IMAGE_MIME) {
                const { bytes, info, truncated } = await readRegularFile(folder.filesRoot, segs, PICTURE_MAX_BYTES)
                if (truncated)
                  return {
                    text: `${rel} is an image (${formatSize(info.size)}), larger than the 5 MB tool limit.`,
                    isError: true
                  }
                const data = { path: refPath(rel), kind: "image", mimeType: IMAGE_MIME[ext]!, bytes: info.size }
                if (context.vision) {
                  // Without its folder, nothing says later that it may still be shown.
                  const top = await statPath(folder.filesRoot, folder.baseSegments)
                  const source: ImageSource | null = top && {
                    kind: "reference",
                    accountId: context.userId,
                    folder: folderIdentity(top),
                    file: segs.slice(folder.baseSegments.length),
                    sha256: createHash("sha256").update(bytes).digest("hex")
                  }
                  return {
                    text: `Image: ${rel} (${IMAGE_MIME[ext]}, ${formatSize(info.size)})`,
                    images: [{ data: bytes.toString("base64"), mimeType: IMAGE_MIME[ext]! }],
                    ...(source ? { imageInfo: [{ source }] } : {}),
                    data,
                    dataOnly: true
                  }
                }
                return {
                  text: `Image: ${rel} (${IMAGE_MIME[ext]}, ${formatSize(info.size)}). This model does not accept images.`,
                  data,
                  dataOnly: true
                }
              }

              // PDF file (cached outline + per-page text via pdfjs-dist)
              if (ext === ".pdf") {
                const { bytes, info, truncated } = await readRegularFile(folder.filesRoot, segs, MAX_PDF_BYTES)
                if (truncated)
                  return {
                    text: `${rel} is ${formatSize(info.size)} (exceeds 64 MB PDF limit).`,
                    isError: true
                  }
                const pdf = await extractPdf(bytes, pdfCacheDir)
                if (args.outline) {
                  return {
                    text: formatPdfOutline(pdf, rel),
                    data: {
                      path: refPath(rel),
                      kind: "pdf",
                      pageCount: pdf.pageCount,
                      outline: pdf.outline.map(({ title, page, level }) => ({ title, page, level }))
                    },
                    ...(outlineCut(pdf) ? { truncated: true as const } : {}),
                    dataOnly: true
                  }
                }
                const spec = args.pages?.trim() || `1-${Math.min(5, pdf.pageCount)}`
                const parsed = parsePageSpec(spec, pdf.pageCount)
                if (!parsed.ok) return { text: parsed.error, isError: true }
                const body = formatPdfPages(pdf, parsed.pages)
                return {
                  text: `PDF: ${rel} (${pdf.pageCount} pages; showing ${spec})\n\n${body}`,
                  data: {
                    path: refPath(rel),
                    kind: "pdf",
                    pageCount: pdf.pageCount,
                    // Null: past the pages extracted, which is not the same as an empty page.
                    pages: parsed.pages.map((page) => ({ page, text: pdf.pages[page - 1] ?? null }))
                  },
                  ...(parsed.pages.some((page) => page > pdf.pages.length) ? { truncated: true as const } : {}),
                  dataOnly: true
                }
              }

              // Text / Markdown / JSON
              const { bytes, info, truncated } = await readRegularFile(folder.filesRoot, segs, MAX_TEXT_BYTES)
              if (!isLikelyText(bytes)) {
                return {
                  text: `${rel} is a binary file (${formatSize(info.size)}) and cannot be read as text.`,
                  isError: true
                }
              }
              const allLines = bytes.toString("utf8").split("\n")
              const start = Math.max(1, args.offset ?? 1)
              const limit = Math.min(1000, Math.max(1, args.limit ?? 300))
              if (start > allLines.length)
                return { text: `${rel} has ${allLines.length} lines; start at or before that.`, isError: true }
              const slice = allLines.slice(start - 1, start - 1 + limit)
              const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n")
              const more = start - 1 + slice.length < allLines.length
              return {
                text:
                  `File: ${rel} (lines ${start}–${start + slice.length - 1} of ${allLines.length}${truncated ? ", file clipped at 2 MB" : ""})\n\n` +
                  numbered +
                  (more ? `\n\n[More lines follow; call ref_read_file with offset=${start + slice.length}.]` : ""),
                data: {
                  path: refPath(rel),
                  kind: "text",
                  fromLine: start,
                  toLine: start + slice.length - 1,
                  totalLines: allLines.length,
                  nextOffset: more ? start + slice.length : null,
                  content: slice.join("\n")
                },
                ...(truncated ? { truncated: true as const } : {}),
                dataOnly: true
              }
            },
            catch: (error) =>
              error instanceof FilePathRefused
                ? error.message
                : error instanceof Error
                  ? error.message
                  : "Could not read that reference file."
          }).pipe(Effect.catch((msg) => Effect.succeed<ToolOutput>({ text: msg, isError: true })))
        })
      )
  }

  const refSearchFiles: RolloutTool<{ readonly query: string; readonly path?: string; readonly max_matches?: number }> =
    {
      source: import.meta.url,
      id: "ref_search_files",
      label: "Searched reference files",
      explanation: "Search text and PDFs in the attached read-only reference folder",
      effect: "read",
      [parallelRead]: true,
      offerFor: offerWhenAttached(() => refSearchFiles as RolloutTool<never>),
      description: "Search text/Markdown/JSON/PDF files in the reference folder for all words (case-insensitive).",
      parameters: Type.Object({
        query: Type.String({ description: "Words that must all appear." }),
        path: Type.Optional(Type.String({ description: "Relative subfolder." })),
        max_matches: Type.Optional(
          Type.Integer({ minimum: 1, maximum: MAX_SEARCH_MATCHES, description: "Max hits (default 20)." })
        )
      }),
      returns: "{matches:[{path, page?, line?, excerpt}]}",
      summarize: ({ query }) => `“${query}”`,
      execute: (context, args) =>
        safely(
          "ref_search_files",
          Effect.gen(function* () {
            const folder = yield* resolveStoryFolder(context)
            if (!folder.ok) return { text: folder.error, isError: true }
            const words = args.query
              .trim()
              .toLowerCase()
              .split(/\s+/)
              .filter((w) => w.length > 0)
            if (words.length === 0) return { text: "Give words to search for.", isError: true }
            const cap = Math.min(MAX_SEARCH_MATCHES, Math.max(1, args.max_matches ?? 20))
            return yield* Effect.tryPromise({
              try: async (): Promise<ToolOutput> => {
                const target = resolveRelative(folder.baseSegments, args.path)
                const items: Array<{ readonly rel: string; readonly kind: "file" | "folder"; readonly size: number }> =
                  []
                // Something wasn't searched, or matches were left out: true too when a cap was only
                // just reached, or a folder too deep to open is empty.
                const walked = await walkTree(folder.filesRoot, target, [], 5, MAX_SEARCH_FILES, items)
                let limited = walked.capped || walked.unopened
                const hits: Array<string> = []
                const found: Array<{ path: string; page?: number; line?: number; excerpt: string }> = []
                for (const item of items) {
                  if (hits.length >= cap) break
                  if (item.kind !== "file") continue
                  const ext = extname(item.rel).toLowerCase()
                  if (ext in IMAGE_MIME) continue
                  const segs = resolveRelative(target, item.rel)
                  if (ext === ".pdf") {
                    if (item.size > MAX_PDF_BYTES) {
                      limited = true
                      continue
                    }
                    try {
                      const { bytes, truncated } = await readRegularFile(folder.filesRoot, segs, MAX_PDF_BYTES)
                      if (truncated) {
                        limited = true
                        continue
                      }
                      const pdf = await extractPdf(bytes, pdfCacheDir)
                      if (pdf.pages.length < pdf.pageCount) limited = true
                      for (const hit of searchPdf(pdf, args.query, cap - hits.length)) {
                        hits.push(`${item.rel} (p. ${hit.page}): ${hit.excerpt}`)
                        found.push({ path: refPath(args.path, item.rel), page: hit.page, excerpt: hit.excerpt })
                        if (hits.length >= cap) break
                      }
                    } catch {
                      // Skip unreadable PDF rather than failing the whole search.
                      limited = true
                    }
                    continue
                  }
                  if (item.size > MAX_TEXT_BYTES) {
                    limited = true
                    continue
                  }
                  try {
                    const { bytes } = await readRegularFile(folder.filesRoot, segs, MAX_TEXT_BYTES)
                    if (!isLikelyText(bytes)) continue
                    const text = bytes.toString("utf8")
                    const lower = text.toLowerCase()
                    if (!words.every((w) => lower.includes(w))) continue
                    const lines = text.split("\n")
                    let fileHits = 0
                    for (let i = 0; i < lines.length && hits.length < cap && fileHits < 5; i++) {
                      const lineLower = lines[i]!.toLowerCase()
                      if (words.every((w) => lineLower.includes(w))) {
                        const excerpt = lines[i]!.trim().slice(0, 220)
                        hits.push(`${item.rel}:${i + 1}: ${excerpt}`)
                        found.push({ path: refPath(args.path, item.rel), line: i + 1, excerpt })
                        fileHits++
                        if (fileHits === 5) limited = true
                      }
                    }
                    if (fileHits === 0 && hits.length < cap) {
                      const first = lower.indexOf(words[0]!)
                      const snippet = text
                        .slice(Math.max(0, first - 80), first + 160)
                        .replace(/\s+/g, " ")
                        .trim()
                      hits.push(`${item.rel}: …${snippet}…`)
                      found.push({ path: refPath(args.path, item.rel), excerpt: `…${snippet}…` })
                    }
                  } catch {
                    // Skip unreadable file.
                    limited = true
                  }
                }
                const structured = {
                  data: { matches: found },
                  ...(limited || hits.length >= cap ? { truncated: true as const } : {})
                }
                if (hits.length === 0)
                  return { text: `No matches for “${args.query}” in reference files.`, ...structured }
                return {
                  text: `Matches for “${args.query}” (${hits.length}):\n${hits.join("\n")}`,
                  ...structured,
                  dataOnly: true
                }
              },
              catch: (error) => (error instanceof FilePathRefused ? error.message : "Could not search reference files.")
            }).pipe(Effect.catch((msg) => Effect.succeed<ToolOutput>({ text: msg, isError: true })))
          })
        )
    }

  const manifestFor = (userId: string, stored: { readonly path: string; readonly inode: number | null }) =>
    Effect.gen(function* () {
      const located = yield* deps.locateFolder(userId, stored)
      if (!located) return null
      const env = accountEnv({ filesDir: deps.filesDir, homesDir: deps.homesDir }, userId)
      const base = baseSegmentsOf(located)
      return yield* Effect.tryPromise(async () => {
        const items: Array<{ readonly rel: string; readonly kind: "file" | "folder"; readonly size: number }> = []
        const { capped } = await walkTree(env.filesRoot, base, [], 3, MAX_MANIFEST_ENTRIES, items)
        const treeLines = items.map((item) =>
          item.kind === "folder" ? `- ${item.rel}/` : `- ${item.rel} (${formatSize(item.size)})`
        )
        let indexExcerpt = ""
        for (const name of ["INDEX.md", "README.md", "index.md", "readme.md"]) {
          if (!items.some((i) => i.kind === "file" && i.rel === name)) continue
          try {
            const { bytes } = await readRegularFile(env.filesRoot, [...base, name], 8192)
            if (isLikelyText(bytes)) {
              const raw = bytes.toString("utf8").trim()
              if (raw) {
                indexExcerpt = `\n\n${name} excerpt:\n${raw.slice(0, 1400)}${raw.length > 1400 ? "\n…" : ""}`
                break
              }
            }
          } catch {
            // ignore
          }
        }
        const raw =
          `Attached read-only reference folder: ${located}\n` +
          `Use ref_list_files, ref_search_files, and ref_read_file to consult these files (for PDFs, use outline=true or pages='1-5').\n` +
          (treeLines.length > 0 ? treeLines.join("\n") : "(empty folder)") +
          (capped ? `\n… (showing first ${MAX_MANIFEST_ENTRIES} entries)` : "") +
          indexExcerpt
        return raw.length > MAX_MANIFEST_CHARS ? `${raw.slice(0, MAX_MANIFEST_CHARS)}\n…` : raw
      }).pipe(Effect.orElseSucceed(() => null))
    })

  return {
    tools: [refListFiles, refSearchFiles, refReadFile] as ReadonlyArray<RolloutTool<never>>,
    manifestFor
  }
}
