// A script's recorded result, given again (spec/JAVASCRIPT.md §§4, 7): its exact text, and the images
// it chose where they may still be seen. `recoverScriptResult` is the one way to do that, for
// `run_js` called again (runTool.ts) and for a receipt answered without running the tool:
//
//   const output = yield* recoverScriptResult({ reader, media, userId, rolloutId, scope, outerCallId,
//     recorded: receipt, vision, allowed, resolve, context })
//   content = [{ type: "text", text: toolData(output.text, output.frame) }, ...output.images]
//
// What was chosen is read from the journal by the outer call alone. No media id, handle or text from a
// model, a script or a tool is ever taken for a choice. `keepScriptImages` is the other half: what
// the host records with a new result.
import type { UserId } from "@dreamspan/shared/domain.ts"
import { SCRIPT_LIMITS, type ScriptResult } from "@dreamspan/shared/scriptJournal.ts"
import { Effect, Option, Schema } from "effect"
import { createHash } from "node:crypto"
import type { Reader } from "../../db/Database.ts"
import { ImageSource } from "../../db/imageSource.ts"
import { toolData, toolDataParts } from "../toolData.ts"
import { failureKind } from "../toolExecutor.ts"
import {
  imageSourceCheck,
  type ImageSourceContext,
  type RolloutTool,
  type ToolContext,
  type ToolImageInfo,
  type ToolOutput
} from "../tools.ts"
import type { HostImage } from "./results.ts"

/** The images one result shows together. */
export const SHOWN_IMAGE_BYTES = 20 * 2 ** 20

type Media = ToolContext["media"]

/** What decides whether an image may still be seen: where it is saved, and the tool that gave it. */
export type ScriptImageAccess = Omit<HostImage, "data" | "source"> & { readonly tool: string }

const sourceOf = Schema.decodeUnknownOption(ImageSource)

/**
 * Whether the file an image was read from is still the same and still open to this run, by the tool
 * that read it (`imageSourceCheck`). True for an image of a tool that reads none. False for a file
 * tool's image that doesn't say where it came from, a source this app can't read, and one whose tool
 * was replaced by another that can't answer for it. Fails where the tool can't tell.
 */
export const imageSourceStands = (
  tool: RolloutTool<never> | undefined,
  context: ImageSourceContext,
  source: unknown
): Effect.Effect<boolean, unknown> => {
  if (tool === undefined) return Effect.succeed(false)
  const check = tool[imageSourceCheck]
  if (source === undefined || source === null) return Effect.succeed(check === undefined)
  const known = sourceOf(source)
  return check === undefined || Option.isNone(known) ? Effect.succeed(false) : check(context, known.value)
}

/** One chosen image as it is recorded, by the call that gave it. */
export interface KeptScriptImage {
  readonly callId: string
  /** Null where it couldn't be saved. */
  readonly mediaId: string | null
  /** Of the bytes that were shown: storage keeps `mediaId` only if it names exactly these. */
  readonly sha256: string
  /** The file its tool read it from, for `imageSourceStands`. */
  readonly source?: ImageSource
}

/**
 * What to record of the images a new result shows, in their order. One a tool gave without saving it
 * is saved here for this result alone (`ScriptImageStore`): shared with equal bytes, removed as the
 * images of `rolloutId` are, and out of every list and tool's reach. A script of the game master's
 * can show it a map from a file without handing that map to the stages after it. One that can't be
 * saved doesn't cost the script its result.
 */
export const keepScriptImages = (
  media: Media,
  rolloutId: string,
  chosen: ReadonlyArray<{ readonly image: HostImage; readonly callId: string }>
): Effect.Effect<ReadonlyArray<KeptScriptImage>> =>
  Effect.forEach(chosen, ({ image, callId }) =>
    Effect.gen(function* () {
      const bytes = Buffer.from(image.data, "base64")
      const from = {
        callId,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        ...(image.source === undefined ? {} : { source: image.source })
      }
      if (image.mediaId !== undefined) return { ...from, mediaId: image.mediaId }
      const mediaId = media
        ? yield* media.scriptImages
            .keep(rolloutId, bytes)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.as(Effect.logWarning(`run_js: a chosen image couldn't be saved (${failureKind(cause)})`), null)
              )
            )
        : null
      return { ...from, mediaId }
    })
  )

/**
 * Every recorded result is a frame and one quoted body, so the executor's quoting gives the same bytes
 * and the run pages it as it does a new one. Text in any other form isn't ours, so all of it is quoted.
 */
const recordedText = (text: string): { readonly text: string; readonly frame: string } => {
  const { text: body, frame = "" } = toolDataParts(text)
  return toolData(body, frame) === text ? { text: body, frame } : { text, frame: "" }
}

const listed = (numbers: ReadonlyArray<number>) =>
  numbers.length < 2 ? numbers.join("") : `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`

/** Why an image isn't shown, in the app's own words, for one image and for more. */
const REASONS = {
  blind: ["this model does not accept images", "this model does not accept images"],
  gone: ["it is no longer available", "they are no longer available"],
  unread: ["it couldn't be loaded", "they couldn't be loaded"]
} as const
type Reason = keyof typeof REASONS

/** Which of the images aren't there, by their place in the result, and why: a sentence per reason. */
const missingNote = (missing: ReadonlyMap<number, Reason>, total: number) => {
  const sentences: Array<string> = []
  for (const reason of new Set(missing.values())) {
    const numbers = [...missing].flatMap(([number, why]) => (why === reason ? [number] : []))
    const one = numbers.length === 1
    const which =
      numbers.length === total
        ? one
          ? "The image this script chose isn't shown now"
          : `The ${total} images this script chose aren't shown now`
        : `Of the ${total} images this script chose, ${one ? "image" : "images"} ${listed(numbers)} ${one ? "isn't" : "aren't"} shown now`
    sentences.push(`${which}: ${REASONS[reason][one ? 0 : 1]}.`)
  }
  return sentences.length === 0 ? undefined : sentences.join(" ")
}

/**
 * The recorded result of an outer call, unquoted, with its notice as the `frame`. Its text is exactly
 * the recorded one, unless an image it chose can't be shown now: then the frame also says which and
 * why. Never fails, and never keeps the result back for an image.
 */
export const recoverScriptResult = (input: {
  readonly reader: Pick<Reader["Service"], "ScriptImages">
  /**
   * The run's own (`ToolContext.media`): an image is read under the same rules as by `inspect_image`,
   * besides those kept for this very result.
   */
  readonly media: Media
  readonly userId: UserId
  readonly rolloutId: string
  /** The journal's: the workflow stage where several share the rollout, else null. `reader` adds none. */
  readonly scope: string | null
  /** The `run_js` call's own id, without the scope. */
  readonly outerCallId: string
  /** What the journal or the receipt has. */
  readonly recorded: ScriptResult
  /** The model given the result now accepts images. */
  readonly vision: boolean
  /**
   * Whether an image of this tool may be seen here now: its tool, server or permission may be gone.
   * Where it fails, nobody knows: the image is left out as one that couldn't be loaded.
   */
  readonly allowed: (image: ScriptImageAccess) => Effect.Effect<boolean, unknown>
  /**
   * The tool a name runs here now, and where the run stands: they check the file an image came from
   * (`imageSourceStands`). Where that fails, the image is one that couldn't be loaded, too.
   */
  readonly resolve: (name: string) => RolloutTool<never> | undefined
  readonly context: ImageSourceContext
}): Effect.Effect<ToolOutput> =>
  Effect.gen(function* () {
    const { reader, media, userId, rolloutId, scope, outerCallId, recorded, vision, allowed, resolve, context } = input
    const { text, frame } = recordedText(recorded.text)
    const output = (note?: string, shown: Pick<ToolOutput, "images" | "imageInfo"> = {}): ToolOutput => ({
      text,
      frame: note === undefined ? frame : [frame, note].filter((part) => part !== "").join("\n"),
      ...(recorded.isError ? { isError: true as const } : {}),
      ...shown
    })
    const chosen = yield* reader
      .ScriptImages({ userId, rolloutId, scope, outerCallId })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning(`run_js: the images of a recorded result couldn't be read (${failureKind(cause)})`),
            undefined
          )
        )
      )
    if (chosen === undefined)
      return output(`If this script chose images, they aren't shown now: ${REASONS[vision ? "unread" : "blind"][1]}.`)
    const images: Array<{ readonly data: string; readonly mimeType: string }> = []
    const imageInfo: Array<ToolImageInfo> = []
    const missing = new Map<number, Reason>()
    let room = SHOWN_IMAGE_BYTES
    for (const [index, { tool, mediaId, mimeType, width, height, source }] of chosen.entries()) {
      const info =
        mediaId === null ? null : { mediaId, ...(width === null || height === null ? {} : { width, height }) }
      const read =
        info === null || !vision
          ? null
          : yield* Effect.gen(function* () {
              if (!(yield* allowed({ ...info, mimeType: mimeType ?? "", tool }))) return null
              if (!(yield* imageSourceStands(resolve(tool), context, source))) return null
              if (!media) return undefined
              return yield* media.scriptImages.read({ rolloutId, scope, outerCallId }, info.mediaId, room)
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.as(
                  Effect.logWarning(`run_js: a chosen image couldn't be loaded (${failureKind(cause)})`),
                  undefined
                )
              )
            )
      if (info === null || !read) {
        missing.set(index + 1, !vision ? "blind" : read === undefined ? "unread" : "gone")
        continue
      }
      room -= read.bytes.byteLength
      images.push({ data: Buffer.from(read.bytes).toString("base64"), mimeType: read.mime })
      imageInfo.push(info)
    }
    return output(missingNote(missing, chosen.length), images.length ? { images, imageInfo } : {})
  })

/** The most images a result may show: what the run allows, and never more than its record can hold. */
export const shownImages = (limit: number) => Math.min(limit, SCRIPT_LIMITS.images)
