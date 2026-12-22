// The stored-function reads (ops.ts, FunctionReadOps): lists without sources, one source at a time
// for people and agents, and the exact sources a run's frozen table names.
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
  toFrozen,
  toLibraryFunction,
  toRevision
} from "./functions.ts"
import { receiptedChange } from "./functionReceipts.ts"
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
    ListBranchFunctions: ({ userId, agent, status, query: text, group, offset, limit, ...at }) =>
      Effect.gen(function* () {
        const branch = yield* branchAt(userId, at)
        const all = listed(branch, agent).filter((one) => one.status === status)
        return searchFunctions(all, { query: text, group, offset, limit })
      }).pipe(query("ListBranchFunctions")),

    GetBranchFunction: ({ userId, agent, name, revisionId, ...at }) =>
      Effect.gen(function* () {
        const branch = yield* branchAt(userId, at)
        const attached = listed(branch, agent).find((one) => one.source === "attached" && one.name === name)
        if (attached && attached.blocked === null && (revisionId === undefined || revisionId === attached.revisionId))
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
      Effect.map(receiptedChange(sql, key), (found) => found?.changed ?? null).pipe(query("RecoverFunctionChange")),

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
            // Still the same function in reach; a newer revision or pin waits for a fresh run.
            if (now?.functionId !== asked.functionId || now.source !== asked.source) return yield* unavailable
            // A local revision must be one this path has had: never another branch's or swipe's.
            if (
              asked.source === "local" &&
              !branch.had.get(asked.name)?.some((one) => one.revision === asked.revisionId)
            )
              return yield* unavailable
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
