// The database writes that can take away something a running agent may use. Whoever holds data on
// the strength of that access is told as soon as one is done (javascript/scratchActors.ts). A
// write listed here needn't have taken anything: the listener compares.
import { Effect } from "effect"
import type { Writer } from "../db/Database.ts"

type Write = keyof Writer["Service"]

/** On the account named by `userId`. */
const ACCOUNT_WRITES = [
  // A workshop's choices, the library's Allow always, and the account itself
  "SetWorkshopGrant",
  "RemoveLibraryGrant",
  "SetUserDisabled",
  "DeleteChat",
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
  "UndoRolloutEffects"
] as const satisfies ReadonlyArray<Write>

/** On whoever else uses what was changed: a shared server or folder. */
const SHARED_WRITES = [
  "UpdateMcpConnection",
  "SaveMcpCatalog",
  "SetMcpShare",
  "DeleteMcpConnection",
  "ClearCapabilityGrants",
  "InviteToFolder",
  "RebindFolderShare",
  "StopSharingFolder"
] as const satisfies ReadonlyArray<Write>

const account: ReadonlySet<string> = new Set(ACCOUNT_WRITES)
const shared: ReadonlySet<string> = new Set(SHARED_WRITES)

/**
 * The writer, answering such a write only once `changed` is done. Told also when the write failed
 * or its caller was cut off, since it may have been stored all the same.
 */
export const watchAccessWrites = (
  writer: Writer["Service"],
  changed: (userId?: string) => Effect.Effect<void>
): Writer["Service"] =>
  new Proxy(writer, {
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
          ? Effect.onExit(written, () => changed())
          : account.has(operation)
            ? Effect.onExit(written, () => changed(payload.userId))
            : written
      }
    }
  })
