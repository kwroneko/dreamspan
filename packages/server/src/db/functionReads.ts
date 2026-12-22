// The stored-function reads (ops.ts, FunctionReadOps): lists without sources, one source at a time
// for people and agents, and the exact sources a run's frozen table names.
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import { FunctionRefused, FUNCTION_PAGE, searchFunctions } from "@dreamspan/shared/functions.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import {
  callableBy,
  type LibraryRow,
  listed,
  makeFunctionQueries,
  type RevisionRow,
  sourceView,
  stillGiven,
  toFrozen,
  toLibraryFunction,
  toRevision
} from "./functions.ts"
import { labelVisibleSql } from "./forkState.ts"
import { listedSql } from "./listedChats.ts"
import { receiptHolder, recoveredChange } from "./functionReceipts.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { query } from "./tx.ts"

const pageOf = <A>(all: ReadonlyArray<A>, offset = 0) => ({
  items: all.slice(offset, offset + FUNCTION_PAGE),
  nextOffset: offset + FUNCTION_PAGE < all.length ? offset + FUNCTION_PAGE : null
})

export const makeFunctionReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { revisions, revisionOf, libraryRow, branchAt } = makeFunctionQueries(sql)

  return {
    ListBranchFunctions: ({ userId, agent, status, names, query: text, group, offset, limit, ...at }) =>
      Effect.gen(function* () {
        const branch = yield* branchAt(userId, at)
        const wanted = names && new Set(names)
        const all = listed(branch, agent).filter(
          (one) => (status === "any" || one.status === status) && (wanted === undefined || wanted.has(one.name))
        )
        return searchFunctions(all, { query: text, group, offset, limit })
      }).pipe(query("ListBranchFunctions")),

    GetBranchFunction: ({ userId, agent, name, revisionId, ...at }) =>
      Effect.gen(function* () {
        const branch = yield* branchAt(userId, at)
        // One alias can be attached for several stages, each at its own revision.
        const attached = listed(branch, agent).find(
          (one) =>
            one.source === "attached" &&
            one.name === name &&
            one.blocked === null &&
            (revisionId === undefined || revisionId === one.revisionId)
        )
        if (attached)
          return {
            ...sourceView(yield* revisionOf(attached.functionId, attached.revisionId), true),
            source: attached.source
          }
        const held = branch.functions.get(name)
        const wanted =
          held === undefined
            ? undefined
            : revisionId === undefined
              ? held.status === "removed"
                ? undefined
                : held
              : branch.had.get(name)?.find((one) => one.revision === revisionId)
        if (wanted === undefined) return yield* new NotFound({ entity: "function", id: name })
        return {
          ...sourceView(
            yield* revisionOf(wanted.function, wanted.revision),
            held!.status !== "removed" && held!.revision === wanted.revision
          ),
          source: "local" as const
        }
      }).pipe(query("GetBranchFunction")),

    ListBranchFunctionHistory: ({ userId, name, offset, ...at }) =>
      Effect.gen(function* () {
        const branch = yield* branchAt(userId, at)
        const held = branch.functions.get(name)
        if (held === undefined) return yield* new NotFound({ entity: "function", id: name })
        const page = pageOf([...(branch.had.get(name) ?? [])].reverse(), offset)
        const rows = yield* revisions(page.items.map((one) => one.revision))
        return {
          items: page.items.flatMap((one) => {
            const row = rows.get(one.revision)
            return row ? [toRevision(row, held.status !== "removed" && held.revision === one.revision)] : []
          }),
          nextOffset: page.nextOffset
        }
      }).pipe(query("ListBranchFunctionHistory")),

    RecoverFunctionChange: (key) =>
      Effect.gen(function* () {
        const rolloutId = yield* receiptHolder(sql, key.rolloutId, key.toolCallId)
        return yield* recoveredChange(sql, { ...key, rolloutId })
      }).pipe(query("RecoverFunctionChange")),

    ReadFunctionTable: ({ userId, agent, ...at }) =>
      Effect.map(branchAt(userId, at), (branch) => callableBy(branch, agent)).pipe(query("ReadFunctionTable")),

    LoadFunctionSources: ({ userId, agent, functions, ...at }) =>
      Effect.gen(function* () {
        const branch = yield* branchAt(userId, at)
        const callable = new Map(callableBy(branch, agent).map((one) => [one.name, one]))
        return yield* Effect.forEach(functions, (asked) =>
          Effect.gen(function* () {
            const now = callable.get(asked.name)
            const unavailable = new FunctionRefused({
              reason: "unavailable",
              message: `fn.${asked.name} is no longer available here.`
            })
            // Still the same function in reach; a newer revision or pin waits for a fresh run. And a
            // revision this path gave the name since it was last taken away: never another branch's,
            // swipe's or stage's, nor one from before a removal.
            if (now?.functionId !== asked.functionId || now.source !== asked.source) return yield* unavailable
            if (!stillGiven(branch, agent, asked)) return yield* unavailable
            const row = yield* revisionOf(asked.functionId, asked.revisionId).pipe(
              Effect.catchTag("NotFound", () => Effect.fail(unavailable))
            )
            return { function: toFrozen(row, asked.name, asked.source), body: row.body }
          })
        )
      }).pipe(query("LoadFunctionSources")),

    ListLibraryFunctions: ({ userId, status, query: text, group, offset, limit }) =>
      Effect.gen(function* () {
        const rows =
          yield* sql<LibraryRow>`SELECT id, name, head_revision_id, archived_at, deleted_at, created_at, updated_at
          FROM js_functions WHERE owner_user_id = ${userId} AND chat_id IS NULL AND ${
            status === "deleted"
              ? sql`deleted_at IS NOT NULL`
              : sql`deleted_at IS NULL AND (archived_at IS NOT NULL) = ${status === "archived" ? 1 : 0}`
          }`
        const heads = yield* revisions(rows.map((row) => row.head_revision_id))
        const all = rows.map((row) => toLibraryFunction(row, heads.get(row.head_revision_id)!))
        return searchFunctions(all, { query: text, group, offset, limit })
      }).pipe(query("ListLibraryFunctions")),

    GetLibraryFunction: ({ userId, functionId, revisionId }) =>
      Effect.gen(function* () {
        const row = yield* libraryRow(userId, functionId)
        const head = yield* revisionOf(functionId, row.head_revision_id)
        const shown = revisionId === undefined ? head : yield* revisionOf(functionId, revisionId)
        return { function: toLibraryFunction(row, head), source: sourceView(shown, shown.id === head.id) }
      }).pipe(query("GetLibraryFunction")),

    ReadLibraryFunctionTable: ({ userId }) =>
      Effect.gen(function* () {
        const rows = yield* sql<Pick<LibraryRow, "name" | "head_revision_id">>`SELECT name, head_revision_id
          FROM js_functions WHERE owner_user_id = ${userId} AND chat_id IS NULL AND deleted_at IS NULL
            AND archived_at IS NULL ORDER BY name`
        const heads = yield* revisions(rows.map((row) => row.head_revision_id))
        return rows.map((row) => toFrozen(heads.get(row.head_revision_id)!, row.name, "attached"))
      }).pipe(query("ReadLibraryFunctionTable")),

    CountFunctionAttachments: ({ userId, functionId }) =>
      Effect.gen(function* () {
        yield* libraryRow(userId, functionId)
        const forks = yield* sql<{ chat_id: ChatId; id: ForkId }>`
          WITH pins AS MATERIALIZED (
            SELECT e.chat_id, e.fork_id, e.fork_label FROM chats c CROSS JOIN state_events e ON e.chat_id = c.id
            WHERE c.owner_user_id = ${userId} AND ${sql.literal(listedSql("c"))} AND e.key = 'function.attach'
              AND e.value_json ->> '$.function' = ${functionId}
          )
          SELECT DISTINCT f.chat_id, f.id FROM pins p JOIN forks f ON f.chat_id = p.chat_id
          WHERE f.deleted_at IS NULL AND f.purged_at IS NULL
            AND (p.fork_id IS NULL OR ${sql.literal(labelVisibleSql("f.id", "p.fork_id", "p.fork_label"))})`
        const attached = yield* Effect.filter(forks, ({ chat_id, id }) =>
          Effect.map(branchAt(userId, { chatId: chat_id, forkId: id }), ({ attachments }) =>
            attachments.some((one) => one.function === functionId)
          )
        )
        return { chats: new Set(attached.map((fork) => fork.chat_id)).size, branches: attached.length }
      }).pipe(query("CountFunctionAttachments")),

    ListLibraryFunctionHistory: ({ userId, functionId, offset }) =>
      Effect.gen(function* () {
        const row = yield* libraryRow(userId, functionId)
        const ids = yield* sql<{ id: string }>`SELECT id FROM js_function_revisions
          WHERE function_id = ${functionId} ORDER BY seq DESC LIMIT ${FUNCTION_PAGE + 1} OFFSET ${offset ?? 0}`
        const rows: ReadonlyMap<string, RevisionRow> = yield* revisions(ids.map((one) => one.id))
        return {
          items: ids.slice(0, FUNCTION_PAGE).map(({ id }) => toRevision(rows.get(id)!, id === row.head_revision_id)),
          nextOffset: ids.length > FUNCTION_PAGE ? (offset ?? 0) + FUNCTION_PAGE : null
        }
      }).pipe(query("ListLibraryFunctionHistory"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
