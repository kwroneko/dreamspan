// What the stored-function reads and writes share (spec/JAVASCRIPT.md §9): rows, and a branch's
// functions at a position, from its `function.*` events. Every read checks the owner.
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type {
  BranchFunction,
  FrozenFunction,
  FunctionDefinition,
  FunctionId,
  FunctionRevision,
  FunctionRevisionId,
  FunctionSourceView,
  FunctionStatus,
  FunctionUses,
  LibraryFunction
} from "@dreamspan/shared/functions.ts"
import { unresolvedUses } from "@dreamspan/shared/functions.ts"
import {
  type FoldableEvent,
  foldState,
  type FunctionAttachment,
  type FunctionBinding
} from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { displayEndOf } from "./displayPath.ts"
import { onForkPath } from "./forks.ts"
import { NotFound } from "./ops.ts"
import type { ForkRow } from "./rows.ts"
import { functionEventsThrough } from "./stateRead.ts"
import { withoutPurged } from "./stateRefs.ts"

export interface RevisionRow {
  readonly id: string
  readonly function_id: string
  readonly parent_revision_id: string | null
  readonly copied_from_revision_id: string | null
  readonly name: string
  readonly description: string
  readonly group_name: string | null
  readonly parameters_json: string
  readonly result_json: string | null
  readonly requires_json: string | null
  readonly uses_json: string
  readonly source_bytes: number
  readonly origin: string
  readonly message: string | null
  readonly created_at: number
}
/** Everything but the source, which a list never reads. */
const META = `r.id, r.function_id, r.parent_revision_id, r.copied_from_revision_id, r.name, r.description, r.group_name,
  r.parameters_json, r.result_json, r.requires_json, r.uses_json, r.source_bytes, r.origin, r.message, r.created_at`

export interface LibraryRow {
  readonly id: string
  readonly name: string
  readonly head_revision_id: string
  readonly archived_at: number | null
  readonly deleted_at: number | null
  readonly created_at: number
  readonly updated_at: number
}

type JsonObject = Readonly<Record<string, unknown>>
const parsed = <A>(json: string) => JSON.parse(json) as A

const signature = (row: RevisionRow) => ({
  functionId: row.function_id as FunctionId,
  revisionId: row.id as FunctionRevisionId,
  description: row.description,
  group: row.group_name,
  parameters: parsed<JsonObject>(row.parameters_json),
  result: row.result_json === null ? null : parsed<JsonObject>(row.result_json),
  uses: parsed<FunctionUses>(row.uses_json)
})

export const toFrozen = (row: RevisionRow, name: string, source: FrozenFunction["source"]): FrozenFunction => ({
  name,
  source,
  ...signature(row)
})

export const toLibraryFunction = (row: LibraryRow, head: RevisionRow): LibraryFunction => ({
  ...signature(head),
  name: row.name,
  archivedAt: row.archived_at,
  deletedAt: row.deleted_at,
  sourceBytes: head.source_bytes,
  createdAt: row.created_at,
  updatedAt: row.updated_at
})

export const toRevision = (row: RevisionRow, current: boolean): FunctionRevision => ({
  revisionId: row.id as FunctionRevisionId,
  functionId: row.function_id as FunctionId,
  parentRevisionId: row.parent_revision_id as FunctionRevisionId | null,
  copiedFromRevisionId: row.copied_from_revision_id as FunctionRevisionId | null,
  name: row.name,
  description: row.description,
  origin: row.origin as FunctionRevision["origin"],
  message: row.message,
  sourceBytes: row.source_bytes,
  createdAt: row.created_at,
  current
})

export const toDefinition = (row: RevisionRow, body: string): FunctionDefinition => ({
  name: row.name,
  description: row.description,
  ...(row.group_name === null ? {} : { group: row.group_name }),
  parameters: parsed<JsonObject>(row.parameters_json),
  ...(row.result_json === null ? {} : { result: parsed<JsonObject>(row.result_json) }),
  ...(row.requires_json === null ? {} : { requires: parsed<FunctionUses>(row.requires_json) }),
  body
})

/** The revisions of one function a name has had without a break: taken away or given to another, it starts anew. */
interface Line {
  readonly function: string
  readonly revisions: Set<string>
}
const extend = (lines: Map<string, Line>, key: string, id: string, revision: string) => {
  const line = lines.get(key)
  if (line?.function === id) line.revisions.add(revision)
  else lines.set(key, { function: id, revisions: new Set([revision]) })
}
/** An alias is one agent's, or everyone's: each is attached on its own. */
const pinKey = (alias: string, agent: string | null) => JSON.stringify([alias, agent])

export const makeFunctionQueries = (sql: SqlClient.SqlClient) => {
  const meta = sql.literal(META)

  /** Revisions by id, without their sources. Whose they are is the caller's to have checked. */
  const revisions = (ids: ReadonlyArray<string>) =>
    Effect.map(
      ids.length === 0
        ? Effect.succeed([])
        : sql<RevisionRow>`SELECT ${meta} FROM json_each(${JSON.stringify([...new Set(ids)])}) asked
            CROSS JOIN js_function_revisions r ON r.id = asked.value`,
      (rows) => new Map(rows.map((row) => [row.id, row]))
    )

  /** Function `functionId`'s revision `id`, with its source. */
  const revisionOf = (functionId: string, id: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<RevisionRow & { readonly body: string }>`SELECT ${meta}, r.body
        FROM js_function_revisions r WHERE r.id = ${id} AND r.function_id = ${functionId}`
      return row ?? (yield* new NotFound({ entity: "function revision", id }))
    })

  /** An entry of the user's library, deleted ones included. */
  const libraryRow = (userId: UserId, functionId: string) =>
    Effect.gen(function* () {
      const [row] =
        yield* sql<LibraryRow>`SELECT id, name, head_revision_id, archived_at, deleted_at, created_at, updated_at
        FROM js_functions WHERE id = ${functionId} AND owner_user_id = ${userId} AND chat_id IS NULL`
      return row ?? (yield* new NotFound({ entity: "function", id: functionId }))
    })

  /**
   * A branch's functions at a position: its own names, the revisions each name has had on this
   * path (oldest first), and its attachments. What a purge erased is left out. `local` and `pinned`
   * are what a run may still have frozen; `setHere` is the version that names last changed by a
   * swipe of this very message belong to.
   */
  const branchAt = Effect.fnUntraced(function* (
    userId: UserId,
    at: {
      readonly chatId: ChatId
      readonly forkId: ForkId | null
      readonly slotId?: SlotId | null | undefined
      readonly versionId?: VersionId | undefined
    }
  ) {
    const [fork] = yield* sql<ForkRow>`SELECT f.* FROM forks f JOIN chats c ON c.id = f.chat_id
      WHERE f.id = coalesce(${at.forkId}, c.current_fork_id) AND c.id = ${at.chatId} AND c.owner_user_id = ${userId}
        AND c.deleted_at IS NULL AND f.deleted_at IS NULL`
    if (!fork) return yield* new NotFound({ entity: "fork", id: at.forkId ?? at.chatId })
    if (at.slotId != null && !(yield* onForkPath(sql, at.chatId, fork, at.slotId)))
      return yield* new NotFound({ entity: "slot", id: at.slotId })
    if (at.versionId !== undefined) {
      const [own] = yield* sql`SELECT 1 FROM versions WHERE id = ${at.versionId} AND slot_id IS ${at.slotId ?? null}`
      if (!own) return yield* new NotFound({ entity: "version", id: at.versionId })
    }
    const slotId = at.slotId === undefined ? ((yield* displayEndOf(sql, at.chatId, fork)) as SlotId | null) : at.slotId
    const stored = (yield* functionEventsThrough(sql, at.chatId, slotId, fork.id, at.versionId ?? null)).map(
      (row) =>
        ({
          scope: null,
          data: { key: row.key, value: JSON.parse(row.value_json) },
          on: row.slot_id === slotId ? row.version_id : null
        }) as FoldableEvent & { readonly on: string | null }
    )
    const events = (yield* withoutPurged(sql, stored)) as typeof stored
    const state = foldState(events)
    const had = new Map<string, Array<FunctionBinding>>()
    const local = new Map<string, Line>()
    const pinned = new Map<string, Line>()
    const setHere = new Map<string, VersionId | null>()
    for (const { data, on } of events) {
      switch (data.key) {
        case "function.bind": {
          const { name, function: id, revision } = data.value
          const earlier = (had.get(name) ?? []).filter((one) => one.revision !== revision)
          had.set(name, [...earlier, { function: id, revision, status: "active" }])
          extend(local, name, id, revision)
          setHere.set(name, on as VersionId | null)
          break
        }
        case "function.remove":
          local.delete(data.value.name)
          setHere.set(data.value.name, on as VersionId | null)
          break
        case "function.archive":
          setHere.set(data.value.name, on as VersionId | null)
          break
        case "function.attach":
          extend(pinned, pinKey(data.value.alias, data.value.agent), data.value.function, data.value.revision)
          break
        case "function.detach":
          pinned.delete(pinKey(data.value.alias, data.value.agent))
          break
      }
    }
    const attached = state.functionAttachments ?? []
    const rows = yield* revisions([
      ...Object.values(state.functions ?? {}).map((one) => one.revision),
      ...attached.map((one) => one.revision)
    ])
    const originals = new Map(
      attached.length === 0
        ? []
        : (yield* sql<Pick<LibraryRow, "id" | "head_revision_id" | "deleted_at">>`
            SELECT id, head_revision_id, deleted_at FROM js_functions
            WHERE owner_user_id = ${userId} AND chat_id IS NULL
              AND id IN (SELECT value FROM json_each(${JSON.stringify(attached.map((one) => one.function))}))`).map(
            (row) => [row.id, row] as const
          )
    )
    return {
      forkId: fork.id as ForkId,
      slotId,
      functions: new Map(Object.entries(state.functions ?? {})),
      had: had as ReadonlyMap<string, ReadonlyArray<FunctionBinding>>,
      local: local as ReadonlyMap<string, Line>,
      pinned: pinned as ReadonlyMap<string, Line>,
      setHere: setHere as ReadonlyMap<string, VersionId | null>,
      attachments: attached.filter((one) => rows.has(one.revision) && originals.has(one.function)),
      originals: originals as ReadonlyMap<string, Pick<LibraryRow, "id" | "head_revision_id" | "deleted_at">>,
      rows: rows as ReadonlyMap<string, RevisionRow>
    }
  })

  return { revisions, revisionOf, libraryRow, branchAt }
}

export type Branch = Effect.Success<ReturnType<ReturnType<typeof makeFunctionQueries>["branchAt"]>>

/** The attachments one agent has: its own before those for every agent. Without an agent, all. */
const attachmentsOf = (branch: Branch, agent: string | undefined): ReadonlyArray<FunctionAttachment> =>
  agent === undefined
    ? branch.attachments
    : [
        ...branch.attachments.filter((one) => one.agent === agent),
        ...branch.attachments.filter(
          (one) =>
            one.agent === null && !branch.attachments.some((own) => own.agent === agent && own.alias === one.alias)
        )
      ]

/**
 * What the branch holds under each name, for one agent or (without one) the user. A local name an
 * attachment also has can't be called (`shadowed`): a swipe can bring the two together, a write can't.
 */
export const listed = (branch: Branch, agent?: string): ReadonlyArray<BranchFunction> => {
  const attachments = attachmentsOf(branch, agent)
  const aliases = new Set(attachments.map((one) => one.alias))
  const entry = (
    row: RevisionRow,
    name: string,
    source: FrozenFunction["source"],
    own: Pick<BranchFunction, "status" | "agent" | "blocked" | "updateAvailable">
  ) => ({
    ...toFrozen(row, name, source),
    ...own,
    unresolved: [],
    sourceBytes: row.source_bytes,
    createdAt: row.created_at
  })
  const entries: ReadonlyArray<BranchFunction> = [
    ...attachments.map((one) => {
      const original = branch.originals.get(one.function)!
      return entry(branch.rows.get(one.revision)!, one.alias, "attached", {
        status: "active",
        agent: one.agent,
        blocked: original.deleted_at === null ? null : "deleted",
        updateAvailable: original.deleted_at === null && original.head_revision_id !== one.revision
      })
    }),
    ...[...branch.functions].flatMap(([name, one]) => {
      const row = branch.rows.get(one.revision)
      return row === undefined
        ? []
        : [
            entry(row, name, "local", {
              status: one.status satisfies FunctionStatus,
              agent: null,
              blocked: aliases.has(name) ? "shadowed" : null,
              updateAvailable: false
            })
          ]
    })
  ]
  // What each can reach: the names every agent has, and those of the attachment's own agent.
  const callable = entries.filter((one) => one.status === "active" && one.blocked === null)
  return entries.map((one) => ({
    ...one,
    unresolved: unresolvedUses(one.uses, {
      functions: new Set(
        callable
          .filter((other) => other.agent === null || other.agent === (agent ?? one.agent))
          .map((other) => other.name)
      )
    })
  }))
}

/**
 * Whether `agent` was given exactly this revision under this name, and the name not taken away
 * since: what a run froze goes on through newer revisions and pins, and nothing else loads.
 */
export const stillGiven = (
  branch: Branch,
  agent: string,
  asked: Pick<FrozenFunction, "name" | "source" | "functionId" | "revisionId">
) => {
  const lines =
    asked.source === "local"
      ? [branch.local.get(asked.name)]
      : attachmentsOf(branch, agent)
          .filter((one) => one.alias === asked.name)
          .map((one) => branch.pinned.get(pinKey(one.alias, one.agent)))
  return lines.some((line) => line?.function === asked.functionId && line.revisions.has(asked.revisionId))
}

/** The functions `agent` can call now, by name. */
export const callableBy = (branch: Branch, agent: string): ReadonlyArray<FrozenFunction> =>
  listed(branch, agent)
    .filter((one) => one.status === "active" && one.blocked === null)
    .map(({ name, source, functionId, revisionId, description, group, parameters, result, uses }) => ({
      name,
      source,
      functionId,
      revisionId,
      description,
      group,
      parameters,
      result,
      uses
    }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))

export const sourceView = (row: RevisionRow & { readonly body: string }, current: boolean): FunctionSourceView => ({
  revision: toRevision(row, current),
  definition: toDefinition(row, row.body)
})
