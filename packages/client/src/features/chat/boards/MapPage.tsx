import { RegistryContext } from "@effect/atom-react"
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import { useSearch } from "@tanstack/react-router"
import { useContext, useLayoutEffect, useState, useSyncExternalStore } from "react"
import { useSession } from "../../../session.ts"
import { showToast } from "../../../ui/Toast.tsx"
import { useOpenChoice } from "../../editor/durable.tsx"
import { useTitle } from "../../shell.tsx"
import { useWorkbenchTab } from "../../workbench/tab.tsx"
import { useBlindChat } from "../blindChats.tsx"
import { chatDisplayName } from "../chatTitle.ts"
import { branchLabel, useChatForks } from "../forks.ts"
import { ChatSession, type ChatView } from "../session.ts"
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

const noSession = () => null
const noSubscription = () => () => {}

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
  const view = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.snapshot ?? noSession)
  // The chat pane may go away before the independent subscription is ready.
  // Keep the editor mounted with its last matching snapshot, inert during handoff.
  const [last, remember] = useState<{ session: ChatSession; view: ChatView } | null>(null)
  const waiting = !session || !view || view.loading
  if (view?.deleted) return <p className="p-4 text-muted">This chat no longer exists.</p>
  if (
    !waiting &&
    (view.chat?.kind !== "rp" || view.chat.status === "pending" || (fork !== null && view.forkId !== fork))
  ) {
    return <p className="p-4 text-muted">{view.error ?? "This story branch is unavailable."}</p>
  }
  if (!waiting && (session !== last?.session || view !== last.view)) remember({ session, view })
  if (!last) return <p className="p-4 text-muted">Opening maps…</p>
  return <MapView {...last} user={user} fork={fork} detached={!source} waiting={waiting} />
}

function MapView({
  session,
  view,
  user,
  fork,
  detached,
  waiting
}: {
  session: ChatSession
  view: ChatView
  user: string
  fork: ForkId | null
  detached: boolean
  waiting: boolean
}) {
  const tab = useWorkbenchTab()
  const [place, choose] = useOpenChoice(`maps:${session.id}:${fork ?? ""}:`)
  const { shown, forks } = useChatForks(session, view)
  const branch = shown && (detached || (forks?.length ?? 0) > 1) ? branchLabel(shown) : undefined
  useTitle([view.cast?.boards?.name ?? "Maps", chatDisplayName(view), branch].filter(Boolean).join(" · "))
  return (
    <aside
      aria-label="Story maps"
      data-map-tab=""
      inert={waiting}
      aria-busy={waiting}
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
        branch={branch}
      />
    </aside>
  )
}
