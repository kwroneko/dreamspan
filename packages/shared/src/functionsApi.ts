// The stored-function RPCs (spec/JAVASCRIPT.md §9): a story branch's functions and attachments, and
// the user's function library. A group of its own, as workflowApi.ts is (TS2589). Nothing here
// runs a function.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChatId, ForkId, SlotId } from "./chatPosition.ts"
import { NotFound, ServerError } from "./errors.ts"
import {
  BranchFunctionChange,
  BranchFunctionPage,
  FunctionAttachmentCount,
  BranchFunctionSource,
  FunctionChanged,
  FunctionHistoryPage,
  FunctionId,
  FunctionListQuery,
  FunctionName,
  FunctionNames,
  FunctionRefused,
  FunctionRevisionId,
  FunctionSourceView,
  FunctionStatusFilter,
  LibraryFunction,
  LibraryFunctionChange,
  LibraryFunctionPage,
  LibraryStatusFilter
} from "./functions.ts"

/** A branch, at the end of what it shows, or (`slotId`) as it stood at a message. */
const Branch = {
  chatId: ChatId,
  forkId: Schema.NullOr(ForkId),
  slotId: Schema.optionalKey(Schema.NullOr(SlotId))
}
const ReadErrors = Schema.Union([NotFound, ServerError])
const ChangeErrors = Schema.Union([NotFound, FunctionRefused, ServerError])

export class FunctionsApi extends RpcGroup.make(
  /** The branch's own functions and those attached to it, without their sources. */
  Rpc.make("ListBranchFunctions", {
    payload: {
      ...Branch,
      status: FunctionStatusFilter,
      names: Schema.optionalKey(FunctionNames),
      ...FunctionListQuery
    },
    success: BranchFunctionPage,
    error: ReadErrors
  }),
  Rpc.make("GetBranchFunction", {
    payload: { ...Branch, name: FunctionName, revisionId: Schema.optionalKey(FunctionRevisionId) },
    success: BranchFunctionSource,
    error: ReadErrors
  }),
  Rpc.make("ListBranchFunctionHistory", {
    payload: { ...Branch, name: FunctionName, offset: Schema.optionalKey(Schema.Natural) },
    success: FunctionHistoryPage,
    error: ReadErrors
  }),
  /** Always at the end of what the branch shows. */
  Rpc.make("ChangeBranchFunction", {
    payload: { chatId: ChatId, forkId: Schema.NullOr(ForkId), change: BranchFunctionChange },
    success: FunctionChanged,
    error: ChangeErrors
  }),
  Rpc.make("ListLibraryFunctions", {
    payload: { status: LibraryStatusFilter, ...FunctionListQuery },
    success: LibraryFunctionPage,
    error: ServerError
  }),
  /** An entry and one revision's source: the newest unless one is named. */
  Rpc.make("GetLibraryFunction", {
    payload: { functionId: FunctionId, revisionId: Schema.optionalKey(FunctionRevisionId) },
    success: Schema.Struct({ function: LibraryFunction, source: FunctionSourceView }),
    error: ReadErrors
  }),
  Rpc.make("ListLibraryFunctionHistory", {
    payload: { functionId: FunctionId, offset: Schema.optionalKey(Schema.Natural) },
    success: FunctionHistoryPage,
    error: ReadErrors
  }),
  /** Where it is attached now, to say before deleting it or erasing it for good. */
  Rpc.make("CountFunctionAttachments", {
    payload: { functionId: FunctionId },
    success: FunctionAttachmentCount,
    error: ReadErrors
  }),
  /** Null once an entry is purged. */
  Rpc.make("ChangeLibraryFunction", {
    payload: { change: LibraryFunctionChange },
    success: Schema.NullOr(LibraryFunction),
    error: ChangeErrors
  })
) {}
