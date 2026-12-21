import { OpenAgentHistory, TurnWorkSummaries } from "./AgentHistory.tsx"
import { isPendingChat, notStarted } from "./chatStarted.ts"
import { usePlaceParam } from "../../usePlaceParam.ts"
import { showToast } from "../../ui/Toast.tsx"
import { SlotOutlet } from "../../slots.tsx"
// The summaries in use on the path shown (DESIGN §8.1, ARCHITECTURE §16): by level and
// range, each with its state, its swipes (spec/LCM-SWIPES.md) and what can be done to it.
// Nothing here generates: asking for a new swipe is a request the planner finds with the next reply.
import { WorkflowTurnContext } from "./workflowTurn.tsx"
import { useContext, useSyncExternalStore, useEffect, useMemo, useRef, useState } from "react"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { LcmBackfill, LcmJob, LcmState, LcmSummary, RerunTarget } from "@dreamspan/shared/lcm.ts"
import { MAIN_STAGE } from "@dreamspan/shared/stageLcm.ts"
import type { ProviderCompactionView } from "@dreamspan/shared/thinkingPreservation.ts"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Menu, MenuItem } from "../../ui/Menu.tsx"
import { Alert, Disclosure } from "../../ui/Surface.tsx"
import { ToggleIconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { EnableLcmDialog, EstimateList, ResetSummariesDialog } from "./EnableLcmDialog.tsx"
import { boundaryText, countText, failureText, healthOf, moneyText, rangeText, sameAudience, sameWork } from "./lcm.ts"
import { SummarySwipes } from "./SummarySwipes.tsx"
import { ClampedText, HintBadge, LevelBadge, SummaryBadges, SummarySize } from "./summaryParts.tsx"
import type { ChatSession } from "./session.ts"
import type { PanelProps } from "./panels.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { useCoverageRail, useSummarySettingsView } from "./chatViewParams.ts"
import { useViewPrefs } from "../../ui/viewPrefs.ts"
import { audienceName, SummaryViewer } from "./SummaryViewer.tsx"
import { SummaryStageTabs, useSummaryStage } from "./SummaryStage.tsx"
import { summaryPanelSections, summaryPreviews } from "./presentation.tsx"
import { Problem, SummaryEditor } from "./SummaryEditor.tsx"
import { useSummaryReveal } from "./summaryReveal.ts"

/** The summaries one condenses, a level down. */
function Children({
  session,
  summary,
  onJump
}: {
  session: ChatSession
  summary: LcmSummary
  onJump: (slot: SlotId) => void
}) {
  const [rows, setRows] = useState<ReadonlyArray<LcmSummary> | null>(null)
  useEffect(() => {
    let live = true
    void session.coverage(summary.from - 1, summary.to - 1).then((coverage) => {
      if (live && coverage) setRows(coverage.summaries.filter((s) => summary.children.includes(s.id)))
    })
    return () => {
      live = false
    }
  }, [session, summary])
  if (rows === null) return <p className="text-sm text-muted">Loading…</p>
  return (
    <ul
      aria-label={`Summaries condensed into level ${summary.level}`}
      className="flex flex-col gap-1 border-l-2 border-border pl-3"
    >
      {rows.map((child) => (
        <li key={child.id} className="flex flex-wrap items-center gap-2 text-sm">
          <LevelBadge level={child.level} />
          <Tooltip label="Shows its first message in the chat.">
            <button
              type="button"
              className="rounded-sm text-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
              onClick={() => onJump(child.firstSlotId)}
            >
              {rangeText(child.from, child.to)}
            </button>
          </Tooltip>
          <SummaryBadges summary={child} />
        </li>
      ))}
    </ul>
  )
}

type Mode = "view" | "edit" | "children"

function SummaryRow({
  session,
  summary,
  focused,
  blockedByManual = false,
  onJump
}: {
  session: ChatSession
  summary: LcmSummary
  focused: boolean
  blockedByManual?: boolean
  onJump: (slot: SlotId) => void
}) {
  // Kept per summary, whichever of its swipes it shows.
  const [mode, setMode] = usePlaceParam<Mode>(
    `summaryMode:${summary.groupId}${session.snapshot().lcmShown && `:${session.snapshot().lcmShown}`}`,
    "view",
    ["view", "edit", "children"]
  )
  const [error, setError] = useState<AppError | null>(null)
  const [loaded, setLoaded] = useState<string | null>(null)
  // Where the editor puts its Save and Revert: in the header, while editing.
  const [controls, setControls] = useState<HTMLSpanElement | null>(null)
  const ref = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: "nearest" })
  }, [focused])
  // Shown from the chat ("Show in the Summaries tab"): scrolled to and flashed.
  useSummaryReveal(session, summary.id, ref)
  // Coverage rows come without text: read it when a row is shown.
  const content = summary.content ?? loaded
  useEffect(() => {
    if (summary.content !== null) return
    let live = true
    void session
      .call((client) => client("GetSummary", { ...session.lcmTarget(), summaryId: summary.id }))
      .then((result) => {
        if (live && result.ok) setLoaded(result.value.content)
      })
    return () => {
      live = false
    }
  }, [session, summary.id, summary.content])
  const health = healthOf(summary)
  const range = rangeText(summary.from, summary.to)
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const owner = audienceName(summary, cast)
  const failed = health === "failed"
  const retryBlocked = blockedByManual
  return (
    <li
      ref={ref}
      data-summary={summary.id}
      data-level={summary.level}
      data-health={health}
      className={`@container/summary flex flex-col gap-2 rounded-md border bg-surface px-3 py-2 ${
        focused ? "border-accent ring-2 ring-accent/40" : failed ? "border-danger/40" : "border-border"
      }`}
    >
      <div className="flex items-start gap-1 @max-[36rem]/summary:flex-wrap">
        <div className="my-1 flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <LevelBadge level={summary.level} />
          <Tooltip label="Shows its first message in the chat.">
            <button
              type="button"
              className="rounded-sm font-medium text-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
              aria-label={`${range}: show the first message`}
              onClick={() => onJump(summary.firstSlotId)}
            >
              {range}
            </button>
          </Tooltip>
          {!failed && <SummarySize summary={summary} />}
          <SummaryBadges summary={summary} />
          {owner !== null && (
            <HintBadge
              hint={`Written for ${owner} alone, from what ${owner} knew: only ${owner}'s replies read it. The others read the shared summaries of these messages.`}
            >
              {owner}'s own
            </HintBadge>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center @max-[36rem]/summary:w-full @max-[36rem]/summary:justify-end">
          {failed ? (
            <RetryButton
              session={session}
              target={{ _tag: "Summary", summaryId: summary.id }}
              range={range}
              writing={summary.writing}
              blocked={retryBlocked}
              onError={setError}
            />
          ) : (
            <>
              <SummarySwipes session={session} summary={summary} blocked={retryBlocked} onError={setError} />
              {/* The editor's Save and Revert, before the pencil so it stays put (as a note's header). */}
              {mode === "edit" && (
                // The header's buttons sit flush: the cluster's own gap would make its spacing uneven.
                <span ref={setControls} className="inline-flex h-8 items-center [&>[role=group]]:gap-0" />
              )}
              <ToggleIconButton
                quiet
                icon="edit"
                label={`Edit the summary of ${range.toLowerCase()}`}
                hint={
                  mode === "edit"
                    ? "Closes the editor. Unsaved text stays as a draft for when you edit it again."
                    : "Edit the text"
                }
                pressed={mode === "edit"}
                onClick={() => setMode(mode === "edit" ? "view" : "edit")}
              />
            </>
          )}
          <SlotOutlet slot={summaryPreviews} props={{ summary, session }} />
          {!failed && summary.level > 1 && (
            <Menu
              label={`Actions for the summary of ${range.toLowerCase()}`}
              trigger={
                <Button
                  variant="ghost"
                  className="size-8! shrink-0 px-0!"
                  aria-label={`Actions for the summary of ${range.toLowerCase()}`}
                  disabled={mode === "edit"}
                  focusableWhenDisabled
                  hint={
                    mode === "edit"
                      ? "Finish editing this summary to use its other actions."
                      : "The summaries this one condenses."
                  }
                >
                  <Icon name="more" />
                </Button>
              }
            >
              <MenuItem
                icon="layers"
                description="The summaries a level down that this one condenses."
                onClick={() => setMode(mode === "children" ? "view" : "children")}
              >
                {mode === "children" ? "Hide its parts" : `Condensed from ${summary.children.length}`}
              </MenuItem>
            </Menu>
          )}
        </div>
      </div>
      {summary.error && failed && <p className="text-sm text-danger">{failureText(summary.error)}</p>}
      {blockedByManual && (
        <p className="text-xs text-muted">
          Your own summary over these messages is used instead, so this one isn&apos;t sent.
        </p>
      )}
      {mode === "edit" ? (
        <SummaryEditor
          key={session.snapshot().forkId}
          session={session}
          summary={{ ...summary, content }}
          controls={controls}
          onDone={() => setMode("view")}
        />
      ) : (
        content !== null && content !== "" && <ClampedText text={content} />
      )}
      {mode === "children" && <Children session={session} summary={summary} onJump={onJump} />}
      <Problem error={error} />
    </li>
  )
}

/**
 * Retry on a failed summary or a job that gave up: written again now, through the same path as
 * a summary's › (owner, 2026-11-30: an explicit click never waits for a reply). While the retry
 * is queued or written it stays pressed and disabled, its hover saying which; a click then adds
 * nothing. Its text never changes, so nothing beside it moves.
 */
function RetryButton({
  session,
  target,
  range,
  writing,
  blocked = false,
  onError
}: {
  session: ChatSession
  target: RerunTarget
  range: string
  writing: "pending" | "processing" | undefined
  /** Your own summary over these messages is used instead: trying again would change nothing. */
  blocked?: boolean
  onError: (error: AppError | null) => void
}) {
  // Until the read after the click shows the retry on its way, a second click adds nothing.
  const [starting, setStarting] = useState(false)
  const busy = writing ?? (starting ? "processing" : undefined)
  const retry = async () => {
    const leafSlotId = session.snapshot().leafSlotId
    if (busy || blocked || !leafSlotId) return
    setStarting(true)
    const result = await session.call((client) =>
      client("RetrySummary", { ...session.lcmTarget(), chatId: session.id, leafSlotId, target })
    )
    setStarting(false)
    onError(result.ok ? null : result.error)
  }
  return (
    <Tooltip
      label={
        blocked
          ? "Your own summary of these messages is used instead, so trying again changes nothing. Generate another swipe of that one to replace it."
          : busy === "pending"
            ? "Its retry is queued to be written. It shows here when it's done."
            : busy === "processing"
              ? "Its retry is being written. It shows here when it's done."
              : "Tries it again now."
      }
    >
      <Button
        variant="ghost"
        className="h-8 shrink-0 px-2"
        aria-pressed={busy !== undefined}
        disabled={blocked || busy !== undefined}
        focusableWhenDisabled
        aria-label={
          busy === "pending"
            ? `Retry of ${range.toLowerCase()} queued`
            : busy === "processing"
              ? `Retry of ${range.toLowerCase()} being written`
              : `Retry ${range.toLowerCase()}`
        }
        onClick={() => void retry()}
      >
        Retry
      </Button>
    </Tooltip>
  )
}

function JobRow({ session, job, onJump }: { session: ChatSession; job: LcmJob; onJump: (slot: SlotId) => void }) {
  const [error, setError] = useState<AppError | null>(null)
  const range = rangeText(job.from, job.to)
  const status =
    job.status === "failed"
      ? {
          label: "Failed",
          tone: "danger" as const,
          hint: "Given up on after its retries. Its messages are sent as they are while they fit."
        }
      : job.status === "processing"
        ? { label: "Writing", tone: "accent" as const, hint: "Being written now." }
        : { label: "Queued", tone: "accent" as const, hint: "Waiting its turn: written after the ones before it." }
  return (
    <li
      data-job={job.id}
      data-status={job.status}
      className={`flex flex-col gap-1 rounded-md border bg-surface px-3 py-2 ${job.status === "failed" ? "border-danger/40" : "border-border"}`}
    >
      <div className="flex items-start gap-1">
        <div className="my-1 flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <LevelBadge level={job.level} />
          <Tooltip label="Shows its first message in the chat.">
            <button
              type="button"
              className="rounded-sm text-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
              aria-label={`${range}: show the first message`}
              onClick={() => onJump(job.firstSlotId)}
            >
              {range}
            </button>
          </Tooltip>
          <HintBadge tone={status.tone} hint={status.hint}>
            {status.label}
          </HintBadge>
        </div>
        {job.status === "failed" && (
          <RetryButton
            session={session}
            target={{ _tag: "Job", jobId: job.id }}
            range={range}
            writing={job.writing}
            onError={setError}
          />
        )}
      </div>
      {job.error && <p className="text-sm break-words text-danger">{failureText(job.error)}</p>}
      <Problem error={error} />
    </li>
  )
}

const backfillStates: Record<LcmBackfill["state"], { label: string; hint: string }> = {
  waiting: { label: "Not started", hint: "Starts with your next reply, or now with Summarize now." },
  running: { label: "In progress", hint: "The older messages are being summarized." },
  paused: { label: "Paused", hint: "You paused it. Nothing more starts until you continue." },
  capped: {
    label: "At the spending limit",
    hint: "The next request could pass the limit, so nothing more starts until you continue."
  },
  done: { label: "Done", hint: "Every older message is summarized." }
}

/**
 * The backfill of a chat that summaries were enabled on (spec/LCM.md §2.11): what is left and
 * what it costs, what has been spent against the limit, and the buttons. Summarize now is the
 * one click here that starts work.
 */
function Backfill({ session, lcm }: { session: ChatSession; lcm: LcmState }) {
  const [backfill, setBackfill] = useState<LcmBackfill | null>(null)
  const [error, setError] = useState<AppError | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  // Read again whenever the summaries were read: a job started, finished or was queued, or the backfill ended.
  useEffect(() => {
    let live = true
    let read = 0
    const load = () => {
      const mine = ++read
      void session
        .call((client) =>
          client("GetLcmBackfill", {
            ...session.lcmTarget(),
            chatId: session.id,
            leafSlotId: lcm.leafSlotId
          })
        )
        .then((result) => {
          if (!live || mine < read) return
          if (result.ok) setBackfill(result.value)
          else setError(result.error)
        })
    }
    load()
    const off = session.onLcmRead(load)
    return () => {
      live = false
      off()
    }
  }, [session, lcm.leafSlotId])
  const act = async (action: "pause" | "continue" | "summarizeNow") => {
    setPending(action)
    const result = await session.call((client) =>
      client("SetLcmBackfill", {
        ...session.lcmTarget(),
        chatId: session.id,
        leafSlotId: lcm.leafSlotId,
        action,
        ...(action === "continue" && backfill ? { approved: backfill.remaining } : {})
      })
    )
    setPending(null)
    if (result.ok) {
      setBackfill(result.value)
      setError(null)
    } else {
      setError(result.error)
      if (result.error.tag === "LcmEstimateChanged") {
        const updated = await session.call((client) =>
          client("GetLcmBackfill", {
            ...session.lcmTarget(),
            chatId: session.id,
            leafSlotId: lcm.leafSlotId
          })
        )
        if (updated.ok) setBackfill(updated.value)
      }
    }
  }
  if (backfill === null || backfill.state === "done") return <Problem error={error} />
  const jobs = backfill.remaining.l1Jobs + backfill.remaining.condensations
  const state = backfillStates[backfill.state]
  const money = (amount: number | null) =>
    amount !== null && backfill.currency ? ` (${moneyText(amount, backfill.currency)})` : ""
  return (
    <section
      aria-label="Catching up"
      data-testid="backfill"
      data-state={backfill.state}
      className="flex flex-col gap-2 rounded-md border border-border bg-surface px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1 text-sm">
        <Tooltip label="Summarizing the messages the chat had when summaries were turned on.">
          <span
            tabIndex={0}
            className="rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            Catching up
          </span>
        </Tooltip>
        <HintBadge tone={backfill.state === "capped" ? "warning" : "accent"} hint={state.hint}>
          {state.label}
        </HintBadge>
        {jobs > 0 && <span className="text-xs text-muted">{backfill.remaining.messages} messages left</span>}
      </div>
      <Tooltip
        label={`Spending stops at ${countText(backfill.capTokens)} tokens${money(backfill.capCost)}, 150% of the estimate, until you continue. A request still running counts as its share of the estimate.`}
      >
        <p
          tabIndex={0}
          className="self-start rounded-sm text-xs text-muted outline-none focus-visible:ring-2 focus-visible:ring-focus"
          data-testid="backfill-spent"
        >
          Spent {countText(backfill.spentTokens)} of {countText(backfill.capTokens)} tokens{money(backfill.spentCost)}
        </p>
      </Tooltip>
      {backfill.state === "capped" && (
        <Alert tone="warning">
          Paused at the spending limit. Continue allows up to 150% of the estimate for what is left.
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant={backfill.state === "paused" || backfill.state === "capped" ? "primary" : "ghost"}
          disabled={backfill.state !== "paused" && backfill.state !== "capped"}
          focusableWhenDisabled
          pending={pending === "continue"}
          hint={
            backfill.state === "paused" || backfill.state === "capped"
              ? "Continues summarizing the remaining messages."
              : "Catching up is not paused."
          }
          onClick={() => void act("continue")}
        >
          Continue
        </Button>
        <Button
          variant={backfill.state === "waiting" || backfill.state === "running" ? "primary" : "ghost"}
          disabled={backfill.state !== "waiting" && backfill.state !== "running"}
          focusableWhenDisabled
          pending={pending === "summarizeNow"}
          hint={
            backfill.state === "waiting" || backfill.state === "running"
              ? "Summarizes the remaining messages now."
              : "Continue catching up before summarizing now."
          }
          onClick={() => void act("summarizeNow")}
        >
          Summarize now
        </Button>
        <Button
          disabled={backfill.state !== "running"}
          focusableWhenDisabled
          pending={pending === "pause"}
          hint={
            backfill.state === "running"
              ? "Pauses catching up after the current summary."
              : "Catching up is not running."
          }
          onClick={() => void act("pause")}
        >
          Pause
        </Button>
      </div>
      {jobs > 0 && (
        <Disclosure title="Estimate for what is left">
          <EstimateList estimate={backfill.remaining} title="What is left" cast={session.snapshot().cast} />
        </Disclosure>
      )}
      <Problem error={error} />
    </section>
  )
}

/** Each view keeps its own scroll position and any in-progress edits while switching. */
export function SummariesTab({ session, view, focus, onJump, onEnable }: PanelProps) {
  const sections = useSyncExternalStore(summaryPanelSections.subscribe, summaryPanelSections.snapshot)
  const hasSettings = sections.entries.some((entry) => entry.id === "summaries.settings")
  const [open, setOpen] = useSummarySettingsView(session.id)
  const settings = hasSettings && open
  const [visited, setVisited] = useState(settings)
  if (settings && !visited) setVisited(true)
  const { hasWorkflowHistory } = useContext(WorkflowTurnContext)
  return (
    <>
      <SummaryStageTabs session={session} />
      {hasWorkflowHistory && (
        <div className="shrink-0 px-3 pt-1">
          <OpenAgentHistory session={session} stageId={view.lcmStage} />
        </div>
      )}
      {hasSettings && (
        <div className="shrink-0 px-4 pt-3 pb-2">
          <Segmented
            label="Summary view"
            className="w-full max-w-controls [&>button]:flex-1 [&>button]:justify-center"
            inlineDescription={false}
            value={settings ? "settings" : "list"}
            onValueChange={(value) => setOpen(value === "settings")}
            options={[
              {
                value: "list",
                label: (
                  <>
                    <Icon name="summary" size={16} />
                    Summaries
                  </>
                ),
                description: "Read and edit the summaries on this branch."
              },
              {
                value: "settings",
                label: (
                  <>
                    <Icon name="sliders" size={16} />
                    Settings
                  </>
                ),
                description: "Choose how and when summaries are written."
              }
            ]}
          />
        </div>
      )}
      <div hidden={settings} className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-4">
        <div className="flex flex-col gap-4">
          {view.lcmShown === view.lcmStage && view.lcmError ? (
            <Alert
              tone="danger"
              actions={
                <Button hint="Reads this agent's summaries again." onClick={() => void session.rereadLcm()}>
                  Try again
                </Button>
              }
            >
              {view.lcmError.message}
            </Alert>
          ) : view.lcm === null || view.lcmShown !== view.lcmStage ? (
            <Loading label="Loading the summaries…" />
          ) : (
            <SummaryPanel
              key={JSON.stringify([view.forkId, view.cast?.workflowBinding?.ref, view.lcmShown])}
              session={session}
              lcm={view.lcm}
              focus={focus}
              onJump={onJump}
              onEnable={onEnable}
            />
          )}
          <SlotOutlet slot={summaryPanelSections} except={["summaries.settings"]} props={{ session }} />
        </div>
      </div>
      {visited && hasSettings && (
        <div hidden={!settings} className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-4">
          <SlotOutlet slot={summaryPanelSections} only="summaries.settings" props={{ session }} />
        </div>
      )}
    </>
  )
}

/** The side panel's Summaries tab: the summaries on this branch, opened from the divider, the rail or the header. */
export function SummaryPanel({
  session,
  lcm,
  focus,
  onJump,
  onEnable
}: {
  session: ChatSession
  lcm: LcmState
  /** A summary to show even when it isn't in use (a click on the rail). */
  focus: string | null
  onJump: (slot: SlotId) => void
  /** Turns summaries on for the chat, asking first what it costs. */
  onEnable: () => void
}) {
  const viewer = useViewPrefs()
  const [rail, setRail] = useCoverageRail()
  const [resetting, setResetting] = useState(false)
  const inUse = useMemo(() => new Set<string>(lcm.layer.map((s) => s.id)), [lcm.layer])
  const {
    lcmVersion: version,
    leafSlotId,
    forkId,
    lcmShown: stageId
  } = useSyncExternalStore(session.subscribe, session.snapshot)
  const { agents } = useSummaryStage(session)
  const agent = stageId === MAIN_STAGE ? undefined : (agents.find((a) => a.id === stageId)?.name ?? "This agent")
  const [enabling, setEnabling] = useState(false)
  // Never show a previous branch's compactions while the current request loads.
  const source = useMemo(
    () => ({ session, version, forkId, leafSlotId, stageId }),
    [session, version, forkId, leafSlotId, stageId]
  )
  const [loaded, setLoaded] = useState<{ source: typeof source; rows: ReadonlyArray<ProviderCompactionView> } | null>(
    null
  )
  const compactions = loaded?.source === source ? loaded.rows : []
  const [convertingId, setConvertingId] = useState<string | null>(null)
  const [confirmConvertId, setConfirmConvertId] = useState<string | null>(null)
  const [compactionError, setCompactionError] = useState<AppError | null>(null)
  useEffect(() => {
    let live = true
    void source.session
      .call((client) =>
        client("ListProviderCompactions", {
          chatId: source.session.id,
          forkId: source.forkId,
          leafSlotId: source.leafSlotId,
          stageId: source.stageId
        })
      )
      .then((res) => {
        if (!live) return
        setLoaded({ source, rows: res.ok ? res.value.filter((c) => c.status === "active") : [] })
      })
    return () => {
      live = false
    }
  }, [source])
  const convertCompaction = async (compactionId: string) => {
    setConvertingId(compactionId)
    setCompactionError(null)
    const result = await session.call((client) =>
      client("ConvertProviderCompaction", { chatId: session.id, forkId, leafSlotId, stageId, compactionId })
    )
    setConvertingId(null)
    setConfirmConvertId(null)
    if (!result.ok) {
      setCompactionError(result.error)
      return
    }
    setLoaded((prev) =>
      prev?.source === source ? { source, rows: prev.rows.filter((c) => c.id !== compactionId) } : prev
    )
    showToast({
      title: "Converted to editable summary",
      description: "The provider signature was stripped and a normal LCM summary was created."
    })
  }
  const [fetched, setFetched] = useState<LcmSummary | null>(null)
  const known = focus === null ? undefined : lcm.failed.find((s) => s.id === focus)
  const wanted = focus !== null && !inUse.has(focus) && known === undefined ? focus : null
  useEffect(() => {
    if (wanted === null) return
    let live = true
    void session
      .call((client) => client("GetSummary", { ...session.lcmTarget(), summaryId: wanted as LcmSummary["id"] }))
      .then(async (result) => {
        if (!live) return
        if (!result.ok) {
          showToast({ title: "This summary is no longer available on this branch." })
          return
        }
        const s = result.value
        const coverage = await session.coverage(s.from - 1, s.to - 1, true)
        if (!live) return
        const row = coverage?.summaries.find((row) => row.id === s.id)
        if (row) setFetched({ ...row, content: s.content })
      })
    return () => {
      live = false
    }
  }, [session, wanted, version])
  // Under the user's own summary of a wider range, a request changes nothing the model reads.
  // One over the same range (a failed redo of it) is offered beside it in Revisions, so it stays.
  const blockedByManual = (s: LcmSummary) =>
    lcm.layer.some(
      (parent) =>
        parent.id !== s.id &&
        parent.origin !== "generated" &&
        sameAudience(parent, s) &&
        parent.from <= s.from &&
        parent.to >= s.to &&
        (parent.level > s.level || parent.from !== s.from || parent.to !== s.to)
    )
  const extra = wanted !== null && fetched?.id === wanted ? fetched : null
  const unfinished = lcm.jobs.filter((job) => job.status !== "failed" || !lcm.failed.some((s) => sameWork(s, job)))
  const heading = (label: string, hint: string) => (
    <Tooltip label={hint}>
      <h3
        tabIndex={0}
        className="self-start rounded-sm text-xs font-medium tracking-wide text-muted uppercase outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {label}
      </h3>
    </Tooltip>
  )
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Tooltip label="What the model reads in place of the older messages. New ones are written with your next reply, or at once with Summarize now.">
          <p
            tabIndex={0}
            className="self-start rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-focus"
            data-testid="summary-panel-heading"
          >
            {boundaryText(lcm)}
          </p>
        </Tooltip>
        {lcm.enabled ? (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <Tooltip label="See which summary covers each message, as bars beside the messages. Click one to open its summary. Chats you open next start the same way.">
              <span className="inline-flex">
                <Switch checked={rail} onCheckedChange={setRail}>
                  Coverage rail
                </Switch>
              </span>
            </Tooltip>
            <Button
              hint={`Delete ${agent ? `${agent}'s` : "this chat's"} summaries and write them again from the start.`}
              onClick={() => setResetting(true)}
            >
              Reset summaries
            </Button>
          </div>
        ) : (
          <Alert
            tone="warning"
            actions={
              <Tooltip
                label={notStarted(session.snapshot().chat) ?? "Asks how to start and shows what it costs first."}
              >
                <Button
                  variant="primary"
                  onClick={agent ? () => setEnabling(true) : onEnable}
                  disabled={isPendingChat(session.snapshot().chat)}
                  focusableWhenDisabled
                >
                  Enable summaries
                </Button>
              </Tooltip>
            }
          >
            Summaries are off for {agent ?? "this chat"}.
          </Alert>
        )}
        {viewer.error && <Problem error={viewer.error} />}
        {lcm.enabled && <SummaryViewer session={session} />}
        {resetting && (
          <ResetSummariesDialog session={session} stageId={stageId} agent={agent} onOpenChange={setResetting} />
        )}
        {enabling && (
          <EnableLcmDialog
            session={session}
            stageId={stageId}
            agent={agent}
            workflow={session.snapshot().cast?.workflowBinding?.ref}
            onOpenChange={setEnabling}
          />
        )}
      </div>
      {lcm.enabled && <Backfill session={session} lcm={lcm} />}
      {unfinished.length > 0 && (
        <section className="flex flex-col gap-2">
          {heading("Being written", "Summaries queued or being written now.")}
          <ul aria-label="Work in progress" className="flex flex-col gap-2">
            {unfinished.map((job) => (
              <JobRow key={job.id} session={session} job={job} onJump={onJump} />
            ))}
          </ul>
        </section>
      )}
      {lcm.failed.length > 0 && (
        <section className="flex flex-col gap-2">
          {heading("Failed", "Summaries that couldn't be written. Their messages are sent as they are while they fit.")}
          <ul aria-label="Failed summaries" className="flex flex-col gap-2">
            {lcm.failed.map((summary) => (
              <SummaryRow
                key={`${session.snapshot().forkId}:${summary.groupId}`}
                session={session}
                summary={summary}
                focused={summary.id === focus}
                blockedByManual={blockedByManual(summary)}
                onJump={onJump}
              />
            ))}
          </ul>
        </section>
      )}
      <TurnWorkSummaries session={session} stageId={stageId} turns={lcm.turnCompactions} />
      {(lcm.runSummaries?.length ?? 0) > 0 && (
        <section aria-label="Run summaries" className="flex flex-col gap-2">
          {heading(
            "Earlier steps",
            "Summaries made during a long run. Original calls and results remain in the request inspector; Changes and Undo still use their saved records."
          )}
          {lcm.runSummaries!.map((summary, n) => (
            <Disclosure
              key={summary.id}
              title={`Summary of earlier steps ${n + 1}`}
              hint="Opens these summary notes. Original steps remain available in the request inspector."
            >
              <p className="text-xs text-muted">
                {summary.model ? `Written with ${summary.model}` : "Model not recorded"}
              </p>
              <p className="whitespace-pre-wrap break-words text-sm">{summary.content}</p>
            </Disclosure>
          ))}
        </section>
      )}
      {compactions.length > 0 && (
        <section aria-label="Provider compactions" className="flex flex-col gap-2">
          {heading(
            "Provider compactions",
            `Signed or encrypted compactions written by the provider's native compaction API${agent ? ` for ${agent}` : ""}. Originals remain intact beneath them.`
          )}
          <ul className="flex flex-col gap-2">
            {compactions.map((comp) => {
              const isAnthropic = comp.format === "anthropic_compaction"
              return (
                <li
                  key={comp.id}
                  className="flex flex-col gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <HintBadge
                      hint={
                        isAnthropic
                          ? "Signed by Anthropic's compaction API so kept recent turns preserve thinking."
                          : "Opaque encrypted compaction item from OpenAI Responses."
                      }
                    >
                      {isAnthropic ? "Provider compaction (signed)" : "OpenAI encrypted compaction (opaque)"}
                    </HintBadge>
                    <button
                      type="button"
                      className="rounded-sm text-xs font-medium text-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
                      onClick={() => onJump(comp.firstSlotId)}
                    >
                      {comp.slotCount} {comp.slotCount === 1 ? "message" : "messages"} · jump to originals
                    </button>
                    {comp.tokenCount !== null && (
                      <span className="text-xs text-muted">~{comp.tokenCount.toLocaleString()} tokens</span>
                    )}
                  </div>
                  {isAnthropic && comp.contentText ? (
                    <>
                      <p className="whitespace-pre-wrap break-words text-sm text-text">{comp.contentText}</p>
                      <div className="flex flex-wrap items-center gap-2">
                        {confirmConvertId === comp.id ? (
                          <div className="flex flex-col gap-1.5 rounded-md border border-warning/40 bg-warning/5 p-2 text-xs text-warning">
                            <span>
                              Converting strips Anthropic’s cryptographic signature and creates a normal editable LCM
                              summary. On prefix-locked models, kept turns’ signed thinking before the next reply will
                              reset.
                            </span>
                            <div className="flex items-center gap-2">
                              <Button
                                variant="primary"
                                className="h-7 px-2 text-xs"
                                pending={convertingId === comp.id}
                                onClick={() => void convertCompaction(comp.id)}
                              >
                                Confirm convert
                              </Button>
                              <Button
                                variant="ghost"
                                className="h-7 px-2 text-xs"
                                disabled={convertingId === comp.id}
                                onClick={() => setConfirmConvertId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <Button
                            variant="ghost"
                            className="h-7 px-2 text-xs"
                            hint="Strips the provider signature and converts this into a normal editable LCM summary."
                            onClick={() => setConfirmConvertId(comp.id)}
                          >
                            Convert to editable summary
                          </Button>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="text-xs text-muted">
                      Encrypted reasoning state ({comp.slotCount} covered messages). Click “jump to originals” above to
                      inspect raw messages underneath.
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
          {compactionError && <Problem error={compactionError} />}
        </section>
      )}
      {lcm.layer.length > 0 ? (
        <section className="flex flex-col gap-2">
          {heading(
            "Sent to the model",
            "The summaries the model reads, oldest first, each in place of the messages it covers."
          )}
          <ul aria-label="Summaries in use" className="flex flex-col gap-2">
            {lcm.layer.map((summary) => (
              <SummaryRow
                key={`${session.snapshot().forkId}:${summary.groupId}`}
                session={session}
                summary={summary}
                focused={summary.id === focus}
                blockedByManual={blockedByManual(summary)}
                onJump={onJump}
              />
            ))}
          </ul>
        </section>
      ) : (
        !lcm.turnCompactions?.length &&
        !lcm.runSummaries?.length && (
          <p className="text-sm text-muted">
            Nothing is summarized yet. Summaries appear as the chat outgrows what the model is sent.
          </p>
        )
      )}
      {extra !== null && (
        <section aria-label="Not in use" className="flex flex-col gap-2">
          {heading(
            "Not sent itself",
            "A summary condensed into a higher level: the model reads the higher one instead."
          )}
          <ul className="flex flex-col">
            <SummaryRow
              session={session}
              summary={extra}
              focused
              blockedByManual={blockedByManual(extra)}
              onJump={onJump}
            />
          </ul>
        </section>
      )}
    </div>
  )
}
