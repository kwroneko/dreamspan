// The RPC that tests a stored function against fixtures (@dreamspan/shared/functionTestApi.ts), for
// the user alone. It has the reader and no writer: it finds the functions in reach, checks that
// everything named is the user's, and leaves the run to functions/functionTest.ts.
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound, ServerError } from "@dreamspan/shared/errors.ts"
import type { FrozenFunction, FunctionId } from "@dreamspan/shared/functions.ts"
import {
  type FunctionTestApi,
  FunctionTestRefused,
  type FunctionTestRequest
} from "@dreamspan/shared/functionTestApi.ts"
import { Effect } from "effect"
import { javaScriptAvailability } from "../agent/javascript/availability.ts"
import { JavaScriptCallError } from "../agent/javascript/runtime.ts"
import { AppConfig } from "../config.ts"
import { Reader } from "../db/Database.ts"
import { testFunction } from "../functions/functionTest.ts"
import { internal } from "./internal.ts"

/** An agent that has no attachments of its own, only everyone's. No agent's id is empty. */
const EVERY_AGENT = ""

export const makeFunctionTestHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const config = yield* AppConfig

  /** Which function the definition is of, once its saved revision is found to be the user's. */
  const testedId = (userId: UserId, { definition, revisionId, target, attachment }: FunctionTestRequest) =>
    Effect.gen(function* () {
      const libraryId = attachment?.functionId ?? (target.kind === "library" ? target.functionId : null)
      const revision = revisionId === null ? {} : { revisionId }
      if (libraryId !== null) {
        yield* reader.GetLibraryFunction({ userId, functionId: libraryId, ...revision })
        return libraryId
      }
      if (revisionId === null) return "new" as FunctionId
      const missing = new NotFound({ entity: "function revision", id: revisionId })
      if (target.kind === "library") return yield* missing
      const { chatId, forkId } = target
      const found = yield* reader.GetBranchFunction({ userId, chatId, forkId, name: definition.name, revisionId })
      // An attached one is tested as an attachment.
      return found.source === "local" ? found.revision.functionId : yield* missing
    })

  /** The functions in reach of the tested one, and how to read one's source when it's called. */
  const inReach = (userId: UserId, { target, agent }: FunctionTestRequest) => {
    if (target.kind === "library")
      return {
        table: reader.ReadLibraryFunctionTable({ userId }),
        source: ({ functionId, revisionId }: FrozenFunction) =>
          Effect.map(reader.GetLibraryFunction({ userId, functionId, revisionId }), ({ function: now, source }) =>
            now.archivedAt === null && now.deletedAt === null ? source.definition.body : undefined
          )
      }
    const at = { userId, chatId: target.chatId, forkId: target.forkId, agent: agent ?? EVERY_AGENT }
    return {
      table: reader.ReadFunctionTable(at),
      source: ({ name, source, functionId, revisionId }: FrozenFunction) =>
        Effect.map(
          reader.LoadFunctionSources({ ...at, functions: [{ name, source, functionId, revisionId }] }),
          ([loaded]) => loaded?.body
        )
    }
  }

  return {
    RunFunctionTest: (request) =>
      Effect.gen(function* () {
        const { id: userId } = yield* CurrentUser
        const now = yield* javaScriptAvailability(config)
        if (!now.available) return yield* new FunctionTestRefused({ reason: "unavailable", message: `${now.reason}.` })
        const { table: read, source } = inReach(userId, request)
        // First, as it finds out whose chat it is.
        const table = yield* read
        const functionId = yield* testedId(userId, request)
        const { definition, input, tools, attachment } = request
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
        const run = yield* Effect.promise((signal) =>
          testFunction({
            config: config.javaScript,
            definition,
            name: attachment?.alias ?? definition.name,
            functionId,
            table,
            load: async (fn, stopped) => {
              const body = await runPromise(source(fn), { signal: stopped })
              if (body !== undefined) return body
              throw new JavaScriptCallError("function_unavailable", `fn.${fn.name} is no longer available here`)
            },
            input,
            tools,
            signal
          })
        )
        if (run._tag === "Tested") return run.result
        if (run.reason === "busy" || run.reason === "unavailable")
          return yield* new FunctionTestRefused({ reason: run.reason, message: `${run.message}.` })
        yield* Effect.logWarning(`A function's test didn't run: ${run.reason}`)
        return yield* new ServerError({ message: "The test couldn't be run. Try again." })
      }).pipe(internal("RunFunctionTest"))
  } satisfies Parameters<typeof FunctionTestApi.of>[0]
})
