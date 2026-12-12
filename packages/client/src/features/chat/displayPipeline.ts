import type { Version } from "@dreamspan/shared/chat.ts"
import type { DisplayPrefs } from "@dreamspan/shared/chatApi.ts"
import type { RegexScript } from "@dreamspan/shared/docs/preset.ts"
import type { CardFields } from "@dreamspan/shared/macros/context.ts"
import { makeRegistry } from "../../registry.ts"
import type { DisplayNames } from "./macros.ts"
import { macroDisplayPart } from "./displayParts.ts"

export interface DisplayInput {
  readonly text: string
  readonly version: Version
  readonly names: DisplayNames
  readonly card: CardFields
  readonly prefs: DisplayPrefs
  readonly scripts: ReadonlyArray<RegexScript>
  /** ST's placement: 1 user input, 2 AI output, 6 reasoning. */
  readonly placement: 1 | 2 | 6
  readonly depth: number | null
  readonly streaming?: boolean
  /** Expanded preset prefill to hide at the start of model replies in chat display. */
  readonly hiddenReplyPrefix?: string
}
export interface DisplayResult {
  readonly text: string
  readonly issues: ReadonlyArray<string>
}
export const displayTransforms = makeRegistry<{
  readonly id: string
  readonly order: number
  readonly source?: string
  readonly replacement?: string
  /** Worker rules need the positional fields even when the built-in switches are off. */
  readonly needsContext?: boolean
  /** `abandoned` aborts once nobody will read the answer (the text changed or left the
   * screen). A worker rule drops its queued call then; the built-ins ignore it. */
  readonly transform: (input: DisplayInput, abandoned?: AbortSignal) => Promise<DisplayResult> | DisplayResult
}>()

export const applyDisplayTransforms = async (
  input: DisplayInput,
  stages = displayTransforms.list(),
  abandoned?: AbortSignal
): Promise<DisplayResult> => {
  let text = input.text
  const issues: string[] = []
  for (const stage of [...stages].sort((a, b) => a.order - b.order).slice(0, 20)) {
    try {
      const result = await stage.transform({ ...input, text }, abandoned)
      if (result.text.length > 1_000_000) throw new Error("output limit")
      text = result.text
      issues.push(...result.issues.slice(0, 100))
    } catch {
      issues.push("A display transformation failed; its input is shown.")
    }
  }
  return { text, issues }
}

export const stripHiddenReplyPrefix = (text: string, prefix: string | undefined): string => {
  if (!prefix) return text
  if (text.startsWith(prefix)) return text.slice(prefix.length)
  const trimmed = prefix.trimEnd()
  if (trimmed && text.startsWith(trimmed)) return text.slice(trimmed.length)
  return text
}

export const replyPrefixDisplay = (input: DisplayInput): DisplayResult => ({
  text:
    input.version.writer === "model" && input.placement !== 6
      ? stripHiddenReplyPrefix(input.text, input.hiddenReplyPrefix)
      : input.text,
  issues: []
})

export const macroDisplay = macroDisplayPart.transform
