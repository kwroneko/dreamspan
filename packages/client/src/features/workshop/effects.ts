// What a workshop run changed outside the chat (spec/WORKSHOP.md §3.6), as the step rows, the
// Changes tab and the regenerate warning show it: where each change opens, whether it can still be
// undone, and the undo itself. Apart from React, so it's tested on its own.
import { fullyReverted } from "./changeRows.ts"
import type { StoryAt } from "@dreamspan/shared/chat.ts"
import type { RolloutEffect, UndoAllReport } from "@dreamspan/shared/workshopApi.ts"
import { chatPlaceKey } from "../chat/chatPlace.ts"
import { SIDE_CHAT_PARAM, SIDE_CHAT_SCOPE } from "./sideChat.ts"
import { Atom } from "effect/reactivity"
import { AppClient } from "../../rpc.ts"

export type { RolloutEffect } from "@dreamspan/shared/workshopApi.ts"

/** The Changes tab's id, and what a kind shows to have it and the step rows' Undo and Open. */
export const CHANGES = "workshop.changes"

/** Reactivity key of every list of changes: an undo reads them all again. */
export const EFFECTS_KEY = "rollout-effects"

/** The changes one reply's run made (its kept calls' too), newest first. */
export const versionEffectsAtom = Atom.family((versionId: string) =>
  AppClient.query("ListVersionEffects", { versionId }, { reactivityKeys: [EFFECTS_KEY, versionId] })
)

/** A change's identity, for keys and the undo. */
export const effectKey = (effect: RolloutEffect) => ({
  rolloutId: effect.rolloutId,
  toolCallId: effect.toolCallId,
  seq: effect.seq
})
export const effectId = (effect: RolloutEffect) => `${effect.rolloutId}:${effect.toolCallId}:${effect.seq}`

type Search = Record<string, unknown>
export type OpenTarget =
  | {
      readonly to: "/chats/$chatId"
      readonly params: { readonly chatId: string }
      /** From the page's own search; absent for a chat of its own. */
      readonly search?: (shown: Search) => Search
    }
  | { readonly to: "/library/$refId"; readonly params: { readonly refId: string } }
  | { readonly to: "/cards/$entityId"; readonly params: { readonly entityId: string } }
  | { readonly to: "/files"; readonly params: Record<string, never>; readonly search: { readonly path: string } }

/** The branch a change to a chat was made on; none for a change to the whole chat. */
export const changedAt = (effect: RolloutEffect): Pick<StoryAt, "chatId" | "forkId"> | undefined => {
  if (effect.targetKind !== "chat") return undefined
  const undo = effect.undo as {
    storyAt?: StoryAt
    forkId?: unknown
    input?: { forkId?: unknown }
  } | null
  if (undo?.storyAt) return undo.storyAt
  const forkId = undo?.forkId ?? undo?.input?.forkId
  return typeof forkId === "string"
    ? { chatId: effect.targetId as StoryAt["chatId"], forkId: forkId as StoryAt["forkId"] }
    : undefined
}

/**
 * A chat's own note, deleted or made here: its chat lists it, the library has no page for its use.
 * `forkId`: the branch a made one was made on, absent on rows from before it was kept.
 */
const chatNoteOf = (effect: RolloutEffect): { chatId: string; refId: string; forkId?: string } | null => {
  if (effect.kind === "library.create") {
    const { chatNote, refId } = (effect.undo ?? {}) as {
      chatNote?: { chatId: string; forkId?: string }
      refId?: string
    }
    return chatNote && refId !== undefined ? { ...chatNote, refId } : null
  }
  if (effect.undo?.operation !== "DeleteChatNote") return null
  const { chatId, refId } = effect.undo.input as { chatId: string; refId: string }
  return { chatId, refId }
}

/** What stays as the story moves to another of its branches: its panel, and the side chat in it. */
const KEPT_BESIDE = [
  "panel",
  SIDE_CHAT_PARAM,
  chatPlaceKey(SIDE_CHAT_SCOPE, "panel"),
  chatPlaceKey(SIDE_CHAT_SCOPE, "fork")
]
const atBranch = (shown: Search, fork: string): Search =>
  shown.fork === fork
    ? shown
    : { ...Object.fromEntries(KEPT_BESIDE.flatMap((key) => (key in shown ? [[key, shown[key]]] : []))), fork }

/** `pathname` is that chat's own page, so what is open there can stay. */
const showsChat = (pathname: string, chatId: string) => pathname === `/chats/${chatId}`

/**
 * Where a change opens: the chat it started, the branch it changed, or the item it made or edited.
 * `pathname`: the page the row is on. A story shown there keeps its panel, the side chat included.
 */
export const openTarget = (effect: RolloutEffect, pathname = ""): OpenTarget | null => {
  if (effect.targetKind === "chat") {
    const chatId = effect.targetId
    const target = { to: "/chats/$chatId", params: { chatId } } as const
    if (effect.kind === "chat.create") return target
    const fork = changedAt(effect)?.forkId
    return {
      ...target,
      search: (page) => {
        const shown = showsChat(pathname, chatId) ? page : {}
        return fork === undefined ? shown : atBranch(shown, fork)
      }
    }
  }
  // A folder of the user's Files: a subagent's kept copy (spec/SUBAGENTS.md §3.3).
  if (effect.targetKind === "folder") return { to: "/files", params: {}, search: { path: effect.targetId } }
  if (effect.targetKind !== "entity") return null
  const note = chatNoteOf(effect)
  if (note)
    return {
      to: "/chats/$chatId",
      params: { chatId: note.chatId },
      search: (page) => {
        const shown = showsChat(pathname, note.chatId) ? page : {}
        return {
          ...(note.forkId === undefined ? shown : atBranch(shown, note.forkId)),
          panel: "notes",
          note: note.refId
        }
      }
    }
  const refId = effect.undo?.refId
  return typeof refId === "string"
    ? { to: "/library/$refId", params: { refId } }
    : { to: "/cards/$entityId", params: { entityId: effect.targetId } }
}

/** What Open's hover says. */
export const openHint = (effect: RolloutEffect) =>
  effect.kind === "chat.create"
    ? "Opens the chat it started."
    : effect.targetKind === "chat"
      ? changedAt(effect)
        ? "Opens the branch it changed."
        : "Opens the chat it changed."
      : effect.targetKind === "folder"
        ? "Opens the folder in Files."
        : chatNoteOf(effect)
          ? "Opens this note in the chat's Notes tab."
          : "Opens the item in its editor, with its history."

/**
 * An edit that Revert takes back rather than Undo (spec/WORKSHOP-CARDS.md §8.1): a library item's
 * or a card file's, field by field, keeping later edits.
 */
export const revertable = (effect: RolloutEffect) =>
  effect.kind === "library.revise" ||
  (effect.kind === "file.edit" && typeof effect.undo?.card === "object" && effect.undo.card !== null)

/** It can still be undone (or reverted) from here: the app kept how, and it isn't taken back yet. */
export const undoable = (effect: RolloutEffect) =>
  effect.undo !== null && effect.undoneAt === null && !effect.swipe?.autoBinned && !fullyReverted(effect)

/** Changes still standing: what a new version of the reply wouldn't undo. */
export const outstanding = (effects: ReadonlyArray<RolloutEffect>) =>
  effects.filter((e) => e.undoneAt === null && !e.swipe?.autoBinned)

/** "Undone" or "Reverted", or nothing while it stands. */
export const effectState = (effect: RolloutEffect) =>
  effect.undoneAt !== null || effect.swipe?.autoBinned ? "Undone" : fullyReverted(effect) ? "Reverted" : null

/** Undo's hover: what it does to this kind of change. */
export const undoHint = (effect: RolloutEffect) =>
  effect.kind === "plugin.commit"
    ? "Creates a revert version without turning it on."
    : effect.kind === "plugin.write"
      ? "Restores the previous file text. The enabled version keeps running."
      : effect.kind === "plugin.enable"
        ? "Turns this plugin off and keeps its versions and data."
        : effect.kind === "plugin.create"
          ? "Turns this plugin off and keeps its repository and versions."
          : effect.kind === "chat.create"
            ? "Moves the chat it started to the bin."
            : effect.kind === "library.create"
              ? "Moves the item it made to the bin."
              : effect.kind === "library.revise"
                ? "Takes this change out of the item, keeping edits made since, as a new revision."
                : effect.kind === "library.delete"
                  ? "Takes it back out of the bin."
                  : effect.kind === "file.create"
                    ? "Removes the file it made. Its content is kept as an earlier version."
                    : revertable(effect)
                      ? "Takes this change out of the card file, keeping edits made since. The file as it is now is kept as an earlier version."
                      : effect.kind === "file.write" || effect.kind === "file.edit"
                        ? "Puts the file back as it was before. The current text is kept as an earlier version."
                        : "Undoes this change."

/** Open is offered while the item is there to open: one in the bin (made and undone, or deleted) isn't. */
export const opensNow = (effect: RolloutEffect) =>
  effect.kind === "library.delete"
    ? effect.undoneAt !== null
    : !(effect.undoneAt !== null && effect.kind !== "library.revise")

/** The items a later change moved to the bin and no Undo has taken back out: none of them opens. */
export const binnedTargets = (effects: ReadonlyArray<RolloutEffect>): ReadonlySet<string> =>
  new Set(effects.filter((e) => e.kind === "library.delete" && e.undoneAt === null).map((e) => e.targetId))

/** The changes one reply's run made, as the Changes tab groups them. */
export interface ReplyChanges {
  readonly rolloutId: string
  /** Newest first, as listed. */
  readonly effects: ReadonlyArray<RolloutEffect>
  /** When its first change was made. */
  readonly startedAt: number
}

/**
 * Changes grouped by the reply that made them (its run), in the order the newest first list meets
 * them; pages read later join the group their reply already has.
 */
export const groupByReply = (rows: ReadonlyArray<RolloutEffect>): ReadonlyArray<ReplyChanges> => {
  const groups = new Map<string, Array<RolloutEffect>>()
  for (const row of rows) {
    // A subagent's change is its reply's (spec/SUBAGENTS.md §8).
    const reply = row.subagent?.rolloutId ?? row.rolloutId
    const group = groups.get(reply)
    if (group) group.push(row)
    else groups.set(reply, [row])
  }
  return [...groups].map(([rolloutId, effects]) => ({
    rolloutId,
    effects,
    startedAt: Math.min(...effects.map((e) => e.createdAt))
  }))
}

/** What "Revert all of this reply" left as it is: the changes, by the reason each stays, in the order met. */
export const keptByReason = (report: UndoAllReport): ReadonlyArray<{ reason: string; titles: string[] }> => {
  const reasons = new Map<string, string[]>()
  for (const { effect, reason } of report.refused) {
    const title = String(effect.undo?.scopeTitle ?? effect.title)
    const titles = reasons.get(reason)
    if (titles) titles.push(title)
    else reasons.set(reason, [title])
  }
  return [...reasons].map(([reason, titles]) => ({ reason, titles }))
}

/** "Revert all of this reply" is offered while any of its changes can still be undone. */
export const undoAllOffered = (group: ReplyChanges) => group.effects.some(undoable)
