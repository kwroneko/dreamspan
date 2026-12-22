// A long list of functions read a page at a time: the groups with their counts first, then the
// functions of each group opened, or of a search (which the server ranks, so it isn't grouped).
// A refresh reads again as much as was loaded and swaps it in, so nothing blinks or jumps.
import type { AppError } from "../../errors.ts"
import type { ActionResult } from "../../actions.tsx"

const PAGE = 50
const MAX_PAGE = 100

export interface ListAsk {
  readonly query?: string
  readonly group?: string | null
  readonly offset?: number
  readonly limit?: number
}
export interface ListPage<T> {
  readonly items: ReadonlyArray<T>
  readonly total: number
  readonly groups: ReadonlyArray<{ readonly group: string | null; readonly count: number }>
  readonly nextOffset: number | null
}

/** One run of rows: a group's, or a search's. */
export interface Section {
  readonly key: string
  readonly ask: Pick<ListAsk, "query" | "group">
}
export const groupSection = (group: string | null): Section => ({ key: JSON.stringify([group]), ask: { group } })
export const searchSection = (query: string): Section => ({ key: `?${query}`, ask: { query } })

interface Loaded<T> {
  readonly section: Section
  readonly items: ReadonlyArray<T>
  readonly nextOffset: number | null
  readonly pending: boolean
  readonly error: AppError | null
}
export interface PagesState<T> {
  /** Null until the first read. */
  readonly groups: ListPage<T>["groups"] | null
  readonly total: number
  readonly error: AppError | null
  readonly sections: ReadonlyMap<string, Loaded<T>>
}

export class FunctionPages<T> {
  private state: PagesState<T> = { groups: null, total: 0, error: null, sections: new Map() }
  private readonly listeners = new Set<() => void>()
  /** The newest read of each section ("": of the groups); an older one's answer is dropped. */
  private readonly reads = new Map<string, number>()
  private readonly read: (ask: ListAsk) => Promise<ActionResult<ListPage<T>>>
  private readonly itemKey: (item: T) => string
  constructor(read: (ask: ListAsk) => Promise<ActionResult<ListPage<T>>>, itemKey: (item: T) => string) {
    this.read = read
    this.itemKey = itemKey
  }
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly snapshot = () => this.state
  private update(change: Partial<PagesState<T>>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener()
  }
  private put(section: Section, change: Partial<Loaded<T>>) {
    const before = this.state.sections.get(section.key) ?? {
      section,
      items: [],
      nextOffset: null,
      pending: false,
      error: null
    }
    this.update({ sections: new Map(this.state.sections).set(section.key, { ...before, ...change }) })
  }
  private begin(key: string) {
    const turn = (this.reads.get(key) ?? 0) + 1
    this.reads.set(key, turn)
    return () => this.reads.get(key) === turn
  }

  private async overview() {
    const latest = this.begin("")
    const result = await this.read({ limit: 1 })
    if (!latest()) return
    if (result.ok) this.update({ groups: result.value.groups, total: result.value.total, error: null })
    else this.update({ error: result.error })
  }

  /** Reads a section from its start until it has `count` rows. */
  private async fill(section: Section, count: number) {
    const latest = this.begin(section.key)
    this.put(section, { pending: true, error: null })
    const items = new Map<string, T>()
    let offset: number | null = 0
    while (offset !== null && items.size < count) {
      const limit: number = Math.min(MAX_PAGE, Math.max(PAGE, count - items.size))
      const result: ActionResult<ListPage<T>> = await this.read({ ...section.ask, offset, limit })
      if (!latest()) return
      if (!result.ok) return this.put(section, { pending: false, error: result.error })
      for (const item of result.value.items) items.set(this.itemKey(item), item)
      offset = result.value.nextOffset
    }
    this.put(section, { items: [...items.values()], nextOffset: offset, pending: false })
  }

  /** The first page of a section shown for the first time. A new search drops the one before it. */
  readonly show = (section: Section) => {
    if (section.ask.query !== undefined) {
      const kept = new Map(this.state.sections)
      for (const [key, { section: other }] of this.state.sections) {
        if (key === section.key || other.ask.query === undefined) continue
        kept.delete(key)
        this.begin(key) // An answer still on its way is dropped.
      }
      if (kept.size < this.state.sections.size) this.update({ sections: kept })
    }
    if (!this.state.sections.has(section.key)) void this.fill(section, PAGE)
  }

  readonly more = async (section: Section) => {
    const before = this.state.sections.get(section.key)
    if (!before || before.pending || before.nextOffset === null) return
    const latest = this.begin(section.key)
    this.put(section, { pending: true, error: null })
    const result = await this.read({ ...section.ask, offset: before.nextOffset, limit: PAGE })
    if (!latest()) return
    if (!result.ok) return this.put(section, { pending: false, error: result.error })
    const items = new Map(before.items.map((item) => [this.itemKey(item), item]))
    for (const item of result.value.items) items.set(this.itemKey(item), item)
    this.put(section, { items: [...items.values()], nextOffset: result.value.nextOffset, pending: false })
  }

  /** Something changed on the server: everything loaded is read again. Also how a failed read is retried. */
  readonly refresh = async () => {
    const loaded = [...this.state.sections.values()]
    await Promise.all([
      this.overview(),
      ...loaded.map(({ section, items }) => this.fill(section, Math.max(PAGE, items.length)))
    ])
  }
}

export type ListRow<T> =
  | {
      readonly kind: "group"
      readonly key: string
      readonly group: string | null
      readonly count: number
      readonly open: boolean
    }
  | { readonly kind: "item"; readonly key: string; readonly item: T }
  | { readonly kind: "loading"; readonly key: string }
  | {
      readonly kind: "more"
      readonly key: string
      readonly section: Section
      readonly page: number
      readonly pending: boolean
    }
  | { readonly kind: "error"; readonly key: string; readonly error: AppError }

/** Below this many functions every group starts open. */
const OPEN_ALL = 60

/** The sections on screen: the search's, or each open group's. */
export const openSections = <T>(
  state: PagesState<T>,
  query: string,
  toggled: ReadonlyMap<string, boolean>
): ReadonlyArray<Section> =>
  query !== ""
    ? [searchSection(query)]
    : (state.groups ?? [])
        .map(({ group }) => groupSection(group))
        .filter(({ key }) => toggled.get(key) ?? (state.total <= OPEN_ALL || state.groups!.length === 1))

export const listRows = <T>(
  state: PagesState<T>,
  query: string,
  toggled: ReadonlyMap<string, boolean>,
  itemKey: (item: T) => string
): ReadonlyArray<ListRow<T>> => {
  const open = new Map(openSections(state, query, toggled).map((section) => [section.key, section]))
  const rowsOf = (section: Section): ReadonlyArray<ListRow<T>> => {
    const loaded = state.sections.get(section.key)
    if (!loaded || (loaded.pending && loaded.items.length === 0))
      return [{ kind: "loading", key: `loading:${section.key}` }]
    return [
      ...loaded.items.map((item) => ({ kind: "item" as const, key: itemKey(item), item })),
      ...(loaded.error ? [{ kind: "error" as const, key: `error:${section.key}`, error: loaded.error }] : []),
      ...(loaded.nextOffset !== null && !loaded.error
        ? [
            {
              kind: "more" as const,
              key: `more:${section.key}`,
              section,
              page: loaded.items.length,
              pending: loaded.pending
            }
          ]
        : [])
    ]
  }
  if (query !== "") return rowsOf(searchSection(query))
  const groups = state.groups ?? []
  // Nothing is grouped: a lone "Ungrouped" heading says nothing.
  const plain = groups.length === 1 && groups[0]!.group === null
  return groups.flatMap(({ group, count }) => {
    const { key } = groupSection(group)
    const section = open.get(key)
    return [
      ...(plain ? [] : [{ kind: "group" as const, key: `group:${key}`, group, count, open: section !== undefined }]),
      ...(section ? rowsOf(section) : [])
    ]
  })
}
