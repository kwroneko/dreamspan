// Composer-docked player HUD (spec/AGENTIC-RP.md §3): shows active non-hidden `hud: true` notes
// directly above the composer in a single-row strip that expands one note at a time into a docked
// rendered-Markdown drawer. Renders nothing in chats without active HUD notes.
import type { EntityId } from "@dreamspan/shared/chat.ts"
import type { Cast, HudNote } from "@dreamspan/shared/chatSetupApi.ts"
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Markdown } from "../../ui/Markdown.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { defaultSpeaker } from "./cast.ts"
import type { ChatSession, ChatView } from "./session.ts"
import { composerChoice } from "./speaker.ts"

const EMPTY: ReadonlyArray<HudNote> = []
const NOOP_SUB = () => () => {}
const NULL_SNAP = () => null

/** Orders active HUD notes: selected composer speaker first → chat-wide → other present characters. */
export const orderHudNotes = (notes: ReadonlyArray<HudNote>, speakerId: EntityId | null): ReadonlyArray<HudNote> => {
  if (notes.length <= 1) return notes
  const bucket = (note: HudNote) =>
    note.card === undefined ? 1 : speakerId !== null && note.card === speakerId ? 0 : 2
  return notes
    .map((note, index) => ({ note, rank: bucket(note), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.note)
}

const useActiveSpeaker = (
  session: ChatSession | undefined,
  cast: Cast | null,
  explicit: EntityId | null | undefined
): EntityId | null => {
  const store = session ? composerChoice(session) : null
  const picked = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUB,
    store ? () => store.snapshot().speaker : NULL_SNAP,
    NULL_SNAP
  )
  if (explicit !== undefined) return explicit
  return picked ?? defaultSpeaker(cast)
}

export function ChatHud({
  view,
  session,
  onOpenNote,
  selectedSpeaker
}: {
  view: ChatView
  session?: ChatSession | undefined
  onOpenNote?: ((refId?: string) => void) | undefined
  selectedSpeaker?: EntityId | null | undefined
}) {
  const chatId = view.chat?.id ?? null
  const rawNotes = view.cast?.hudNotes ?? EMPTY
  const speakerId = useActiveSpeaker(session, view.cast ?? null, selectedSpeaker)
  const notes = useMemo(() => orderHudNotes(rawNotes, speakerId), [rawNotes, speakerId])
  const [hudState, setHudState] = useState<{
    readonly chatId: string | null
    readonly openEntityId: string | null
    readonly revisions: ReadonlyMap<string, string>
    readonly updatedIds: ReadonlySet<string>
  }>(() => ({
    chatId,
    openEntityId: null,
    revisions: new Map(notes.map((n) => [n.entityId, n.revisionId])),
    updatedIds: new Set()
  }))

  // Track chat switches and per-turn revision updates without setState-in-effect.
  if (hudState.chatId !== chatId) {
    setHudState({
      chatId,
      openEntityId: null,
      revisions: new Map(notes.map((n) => [n.entityId, n.revisionId])),
      updatedIds: new Set()
    })
  } else {
    const revChanged =
      notes.length !== hudState.revisions.size || notes.some((n) => hudState.revisions.get(n.entityId) !== n.revisionId)
    if (revChanged) {
      const nextUpdated = new Set(hudState.updatedIds)
      for (const note of notes) {
        const before = hudState.revisions.get(note.entityId)
        if (before !== undefined && before !== note.revisionId && note.entityId !== hudState.openEntityId) {
          nextUpdated.add(note.entityId)
        }
      }
      setHudState({
        chatId,
        openEntityId: hudState.openEntityId,
        revisions: new Map(notes.map((n) => [n.entityId, n.revisionId])),
        updatedIds: nextUpdated
      })
    }
  }

  const openEntityId = hudState.openEntityId
  const updatedIds = hudState.updatedIds
  const active = openEntityId ? (notes.find((n) => n.entityId === openEntityId) ?? null) : null

  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHudState((current) => (current.openEntityId === null ? current : { ...current, openEntityId: null }))
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [active])

  if (notes.length === 0) return null

  const toggle = (entityId: string) => {
    setHudState((current) => {
      const nextOpen = current.openEntityId === entityId ? null : entityId
      if (!current.updatedIds.has(entityId)) return { ...current, openEntityId: nextOpen }
      const nextUpdated = new Set(current.updatedIds)
      nextUpdated.delete(entityId)
      return { ...current, openEntityId: nextOpen, updatedIds: nextUpdated }
    })
  }

  return (
    <section aria-label="Chat HUD" data-chat-hud="" className="chat-column flex flex-col gap-1.5 px-3 pt-1 pb-1">
      {active && (
        <div
          role="region"
          aria-label={active.title}
          data-chat-hud-drawer=""
          className="flex flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-sm"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-raised px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-xs font-semibold text-text">{active.title}</span>
              {active.summary && (
                <span className="truncate text-xs text-muted" title={active.summary}>
                  {active.summary}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenNote && (
                <Button
                  variant="ghost"
                  className="h-6! px-1.5 text-xs"
                  hint="Open this note in the Notes tab to edit."
                  onClick={() => onOpenNote(active.refId)}
                >
                  <Icon name="edit" size={12} />
                  <span className="hidden sm:inline">Edit</span>
                </Button>
              )}
              <Button
                variant="ghost"
                className="h-6! px-1.5 text-xs"
                hint="Collapse HUD back to a single row (Esc)."
                onClick={() => setHudState((current) => ({ ...current, openEntityId: null }))}
              >
                <Icon name="down" size={12} />
                <span className="hidden sm:inline">Hide</span>
              </Button>
            </div>
          </div>
          <div className="max-h-[35dvh] overflow-y-auto px-3 py-2 text-sm text-text sm:max-h-[38vh]">
            {active.content.trim() ? (
              <div className="overflow-x-auto">
                <Markdown text={active.content} streaming={false} />
              </div>
            ) : (
              <p className="text-xs text-muted">Empty note.</p>
            )}
          </div>
        </div>
      )}

      {notes.length === 1 ? (
        (() => {
          const only = notes[0]!
          const isOpen = active?.entityId === only.entityId
          const hasUpdate = updatedIds.has(only.entityId)
          return (
            <Tooltip
              label={
                only.summary
                  ? `${only.title}: ${only.summary} — click to ${isOpen ? "collapse" : "expand"}`
                  : `Click to ${isOpen ? "collapse" : "expand"} ${only.title}`
              }
            >
              <button
                type="button"
                aria-expanded={isOpen}
                data-chat-hud-pill={only.entityId}
                onClick={() => toggle(only.entityId)}
                className={`flex h-7 w-full min-w-0 items-center gap-2 rounded-lg border px-2.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  isOpen
                    ? "border-accent bg-accent/10 text-text"
                    : "border-border bg-surface text-text hover:border-accent/60 hover:bg-surface-raised"
                }`}
              >
                <Icon name={isOpen ? "down" : "right"} size={12} className="shrink-0 text-muted" />
                {hasUpdate && <span aria-label="Updated" className="size-1.5 shrink-0 rounded-full bg-accent" />}
                <span className="shrink-0 font-medium">{only.title}</span>
                {only.summary && (
                  <>
                    <span className="shrink-0 text-muted">·</span>
                    <span className="min-w-0 flex-1 truncate text-muted">{only.summary}</span>
                  </>
                )}
              </button>
            </Tooltip>
          )
        })()
      ) : (
        <div
          role="tablist"
          aria-label="HUD panels"
          className="flex items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {notes.map((note) => {
            const isOpen = active?.entityId === note.entityId
            const hasUpdate = updatedIds.has(note.entityId)
            return (
              <Tooltip
                key={note.entityId}
                label={
                  note.summary
                    ? `${note.title}: ${note.summary} — click to ${isOpen ? "collapse" : "expand"}`
                    : `Click to ${isOpen ? "collapse" : "expand"} ${note.title}`
                }
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isOpen}
                  aria-expanded={isOpen}
                  data-chat-hud-pill={note.entityId}
                  onClick={() => toggle(note.entityId)}
                  className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                    isOpen
                      ? "border-accent bg-accent/10 font-medium text-text"
                      : "border-border bg-surface text-text hover:border-accent/60 hover:bg-surface-raised"
                  }`}
                >
                  {hasUpdate && <span aria-label="Updated" className="size-1.5 shrink-0 rounded-full bg-accent" />}
                  <span className="font-medium">{note.title}</span>
                  {note.summary && (
                    <>
                      <span className="text-muted">·</span>
                      <span className="max-w-[10rem] truncate font-normal text-muted sm:max-w-[16rem]">
                        {note.summary}
                      </span>
                    </>
                  )}
                </button>
              </Tooltip>
            )
          })}
        </div>
      )}
    </section>
  )
}
