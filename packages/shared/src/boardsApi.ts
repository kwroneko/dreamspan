// Story maps on the wire (spec/BOARDS.md): the schemas of the documents `board.ts` describes, what
// refuses a change, and the client's RPCs. What a document may hold (sizes, coordinates, ids) is
// `boardEngine.ts`'s to say; the server checks each new document before it is saved. A group of its
// own, as functionsApi.ts is (TS2589).
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { type Board, BOARD_KINDS, BOARD_MARKS, BOARD_THEMES, type BoardChange, type BoardSet } from "./board.ts"
import { ChatId, ForkId, SlotId } from "./chatPosition.ts"
import { NotFound, ServerError } from "./errors.ts"

const optional = <S extends Schema.Top>(schema: S) => Schema.optionalKey(schema)

const BoardImage = Schema.Struct({
  mediaId: Schema.String,
  x: optional(Schema.Finite),
  y: optional(Schema.Finite),
  width: optional(Schema.Finite),
  height: optional(Schema.Finite),
  rotation: optional(Schema.Finite),
  opacity: optional(Schema.Finite)
})

const BoardItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(BOARD_KINDS),
  x: optional(Schema.Finite),
  y: optional(Schema.Finite),
  width: optional(Schema.Finite),
  height: optional(Schema.Finite),
  radius: optional(Schema.Finite),
  points: optional(Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite]))),
  label: optional(Schema.String),
  detail: optional(Schema.String),
  mark: optional(Schema.Literals(BOARD_MARKS)),
  fill: optional(Schema.String),
  stroke: optional(Schema.String),
  weight: optional(Schema.Finite),
  opacity: optional(Schema.Finite),
  mediaId: optional(Schema.String),
  hidden: optional(Schema.Boolean),
  open: optional(Schema.Boolean),
  blocksMove: optional(Schema.Boolean),
  blocksSight: optional(Schema.Boolean)
})

const BoardDocument = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
  grid: Schema.Boolean,
  scale: Schema.Finite,
  unit: Schema.String,
  theme: Schema.Literals(BOARD_THEMES),
  background: optional(BoardImage),
  items: Schema.Array(BoardItem),
  summary: optional(Schema.String)
}) satisfies Schema.Codec<Board>

/** Every map at one position, hidden pieces included: only the owner's, and never a player view. */
export const BoardSetSchema = Schema.Struct({
  revision: Schema.String,
  active: Schema.NullOr(Schema.String),
  boards: Schema.Array(BoardDocument)
}) satisfies Schema.Codec<BoardSet>

export const BoardChangeSchema = Schema.Struct({
  revision: Schema.String,
  board: optional(BoardDocument),
  remove: optional(Schema.String),
  active: optional(Schema.NullOr(Schema.String))
}) satisfies Schema.Codec<BoardChange>

/**
 * A change that wasn't made. `stale`: the maps, or the message they were shown at, changed since;
 * `currentRevision` is what stands at the end of the branch, or for an agent at its own reply.
 */
export class BoardRefused extends Schema.TaggedError<BoardRefused>()("BoardRefused", {
  reason: Schema.Literals(["stale", "missing", "invalid", "limit", "read_only"]),
  message: Schema.String,
  currentRevision: Schema.optionalKey(Schema.String)
}) {}

/** A story as shown: the branch (null: the chat's current one) and the last message shown on it. */
const Position = {
  chatId: ChatId,
  forkId: Schema.NullOr(ForkId),
  leafSlotId: Schema.NullOr(SlotId)
}

export class BoardsApi extends RpcGroup.make(
  /** The maps as they stood at a message of the branch. */
  Rpc.make("GetBoards", {
    payload: Position,
    success: BoardSetSchema,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** `leafSlotId` must still be the last message the branch shows; answers with the maps after it. */
  Rpc.make("ChangeBoard", {
    payload: { ...Position, change: BoardChangeSchema },
    success: BoardSetSchema,
    error: Schema.Union([NotFound, BoardRefused, ServerError])
  })
) {}
