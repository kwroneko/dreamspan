// The output an agent run's later request has room for (ARCHITECTURE §6 "The output limit sent").
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core"
import { ASSUMED_CONTEXT, effectiveContextBudget } from "@dreamspan/shared/modelSettings.ts"
import { Effect } from "effect"
import type { AssembledRequest, ModelInput } from "../assembler/types.ts"
import { GenerationFailed } from "../chat/Generator.ts"
import type { Reader } from "../db/Database.ts"
import { localTextEncoding } from "../providers/localTextModels.ts"
import { contextMargin, minimumReplyRoom } from "../providers/outputLimit.ts"
import { liveSuffix } from "./messages.ts"
import type { FrozenTool } from "./tools.ts"

export interface ReplyRoom {
  readonly tokens: number
  readonly replyLength: number
}

/** The definitions a run's request declares, as counted: its own, then the send and pass tools it offers. */
export const declaredTools = (
  counted: ReadonlyArray<FrozenTool>,
  ends: ReadonlyArray<AgentTool | undefined>
): ReadonlyArray<FrozenTool> =>
  counted.concat(ends.filter((t): t is AgentTool => t !== undefined) as unknown as ReadonlyArray<FrozenTool>)

/** The model's window; unknown, what "Context to send" makes of it. */
export const windowFor = (model: ModelInput, reply: number): number => {
  const setting = model.settings?.samplers?.openai_max_context
  return model.context ?? (setting === undefined ? ASSUMED_CONTEXT : setting + reply)
}

/**
 * The output the next request's context leaves room for, when the run's tool results (or a
 * resumed reply's carried text, `continuation`) grew it past the context size less the Reply
 * length and a margin; undefined while the whole reply fits. The assembler fitted the reply
 * beside the request itself, within the same context size (`contextSize`: the model's "Context
 * to send" within its window; ARCHITECTURE §15 "Stepped history"); this keeps the later requests
 * within it too, with a note (Providers `replyRoom`), never silently.
 *
 * `CountRolloutContext` counts each message's JSON framing as well, so the context is taken as
 * the smaller of that count and the assembled room plus what the run added (the count less the
 * request's alone). The margin (`contextMargin`) keeps counted context plus room below the
 * window, larger where the count isn't the model's own tokenizer. A room below
 * `minimumReplyRoom` fails with a context-overflow message rather than send a request that
 * could write next to nothing (a story run has no summaries to make room). A failed count sends
 * the full Reply length.
 */
export const replyRoomFor = (input: {
  readonly reader: Pick<Reader["Service"], "CountRolloutContext">
  readonly model: ModelInput
  readonly request: AssembledRequest
  readonly messages: ReadonlyArray<AgentMessage>
  readonly tools: ReadonlyArray<FrozenTool>
  readonly continuation: string | undefined
}): Effect.Effect<ReplyRoom | undefined, GenerationFailed> => {
  const { reader, model, request, messages, tools, continuation } = input
  return Effect.gen(function* () {
    if (continuation === undefined && !liveSuffix(messages).some((m) => m.role === "toolResult")) return undefined
    const reply = request.samplers.max_tokens
    const contextSetting = model.settings?.samplers?.openai_max_context
    const budget = effectiveContextBudget({
      contextSetting,
      modelWindow: model.context,
      replyTokens: reply,
      contextTarget: model.settings?.context_target
    })
    const window = windowFor(model, reply)
    const count = (transcript: ReadonlyArray<AgentMessage>, carried?: string) =>
      reader.CountRolloutContext({
        model: JSON.stringify(model),
        request: JSON.stringify(request),
        transcript: JSON.stringify(transcript),
        tools: JSON.stringify(tools),
        ...(carried === undefined ? {} : { continuation: carried })
      })
    const alone = yield* count([])
    const grown = yield* count(messages, continuation)
    const growth = Math.max(0, grown - alone)
    const context = Math.min(grown, budget.maxInput + growth)
    const margin = contextMargin(window, growth, localTextEncoding(model.key) !== null)
    if (context + reply + margin <= window) return undefined
    return { tokens: window - context - margin, replyLength: reply }
  }).pipe(
    Effect.orElseSucceed((): ReplyRoom | undefined => undefined),
    Effect.flatMap((room) =>
      room === undefined || room.tokens >= minimumReplyRoom(room.replyLength)
        ? Effect.succeed(room)
        : Effect.fail(
            new GenerationFailed({
              class: "context_overflow",
              message:
                "The chat's context is too full to leave room for this reply. Lower this model's context size, then try again."
            })
          )
    )
  )
}
