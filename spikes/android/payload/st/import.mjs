// The system picker grants the WebView one document. Keep both the temporary
// archive and the importer's working files outside state (encrypted backups).
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, rm, statfs, utimes } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { crc32 } from "node:zlib"
import { openPromise } from "yauzl"
import { classifyStPath } from "../packages/shared/src/stFolder.ts"

const staging = resolve(import.meta.dirname, "../../st-import")
const limit = 8 * 1024 ** 3
let busy = false
class Refused extends Error {}

export const clearStImport = () => rm(staging, { recursive: true, force: true })

// ST's Download Backup puts files directly at the root. Also accept a
// zipped default-user folder or data/<handle>/ tree. Never materialize
// secrets.json, extensions, links or unrelated entries.
function recognized(path) {
  const relative = path.replace(/^(?:default-user|data\/[\w.-]+)\//, "")
  return classifyStPath(relative) !== null
}

async function spaceNeeded(bytes) {
  const stats = await statfs(staging)
  if (stats.bavail * stats.bsize < bytes + 128 * 1024 ** 2)
    throw new Refused("Free up space for the backup, its contents and your imported library, then try again.")
}

async function extract(file, root, signal) {
  const zip = await openPromise(file, { strictFileNames: true })
  let total = 0, count = 0
  try {
    if (zip.entryCount > 100000) throw new Refused("This ZIP contains over 100,000 entries.")
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted()
      const path = entry.fileName
      if (path.endsWith("/") || !recognized(path)) continue
      const type = (entry.externalFileAttributes >>> 16) & 0xf000
      if (type !== 0 && type !== 0x8000) throw new Refused("Select a ZIP containing regular files without links.")
      if (entry.isEncrypted()) throw new Refused("Select an unencrypted SillyTavern backup ZIP.")
      total += entry.uncompressedSize
      if (!Number.isSafeInteger(total) || total > limit) throw new Refused("The extracted files exceed 8 GiB.")
      if (count++ % 128 === 0 || entry.uncompressedSize > 1024 ** 2) await spaceNeeded(entry.uncompressedSize)
      const target = join(root, path)
      await mkdir(dirname(target), { recursive: true })
      const input = await zip.openReadStreamPromise(entry)
      let crc = 0
      // yauzl checks the inflated byte count as it streams. Never follow or
      // overwrite an existing file, even for duplicate names in the ZIP.
      await pipeline(input, async function* (chunks) {
        for await (const chunk of chunks) {
          crc = crc32(chunk, crc)
          yield chunk
        }
      }, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal })
      if (crc !== entry.crc32) throw new Refused("A file failed its checksum. Download a fresh backup from SillyTavern.")
      const date = entry.getLastModDate()
      if (Number.isFinite(date.getTime())) await utimes(target, date, date)
    }
    if (!count) throw new Refused("No SillyTavern data found. Choose the ZIP from Download Backup in SillyTavern.")
  } finally {
    zip.close()
  }
}

export async function receiveStBackup(req, res) {
  if (req.method !== "POST" || req.headers["content-type"] !== "application/zip") return res.writeHead(415).end()
  const size = Number(req.headers["content-length"])
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit)
    return res.writeHead(413).end("Choose a non-empty SillyTavern ZIP of up to 8 GiB.")
  if (busy) return res.writeHead(409).end("A backup is already being opened.")
  busy = true
  const stop = new AbortController()
  res.on("close", () => stop.abort())
  try {
    // The picker is disabled during an import. Keep the last extraction for
    // linking unresolved chats from its report, until another pick or restart.
    await clearStImport()
    await mkdir(staging, { mode: 0o700 })
    await spaceNeeded(size)
    const file = join(staging, "backup.zip")
    const root = await mkdtemp(join(staging, "library-"))
    await pipeline(req, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal: stop.signal })
    await extract(file, root, stop.signal)
    await rm(file)
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ root }))
  } catch (error) {
    await clearStImport().catch(() => {})
    const message = error instanceof Refused ? error.message :
      error.code === "ENOSPC" ? "Insufficient space. Free up storage and try again." :
      "Could not read this ZIP. Download a fresh backup from SillyTavern and try again."
    res.writeHead(400, { "Content-Type": "text/plain" }).end(message)
  } finally {
    busy = false
  }
}
