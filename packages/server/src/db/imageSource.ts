// Which file a tool read a picture from (spec/JAVASCRIPT.md §4): what the tool was allowed to open
// then, named so that the same tool can say later whether it still is. For the host alone: no script,
// model, Step or export is given one, and none is ever made from a call's arguments or text.
//
// `file` is the path below the folder that gave access. `sha256` is of the bytes that were read.
import { Schema } from "effect"

const Path = Schema.Array(Schema.String)

/** What tells a folder from another one later at its path. `birthMs` is null where the filesystem has none. */
export const FolderIdentity = Schema.Struct({
  inode: Schema.Number,
  device: Schema.Number,
  birthMs: Schema.NullOr(Schema.Number)
})
export type FolderIdentity = typeof FolderIdentity.Type

export const ImageSource = Schema.Union([
  /** The account's own Files, by the /files path. */
  Schema.Struct({ kind: Schema.Literal("files"), accountId: Schema.String, path: Schema.String }),
  /** A copy the account attached to a message. */
  Schema.Struct({ kind: Schema.Literal("attachment"), accountId: Schema.String, mediaId: Schema.String }),
  /** The app's own source. */
  Schema.Struct({ kind: Schema.Literal("app"), file: Path, sha256: Schema.String }),
  /** A folder another account shares: the share itself, and the folder it was for. */
  Schema.Struct({
    kind: Schema.Literal("share"),
    accountId: Schema.String,
    shareId: Schema.String,
    ownerId: Schema.String,
    folder: FolderIdentity,
    file: Path,
    sha256: Schema.String
  }),
  /** An admin's working folder on the server, outside Files. */
  Schema.Struct({
    kind: Schema.Literal("host"),
    accountId: Schema.String,
    path: Schema.String,
    folder: FolderIdentity,
    file: Path,
    sha256: Schema.String
  }),
  /** The reference folder attached to a story. It may move inside Files, so its path isn't named. */
  Schema.Struct({
    kind: Schema.Literal("reference"),
    accountId: Schema.String,
    folder: FolderIdentity,
    file: Path,
    sha256: Schema.String
  })
])
export type ImageSource = typeof ImageSource.Type
