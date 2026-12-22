import { makeRegistry } from "@dreamspan/shared/registry.ts"

export const rolloutEffectClasses = makeRegistry([
  { id: "read", outsideChat: false },
  { id: "chat_state", outsideChat: false },
  { id: "external", outsideChat: true },
  { id: "library", outsideChat: true },
  { id: "setup", outsideChat: true },
  { id: "outside", outsideChat: true },
  // A call to an MCP server the user enabled here (spec/MCP.md §8.1): what it does is the server's.
  { id: "mcp", outsideChat: true },
  // A change to the account's files through a file tool (spec/FILES-AND-ENVIRONMENT.md §5.2), with Undo.
  { id: "files", outsideChat: true }
])

// Unknown classes are refused in stories too.
export const outsideEffect = (effect: string) => rolloutEffectClasses.get(effect)?.outsideChat !== false

/** Declared `read`, as they save no change of their own, but they start or stop work, or spend money. */
const ACTING_READS: ReadonlySet<string> = new Set([
  "agent",
  "ask_helper",
  "cancel_agent",
  "generate_image",
  "message_agent"
])
/**
 * Whether a nested call must not be made again unasked, and may have done something when it is cut
 * off. By id, so a replaced built-in counts too. The model's own calls go by their class alone.
 */
export const mayAct = (tool: { readonly id: string; readonly effect: string }) =>
  tool.effect !== "read" || ACTING_READS.has(tool.id)

export const UNCERTAIN_EFFECT =
  "The app stopped while this was running. It may already have happened; check before trying it again."

/**
 * Whether a chat kind admits a tool's effect class: everything where outside effects are allowed,
 * else only the classes that stay in the chat and the ones the kind names (`outsideClasses`).
 */
export const admitsEffect = (
  profile: { readonly allowsOutside: boolean; readonly outsideClasses?: ReadonlyArray<string> } | undefined,
  effect: string
) => profile?.allowsOutside === true || !outsideEffect(effect) || profile?.outsideClasses?.includes(effect) === true
