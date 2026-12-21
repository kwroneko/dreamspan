// The draft a chat's summarization instruction is typed into (useUserDraft), per branch: the box
// under Summaries → Settings and the instruction's own tab (textTabs.tsx) share it.

/** `stageId`: a persistent agent's own instruction; absent or "": the chat's. */
export const instructionTarget = (chatId: string, forkId: string | null, stageId = "") =>
  `chat:${chatId}:fork:${forkId}${stageId ? `:stage:${stageId}` : ""}`
export const INSTRUCTION_FIELD = "Summarization instruction"
