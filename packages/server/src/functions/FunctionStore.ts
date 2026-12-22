// Stored functions on the main thread (ARCHITECTURE.md "Stored JavaScript functions"): the one door
// through which users' RPCs (api/functions.ts) and agent tools change and read them. It checks a
// body before a write and says who is asking; the database workers check everything else.
import { type FunctionDefinition, FunctionRefused } from "@dreamspan/shared/functions.ts"
import type {
  AgentFunctionChange,
  AgentLibraryFunctionChange,
  FrozenFunction,
  FunctionId,
  FunctionRevisionId
} from "@dreamspan/shared/functions.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import { Context, Effect } from "effect"
import type { ToolContext } from "../agent/tools.ts"
import type { LibrarySightPosition } from "../db/ops.ts"

/**
 * Checks a definition of this user's before any revision of it is written. The server provides
 * `functionBodyCheckLayer` (functionBodyCheck.ts) where JavaScript is on: it parses the body as a
 * strict async function's, without running it, and fails with `FunctionRefused` reason `invalid`,
 * its message giving line and column, or `unavailable` when it couldn't tell. It runs before the
 * storage operation, so never inside a transaction, and leaves the parsing to the runtime's helper
 * process. Without a checker, writes of new bodies fail.
 */
export const FunctionBodyCheck = Context.Reference<
  (definition: FunctionDefinition, userId: UserId) => Effect.Effect<void, FunctionRefused>
>("rp/functions/FunctionBodyCheck", {
  defaultValue: () => () =>
    Effect.fail(
      new FunctionRefused({
        reason: "unavailable",
        message: "JavaScript function checking is unavailable on this server."
      })
    )
})

/** Runs the body check on the definition a change carries, if it carries one. */
export const checkChange = (change: object, userId: UserId) =>
  Effect.gen(function* () {
    if (!("definition" in change)) return
    const check = yield* FunctionBodyCheck
    yield* check(change.definition as FunctionDefinition, userId)
  })

/** The parts of a tool's context these take: whose run it is, where it writes, and as which agent. */
type Caller = Pick<
  ToolContext,
  | "userId"
  | "chatId"
  | "forkId"
  | "slotId"
  | "versionId"
  | "rolloutId"
  | "toolCallId"
  | "noteAgent"
  | "reader"
  | "writer"
>

/**
 * The functions one agent run can reach, for tools and the runtime. Everything is read at the
 * reply's own message and version, so a run sees its own changes and never another swipe's.
 */
export const agentFunctions = (
  ctx: Caller & Partial<Pick<ToolContext, "leafSlotId">> & { readonly approvalDigest?: string | undefined }
) => {
  const agent = ctx.noteAgent ?? WRITER_AGENT
  const at = {
    userId: ctx.userId,
    chatId: ctx.chatId,
    forkId: ctx.forkId,
    slotId: ctx.slotId,
    versionId: ctx.versionId
  }
  /** The library is a workshop's to read and write; in a story it isn't there. */
  const inWorkshop = Effect.gen(function* () {
    const chat = yield* ctx.reader.GetChat({ userId: ctx.userId, chatId: ctx.chatId })
    if (chatKinds.get(chat.kind)?.allowsOutside !== true)
      return yield* new FunctionRefused({
        reason: "read_only",
        message: "Only a workshop can use the function library. Save the function in this story instead."
      })
  })
  return {
    /** What to freeze for an invocation; after the run's own changes, `advanceFunctionTable`. */
    table: () => ctx.reader.ReadFunctionTable({ ...at, agent }),
    /** The sources of frozen functions about to be called, checked again now. */
    load: (functions: ReadonlyArray<Pick<FrozenFunction, "name" | "source" | "functionId" | "revisionId">>) =>
      ctx.reader.LoadFunctionSources({
        ...at,
        agent,
        functions: functions.map(({ name, source, functionId, revisionId }) => ({
          name,
          source,
          functionId,
          revisionId
        }))
      }),
    list: (ask: Omit<Parameters<ToolContext["reader"]["ListBranchFunctions"]>[0], keyof typeof at | "agent">) =>
      ctx.reader.ListBranchFunctions({ ...ask, ...at, agent }),
    /** One source, by name: the revision in force, or an earlier one the name had on this branch. */
    read: (ask: Pick<Parameters<ToolContext["reader"]["GetBranchFunction"]>[0], "name" | "revisionId">) =>
      ctx.reader.GetBranchFunction({ ...ask, ...at, agent }),
    /** The revisions one of the branch's own names has had here, newest first; attachments have none. */
    history: (ask: Pick<Parameters<ToolContext["reader"]["ListBranchFunctionHistory"]>[0], "name" | "offset">) =>
      ctx.reader.ListBranchFunctionHistory({ ...ask, ...at }),
    /**
     * What this call id's own earlier `change` did, from its receipt alone: null when it did nothing
     * or was refused. For a run that lost the answer; it writes nothing and checks no body.
     */
    recovered: () =>
      ctx.reader.RecoverFunctionChange({
        userId: ctx.userId,
        rolloutId: ctx.rolloutId,
        toolCallId: ctx.toolCallId
      }),
    /** Saves, removes, archives or restores one of the branch's own functions. */
    change: (change: AgentFunctionChange) =>
      Effect.andThen(
        checkChange(change, ctx.userId),
        ctx.writer.ApplyFunctionEffect({
          userId: ctx.userId,
          rolloutId: ctx.rolloutId,
          toolCallId: ctx.toolCallId,
          change
        })
      ),
    library: {
      list: (ask: Omit<Parameters<ToolContext["reader"]["ListLibraryFunctions"]>[0], "userId">) =>
        Effect.andThen(inWorkshop, ctx.reader.ListLibraryFunctions({ ...ask, userId: ctx.userId })),
      read: (ask: Omit<Parameters<ToolContext["reader"]["GetLibraryFunction"]>[0], "userId">) =>
        Effect.andThen(inWorkshop, ctx.reader.GetLibraryFunction({ ...ask, userId: ctx.userId })),
      /** Whether the assistant may see this revision without asking: made here, or attached at exactly it. */
      inView: (functionId: FunctionId, revisionId: FunctionRevisionId) =>
        Effect.map(
          ctx.reader.LibraryFunctionSight({
            userId: ctx.userId,
            chatId: ctx.chatId,
            rolloutId: ctx.rolloutId,
            forkId: ctx.forkId,
            leafSlotId: ctx.leafSlotId ?? null,
            agent,
            functionId
          }),
          ({ made, pinned }) => made || pinned.includes(revisionId)
        ),
      /**
       * Needs the workshop's `library.write` (the tool's `capability`), and for an entry outside view
       * its `library.functions` too. The write checks both again, from `position` on (librarySight.ts).
       */
      change: (change: AgentLibraryFunctionChange, position?: LibrarySightPosition) =>
        Effect.andThen(
          checkChange(change, ctx.userId),
          ctx.writer.AgentChangeLibraryFunction({
            userId: ctx.userId,
            rolloutId: ctx.rolloutId,
            toolCallId: ctx.toolCallId,
            ...(ctx.approvalDigest === undefined ? {} : { approvalDigest: ctx.approvalDigest }),
            ...(position === undefined ? {} : { functionSight: { ...position, agent } }),
            change
          })
        )
    }
  }
}
