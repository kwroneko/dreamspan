// A script's recorded result, given again (spec/JAVASCRIPT.md §§4, 7): its exact text, and the images
// it chose where they may still be seen. `recoverScriptResult` is the one way to do that, for
// `run_js` called again (runTool.ts) and for a receipt answered without running the tool:
//
//   const output = yield* recoverScriptResult({ reader, media, userId, rolloutId, scope, outerCallId,
//     recorded: receipt, vision, allowed })
//   content = [{ type: "text", text: toolData(output.text, output.frame) }, ...output.images]
//
// What was chosen is read from the journal by the outer call alone. No media id, handle or text from a
// model, a script or a tool is ever taken for a choice. `keepScriptImages` is the other half: what
// the host records with a new result.
import type { UserId } from "@dreamspan/shared/domain.ts"
import { SCRIPT_LIMITS, type ScriptResult } from "@dreamspan/shared/scriptJournal.ts"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import type { Reader } from "../../db/Database.ts"
import { toolData, toolDataParts } from "../toolData.ts"
import { failureKind } from "../toolExecutor.ts"
import type { ToolContext, ToolImageInfo, ToolOutput } from "../tools.ts"
import type { HostImage } from "./results.ts"

/** The images one result shows together. */
export const SHOWN_IMAGE_BYTES = 20 * 2 ** 20

type Media = ToolContext["media"]

/** What decides whether an image may still be seen: where it is saved, and the tool that gave it. */
export type ScriptImageAccess = Omit<HostImage, "data"> & { readonly tool: string }

/** One chosen image as it is recorded, by the call that gave it. */
export interface KeptScriptImage {
  readonly callId: string
  /** Null where it couldn't be saved. */
  readonly mediaId: string | null
  /** Of the bytes that were shown: storage keeps `mediaId` only if it names exactly these. */
  readonly sha256: string
}

/**
 * What to record of the images a new result shows, in their order. One a tool gave without saving it
 * is saved here as an image of the run (`rollout_media`): shared with equal bytes, private to the
 * account, and removed as those are. One that can't be saved doesn't cost the script its result.
 */
export const keepScriptImages = (
  media: Media,
  chosen: ReadonlyArray<{ readonly image: HostImage; readonly callId: string }>
): Effect.Effect<ReadonlyArray<KeptScriptImage>> =>
  Effect.forEach(chosen, ({ image, callId }) =>
    Effect.gen(function* () {
      const bytes = Buffer.from(image.data, "base64")
      const sha256 = createHash("sha256").update(bytes).digest("hex")
      if (image.mediaId !== undefined) return { callId, mediaId: image.mediaId, sha256 }
      const saved = media
        ? yield* media
            .saveRolloutImage(bytes, image.mimeType, undefined, { workshopFile: false })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.as(Effect.logWarning(`run_js: a chosen image couldn't be saved (${failureKind(cause)})`), null)
              )
            )
        : null
      return { callId, mediaId: saved?.mediaId ?? null, sha256 }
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

/** Which of the images aren't there, by their place in the result, in the app's own words. */
const missingNote = (missing: ReadonlyArray<number>, total: number, blind: boolean) => {
  if (missing.length === 0) return undefined
  const one = missing.length === 1
  const which =
    missing.length === total
      ? one
        ? "The image this script chose isn't shown now"
        : `The ${total} images this script chose aren't shown now`
      : `Of the ${total} images this script chose, ${one ? "image" : "images"} ${listed(missing)} ${one ? "isn't" : "aren't"} shown now`
  return `${which}: ${blind ? "this model does not accept images" : `${one ? "it is" : "they are"} no longer available`}.`
}

/**
 * The recorded result of an outer call, unquoted, with its notice as the `frame`. Its text is exactly
 * the recorded one, unless an image it chose can't be shown now: then one sentence more in the frame
 * says which. Never fails, and never keeps the result back for an image.
 */
export const recoverScriptResult = (input: {
  readonly reader: Pick<Reader["Service"], "ScriptImages">
  /** The run's own (`ToolContext.media`): an image is read under the same rules as by `inspect_image`. */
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
  /** Whether an image of this tool may be seen here now: its tool, server or permission may be gone. */
  readonly allowed: (image: ScriptImageAccess) => Effect.Effect<boolean>
}): Effect.Effect<ToolOutput> =>
  Effect.gen(function* () {
    const { reader, media, userId, rolloutId, scope, outerCallId, recorded, vision, allowed } = input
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
    if (chosen === undefined) return output("If this script chose images, they couldn't be loaded.")
    const images: Array<{ readonly data: string; readonly mimeType: string }> = []
    const imageInfo: Array<ToolImageInfo> = []
    const missing: Array<number> = []
    let room = SHOWN_IMAGE_BYTES
    for (const [index, { tool, mediaId, mimeType, width, height }] of chosen.entries()) {
      const info =
        mediaId === null ? null : { mediaId, ...(width === null || height === null ? {} : { width, height }) }
      const bytes =
        info === null || !vision || !media
          ? null
          : yield* Effect.suspend(() => allowed({ ...info, mimeType: mimeType ?? "", tool })).pipe(
              Effect.flatMap((may) =>
                may ? media.readOwnedMedia(info.mediaId, { maxBytes: room }) : Effect.succeed(null)
              ),
              Effect.catchCause(() => Effect.succeed(null))
            )
      if (info === null || bytes === null) {
        missing.push(index + 1)
        continue
      }
      room -= bytes.bytes.byteLength
      images.push({ data: Buffer.from(bytes.bytes).toString("base64"), mimeType: bytes.mime })
      imageInfo.push(info)
    }
    return output(missingNote(missing, chosen.length, !vision), images.length ? { images, imageInfo } : {})
  })

/** The most images a result may show: what the run allows, and never more than its record can hold. */
export const shownImages = (limit: number) => Math.min(limit, SCRIPT_LIMITS.images)
