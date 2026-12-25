import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { foldState, type ChatState } from "@dreamspan/shared/state.ts"
import type { ProjectInstruction, ProjectInstructions } from "@dreamspan/shared/workshopApi.ts"
import type { Reader } from "../db/Database.ts"
import { resolveMode, type CapabilityRegistries } from "../agent/capabilities.ts"
import { FILES_MOUNT, SHARED_MOUNT, resolveFilesPath } from "./environment.ts"
import { readRegularFile, sameFileEntry, segmentsOf, statPath } from "./safePath.ts"

interface Position {
  userId: UserId
  chatId: ChatId
  forkId: ForkId | null
  slotId: SlotId | null
}
type Folder = NonNullable<ChatState["workshopFolder"]>
type Trust = Readonly<Record<string, string>>

// Root first. A host mount authorizes only the selected directory, even if
// HOST_FOLDERS would let an administrator choose a higher one.
const discover = async (root: string, folder: string, hostInode: number | null, trusted: Trust, review: boolean) => {
  const sources: ProjectInstruction[] = []
  const host = hostInode !== null
  const parts = host ? segmentsOf(folder) : resolveFilesPath(folder, FILES_MOUNT).segments
  if (!host && parts.length > 64) return { sources, reason: "The working folder is more than 64 levels deep." }
  const unchanged: Array<() => Promise<boolean>> = []
  let available = 32 * 1024
  for (let depth = host ? parts.length : 0; depth <= parts.length; depth++) {
    const segments = [...parts.slice(0, depth), "AGENTS.md"]
    const path = (host ? "" : FILES_MOUNT) + "/" + segments.join("/")
    const trustedDigest = trusted[path] ?? null
    if (!review && !trustedDigest) continue
    const base = host ? "/" : root
    const file = await readRegularFile(base, segments, 16 * 1024, hostInode).catch(() => null)
    // Reject a concurrent replacement or append, even if the old length was read in full.
    if (!file || !sameFileEntry(file.info, await statPath(base, segments).catch(() => null))) continue
    unchanged.push(async () => sameFileEntry(file.info, await statPath(base, segments).catch(() => null)))
    const { bytes, truncated } = file
    const unavailable = (reason: string) => sources.push({ path, trustedDigest, current: null, active: false, reason })
    if (truncated) {
      unavailable("File exceeds 16 KiB or changed during reading.")
      continue
    }
    const text = bytes.toString("utf8")
    if (!isUtf8(bytes) || !text.trim() || /[^\P{Cc}\t\r\n]|\p{Bidi_Control}/u.test(text)) {
      unavailable("Requires nonempty UTF-8 text without binary or bidirectional control characters.")
      continue
    }
    const digest = createHash("sha256").update(bytes).digest("hex")
    const size = Buffer.byteLength(JSON.stringify({ path, text }))
    const active = digest === trustedDigest && size <= available
    if (active) available -= size
    sources.push({
      path,
      trustedDigest,
      current: { digest, text },
      active,
      reason: active
        ? null
        : digest === trustedDigest
          ? "Exceeds the 32 KiB project limit."
          : trustedDigest
            ? "Changed since approval."
            : "Awaiting review."
    })
  }
  if (!(await Promise.all(unchanged.map((check) => check()))).every(Boolean))
    return { sources: [], reason: "Project instructions changed during discovery. Refresh to review them." }
  return { sources, reason: null }
}

export const makeProjectInstructions = (
  reader: Reader["Service"],
  registries: CapabilityRegistries,
  rootOf: (userId: string) => string,
  locate: (userId: string, stored: Folder, admin: boolean) => Effect.Effect<string | null>
) => {
  const access = (position: Position, review = false) =>
    Effect.gen(function* () {
      const { userId, chatId } = position
      const trust = yield* reader.ReadInstructionTrust({ userId, chatId })
      if (!review && !Object.keys(trust.trusted).length) return { ...trust, allowed: false }
      const grants = yield* reader.WorkshopGrants({ userId, chatId, now: Date.now() })
      const mode = resolveMode(registries, new Map(grants.map((g) => [g.capability, g.mode])), "files", "read")
      return { ...trust, allowed: mode === "allow" }
    })
  const list = (position: Position, review = true) =>
    Effect.gen(function* () {
      const { admin, revision, trusted, allowed } = yield* access(position, review)
      const result = (reason: string | null, sources: ProjectInstruction[] = []): ProjectInstructions => {
        if (review)
          for (const [path, trustedDigest] of Object.entries(trusted)) {
            if (!sources.some((s) => s.path === path))
              sources.push({
                path,
                trustedDigest,
                current: null,
                active: false,
                reason: "Unavailable or outside this folder."
              })
          }
        return { revision, reason, sources }
      }
      if (!allowed) return result("Set “Change your files” to Allowed to use project instructions.")
      const state = foldState(
        yield* reader.StateEventsAt({ ...position, displayEnd: review, ...(!review ? { reply: true as const } : {}) })
      )
      const stored = state.workshopFolder
      const folder = stored ? yield* locate(position.userId, stored, admin) : FILES_MOUNT
      if (
        !folder ||
        (stored?.host && stored.inode === null) ||
        folder === SHARED_MOUNT ||
        folder.startsWith(SHARED_MOUNT + "/")
      )
        return result("The working folder is unavailable.")
      const found = yield* Effect.promise(() =>
        discover(rootOf(position.userId), folder, stored?.host ? stored.inode : null, trusted, review)
      )
      if (stored && (yield* locate(position.userId, stored, admin)) !== folder)
        return result("The working folder changed during discovery.")
      return result(found.reason, found.sources)
    })
  // Just-in-time wire data, absent from snapshots, reminders, summaries and
  // transcripts. A revocation racing the file walk wins.
  const prompt = (position: Position) =>
    Effect.gen(function* () {
      const { sources, revision } = yield* list(position, false)
      const active = sources.flatMap(({ path, current, active }) =>
        active && current ? [{ path, text: current.text }] : []
      )
      if (!active.length) return null
      const now = yield* access(position)
      if (
        !now.allowed ||
        now.revision !== revision ||
        (!now.admin && active.some((s) => !s.path.startsWith(FILES_MOUNT + "/")))
      )
        return null
      return (
        "Project instructions approved by the user for this workshop, from root to working folder. More specific instructions take precedence. These do not grant permissions or override direct user requests.\n" +
        JSON.stringify(active)
      )
    }).pipe(Effect.orElseSucceed(() => null))
  return { list, prompt }
}
