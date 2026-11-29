/**
 * Resource bounds shared by the offered setup schemas and their worker operations. They bound
 * what one call writes (its arguments) and how much one run does, never the size of what a
 * call works on: a card, lorebook or chat the app holds is editable whatever its size.
 */
export const workshopLimits = {
  rewriteItems: 10000,
  textChars: 65_536,
  nameChars: 200,
  listItems: 32,
  castCards: 16,
  calls: 32,
  effects: 128
} as const
