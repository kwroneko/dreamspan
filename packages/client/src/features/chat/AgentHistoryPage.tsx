import { HistoryBudget } from "./AgentBudget.tsx"
// The history browser (ARCHITECTURE.md, "Agent history"): what one workflow agent received and did
// along a branch, as it happens and afterwards. It only reads: there is no composer, and nothing
// here changes the story. Its list is the page's one scroller, a bounded window of virtual rows;
// it follows new work only while the reader is at the end.
import { RegistryContext, useAtomValue } from "@effect/atom-react"
import type {
  HistoryAgent,
  HistoryAttempt,
  HistoryEventDetail,
  HistoryRunStatus,
  HistoryTurn
} from "@dreamspan/shared/agentHistoryApi.ts"
import type { ChatId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ProviderCompactionView } from "@dreamspan/shared/thinkingPreservation.ts"
import { useNavigate, useParams, useSearch } from "@tanstack/react-router"
import { useVirtualizer } from "@tanstack/react-virtual"
import { Option } from "effect"
import { Atom } from "effect/reactivity"
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react"
import { ErrorAlert } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { useSession } from "../../session.ts"
import { Button, LinkButton } from "../../ui/Button.tsx"
import { CenterHeaderContent } from "../../ui/CenterHeader.tsx"
import { Icon, type IconName } from "../../ui/Icon.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { Loading, Spinner } from "../../ui/Spinner.tsx"
import { Badge, EmptyState } from "../../ui/Surface.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { useTitle } from "../shell.tsx"
import { TurnWorkSummaries, useOpenHistoryLink } from "./AgentHistory.tsx"
import {
  agentHistoryHref,
  HISTORY_STAGE_PARAM,
  historyJumpIndex,
  historyPlace,
  type HistoryPlace,
  historyScope,
  historyTarget,
  matchesHistoryTurn
} from "./agentHistoryPlace.ts"
import { useSummariesOfUrl } from "./SummaryViewer.tsx"
import {
  activityOf,
  type HistoryRow,
  HistoryReader,
  historyRows,
  liveSource,
  visibleLiveEvents,
  mergeLive,
  type Replay,
  type ShownEvent,
  type ShownTurn,
  stepsOfAgent
} from "./agent/historyReader.ts"
import { cleanToolResultDisplay, formatToolArgs } from "./agent/toolDisplay.ts"
import { BlindPanelVeil, useBlindChat } from "./blindChats.tsx"
import { castView, nameOf } from "./cast.ts"
import { jobText, rangeText } from "./lcm.ts"
import { ChatSession, liveReasoning, liveSidecar, liveSteps, liveText } from "./session.ts"

/** How near the end still counts as being there. */
const END_PX = 24
/** Rows from an edge at which the next page is read. */
const EDGE_ROWS = 8

const statusWords: Record<HistoryRunStatus, string> = {
  running: "Running",
  finished: "Finished",
  stopped: "Stopped",
  failed: "Failed"
}
const positionWords = {
  upstream: "Before the reply",
  reply: "Writes the reply",
  downstream: "After the reply",
  background: "In the background",
  former: "No longer in the workflow"
}
const statusTone = { running: "accent", finished: "neutral", stopped: "warning", failed: "danger" } as const

const replayWords: Record<Replay, { readonly label: string; readonly hint: string }> = {
  retained: { label: "Retained", hint: "The agent's next run continues from this work." },
  summarized: { label: "Summarized", hint: "A summary stands in for this turn in the agent's next run." },
  historical: { label: "Past run", hint: "This work is outside the agent's current replay history." }
}

const eventIcon: Record<ShownEvent["kind"], IconName> = {
  story: "chat",
  cue: "guidance",
  handoff_in: "right",
  handoff_out: "forward",
  thinking: "reasoning",
  text: "note",
  user_input: "user",
  tool: "tool",
  refusal: "regenerate",
  compaction: "summary"
}

type Go = (
  change: Partial<Record<"turn" | "version" | "attempt" | "event" | "view" | "summaryStage", string | undefined>>
) => void

/** /chats/$chatId/history */
export function AgentHistoryPage() {
  const { chatId } = useParams({ strict: false }) as { chatId: ChatId }
  const search = useSearch({ strict: false }) as Record<string, unknown>
  const place = historyPlace(search)
  const blind = useBlindChat(chatId)
  useTitle("Agent history")
  if (blind !== null)
    return (
      <Frame>
        <div className="p-4">
          <BlindPanelVeil subject="request" />
        </div>
      </Frame>
    )
  return (
    <OpenBrowser
      key={JSON.stringify([chatId, place.fork, place.viewer])}
      chatId={chatId}
      place={place}
      view={search.view === "summaries" ? "summaries" : "history"}
    />
  )
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div data-agent-history="" className="flex min-h-0 flex-1 flex-col">
      <CenterHeaderContent>
        <h1 className="min-w-0 truncate text-base font-semibold">Agent history</h1>
      </CenterHeaderContent>
      {children}
    </div>
  )
}

/** The page's own view of the chat: live work, summaries and names come through it. */
function OpenBrowser({ chatId, place, view }: { chatId: ChatId; place: HistoryPlace; view: "history" | "summaries" }) {
  const registry = useContext(RegistryContext)
  const userId = useSession().user.id
  const [session, setSession] = useState<ChatSession | null>(null)
  const { fork, viewer } = place
  useEffect(() => {
    const next = new ChatSession(chatId, fork, registry, userId, (title) => showToast({ title }))
    // The first layer and its in-turn markers must already be for the linked character.
    next.setLcmViewer(viewer ?? null)
    let opened = false
    const ready = () => {
      if (opened || next.snapshot().loading) return
      opened = true
      setSession(next)
    }
    const unsubscribe = next.subscribe(ready)
    next.start(null)
    ready()
    return () => {
      unsubscribe()
      next.dispose()
    }
  }, [chatId, fork, viewer, registry, userId])
  if (session === null)
    return (
      <Frame>
        <div className="px-4">
          <Loading label="Opening the agent's history…" />
        </div>
      </Frame>
    )
  return <Browser session={session} place={place} view={view} />
}

/** The agents of the branch, read again when the chat's state or runs change. */
function useAgents(session: ChatSession, { fork: forkId, viewer }: HistoryPlace) {
  const [state, setState] = useState<{
    readonly agents: ReadonlyArray<HistoryAgent> | null
    readonly error: AppError | null
  }>({ agents: null, error: null })
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const read = () => {
      timer = null
      void session
        .call((client) => client("ListHistoryAgents", { chatId: session.id, forkId, ...(viewer ? { viewer } : {}) }))
        .then((result) => {
          if (!live) return
          setState((before) =>
            result.ok ? { agents: result.value, error: null } : { agents: before.agents, error: result.error }
          )
        })
    }
    read()
    const off = session.subscribeActivity((event) => {
      if (event !== null && !["Hello", "State", "Reload", "Version", "Sidecar"].includes(event._tag)) return
      if (event?._tag === "Sidecar" && event.status === "running" && event.steps !== undefined) return
      timer ??= setTimeout(read, 300)
    })
    return () => {
      live = false
      if (timer !== null) clearTimeout(timer)
      off()
    }
  }, [session, forkId, viewer])
  return state
}

function Browser({
  session,
  place,
  view
}: {
  session: ChatSession
  place: HistoryPlace
  view: "history" | "summaries"
}) {
  const navigate = useNavigate()
  const go = useCallback<Go>(
    (change) =>
      void navigate({
        to: ".",
        search: (prev: Record<string, unknown>) => ({ ...prev, ...change }),
        state: (prev) => ({ ...prev }),
        replace: true,
        resetScroll: false
      }),
    [navigate]
  )
  useSummariesOfUrl(session)
  const { agents, error } = useAgents(session, place)
  useEffect(() => {
    session.setLcmStage(place.stageId)
  }, [session, place.stageId])
  const agent = agents?.find((a) => a.stageId === place.stageId) ?? null
  const items = (agents ?? []).map((a) => ({
    // A picker's empty value means none is chosen, so Reply gets a name no stage can have.
    value: a.stageId === "" ? "@reply" : a.stageId,
    label: a.name,
    description:
      a.position === null
        ? `${positionWords.former}.`
        : a.continuity === "persistent"
          ? "Persistent: continues from its earlier turns."
          : a.position === "background"
            ? "Runs in the background."
            : undefined
  }))
  return (
    <Frame>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <div className="w-44 min-w-0">
          <Select
            ariaLabel="Agent"
            items={items}
            value={agent === null ? null : place.stageId === "" ? "@reply" : place.stageId}
            placeholder={agents === null ? "Loading…" : "Choose an agent"}
            onValueChange={(value) =>
              go({
                [HISTORY_STAGE_PARAM]: value === "@reply" ? undefined : value,
                turn: undefined,
                version: undefined,
                attempt: undefined,
                event: undefined
              })
            }
          />
        </div>
        {agent !== null && <span className="text-xs text-muted">{positionWords[agent.position ?? "former"]}</span>}
        <Segmented
          label="View"
          inlineDescription={false}
          value={view}
          onValueChange={(next) => go({ view: next === "history" ? undefined : next })}
          options={[
            { value: "history", label: "History", description: "The agent's inputs and work, turn by turn." },
            {
              value: "summaries",
              label: "Summaries",
              description: "What stands in for older turns in the agent's context."
            }
          ]}
        />
      </div>
      {error !== null && (
        <div className="px-3 pt-3">
          <ErrorAlert error={error} />
        </div>
      )}
      {view === "summaries" ? (
        <Summaries session={session} stageId={place.stageId} fork={place.fork} />
      ) : (
        <History key={place.stageId} session={session} place={place} agent={agent} go={go} />
      )}
    </Frame>
  )
}

/** A chosen attempt replaces the page's turn. A pending read and a missing attempt differ for jumps. */
function useAttempt(session: ChatSession, place: HistoryPlace, turns: ReadonlyArray<HistoryTurn>) {
  const { fork, stageId, viewer, turn: slotId, version, attempt } = place
  const base = turns.find((t) => t.slotId === slotId)
  const asked = base !== undefined && version !== undefined && !matchesHistoryTurn(place, base)
  // The turn's attempts change as they run, so the read follows them.
  const state = base?.attempts.map((a) => `${a.rolloutId}:${a.status}`).join() ?? ""
  const key = asked ? [slotId, version, attempt ?? "", state].join("/") : null
  const [read, setRead] = useState<{ readonly key: string; readonly turn: HistoryTurn | null } | null>(null)
  useEffect(() => {
    if (key === null || slotId === undefined || version === undefined) return
    let live = true
    void session
      .call((client) =>
        client("ReadAgentHistoryTurn", {
          chatId: session.id,
          forkId: fork,
          ...(viewer ? { viewer } : {}),
          stageId,
          slotId,
          versionId: version,
          ...(attempt === undefined ? {} : { rolloutId: attempt })
        })
      )
      .then((result) => live && setRead({ key, turn: result.ok ? result.value : null }))
    return () => {
      live = false
    }
  }, [key, session, fork, viewer, stageId, slotId, version, attempt, base])
  return {
    turn: key !== null && read?.key === key ? read.turn : null,
    pending: key !== null && read?.key !== key
  }
}

/** Subscribe to each running attempt, including background runs started on earlier messages. */
function useLive(turns: ReadonlyArray<HistoryTurn>, stageId: string, afterReply: boolean) {
  return useAtomValue(
    useMemo(
      () =>
        Atom.make((get): ReadonlyArray<ShownTurn> => {
          // A fresh durable read creates a new atom. Until then keep the last live snapshot
          // when a stream clears, scoped to this precise set of versions and attempts.
          const previous = Option.getOrUndefined(get.self<ReadonlyArray<ShownTurn>>())
          return turns.map((turn, index) => {
            const source = liveSource(turn, stageId)
            if (source === null) return turn
            const id = turn.versionId
            const steps =
              source === "sidecar"
                ? get(liveSidecar(id)).find((s) => (s.stageId ?? "sidecar") === stageId && s.status === "running")
                    ?.steps
                : get(liveSteps(id))
            const reply =
              stageId === ""
                ? { reasoning: turn.reasoningHidden ? null : get(liveReasoning(id)), text: get(liveText(id)) }
                : undefined
            const events = visibleLiveEvents(turn, stepsOfAgent(steps ?? null, stageId), reply)
            return events.length > 0 ? mergeLive(turn, events, afterReply) : (previous?.[index] ?? turn)
          })
        }),
      [turns, stageId, afterReply]
    )
  )
}

function History({
  session,
  place,
  agent,
  go
}: {
  session: ChatSession
  place: HistoryPlace
  agent: HistoryAgent | null
  go: Go
}) {
  "use no memo"
  const chat = useSyncExternalStore(session.subscribe, session.snapshot)
  const { fork, stageId, viewer } = place
  const reader = useMemo(
    () =>
      new HistoryReader((range) =>
        session.call((client) =>
          client("ReadAgentHistory", {
            chatId: session.id,
            forkId: fork,
            stageId,
            range,
            ...(viewer ? { viewer } : {})
          })
        )
      ),
    [session, fork, stageId, viewer]
  )
  const view = useSyncExternalStore(reader.subscribe, reader.snapshot)
  const list = useRef<HTMLDivElement>(null)
  const [pinned, setPinned] = useState(place.turn === undefined)
  /** What the reader had seen when they left the end; null while they are there. */
  const [left, setLeft] = useState<string | null>(null)
  /** The row a link named, until it has been scrolled to. */
  const wanted = useRef<HistoryPlace | null>(null)
  const positioned = useRef(0)
  /** The place this page wrote itself: moving there would take the reader's scroll position. */
  const own = useRef<string | null>(null)
  const target = historyTarget(place)

  useEffect(() => {
    if (own.current !== null && own.current === target) return
    own.current = null
    wanted.current = place.turn === undefined ? null : place
    setPinned(place.turn === undefined)
    setLeft(null)
    void reader.open(place.turn ?? null)
    // The target names the turn, version, attempt and event.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reader, target])

  useEffect(() => {
    const streaming = new Set<VersionId>()
    return session.subscribeActivity((event) => {
      if (event === null) return
      if (event._tag === "Sidecar") {
        if ((event.stageId ?? "sidecar") !== stageId) return
        // Starting is published before the rollout is inserted. Read again on its first
        // steps, then let the live atom supply further updates until the attempt ends.
        if (event.status !== "running" || event.steps === undefined) streaming.delete(event.versionId)
        else if (streaming.has(event.versionId)) return
        else streaming.add(event.versionId)
      }
      if (event._tag === "Hello") streaming.clear()
      if (["Hello", "Slot", "Version", "State", "Reload", "Lcm", "Sidecar"].includes(event._tag)) reader.changed()
    })
  }, [session, reader, stageId])

  const { turn: attempt, pending } = useAttempt(session, place, view.turns)
  const inspected = useMemo(
    () =>
      attempt === null
        ? view.turns
        : view.turns.map((turn) => (attempt.slotId === turn.slotId ? { ...attempt, attempts: turn.attempts } : turn)),
    [view.turns, attempt]
  )
  const turns = useLive(inspected, stageId, agent?.position === "downstream" || agent?.position === "background")
  const through =
    chat.lcmShown === stageId && chat.lcmStage === stageId
      ? (chat.lcm?.cursorPosition ?? chat.lcm?.cursorDepth ?? -1)
      : -1
  const rows = useMemo(
    () =>
      historyRows(turns, {
        continuity: agent?.continuity ?? null,
        persistentFrom: agent?.persistentFrom?.slotId ?? null,
        through
      }),
    [turns, agent, through]
  )
  const activity = view.newer === null ? activityOf(rows) : "earlier"
  const names = useMemo(() => castView(chat.cast), [chat.cast])

  // eslint-disable-next-line react-hooks/incompatible-library -- mutable instance; memoization is disabled above
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => list.current,
    getItemKey: (index) => rows[index]!.key,
    estimateSize: (index) => (rows[index]!.kind === "event" ? 64 : 44),
    overscan: 6,
    paddingStart: 12,
    paddingEnd: 12,
    gap: 6,
    // Pages read above what's shown, and work arriving below it, leave it where it is.
    anchorTo: "end",
    followOnAppend: pinned,
    scrollEndThreshold: pinned ? END_PX : -1
  })
  const items = virtualizer.getVirtualItems()

  // A window just opened shows the place asked for, or its end.
  useLayoutEffect(() => {
    if (view.loading || view.opened === positioned.current || rows.length === 0) return
    const jump = wanted.current
    if (jump !== null && historyTarget(jump) !== target) return
    const at = jump === null ? -1 : historyJumpIndex(rows, jump, pending)
    if (at === null) return
    positioned.current = view.opened
    wanted.current = null
    if (at >= 0) virtualizer.scrollToIndex(at, { align: "start" })
    else if (jump !== null || view.newer === null) virtualizer.scrollToEnd()
  }, [view.opened, view.loading, view.newer, target, rows, pending, virtualizer])

  // Streaming grows the last row without adding one.
  useLayoutEffect(() => {
    if (pinned && rows.length > 0) virtualizer.scrollToEnd()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, pinned])

  const firstShown = items[0]?.index ?? 0
  const lastShown = items.at(-1)?.index ?? 0
  useEffect(() => {
    if (rows.length === 0 || view.paging !== null || view.loading || pending) return
    if (view.older !== null && firstShown < EDGE_ROWS) void reader.page("older")
    else if (view.newer !== null && lastShown >= rows.length - EDGE_ROWS) void reader.page("newer")
  }, [reader, rows.length, view.paging, view.loading, view.older, view.newer, firstShown, lastShown, pending])

  const scrolled = useRef(0)
  const onScroll = () => {
    const element = list.current
    if (element === null) return
    const up = element.scrollTop < scrolled.current
    scrolled.current = element.scrollTop
    // The base window can reach the end before the requested attempt arrives.
    if (wanted.current !== null) return
    const atEnd = view.newer === null && element.scrollHeight - element.scrollTop - element.clientHeight <= END_PX
    // Only going up leaves the end: work arriving moves the end away by itself.
    if (atEnd === pinned || (!atEnd && !up)) return
    setPinned(atEnd)
    setLeft(atEnd ? null : activity)
  }
  const toEnd = () => {
    wanted.current = null
    setLeft(null)
    setPinned(true)
    if (view.newer === null) return virtualizer.scrollToEnd()
    void reader.open(null)
  }
  /** Notes the place in the URL without moving the reader. */
  const note: Go = (change) => {
    wanted.current = null
    positioned.current = view.opened
    own.current = historyTarget({ ...place, ...change })
    go(change)
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {view.error !== null && (
        <div className="px-3 pt-3">
          <ErrorAlert
            error={view.error}
            actions={
              <Button hint="Reads the history again." onClick={() => void reader.open(place.turn ?? null)}>
                Try again
              </Button>
            }
          />
        </div>
      )}
      <div
        ref={list}
        data-agent-history-list=""
        tabIndex={0}
        role="region"
        aria-label={`${agent?.name ?? "Agent"} history`}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-y-auto px-3 outline-none [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset sm:px-4"
      >
        {view.loading && rows.length === 0 ? (
          <Loading label="Loading the history…" />
        ) : rows.length === 0 && view.error === null ? (
          <div className="py-4">
            <EmptyState title="No messages on this branch yet" />
          </div>
        ) : (
          <div role="list" className="relative mx-auto max-w-3xl" style={{ height: virtualizer.getTotalSize() }}>
            {items.map((item) => (
              <div
                key={item.key}
                role="listitem"
                data-index={item.index}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <Row
                  row={rows[item.index]!}
                  session={session}
                  place={place}
                  agentName={agent?.name ?? "This agent"}
                  speaker={(turn) => nameOf(names, turn.speakerEntityId)}
                  onPlace={note}
                />
              </div>
            ))}
          </div>
        )}
      </div>
      {!pinned && (view.newer !== null || rows.length > 0) && !view.loading && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            className="pointer-events-auto shadow-md"
            hint="Goes to the agent's latest work and follows it."
            onClick={toEnd}
          >
            <Icon name="down" size={14} />
            {left !== null && left !== activity ? "New activity" : "Latest"}
          </Button>
        </div>
      )}
    </div>
  )
}

function Row({
  row,
  session,
  place,
  agentName,
  speaker,
  onPlace
}: {
  row: HistoryRow
  session: ChatSession
  place: HistoryPlace
  agentName: string
  speaker: (turn: HistoryTurn) => string | null
  onPlace: Go
}) {
  switch (row.kind) {
    case "persistent":
      return (
        <Tooltip label="From here on, the agent's own work is kept and continued from one turn to the next.">
          <p data-persistent-from="" className="w-fit text-xs font-medium text-accent">
            Persistent from here
          </p>
        </Tooltip>
      )
    case "gap":
      return (
        <p data-history-gap="" className="pl-5 text-sm text-muted">
          {place.stageId === "" ? "No run is recorded for this reply." : `${agentName} has no run for this reply.`}
        </p>
      )
    case "turn":
      return (
        <TurnHeader
          turn={row.turn}
          replay={row.replay}
          session={session}
          place={place}
          speaker={speaker(row.turn)}
          onPlace={onPlace}
        />
      )
    case "event":
      return <EventRow turn={row.turn} event={row.event} session={session} place={place} onPlace={onPlace} />
  }
}

const attemptLabel = (attempt: HistoryAttempt, all: ReadonlyArray<HistoryAttempt>) => {
  const runs = all.filter((a) => a.versionId === attempt.versionId)
  const rerun = runs.length > 1 ? `, run ${runs.indexOf(attempt) + 1}` : ""
  return `Swipe ${attempt.swipe}${rerun} · ${attempt.selected ? "in use" : statusWords[attempt.status].toLowerCase()}`
}

const linkClass = "h-6! gap-1! px-1.5! text-xs!"

function TurnHeader({
  turn,
  replay,
  session,
  place,
  speaker,
  onPlace
}: {
  turn: ShownTurn
  replay: Replay | null
  session: ChatSession
  place: HistoryPlace
  speaker: string | null
  onPlace: Go
}) {
  const { open } = useOpenHistoryLink()
  const fork = place.fork ?? session.snapshot().forkId
  const storyParams = historyScope({ ...place, fork })
  storyParams.set("slot", turn.slotId)
  storyParams.set("version", turn.versionId)
  storyParams.set("timeline", "originals")
  const story = `/chats/${session.id}?${storyParams}`
  const run = turn.run
  const requestParams = historyScope({ ...place, fork })
  if (run?.requestStageId) requestParams.set("stageId", run.requestStageId)
  const request =
    run?.hasRequest !== true
      ? null
      : `/chats/${session.id}/context/${run.versionId}${requestParams.size ? `?${requestParams}` : ""}`
  const shown = turn.attempts.find((a) => a.rolloutId === run?.rolloutId && a.versionId === turn.versionId)
  const noSelectedRun = !turn.attempts.some((a) => a.selected)
  return (
    <div
      data-history-turn={turn.slotId}
      data-history-status={run?.status}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-2"
    >
      <h2 className="min-w-0 truncate text-sm font-semibold">
        {turn.position + 1}. {speaker ?? (turn.writer === "human" ? "You" : "Reply")}
      </h2>
      {run !== null && (
        <Tooltip
          label={
            run.continuity === "persistent"
              ? "This run continued from the agent's earlier turns."
              : run.continuity === "per_turn"
                ? "This run started fresh for the turn."
                : "How this agent's run ended."
          }
        >
          <span className="inline-flex items-center gap-1.5">
            {run.status === "running" && <Spinner className="size-3.5" />}
            <Badge tone={statusTone[run.status]}>{statusWords[run.status]}</Badge>
          </span>
        </Tooltip>
      )}
      {replay !== null && (
        <Tooltip label={replayWords[replay].hint}>
          <span className="inline-flex">
            <Badge>{replayWords[replay].label}</Badge>
          </span>
        </Tooltip>
      )}
      {turn.excluded && (
        <Tooltip label="This message is hidden from the model's context.">
          <span className="inline-flex">
            <Badge tone="warning">Hidden from context</Badge>
          </span>
        </Tooltip>
      )}
      {shown !== undefined && !shown.selected && (
        <Tooltip label="The story uses another attempt.">
          <span className="inline-flex">
            <Badge tone="warning">Not in use</Badge>
          </span>
        </Tooltip>
      )}
      {run?.model && <span className="min-w-0 truncate text-xs text-muted">{run.model}</span>}
      <div className="ml-auto flex flex-wrap items-center gap-1">
        {(turn.attempts.length > 1 || (noSelectedRun && turn.attempts.length > 0)) && (
          <div className="w-48">
            <Select
              ariaLabel={`Attempts at message ${turn.position + 1}`}
              className="h-7! text-xs!"
              items={[
                ...(noSelectedRun ? [{ value: "current", label: "Current swipe · no run" }] : []),
                ...turn.attempts.map((a) => ({
                  value: `${a.versionId}/${a.rolloutId}`,
                  label: attemptLabel(a, turn.attempts)
                }))
              ]}
              value={shown === undefined ? (noSelectedRun ? "current" : null) : `${shown.versionId}/${shown.rolloutId}`}
              placeholder="Choose an attempt"
              onValueChange={(value) => {
                const [version, attempt] = value === "current" ? [] : value.split("/")
                onPlace({ turn: turn.slotId, version, attempt, event: undefined })
              }}
            />
          </div>
        )}
        {request !== null && (
          <LinkButton
            href={request}
            onOpen={() => open(request)}
            variant="ghost"
            className={linkClass}
            hint="Opens the request this run sent."
          >
            <Icon name="search" size={11} />
            Request
          </LinkButton>
        )}
        <LinkButton
          href={story}
          onOpen={() => open(story)}
          variant="ghost"
          className={linkClass}
          hint="Opens this message in the chat."
        >
          <Icon name="chat" size={11} />
          Message
        </LinkButton>
      </div>
    </div>
  )
}

const jsonArgs = (args: string | null) => {
  if (args === null) return null
  try {
    return formatToolArgs(JSON.parse(args))
  } catch {
    return args
  }
}

function EventRow({
  turn,
  event,
  session,
  place,
  onPlace
}: {
  turn: ShownTurn
  event: ShownEvent
  session: ChatSession
  place: HistoryPlace
  onPlace: Go
}) {
  // The place is in the URL, so an opened event is open again after a reload or scrolling away.
  const open = matchesHistoryTurn(place, turn) && place.event === event.id
  const opaque = event.compaction?.opaque === true
  const canOpen = !opaque && (event.kind === "tool" || event.text.trim() !== "")
  // Saved text changes when a run ends or a message is edited: what's open is read again then.
  const version = `${turn.versionId}/${turn.run?.rolloutId ?? ""}/${event.status ?? ""}/${event.text.length}`
  const [detail, setDetail] = useState<{
    readonly key: string
    readonly value: HistoryEventDetail | null
    readonly error: AppError | null
  } | null>(null)
  const needed = open && event.live === undefined && (event.truncated || event.kind === "tool")
  const { fork, stageId, viewer } = place
  const { slotId, versionId } = turn
  const rolloutId = turn.run?.rolloutId
  useEffect(() => {
    if (!needed) return
    let live = true
    void session
      .call((client) =>
        client("ReadAgentHistoryEvent", {
          chatId: session.id,
          forkId: fork,
          ...(viewer ? { viewer } : {}),
          stageId,
          slotId,
          versionId,
          ...(rolloutId === undefined || turn.attempts.every((a) => a.rolloutId !== rolloutId) ? {} : { rolloutId }),
          eventId: event.id
        })
      )
      .then((result) => {
        if (live)
          setDetail({
            key: version,
            value: result.ok ? result.value : null,
            error: result.ok ? null : result.error
          })
      })
    return () => {
      live = false
    }
    // `version` stands for the turn and event as saved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needed, session, fork, viewer, stageId, slotId, versionId, rolloutId, event.id, version])
  const read = detail?.key === version ? detail : null
  const text = event.live?.text ?? read?.value?.text ?? event.text
  const args = event.live !== undefined ? event.live.args : jsonArgs(read?.value?.args ?? null)
  const story = event.kind === "story"
  const preview = (event.kind === "tool" ? cleanToolResultDisplay(event.text).text : event.text).trim()
  const toggle = () =>
    onPlace(
      open
        ? { event: undefined }
        : {
            turn: turn.slotId,
            event: event.id,
            // Another turn's attempt isn't this one's.
            ...(place.turn === turn.slotId ? {} : { version: undefined, attempt: undefined })
          }
    )
  return (
    <div
      data-history-event={event.id}
      data-history-kind={event.kind}
      className={`flex min-w-0 flex-col gap-1 rounded-md px-1 ${story ? "border-l-2 border-accent pl-3" : ""}`}
    >
      <Tooltip label={!canOpen ? "Nothing more is saved for this." : open ? "Hides the details." : "Shows it in full."}>
        <button
          type="button"
          aria-expanded={canOpen ? open : undefined}
          aria-disabled={canOpen ? undefined : true}
          onClick={() => canOpen && toggle()}
          className="flex w-full min-w-0 items-start gap-1.5 rounded-md px-1 py-0.5 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus aria-disabled:hover:bg-transparent"
        >
          <Icon name={eventIcon[event.kind]} size={14} className="mt-0.5 shrink-0 text-muted" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{event.title}</span>
              {event.compacted === true && <Badge size="sm">Compacted</Badge>}
              {event.status === "error" && (
                <Badge size="sm" tone="danger">
                  Failed
                </Badge>
              )}
              {event.status === "waiting" && (
                <Badge size="sm" tone="warning">
                  Waiting for you
                </Badge>
              )}
              {event.status === "running" && <Spinner className="size-3.5" />}
            </span>
            {opaque ? (
              <span className="text-muted">The provider keeps this text private, so it can’t be shown.</span>
            ) : (
              !open &&
              preview !== "" && (
                <span className="line-clamp-3 whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{preview}</span>
              )
            )}
          </span>
        </button>
      </Tooltip>
      {open && canOpen && (
        <div className="ml-5 flex min-w-0 flex-col gap-2 rounded-md border border-border bg-canvas px-2.5 py-2 text-sm">
          {needed && read === null && <Loading label="Loading the details…" />}
          <ErrorAlert error={read?.error ?? null} />
          {event.kind === "tool" ? (
            <>
              {args !== null && (
                <Labelled label="Call">
                  <pre className="font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{args}</pre>
                </Labelled>
              )}
              {text.trim() !== "" && (
                <Labelled label="Result">
                  <pre className="font-mono text-xs whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                    {cleanToolResultDisplay(text).text}
                  </pre>
                </Labelled>
              )}
            </>
          ) : (
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
          )}
        </div>
      )}
      {open && event.stageId !== undefined && (
        <OtherEnd session={session} place={place} turn={turn} stageId={event.stageId} />
      )}
    </div>
  )
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <p className="text-xs font-medium text-muted">{label}</p>
      {children}
    </div>
  )
}

/** The agent at a handoff's other end, at the same turn. */
function OtherEnd({
  session,
  place,
  turn,
  stageId
}: {
  session: ChatSession
  place: HistoryPlace
  turn: ShownTurn
  stageId: string
}) {
  const navigate = useNavigate()
  const href = agentHistoryHref(session.id, {
    fork: place.fork,
    viewer: place.viewer ?? null,
    stageId,
    turn: turn.slotId,
    version: turn.versionId
  })
  return (
    <LinkButton
      href={href}
      onOpen={() => void navigate({ href })}
      variant="ghost"
      className={`${linkClass} ml-5 self-start`}
      hint="Shows the other agent's history at this turn."
    >
      <Icon name="history" size={11} />
      Other agent
    </LinkButton>
  )
}

function Summaries({ session, stageId, fork }: { session: ChatSession; stageId: string; fork: HistoryPlace["fork"] }) {
  const view = useSyncExternalStore(session.subscribe, session.snapshot)
  const { open } = useOpenHistoryLink()
  const lcm = view.lcmShown === stageId && view.lcmStage === stageId ? view.lcm : null
  const [native, setNative] = useState<{
    readonly stageId: string
    readonly rows: ReadonlyArray<ProviderCompactionView>
    readonly error: AppError | null
  } | null>(null)
  const { lcmVersion, pathRevision } = view
  useEffect(() => {
    let live = true
    void session
      .call((client) => client("ListProviderCompactions", { chatId: session.id, forkId: fork, stageId }))
      .then((result) => {
        if (live) setNative({ stageId, rows: result.ok ? result.value : [], error: result.ok ? null : result.error })
      })
    return () => {
      live = false
    }
  }, [session, fork, stageId, lcmVersion, pathRevision])
  const own = native?.stageId === stageId ? native : null
  if (lcm === null && !view.loading && view.leafSlotId === null)
    return (
      <div className="p-4">
        <EmptyState title="No messages on this branch yet" />
      </div>
    )
  if (view.lcmStage === stageId && view.lcmError) return <ErrorAlert error={view.lcmError} />
  if (lcm === null || own === null)
    return (
      <div className="px-4">
        <Loading label="Loading the summaries…" />
      </div>
    )
  const forkId = fork ?? view.forkId
  const scope = { fork: forkId, stageId, viewer: view.lcmViewer }
  const requestParams = historyScope(scope)
  const compactions = own.rows.filter((c) => c.status !== "superseded")
  const through = lcm.cursorPosition ?? lcm.cursorDepth
  return (
    <div data-agent-summaries="" className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-3">
        <ErrorAlert error={own.error} />
        <HistoryBudget session={session} stageId={stageId} />

        <TurnWorkSummaries session={session} stageId={stageId} turns={lcm.turnCompactions} />
        {lcm.layer.length === 0 && compactions.length === 0 && !lcm.turnCompactions?.length && (
          <EmptyState title="Nothing is summarized yet">The agent reads its history in full.</EmptyState>
        )}
        {lcm.layer.map((summary) => {
          const history = agentHistoryHref(session.id, { ...scope, turn: summary.firstSlotId })
          const params = historyScope(scope)
          params.set("panel", "summaries")
          params.set("summary", summary.id)
          const details = `/chats/${session.id}?${params}`
          const request = `/chats/${session.id}/summaries/${summary.id}/request${requestParams.size ? `?${requestParams}` : ""}`
          return (
            <section
              key={summary.id}
              data-agent-summary={summary.id}
              aria-label={rangeText(summary.from, summary.to)}
              className="flex flex-col gap-1 border-t border-border pt-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold">{rangeText(summary.from, summary.to)}</h2>
                <Badge>Level {summary.level}</Badge>
                {summary.inherited && <Badge>Shared with chat</Badge>}
                <LinkButton
                  href={history}
                  onOpen={() => open(history)}
                  variant="ghost"
                  className={linkClass}
                  hint="Open the agent’s history at the start of this summary."
                >
                  Covered turns
                </LinkButton>
                {!summary.fresh && <Badge tone="warning">Out of date</Badge>}
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  {summary.origin === "generated" && (
                    <LinkButton
                      href={request}
                      onOpen={() => open(request)}
                      variant="ghost"
                      className={linkClass}
                      hint="Opens the request that wrote this summary."
                    >
                      <Icon name="search" size={11} />
                      Request
                    </LinkButton>
                  )}
                  <LinkButton
                    href={details}
                    onOpen={() => open(details)}
                    variant="ghost"
                    className={linkClass}
                    hint="Opens this summary in the chat's Summaries tab."
                  >
                    <Icon name="summary" size={11} />
                    Details
                  </LinkButton>
                </div>
              </div>
              <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {summary.content ?? "This summary has no text."}
              </p>
            </section>
          )
        })}
        {compactions.map((c) => (
          <section key={c.id} data-agent-compaction={c.id} className="flex flex-col gap-1 border-t border-border pt-2">
            <h2 className="text-sm font-semibold">
              Compacted by the provider · {c.slotCount} {c.slotCount === 1 ? "message" : "messages"}
            </h2>
            <p className="text-sm whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
              {c.contentText?.trim() || "The provider keeps this text private, so it can’t be shown."}
            </p>
          </section>
        ))}
        {lcm.jobs.map((job) => (
          <p key={job.id} className="text-sm text-muted">
            {jobText(job)}
          </p>
        ))}
        {(lcm.layer.length > 0 || compactions.length > 0) && (
          <p className="border-t border-border pt-2 text-sm text-muted">
            {lcm.layer.length > 0
              ? `Messages from ${through + 2} on are read in full.`
              : "Messages after the compacted ones are read in full."}
          </p>
        )}
      </div>
    </div>
  )
}
