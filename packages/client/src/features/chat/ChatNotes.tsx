import { notStarted } from "./chatStarted.ts"
import { libraryListAtom } from "../library/queries.ts"
// A chat's notes (DESIGN §4.1): its own, made here, then each cast card's (the cards the user
// plays included: a persona note is a card's note), as blocks (`NoteList`): each with its switch,
// turned on or off from the latest message on, on this branch (§3.4). What's typed is used as it's
// typed, a revision is cut by Save or by a reply that uses it (§6.2); a chat's own note is tied
// to its branch, and a card's note is the card's, in every chat.
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import type { BinItem } from "@dreamspan/shared/bin.ts"
import type { EntityId, SlotId } from "@dreamspan/shared/chat.ts"
import type { ChatNote } from "@dreamspan/shared/chatSetupApi.ts"
import { isMoveCompanion, type NoteAudience } from "@dreamspan/shared/noteAudience.ts"
import type { SharedNote } from "@dreamspan/shared/editorApi.ts"
import type { SummaryFill } from "@dreamspan/shared/inspectorApi.ts"
import type { Placement } from "@dreamspan/shared/docs/note.ts"
import { resolveAgentSettings } from "@dreamspan/shared/agentDefaults.ts"
import type { WorkingPin } from "@dreamspan/shared/state.ts"
import { approxPinTokens } from "@dreamspan/shared/workingContext.ts"
import { AsyncResult } from "effect/reactivity"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { AsyncView, ErrorAlert } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { AppClient } from "../../rpc.ts"
import { Switch } from "../../ui/Choice.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { useDeletedToast } from "../bin/deleted.ts"
import { useCaller } from "../editor/caller.ts"
import { NoteBlock, NoteList, type NoteListEntry, NoteListControls, useNoteBlocks } from "../editor/NoteList.tsx"
import type { WorkspaceViewProps } from "../editor/workspaceViews.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Alert } from "../../ui/Surface.tsx"
import { Button } from "../../ui/Button.tsx"
import { type NoteCard, NoteSectionHeader, SharedNotePicker, noteTitle } from "../editor/notes.tsx"
import { SlotOutlet } from "../../slots.tsx"
import { usePlaceParam, usePlaceValue } from "../../usePlaceParam.ts"
import { useCast } from "./cast.ts"
import { chatNoteActions } from "./presentation.tsx"
import type { ChatSession } from "./session.ts"
import { ALL_NOTES } from "./noteAudience.ts"
import {
  AudienceButton,
  AudienceSettings,
  EveryAgentLabel,
  EveryAgentSettings,
  NoteAgentTabs,
  RemovedNotice
} from "./NoteAudienceControls.tsx"
import { useNoteAudiences } from "./useNoteAudiences.ts"

/**
 * How a summary note, the preset's `{{summary}}` and the chat's summaries meet (DESIGN §8):
 * `{{summary}}` sends the note's text, and the summaries go as their own blocks beside it.
 */
function SummaryMacroLine({
  note,
  summary,
  summarizing
}: {
  note: ChatNote
  summary: SummaryFill | undefined
  summarizing: boolean
}) {
  const placement = (note.doc["placement"] as Placement).mode
  const macro = (summary?.prompts.length ?? 0) > 0
  const lines = [
    macro
      ? note.active
        ? "Your preset includes this through {{summary}}."
        : "Your preset has {{summary}}; it sends nothing while this is off."
      : summary && note.active && placement === "none"
        ? "Not placed, and your preset has no {{summary}}: nothing sends it."
        : null,
    summarizing && note.active && (macro || placement !== "none") ? "Also sent beside the summaries." : null
  ].filter((line) => line !== null)
  return lines.length ? <p className="px-2 pb-1 pl-12 text-xs text-muted">{lines.join(" ")}</p> : null
}

const titleOf = (note: ChatNote) => (note.doc["title"] as string | undefined) || note.ref.label

const cardRefs = libraryListAtom("card")

/** Where a note is added: the chat's own, or a card's (by its library entry). */
type Group = { readonly card: null } | { readonly card: EntityId; readonly name: string }

/**
 * A chat's notes at the latest message of the branch shown, and what each list of them needs:
 * the Notes tab's and the large editor's (owner, 2026-11-02), so both show the same note alike.
 * `tab` is the agent whose notes the list shows, or `ALL_NOTES`.
 */
function useChatNotes(session: ChatSession, leafSlotId: SlotId | null, tab: string = ALL_NOTES) {
  const chatId = session.id
  const view = useSyncExternalStore(session.subscribe, session.snapshot)
  // Library changes (a save, a delete, an undo from the bin) read the list again.
  const atom = useMemo(
    () =>
      AppClient.query(
        "ListChatNotes",
        { chatId, forkId: view.forkId, slotId: leafSlotId },
        { reactivityKeys: ["library", `chat-notes:${chatId}`] }
      ),
    [chatId, view.forkId, leafSlotId]
  )
  const refresh = useAtomRefresh(atom)
  const listed = useAtomValue(atom)
  const deleted = useDeletedToast()
  const cast = useCast()
  const [error, setError] = useState<AppError | null>(null)
  // A relink changes what a note is: its editor starts again from the saved note.
  const [generations, setGenerations] = useState<ReadonlyMap<string, number>>(new Map())
  const summaryFill = view.history?.presetContext?.summary
  const summarizing = view.mainLcm?.enabled === true
  const audiences = useNoteAudiences({
    session,
    tab,
    notes: AsyncResult.isSuccess(listed) ? listed.value : null,
    refresh
  })
  const position = { chatId, forkId: view.forkId, slotId: leafSlotId }
  const toggle = async (note: ChatNote, active: boolean) => {
    const outcome = await session.changeCast({ _tag: "Note", entityId: note.ref.entityId, active })
    setError(outcome.ok ? null : outcome.error)
    refresh()
  }
  const onDeleted = (item: BinItem) => {
    deleted(item)
    refresh()
  }
  const relinked = (refId: string) => {
    setGenerations(new Map(generations).set(refId, (generations.get(refId) ?? 0) + 1))
    refresh()
  }
  const refs = useAtomValue(cardRefs)
  const call = useCaller()
  const cardRef = (card: EntityId) =>
    AsyncResult.isSuccess(refs) ? refs.value.find((ref) => ref.entityId === card)?.id : undefined
  /**
   * A note made here is for here: it's on from the latest message (DESIGN §4.1), for `agents`
   * from the first, made and switched on together. Gives the note made, or null when it couldn't
   * be (the error is shown).
   */
  const add = async (group: Group, shared?: SharedNote, agents: NoteAudience = null): Promise<RefId | null> => {
    const link = shared ? { link: shared.ref.entityId } : {}
    const refId = group.card === null ? null : cardRef(group.card)
    if (group.card !== null && refId === undefined) {
      setError({
        tag: "NotFound",
        message: `${group.name}'s card isn't in the library.`,
        problems: [],
        reason: null
      })
      return null
    }
    // A chat not started yet keeps its choices at its start, as `changeCast` does.
    const slotId = view.chat?.status === "pending" ? null : leafSlotId
    const made = refId
      ? await call(
          (client) =>
            client("CreateCardNote", {
              cardRefId: refId,
              title: "Note",
              chatNote: { ...position, slotId },
              use: { agents },
              ...link
            }),
          ["library"]
        )
      : await call(
          (client) =>
            client("CreateChatNote", {
              chatId,
              forkId: view.forkId,
              title: "Note",
              use: { slotId, agents },
              ...link
            }),
          ["library"]
        )
    setError(made.ok ? null : made.error)
    if (!made.ok) return null
    refresh()
    return made.value.id
  }
  /** Every cast card, with notes or not, then any other card a note belongs to. */
  const cardsOf = (notes: ReadonlyArray<ChatNote>): ReadonlyArray<NoteCard> => {
    const swaps = cast.cast?.swappedCards ?? {}
    return (
      [
        ...new Set([
          ...(cast.cast?.participants ?? []),
          ...(cast.cast?.playedByMe ?? []),
          ...notes.flatMap((n) => (n.card === null ? [] : [n.card]))
        ])
      ] as Array<EntityId>
    ).map((entity) => {
      const aliases = Object.entries(swaps).flatMap(([from, to]) => (to === entity ? [from] : []))
      return {
        entity,
        name: cast.cards.get(entity)?.name ?? "A card",
        ...(aliases.length > 0 ? { aliases } : {})
      }
    })
  }
  /** Who receives a note: shown with several agents, or while it's limited to some. */
  const audienceOf = (note: ChatNote): Pick<NoteListEntry, "audience" | "notice"> => {
    if (!audiences.offered(note)) return {}
    if (isMoveCompanion(note.doc))
      return { audience: { control: () => <EveryAgentLabel />, settings: () => <EveryAgentSettings /> } }
    const choice = {
      audience: audiences.of(note),
      agents: audiences.agents,
      recipients: note.recipients,
      onChange: (agents: NoteAudience) => audiences.change(note, agents)
    }
    const removed = audiences.removed(note)
    const failed = audiences.failed(note)
    return {
      audience: {
        control: ({ title, openNote }) => <AudienceButton {...choice} title={title} onOpen={openNote} />,
        settings: (title) => <AudienceSettings {...choice} title={title} />
      },
      notice: (removed || failed) && (
        <>
          {removed && <RemovedNotice agent={removed.agent} onUndo={removed.undo} />}
          {failed && (
            <div className="px-2 py-1.5">
              <ErrorAlert error={failed} />
            </div>
          )}
        </>
      )
    }
  }
  const entries = (list: ReadonlyArray<ChatNote>, own: boolean): ReadonlyArray<NoteListEntry> =>
    list.map((note) => ({
      ...audienceOf(note),
      ref: note.ref,
      doc: note.doc,
      sharedBinned: note.linked?.binned === true,
      generation: generations.get(note.ref.id) ?? 0,
      // Its explanation is a tooltip, never inline under it: the header has no room for that.
      control: (
        <Tooltip
          label={
            audiences.shared
              ? note.active
                ? "On: sent to everyone who receives it. Switch it off to stop for all of them."
                : "Off: no agent is sent it. Switch it on for everyone who receives it."
              : note.active
                ? "On: sent with the chat. Switch it off to stop."
                : "Off: not sent. Switch it on to send it."
          }
        >
          <span className="inline-flex">
            <Switch labelHidden checked={note.active} onCheckedChange={(active) => void toggle(note, active)}>
              <span className="sr-only">
                {titleOf(note)}: on in this chat{audiences.shared ? " for everyone who receives it" : ""}
              </span>
            </Switch>
          </span>
        </Tooltip>
      ),
      detail:
        note.doc["kind"] === "imported_summary" && (summaryFill || summarizing) ? (
          <SummaryMacroLine note={note} summary={summaryFill} summarizing={summarizing} />
        ) : null,
      extra: <SlotOutlet slot={chatNoteActions} props={{ note, session, onChanged: refresh }} />,
      // A chat's own note is edited on its branch; a card's note is the card's, deleted from the card.
      ...(own ? { chatNote: position, onDeleted } : {})
    }))
  return { atom, listed, error, add, call, position, cardsOf, entries, relinked, audiences }
}

/** Branch-causal pinned working references (spec/AGENTIC-RP.md §4.3), spoiler-gated in DM mode. */
function WorkingContextSection({
  session,
  pins,
  budget,
  spoilerSafe
}: {
  session: ChatSession
  pins: ReadonlyArray<WorkingPin>
  budget: number
  spoilerSafe: boolean
}) {
  const [open, setOpen] = useState(!spoilerSafe)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  if (pins.length === 0) return null
  const used = pins.reduce((sum, pin) => sum + approxPinTokens(pin.content), 0)
  const unpin = async (id?: string) => {
    setBusy(true)
    await session.changeCast(id ? { _tag: "WorkingUnpin", id } : { _tag: "WorkingUnpin", all: true })
    setBusy(false)
  }
  return (
    <section
      aria-label="Working context"
      data-working-context=""
      className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-left text-xs font-medium text-text outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Icon name={open ? "down" : "right"} size={14} className="text-muted" />
          <Icon name={spoilerSafe && !open ? "eyeOff" : "pin"} size={14} className="text-accent" />
          <span>
            Working context ({pins.length} pinned · ~{used.toLocaleString("en-US")} / {budget.toLocaleString("en-US")}{" "}
            tok)
          </span>
        </button>
        {open && (
          <Button
            variant="ghost"
            className="h-6! px-1.5 text-xs"
            disabled={busy}
            hint="Unpins all working references on this branch from the next reply on."
            onClick={() => void unpin()}
          >
            Clear all
          </Button>
        )}
      </div>
      {open && (
        <ul className="flex flex-col gap-1.5">
          {pins.map((pin) => {
            const tokens = approxPinTokens(pin.content)
            const showing = expanded === pin.id
            return (
              <li key={pin.id} className="flex flex-col gap-1 rounded-md border border-border bg-canvas px-2.5 py-1.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-expanded={showing}
                    onClick={() => setExpanded(showing ? null : pin.id)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    <Icon name={showing ? "down" : "right"} size={12} className="shrink-0 text-muted" />
                    <span className="truncate font-medium text-text">{pin.title}</span>
                    <span className="shrink-0 text-muted">
                      ({pin.id} · ~{tokens} tok{pin.source ? ` · ${pin.source}` : ""})
                    </span>
                  </button>
                  <Button
                    variant="ghost"
                    className="h-6! shrink-0 px-1.5 text-xs"
                    disabled={busy}
                    hint={`Unpins “${pin.title}” from the next reply on this branch.`}
                    onClick={() => void unpin(pin.id)}
                  >
                    Unpin
                  </Button>
                </div>
                {showing && (
                  <pre className="max-h-48 overflow-auto rounded bg-surface p-2 font-mono text-xs whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                    {pin.content}
                  </pre>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/**
 * The side panel's Notes tab: the chat's notes at the latest message of the branch shown,
 * grouped by owner, to turn on and off, add (new or a shared note), edit and delete.
 * `focusCard` scrolls to a card's group.
 */
export function NotesTab({
  session,
  leafSlotId,
  focusCard = null
}: {
  session: ChatSession
  leafSlotId: SlotId | null
  focusCard?: EntityId | null
}) {
  // The agent whose notes are listed: this pane's, in its URL. One the workflow no longer has shows All.
  const [picked, setPicked] = usePlaceValue("notesFor")
  const tab = typeof picked === "string" && picked !== "" ? picked : ALL_NOTES
  const setTab = (next: string) => setPicked(() => (next === ALL_NOTES ? undefined : next))
  const root = useRef<HTMLDivElement>(null)
  const {
    atom,
    listed,
    error,
    add: addNote,
    call,
    position,
    cardsOf,
    entries,
    relinked,
    audiences
  } = useChatNotes(session, leafSlotId, tab)
  const snapshot = useSyncExternalStore(session.subscribe, session.snapshot)
  // A chat not started yet has no notes of its own (the server refuses them).
  const refused = notStarted(snapshot.chat)
  const workingPins = snapshot.cast?.workingPins ?? []
  const resolvedAgent = resolveAgentSettings(snapshot.cast, snapshot.cast?.presetAgentDefaults)
  const workingBudget = resolvedAgent.workingBudget
  const spoilerSafe = resolvedAgent.spoilerSafe
  const [showHidden, setShowHidden] = useState(false)
  const [picking, setPicking] = useState<Group | null>(null)
  // The note just added: it scrolls into view and flashes once it shows (owner, 2026-11-02).
  const [added, setAdded] = useState<string | null>(null)
  const revealed = useCallback(() => setAdded(null), [])
  const sections = useRef(new Map<string, HTMLElement>())
  const listedNotes = AsyncResult.isSuccess(listed) ? listed.value : null
  const count = listedNotes?.length ?? 0
  const { blocks: allBlocks, settings } = useNoteBlocks(count)
  /** Collapsing a note the tab's agent no longer receives takes it off the list: focus goes to the next. */
  const blocks = {
    ...allBlocks,
    setOpen: (id: string, open: boolean) => {
      allBlocks.setOpen(id, open)
      if (open || !audiences.release([id])) return
      const rows = [...(root.current?.querySelectorAll<HTMLElement>("[data-note-row]") ?? [])]
      const at = rows.findIndex((row) => row.dataset["noteRow"] === id)
      const next = (rows[at + 1] ?? rows[at - 1])?.dataset["noteRow"]
      // Move focus before removing the focused row, so a phone sheet's focus trap
      // doesn't return it to the sheet header. The next render can replace the row.
      const focusNext = () => {
        const row = next === undefined ? null : root.current?.querySelector(`[data-note-row="${CSS.escape(next)}"]`)
        const target =
          row?.querySelector<HTMLElement>("[data-note-toggle]") ??
          root.current?.querySelector<HTMLElement>("[data-note-tabs] [aria-pressed=true]")
        target?.focus()
      }
      focusNext()
      requestAnimationFrame(focusNext)
    },
    setAll: (ids: ReadonlyArray<string>, open: boolean) => {
      // Expanding brings back no note that left the tab while it was collapsed.
      audiences.release(open ? (listedNotes ?? []).map((n) => n.ref.id).filter((id) => !allBlocks.isOpen(id)) : ids)
      allBlocks.setAll(ids, open)
    }
  }
  const agent = audiences.tabAgent
  useEffect(() => {
    if (focusCard !== null) sections.current.get(focusCard)?.scrollIntoView({ block: "start", behavior: "smooth" })
  }, [focusCard])
  // A link from elsewhere at one note (the request inspector's, `?note=<ref>`): it opens, comes
  // into view and flashes as a note just added does, once the list has it; again on a reload.
  const [landing] = usePlaceParam("note", "")
  const landingListed = landing !== "" && listedNotes !== null && listedNotes.some((n) => n.ref.id === landing)
  // Only a new target lands; opening or folding notes must not replay it.
  const landingTarget = landingListed ? landing : null
  const [landed, setLanded] = useState<string | null>(null)
  if (landingTarget !== landed) {
    setLanded(landingTarget)
    if (landingTarget !== null) setAdded(landingTarget)
  }
  useEffect(() => {
    if (landingTarget === null) return
    // Linked to from elsewhere, it shows whichever agent's notes were listed.
    const target = listedNotes?.find((n) => n.ref.id === landingTarget)
    if (target && !audiences.shown(target, false)) setTab(ALL_NOTES)
    allBlocks.setOpen(landingTarget, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landingTarget])

  // A note added here is open, its settings too unless it's a shared note's.
  const add = async (group: Group, shared?: SharedNote) => {
    // From an agent's tab it's that agent's alone.
    const made = await addNote(group, shared, agent ? [agent.id] : null)
    if (made === null) return
    blocks.setOpen(made, true)
    if (!shared) settings.setOpen(made, true)
    setAdded(made)
  }
  return (
    <div ref={root} className="flex flex-col gap-3">
      {audiences.shared && (
        <NoteAgentTabs agents={audiences.agents} value={agent?.id ?? ALL_NOTES} onChange={setTab} />
      )}
      <AsyncView atom={atom} loading="Loading the notes…">
        {(notes) => {
          // Every cast card has a group, with notes or not, then any other card a note belongs to.
          const named = cardsOf(notes)
          const forTab = notes.filter((n) => audiences.shown(n, blocks.isOpen(n.ref.id)))
          const visible = forTab.filter((n) => n.doc["hidden"] !== true)
          const hiddenNotes = forTab.filter((n) => n.doc["hidden"] === true)
          const own = visible.filter((n) => n.card === null)
          return (
            <>
              <WorkingContextSection
                session={session}
                pins={workingPins}
                budget={workingBudget}
                spoilerSafe={spoilerSafe}
              />
              {/* At the right at every width, with the page-level controls (owner, 2026-11-02). */}
              <div className="flex justify-end">
                <NoteListControls ids={visible.map((n) => n.ref.id)} blocks={blocks} />
              </div>
              {agent && notes.length > 0 && forTab.length === 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
                  <span>{agent.name} receives none of this chat's notes.</span>
                  <Button hint="Lists every note, whoever receives it." onClick={() => setTab(ALL_NOTES)}>
                    Show all notes
                  </Button>
                </div>
              )}
              {/* The chat's and each card's notes side by side as the panel widens (26rem each at least). */}
              <div className="grid gap-5 @4xl:grid-cols-[repeat(auto-fill,minmax(26rem,1fr))] @4xl:gap-x-8">
                <section aria-label="This chat's notes" className="flex min-w-0 flex-col gap-1.5">
                  <NoteSectionHeader
                    title="This chat"
                    addHint={
                      agent ? `Adds a new note to this chat, for ${agent.name} only.` : "Adds a new note to this chat."
                    }
                    refused={refused}
                    onNew={() => void add({ card: null })}
                    onPick={() => setPicking({ card: null })}
                  />
                  {own.length === 0 ? (
                    <p className="text-sm text-muted">
                      {agent
                        ? `No notes for ${agent.name} here.`
                        : "No notes yet. A note here is text the model is sent with this chat."}
                    </p>
                  ) : (
                    <NoteList
                      label="Notes"
                      entries={entries(own, true)}
                      cards={named}
                      call={call}
                      blocks={blocks}
                      settings={settings}
                      onRelinked={(entry) => relinked(entry.ref.id)}
                      added={added}
                      onRevealed={revealed}
                    />
                  )}
                </section>
                {named.map(({ entity, name }) => {
                  const theirs = visible.filter((n) => n.card === entity)
                  const group: Group = { card: entity as EntityId, name }
                  return (
                    <section
                      key={entity}
                      ref={(element) => {
                        if (element) sections.current.set(entity, element)
                        else sections.current.delete(entity)
                      }}
                      aria-label={`${name}'s notes`}
                      className="flex min-w-0 scroll-mt-2 flex-col gap-1.5"
                    >
                      <NoteSectionHeader
                        title={name}
                        addHint={
                          agent ? `Adds a new note to ${name}, for ${agent.name} only.` : `Adds a new note to ${name}.`
                        }
                        onNew={() => void add(group)}
                        onPick={() => setPicking(group)}
                      />
                      {theirs.length === 0 ? (
                        <p className="text-sm text-muted">
                          {agent ? `No notes for ${agent.name} here.` : "No notes yet."}
                        </p>
                      ) : (
                        <NoteList
                          label="Notes"
                          entries={entries(theirs, false)}
                          cards={named}
                          call={call}
                          blocks={blocks}
                          settings={settings}
                          onRelinked={(entry) => relinked(entry.ref.id)}
                          added={added}
                          onRevealed={revealed}
                        />
                      )}
                    </section>
                  )
                })}
              </div>
              {hiddenNotes.length > 0 && (
                <section
                  aria-label="DM notes"
                  data-dm-notes=""
                  className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-2.5"
                >
                  <button
                    type="button"
                    aria-expanded={showHidden}
                    onClick={() => setShowHidden((v) => !v)}
                    className="flex items-center gap-1.5 text-left text-xs font-medium text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    <Icon name={showHidden ? "down" : "right"} size={14} />
                    <Icon name={showHidden ? "eye" : "eyeOff"} size={14} />
                    <span>
                      DM notes ({hiddenNotes.length} hidden — click to {showHidden ? "hide" : "reveal spoilers"})
                    </span>
                  </button>
                  {showHidden && (
                    <NoteList
                      label="Hidden DM notes"
                      entries={entries(hiddenNotes, true)}
                      cards={named}
                      call={call}
                      blocks={blocks}
                      settings={settings}
                      onRelinked={(entry) => relinked(entry.ref.id)}
                      added={added}
                      onRevealed={revealed}
                    />
                  )}
                </section>
              )}
            </>
          )
        }}
      </AsyncView>
      <ErrorAlert error={error} />
      <SharedNotePicker
        chatNote={position}
        open={picking !== null}
        onOpenChange={(next) => !next && setPicking(null)}
        call={call}
        onPick={(note) => {
          const group = picking
          setPicking(null)
          if (group) void add(group, note)
        }}
      />
    </div>
  )
}

/**
 * A note in the large editor over the chat (owner, 2026-11-02): the Notes tab's block, always
 * open, filling the column, on the same store, so both show the same text, marker and Save. It
 * stays while the side panel changes tab or character; the chat's notes are read as the tab reads them.
 */
export function ChatNoteLarge({ refId, onClose, session, view }: WorkspaceViewProps) {
  if (!session || !view) return null
  return <ChatNoteLargeIn refId={refId} onClose={onClose} session={session} leafSlotId={view.leafSlotId} />
}

function ChatNoteLargeIn({
  refId,
  onClose,
  session,
  leafSlotId
}: {
  refId: RefId
  onClose: (() => void) | undefined
  session: ChatSession
  leafSlotId: SlotId | null
}) {
  const { atom, error, add, call, cardsOf, entries, relinked } = useChatNotes(session, leafSlotId)
  const { settings } = useNoteBlocks(1)
  const close = () => onClose?.()
  return (
    <div className="flex flex-col gap-3">
      <AsyncView atom={atom} loading="Loading the note…">
        {(notes) => {
          const note = notes.find((n) => n.ref.id === refId)
          if (!note)
            return (
              <Alert
                tone="warning"
                actions={
                  <Button hint="Returns to the chat." onClick={close}>
                    Back to the chat
                  </Button>
                }
              >
                <p>This note isn't in this chat any more.</p>
              </Alert>
            )
          const entry = entries([note], note.card === null)[0]!
          const removed = entry.onDeleted
          return (
            <ul aria-label="Note" className="flex flex-col">
              <NoteBlock
                key={`${refId}:${entry.chatNote?.forkId ?? ""}:${entry.chatNote?.slotId ?? ""}:${entry.generation ?? 0}`}
                entry={{
                  ...entry,
                  // Deleted here, it goes back to the chat.
                  ...(removed
                    ? {
                        onDeleted: (item: BinItem) => {
                          removed(item)
                          close()
                        }
                      }
                    : {})
                }}
                cards={cardsOf(notes)}
                call={call}
                open
                onOpenChange={() => {}}
                settingsOpen={settings.isOpen(refId)}
                onSettingsOpenChange={(open) => settings.setOpen(refId, open)}
                onRelinked={() => relinked(refId)}
                large={{
                  onClose: close,
                  choices: notes.map((note) => ({
                    value: note.ref.id,
                    label: noteTitle(note.doc["title"], note.doc["content"], note.ref.label).title,
                    updatedAt: note.ref.updatedAt
                  })),
                  create: {
                    label: "New note",
                    hint: "Adds a new note to this chat, on from the latest message, opened in this editor",
                    run: () => add({ card: null })
                  }
                }}
              />
            </ul>
          )
        }}
      </AsyncView>
      <ErrorAlert error={error} />
    </div>
  )
}
