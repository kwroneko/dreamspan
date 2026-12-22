// What a story map document may hold (ARCHITECTURE.md "Story maps"). Every check returns the
// first problem as a sentence the author of the map can act on, or null. Nothing is corrected.
import {
  BOARD_KINDS,
  BOARD_MARKS,
  BOARD_THEMES,
  type Board,
  type BoardChange,
  type BoardKind,
  type BoardSet
} from "./board.ts"
import { doorCuts } from "./boardGeometry.ts"

const MAX_SIZE = 256
const MAX_ITEMS = 1500
const MAX_ITEM_POINTS = 512
/** Bounds a query's work, which grows with the points of all outlines together. */
const MAX_BOARD_POINTS = 8192
const MAX_DOORS = 256
/** Likewise the pieces doors cut from walls. One door on a plain wall cuts one. */
const MAX_DOOR_CUTS = 4096
const MAX_BOARD_BYTES = 256 * 1024
const MAX_BOARDS = 32
const MAX_SET_BYTES = 2 * 1024 * 1024
const MAX_NAME = 100
const MAX_TEXT = 500
const MAX_UNIT = 20
const MAX_SCALE = 1_000_000
const MAX_WEIGHT = 8
const MAX_REVISION = 200
/** How far a background may reach past the board while it is aligned, and its largest side. */
const MAX_IMAGE_OFFSET = 1024
const MAX_IMAGE_SIZE = 4096

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const MEDIA_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const PIGMENT = /^#[0-9A-Fa-f]{6}$/
/** Characters a drawing can't carry: controls, lone surrogates and noncharacters. */
const UNPRINTABLE = /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u

type Fields = Readonly<Record<string, unknown>>
/** The problem with a field's value, worded to follow the field's name. */
type Check = (value: unknown) => string | null

const fieldsOf = (value: unknown): Fields | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null

const has = (fields: Fields, key: string) => Object.hasOwn(fields, key)

const shown = (text: string) => JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text)

const matches =
  (pattern: RegExp, wanted: string): Check =>
  (value) =>
    typeof value === "string" && pattern.test(value) ? null : `must be ${wanted}`

const isId = matches(ID, "1 to 64 letters, digits, _, - or ., starting with a letter or digit")
const isMediaId = matches(MEDIA_ID, "the id of a stored image")
const isPigment = matches(PIGMENT, "a colour like #a1b2c3")
const isFlag: Check = (value) => (typeof value === "boolean" ? null : "must be true or false")

const between =
  (min: number, max: number): Check =>
  (value) =>
    typeof value === "number" && value >= min && value <= max ? null : `must be a number from ${min} to ${max}`

const positive =
  (max: number): Check =>
  (value) =>
    typeof value === "number" && value > 0 && value <= max ? null : `must be a number above 0, up to ${max}`

const oneOf =
  (choices: ReadonlyArray<string>): Check =>
  (value) =>
    typeof value === "string" && choices.includes(value) ? null : `must be one of ${choices.join(", ")}`

const text =
  (max: number, { empty = true, lines = false } = {}): Check =>
  (value) => {
    if (typeof value !== "string") return "must be text"
    if (value.length > max) return `must be at most ${max} characters`
    if (!empty && value.trim() === "") return "must not be empty"
    if (UNPRINTABLE.test(lines ? value.replace(/[\n\t]/g, "") : value))
      return lines ? "must not contain control characters" : "must be one line without control characters"
    return null
  }

/** Unknown or missing fields first, then each present field's own check. */
const fieldsProblem = (
  at: string,
  fields: Fields,
  required: Readonly<Record<string, Check>>,
  optional: Readonly<Record<string, Check>>
): string | null => {
  const unknown = Object.keys(fields).find((key) => !Object.hasOwn(required, key) && !Object.hasOwn(optional, key))
  if (unknown !== undefined) return `${at}: ${shown(unknown)} is not a field here`
  for (const key of Object.keys(required)) if (!has(fields, key)) return `${at}: ${key} is missing`
  for (const checks of [required, optional])
    for (const [key, check] of Object.entries(checks)) {
      const problem = has(fields, key) ? check(fields[key]) : null
      if (problem !== null) return `${at}: ${key} ${problem}`
    }
  return null
}

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

const COMMON: Readonly<Record<string, Check>> = {
  label: text(MAX_NAME),
  detail: text(MAX_TEXT, { lines: true }),
  fill: isPigment,
  stroke: isPigment,
  weight: between(0, MAX_WEIGHT),
  opacity: between(0, 1),
  hidden: isFlag,
  blocksMove: isFlag,
  blocksSight: isFlag
}

const itemProblem = (value: unknown, index: number, width: number, height: number): string | null => {
  let at = `items[${index}]`
  const item = fieldsOf(value)
  if (item === null) return `${at} must be an object`
  for (const [key, check] of [
    ["id", isId],
    ["kind", oneOf(BOARD_KINDS)]
  ] as const) {
    const problem = has(item, key) ? check(item[key]) : "is missing"
    if (problem !== null) return `${at}: ${key} ${problem}`
  }
  const kind = item.kind as BoardKind
  at = `${at} (${kind} ${item.id as string})`

  const centre = { x: between(0, width - 1), y: between(0, height - 1) }
  const isPoint = (point: unknown) =>
    Array.isArray(point) && point.length === 2 && centre.x(point[0]) === null && centre.y(point[1]) === null
  const points =
    (min: number): Check =>
    (list) => {
      if (!Array.isArray(list) || list.length < min || list.length > MAX_ITEM_POINTS)
        return `must be a list of ${min} to ${MAX_ITEM_POINTS} points`
      // A counted loop: a hole in the list is a missing point too.
      for (let i = 0; i < list.length; i++)
        if (!isPoint(list[i]))
          return `[${i}] must be [x, y] with x from 0 to ${width - 1} and y from 0 to ${height - 1}`
      return null
    }
  const base = { id: isId, kind: oneOf(BOARD_KINDS) }
  const problemWith = (required: Readonly<Record<string, Check>>, optional: Readonly<Record<string, Check>> = {}) =>
    fieldsProblem(at, item, { ...base, ...required }, { ...COMMON, ...optional })

  switch (kind) {
    case "rect": {
      const problem = problemWith({
        x: between(0, width),
        y: between(0, height),
        width: positive(width),
        height: positive(height)
      })
      if (problem !== null) return problem
      // The tolerance takes the rounding of sums such as 0.1 + 0.2.
      return (item.x as number) + (item.width as number) > width + 1e-9 ||
        (item.y as number) + (item.height as number) > height + 1e-9
        ? `${at}: reaches past the edge of the ${width} by ${height} board`
        : null
    }
    case "circle":
      return problemWith({ ...centre, radius: positive(MAX_SIZE) })
    case "line":
    case "wall":
      return problemWith({ points: points(2) })
    case "polygon":
      return problemWith({ points: points(3) })
    case "door":
      return problemWith(centre, { open: isFlag })
    case "prop":
      return problemWith(centre, { radius: positive(MAX_SIZE), mark: oneOf(BOARD_MARKS), mediaId: isMediaId })
    case "token":
      return problemWith(centre, { radius: positive(MAX_SIZE), mediaId: isMediaId })
    case "text": {
      const problem = problemWith({ ...centre, label: text(MAX_NAME, { empty: false }) })
      if (problem !== null) return problem
      return item.blocksMove === true || item.blocksSight === true ? `${at}: text can't block movement or sight` : null
    }
  }
}

/** Everything about one board but its size in bytes. */
const boardShapeProblem = (value: unknown): string | null => {
  const board = fieldsOf(value)
  if (board === null) return "A board must be an object"
  const isSide: Check = (side) =>
    Number.isInteger(side) && (side as number) >= 1 && (side as number) <= MAX_SIZE
      ? null
      : `must be a whole number from 1 to ${MAX_SIZE}`
  const problem = fieldsProblem(
    "board",
    board,
    {
      id: isId,
      name: text(MAX_NAME, { empty: false }),
      width: isSide,
      height: isSide,
      grid: isFlag,
      scale: positive(MAX_SCALE),
      unit: text(MAX_UNIT, { empty: false }),
      theme: oneOf(BOARD_THEMES),
      items: (items) =>
        Array.isArray(items) && items.length <= MAX_ITEMS ? null : `must be a list of at most ${MAX_ITEMS} items`
    },
    {
      summary: text(MAX_TEXT, { lines: true }),
      background: (image) => (fieldsOf(image) === null ? "must be an object" : null)
    }
  )
  if (problem !== null) return problem
  if (has(board, "background")) {
    const offset = between(-MAX_IMAGE_OFFSET, MAX_IMAGE_OFFSET)
    const imageProblem = fieldsProblem(
      "background",
      board.background as Fields,
      { mediaId: isMediaId },
      {
        x: offset,
        y: offset,
        width: positive(MAX_IMAGE_SIZE),
        height: positive(MAX_IMAGE_SIZE),
        rotation: between(-360, 360),
        opacity: between(0, 1)
      }
    )
    if (imageProblem !== null) return imageProblem
  }
  const items = board.items as ReadonlyArray<unknown>
  const ids = new Set<string>()
  let pointCount = 0
  for (let i = 0; i < items.length; i++) {
    const found = itemProblem(items[i], i, board.width as number, board.height as number)
    if (found !== null) return found
    const item = items[i] as Board["items"][number]
    if (ids.has(item.id)) return `items[${i}]: another item already has the id ${item.id}`
    ids.add(item.id)
    pointCount += item.points?.length ?? 0
  }
  if (pointCount > MAX_BOARD_POINTS)
    return `The board's lines, walls and polygons have ${pointCount} points together; the most is ${MAX_BOARD_POINTS}`
  const checked = items as Board["items"]
  const doors = checked.filter(({ kind }) => kind === "door").length
  if (doors > MAX_DOORS) return `The board has ${doors} doors; the most is ${MAX_DOORS}`
  return doorCuts(checked) > MAX_DOOR_CUTS ? "Too many walls and lines pass through the board's doors" : null
}

/** Why a value isn't a storable board, or null. */
export const boardProblem = (value: unknown): string | null =>
  boardShapeProblem(value) ??
  (bytesOf(value) > MAX_BOARD_BYTES ? `The board is over ${MAX_BOARD_BYTES / 1024} KiB as JSON` : null)

/** Why a value isn't a change to a set of boards, or null. The set itself may still refuse it. */
export const boardChangeProblem = (value: unknown): string | null => {
  const fields = fieldsOf(value)
  if (fields === null) return "A change must be an object"
  const problem = fieldsProblem(
    "change",
    fields,
    { revision: text(MAX_REVISION) },
    { board: () => null, remove: isId, active: (id) => (id === null ? null : isId(id)) }
  )
  if (problem !== null) return problem
  if (!has(fields, "board") && !has(fields, "remove") && !has(fields, "active"))
    return "change: give a board, remove or active"
  const inBoard = has(fields, "board") ? boardProblem(fields.board) : null
  if (inBoard !== null) return inBoard
  const change = value as BoardChange
  if (change.remove !== undefined && change.remove === change.board?.id)
    return `change: ${change.remove} can't be both saved and removed`
  if (change.remove !== undefined && change.remove === change.active)
    return `change: ${change.remove} can't be both removed and active`
  return null
}

/**
 * Why a set of `count` boards is too large, or null; `bytes` is its size as compact JSON in UTF-8.
 * All that is left to ask of a set whose boards were each checked when they were stored.
 */
export const boardSetSizeProblem = (count: number, bytes: number): string | null =>
  count > MAX_BOARDS
    ? `There are ${count} boards; the most is ${MAX_BOARDS}`
    : bytes > MAX_SET_BYTES
      ? `The boards are over ${MAX_SET_BYTES / 1024 ** 2} MiB together as JSON`
      : null

/** Why a value isn't a storable set of boards, or null. */
export const boardSetProblem = (value: unknown): string | null => {
  const fields = fieldsOf(value)
  if (fields === null) return "A set of boards must be an object"
  const problem = fieldsProblem(
    "boards",
    fields,
    {
      revision: text(MAX_REVISION),
      active: (id) => (id === null ? null : isId(id)),
      boards: (boards) =>
        Array.isArray(boards) && boards.length <= MAX_BOARDS ? null : `must be a list of at most ${MAX_BOARDS} boards`
    },
    {}
  )
  if (problem !== null) return problem
  const list = fields.boards as ReadonlyArray<unknown>
  const ids = new Set<string>()
  for (let i = 0; i < list.length; i++) {
    const found = boardProblem(list[i])
    if (found !== null) return `boards[${i}]: ${found}`
    const { id } = list[i] as Board
    if (ids.has(id)) return `boards[${i}]: another board already has the id ${id}`
    ids.add(id)
  }
  const { active } = value as BoardSet
  if (active !== null && !ids.has(active)) return `active: there is no board ${active}`
  return boardSetSizeProblem(list.length, bytesOf(value))
}
