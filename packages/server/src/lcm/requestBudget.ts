import { ASSUMED_CONTEXT } from "@dreamspan/shared/modelSettings.ts"
import { Effect } from "effect"
import { tokensOf } from "../assembler/st.ts"
import { AssemblyFailed, type ContextSnapshot } from "../assembler/types.ts"

/** Fixed context admission after registered shaping, shared by fresh jobs and rebuilds. */
export const fitSummaryOutput = (snapshot: ContextSnapshot, recordedOutput?: number) => {
  const model = snapshot.inputs.model
  const window =
    model?.context ?? (model?.settings?.samplers?.openai_max_context === undefined ? ASSUMED_CONTEXT : Infinity)
  const available = Math.floor(window - snapshot.request.messages.reduce((n, m) => n + tokensOf(m), 0))
  if (available < 1)
    return Effect.fail(
      new AssemblyFailed({
        reason: "budget",
        message: "The pinned summary prefix and chunk exceed the model context."
      })
    )
  return Effect.succeed({
    ...snapshot,
    request: {
      ...snapshot.request,
      samplers: {
        ...snapshot.request.samplers,
        // Replays retain the limit sent, including older summary-specific limits.
        max_tokens: Math.min(
          recordedOutput ?? Math.min(snapshot.request.samplers.max_tokens, model?.maxOutput ?? Infinity),
          available
        )
      }
    }
  })
}
