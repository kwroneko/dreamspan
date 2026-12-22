// Model-specific generation and wire settings. Prompt text belongs to the prompt preset.
import { Schema } from "effect"
import { ImportReport } from "./importReport.ts"
import { LegacyPresetDoc, type PresetSamplers } from "./docs/preset.ts"
import { ModelInferHubRouting } from "./inferhubRouting.ts"
import { ModelNagaRouting } from "./nagaRouting.ts"
import { ModelUnoRouterRouting } from "./unorouterRouting.ts"
import { RouterWireApi } from "./providerWire.ts"

export const DEFAULT_SAMPLERS: PresetSamplers = {
  temperature: 1,
  frequency_penalty: 0,
  presence_penalty: 0,
  top_p: 1,
  top_k: 0,
  top_a: 0,
  min_p: 0,
  repetition_penalty: 1,
  // The model's window replaces it (withModelSettings); ASSUMED_CONTEXT when nothing reports one.
  openai_max_context: 128_000,
  openai_max_tokens: 300,
  max_context_unlocked: false,
  seed: -1,
  n: 1,
  reasoning_effort: "auto",
  verbosity: "auto"
}

/** Anthropic Messages `thinking.display`: readable summaries (default, no extra cost) or omitted (lower latency). */
export const ThinkingDisplay = Schema.Literals(["summarized", "omitted"])
export type ThinkingDisplay = typeof ThinkingDisplay.Type

export const ModelSettings = Schema.Struct({
  samplers: Schema.optionalKey(
    LegacyPresetDoc.fields.samplers.mapFields(
      (fields) =>
        Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Schema.optionalKey(value)])) as {
          [K in keyof typeof fields]: Schema.optionalKey<(typeof fields)[K]>
        }
    )
  ),
  context_target: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  names_behavior: Schema.optionalKey(LegacyPresetDoc.fields.names_behavior),
  squash: Schema.optionalKey(Schema.Boolean),
  postprocess: Schema.optionalKey(LegacyPresetDoc.fields.postprocess),
  use_sysprompt: Schema.optionalKey(Schema.Boolean),
  stop: Schema.optionalKey(Schema.Array(Schema.String)),
  logit_bias: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  stream: Schema.optionalKey(Schema.Boolean),
  cacheRetention: Schema.optionalKey(Schema.Literals(["none", "short", "long"])),
  /** Per-model Anthropic Messages `thinking.display` override (absent = Summarized). */
  thinkingDisplay: Schema.optionalKey(ThinkingDisplay),
  routing: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  unorouter: Schema.optionalKey(ModelUnoRouterRouting),
  inferhub: Schema.optionalKey(ModelInferHubRouting),
  naga: Schema.optionalKey(ModelNagaRouting),
  /** Per-model wire API override for multi-dialect routers (absent = Auto). */
  wireApi: Schema.optionalKey(RouterWireApi)
})
export type ModelSettings = typeof ModelSettings.Type

/**
 * The window assumed when no source reports the model's (its setting, the provider's list, a
 * catalog, a limit learned from an error): a modern size, always shown as assumed.
 */
export const ASSUMED_CONTEXT = 128_000
/**
 * The output limit assumed when no source reports the model's (its setting, the provider's list,
 * a catalog): a modern ceiling within the context window, always shown as assumed.
 */
export const ASSUMED_MAX_OUTPUT = 65_536
/**
 * The response length a model without its own gets, within its output limit and a quarter of its
 * context (so the reply reserve never crowds out history).
 */
export const DEFAULT_RESPONSE = 65_536

/** Default reply length when the model sets none: up to `DEFAULT_RESPONSE`, within its output limit and a quarter of its context. */
export const defaultReplyLength = (size: number, maxOutput: number | null | undefined): number =>
  Math.max(1, Math.min(maxOutput ?? DEFAULT_RESPONSE, DEFAULT_RESPONSE, Math.floor(size / 4)))

/**
 * The context size a request is fitted to for default reply sizing: the model's own "Context"
 * setting, within its reported window; without a setting, the window, or `ASSUMED_CONTEXT` when
 * nothing reports one.
 */
export const contextSize = (settings: ModelSettings | undefined, context: number | null | undefined): number =>
  Math.min(settings?.samplers?.openai_max_context ?? context ?? ASSUMED_CONTEXT, context ?? Number.POSITIVE_INFINITY)

export interface EffectiveContextBudget {
  /** Maximum input tokens the assembled request may use. */
  readonly maxInput: number
  /** Stepped-history target input tokens when cutting history. */
  readonly targetInput: number
  /**
   * Reply tokens reserved out of `maximum`: `0` when an explicit Context setting fits beside the
   * reply inside the model's window, or `replyTokens` when the model's window bounds input.
   */
  readonly responseReserve: number
  /** The budget ceiling matching `origins.context`: `maxInput + responseReserve`. */
  readonly maximum: number
  /** True when the user's explicit Context setting (not the model window) is the active limit. */
  readonly limitedBySetting: boolean
}

/**
 * Effective request budget from the model's window, explicit Context cap, reply length and
 * trim target.
 *
 * - An explicit Context setting (`openai_max_context`) caps request input tokens directly, so
 *   setting e.g. 80,000 Context with 65,536 Reply length on a 1M-window model gives the full
 *   80,000 input tokens instead of subtracting 65,536 from 80,000.
 * - The model's actual window (`modelWindow`, or `ASSUMED_CONTEXT` when Context is unset) still
 *   reserves `replyTokens` so `input + reply <= window` on shared-window APIs.
 * - `targetInput` (default 80% of available input, or explicit `contextTarget`) is always an
 *   input token count bounded by `maxInput`, never subtracting `replyTokens` from the target.
 */
export const effectiveContextBudget = (input: {
  readonly contextSetting?: number | undefined
  readonly modelWindow?: number | null | undefined
  readonly replyTokens: number
  readonly contextTarget?: number | undefined
}): EffectiveContextBudget => {
  const { contextSetting, modelWindow, replyTokens, contextTarget } = input
  const hasKnownWindow = typeof modelWindow === "number" && Number.isFinite(modelWindow)
  const windowInput = hasKnownWindow
    ? modelWindow - replyTokens
    : contextSetting === undefined
      ? ASSUMED_CONTEXT - replyTokens
      : Number.POSITIVE_INFINITY

  if (contextSetting !== undefined && contextSetting <= windowInput) {
    const maxInput = contextSetting
    const positiveMax = Math.max(0, maxInput)
    const targetInput = Math.min(positiveMax, contextTarget ?? Math.floor(positiveMax * 0.8))
    return {
      maxInput,
      targetInput,
      responseReserve: 0,
      maximum: maxInput,
      limitedBySetting: true
    }
  }

  const window = hasKnownWindow ? modelWindow : ASSUMED_CONTEXT
  const maxInput = window - replyTokens
  const positiveMax = Math.max(0, maxInput)
  const targetInput = Math.min(positiveMax, contextTarget ?? Math.floor(positiveMax * 0.8))
  return {
    maxInput,
    targetInput,
    responseReserve: replyTokens,
    maximum: window,
    limitedBySetting: false
  }
}

/**
 * Compatibility view for the ST composer; never persisted as a prompt document. `context` and
 * `maxOutput` are the model's reported limits (null when unknown); the model's own context size
 * and response length win over the defaults derived from them.
 */
export const withModelSettings = (
  doc: LegacyPresetDoc,
  settings: ModelSettings,
  context: number | null | undefined,
  maxOutput: number | null | undefined
): LegacyPresetDoc => {
  const { context_target, ...text } = doc
  void context_target
  const window = context ?? ASSUMED_CONTEXT
  const size = contextSize(settings, context)
  return {
    ...text,
    samplers: {
      ...DEFAULT_SAMPLERS,
      openai_max_context: window,
      openai_max_tokens: defaultReplyLength(size, maxOutput),
      ...settings.samplers
    },
    names_behavior: settings.names_behavior ?? "default",
    squash: settings.squash ?? false,
    postprocess: settings.postprocess ?? "none",
    use_sysprompt: settings.use_sysprompt ?? true,
    ...(settings.context_target === undefined ? {} : { context_target: settings.context_target })
  }
}

export const StSettingsImport = Schema.Struct({
  report: ImportReport,
  model: Schema.NullOr(ModelSettings),
  connection: Schema.NullOr(
    Schema.Struct({ kind: Schema.String, baseUrl: Schema.NullOr(Schema.String), model: Schema.NullOr(Schema.String) })
  )
})
export type StSettingsImport = typeof StSettingsImport.Type

/**
 * The reasoning levels a request can ask for (pi-ai's thinking levels), as the model's "Reasoning
 * effort" setting names them; each provider maps them onto its own field (assembler/wire.ts).
 */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
export const ReasoningEffort = Schema.Literals(REASONING_EFFORTS)
export type ReasoningEffort = typeof ReasoningEffort.Type

export const EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max"
}

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  typeof value === "string" && (REASONING_EFFORTS as ReadonlyArray<string>).includes(value)

/**
 * The levels a model takes: none where it doesn't reason; else every level its thinking-level map
 * doesn't mark unsupported (null). `reasoning` and `thinkingLevels` as `resolveModel` resolves them.
 */
export const supportedEfforts = (model: {
  readonly reasoning: { readonly value: boolean }
  readonly thinkingLevels: { readonly value: Readonly<Record<string, string | null>> | null }
}): ReadonlyArray<ReasoningEffort> =>
  model.reasoning.value ? REASONING_EFFORTS.filter((level) => model.thinkingLevels.value?.[level] !== null) : []
