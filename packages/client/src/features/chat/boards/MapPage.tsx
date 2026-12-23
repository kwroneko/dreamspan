import { RegistryContext } from "@effect/atom-react"
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import { useSearch } from "@tanstack/react-router"
import { useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react"
import { useSession } from "../../../session.ts"
import { showToast } from "../../../ui/Toast.tsx"
import { useOpenChoice } from "../../editor/durable.tsx"
import { useTitle } from "../../shell.tsx"
import { useWorkbenchTab } from "../../workbench/tab.tsx"
import { useBlindChat } from "../blindChats.tsx"
import { chatDisplayName } from "../chatTitle.ts"
import { composerWorkspace } from "../composerWorkspace.ts"
import { ChatSession } from "../session.ts"
import BoardWorkspace from "./BoardWorkspace.tsx"
import { useMapSession } from "./place.ts"

export default function MapPage() {
  const search = useSearch({ strict: false }) as Record<string, unknown>
  const chat = typeof search.chat === "string" ? (search.chat as ChatId) : null
  const fork = typeof search.chatFork === "string" ? (search.chatFork as ForkId) : null
  const origin = typeof search.chatTab === "string" ? search.chatTab : null
  const blind = useBlindChat(chat)
  if (!chat || blind) return <p className="p-4 text-muted">Maps are unavailable for this chat.</p>
  return <MapTab key={JSON.stringify([chat, fork])} chat={chat} fork={fork} origin={origin} />
}

function MapTab({ chat, fork, origin }: { chat: ChatId; fork: ForkId | null; origin: string | null }) {
  const registry = useContext(RegistryContext)
  const user = useSession().user.id
  const source = useMapSession(chat, fork, origin)
  // A map can be the only tab left, including after reload. Subscribe directly
  // then, without mounting a second chat page, message list or composer.
  const [own, setOwn] = useState<ChatSession | null>(null)
  if (source && own) setOwn(null)
  useLayoutEffect(() => {
    if (source) return
    const session = new ChatSession(chat, fork, registry, user, (title) => showToast({ title }))
    let accepted = false
    const ready = () => {
      if (accepted || session.snapshot().loading) return
      accepted = true
      setOwn(session)
    }
    const unsubscribe = session.subscribe(ready)
    session.start(null)
    ready()
    return () => {
      unsubscribe()
      session.dispose()
    }
  }, [chat, fork, registry, user, source])
  const session = source ?? own
  return session ? (
    <MapView session={session} user={user} fork={fork} detached={!source} />
  ) : (
    <p className="p-4 text-muted">Opening maps…</p>
  )
}

function MapView({
  session,
  user,
  fork,
  detached
}: {
  session: ChatSession
  user: string
  fork: ForkId | null
  detached: boolean
}) {
  const view = useSyncExternalStore(session.subscribe, session.snapshot)
  const tab = useWorkbenchTab()
  const [place, choose] = useOpenChoice(`maps:${session.id}:${fork ?? ""}:`)
  const available =
    view.chat?.kind === "rp" && view.chat.status !== "pending" && (fork === null || view.forkId === fork)
  useTitle(available ? (view.cast?.boards?.name ?? "Maps") + " · " + chatDisplayName(view) : "Story maps")
  useEffect(() => {
    if (detached && available) composerWorkspace(session, user).syncFork()
  }, [session, user, detached, available, view.forkId, view.leafSlotId, view.loading, view.opened])
  if (view.loading) return <p className="p-4 text-muted">Opening maps…</p>
  if (!available) return <p className="p-4 text-muted">{view.error ?? "This story branch is unavailable."}</p>
  return (
    <aside
      aria-label="Story maps"
      data-map-tab=""
      className="@container/maps flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
    >
      <BoardWorkspace
        session={session}
        view={view}
        userId={user}
        place={place ?? "play"}
        choose={(next) => {
          if (next === null && tab) tab.store.close(tab.tabId)
          else choose(next === "play" ? null : next)
        }}
        detached={detached}
      />
    </aside>
  )
}
