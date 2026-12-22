// Whether the file a picture came from is still there as it was read (db/imageSource.ts). Whether the
// account may open its folder is the file tools' to say first (agent/tools/files.ts, storyFiles.ts).
import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import type { FolderIdentity } from "../db/imageSource.ts"
import { HostFolderRefusal } from "./hostFolders.ts"
import { FilePathRefused, readRegularFile } from "./safePath.ts"
import { birthOf } from "./sharedFolders.ts"

/** The most a file tool reads of a picture it shows. */
export const PICTURE_MAX_BYTES = 5 * 2 ** 20

export const folderIdentity = (info: Stats): FolderIdentity => ({
  inode: info.ino,
  device: info.dev,
  birthMs: birthOf(info)
})

export const isFolder = (folder: FolderIdentity, info: Stats | null) =>
  info !== null &&
  info.isDirectory() &&
  info.ino === folder.inode &&
  info.dev === folder.device &&
  (folder.birthMs === null || folder.birthMs === birthOf(info))

const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP"])
/** Nothing is at the path any more, or something the app doesn't open. Any other failure proves nothing. */
export const isGone = (error: unknown) =>
  error instanceof FilePathRefused || GONE.has((error as NodeJS.ErrnoException | undefined)?.code ?? "")

/** For a `catch`: null where the path is gone (`isGone`). Any other failure stays one. */
export const nullIfGone = (error: unknown): null => {
  if (isGone(error)) return null
  throw error
}

/** The same for `HostFolders.check`, whose refusal names in `cause` what it couldn't open. */
export const nullIfRefused = (error: unknown): null =>
  error instanceof HostFolderRefusal && error.cause === undefined
    ? null
    : nullIfGone(error instanceof HostFolderRefusal ? error.cause : error)

/** Whether the no-follow walk still finds exactly these bytes there. Fails where the file can't be read. */
export const holdsPicture = async (root: string, segments: ReadonlyArray<string>, sha256: string): Promise<boolean> => {
  try {
    const { bytes, truncated } = await readRegularFile(root, segments, PICTURE_MAX_BYTES)
    return !truncated && createHash("sha256").update(bytes).digest("hex") === sha256
  } catch (error) {
    if (isGone(error)) return false
    throw error
  }
}
