// The database writes that can change what a running agent may use. Whoever holds data on the
// strength of that access is told as soon as one is done (javascript/scratchActors.ts) and
// compares. Writes that only give access count too: what a script was given while it ran and then
// lost would otherwise look as if it never had it.
import { Effect, Exit, type Scope } from "effect"
import type { Writer } from "../db/Database.ts"

type Write = keyof Writer["Service"]

/** On the account named by `userId`. */
const ACCOUNT_WRITES = [
  // A workshop's choices, the library's Allow always, answers that allow more than one call
  "SetWorkshopGrant",
  "RemoveLibraryGrant",
  "AnswerToolApproval",
  "SettleToolApproval",
  "DeleteChat",
  "DeleteChatGroup",
  // A folder someone shares with them, accepted
  "AnswerShareInvitation",
  // The user's own switches and allowed tools of an MCP server
  "SetMcpUse",
  // A story's servers: the branch's choices, the slots, and the workflow with its stages
  "AddStateEvent",
  "AddStateEvents",
  "SetSlotToolBinding",
  "SetGenerationDefaults",
  "ChangeGenerationDefaults",
  "CommitEditorDrafts",
  "CheckpointLiveText",
  "RestoreRevision",
  "ImportFile",
  "ApplyLibraryReplace",
  "UndoLibraryEdit",
  "EditRef",
  "MergeFollowed",
  "ResolveMerge",
  "CommitForkMerge",
  "UndoForkMerge",
  "DeleteEntity",
  "AgentReviseEntity",
  "AgentRevertRevision",
  "ApplyAgentChangeset",
  "RevertLibraryChange",
  "RedoLibraryChange",
  "UndoRolloutEffect",
  "UndoRolloutEffects",
  // Which messages and swipes a branch shows, as its choices can be attached to one
  "SelectVersion",
  "AddSelectedVersion",
  "SelectAndDrain",
  "DeleteVersion",
  "DeleteMessage",
  "DeleteMessages",
  "DeleteFork",
  "MoveMessage",
  "UndoMove"
] as const satisfies ReadonlyArray<Write>

/** Also on whoever else uses what was changed: a shared server or folder, or what an account shares. */
const SHARED_WRITES = [
  // A disabled account's folders are gone for those it shares them with
  "SetUserDisabled",
  "UpdateMcpConnection",
  "SaveMcpCatalog",
  "SetMcpShare",
  "DeleteMcpConnection",
  "RestoreBinItem",
  "RestoreBinItems",
  "ClearCapabilityGrants",
  "InviteToFolder",
  "RebindFolderShare",
  "StopSharingFolder",
  // Suspends the folder's shares; a move can replace one recorded where it goes
  "BinFile",
  "MoveFileReferences"
] as const satisfies ReadonlyArray<Write>

const account: ReadonlySet<string> = new Set(ACCOUNT_WRITES)
const shared: ReadonlySet<string> = new Set(SHARED_WRITES)

/**
 * The writer, answering such a write only once `changed` is done, also when the write failed. A
 * caller that is cut off isn't held up: its write is cancelled as ever, but one the worker already
 * began may still be stored, so `changed` runs in `scope`, now and once that write is over.
 */
export const watchAccessWrites = (
  writer: Writer["Service"],
  changed: (userId?: string) => Effect.Effect<void>,
  scope: Scope.Scope
): Writer["Service"] => {
  // The worker does one operation at a time and has the cancellation by now, so when it answers
  // this one, the write before it is stored or undone.
  const settled = Effect.suspend(() => Effect.exit(writer.Ready()))
  const told = <A, E, R>(written: Effect.Effect<A, E, R>, tell: Effect.Effect<void>) =>
    Effect.onExit(written, (exit) =>
      Exit.hasInterrupts(exit)
        ? Effect.all([tell, Effect.andThen(settled, tell)], { concurrency: "unbounded", discard: true }).pipe(
            Effect.forkIn(scope),
            Effect.asVoid
          )
        : tell
    )
  return new Proxy(writer, {
    get: (target, name, receiver) => {
      const original = Reflect.get(target, name, receiver)
      if (typeof name !== "string" || typeof original !== "function") return original
      const agents = name === "RunWorkshopOperation"
      if (!agents && !account.has(name) && !shared.has(name)) return original
      return (payload: { readonly userId?: string; readonly operation?: string }, ...rest: ReadonlyArray<unknown>) => {
        const written = original(payload, ...rest)
        // One of these writes, made by an agent's own tool.
        const operation = agents ? payload.operation! : name
        return shared.has(operation)
          ? told(written, changed())
          : account.has(operation)
            ? told(written, changed(payload.userId))
            : written
      }
    }
  })
}
