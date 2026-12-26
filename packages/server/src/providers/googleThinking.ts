// How Gemini models take thinking, without the Google SDK (google.ts loads it lazily): Gemini 4
// takes thinking levels, Gemini 2.5 a token budget per level. Also used for backfill
// cost estimates (lcm/request.ts `thinkingAllowance`).

/** Strip optional router/resource prefixes (`models/`, `google/`, `ag/`, `free/google/`, `uno.`). */
export const canonicalGeminiId = (id: string): string =>
  id
    .trim()
    .replace(/^(?:[\w.-]+\/){1,3}/, "")
    .replace(/^uno\./i, "")

export const gemini4 = (id: string) => /^gemini-4-/i.test(canonicalGeminiId(id))

/** The thinking budget google.ts sends a Gemini 2.5 model for a level; -1 (dynamic) for others. */
export const googleBudget = (model: string, level: string) => {
  const lower = model.toLowerCase()
  const budgets = lower.includes("2.5-pro")
    ? [128, 2048, 8192, 32768]
    : lower.includes("2.5-flash-lite")
      ? [512, 2048, 8192, 24576]
      : lower.includes("2.5-flash")
        ? [128, 2048, 8192, 24576]
        : null
  return budgets?.[["minimal", "low", "medium", "high"].indexOf(level)] ?? -1
}
