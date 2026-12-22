// Shared RolloutMediaHost factory (spec/IMAGE-MODELS-AND-SIDECAR.md §3):
// lets any story agent turn (single, Prep, Write, Post, or Sidecar) persist generated/MCP images
// into `media_assets` + `rollout_media` and read owned/rollout/background images cleanly.
import { createHash } from "node:crypto"
import type { ChatId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { Effect } from "effect"
import type { Reader, Writer } from "../db/Database.ts"
import type { ImageGenerationMeta } from "../db/ops.ts"
import { boardMediaIds } from "@dreamspan/shared/boardEngine.ts"
import type { Formats } from "../importer/Formats.ts"
import { describeImage } from "../importer/images.ts"
import { discardMedia, readMedia, storeMedia } from "../importer/mediaFiles.ts"
import type { MediaHolds } from "../importer/MediaHolds.ts"
import { SUPPORTED_IMAGE_MIMES } from "../providers/imageGen.ts"
import type { Providers } from "../providers/Providers.ts"
import type { RolloutEffectRecord } from "@dreamspan/shared/workshopApi.ts"
import type { BoundImageModel, ToolContext } from "./tools.ts"

const MAX_SAVE_IMAGE_BYTES = 32 * 1024 * 1024
const DEFAULT_READ_MEDIA_MAX_BYTES = 10 * 1024 * 1024

export const makeRolloutMediaHost = (input: {
  readonly dataDir: string
  readonly userId: UserId
  readonly chatId: ChatId
  readonly versionId: VersionId
  readonly rolloutId: string
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  readonly providers?: Providers["Service"]
  readonly holds?: MediaHolds["Service"]
  readonly formats?: Formats["Service"]
  readonly auto?: string | null
  readonly defaultImageModel?: { readonly connection: ConnectionId; readonly model: ModelId } | null
  /** Bound image models from a workflow stage's tool slots (strictly confines `generate_image` when defined; empty array denies generation). */
  readonly availableImageModels?: ReadonlyArray<BoundImageModel>
  /** Optional workshop file-save hook: mirrors generated images to `/files/generated/...` when Files is allowed. */
  readonly saveWorkshopFile?: (input: {
    readonly bytes: Uint8Array
    readonly mime: string
    readonly mediaId: string
    readonly hint?: string
    readonly toolCallId?: string
    readonly workspaceRoot?: string
  }) => Effect.Effect<{ readonly path: string; readonly effects: ReadonlyArray<RolloutEffectRecord> } | null>
}): NonNullable<ToolContext["media"]> => {
  /** Writes the bytes and the hold of `rolloutId` on them. */
  const persistImage = (
    rolloutId: string,
    bytes: Uint8Array,
    extra: { readonly generation?: ImageGenerationMeta; readonly replayOnly?: true }
  ) =>
    Effect.gen(function* () {
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_SAVE_IMAGE_BYTES) {
        return yield* Effect.fail(new Error("Image bytes are empty or exceed the 32 MiB limit."))
      }
      const info = describeImage(bytes)
      if (!SUPPORTED_IMAGE_MIMES.has(info.mime)) {
        return yield* Effect.fail(
          new Error(`Unsupported image format (${info.mime}); only PNG, JPEG, GIF, and WebP images are supported.`)
        )
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex")
      const persist = Effect.gen(function* () {
        yield* storeMedia(input.dataDir, sha256, bytes).pipe(Effect.mapError((e) => new Error(String(e))))
        return yield* input.writer
          .RecordRolloutMedia({
            userId: input.userId,
            rolloutId,
            sha256,
            mime: info.mime,
            byteSize: bytes.byteLength,
            width: info.width,
            height: info.height,
            ...extra
          })
          .pipe(
            Effect.tapError(() =>
              discardMedia(
                input.dataDir,
                sha256,
                input.reader
                  .IsMediaRecorded({ sha256 })
                  .pipe(Effect.map((recorded) => recorded || (input.holds?.pending.has(sha256) ?? false)))
              ).pipe(Effect.ignore)
            ),
            Effect.mapError((e) => new Error(String(e)))
          )
      })
      const { mediaId } = input.holds ? yield* input.holds.holding([sha256], persist) : yield* persist
      return { mediaId, info }
    })
  /** The bytes of a stored image, null where its file is gone. */
  const readImage = (
    mediaId: string,
    file: { readonly path: string; readonly mime: string; readonly byteSize: number },
    maxBytes: number
  ) =>
    Effect.gen(function* () {
      if (!SUPPORTED_IMAGE_MIMES.has(file.mime)) {
        return yield* Effect.fail(
          new Error(`Media "${mediaId}" is ${file.mime}, not a supported inline image (PNG, JPEG, GIF, or WebP).`)
        )
      }
      if (file.byteSize > maxBytes) {
        return yield* Effect.fail(
          new Error(
            `Image "${mediaId}" is too large (${Math.round(file.byteSize / 1024)} KB; limit ${Math.round(maxBytes / (1024 * 1024))} MB).`
          )
        )
      }
      const bytes = yield* readMedia(input.dataDir, file.path).pipe(
        Effect.mapError(() => new Error(`Could not read stored bytes for image "${mediaId}".`))
      )
      return bytes ? { bytes, mime: file.mime } : null
    })
  return {
    dataDir: input.dataDir,
    defaultImageModel: input.defaultImageModel ?? null,
    ...(input.availableImageModels !== undefined ? { availableImageModels: input.availableImageModels } : {}),
    ...(input.providers
      ? {
          generateImage: ({ connectionId, modelId, request }) =>
            input.providers!.generateImage({
              userId: input.userId,
              connectionId,
              modelId,
              input: request,
              attribution: {
                chatId: input.chatId,
                rolloutId: input.rolloutId,
                versionId: input.versionId,
                ...(input.auto !== undefined ? { auto: input.auto } : {})
              }
            })
        }
      : {}),
    saveRolloutImage: (bytes, _fallbackMime, generation, opts) =>
      Effect.gen(function* () {
        const { mediaId, info } = yield* persistImage(input.rolloutId, bytes, generation ? { generation } : {})
        const fileSaved = input.saveWorkshopFile
          ? yield* input
              .saveWorkshopFile({
                bytes,
                mime: info.mime,
                mediaId,
                ...(opts?.hint ? { hint: opts.hint } : {}),
                ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
                ...(opts?.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {})
              })
              .pipe(Effect.orElseSucceed(() => null))
          : null
        return {
          mediaId,
          mime: info.mime,
          width: info.width,
          height: info.height,
          ...(fileSaved ? { filePath: fileSaved.path, fileEffects: fileSaved.effects } : {})
        }
      }),
    readOwnedMedia: (mediaId, opts) =>
      Effect.gen(function* () {
        const file = yield* input.reader
          .GetMediaFile({ userId: input.userId, mediaId, includeRollout: true, includeStaged: true })
          .pipe(Effect.mapError(() => new Error(`Image "${mediaId}" was not found or is not accessible.`)))
        const image = yield* readImage(mediaId, file, opts?.maxBytes ?? DEFAULT_READ_MEDIA_MAX_BYTES)
        return image ?? (yield* Effect.fail(new Error(`Stored file for image "${mediaId}" is missing.`)))
      }),
    ...(input.formats
      ? {
          boards: {
            query: input.formats.queryBoard,
            render: (board, { size, grid }) =>
              Effect.gen(function* () {
                const pictures: Array<{ mediaId: string; path: string }> = []
                const missing: Array<string> = []
                for (const mediaId of boardMediaIds(board)) {
                  const file = yield* input.reader
                    .GetMediaFile({ userId: input.userId, mediaId, includeRollout: true, includeStaged: true })
                    .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
                  if (file && SUPPORTED_IMAGE_MIMES.has(file.mime) && file.byteSize <= DEFAULT_READ_MEDIA_MAX_BYTES)
                    pictures.push({ mediaId, path: file.path })
                  else missing.push(mediaId)
                }
                const image = yield* input.formats!.renderBoard({
                  dataDir: input.dataDir,
                  board: JSON.stringify(board),
                  size,
                  grid,
                  pictures
                })
                return { ...image, missing: [...missing, ...image.missing] }
              }).pipe(Effect.mapError((cause) => new Error("The map couldn't be drawn.", { cause })))
          }
        }
      : {}),
    scriptImages: {
      keep: (rolloutId, bytes) =>
        Effect.map(persistImage(rolloutId, bytes, { replayOnly: true }), ({ mediaId }) => mediaId),
      read: (script, mediaId, maxBytes) =>
        input.reader
          .GetMediaFile({ userId: input.userId, mediaId, includeRollout: true, includeStaged: true, script })
          .pipe(
            Effect.catchTag("NotFound", () => Effect.succeed(null)),
            Effect.mapError((error) => new Error(`Image "${mediaId}" could not be looked up.`, { cause: error })),
            Effect.flatMap((file) => (file === null ? Effect.succeed(null) : readImage(mediaId, file, maxBytes)))
          )
    }
  }
}
