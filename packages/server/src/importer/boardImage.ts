// A story map as a picture for a model that sees images (ARCHITECTURE.md "Agent map tools"). Runs
// only in a format worker: the map's own pictures are decoded and the SVG rasterized here, with the
// thumbnails' limits. Ownership of every picture was checked on the main thread, which gives paths.
import type { Board } from "@dreamspan/shared/board.ts"
import { boardSvg } from "@dreamspan/shared/boardArt.ts"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"
import { isMediaPath } from "../db/media.ts"

/** The longest side a preview may have. */
export const BOARD_IMAGE_MAX = 1600
export const BOARD_IMAGE_MIN = 256
/** Different pictures one preview draws; the pieces of others are drawn without theirs. */
export const BOARD_IMAGE_PICTURES = 24
const PICTURE_PIXELS = 40_000_000
/** What all the pictures may take inside the SVG, after they are made smaller. */
const PICTURES_BYTES = 6 * 1024 * 1024
/** A PNG past this is sent as JPEG: providers refuse images of about 5 MB in base64. */
const PNG_BYTES = 3 * 1024 * 1024
const FONT = fileURLToPath(new URL("./fonts/IBMPlexSansCondensed-Bold.ttf", import.meta.url))

let font: Promise<unknown> | undefined
/**
 * Text drawn from a font file adds the file to the fonts this process has, so the map's labels
 * have one even on a host without any (they would be empty boxes).
 */
const bundledFont = () =>
  (font ??= sharp({ text: { text: "A", font: "IBM Plex Sans Condensed Bold 12", fontfile: FONT } })
    .png()
    .toBuffer()
    .catch(() => undefined))

export interface BoardImageInput {
  readonly dataDir: string
  /** A `Board` as JSON, already without what the viewer may not see. */
  readonly board: string
  /** The longest side in pixels. */
  readonly size: number
  readonly grid: boolean
  readonly pictures: ReadonlyArray<{ readonly mediaId: string; readonly path: string }>
}

/**
 * One stored picture at the size it is drawn, as a data URI. PNG or JPEG: the SVG renderer in sharp
 * draws nothing for WebP, and says nothing either.
 */
const picture = async (dataDir: string, path: string, size: number) => {
  if (!isMediaPath(path)) throw new Error("invalid media path")
  // The first frame of an animated one.
  const stored = sharp(await readFile(join(dataDir, path)), { limitInputPixels: PICTURE_PIXELS })
  const { hasAlpha } = await stored.metadata()
  const drawn = stored
    .rotate()
    .resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
    .timeout({ seconds: 10 })
  return hasAlpha
    ? { mime: "image/png", bytes: await drawn.png().toBuffer() }
    : { mime: "image/jpeg", bytes: await drawn.jpeg({ quality: 85 }).toBuffer() }
}

/** The longest side in cells of each picture's largest use. */
const extents = (board: Board) => {
  const sides = new Map<string, number>()
  const use = (id: string | undefined, side: number) => {
    if (id !== undefined) sides.set(id, Math.max(sides.get(id) ?? 0, side))
  }
  const { background, items } = board
  use(background?.mediaId, Math.max(background?.width ?? board.width, background?.height ?? board.height))
  for (const item of items) use(item.mediaId, 2 * (item.radius ?? 0.5))
  return sides
}

export const renderBoardImage = async (input: BoardImageInput) => {
  await bundledFont()
  const board = JSON.parse(input.board) as Board
  const size = Math.min(BOARD_IMAGE_MAX, Math.max(BOARD_IMAGE_MIN, Math.round(input.size)))
  const media = new Map<string, string>()
  const missing: Array<string> = []
  const longest = Math.max(board.width, board.height)
  const sides = extents(board)
  let used = 0
  // One after another: each decode may take a lot of memory.
  for (const [i, { mediaId, path }] of input.pictures.entries()) {
    // Twice the drawn size at most: a background may be placed larger than the map.
    const pixels = Math.min(2 * size, Math.max(32, Math.ceil(((sides.get(mediaId) ?? 1) * size) / longest)))
    const made = i < BOARD_IMAGE_PICTURES ? await picture(input.dataDir, path, pixels).catch(() => null) : null
    if (made === null || used + made.bytes.byteLength > PICTURES_BYTES) {
      missing.push(mediaId)
      continue
    }
    used += made.bytes.byteLength
    media.set(mediaId, `data:${made.mime};base64,${made.bytes.toString("base64")}`)
  }
  const width = Math.max(1, Math.round((size * board.width) / longest))
  const drawn = sharp(Buffer.from(boardSvg(board, { width, grid: input.grid, labels: true, media })), {
    limitInputPixels: PICTURE_PIXELS,
    // The SVG is the app's own; its size is bounded by the map's and the pictures' limits.
    unlimited: true
  })
  const png = await drawn.clone().png().timeout({ seconds: 20 }).toBuffer({ resolveWithObject: true })
  const small = png.data.byteLength <= PNG_BYTES
  const { data, info } = small
    ? png
    : await drawn.flatten().jpeg({ quality: 85 }).timeout({ seconds: 20 }).toBuffer({ resolveWithObject: true })
  return { bytes: data, mime: small ? "image/png" : "image/jpeg", width: info.width, height: info.height, missing }
}
