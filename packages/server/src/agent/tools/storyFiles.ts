// Strictly read-only reference folder tools for story chats (spec/AGENTIC-RP.md §5.2).
// Scoped to the branch's attached `story.reference_folder` inside the user's `/files` tree,
// walking exclusively through `safePath.ts` (O_NOFOLLOW, no links, no writes, 100% swipe/branch-safe).
import { extname, join } from "node:path"
import { Type } from "@earendil-works/pi-ai"
import { FILES_TOP } from "@dreamspan/shared/files.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { accountEnv } from "../../files/environment.ts"
import { extractPdf, formatPdfOutline, formatPdfPages, parsePageSpec, searchPdf } from "../../files/pdfReader.ts"
import { FilePathRefused, listFolder, readRegularFile, segmentsOf } from "../../files/safePath.ts"
import type { RolloutTool, ToolContext, ToolOutput } from "../tools.ts"
import { safely } from "./history.ts"

const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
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

const isLikelyText = (bytes: Buffer): boolean => {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return false
  }
  return true
}

const walkTree = async (
  filesRoot: string,
  baseSegments: ReadonlyArray<string>,
  prefixSegments: ReadonlyArray<string>,
  maxDepth: number,
  maxEntries: number,
  out: Array<{ readonly rel: string; readonly kind: "file" | "folder"; readonly size: number }>
): Promise<boolean> => {
  let truncated = false
  const listed = await listFolder(filesRoot, [...baseSegments, ...prefixSegments], maxEntries - out.length + 1)
  if (listed.more) truncated = true
  for (const entry of listed.entries) {
    if (out.length >= maxEntries) return true
    if (entry.kind === "link" || entry.kind === "other") continue
    if (entry.kind === "folder" && SKIP_DIRS.has(entry.name)) continue
    const rel = [...prefixSegments, entry.name].join("/")
    out.push({ rel, kind: entry.kind, size: entry.size })
    if (entry.kind === "folder" && prefixSegments.length + 1 < maxDepth) {
      const subTruncated = await walkTree(
        filesRoot,
        baseSegments,
        [...prefixSegments, entry.name],
        maxDepth,
        maxEntries,
        out
      )
      if (subTruncated) truncated = true
    }
  }
  return truncated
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
}): StoryFilesHost => {
  const pdfCacheDir = join(deps.dataDir, "pdf-cache")

  const resolveStoryFolder = (context: ToolContext) =>
    Effect.gen(function* () {
      const events = yield* context.reader.StateEventsAt({
        userId: context.userId,
        chatId: context.chatId,
        forkId: context.forkId,
        slotId: context.slotId
      })
      const stored = foldState(events).storyReferenceFolder
      if (!stored) return { ok: false as const, error: "No reference folder is attached to this chat." }
      const located = yield* deps.locateFolder(context.userId, stored)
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

  const refListFiles: RolloutTool<{ readonly path?: string; readonly depth?: number }> = {
    source: import.meta.url,
    id: "ref_list_files",
    label: "Listed reference files",
    explanation: "List files in the attached read-only reference folder",
    effect: "read",
    replyTool: false,
    description:
      "Lists files and subfolders inside this chat's attached read-only reference folder (relative paths). Use this to find chapters, Markdown docs, PDFs, or maps before reading them with ref_read_file.",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Optional subfolder path relative to the reference folder." })),
      depth: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 5, description: "How many folder levels deep (default 3)." })
      )
    }),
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
              const truncated = await walkTree(
                folder.filesRoot,
                target,
                [],
                Math.min(5, Math.max(1, args.depth ?? 3)),
                MAX_LIST_ENTRIES,
                items
              )
              if (items.length === 0) return { text: `No files found in ${args.path || folder.displayPath}.` }
              const lines = items.map((item) =>
                item.kind === "folder" ? `${item.rel}/` : `${item.rel} (${formatSize(item.size)})`
              )
              return {
                text:
                  `Reference folder: ${folder.displayPath}${args.path ? `/${args.path.replace(/^\/+/, "")}` : ""}\n` +
                  lines.join("\n") +
                  (truncated
                    ? `\n[List capped at ${MAX_LIST_ENTRIES} entries; pass a subfolder path to see more.]`
                    : ""),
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
    replyTool: false,
    description:
      "Reads a file inside this chat's attached read-only reference folder. For Markdown/text files, returns numbered lines (use offset/limit). For PDFs, pass outline=true to get the Table of Contents and page count, or pages='1-5' (up to 15 pages) to read specific pages. For images (maps/art), returns the image directly when your model supports vision. Pass this call's call_id to pin_context if you want to keep the excerpt across turns.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to the reference folder." }),
      offset: Type.Optional(
        Type.Integer({ minimum: 1, description: "Text files: 1-based starting line (default 1)." })
      ),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 1000, description: "Text files: max lines (default 300)." })
      ),
      pages: Type.Optional(
        Type.String({ description: "PDFs only: page or range like '5' or '12-16' (default '1-5')." })
      ),
      outline: Type.Optional(
        Type.Boolean({ description: "PDFs only: return the Table of Contents / outline and page count." })
      )
    }),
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
                const { bytes, info, truncated } = await readRegularFile(folder.filesRoot, segs, MAX_IMAGE_BYTES)
                if (truncated)
                  return {
                    text: `${rel} is an image (${formatSize(info.size)}), larger than the 5 MB tool limit.`,
                    isError: true
                  }
                if (context.vision) {
                  return {
                    text: `Image: ${rel} (${IMAGE_MIME[ext]}, ${formatSize(info.size)})`,
                    images: [{ data: bytes.toString("base64"), mimeType: IMAGE_MIME[ext]! }],
                    dataOnly: true
                  }
                }
                return {
                  text: `Image: ${rel} (${IMAGE_MIME[ext]}, ${formatSize(info.size)}). This model does not accept images.`,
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
                  return { text: formatPdfOutline(pdf, rel), dataOnly: true }
                }
                const spec = args.pages?.trim() || `1-${Math.min(5, pdf.pageCount)}`
                const parsed = parsePageSpec(spec, pdf.pageCount)
                if (!parsed.ok) return { text: parsed.error, isError: true }
                const body = formatPdfPages(pdf, parsed.pages)
                return {
                  text: `PDF: ${rel} (${pdf.pageCount} pages; showing ${spec})\n\n${body}`,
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
      replyTool: false,
      description:
        "Searches text, Markdown, JSON, and PDF files inside this chat's attached read-only reference folder for all query words (case-insensitive), returning matching file paths, line or page numbers, and short excerpts.",
      parameters: Type.Object({
        query: Type.String({ description: "Words to search for (all words must appear on the line or PDF page)." }),
        path: Type.Optional(Type.String({ description: "Optional subfolder relative to the reference folder." })),
        max_matches: Type.Optional(
          Type.Integer({ minimum: 1, maximum: MAX_SEARCH_MATCHES, description: "Max hits (default 20)." })
        )
      }),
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
                await walkTree(folder.filesRoot, target, [], 5, MAX_SEARCH_FILES, items)
                const hits: Array<string> = []
                for (const item of items) {
                  if (hits.length >= cap) break
                  if (item.kind !== "file") continue
                  const ext = extname(item.rel).toLowerCase()
                  if (ext in IMAGE_MIME) continue
                  const segs = resolveRelative(target, item.rel)
                  if (ext === ".pdf") {
                    if (item.size > MAX_PDF_BYTES) continue
                    try {
                      const { bytes, truncated } = await readRegularFile(folder.filesRoot, segs, MAX_PDF_BYTES)
                      if (truncated) continue
                      const pdf = await extractPdf(bytes, pdfCacheDir)
                      for (const hit of searchPdf(pdf, args.query, cap - hits.length)) {
                        hits.push(`${item.rel} (p. ${hit.page}): ${hit.excerpt}`)
                        if (hits.length >= cap) break
                      }
                    } catch {
                      // Skip unreadable PDF rather than failing the whole search.
                    }
                    continue
                  }
                  if (item.size > MAX_TEXT_BYTES) continue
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
                        hits.push(`${item.rel}:${i + 1}: ${lines[i]!.trim().slice(0, 220)}`)
                        fileHits++
                      }
                    }
                    if (fileHits === 0 && hits.length < cap) {
                      const first = lower.indexOf(words[0]!)
                      const snippet = text
                        .slice(Math.max(0, first - 80), first + 160)
                        .replace(/\s+/g, " ")
                        .trim()
                      hits.push(`${item.rel}: …${snippet}…`)
                    }
                  } catch {
                    // Skip unreadable file.
                  }
                }
                if (hits.length === 0) return { text: `No matches for “${args.query}” in reference files.` }
                return {
                  text: `Matches for “${args.query}” (${hits.length}):\n${hits.join("\n")}`,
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
        const truncated = await walkTree(env.filesRoot, base, [], 3, MAX_MANIFEST_ENTRIES, items)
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
          (truncated ? `\n… (showing first ${MAX_MANIFEST_ENTRIES} entries)` : "") +
          indexExcerpt
        return raw.length > MAX_MANIFEST_CHARS ? `${raw.slice(0, MAX_MANIFEST_CHARS)}\n…` : raw
      }).pipe(Effect.orElseSucceed(() => null))
    })

  return {
    tools: [refListFiles, refSearchFiles, refReadFile] as ReadonlyArray<RolloutTool<never>>,
    manifestFor
  }
}
