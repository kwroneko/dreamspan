import { createContext, useLayoutEffect, useSyncExternalStore } from "react"
import type { ChatSession } from "../session.ts"
import { useWorkbenchTab } from "../../workbench/tab.tsx"

export const OpenMaps = createContext<(() => void) | null>(null)
export const MAP_PATH = "/maps"

export const mapHref = (session: ChatSession, chatTab: string, place: string) => {
  const fork = session.snapshot().forkId
  const search = new URLSearchParams({ chat: session.id, chatTab, ...(fork ? { chatFork: fork } : {}) })
  if (place === "library") search.set("open", JSON.stringify([`maps:${session.id}:${fork ?? ""}:library`]))
  return MAP_PATH + "?" + search
}

// Keep the originating pane's live draft (even unsaved typing) and its selected reply.
// If it switches branches the map stays on its own branch.
const sources = new Map<string, ChatSession>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
const notify = () => {
  for (const listener of listeners) listener()
}

export function useMapSource(session: ChatSession, enabled: boolean, fork: string | null) {
  const tab = useWorkbenchTab()
  useLayoutEffect(() => {
    if (!tab || !enabled) return
    sources.set(tab.tabId, session)
    notify()
    return () => {
      sources.delete(tab.tabId)
      notify()
    }
  }, [tab, session, enabled, fork])
}

export function useMapSession(chat: string, fork: string | null, origin: string | null) {
  return useSyncExternalStore(subscribe, () => {
    const matches = (s?: ChatSession) => s?.id === chat && s.snapshot().forkId === fork
    const source = origin ? sources.get(origin) : undefined
    return matches(source) ? source : [...sources.values()].find(matches)
  })
}
