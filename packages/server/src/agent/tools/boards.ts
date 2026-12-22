// The story's maps for agents (ARCHITECTURE.md "Agent map tools", docs/BOARD-TOOLS.md): read, change,
// preview and measure. `board.ts` says what a map is, boardEngine.ts what one may hold and how it is
// measured, boardStore.ts where the maps of the reply's own version are kept.
import type { Board, BoardImage, BoardItem, BoardPoint, BoardSet } from "@dreamspan/shared/board.ts"
import { boardMediaIds, cellName, publicBoard } from "@dreamspan/shared/boardEngine.ts"
import { Type, type Static } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { BOARD_DRAFTS } from "../../db/ops.ts"
import { SUPPORTED_IMAGE_MIMES } from "../../providers/imageGen.ts"
import {
  type BoardEdit,
  boardPrint,
  changeLine,
  DRAFT_REF,
  editBoard,
  isEdit,
  itemCell,
  packDraft,
  unpackDraft
} from "../boardEdits.ts"
import { BOARD_HELP } from "../boardHelp.ts"
import { changeBoard, readBoards } from "../boardStore.ts"
import type { RolloutTool, ToolContext, ToolOutput } from "../tools.ts"

const strict = { additionalProperties: false } as const
const loose = { additionalProperties: true } as const

/** A refusal the model can act on. */
class Refused extends Error {
  readonly _tag = "BoardToolRefused"
}
const refuse = (message: string) => Effect.fail(new Refused(message))

const safely = <E>(effect: Effect.Effect<ToolOutput, E>): Effect.Effect<ToolOutput> =>
  effect.pipe(
    Effect.catch((error) => {
      const failure = error as { _tag?: string; reason?: string; message?: string }
      const text =
        failure._tag === "BoardToolRefused"
          ? failure.message!
          : failure._tag === "BoardRefused"
            ? `${failure.message}${failure.reason === "stale" ? " Nothing was changed. Use read_board, then make the change again." : ""}`
            : "The story's maps couldn't be read or saved right now."
      return Effect.succeed({ text, isError: true })
    })
  )

/**
 * A character replying from what it knows sees the maps as the player does: only the one shown,
 * without what is hidden, and changes nothing. A workflow's own stage (the Game Master) isn't one.
 */
const playerOnly = (ctx: ToolContext) => ctx.viewers !== null && !ctx.stageId

const asPlayer = (set: BoardSet): BoardSet => ({
  ...set,
  boards: set.boards.filter((board) => board.id === set.active).map(publicBoard)
})

const mapsFor = (ctx: ToolContext) => Effect.map(readBoards(ctx), (set) => (playerOnly(ctx) ? asPlayer(set) : set))

const draftOf = (ctx: ToolContext, ref: string) =>
  Effect.gen(function* () {
    const missing = `There is no draft ${ref.slice(0, 40)} in this run. Use the reference preview_board returned.`
    if (playerOnly(ctx) || !DRAFT_REF.test(ref)) return yield* refuse(missing)
    const text = yield* ctx.reader.GetBoardDraft({ userId: ctx.userId, rolloutId: ctx.rolloutId, ref })
    const draft = text === null ? null : unpackDraft(ref, text)
    return draft ?? (yield* refuse(missing))
  })

/** The saved map a call means: the one named, else the one shown. */
const pick = (set: BoardSet, id: string | undefined) =>
  Effect.suspend(() => {
    const wanted = id ?? set.active
    if (wanted === null)
      return refuse(set.boards.length ? "No map is shown. Name one with board." : "The story has no maps yet.")
    const board = set.boards.find((entry) => entry.id === wanted)
    return board
      ? Effect.succeed(board)
      : refuse(`There is no map ${wanted.slice(0, 64)}. Use read_board for the list.`)
  })

/** The pictures a change adds must be stored images of this user that can be drawn. */
const checkPictures = (ctx: ToolContext, board: Board, saved: Board | undefined) =>
  Effect.gen(function* () {
    const known = new Set(saved ? boardMediaIds(saved) : [])
    const added = boardMediaIds(board).filter((id) => !known.has(id))
    if (added.length > MAX_NEW_PICTURES)
      return yield* refuse(`One change may add ${MAX_NEW_PICTURES} pictures at most.`)
    for (const mediaId of added) {
      const file = yield* ctx.reader
        .GetMediaFile({ userId: ctx.userId, mediaId, includeRollout: true, includeStaged: true })
        .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
      if (file === null)
        return yield* refuse(`There is no image ${mediaId}. Use a mediaId from list_assets or generate_image.`)
      if (!SUPPORTED_IMAGE_MIMES.has(file.mime) || file.byteSize > MAX_PICTURE_BYTES)
        return yield* refuse(`Image ${mediaId} can't be used on a map: it must be PNG, JPEG, GIF or WebP, up to 10 MB.`)
    }
  })
const MAX_NEW_PICTURES = 32
const MAX_PICTURE_BYTES = 10 * 1024 * 1024

// --- Maps as text ----------------------------------------------------------------------

const PAGE = 80
const number = (value: number) => String(Math.round(value * 100) / 100)
const pointText = ([x, y]: BoardPoint) => `[${number(x)},${number(y)}]`
const POINTS = 8

const itemLine = (item: BoardItem) => {
  const at = item.x === undefined || item.y === undefined ? null : ([item.x, item.y] as const)
  const points = item.points ?? []
  return [
    `- ${item.id}: ${item.mark ? `${item.kind} (${item.mark})` : item.kind}`,
    item.label ? `“${item.label}”` : "",
    at ? `${itemCell(item)} ${pointText(at)}` : "",
    item.width !== undefined && item.height !== undefined ? `${number(item.width)}×${number(item.height)}` : "",
    item.radius !== undefined ? `radius ${number(item.radius)}` : "",
    points.length
      ? `${points.slice(0, POINTS).map(pointText).join(" ")}${points.length > POINTS ? ` … ${points.length} points` : ""}`
      : "",
    item.kind === "door" ? (item.open ? "open" : "closed") : "",
    item.hidden ? "HIDDEN" : "",
    item.blocksMove === undefined ? "" : `blocksMove=${item.blocksMove}`,
    item.blocksSight === undefined ? "" : `blocksSight=${item.blocksSight}`,
    item.mediaId ? `picture ${item.mediaId}` : "",
    item.detail ? `— ${item.detail.replace(/\s+/g, " ")}` : ""
  ]
    .filter(Boolean)
    .join(" ")
}

const imageText = ({ mediaId, ...at }: BoardImage) =>
  `Background: picture ${mediaId}${Object.keys(at).length ? ` ${JSON.stringify(at)}` : ", over the whole map"}`

const boardHead = (board: Board) =>
  `${board.id} “${board.name}”: ${board.width}×${board.height} cells, ${number(board.scale)} ${board.unit} each`

const boardText = (board: Board, offset: number, limit: number) => {
  const shown = board.items.slice(offset, offset + limit)
  const end = offset + shown.length
  return [
    `${boardHead(board)}, ${board.theme}, grid ${board.grid ? "on" : "off"}`,
    ...(board.background ? [imageText(board.background)] : []),
    ...(board.summary ? [`Summary: ${board.summary}`] : []),
    board.items.length === 0
      ? "No items."
      : shown.length === 0
        ? `No items from ${offset}; it has ${board.items.length}.`
        : `Items ${offset + 1}–${end} of ${board.items.length}, bottom to top:`,
    ...shown.map(itemLine),
    ...(end < board.items.length ? [`More: offset ${end}.`] : [])
  ].join("\n")
}

// --- Parameters ------------------------------------------------------------------------

const boardId = Type.String({ minLength: 1, maxLength: 64 })
const view = Type.Optional(
  Type.Union([Type.Literal("player"), Type.Literal("gm")], { description: "player leaves out what is hidden." })
)
const draftField = (description: string) => Type.Optional(Type.String({ maxLength: 64, description }))
const editFields = {
  set: Type.Optional(
    Type.Object({}, { ...loose, description: "Map fields: name, width, height, scale, unit, grid, theme, background…" })
  ),
  put: Type.Optional(
    Type.Array(Type.Object({ id: boardId, kind: Type.String() }, loose), {
      maxItems: 1500,
      description: "Whole items to add or replace."
    })
  ),
  patch: Type.Optional(
    Type.Array(Type.Object({ id: boardId }, loose), {
      maxItems: 1500,
      description: "Changed fields of items by id; null clears one."
    })
  ),
  drop: Type.Optional(Type.Array(boardId, { maxItems: 1500, description: "Item ids to take off." }))
}

const editOf = (args: Static<typeof editParams> | Static<typeof previewParams>): BoardEdit => ({
  ...(args.set ? { set: { ...args.set } } : {}),
  ...(args.put ? { put: args.put } : {}),
  ...(args.patch ? { patch: args.patch } : {}),
  ...(args.drop ? { drop: args.drop } : {})
})

/** A title of the arguments would show ids, which can give away what is hidden: steps have none. */
const untitled = { titleField: "title", summarize: () => "" } as const

// --- read_board ------------------------------------------------------------------------

const readParams = Type.Object(
  {
    board: Type.Optional(boardId),
    items: Type.Optional(Type.Array(boardId, { maxItems: 100, description: "Give these items exactly, as JSON." })),
    view,
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    help: Type.Optional(Type.Boolean({ description: "How to make maps: every field, with examples." }))
  },
  strict
)

export const readBoardTool: RolloutTool<Static<typeof readParams>> = {
  ...untitled,
  source: import.meta.url,
  id: "read_board",
  label: "Looked at the maps",
  explanation: "Read the story's maps",
  effect: "read",
  description:
    "Read the story's maps: the list, the revision edit_board needs, and one map's items (the shown one by default). Call with help: true before making your first map.",
  parameters: readParams,
  returns: "{revision, active, maps:[{id, name, width, height, items}], board:Board|null}",
  execute: (ctx, args) =>
    safely(
      Effect.gen(function* () {
        if (args.help) return { text: BOARD_HELP }
        const all = yield* mapsFor(ctx)
        const set = args.view === "player" ? asPlayer(all) : all
        const none = args.board === undefined && set.active === null
        const board = none ? null : yield* pick(set, args.board)
        const maps = set.boards.map(({ id, name, width, height, items }) => ({
          id,
          name,
          width,
          height,
          items: items.length
        }))
        const data = { revision: set.revision, active: set.active, maps, board }
        const head = [
          `Revision: ${JSON.stringify(set.revision)}`,
          set.boards.length === 0
            ? "The story has no maps yet."
            : `Maps:\n${set.boards.map((entry) => `- ${boardHead(entry)}, ${entry.items.length} items${entry.id === set.active ? ", SHOWN" : ""}`).join("\n")}`
        ]
        if (args.items) {
          if (!board) return yield* refuse("Name the map with board.")
          const wanted = new Set(args.items)
          const found = board.items.filter((item) => wanted.delete(item.id))
          return {
            data: { ...data, board: { ...board, items: found } },
            text: [
              head[0],
              ...found.map((item) => JSON.stringify(item)),
              ...(wanted.size ? [`Not on ${board.id}: ${[...wanted].join(", ")}`] : [])
            ].join("\n")
          }
        }
        return { data, text: [...head, ...(board ? [boardText(board, args.offset ?? 0, PAGE)] : [])].join("\n\n") }
      })
    )
}

// --- edit_board ------------------------------------------------------------------------

const editParams = Type.Object(
  {
    revision: Type.String({
      maxLength: 200,
      description: 'From read_board or your last edit ("" before the first map).'
    }),
    board: Type.Optional(boardId),
    draft: draftField("Save this preview_board draft; other changes go on top."),
    ...editFields,
    active: Type.Optional(Type.Boolean({ description: "true shows this map to the player, false puts it away." })),
    remove: Type.Optional(Type.Boolean({ description: "Delete this map." }))
  },
  strict
)

export const editBoardTool: RolloutTool<Static<typeof editParams>> = {
  ...untitled,
  source: import.meta.url,
  id: "edit_board",
  label: "Changed the map",
  explanation: "Make and change the story's maps",
  effect: "chat_state",
  description:
    "Make or change a map in one batch: move tokens, open doors, reveal or add things, or show another map. Works on the shown map unless you name one; a new id makes a new map, which stays unseen until active: true. Positions are [x,y] cells from the top left; [0,0] is A1.",
  parameters: editParams,
  returns: "{revision, active, board:id, change}",
  execute: (ctx, args) =>
    safely(
      Effect.gen(function* () {
        if (playerOnly(ctx)) return yield* refuse("A character can look at the map, but not change it.")
        const set = yield* readBoards(ctx)
        if (args.revision !== set.revision)
          return yield* refuse(
            `The maps changed since that revision, so nothing was changed. The revision is now ${JSON.stringify(set.revision)}: look with read_board, then make the change again.`
          )
        const draft = args.draft === undefined ? null : yield* draftOf(ctx, args.draft)
        const id = args.board ?? draft?.board.id ?? set.active
        if (id === null) return yield* refuse("No map is shown. Name one with board.")
        if (draft && draft.board.id !== id)
          return yield* refuse(`That draft is of the map ${draft.board.id}, not ${id}.`)
        const saved = set.boards.find((board) => board.id === id)
        if (draft && draft.base !== boardPrint(saved))
          return yield* refuse(
            `The map ${id} changed after that draft was made. Preview it again from the current map.`
          )
        const edit = editOf(args)
        if (args.remove && (draft || isEdit(edit) || args.active !== undefined))
          return yield* refuse("remove deletes the map; give nothing else with it.")
        if (args.remove && !saved) return yield* refuse(`There is no map ${id}.`)

        let board = draft?.board ?? saved
        if (isEdit(edit)) {
          const edited = editBoard(board, id, edit)
          if ("problem" in edited) return yield* refuse(`${edited.problem} Nothing was changed.`)
          board = edited.board
        }
        if (!board) return yield* refuse(`There is no map ${id}. To make it, give set name, width and height.`)
        const active = args.remove
          ? set.active === id
            ? null
            : set.active
          : args.active === true
            ? id
            : args.active === false && set.active === id
              ? null
              : set.active
        const rewritten = !args.remove && boardPrint(board) !== boardPrint(saved)
        if (!args.remove && !rewritten && active === set.active)
          return yield* refuse("That changes nothing: the map is already so.")
        if (rewritten) yield* checkPictures(ctx, board, saved)

        const shownAfter =
          active === null ? undefined : active === id ? board : set.boards.find((entry) => entry.id === active)
        const change = changeLine({ shown: set.boards.find((entry) => entry.id === set.active) }, { shown: shownAfter })
        // A Resume or a later stage may read this one: no ids, and nothing about what is hidden.
        const receipt = `${change}\nThe maps were saved. Use read_board for the current revision.`
        const next = yield* changeBoard(
          ctx,
          {
            revision: set.revision,
            ...(rewritten ? { board } : {}),
            ...(args.remove ? { remove: id } : {}),
            ...(active !== set.active ? { active } : {})
          },
          receipt
        )
        const hidden = args.remove ? 0 : board.items.filter((item) => item.hidden).length
        return {
          data: { revision: next.revision, active: next.active, board: id, change },
          presentation: { title: change },
          text: [
            change,
            args.remove
              ? `Deleted the map ${id}.`
              : `Saved ${id}: ${board.items.length} items${hidden ? `, ${hidden} hidden from the player` : ""}; ${next.active === id ? "shown" : "not shown"}.`,
            `Revision: ${JSON.stringify(next.revision)}`
          ].join("\n")
        }
      })
    )
}

// --- preview_board ---------------------------------------------------------------------

const previewParams = Type.Object(
  {
    board: Type.Optional(boardId),
    draft: draftField("Start from an earlier draft instead of the saved map."),
    ...editFields,
    view,
    grid: Type.Optional(Type.Boolean({ description: "Numbered grid over the picture. Default true." })),
    size: Type.Optional(
      Type.Integer({ minimum: 256, maximum: 1600, description: "Longest side in pixels. Default 1024." })
    )
  },
  strict
)

export const previewBoardTool: RolloutTool<Static<typeof previewParams>> = {
  ...untitled,
  source: import.meta.url,
  id: "preview_board",
  label: "Previewed a map",
  explanation: "See a map as a picture before using it",
  effect: "read",
  description:
    "See a map as the player would (view: gm adds what is hidden), saved or with changes given as in edit_board. Nothing is saved: changes come back as a draft reference that edit_board can save.",
  parameters: previewParams,
  returns: "{board, view, draft?, width?, height?}",
  execute: (ctx, args) =>
    safely(
      Effect.gen(function* () {
        const edit = editOf(args)
        const changes = isEdit(edit)
        if (playerOnly(ctx) && (changes || args.draft !== undefined))
          return yield* refuse("A character can look at the map, but not change it.")
        const set = yield* mapsFor(ctx)
        const from = args.draft === undefined ? null : yield* draftOf(ctx, args.draft)
        const id = args.board ?? from?.board.id ?? set.active
        if (id === null) return yield* refuse("No map is shown. Name one with board.")
        if (from && from.board.id !== id) return yield* refuse(`That draft is of the map ${from.board.id}, not ${id}.`)
        const saved = set.boards.find((board) => board.id === id)
        let ref = args.draft
        let board: Board
        if (changes) {
          const edited = editBoard(from?.board ?? saved, id, edit)
          if ("problem" in edited) return yield* refuse(edited.problem)
          board = edited.board
          yield* checkPictures(ctx, board, saved)
          // A draft of a draft still replaces the saved map the first one was made from.
          const kept = packDraft(board, from ? from.base : boardPrint(saved))
          if (!(yield* ctx.writer.SaveBoardDraft({ userId: ctx.userId, rolloutId: ctx.rolloutId, ...kept })))
            return yield* refuse(
              `This run has made ${BOARD_DRAFTS} map drafts, the most it may, so no other change can be previewed. Save the best with its draft reference, or change the map with edit_board.`
            )
          ref = kept.ref
        } else board = from?.board ?? (yield* pick(set, id))

        const asGm = args.view === "gm" && !playerOnly(ctx)
        const seen = asGm ? board : publicBoard(board)
        const left = board.items.length - seen.items.length
        const drawn =
          ctx.vision && ctx.media?.boards
            ? yield* ctx.media.boards
                .render(seen, { size: args.size ?? 1024, grid: args.grid ?? true })
                .pipe(Effect.catch(() => Effect.succeed("failed" as const)))
            : null
        const picture = drawn === null || drawn === "failed" ? null : drawn
        const status = [
          `${asGm ? "GM" : "Player"} view of ${boardHead(seen)}, ${seen.items.length} items.`,
          ...(left ? [`${left} hidden from the player ${left === 1 ? "is" : "are"} left out.`] : []),
          ...(drawn === "failed" ? ["The picture couldn't be drawn; the positions below are right."] : []),
          ...(!ctx.vision ? ["This model can't see pictures; use the positions below."] : []),
          ...(picture?.missing.length ? [`These pictures couldn't be drawn: ${picture.missing.join(", ")}.`] : []),
          ...(ref === undefined ? [] : [`Draft: ${ref}. Not saved; edit_board saves it with draft: "${ref}".`])
        ].join("\n")
        return {
          text: picture ? status : `${status}\n\n${boardText(seen, 0, PAGE)}`,
          data: {
            board: id,
            view: asGm ? "gm" : "player",
            ...(ref === undefined ? {} : { draft: ref }),
            ...(picture ? { width: picture.width, height: picture.height } : {})
          },
          ...(picture
            ? {
                images: [{ data: Buffer.from(picture.bytes).toString("base64"), mimeType: picture.mime }],
                imageInfo: [{ width: picture.width, height: picture.height }]
              }
            : {})
        }
      })
    )
}

// --- query_board -----------------------------------------------------------------------

const place = (description: string) =>
  Type.Union([Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), Type.String({ minLength: 1, maxLength: 64 })], {
    description
  })
const queryParams = Type.Object(
  {
    from: place('An item id, a cell ("C4") or [x,y].'),
    to: place("The same."),
    board: Type.Optional(boardId),
    draft: draftField("Measure this draft instead."),
    diagonal: Type.Optional(Type.Boolean({ description: "Let the route step diagonally. Default false." })),
    ignore: Type.Optional(Type.Array(boardId, { maxItems: 100, description: "Items that don't block." })),
    view
  },
  strict
)

/** The position a cell's name gives: C4 is [2,3]. */
const cellAt = (text: string): BoardPoint | null => {
  const found = /^([A-Za-z]{1,2})([1-9]\d{0,2})$/.exec(text.trim())
  if (!found) return null
  const column = [...found[1]!.toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0)
  return [column - 1, Number(found[2]) - 1]
}

const positionOf = (board: Board, value: string | ReadonlyArray<number>) =>
  Effect.suspend((): Effect.Effect<{ at: BoardPoint; id: string | null }, Refused> => {
    if (typeof value !== "string") return Effect.succeed({ at: [value[0]!, value[1]!] as BoardPoint, id: null })
    const item = board.items.find((entry) => entry.id === value)
    if (item) {
      if (item.x === undefined || item.y === undefined)
        return refuse(`${item.id} is a ${item.kind} without one position. Give a cell instead.`)
      // A rect's x and y are its first cell.
      const middle = (size: number | undefined) => (item.kind === "rect" ? ((size ?? 1) - 1) / 2 : 0)
      const inside = (n: number, size: number) => Math.min(size - 1, Math.max(0, n))
      const at: BoardPoint = [
        inside(item.x + middle(item.width), board.width),
        inside(item.y + middle(item.height), board.height)
      ]
      return Effect.succeed({ at, id: item.id })
    }
    const at = cellAt(value)
    return at ? Effect.succeed({ at, id: null }) : refuse(`${board.id} has no item or cell ${value.slice(0, 64)}.`)
  })

const STEPS = 60

export const queryBoardTool: RolloutTool<Static<typeof queryParams>> = {
  ...untitled,
  source: import.meta.url,
  id: "query_board",
  label: "Measured on the map",
  explanation: "Measure distance, sight and routes on a map",
  effect: "read",
  description:
    "Measure between two places on a map: the straight distance, whether anything blocks sight and what, and the shortest route around obstacles. Rules such as speed or cover are yours. Counts hidden items unless view is player.",
  parameters: queryParams,
  returns: "{from:[x,y], to:[x,y], distance, clear, blockers:[id], path:[[x,y]]|null, length:number|null, unit}",
  execute: (ctx, args) =>
    safely(
      Effect.gen(function* () {
        const whole =
          args.draft === undefined
            ? yield* pick(yield* mapsFor(ctx), args.board)
            : (yield* draftOf(ctx, args.draft)).board
        if (args.board !== undefined && whole.id !== args.board)
          return yield* refuse(`That draft is of the map ${whole.id}, not ${args.board}.`)
        const board = args.view === "player" ? publicBoard(whole) : whole
        const from = yield* positionOf(board, args.from)
        const to = yield* positionOf(board, args.to)
        if (!ctx.media?.boards) return yield* refuse("Maps can't be measured in this run.")
        const result = yield* ctx.media.boards.query(board, {
          from: from.at,
          to: to.at,
          diagonal: args.diagonal ?? false,
          // What is measured from or to doesn't stand in its own way.
          ignore: [...(args.ignore ?? []), ...[from.id, to.id].filter((id) => id !== null)]
        })
        if ("problem" in result) return yield* refuse(`${result.problem}.`)
        const items = new Map(board.items.map((item) => [item.id, item]))
        const blocker = (id: string) => {
          const item = items.get(id)!
          return `${id}${item.label ? ` “${item.label}”` : ` (${item.mark ?? item.kind})`}${item.hidden ? " HIDDEN" : ""}`
        }
        const length = (n: number) => `${number(n)} ${board.unit}`
        const { path } = result
        const cells = path?.map(cellName) ?? []
        return {
          data: { from: from.at, to: to.at, ...result, unit: board.unit },
          text: [
            `${cellName(from.at)} to ${cellName(to.at)} on ${board.id}: ${length(result.distance)} in a straight line.`,
            result.clear
              ? "Sight is clear."
              : `Sight is blocked by ${result.blockers.slice(0, 20).map(blocker).join(", ")}.`,
            path === null
              ? "There is no route."
              : `Shortest route: ${length(result.length!)}, ${args.diagonal ? "diagonal steps allowed" : "no diagonal steps"}: ${cells.slice(0, STEPS).join(" ")}${cells.length > STEPS ? ` … ${cells.at(-1)}` : ""}`
          ].join("\n")
        }
      })
    )
}

export const boardTools: ReadonlyArray<RolloutTool<never>> = [
  readBoardTool,
  editBoardTool,
  previewBoardTool,
  queryBoardTool
] as ReadonlyArray<RolloutTool<never>>
