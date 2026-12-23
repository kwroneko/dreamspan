import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Button } from "../../../ui/Button.tsx"
import { ResizeHandle } from "../../../ui/ResizeHandle.tsx"
import type { ChatSession, ChatView } from "../session.ts"

const BoardWorkspace = lazy(() => import("./BoardWorkspace.tsx"))

interface Props {
  session: ChatSession
  view: ChatView
  userId: string
  place: string
  choose: (next: string | null) => void
  editorHost: HTMLElement | null
  height: number | null
  resize: (next: number | null) => void
}

export function InlineMap({ session, view, userId, place, choose, editorHost, height, resize }: Props) {
  const panel = useRef<HTMLElement>(null)
  const [room, setRoom] = useState(0)
  const editing = place.startsWith("edit:")
  useLayoutEffect(() => {
    const parent = panel.current!.parentElement!
    const measure = () => setRoom(parent.clientHeight)
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    measure()
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const target = editorHost ?? panel.current
    target?.focus({ preventScroll: true })
  }, [place, editorHost])
  // Share the space left after the header, HUD and composer. Keep room for
  // messages even in a short frame or when the software keyboard opens.
  const max = Math.floor(room * 0.75)
  const min = Math.min(max, 220)
  const size = Math.max(min, Math.min(max, height ?? Math.min(390, Math.round(room * 0.56))))
  const close = (
    <Button hint="Return to the story" onClick={() => choose(null)}>
      Close maps
    </Button>
  )
  return (
    <aside
      ref={panel}
      tabIndex={-1}
      aria-label="Story maps"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !editing) {
          e.preventDefault()
          e.stopPropagation()
          choose(null)
        }
      }}
      className={`@container/maps flex min-h-0 min-w-0 flex-col bg-surface outline-none ${editing ? "hidden!" : "relative chat-column mb-1 shrink-0 rounded-lg border border-border"}`}
      style={editing ? undefined : { height: size }}
    >
      {!editing && (
        <div className="absolute inset-x-0 top-0">
          <ResizeHandle
            label="Resize map"
            axis="y"
            direction={-1}
            width={size}
            min={min}
            max={max}
            onChange={(v) => resize(Math.round(Math.min(max, Math.max(min, v))))}
            onReset={() => resize(null)}
            hint="Drag or use the arrow keys to resize the map. Double-click to reset."
          />
        </div>
      )}
      <Suspense fallback={editorHost ? createPortal(close, editorHost) : close}>
        <BoardWorkspace
          session={session}
          view={view}
          userId={userId}
          place={place}
          choose={choose}
          editorHost={editorHost}
          inline
        />
      </Suspense>
    </aside>
  )
}
