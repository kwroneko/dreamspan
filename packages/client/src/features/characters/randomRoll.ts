// In-memory session store for "Random card" rolls from the user's collection: remembers the
// filtered pool, seen order and current index so the pending chat's roll bar can step Previous
// and Roll again without repeats until the whole pool has been visited.
import type { EntityId } from "@dreamspan/shared/chat.ts"

export interface CollectionRollView {
  readonly id: string
  readonly label: string
  readonly poolSize: number
  readonly index: number
  readonly current: EntityId
  readonly canPrevious: boolean
  readonly canNext: boolean
}

interface Session {
  readonly id: string
  readonly label: string
  readonly pool: ReadonlyArray<EntityId>
  /** Cards visited in order so Previous steps back accurately. */
  history: Array<EntityId>
  /** Remaining unseen cards in the current shuffle cycle. */
  remaining: Array<EntityId>
  index: number
}

const sessions = new Map<string, Session>()
const listeners = new Set<() => void>()
let version = 0

const emit = () => {
  version++
  for (const listener of listeners) listener()
}

const shuffle = (items: ReadonlyArray<EntityId>): Array<EntityId> => {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = copy[i]!
    copy[i] = copy[j]!
    copy[j] = tmp
  }
  return copy
}

const MAX_SESSIONS = 24

/** Starts a new random roll over `pool` (deduplicated) and returns its id and first pick. */
export const startCollectionRoll = (
  pool: ReadonlyArray<EntityId>,
  label: string
): { readonly id: string; readonly entityId: EntityId } | null => {
  const unique = [...new Set(pool)]
  if (unique.length === 0) return null
  const shuffled = shuffle(unique)
  const first = shuffled.shift()!
  const id = Math.random().toString(36).slice(2, 10)
  sessions.set(id, { id, label, pool: unique, history: [first], remaining: shuffled, index: 0 })
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest !== undefined) sessions.delete(oldest)
  }
  emit()
  return { id, entityId: first }
}

const toView = (session: Session): CollectionRollView => ({
  id: session.id,
  label: session.label,
  poolSize: session.pool.length,
  index: session.index,
  current: session.history[session.index]!,
  canPrevious: session.index > 0,
  canNext: session.pool.length > 1
})

export const getCollectionRoll = (id: string | null | undefined): CollectionRollView | null => {
  if (!id) return null
  const session = sessions.get(id)
  return session ? toView(session) : null
}

/** Moves to the previous or next rolled card; reshuffles cleanly when a cycle finishes. */
export const stepCollectionRoll = (id: string, direction: "next" | "prev"): EntityId | null => {
  const session = sessions.get(id)
  if (!session) return null
  if (direction === "prev") {
    if (session.index <= 0) return null
    session.index -= 1
    emit()
    return session.history[session.index]!
  }
  if (session.index < session.history.length - 1) {
    session.index += 1
    emit()
    return session.history[session.index]!
  }
  if (session.pool.length <= 1) return null
  if (session.remaining.length === 0) {
    const current = session.history[session.index]!
    const fresh = shuffle(session.pool.filter((item) => item !== current))
    if (fresh.length === 0) return null
    session.remaining = fresh
  }
  const next = session.remaining.shift()!
  session.history.push(next)
  session.index = session.history.length - 1
  emit()
  return next
}

export const clearCollectionRoll = (id: string) => {
  if (sessions.delete(id)) emit()
}

export const subscribeCollectionRoll = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const collectionRollVersion = () => version
