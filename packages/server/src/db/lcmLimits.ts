/**
 * The most slots one level-1 chunk holds, independent of token cost: empty, hidden and deleted
 * slots still have lineage. 512 lets a 32,000-token chunk of older history hold messages of 63
 * tokens on average before the count cuts it (a chat of shorter messages gets smaller chunks),
 * while a plan's four chunks still check at most 2,048 slots in one writer transaction: at 4,096
 * the enqueue of four chunks of hidden messages held the writer for 400 ms.
 */
export const MAX_CHUNK_SLOTS = 512

/**
 * The most slots one part of a re-summarized level-1 summary holds. Maintenance reads its chains
 * without their text, so it can't cut by tokens: an imported summary over thousands of hidden
 * messages is written again in parts this small, which fit a small summary model.
 */
export const MAX_REFRESH_SLOTS = 128
