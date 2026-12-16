// The app's default Agent instructions (presetOrder.ts `agentInstructionsPrompt`): what a story
// reply that uses tools is told with the end of the request when its preset's prompt is empty or
// missing. Shared so the preset editor shows the same text the server sends.

/** How the reply is given (DESIGN §7.2). */
export type ReplyContract = "final_text" | "send_message" | "both" | "several"

/** The default text, given the tools actually offered and how the reply is taken. */
export const agentInstructions = (
  offered: ReadonlyArray<string>,
  contract: ReplyContract,
  /** Whether the reply may pass with no_reply; by default, wherever the send tool alone is the way. */
  options?: { readonly noReply?: boolean }
) =>
  [
    offered.length > 0
      ? "Before writing, you may use your tools when helpful. Batch independent tool calls in parallel in one step rather than sequentially."
      : "",
    offered.includes("ref_read_file")
      ? "Use ref_list_files, ref_search_files, and ref_read_file for the chat's read-only reference folder."
      : "",
    offered.includes("pin_context")
      ? "Use pin_context (preferring call_id over copying text) to keep active scene references in <working_context> across turns, and unpin/replace stale ones. Keep notes concise rather than copying large passages."
      : "",
    offered.includes("roll_dice")
      ? "Use roll_dice for random checks, saves, attacks, or tables instead of inventing numbers (hidden=true for secret DM rolls)."
      : "",
    contract === "final_text"
      ? "When you're ready, write the reply as your answer, and nothing else."
      : contract === "send_message"
        ? (options?.noReply ?? true)
          ? "When you're ready, send the reply with send_message. If your character says nothing this turn, call no_reply instead."
          : "When you're ready, send the reply with send_message."
        : "When you're ready, send the reply with send_message, or write it as your answer."
  ]
    .filter(Boolean)
    .join(" ")

/**
 * The preset prompt "When the reply wasn't sent" (spec/REPLY-CONTRACT.md §3.3): what the app tells
 * the model when a turn under the send tool ends in plain text. Never in the prompt order; a
 * preset without it, or with it empty, sends the default (the Agent instructions' fallback rule).
 */
export const SEND_NUDGE_PROMPT = {
  identifier: "sendNudge",
  label: "When the reply wasn't sent",
  hint: "Sent when a reply that uses tools ends in plain text instead of sending it. Leave it empty for the default."
} as const

/** The default reminder to send a reply, with a pass option when `no_reply` is available. */
export const sendNudgeText = (noReply: boolean) =>
  noReply
    ? "Your turn ended without sending a message. You must end every turn by either:\n- Calling send_message with your reply, OR\n- Calling no_reply if you have nothing to say.\n\nText you write outside of send_message is not visible to users."
    : "Your turn ended without sending a message. You must end every turn by calling send_message with your reply.\n\nText you write outside of send_message is not visible to users."

/** The preset's own nudge text, or null when it has none or it's empty: the default is sent then. */
export const ownSendNudge = (prompts: ReadonlyArray<{ readonly identifier: string; readonly content: string }>) => {
  const own = prompts.find((p) => p.identifier === SEND_NUDGE_PROMPT.identifier)?.content ?? ""
  return own.trim() === "" ? null : own
}

/** How many times one run is asked to send before its reply fails. */
export const SEND_NUDGES = 3

/** Terminal tool name ending Phase 1 (Prep) in split-model agentic RP. */
export const FINISH_PREP = "finish_prep"

/** Terminal tool name ending Phase 3 (Post-reply sync) in split-model agentic RP. */
export const FINISH_POST = "finish_post"

/** Default base instructions for split-model Phase 1 (Prep) when `utility_prompts.prep_prompt` is empty. */
export const DEFAULT_PREP_PROMPT =
  "You are the behind-the-scenes librarian and rules assistant preparing context before another model writes the in-character reply. Do NOT write story prose, do NOT decide how the scene unfolds, do NOT script NPC dialogue or reactions, and do NOT write plot outlines or story beats. Only gather grounded facts, lore, rules, and mechanics the writer needs."

/** Default base instructions for split-model Phase 3 (Post-reply sync) when `utility_prompts.post_sync_prompt` is empty. */
export const DEFAULT_POST_SYNC_PROMPT =
  "The newly written reply (along with the prep handoff and the writer's private reasoning/notes, when present) is shown above. Review what actually happened and update durable chat state (notes/HUD, presence, cards, or unpinning stale working context) ONLY where state changed and is not already recorded. Persist any hidden DM plans, secret counters, or behind-the-scenes facts from the writer's private notes into hidden notes (hidden=true) rather than leaking them into visible HUD notes. Do not write story prose."

/** Minimal terminal-tool contract appended to custom `prep_prompt` overrides that omit `finish_prep`. */
export const prepContract = (noReply: boolean) =>
  noReply
    ? `When ready, call ${FINISH_PREP} (prefer include_call_ids over copying large tool outputs, and keep brief to terse factual bullets with no prose or scene direction). If the character should say nothing this turn, call ${FINISH_PREP} with pass=true.`
    : `When ready, call ${FINISH_PREP} (prefer include_call_ids over copying large tool outputs, and keep brief to terse factual bullets with no prose or scene direction).`

/** Minimal terminal-tool contract appended to custom `post_sync_prompt` overrides that omit `finish_post`. */
export const postSyncContract = () => `When finished (or immediately if nothing changed), call ${FINISH_POST}.`

/** Default instructions for split-model Phase 1 (Prep) — librarian research & mechanics, no prose or plotting. */
export const prepInstructions = (offered: ReadonlyArray<string>, options?: { readonly noReply?: boolean }) =>
  [
    DEFAULT_PREP_PROMPT,
    offered.length > 0
      ? "Use your tools when helpful to look up lore, history, notes, or references, and batch independent tool calls in parallel in one step."
      : "",
    offered.includes("ref_read_file")
      ? "Use ref_list_files, ref_search_files, and ref_read_file for the chat's read-only reference folder."
      : "",
    offered.includes("pin_context")
      ? "Use pin_context (preferring call_id over copying text) to pin active scene references in <working_context>, and unpin/replace stale ones."
      : "",
    offered.includes("roll_dice")
      ? "Only call roll_dice when the player's latest message directly attempts an uncertain or contested action (or requires a random table/secret DM check); never invent numbers, and set hidden=true for secret DM rolls."
      : "",
    prepContract(options?.noReply === true)
  ]
    .filter(Boolean)
    .join(" ")

/** Default instructions for split-model Phase 3 (Post-reply sync) — state updates only. */
export const postSyncInstructions = (offered: ReadonlyArray<string>) =>
  [
    DEFAULT_POST_SYNC_PROMPT,
    offered.length > 0 ? "Keep note edits concise and batch independent edits in parallel." : "",
    postSyncContract()
  ]
    .filter(Boolean)
    .join(" ")
