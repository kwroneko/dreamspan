import type { BudgetOrigins } from "@dreamspan/shared/inspectorApi.ts"
import { need, type Assembly } from "./pipeline.ts"
import type { ModelInput } from "./types.ts"
import {
  ASSUMED_CONTEXT,
  contextSize,
  defaultReplyLength,
  effectiveContextBudget
} from "@dreamspan/shared/modelSettings.ts"

/**
 * The effective request budget for an assembly: an explicit Context setting caps input directly
 * while the model's window still reserves the reply (plus any schema-continuation prefix output).
 */
export const assemblyBudget = (assembly: Assembly, extraOutput = 0) => {
  const preset = need(assembly, "preset").doc
  const model = assembly.model
  return effectiveContextBudget({
    contextSetting: model?.settings?.samplers?.openai_max_context,
    modelWindow: model?.context,
    replyTokens: preset.samplers.openai_max_tokens + extraOutput,
    contextTarget: preset.context_target
  })
}

/**
 * The input budget: the maximum input tokens a request may use. An explicit Context setting caps
 * input directly within the room the model's window leaves beside the reply.
 */
export const contextBudget = (assembly: Assembly) => assemblyBudget(assembly).maxInput

/**
 * What limits the context, with its size in tokens, for the notes on what was left out: the
 * model's own "Context", its window, or the window assumed when nothing reports one.
 */
export const contextLimit = (assembly: Assembly) => {
  const budget = assemblyBudget(assembly)
  const model = assembly.model
  const tokens = `(${budget.maximum.toLocaleString("en-US")} tokens)`
  if (budget.limitedBySetting) return `the context size set for this model ${tokens}`
  if (model?.context === budget.maximum) return `this model's context window ${tokens}`
  if (model && model.context == null && budget.maximum === ASSUMED_CONTEXT)
    return `the context window assumed for this model ${tokens}`
  return `the context size ${tokens}`
}

/** ST's default lore budget; our layouts also enforce a stable tail allowance. */
export const loreBudget = (assembly: Assembly) => Math.max(1, Math.round(contextBudget(assembly) * 0.25))

/** [P] Size eligible stored content, independent of matching, probability and macro draws. */
export const loreAllowance = (assembly: Assembly) => {
  let characters = 0
  let entries = 0
  for (const book of assembly.lorebooks ?? []) {
    for (const entry of book.doc.entries) {
      if (!entry.enabled || (!entry.constant && !entry.keys.length) || !entry.content) continue
      characters += entry.content.length
      entries++
    }
  }
  // Joined nonempty contents plus one system message. Expansion overflow is cut, never borrowed.
  return Math.min(loreBudget(assembly), entries ? Math.ceil((characters + entries - 1) / 4) + 3 : 0)
}

/**
 * Where the budget's context size, reply reserve and target come from (`withModelSettings`): the
 * model's own setting, or for the context size its window, from whichever source gave it.
 */
export const budgetOrigins = (model: ModelInput | null, replyTokens?: number): BudgetOrigins => {
  const samplers = model?.settings?.samplers
  const window = model?.context ?? null
  const setting = samplers?.openai_max_context
  const source = model?.contextSource ?? "unknown"
  const reply =
    replyTokens ??
    samplers?.openai_max_tokens ??
    defaultReplyLength(contextSize(model?.settings, window), model?.maxOutput)
  const { limitedBySetting } = effectiveContextBudget({
    contextSetting: setting,
    modelWindow: window,
    replyTokens: reply,
    contextTarget: model?.settings?.context_target
  })
  return {
    context: limitedBySetting
      ? "setting"
      : // A provider sets only caching fields, never the window.
        source === "unknown" || source === "provider" || window === null
        ? "assumed"
        : source,
    ...(model?.contextCatalog && source === "catalog" ? { catalog: model.contextCatalog } : {}),
    reserve: samplers?.openai_max_tokens === undefined ? "default" : "setting",
    target: model?.settings?.context_target === undefined ? "default" : "setting",
    model: model ? { connectionId: model.connectionId, modelId: model.modelId } : null
  }
}
