// Shared RolloutMediaHost factory (spec/IMAGE-MODELS-AND-SIDECAR.md §3):
// lets any story agent turn (single, Prep, Write, Post, or Sidecar) persist generated/MCP images
// into `media_assets` + `rollout_media` and read owned/rollout/background images cleanly.
import { createHash } from "node:crypto"
import type { ChatId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { Effect } from "effect"
import type { Reader, Writer } from "../db/Database.ts"
import { describeImage } from "../importer/images.ts"
import { readMedia, storeMedia } from "../importer/mediaFiles.ts"
import type { Providers } from "../providers/Providers.ts"
import type { ToolContext } from "./tools.ts"

export const makeRolloutMediaHost = (input: {
  readonly dataDir: string
  readonly userId: UserId
  readonly chatId: ChatId
  readonly versionId: VersionId
  readonly rolloutId: string
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  readonly providers?: Providers["Service"]
  readonly defaultImageModel?: { readonly connection: ConnectionId; readonly model: ModelId } | null
}): NonNullable<ToolContext["media"]> => ({
  dataDir: input.dataDir,
  defaultImageModel: input.defaultImageModel ?? null,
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
              versionId: input.versionId
            }
          })
      }
    : {}),
  saveRolloutImage: (bytes, fallbackMime = "image/png") =>
    Effect.gen(function* () {
      const info = describeImage(bytes)
      const mime = info?.mime ?? fallbackMime
      const sha256 = createHash("sha256").update(bytes).digest("hex")
      yield* storeMedia(input.dataDir, sha256, bytes).pipe(Effect.mapError((e) => new Error(String(e))))
      const recorded = yield* input.writer
        .RecordRolloutMedia({
          userId: input.userId,
          rolloutId: input.rolloutId,
          sha256,
          mime,
          byteSize: bytes.byteLength,
          width: info?.width ?? null,
          height: info?.height ?? null
        })
        .pipe(Effect.mapError((e) => new Error(String(e))))
      return {
        mediaId: recorded.mediaId,
        mime,
        width: info?.width ?? null,
        height: info?.height ?? null
      }
    }),
  readOwnedMedia: (mediaId) =>
    Effect.gen(function* () {
      const file = yield* input.reader
        .GetMediaFile({ userId: input.userId, mediaId, includeRollout: true, includeStaged: true })
        .pipe(Effect.mapError(() => new Error(`Image "${mediaId}" was not found or is not accessible.`)))
      const bytes = yield* readMedia(input.dataDir, file.path).pipe(
        Effect.mapError(() => new Error(`Could not read stored bytes for image "${mediaId}".`))
      )
      if (!bytes) return yield* Effect.fail(new Error(`Stored file for image "${mediaId}" is missing.`))
      return { bytes, mime: file.mime }
    })
})
