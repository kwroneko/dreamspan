// What one actor may use now, as levels that can be compared, so that its scratch is cleared when
// some of it is taken away and by nothing else (spec/JAVASCRIPT.md §8, scratchActors.ts).
import { Effect } from "effect"
import type { Reader } from "../../db/Database.ts"
import { type PermitDeps, readMcpAccess } from "../approvals.ts"
import { type LibraryClass, libraryClassIds, libraryClassMode, resolveMode } from "../capabilities.ts"
import type { RolloutTool } from "../tools.ts"

/** The run's own permit, so that this and its calls go by the same grants, servers and live bindings. */
export type ScratchPermit = Omit<PermitDeps, "reader" | "writer">

export interface ScratchActorAccess {
  readonly permit: ScratchPermit
  /** Every tool its scripts can call. What none of them needs doesn't matter to it. */
  readonly tools: ReadonlyArray<Pick<RolloutTool<never>, "capability" | "requiredCapabilities" | "gatedBy" | "mcp">>
  /** The workshop's assistant card, whose own "Allow always" counts for the library. */
  readonly card?: string | null
}

/** By what it is for; anything absent is off. */
type Access = ReadonlyMap<string, number>
const LEVELS = { off: 0, ask: 1, allow: 2 } as const

/** Asking first where it was allowed, or viewing where it could edit, is less too. */
export const isReduced = (before: Access, now: Access): boolean => {
  for (const [key, level] of before) if ((now.get(key) ?? 0) < level) return true
  return false
}

export const readAccess = Effect.fnUntraced(function* (
  reader: Reader["Service"],
  { permit, tools, card }: ScratchActorAccess
) {
  const { registries, rolloutId } = permit
  const userId = permit.userId as never
  const chatId = permit.chatId as never
  const access = new Map<string, number>()
  if ((yield* reader.GetPasswordHash({ userId })) === null) return access
  access.set("account", 1)

  const capabilities = new Set(
    tools.flatMap(({ capability, requiredCapabilities = [] }) =>
      capability === undefined ? requiredCapabilities : [capability, ...requiredCapabilities]
    )
  )
  // Settings of a capability's tools, such as the internet for commands.
  for (const { id, alongside } of registries.workshopCapabilities.list())
    if (alongside !== undefined && capabilities.has(alongside)) capabilities.add(id)
  if (capabilities.size > 0) {
    const grants = new Map(
      (yield* reader.WorkshopGrants({ userId, chatId, now: Date.now() })).map((g) => [g.capability, g.mode])
    )
    for (const id of capabilities) access.set(id, LEVELS[resolveMode(registries, grants, id, "read")])
  }
  if (capabilities.has("files") || capabilities.has("commands"))
    for (const share of yield* reader.FileSharesGrantedTo({ userId }))
      if (share.suspendedAt === null)
        // Another folder at the same share is another thing to have access to.
        access.set(`share:${share.id}:${share.inode}:${share.birthMs}`, share.mode === "edit" ? 2 : 1)

  const classes = new Set(tools.flatMap(({ gatedBy = [] }) => gatedBy.filter((id) => libraryClassIds.includes(id))))
  if (classes.size > 0) {
    const found = yield* reader.LibraryAccess({
      userId,
      chatId,
      rolloutId,
      // Only how the classes stand is wanted, not what is in view.
      forkId: null,
      leafSlotId: null,
      entities: [],
      refs: [],
      card: card ?? null
    })
    for (const id of classes) access.set(id, LEVELS[libraryClassMode(registries, found, id as LibraryClass)])
  }

  const servers = tools.flatMap(({ mcp }) => (mcp ? [mcp] : []))
  if (servers.length > 0) {
    const standing = yield* readMcpAccess({ ...permit, reader })
    for (const ref of servers)
      access.set(`mcp:${ref.connection}:${ref.tool}`, standing(ref).standing === "allowed" ? 1 : 0)
  }
  return access
})
