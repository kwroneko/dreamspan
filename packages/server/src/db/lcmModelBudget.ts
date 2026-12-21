// Retention belongs to the reply window; a different summary model bounds only the chunks.
// These are local worker assemblies. Neither measurement starts a provider request.
import { Effect, type Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { effectiveContextBudget } from "@dreamspan/shared/modelSettings.ts"
import { backlogLength, BUILTIN_SUMMARY_INSTRUCTION, type ResolvedLcm } from "@dreamspan/shared/lcmSettings.ts"
import { WORKSHOP_SUMMARY_INSTRUCTION } from "@dreamspan/shared/workshopLcm.ts"
import type { Assembler } from "../assembler/assembler.ts"
import { AssemblySources } from "../assembler/pipeline.ts"
import { AssemblyFailed, type ContextSnapshot, type ModelInput } from "../assembler/types.ts"
import { tokensOf } from "../assembler/st.ts"

export const planningContext = Effect.fnUntraced(function* (
  assembler: Assembler,
  layer: Layer.Layer<AssemblySources>,
  fallback: ModelInput,
  agent?: import("../assembler/types.ts").AgentAssembly,
  noteAgent: string = WRITER_AGENT
) {
  return yield* Effect.gen(function* () {
    const base = yield* AssemblySources
    return yield* assembler
      .assemble({
        noteAgent,
        ...(agent ? { agent } : {}),
        now: Date.now(),
        timeZone: "UTC",
        frozen: {},
        random: Math.random
      })
      .pipe(
        Effect.provideService(AssemblySources, {
          ...base,
          model: (binding) =>
            base.model(binding).pipe(
              Effect.map((model) => model ?? fallback),
              Effect.catchTag("AssemblyFailed", (error) =>
                error.reason === "no_model" ? Effect.succeed(fallback) : Effect.fail(error)
              )
            )
        })
      )
  }).pipe(Effect.provide(layer))
})

export const summaryChunkBudget = Effect.fnUntraced(function* ({
  sql,
  assembler,
  layer,
  model,
  reply,
  settings,
  configuredStyle,
  chatId,
  countPrefix = false,
  exact = false,
  target = settings.leafTarget,
  layerMax
}: {
  sql: SqlClient.SqlClient
  assembler: Assembler
  layer: Layer.Layer<AssemblySources>
  model: ModelInput
  reply: ContextSnapshot
  settings: ResolvedLcm
  configuredStyle: string | undefined
  chatId: string
  countPrefix?: boolean
  /** Measure the room with the reply's model too: a chunk of older history can be larger than the reply's window. */
  exact?: boolean
  /** The length requested in the instruction. */
  target?: number
  /** Leave room for the summary block grown to its maximum, beyond what it holds now. */
  layerMax?: number
}) {
  const sameModel = model.modelId === reply.inputs.model?.modelId
  if (sameModel && !countPrefix && !exact) return { room: Infinity, prefix: null, tooSmall: null }
  const [chat] = yield* sql<{ kind: string }>`SELECT kind FROM chats WHERE id=${chatId}`
  const workshop = chatKinds.get(chat?.kind ?? "")?.summaryTranscript === true
  const selector = assembler.summaryStyles.get("settings")
  if (!selector)
    return yield* new AssemblyFailed({ reason: "invalid_document", message: "Summary style selection is unavailable." })
  const budget = yield* Effect.gen(function* () {
    const base = yield* AssemblySources
    return yield* assembler
      .assemble({
        now: reply.inputs.now,
        timeZone: reply.inputs.timeZone,
        frozen: {},
        random: Math.random,
        summarizing: true,
        ...(reply.agentAssembly?.stageContinuity === "persistent" && reply.noteAgent
          ? { noteAgent: reply.noteAgent }
          : {}),
        ...(reply.agentAssembly?.stageContinuity === "persistent" ? { agent: reply.agentAssembly } : {}),
        summaryInstruction: { target },
        summaryJob: {
          id: "planning",
          inputs: [],
          clipTokens: 1,
          tail: settings.tail ?? (workshop ? WORKSHOP_SUMMARY_INSTRUCTION : BUILTIN_SUMMARY_INSTRUCTION),
          style: selector.select(configuredStyle),
          ...(workshop ? { workshop: true } : {}),
          ...(settings.withPreset === "raw" ? { withPreset: false } : {}),
          ...(workshop && settings.withPreset === "raw" ? { workshopTranscript: [] } : {})
        }
      })
      .pipe(
        Effect.provideService(AssemblySources, {
          ...base,
          model: () => Effect.succeed(model),
          history: () => Effect.succeed({ entries: [], older: null }),
          historyStart: () => Effect.succeed(null),
          historyRevision: () => Effect.succeed(0),
          messageCount: () => Effect.succeed(0)
        })
      )
  }).pipe(Effect.provide(layer))
  const layerSent = new Set<number>()
  if (layerMax !== undefined)
    for (const piece of budget.pieces)
      if (piece.source.kind === "summary") for (const index of piece.messages) layerSent.add(index)
  const layerNow = budget.request.messages.reduce((n, m, index) => n + (layerSent.has(index) ? tokensOf(m) : 0), 0)
  // Use the same input budget as the model's normal request. A separate input
  // setting that already fits beside the reply doesn't need a second deduction.
  const output = Math.min(budget.request.samplers.max_tokens, model.maxOutput ?? Infinity)
  const { maxInput, maximum } = effectiveContextBudget({
    contextSetting: model.settings?.samplers?.openai_max_context,
    modelWindow: model.context,
    replyTokens: output
  })
  const space =
    maxInput -
    budget.request.messages.reduce((n, message) => n + tokensOf(message), 0) -
    (layerMax === undefined ? 0 : Math.max(0, layerMax - layerNow))
  // Oversized individual messages can be clipped at 1.5 times the planned input size.
  const measured = Math.max(0, Math.floor(space / 1.5))
  const room = sameModel && !exact ? Infinity : measured
  const tooSmall = measured < 1 ? { context: maximum, output } : null
  if (!countPrefix) return { room, prefix: null, tooSmall }
  // The estimate counts the variable layer and summary instruction separately.
  const variable = new Set<number>()
  for (const piece of budget.pieces) {
    if (piece.source.kind === "message" || piece.source.kind === "summary" || piece.id === "lcm:instruction")
      for (const index of piece.messages) variable.add(index)
  }
  const prefix =
    settings.withPreset === "raw"
      ? 0
      : budget.request.messages.reduce((n, message, index) => n + (variable.has(index) ? 0 : tokensOf(message)), 0)
  return { room, prefix, tooSmall }
})

/**
 * The chunk for older history that's already there (DESIGN §8, 2026-11-29): the setting, scaled
 * down to what the summary model's context leaves after the fixed part (preset, cards), the summary
 * block at its maximum and the model’s reply reserve. It
 * `applies` only when it is larger than the running chat's chunk.
 */
export const backlogChunk = Effect.fnUntraced(function* (
  input: Omit<Parameters<typeof summaryChunkBudget>[0], "exact" | "target" | "layerMax" | "countPrefix"> & {
    readonly leafInput: number
    readonly layerMax: number
  }
) {
  const { leafInput, layerMax, ...rest } = input
  const wanted = input.settings.backlogInput
  const { room } = yield* summaryChunkBudget({
    ...rest,
    exact: true,
    target: backlogLength(input.settings.leafTarget, wanted),
    layerMax
  })
  const chunk = Math.max(0, Math.min(wanted, room))
  return {
    chunk,
    length: backlogLength(input.settings.leafTarget, chunk),
    clamped: chunk < wanted,
    applies: chunk > leafInput
  }
})
