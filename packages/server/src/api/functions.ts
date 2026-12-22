// Client RPC handlers for stored functions (@dreamspan/shared/functionsApi.ts).
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { FunctionsApi } from "@dreamspan/shared/functionsApi.ts"
import { Effect } from "effect"
import { ChatHub } from "../chat/ChatHub.ts"
import { Notices } from "../chat/Notices.ts"
import { Reader, Writer } from "../db/Database.ts"
import { checkChange } from "../functions/FunctionStore.ts"
import { internal } from "./internal.ts"

export const makeFunctionHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const notices = yield* Notices
  const userId = Effect.map(CurrentUser, (user) => user.id)

  return {
    ListBranchFunctions: (input) =>
      Effect.flatMap(userId, (id) => reader.ListBranchFunctions({ ...input, userId: id })).pipe(
        internal("ListBranchFunctions")
      ),
    GetBranchFunction: (input) =>
      Effect.flatMap(userId, (id) => reader.GetBranchFunction({ ...input, userId: id })).pipe(
        internal("GetBranchFunction")
      ),
    ListBranchFunctionHistory: (input) =>
      Effect.flatMap(userId, (id) => reader.ListBranchFunctionHistory({ ...input, userId: id })).pipe(
        internal("ListBranchFunctionHistory")
      ),
    ChangeBranchFunction: ({ chatId, forkId, change }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* checkChange(change, id)
        const changed = yield* writer.ChangeBranchFunction({ userId: id, chatId, forkId, change })
        if (changed.action !== "unchanged") hub.publish(chatId, { _tag: "State" })
        return changed
      }).pipe(internal("ChangeBranchFunction")),
    ListLibraryFunctions: (input) =>
      Effect.flatMap(userId, (id) => reader.ListLibraryFunctions({ ...input, userId: id })).pipe(
        internal("ListLibraryFunctions")
      ),
    GetLibraryFunction: (input) =>
      Effect.flatMap(userId, (id) => reader.GetLibraryFunction({ ...input, userId: id })).pipe(
        internal("GetLibraryFunction")
      ),
    ListLibraryFunctionHistory: (input) =>
      Effect.flatMap(userId, (id) => reader.ListLibraryFunctionHistory({ ...input, userId: id })).pipe(
        internal("ListLibraryFunctionHistory")
      ),
    CountFunctionAttachments: (input) =>
      Effect.flatMap(userId, (id) => reader.CountFunctionAttachments({ ...input, userId: id })).pipe(
        internal("CountFunctionAttachments")
      ),
    ChangeLibraryFunction: ({ change }) =>
      Effect.gen(function* () {
        const id = yield* userId
        yield* checkChange(change, id)
        const changed = yield* writer.ChangeLibraryFunction({ userId: id, change })
        notices.publish(id, { _tag: "LibraryChanged" })
        return changed
      }).pipe(internal("ChangeLibraryFunction"))
  } satisfies Parameters<typeof FunctionsApi.of>[0]
})
