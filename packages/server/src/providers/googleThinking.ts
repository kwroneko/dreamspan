// How Gemini models take thinking, without the Google SDK (google.ts loads it lazily): Gemini 4
// takes thinking levels, Gemini 2.5 a token budget per level. Also read when sizing a summary's
// output limit (lcm/request.ts `thinkingAllowance`).

export const gemini4 = (id: string) => /^(?:models\/)?gemini-4-/i.test(id)

/** The thinking budget google.ts sends a Gemini 2.5 model for a level; -1 (dynamic) for others. */
export const googleBudget = (model: string, level: string) => {
  const budgets = model.includes("2.5-pro")
    ? [128, 2048, 8192, 32768]
    : model.includes("2.5-flash-lite")
      ? [512, 2048, 8192, 24576]
      : model.includes("2.5-flash")
        ? [128, 2048, 8192, 24576]
        : null
  return budgets?.[["minimal", "low", "medium", "high"].indexOf(level)] ?? -1
}
