// Presentation of the server-owned capability list (spec/WORKSHOP.md §3.4): how each stands in
// this workshop, the choices it offers, and the chip's words.
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult, Atom } from "effect/reactivity"
import { useSyncExternalStore } from "react"
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import type { CapabilityMode, WorkshopCapability } from "@dreamspan/shared/workshopApi.ts"
import { AppClient } from "../../rpc.ts"
import type { ChatSession } from "../chat/session.ts"
import { noSnapshot, noSubscribe, useRefreshOnContext } from "../pickers/defaults.ts"

export type { WorkshopCapability } from "@dreamspan/shared/workshopApi.ts"

/** What the server's answers and grants invalidate. */
export const CAPABILITIES_KEY = "workshop-capabilities"

/** One per workshop and fork (key: `chatId forkId`): forks of one workshop can offer different rows. */
const capabilitiesOn = Atom.family((key: string) => {
  const [chatId, forkId] = key.split(" ") as [ChatId, ForkId | ""]
  return AppClient.query(
    "ListWorkshopCapabilities",
    { chatId, ...(forkId ? { forkId } : {}) },
    // A grant is the workshop's, so it reads every fork's rows again.
    { reactivityKeys: [CAPABILITIES_KEY, chatId, "settings"] }
  )
})

/** What `chatId`'s fork `forkId` offers; null is the current fork. */
export const capabilitiesAtom = (chatId: ChatId, forkId: ForkId | null) => capabilitiesOn(`${chatId} ${forkId ?? ""}`)

const waitingAtom: Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<WorkshopCapability>, unknown>> = Atom.make(
  AsyncResult.initial<ReadonlyArray<WorkshopCapability>>(true)
)

/**
 * The capabilities on the fork `session` shows, which another tab or a side panel may show
 * differently, read again when its next context changes. They wait until that fork is known: the
 * current fork's could be other ones. Without a session they stay waiting and nothing is read.
 */
export function useCapabilities(session: ChatSession | null) {
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  const forkId = view?.forkId ?? null
  const known = session !== null && view !== null && (forkId !== null || !view.loading)
  const atom = known ? capabilitiesAtom(session.chatId, forkId) : waitingAtom
  useRefreshOnContext(known ? session : null, atom)
  return { result: useAtomValue(atom), forkId }
}

/** The account's Allow always grants of library classes (spec/WORKSHOP-CARDS.md §2.5). */
export const LIBRARY_GRANTS_KEY = "library-grants"
export const libraryGrantsAtom = AppClient.query("ListLibraryGrants", {}, { reactivityKeys: [LIBRARY_GRANTS_KEY] })

/**
 * Where a library class's standing comes from when this workshop chose nothing (§2.5): "Allowed
 * always for Quillwright", "Allowed always"; null for the app's default or this workshop's choice.
 */
export const standingText = (capability: WorkshopCapability) =>
  capability.chosen || !capability.standing
    ? null
    : capability.standing.from === "card"
      ? `Allowed always for ${capability.standing.name ?? "this assistant"}.`
      : "Allowed always."

/** Where to change that standing, for its hover. */
export const standingWhere = (capability: WorkshopCapability) =>
  capability.standing?.from === "card"
    ? `Change it on ${capability.standing.name ?? "the assistant card"}’s Extra tab or in Settings → Assistant tools.`
    : "Change it in Settings → Assistant tools."

const modeLabel: Record<CapabilityMode, string> = { off: "Off", ask: "Ask first", allow: "Allowed" }

/** Each choice's hover explanation. */
const modeDescription: Record<CapabilityMode, string> = {
  off: "The assistant can't do this here. It's told so, and doesn't try.",
  ask: "The assistant asks you each time, showing what it will do, before it does it.",
  allow: "The assistant does this without asking. Each change can be undone from its step or Changes."
}

/**
 * An MCP server's row (spec/MCP.md §13.3) says On rather than Allowed: there's no asking, and
 * what it allows is the server's allowed tools.
 */
export const modeLabelOf = (capability: WorkshopCapability, mode: CapabilityMode) =>
  capability.target !== undefined && mode === "allow" ? "On" : modeLabel[mode]

export const modeDescriptionOf = (capability: WorkshopCapability, mode: CapabilityMode) =>
  capability.target === undefined
    ? modeDescription[mode]
    : mode === "allow"
      ? "The assistant may use its allowed tools here without asking."
      : "The assistant can't use it here."

/** The choices in the order the row shows them: Off, Ask first, Allowed. */
const modeOrder: ReadonlyArray<CapabilityMode> = ["off", "ask", "allow"]
export const choicesOf = (capability: WorkshopCapability) => modeOrder.filter((m) => capability.modes.includes(m))

export const modeText = (capability: WorkshopCapability) =>
  capability.always ? "Always allowed" : modeLabelOf(capability, capability.mode)

/** The chip's text: "Can: 6 · Asks: 2 · Off: 1", leaving out a count of none. */
export const chipText = (capabilities: ReadonlyArray<WorkshopCapability>) => {
  const can = capabilities.filter((c) => c.mode === "allow").length
  const asks = capabilities.filter((c) => c.mode === "ask").length
  const off = capabilities.filter((c) => c.mode === "off").length
  return [`Can: ${can}`, ...(asks > 0 ? [`Asks: ${asks}`] : []), ...(off > 0 ? [`Off: ${off}`] : [])].join(" · ")
}

/** The chip's accessible name, in words. */
export const chipLabel = (capabilities: ReadonlyArray<WorkshopCapability>) => {
  const can = capabilities.filter((c) => c.mode === "allow").length
  const asks = capabilities.filter((c) => c.mode === "ask").length
  const off = capabilities.filter((c) => c.mode === "off").length
  return `What the assistant may do: ${can} allowed${asks > 0 ? `, ${asks} asking first` : ""}${off > 0 ? `, ${off} off` : ""}`
}
