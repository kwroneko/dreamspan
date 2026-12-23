import { createPortal } from "react-dom"
import { useEffect, useEffectEvent, useState } from "react"
import type { Board, BoardChange, BoardSet } from "@dreamspan/shared/board.ts"
import { publicBoard } from "@dreamspan/shared/boardEngine.ts"
import { useDurableForm } from "../../editor/durable.tsx"
import { useWorkbenchTab } from "../../workbench/tab.tsx"
import { useCanOpenBeside } from "../../workbench/OpenBeside.tsx"
import { itemKey } from "../../workbench/kinds.ts"
import { mapHref } from "./place.ts"
import { useAction } from "../../../actions.tsx"
import { Button } from "../../../ui/Button.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { showToast } from "../../../ui/Toast.tsx"
import { composerWorkspace } from "../composerWorkspace.ts"
import type { ChatSession, ChatView } from "../session.ts"
import { Artwork, MapButton } from "./MapSurface.tsx"
import { Explore } from "./Explore.tsx"
import { Editor } from "./Editor.tsx"
import { freshId, newScene, type Template } from "./scene.ts"

interface Props {
  session: ChatSession
  view: ChatView
  userId: string
  place: string
  choose: (next: string | null) => void
  editorHost?: HTMLElement | null
  inline?: boolean
  detached?: boolean
  branch?: string | undefined
}

const templates: Template[] = ["blank", "chapel", "crossing"]
function print(board: Board) {
  return (
    <svg className="h-full w-full" aria-hidden="true" viewBox={"0 0 " + board.width + " " + board.height}>
      <Artwork board={publicBoard(board)} grid={board.grid} labels={false} />
    </svg>
  )
}

export default function BoardWorkspace({
  session,
  view,
  userId,
  place,
  choose,
  editorHost,
  inline = false,
  branch,
  detached = false
}: Props) {
  const tab = useWorkbenchTab()
  const beside = useCanOpenBeside()
  const openTab = (split: boolean) => {
    if (!tab) return
    const { store, tabId } = tab
    const frame = store.frameOf(tabId)
    if (!frame) return
    const href = mapHref(session, tabId, place)
    // Focus an existing map without navigating its editor back to play.
    const existing = store
      .frames()
      .filter((f) => (split ? f.id !== frame : f.id === frame))
      .flatMap((f) => f.tabs)
      .find((t) => itemKey(t.href) === itemKey(href))
    if (existing) store.focusTab(existing.id)
    else if (split) store.openNextTo(frame, href)
    else store.dropOpen(href, frame, "center")
    choose(null)
  }
  const [set, show] = useState<BoardSet | null>(null)
  // One unfinished creation per branch. Its address survives losing the URL, even for a copy.
  const newTarget = ["map", session.id, view.forkId, "new", "draft"].join(":")
  const newMap = useDurableForm(newTarget, "Story map", { board: null as Board | null })
  const pending = newMap.values.board
  const [undo, setUndo] = useState<BoardChange | null>(null)
  const [confirm, ask] = useState<string | null>(null)
  const [writeError, warn] = useState("")
  const [readError, report] = useState("")
  const error = writeError || readError
  const [reload, retry] = useState(0)
  const reader = useAction()
  const writer = useAction()
  const at = { chatId: session.id, forkId: view.forkId, leafSlotId: view.leafSlotId }
  const read = useEffectEvent(async (cancelled: () => boolean) => {
    const response = await reader.run((api) => api("GetBoards", at))
    if (cancelled()) return
    if (response.ok) {
      report("")
      show(response.value)
    } else report(response.error.message)
  })
  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) void read(() => cancelled)
    })
    return () => {
      cancelled = true
    }
  }, [view.cast?.boards?.revision, view.forkId, view.leafSlotId, view.opened, reload])
  const change = async (change: BoardChange, restoring = false) => {
    warn("")
    const response = await writer.run((api) => api("ChangeBoard", { ...at, change }))
    if (response.ok) {
      if (set && set.revision !== response.value.revision) {
        const id = change.board?.id ?? change.remove
        const before = set.boards.find((b) => b.id === id)
        setUndo(
          restoring
            ? null
            : {
                revision: response.value.revision,
                active: set.active,
                ...(before ? { board: before } : id ? { remove: id } : {})
              }
        )
      }
      show(response.value)
      ask(null)
    } else {
      if (response.error.reason === "stale") showToast({ title: response.error.message })
      else warn(response.error.message)
    }
    // Resolve any race with a notification, including a change on the next swipe.
    retry((r) => r + 1)
    return response.ok
  }
  const active = set?.boards.find((b) => b.id === set.active)
  const library = place === "library" || !active
  const edit = /^edit:(existing|copy|chapel|crossing|blank):[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}(:[a-zA-Z0-9_.-]+)?$/.test(
    place
  )
  const [, mode, id = "", source] = place.split(":")
  const initial = set?.boards.find((b) => b.id === (mode === "copy" ? source : id))
  const seed =
    initial && mode === "copy"
      ? { ...initial, id, name: (initial.name + " copy").slice(0, 100) }
      : (initial ?? newScene(templates.find((t) => t === mode) ?? "blank", id))
  const append = useAction()
  const insert = async (reference: string) => {
    const title = branch ? "Map reference added to the draft for “" + branch + "”" : "Map reference added to your draft"
    if (detached) {
      if (append.pending) return
      const result = await append.run((api) =>
        api("AppendComposer", {
          chatId: session.id,
          forkId: view.forkId,
          text: reference,
          operationId: freshId()
        })
      )
      showToast({
        title: !result.ok ? result.error.message : result.value ? title : "Could not add the map reference."
      })
      return
    }
    const composer = composerWorkspace(session, userId)
    const { ready, text, conflict } = composer.draft.snapshot()
    if (!ready || conflict || composer.snapshot().busy) {
      showToast({ title: "Finish editing your message first." })
      return
    }
    composer.draft.type([text, reference].filter(Boolean).join(" "))
    showToast({ title })
  }
  const back = () => choose(active ? "play" : "library")
  const contents = (
    <>
      {(!edit || !set) && (
        <div className="flex h-11 shrink-0 items-center gap-0.5 border-b border-border px-1.5">
          {library ? (
            active ? (
              <MapButton label="Back to map" icon="left" run={back} />
            ) : (
              <Icon name="map" size={18} />
            )
          ) : (
            <MapButton icon="layers" label="Map library" run={() => choose("library")} />
          )}
          <h2 className="min-w-0 flex-1 truncate px-1 font-semibold">
            {library ? "Story maps" : active.name}
            {branch && (
              <span className="block truncate text-xs font-normal text-muted" title={branch}>
                {branch}
              </span>
            )}
          </h2>
          {undo && undo.revision === set?.revision && (
            <MapButton
              icon="undo"
              label="Undo last saved map change"
              disabled={writer.pending}
              run={() => void change(undo, true)}
            />
          )}
          {!library && (
            <MapButton
              icon="edit"
              label="Edit map and see hidden pieces"
              run={() => choose("edit:existing:" + active.id)}
            />
          )}
          {inline && tab && (
            <>
              <MapButton icon="external" label="Open map in new tab" run={() => openTab(false)} />
              {beside && <MapButton icon="split-right" label="Open map beside chat" run={() => openTab(true)} />}
            </>
          )}
          <MapButton label="Close maps" icon="close" run={() => choose(null)} />
        </div>
      )}
      {error && (
        <div className="flex items-center justify-between gap-2 p-2 text-sm text-danger" role="alert">
          {error}
          <Button
            variant="ghost"
            hint="Refresh the saved maps"
            onClick={() => {
              warn("")
              retry((r) => r + 1)
            }}
          >
            Reload
          </Button>
        </div>
      )}
      {!set ? (
        <div className="p-3 text-sm text-muted">{!error && "Opening maps…"}</div>
      ) : edit ? (
        <Editor
          key={place}
          target={mode === "existing" ? ["map", session.id, view.forkId, id].join(":") : newTarget}
          creating={mode !== "existing" && !set.boards.some((b) => b.id === id)}
          board={seed}
          revision={set.revision}
          activate={mode !== "existing" || set.active === id}
          wasActive={set.active === id}
          missing={(mode === "existing" || mode === "copy") && !initial}
          save={change}
          done={(visible) => choose(visible ? "play" : "library")}
          cancel={back}
        />
      ) : !library ? (
        <Explore
          inline={inline}
          key={[active.id, active.width, active.height].join(":")}
          scene={active}
          branch={branch}
          adding={append.pending}
          insert={(reference) => void insert(reference)}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto bg-canvas">
          <div className="mx-auto flex max-w-3xl flex-col gap-5 p-4">
            {set.boards.length > 0 && (
              <section className="flex flex-col gap-2">
                {set.boards.map((b) => {
                  const live = set.active === b.id
                  return (
                    <div
                      key={b.id}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface p-2"
                    >
                      <div className="h-14 w-20 shrink-0">{print(b)}</div>
                      <div className="min-w-28 flex-1 wrap-anywhere">
                        <h3 className="font-medium">{b.name}</h3>
                        <div className="text-sm text-muted">
                          {live ? "In play" : "Offstage"} · {b.width} × {b.height}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center">
                        {confirm === b.id ? (
                          <>
                            <Button variant="ghost" hint="Keep this map" onClick={() => ask(null)}>
                              Cancel
                            </Button>
                            <Button
                              variant="danger"
                              disabled={writer.pending}
                              hint="Remove this map from the story"
                              onClick={() =>
                                void change({ revision: set.revision, remove: b.id, ...(live ? { active: null } : {}) })
                              }
                            >
                              Delete map
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              variant="secondary"
                              disabled={writer.pending}
                              hint={live ? "Hide the map in chat" : "Make this the current map"}
                              onClick={async () => {
                                if ((await change({ revision: set.revision, active: live ? null : b.id })) && !live)
                                  choose("play")
                              }}
                            >
                              {live ? "Put away" : "Use map"}
                            </Button>
                            <MapButton
                              icon="edit"
                              label={"Edit " + b.name + " and see hidden pieces"}
                              run={() => choose("edit:existing:" + b.id)}
                            />
                            <MapButton
                              disabled={!newMap.ready || !!pending}
                              icon="copy"
                              label={"Copy " + b.name + " including hidden pieces"}
                              run={() => choose("edit:copy:" + freshId() + ":" + b.id)}
                            />
                            <MapButton icon="trash" label={"Remove " + b.name} run={() => ask(b.id)} />
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
              </section>
            )}
            {pending ? (
              <section className="flex flex-col gap-2">
                <h3 className="font-semibold">Unfinished map</h3>
                <p className="text-sm text-muted">
                  Save or discard this draft before starting another map. The editor shows hidden pieces.
                </p>
                <Button
                  variant="secondary"
                  hint="Open the unfinished map"
                  onClick={() => choose("edit:blank:" + pending.id)}
                >
                  <span className="truncate">Continue editing {pending.name || "untitled map"}</span>
                </Button>
              </section>
            ) : (
              <section>
                <h3 className="mb-1 text-lg font-semibold">Create a map</h3>
                <p className="mb-4 text-sm text-muted">
                  Start with an image or a grid, or adapt a scene. The editor shows hidden pieces.
                </p>
                <div className="grid gap-3 @min-[29rem]/maps:grid-cols-3">
                  {templates.map((t) => {
                    const sample = newScene(t, t)
                    return (
                      <button
                        type="button"
                        className="group flex items-center gap-3 rounded-lg border border-border bg-surface p-2 text-left hover:border-accent focus-visible:ring-2 focus-visible:ring-focus @min-[29rem]/maps:flex-col @min-[29rem]/maps:items-start"
                        key={t}
                        disabled={!newMap.ready}
                        onClick={() => choose("edit:" + t + ":" + freshId())}
                      >
                        <span className="aspect-[4/3] w-28 shrink-0 @min-[29rem]/maps:w-full">{print(sample)}</span>
                        <span className="px-1 pb-1 text-sm font-medium">
                          {t === "blank" ? "Blank or image" : sample.name}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </section>
            )}
          </div>
        </div>
      )}
    </>
  )
  // Editing fills only this frame. Keep the workspace (revision, undo and draft)
  // mounted while the conversation behind it is inert.
  if (inline && place.startsWith("edit:")) return editorHost ? createPortal(contents, editorHost) : null
  return contents
}
