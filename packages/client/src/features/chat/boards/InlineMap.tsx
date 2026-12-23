import { lazy, Suspense, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { usePlaceValue } from "../../../usePlaceParam.ts"
import { whenDragEnds } from "../../../tabLayoutParams.ts"
import { useTabFocused } from "../../workbench/tab.tsx"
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
}

export function InlineMap({ session, view, userId, place, choose, editorHost }: Props) {
  const focused = useTabFocused()
  const [saved, save] = usePlaceValue("mapHeight")
  const [drag, setDrag] = useState<number | null>(null)
  const height = drag ?? (typeof saved === "number" && Number.isFinite(saved) ? saved : null)
  const resize = (next: number | null) => {
    setDrag(next)
    whenDragEnds("mapHeight", () => {
      save(() => next ?? undefined)
      setDrag(null)
    })
  }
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
  // Only an open or a change of place may move focus. Clicking a composer
  // in a previously inactive frame must leave the caret where it was put.
  const focusPlace = useEffectEvent(() => {
    if (!focused) return
    const target = editorHost ?? panel.current?.querySelector<SVGSVGElement>('svg[role="application"]') ?? panel.current
    target?.focus({ preventScroll: true })
  })
  useLayoutEffect(() => {
    focusPlace()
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
      data-inline-map=""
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
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-[inherit]">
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
      </div>
    </aside>
  )
}
