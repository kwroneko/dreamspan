import type { ExportFormatInfo } from "@dreamspan/shared/libraryImport.ts"
import * as StParsers from "./stParserRegistry.ts"
import type { StSettingsImport } from "@dreamspan/shared/modelSettings.ts"
// Main-thread access to the format workers (ARCHITECTURE.md §11.3). The pool is the
// database readers' (db/readerPool.ts): a worker is busy until it answers, a crashed one
// fails only the request it was running and is respawned, and requests beyond the pool's
// size queue in order.
import { Context, Effect, Layer, Schema } from "effect"
import type { Worker } from "node:worker_threads"
import { RpcClientError } from "effect/rpc"
import { bundleEntry, WorkerBundleDir, workerThreads } from "../db/Database.ts"
import * as ReaderPool from "../db/readerPool.ts"
import type { ImportReport } from "@dreamspan/shared/importReport.ts"
import type { EntityKind } from "@dreamspan/shared/library.ts"
import type { Placement } from "@dreamspan/shared/docs/note.ts"
import type { AuthorNoteLore } from "../formats/lorebook.ts"
import {
  type ExportInput,
  type ExportRefused,
  FormatOps,
  ownBuffer,
  type ParsedFile,
  type StChatPart,
  type StGroup,
  type StLoreMapping,
  type StLibraryFile,
  type StPersona,
  type StSettings
} from "./ops.ts"
import type { BoardImageFailed, BoardImageResult, CardFileChange, CardFileEdited, CardFileInfo } from "./ops.ts"
import type { ThumbnailFailed, ThumbnailResult } from "./ops.ts"
import type { BoardImageInput } from "./boardImage.ts"
import type { Board } from "@dreamspan/shared/board.ts"
import type { BoardQuery, BoardResult } from "@dreamspan/shared/boardEngine.ts"
import type { LocalEncoding } from "./tokenizer.ts"
import type { AvatarCrop } from "@dreamspan/shared/media.ts"
import type { MEDIA_WIDTHS } from "@dreamspan/shared/media.ts"

/**
 * The format worker failed while it had the file: it crashed, ran out of memory, ran past
 * its deadline, or couldn't start. Files the parsers can't read are reports, not this, so
 * the message doesn't blame the file.
 */
export class FormatWorkerFailed extends Schema.TaggedError<FormatWorkerFailed>()("FormatWorkerFailed", {}) {
  override get message() {
    return "The import failed on the server; try again."
  }
}

export class Formats extends Context.Service<
  Formats,
  {
    readonly validateImage: (bytes: Uint8Array) => Effect.Effect<boolean, FormatWorkerFailed>
    /** What a file is when it's a character card, else null (spec/WORKSHOP-CARDS.md §4.5). */
    readonly readCardFile: (bytes: Uint8Array) => Effect.Effect<CardFileInfo | null, FormatWorkerFailed>
    /** The card file with `changes` made in its own format, or why they can't be. */
    readonly editCardFile: (
      bytes: Uint8Array,
      changes: ReadonlyArray<typeof CardFileChange.Type>
    ) => Effect.Effect<CardFileEdited, FormatWorkerFailed>
    readonly listExports: Effect.Effect<ReadonlyArray<ExportFormatInfo>, FormatWorkerFailed>
    /** Each text's tokens in a local encoding, on the interactive lane with thumbnails (tokenizer.ts). */
    readonly countTokens: (
      encoding: LocalEncoding,
      texts: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlyArray<number>, FormatWorkerFailed>
    readonly previewStSettings: (
      text: string,
      surface: "model" | "connection"
    ) => Effect.Effect<StSettingsImport, FormatWorkerFailed>
    readonly thumbnail: (input: {
      readonly dataDir: string
      readonly path: string
      /** Zero renders a full-resolution Picture PNG; other widths make portrait thumbnails. */
      readonly width: 0 | (typeof MEDIA_WIDTHS)[number]
      /** A portrait's cutout (§14.5c): null for the default; absent, the whole image. */
      readonly crop?: AvatarCrop | null
    }) => Effect.Effect<ThumbnailResult, ThumbnailFailed | FormatWorkerFailed>
    /** Draws a story map as an image for a model, on the interactive lane with thumbnails. */
    readonly renderBoard: (
      input: BoardImageInput
    ) => Effect.Effect<BoardImageResult, BoardImageFailed | FormatWorkerFailed>
    /** Measures a story map, on the same lane; `problem`: what is wrong with the query. */
    readonly queryBoard: (
      board: Board,
      query: BoardQuery
    ) => Effect.Effect<BoardResult | { readonly problem: string }, FormatWorkerFailed>
    /**
     * Makes an image's thumbnails at every width ahead of its first view, on the format
     * workers (an import's lane), so the browser's requests find them on disk.
     */
    readonly prepareThumbnails: (input: {
      readonly dataDir: string
      readonly path: string
      /** The cutout the portrait shows: null for the default. */
      readonly crop: AvatarCrop | null
    }) => Effect.Effect<void, ThumbnailFailed | FormatWorkerFailed>
    /** Parses a file in a worker. A buffer of its own is transferred, and unusable here afterwards. */
    readonly parse: (bytes: Uint8Array, fileName: string) => Effect.Effect<ParsedFile, FormatWorkerFailed>
    /** Writes a document as a file in a worker. Files' buffers of their own are transferred. */
    readonly export: (input: ExportInput) => Effect.Effect<Uint8Array, ExportRefused | FormatWorkerFailed>
    /** The ST data folder's files (ARCHITECTURE.md §13), each in a worker like any upload. */
    readonly st: {
      readonly chatPart: (input: {
        readonly bytes: Uint8Array
        readonly first: boolean
        readonly firstIndex: number
        readonly carryAt: number | null
        readonly fallbackAt?: number
      }) => Effect.Effect<StChatPart, FormatWorkerFailed>
      readonly settings: (
        bytes: Uint8Array
      ) => Effect.Effect<{ readonly report: ImportReport; readonly settings: StSettings | null }, FormatWorkerFailed>
      readonly group: (
        bytes: Uint8Array,
        fileName: string
      ) => Effect.Effect<{ readonly report: ImportReport; readonly group: StGroup | null }, FormatWorkerFailed>
      readonly libraryFile: (
        bytes: Uint8Array,
        fileName: string,
        expect: EntityKind,
        textSwitches?: StSettings["textSwitches"],
        authorNoteLore?: AuthorNoteLore,
        loreMapping?: StLoreMapping
      ) => Effect.Effect<StLibraryFile, FormatWorkerFailed>
      readonly persona: (
        bytes: Uint8Array,
        fileName: string,
        persona: StPersona | null,
        authorNote?: Placement
      ) => Effect.Effect<ParsedFile, FormatWorkerFailed>
    }
  }
>()("rp/importer/Formats") {}

interface FormatsOptions {
  /** The worker entry point: from source, or the `npm run build` bundle. */
  readonly workers: "source" | "bundle"
  /** How many files are parsed or written at once. */
  readonly size: number
  /**
   * How many thumbnails are made at once, in workers of their own: a thumbnail the browser
   * waits for never queues behind an import's files. 1 by default.
   */
  readonly thumbnailSize?: number
  readonly bundleDir?: string
  /** A test's own worker script. */
  readonly entry?: URL
  /** How long a parse or an export may run before its worker is stopped; 30 s by default. */
  readonly jobDeadlineMs?: number
  /** Spawn worker threads on first request instead of eagerly on startup. */
  readonly lazy?: boolean
}

/**
 * A worker's heap limit. The worst file within the caps took 80 MB (ARCHITECTURE.md §8),
 * and a worker from source needs about 85 MB for its modules. Past this, the worker dies
 * and its request fails, instead of the whole server running out of memory.
 */
const MAX_HEAP_MB = 512

/**
 * The worst file within the caps parses in about a second, unloaded (ARCHITECTURE.md §8);
 * a job past this is a parser that will never return.
 */
const JOB_DEADLINE_MS = 30_000

const failed = (error: unknown) =>
  Effect.logError("a format worker failed", error).pipe(Effect.andThen(Effect.fail(new FormatWorkerFailed())))

/** A crash reaches its request as an RpcClientError, a failed send as a defect. */
const workerFailures = <A, E>(effect: Effect.Effect<A, E | RpcClientError.RpcClientError>) =>
  Effect.catchIf(
    effect,
    (error): error is RpcClientError.RpcClientError => error instanceof RpcClientError.RpcClientError,
    failed
  ).pipe(Effect.catchDefect(failed))

/**
 * The interactive lane: the same worker code in a pool of its own (FormatsOptions.thumbnailSize),
 * for what the browser or a reply waits for: thumbnails, map previews, map queries and token counts (one worker, so an encoding's
 * ranks are in memory once).
 */
class ThumbnailLane extends Context.Service<
  ThumbnailLane,
  {
    readonly thumbnail: Formats["Service"]["thumbnail"]
    readonly countTokens: Formats["Service"]["countTokens"]
    readonly renderBoard: Formats["Service"]["renderBoard"]
    readonly queryBoard: Formats["Service"]["queryBoard"]
  }
>()("rp/importer/ThumbnailLane") {}

export const layer = (options: FormatsOptions) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parsers = yield* StParsers.StParserRegistry
      const parser = (id: Parameters<typeof parsers.get>[0]) => parsers.get(id) ?? null
      const bundleDir = options.workers === "bundle" ? (options.bundleDir ?? (yield* WorkerBundleDir)) : undefined
      const entry =
        options.entry ??
        (bundleDir === undefined ? new URL("./worker.ts", import.meta.url) : yield* bundleEntry(bundleDir, "formats"))
      /** A pool of format workers; a job past the deadline has its worker stopped. */
      const pool = (size: number, name: string) => {
        // The newest thread of each worker id, so a job past its deadline can be stopped.
        const threads = new Map<number, Worker>()
        return <A, E, R>(service: Layer.Layer<A, E, R>) =>
          service.pipe(
            Layer.provide(
              ReaderPool.layer(size, {
                name,
                ...(options.lazy !== undefined ? { lazy: options.lazy } : {}),
                // No retryCrashed: a file that stopped one worker would stop the next, and its
                // bytes went with the first.
                jobDeadline: {
                  ms: options.jobDeadlineMs ?? JOB_DEADLINE_MS,
                  terminate: (id) => void threads.get(id)?.terminate()
                }
              })
            ),
            Layer.provide(
              workerThreads(
                entry,
                {},
                bundleDir,
                { maxOldGenerationSizeMb: MAX_HEAP_MB },
                (id, thread) => threads.set(id, thread),
                options.lazy === true && options.entry === undefined
              )
            )
          )
      }
      const thumbnails = Layer.effect(
        ThumbnailLane,
        Effect.map(ReaderPool.client(FormatOps), (client) =>
          ThumbnailLane.of({
            thumbnail: (input) => workerFailures(client.Thumbnail(input)),
            countTokens: (encoding, texts) => workerFailures(client.CountTokens({ encoding, texts })),
            renderBoard: (input) => workerFailures(client.RenderBoard(input)),
            queryBoard: (board, query) =>
              workerFailures(client.QueryBoard({ board: JSON.stringify(board), query: JSON.stringify(query) })).pipe(
                Effect.map((answer) => ("result" in answer ? (JSON.parse(answer.result) as BoardResult) : answer))
              )
          })
        )
      ).pipe(pool(options.thumbnailSize ?? 1, "thumbnail worker"))
      return Layer.effect(
        Formats,
        Effect.gen(function* () {
          const client = yield* ReaderPool.client(FormatOps)
          const lane = yield* ThumbnailLane
          return Formats.of({
            validateImage: (bytes) => workerFailures(client.ValidateImage({ bytes: new Uint8Array(bytes) })),
            readCardFile: (bytes) => workerFailures(client.ReadCardFile({ bytes: new Uint8Array(bytes) })),
            editCardFile: (bytes, changes) =>
              workerFailures(client.EditCardFile({ bytes: new Uint8Array(bytes), changes })),
            listExports: workerFailures(client.ListExportFormats()),
            previewStSettings: (text, surface) => workerFailures(client.PreviewStSettings({ text, surface })),
            thumbnail: lane.thumbnail,
            countTokens: lane.countTokens,
            renderBoard: lane.renderBoard,
            queryBoard: lane.queryBoard,
            prepareThumbnails: (input) => workerFailures(client.PrepareThumbnails(input)),
            parse: (bytes, fileName) => workerFailures(client.Parse({ bytes: ownBuffer(bytes), fileName })),
            export: (input) =>
              workerFailures(
                client.Export({
                  ...input,
                  avatar: input.avatar && { ...input.avatar, bytes: ownBuffer(input.avatar.bytes) },
                  assets: input.assets.map((asset) => ({ ...asset, bytes: ownBuffer(asset.bytes) }))
                })
              ),
            st: {
              chatPart: (input) =>
                Effect.suspend(() =>
                  workerFailures(
                    client.ParseStChatPart({ ...input, bytes: ownBuffer(input.bytes), parser: parser("chat-part") })
                  )
                ),
              settings: (bytes) =>
                Effect.suspend(() =>
                  workerFailures(client.ParseStSettings({ bytes: ownBuffer(bytes), parser: parser("settings") }))
                ),
              group: (bytes, fileName) =>
                Effect.suspend(() =>
                  workerFailures(client.ParseStGroup({ bytes: ownBuffer(bytes), fileName, parser: parser("group") }))
                ),
              libraryFile: (bytes, fileName, expect, textSwitches, authorNoteLore, loreMapping) =>
                Effect.suspend(() =>
                  workerFailures(
                    client.ParseStLibraryFile({
                      bytes: ownBuffer(bytes),
                      fileName,
                      expect,
                      ...(loreMapping ? { loreMapping } : {}),
                      ...(textSwitches ? { textSwitches } : {}),
                      ...(authorNoteLore ? { authorNoteLore } : {}),
                      parser: parser("library-file")
                    })
                  )
                ),
              persona: (bytes, fileName, persona, authorNote) =>
                Effect.suspend(() =>
                  workerFailures(
                    client.BuildStPersona({
                      bytes: ownBuffer(bytes),
                      fileName,
                      persona,
                      parser: parser("persona"),
                      ...(authorNote ? { authorNote } : {})
                    })
                  )
                )
            }
          })
        })
      ).pipe(pool(options.size, "format worker"), Layer.provide(thumbnails))
    })
  ).pipe(Layer.provideMerge(StParsers.layer))
