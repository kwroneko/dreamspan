// The Functions panel's reads (shared/functionsApi.ts): each keeps what it read while it's read
// again, and all are read again when the chat's branch or the library may have changed.
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import {
  type BranchFunction,
  type BranchFunctionPage as BranchFunctionPageSchema,
  type FunctionRevisionId,
  type FunctionSourceView,
  type LibraryFunction
} from "@dreamspan/shared/functions.ts"
import { type NoteAgent, noteAgentsOf } from "@dreamspan/shared/noteAudience.ts"
import { Effect } from "effect"
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { ActionResult, useAction } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { onEntriesChanged } from "../../libraryChanges.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { namedAgents } from "../chat/noteAudience.ts"
import type { ChatSession } from "../chat/session.ts"
import { noSnapshot, noSubscribe } from "../pickers/defaults.ts"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"

/** What a chat's own functions and attachments last for. */
export const HERE =
  "Earlier messages and other branches keep what they had. Exporting or merging the chat leaves it out."

type BranchFunctionPage = typeof BranchFunctionPageSchema.Type

export type Run = ReturnType<typeof useAction>["run"]

/** The branch shown, at the end of what it shows. */
export interface BranchAt {
  readonly chatId: ChatId
  readonly forkId: ForkId | null
}
/** An agent of the workflow. One that's switched off there calls nothing. */
export interface BranchAgent extends NoteAgent {
  readonly off: boolean
}
/** Whether the story's agents are known: its workflow is there, being read, broken, or can't be read. */
export type WorkflowState = "ready" | "loading" | "invalid" | "unavailable"
export interface Branch {
  readonly at: BranchAt
  readonly workshop: boolean
  /** The workflow's agents, for a story; none in a workshop, or while `workflow` isn't ready. */
  readonly agents: ReadonlyArray<BranchAgent>
  readonly workflow: WorkflowState
}

/** What every part of the panel needs. */
export interface FunctionsContext {
  /** For reads; a write has an action of its own, for its pending state and error. */
  readonly run: Run
  /** Null where no chat is open: only the library is there. */
  readonly branch: Branch | null
  /** The agent the panel was opened for, if one. */
  readonly agent: NoteAgent | null
  /** Moves on when anything here may have changed. */
  readonly version: number
  /** A write was made or refused: everything is read again. */
  readonly changed: () => void
}

/** The open chat's branch and its agents; null without a chat, or before it's loaded. */
export function useBranch(session: ChatSession | null): Branch | null {
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  const { ref, doc, workshop, loading, cast, error } = useWorkflowSelection(session)
  const broken = error?.tag === "InvalidDocument"
  const failed = error !== null && error !== undefined
  const chatId = session?.chatId
  const forkId = view?.forkId ?? null
  const loaded = Boolean(view?.chat)
  // Until the chat's own choice is known, the workflow offered is only the default one.
  const unread = cast === null
  return useMemo(() => {
    if (chatId === undefined || !loaded) return null
    const at = { chatId, forkId }
    if (workshop) return { at, workshop, agents: [], workflow: "ready" }
    if (loading || (unread && !failed)) return { at, workshop, agents: [], workflow: "loading" }
    if (unread || !doc) return { at, workshop, agents: [], workflow: broken ? "invalid" : "unavailable" }
    const agents = namedAgents(noteAgentsOf(ref, doc)).map((agent, i): BranchAgent => ({
      ...agent,
      off: doc.stages[i]!.enabled === false
    }))
    return { at, workshop, agents, workflow: "ready" }
  }, [chatId, forkId, loaded, workshop, ref, doc, loading, unread, broken, failed])
}

/** Chat events after which the branch may hold other functions: a swipe chosen shows its own. */
const BRANCH_EVENTS: ReadonlySet<ChatEvent["_tag"]> = new Set(["Hello", "State", "Reload", "Slot", "Version"])
const SETTLE_MS = 250

/** Counts the changes heard of, a burst of them as one. */
export function useFunctionChanges(session: Pick<ChatSession, "subscribeActivity"> | null) {
  const [version, setVersion] = useState(0)
  const changed = useCallback(() => setVersion((before) => before + 1), [])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const soon = () => {
      timer ??= setTimeout(() => {
        timer = null
        changed()
      }, SETTLE_MS)
    }
    // The library: this tab's writes, the server's notices, other tabs, and the window's focus.
    const offLibrary = onEntriesChanged(soon)
    const offChat = session?.subscribeActivity((event) => {
      if (event !== null && BRANCH_EVENTS.has(event._tag)) soon()
    })
    window.addEventListener("rp:connected", soon)
    return () => {
      if (timer !== null) clearTimeout(timer)
      offLibrary()
      offChat?.()
      window.removeEventListener("rp:connected", soon)
    }
  }, [session, changed])
  return [version, changed] as const
}

interface Read<A> {
  readonly key: string
  readonly value: A | undefined
  readonly error: AppError | null
}

/**
 * One read by `key`, made again whenever `version` moves on. What was read stays while it's read
 * again, and beside the error if that fails; another key starts empty. `reload` resolves once its
 * own answer shows.
 */
export function useLoaded<A>(key: string, version: number | string, read: () => Promise<ActionResult<A>>) {
  const [state, setState] = useState<Read<A>>({ key, value: undefined, error: null })
  const ask = useEffectEvent(read)
  const [asked, setAsked] = useState(0)
  const waiting = useRef<Array<() => void>>([])
  useEffect(() => {
    let done = waiting.current
    let wanted = true
    waiting.current = []
    void ask().then((result) => {
      if (!wanted) return
      setState((before) =>
        result.ok
          ? { key, value: result.value, error: null }
          : { key, value: before.key === key ? before.value : undefined, error: result.error }
      )
      done.forEach((resolve) => resolve())
    })
    return () => {
      // An answer for another key, or after leaving, isn't this one's: the next read answers.
      wanted = false
      waiting.current = [...done, ...waiting.current]
      done = []
    }
  }, [key, version, asked])
  // Left with a reload waiting: nothing here will show it, and what waits must go on.
  const left = useRef(false)
  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
      waiting.current.forEach((resolve) => resolve())
    }
  }, [])
  const reload = useCallback(
    () =>
      new Promise<void>((resolve) => {
        if (left.current) return resolve()
        waiting.current.push(resolve)
        setAsked((before) => before + 1)
      }),
    []
  )
  const here = state.key === key ? state : { value: undefined, error: null }
  return { value: here.value, error: here.error, reload }
}

/** A value once it has stood still for `ms`: what's typed, before the server is asked about it. */
export function useSettled<A>(value: A, ms = 300): A {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return settled
}

const LIBRARY_STATUSES = ["active", "archived"] as const

/**
 * Every row the branch has under exactly these names (64 at most), put away and removed ones too:
 * its own functions, and each attachment of a name several agents have. One read, whatever their
 * number, unless there are more rows than a page holds.
 */
export const branchRowsNamed = (
  run: Run,
  at: BranchAt,
  names: ReadonlyArray<string>
): Promise<ActionResult<ReadonlyArray<BranchFunction>>> =>
  names.length === 0
    ? Promise.resolve({ ok: true, value: [] })
    : run((client) =>
        Effect.gen(function* () {
          const rows: Array<BranchFunction> = []
          let offset: number | null = 0
          while (offset !== null) {
            const page: BranchFunctionPage = yield* client("ListBranchFunctions", {
              ...at,
              status: "any",
              names,
              offset,
              limit: 100
            })
            rows.push(...page.items)
            offset = page.nextOffset
          }
          return rows
        })
      )

/** The library's live function of exactly this name, if there is one; names there are used once. */
export const libraryFunctionNamed = (run: Run, name: string) =>
  run((client) =>
    Effect.forEach(LIBRARY_STATUSES, (status) => client("ListLibraryFunctions", { status, query: name, limit: 100 }), {
      concurrency: "unbounded"
    }).pipe(
      Effect.map(
        (pages): LibraryFunction | null => pages.flatMap((page) => page.items).find((row) => row.name === name) ?? null
      )
    )
  )

export interface LocalFunction {
  readonly row: BranchFunction
  readonly source: FunctionSourceView
}

/** The branch's own function of this name and the source in force; null when it has none. */
export const readLocal = async (run: Run, at: BranchAt, name: string): Promise<ActionResult<LocalFunction | null>> => {
  const rows = await branchRowsNamed(run, at, [name])
  if (!rows.ok) return rows
  const row = rows.value.find((one) => one.source === "local")
  if (!row) return { ok: true, value: null }
  // By revision: without one, an attachment that has the same name answers instead.
  const source = await run((client) => client("GetBranchFunction", { ...at, name, revisionId: row.revisionId }))
  return source.ok ? { ok: true, value: { row, source: source.value } } : source
}

export interface AttachedFunction extends LocalFunction {
  readonly original: LibraryFunction
}

/** An attachment with the exact library revision it's pinned to; null once it's detached. */
export const readAttached = async (
  run: Run,
  at: BranchAt,
  name: string,
  agent: string | null
): Promise<ActionResult<AttachedFunction | null>> => {
  const rows = await branchRowsNamed(run, at, [name])
  if (!rows.ok) return rows
  const row = rows.value.find((one) => one.source === "attached" && one.agent === agent)
  if (!row) return { ok: true, value: null }
  const { functionId, revisionId } = row
  // The library's own read: it answers for a deleted original too.
  const pinned = await run((client) => client("GetLibraryFunction", { functionId, revisionId }))
  return pinned.ok ? { ok: true, value: { row, original: pinned.value.function, source: pinned.value.source } } : pinned
}

export const readLibrary = (run: Run, functionId: LibraryFunction["functionId"], revisionId?: FunctionRevisionId) =>
  run((client) => client("GetLibraryFunction", { functionId, ...(revisionId === undefined ? {} : { revisionId }) }))

/** An agent as lists show it: one that's switched off says so. */
export const agentLabel = ({ name, off }: BranchAgent) => (off ? `${name} (off)` : name)

/** An agent's label here, or what its id says of one the chat's workflow doesn't have. */
export const agentName = (branch: Branch | null, id: string) => {
  const agent = branch?.agents.find((one) => one.id === id)
  return agent ? agentLabel(agent) : id.slice(id.lastIndexOf("/") + 1)
}
