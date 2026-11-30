import { Effect } from "effect"
import { tokensOf } from "../assembler/st.ts"
import { AssemblyFailed, type ContextSnapshot } from "../assembler/types.ts"

/**
 * The output limit a summary request is sent with: its full limit (`summaryOutput`, thinking room
 * included), cut to what its context leaves after the input. The one rule both the request
 * (`fitSummaryOutput`) and planning (`plannedSummaryOutput`) follow, so the two can't drift.
 */
export const fittedSummaryOutput = (full: number, left: number) => Math.max(0, Math.min(full, Math.floor(left)))

/**
 * The output planning leaves room for in `space` tokens (the summary model's context after the
 * request's fixed part), fitted by `fittedSummaryOutput` as the request is: the full limit where it
 * fits beside the chunk. Where it doesn't, the summary's own allowance (`minimum`) always stays,
 * and the thinking room keeps the larger of what a chunk of `chunk` tokens leaves at its clipped
 * worst (1.5 times) and half of the rest; the chunk takes the other half. When not even the
 * allowance fits, no chunk does. The chunk sent is at most that worst case, so the limit the
 * request is fitted to at send time is at least this.
 */
export const plannedSummaryOutput = (input: {
  readonly full: number
  readonly minimum: number
  readonly space: number
  readonly chunk: number
}) => {
  const beside = fittedSummaryOutput(input.full, input.space - Math.ceil(input.chunk * 1.5))
  const shared = fittedSummaryOutput(input.full, input.minimum + Math.max(0, (input.space - input.minimum) / 2))
  return Math.min(input.full, Math.max(input.minimum, beside, shared))
}

/** Fixed context admission after registered shaping, shared by fresh jobs and rebuilds. */
export const fitSummaryOutput = (snapshot: ContextSnapshot) => {
  const available = Math.floor(
    (snapshot.inputs.model?.context ?? Infinity) - snapshot.request.messages.reduce((n, m) => n + tokensOf(m), 0)
  )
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
        max_tokens: fittedSummaryOutput(snapshot.request.samplers.max_tokens, available)
      }
    }
  })
}
