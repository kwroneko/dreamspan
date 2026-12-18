// A new chat's page shows a pending chat (DraftChatPage.tsx): the server refuses what needs a
// started chat on it (branches, pins, the bin, threads, merges, summaries, export). Those
// controls stay where they are, disabled, saying why (owner: no layout shifts, no buttons that
// disappear), until its first turn starts it.
import type { Chat, ChatId } from "@dreamspan/shared/chat.ts"
import type { DraftFor } from "@dreamspan/shared/draftChatApi.ts"

/** Why a control that needs a started chat can't be used on a pending one. */
export const NOT_STARTED = "Available once the chat is started: send a message first."

/** A new chat's, not started yet: nothing lists it, and it refuses what needs a started chat. */
export const isPendingChat = (chat: Pick<Chat, "status"> | null | undefined) => chat?.status === "pending"

/** `NOT_STARTED` on a pending chat, else null: a control's disabled reason. */
export const notStarted = (chat: Pick<Chat, "status"> | null | undefined) => (isPendingChat(chat) ? NOT_STARTED : null)

const MAX_DRAFT_ENTRIES = 256
const setBounded = <K, V>(map: Map<K, V>, key: K, value: V) => {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_DRAFT_ENTRIES) map.delete(map.keys().next().value!)
}

/** The entry each pending chat opened in this tab is for (DraftChatPage.tsx): a group's or not. */
const draftEntries = new Map<string, DraftFor>()
// A story branch switch can drop the URL's side.draft. Keep the last pending draft for each
// story branch in this browser tab, including across a reload on a sibling branch.
const sideDrafts = new Map<DraftFor, ChatId>()
const sideDraftKey = (draftFor: DraftFor) => `dreamspan.pending.${draftFor}`

export const rememberDraftFor = (chatId: ChatId, draftFor: DraftFor) => {
  setBounded(draftEntries, chatId, draftFor)
  if (!draftFor.startsWith("side:")) return
  setBounded(sideDrafts, draftFor, chatId)
  try {
    sessionStorage.setItem(sideDraftKey(draftFor), chatId)
  } catch {
    // The in-memory entry still works when session storage is unavailable.
  }
}
/** The entry a pending chat opened in this tab is for, if it was opened here. */
export const draftEntryOf = (chatId: string) => draftEntries.get(chatId) ?? null
/** A group's new chat: its persona pickers have no persona lock, which is a single chat's. */
export const isGroupDraft = (chatId: string) => draftEntries.get(chatId)?.startsWith("group:") ?? false

/** The predecessor to reopen, either named by the caller or kept for this story branch. */
export const reopenSweptDraft = (draftFor: DraftFor, shownId: ChatId | null): ChatId | null => {
  if (!draftFor.startsWith("side:")) return draftFor.startsWith("workshop:") ? shownId : null
  if (shownId !== null) return shownId
  const kept = sideDrafts.get(draftFor)
  if (kept !== undefined) return kept
  try {
    return sessionStorage.getItem(sideDraftKey(draftFor)) as ChatId | null
  } catch {
    return null
  }
}

/** Starting the remembered side draft leaves the branch free to open a new one. */
export const forgetSideDraft = (draftFor: DraftFor, chatId: ChatId) => {
  if (reopenSweptDraft(draftFor, null) !== chatId) return
  sideDrafts.delete(draftFor)
  try {
    sessionStorage.removeItem(sideDraftKey(draftFor))
  } catch {
    // The in-memory entry has already been cleared.
  }
}

/**
 * The pending chat each one opened in this tab took the place of (DraftChatPage.tsx): the one
 * shown, swept meanwhile, or the one its URL named, swept before a reload.
 */
const replaced = new Map<string, string>()
export const rememberReplaced = (chatId: string, replacedId: string) => setBounded(replaced, chatId, replacedId)
/** The pending chat `chatId` took the place of in this tab, if any. */
export const replacedDraftOf = (chatId: string) => replaced.get(chatId) ?? null
