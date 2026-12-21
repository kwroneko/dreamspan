// Which of the path's images a request sends, and why the others aren't (ARCHITECTURE §15).
import { Effect } from "effect"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ImageLeftOut } from "@dreamspan/shared/inspectorApi.ts"
import { need, type AssemblerStage, type Assembly } from "./pipeline.ts"
import type { HistoryImage, RequestMessage } from "./types.ts"
import { pathOnlyImage } from "./attachments.ts"

/** Images every request carries at most when the model doesn't say (DESIGN §10.2a). */
export const DEFAULT_MAX_IMAGES = 4

export type ImageMessage = Pick<RequestMessage, "images" | "workshopMessage"> & {
  readonly workshopHistory?: ReadonlyArray<NonNullable<RequestMessage["workshopMessage"]>>
}

// History is still grouped by reply during admission, then expanded to one workshopMessage
// per turn. Both forms spend the same slots as ordinary attachments in final request order.
export const traceImages = (message: ImageMessage) => {
  const trace = message.workshopHistory ?? (message.workshopMessage ? [message.workshopMessage] : [])
  let count = 0
  for (const turn of trace)
    if (typeof turn.content !== "string")
      for (const part of turn.content) if (part.type === "image") count++
  return count
}

export const imageSelection = (messages: ReadonlyArray<ImageMessage>, max: number) => {
  const kept = new Set<string>()
  const traceCounts = new Map<number, number>()
  let left = Math.max(0, Math.floor(max))
  for (let m = messages.length - 1; m >= 0 && left > 0; m--) {
    const message = messages[m]!
    const count = Math.min(left, traceImages(message))
    if (count) traceCounts.set(m, count)
    left -= count
    const images = message.images ?? []
    for (let i = images.length - 1; i >= 0 && left > 0; i--, left--) kept.add(`${m}:${i}`)
  }
  return { kept, traceCounts }
}

/** The ordinary attachments to hydrate, as message:image positions. */
export const newestImages = (messages: ReadonlyArray<ImageMessage>, max: number) => imageSelection(messages, max).kept

/**
 * The history images a request message carries, in order, with the version each is of: those
 * of the message pieces it holds, less the ones the fork took out (`excluded`). Built once per
 * request: the lookup by version covers the whole history, so building it per message is
 * quadratic in a long chat.
 */
export const messageImagesOf = (assembly: Assembly) => {
  const byVersion = new Map(assembly.resolved?.map(({ entry }) => [entry.versionId, entry]))
  return (pieces: ReadonlyArray<number>) =>
    pieces.flatMap((p) => {
      const source = assembly.pieces[p]?.source
      if (source?.kind !== "message") return []
      const entry = byVersion.get(source.version)
      // A workshop's image saved in Files goes by its path alone to a model that can't see it.
      return (entry?.images ?? []).flatMap((image: HistoryImage, index) =>
        image.excluded || pathOnlyImage(assembly, entry!, image.mediaId)
          ? []
          : [{ version: source.version, index, image }]
      )
    })
}

/**
 * The `images` stage: every image of the path this request doesn't send, with the rule that
 * leaves it out, computed from the request the earlier stages built. A plugin's stage after
 * it can add its own (`<plugin>/<rule>`), or replace it.
 */
export const imagesStage: AssemblerStage = {
  id: "images",
  run: (assembly) =>
    Effect.sync(() => {
      const messages = need(assembly, "messages")
      const result = need(assembly, "result")
      const model = assembly.model
      const max = model?.maxImages ?? DEFAULT_MAX_IMAGES
      const newest = newestImages(result.messages, max)
      // Where each image the request carries is: its message and place there.
      const sent = new Map<string, string>()
      const imagesOf = messageImagesOf(assembly)
      messages.forEach((message, m) =>
        imagesOf(message.pieces).forEach(({ version, index }, i) => sent.set(`${version}:${index}`, `${m}:${i}`))
      )
      const images: Array<ImageLeftOut> = []
      for (const entry of assembly.history ?? []) {
        for (const [index, image] of (entry.images ?? []).entries()) {
          const at = sent.get(`${entry.versionId}:${index}`)
          const [rule, message] = image.excluded
            ? ["user", "Taken out of the context by you"]
            : entry.inContext && pathOnlyImage(assembly, entry, image.mediaId)
              ? ["vision", `${model!.key} can't see images; it's told where the file is`]
              : !entry.inContext
                ? ["hidden", "Its message isn't sent to the model"]
                : at === undefined
                  ? ["history", "Its message doesn't fit in this context"]
                  : model?.vision === false
                    ? ["vision", `${model.key} can't see images`]
                    : !newest.has(at)
                      ? [
                          "limit",
                          max === 1
                            ? "Only the last image is sent to this model"
                            : `Only the last ${max} images are sent to this model`
                        ]
                      : [null, null]
          if (rule === null) continue
          images.push({
            slotId: entry.slotId as SlotId,
            versionId: entry.versionId as VersionId,
            mediaId: image.mediaId,
            depth: entry.depth,
            index,
            rule,
            message: message!
          })
        }
      }
      const ranges: Array<NonNullable<Assembly["imagesLeftOut"]>["ranges"][number]> = []
      const summarized = assembly.lcm?.cursorDepth ?? -1
      if (summarized >= 0) ranges.push({ from: 0, to: summarized, rule: "summary", message: "Covered by a summary" })
      const first = assembly.history?.[0]?.depth ?? need(assembly, "target").depth
      if ((assembly.historyOmitted ?? 0) > 0 && first - 1 > summarized)
        ranges.push({
          from: summarized + 1,
          to: first - 1,
          rule: "history",
          message: "Its message doesn't fit in this context"
        })
      assembly.imagesLeftOut = { images, ranges }
      return assembly
    })
}
