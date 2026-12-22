// What the map tools do with a map, without storage (ARCHITECTURE.md "Agent map tools"): a batch of
// changes applied to one, the account of a change anyone may read, and drafts' contents.
import { createHash } from "node:crypto"
import type { Board, BoardItem } from "@dreamspan/shared/board.ts"
import { boardProblem, cellName, publicBoard } from "@dreamspan/shared/boardEngine.ts"
import { RUN_JS } from "@dreamspan/shared/scriptJournal.ts"

type Fields = Readonly<Record<string, unknown>>

/** JSON with every object's keys in one order: a map patched, saved or read again is still the same. */
const stable = (value: unknown) =>
  JSON.stringify(value, (_key, part: unknown) =>
    part !== null && typeof part === "object" && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part
  )

/** A batch of changes to one map: `set` its own fields, the rest its items. All or none are made. */
export interface BoardEdit {
  readonly set?: Fields
  /** Whole items: replaces one with the same id in its place, or goes on top. */
  readonly put?: ReadonlyArray<Fields>
  /** Fields of items that are there; null takes a field away. */
  readonly patch?: ReadonlyArray<Fields>
  readonly drop?: ReadonlyArray<string>
}

export const isEdit = (edit: BoardEdit) =>
  [edit.set && Object.keys(edit.set), edit.put, edit.patch, edit.drop].some((part) => (part?.length ?? 0) > 0)

const DEFAULTS = { grid: true, scale: 5, unit: "ft", theme: "stone" } as const

const merged = (target: Fields, changes: Fields): Fields =>
  Object.fromEntries(
    Object.entries({ ...target, ...changes }).filter(([key, value]) => !(Object.hasOwn(changes, key) && value === null))
  )

/** The map with the changes made, or why they can't be. `base` undefined: a new map named `id`. */
export const editBoard = (
  base: Board | undefined,
  id: string,
  edit: BoardEdit
): { readonly board: Board } | { readonly problem: string } => {
  const set = edit.set ?? {}
  if ("items" in set || "id" in set)
    return { problem: "set takes the map's own fields; change its items with put, patch and drop." }
  if (!base && !("name" in set && "width" in set && "height" in set))
    return { problem: `There is no map ${id}. To make it, give set name, width and height.` }
  const items = new Map<string, Fields>((base?.items ?? []).map((item) => [item.id, item as unknown as Fields]))
  const touched = new Set<string>()
  /** The id a change names, unless another change of the batch already has it. */
  const claim = (value: unknown, list: string): string | { readonly problem: string } => {
    if (typeof value !== "string") return { problem: `Every item in ${list} needs an id.` }
    if (touched.has(value)) return { problem: `${value} is changed twice; give each item once.` }
    touched.add(value)
    return value
  }
  for (const id of edit.drop ?? []) {
    const name = claim(id, "drop")
    if (typeof name !== "string") return name
    if (!items.delete(name)) return { problem: `drop: the map has no item ${name}.` }
  }
  for (const change of edit.patch ?? []) {
    const name = claim(change.id, "patch")
    if (typeof name !== "string") return name
    const item = items.get(name)
    if (!item) return { problem: `patch: the map has no item ${name}. Add a new one with put.` }
    items.set(name, merged(item, change))
  }
  for (const item of edit.put ?? []) {
    const name = claim(item.id, "put")
    if (typeof name !== "string") return name
    items.set(name, item)
  }
  const board = { ...merged({ ...DEFAULTS, ...base, id }, set), items: [...items.values()] }
  const problem = boardProblem(board)
  // Checked just above, and by storage again before anything is saved.
  return problem === null ? { board: board as unknown as Board } : { problem }
}

// --- What a change looked like ---------------------------------------------------------

/** Said where nothing the player sees changed. Neither says that something else did. */
export const OFFSTAGE = "The shown map is unchanged."
const LISTED = 8

const plain = (text: string) => text.replace(/\s+/g, " ").trim()

/** Where an item is: its cell, or the cell its first point is in. */
export const itemCell = (item: BoardItem): string | null => {
  const at = item.points?.[0] ?? (item.x === undefined || item.y === undefined ? null : ([item.x, item.y] as const))
  return at === null ? null : cellName(at)
}

const named = (item: BoardItem) => plain(item.label ?? "") || item.mark || item.kind
const placed = (item: BoardItem) => {
  const cell = itemCell(item)
  return cell === null ? named(item) : `${named(item)} at ${cell}`
}

const itemChange = (before: BoardItem, after: BoardItem): string | null => {
  if (stable(before) === stable(after)) return null
  const from = itemCell(before)
  const to = itemCell(after)
  const others = (item: BoardItem) => stable({ ...item, x: 0, y: 0, points: 0, open: false, detail: "" })
  const parts = [
    ...(from !== to ? [`moved ${from} → ${to}`] : []),
    ...((before.open ?? false) !== (after.open ?? false) ? [after.open ? "opened" : "closed"] : []),
    ...(others(before) !== others(after) ? ["changed"] : [])
  ]
  if (parts.length === 0) return `${placed(after)} changed`
  return `${from !== to ? named(before) : placed(before)} ${parts.join(", ")}`
}

/**
 * One line about what the player can see of a change, from the player's own view of the maps:
 * labels and kinds, never ids, details or anything hidden. It is what a later stage is told.
 */
export const changeLine = (
  before: { readonly shown: Board | undefined },
  after: { readonly shown: Board | undefined }
): string => {
  const was = before.shown && publicBoard(before.shown)
  const is = after.shown && publicBoard(after.shown)
  if (!is) return was ? `The map “${plain(was.name)}” was put away.` : OFFSTAGE
  if (was?.id !== is.id) {
    const things = is.items.filter((item) => item.kind === "token").map(placed)
    const more = things.length > LISTED ? `, and ${things.length - LISTED} more` : ""
    return `The map “${plain(is.name)}” is now shown${things.length ? `: ${things.slice(0, LISTED).join(", ")}${more}` : ""}.`
  }
  const old = new Map(was.items.map((item) => [item.id, item]))
  const now = new Set(is.items.map((item) => item.id))
  const { items: _was, ...wasBoard } = was
  const { items: _is, ...isBoard } = is
  const changes = [
    ...is.items.flatMap((item) => {
      const prior = old.get(item.id)
      const change = prior ? itemChange(prior, item) : `${placed(item)} appeared`
      return change === null ? [] : [change]
    }),
    ...was.items.filter((item) => !now.has(item.id)).map((item) => `${placed(item)} is gone`),
    ...(stable(wasBoard) !== stable(isBoard) ? ["the map itself was redrawn"] : [])
  ]
  if (changes.length === 0) return OFFSTAGE
  const more = changes.length > LISTED ? `; and ${changes.length - LISTED} more changes` : ""
  return `On the map “${plain(is.name)}”: ${changes.slice(0, LISTED).join("; ")}${more}.`
}

/** What a stage's handoff says of an `edit_board` call: its first line, or null for nothing visible. */
export const boardHandoffLine = (result: string): string | null => {
  const line = result.trim().split("\n", 1)[0]!.trim()
  return line === "" || line === OFFSTAGE ? null : line
}

/** Names of the map tools, whose arguments may name what the player hasn't found. */
export const BOARD_TOOL_IDS: ReadonlySet<string> = new Set(["read_board", "edit_board", "preview_board", "query_board"])

const MAP_READERS: ReadonlySet<string> = new Set(["read_board", "preview_board", "query_board"])
const NAMES_MAP_TOOL = /\b(?:read|edit|preview|query)_board\b/

/**
 * The calls whose results may tell what a map hides, which no handoff passes on: readings of maps,
 * scripts that used one or could have kept a reading in `scratch`, a helper's account of a draft,
 * and pages of any of these. `scripts`: the script calls known to have used a map tool.
 */
export const mapReadings = <
  Call extends {
    readonly id: string
    readonly name: string
    readonly args: Readonly<Record<string, unknown>>
    readonly result: string
  }
>(
  calls: ReadonlyArray<Call>,
  scripts: ReadonlySet<string> = new Set()
): ReadonlySet<Call> => {
  const found = new Set<Call>()
  const ids = new Set<string>()
  const code = (call: Call) => (call.name === RUN_JS && typeof call.args.code === "string" ? call.args.code : "")
  for (const call of calls) {
    // Its own public line is what is passed on of it.
    if (call.name === "edit_board") continue
    if (
      MAP_READERS.has(call.name) ||
      (call.name === RUN_JS &&
        (scripts.has(call.id) ||
          NAMES_MAP_TOOL.test(code(call)) ||
          (ids.size > 0 && /\bscratch\b/.test(code(call))))) ||
      (call.name === "read_result" &&
        ids.size > 0 &&
        (typeof call.args.call !== "string" || ids.has(call.args.call))) ||
      /\bdraft-[0-9a-f]{20}\b/.test(call.result)
    ) {
      found.add(call)
      ids.add(call.id)
    }
  }
  return found
}

// --- Drafts ----------------------------------------------------------------------------

const hash = (value: unknown) => createHash("sha256").update(stable(value)).digest("hex")

/** Which contents a saved map has; null: there is none. */
export const boardPrint = (board: Board | undefined) => (board ? hash(board).slice(0, 32) : null)

export interface BoardDraft {
  readonly board: Board
  /** The saved map it was made from, by `boardPrint`: adopting it must not undo a later change. */
  readonly base: string | null
}

const refOf = (draft: BoardDraft) => `draft-${hash([draft.board, draft.base]).slice(0, 20)}`

export const packDraft = (board: Board, base: string | null) => {
  const draft: BoardDraft = { board, base }
  return { ref: refOf(draft), draft: JSON.stringify(draft) }
}

export const DRAFT_REF = /^draft-[0-9a-f]{20}$/

/** The draft kept under `ref`, or null for anything that isn't exactly what was kept under it. */
export const unpackDraft = (ref: string, text: string): BoardDraft | null => {
  try {
    const value = JSON.parse(text) as BoardDraft
    const draft: BoardDraft = { board: value.board, base: value.base }
    return refOf(draft) === ref && boardProblem(draft.board) === null ? draft : null
  } catch {
    return null
  }
}
