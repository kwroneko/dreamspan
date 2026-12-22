// What a script gets back from a tool call (spec/JAVASCRIPT.md §4, §6): a tool's `ToolOutput`
// reduced to its public part. Host-only metadata (effects, presentation, frames, loaded tools,
// subagents) and image bytes never cross. The text is the original one, before the quoting and
// paging a model request adds: the outer `run_js` result gets those once.
//
// The caller (the shared executor) runs the tool first, records its effects and receipt, then:
//
//   const projected = projectToolOutput({
//     callId,
//     output,
//     framed: false, // the executor has taken the app's quoting off already
//     registerImage: (image) => invocation.addImage(image) // mints a handle, keeps the bytes
//   })
//   projected.ok ? resolve(projected.result) : reject(projected.error)
//
// and charges `projected.bytes` to the invocation's bridge budget before sending it. When the
// script ends, `selectResultImages` turns the handles given to `showImage` into the outer result's
// `images`, all of them or none.
import { boundedJson, type DataOmission, isCheckedJson, type JsonValue, MAX_DATA_BYTES } from "../structuredData.ts"
import { toolDataBody } from "../toolData.ts"
import type { NextArguments, ToolImageInfo, ToolOutput } from "../tools.ts"

const MAX_TEXT_BYTES = 8 * 1024 * 1024
const MAX_ERROR_CHARS = 2_000

/** An image a script may show, by its handle; the bytes stay with the host. */
export interface ScriptImage {
  readonly handle: string
  readonly mimeType: string
  readonly width?: number
  readonly height?: number
  readonly mediaId?: string
}

/** What `await tools.name(args)` resolves to. */
export interface ScriptToolResult {
  readonly callId: string
  readonly text: string
  /** Always a whole value. Absent with `truncated`: it was left out, not empty. */
  readonly data?: JsonValue
  readonly images?: ReadonlyArray<ScriptImage>
  /** A limit left something out: of the text, the images, the data, or what the tool looked at. */
  readonly truncated?: true
  /** `text` is one page: the same call with these arguments over its own gives the next. */
  readonly next?: NextArguments
}

/** What it rejects with. */
export interface ScriptToolError {
  readonly code: string
  readonly message: string
  readonly callId: string
}

/** An image as the host keeps it behind a handle. */
export interface HostImage extends ToolImageInfo {
  /** Base64. */
  readonly data: string
  readonly mimeType: string
}

export type ProjectedToolOutput =
  | {
      readonly ok: true
      readonly result: ScriptToolResult
      /** Serialized UTF-8 size of `result`. */
      readonly bytes: number
      /** Why `data` is missing, for the step's record. */
      readonly dataOmitted?: DataOmission
    }
  | { readonly ok: false; readonly error: ScriptToolError; readonly bytes: number }

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/** The start of `text` that fits, never ending inside a character. */
const fitBytes = (text: string, limit: number) =>
  text.length <= limit && Buffer.byteLength(text) <= limit
    ? text
    : new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.from(text.slice(0, limit)).subarray(0, limit), {
        stream: true
      })

export const projectToolOutput = (input: {
  /** The child call's ID as the host recorded it. */
  readonly callId: string
  readonly output: ToolOutput
  /**
   * Whether the text is still quoted as tool data. Absent: as the tool returned it, so receipts
   * being replayed and `dataOnly` results are. True for one written through
   * `ToolContext.formatResult`. False where the caller unquoted it already, as the shared executor
   * does: a second time would unwrap text that only looks quoted.
   */
  readonly framed?: boolean
  /** Keeps the image for this invocation and gives its handle; undefined leaves the image out. */
  readonly registerImage: (image: HostImage, index: number) => string | undefined
  /** The code a failed call rejects with, where the caller knows better than "tool_error". */
  readonly errorCode?: string
  readonly limits?: { readonly textBytes?: number; readonly dataBytes?: number }
}): ProjectedToolOutput => {
  const { callId, output } = input
  // Only text the app itself framed is unwrapped: a server's text may merely look framed.
  const framed = input.framed ?? (output.replayed === true || output.dataOnly === true)
  const text = output.plain?.text ?? (framed ? toolDataBody(output.text) : output.text)
  if (output.isError) {
    const message = text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS).toWellFormed()}…` : text
    const error = { code: input.errorCode ?? "tool_error", message, callId }
    return { ok: false, error, bytes: sizeOf(error) }
  }
  const shownText = fitBytes(text, input.limits?.textBytes ?? MAX_TEXT_BYTES)
  const data =
    output.data === undefined
      ? undefined
      : boundedJson(output.data, {
          maxBytes: input.limits?.dataBytes ?? MAX_DATA_BYTES,
          parsed: isCheckedJson(output.data)
        })
  const dataOmitted = data ? (data.ok ? undefined : data.reason) : output.dataOmitted
  const available = output.images ?? []
  const images = available.flatMap((image, index): Array<ScriptImage> => {
    const { mediaId, width, height } = output.imageInfo?.[index] ?? {}
    const info = {
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(mediaId === undefined ? {} : { mediaId })
    }
    // The host's alone: `info` is what the script gets.
    const source = output.imageInfo?.[index]?.source
    const kept = { data: image.data, mimeType: image.mimeType, ...info, ...(source === undefined ? {} : { source }) }
    const handle = input.registerImage(kept, index)
    return handle === undefined ? [] : [{ handle, mimeType: image.mimeType, ...info }]
  })
  const truncated =
    output.truncated === true ||
    shownText.length < text.length ||
    dataOmitted !== undefined ||
    images.length < available.length
  const result: ScriptToolResult = {
    callId,
    text: shownText,
    ...(data?.ok ? { data: data.value } : {}),
    ...(images.length ? { images } : {}),
    ...(truncated ? { truncated: true as const } : {}),
    // Of a page that was itself cut here, the next one would skip a part.
    ...(output.plain?.next && shownText.length === text.length ? { next: output.plain.next } : {})
  }
  return { ok: true, result, bytes: sizeOf(result), ...(dataOmitted ? { dataOmitted } : {}) }
}

/** The bytes a base64 string holds. */
const base64Bytes = (data: string) => Math.floor((data.replace(/=+$/, "").length * 3) / 4)

/**
 * The images a script chose with `showImage`, as the outer result's `images` and `imageInfo`.
 * Handles come from the guest, so `resolve` decides: it knows only this invocation's handles, and
 * checks there that the caller may still see the image. A handle shown twice counts once.
 */
export const selectResultImages = (input: {
  readonly handles: ReadonlyArray<string>
  readonly resolve: (handle: string) => HostImage | undefined
  /** The model getting the outer result accepts images. */
  readonly vision: boolean
  readonly maxImages: number
  /** For all of them together. */
  readonly maxBytes: number
}):
  | { readonly ok: true; readonly output: Pick<ToolOutput, "images" | "imageInfo"> }
  | { readonly ok: false; readonly error: Omit<ScriptToolError, "callId"> } => {
  const refuse = (code: string, message: string) => ({ ok: false as const, error: { code, message } })
  const handles = [...new Set(input.handles)]
  if (handles.length === 0) return { ok: true, output: {} }
  if (!input.vision) return refuse("images_unsupported", "This model does not accept images.")
  if (handles.length > input.maxImages)
    return refuse("too_many_images", `At most ${input.maxImages} images can be shown at once.`)
  const chosen: Array<HostImage> = []
  let bytes = 0
  for (const handle of handles) {
    const image = input.resolve(handle)
    if (!image) return refuse("image_unavailable", "An image handle is unknown, expired or no longer available.")
    bytes += base64Bytes(image.data)
    if (bytes > input.maxBytes) return refuse("images_too_large", "The chosen images are too large to show together.")
    chosen.push(image)
  }
  return {
    ok: true,
    output: {
      images: chosen.map(({ data, mimeType }) => ({ data, mimeType })),
      imageInfo: chosen.map(({ data: _data, mimeType: _mimeType, source: _source, ...info }) => info)
    }
  }
}
