// Shared numeric bounds for story agent request caps and working context budgets.
// Kept in a dependency-free leaf module so both `docs/preset.ts` and `state.ts` can import them
// without circular module initialization.

/** An agent story reply's request cap without a chat or preset setting (`agent.request_cap`). */
export const DEFAULT_REQUEST_CAP = 12
/** The highest request cap a chat or preset can set. */
export const MAX_REQUEST_CAP = 100
/** Default, min, max token budget and item cap for pinned working references (spec/AGENTIC-RP.md §4). */
export const DEFAULT_WORKING_BUDGET = 6_000
export const MIN_WORKING_BUDGET = 1_000
export const MAX_WORKING_BUDGET = 32_000
export const MAX_WORKING_PINS = 16
