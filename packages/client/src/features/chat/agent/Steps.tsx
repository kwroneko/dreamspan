// An agent reply's steps (spec/AGENTIC.md §5.1; DESIGN §7.4): inline in the version, above its
// reasoning and text. While the reply is written, "Working…" with every step as it comes, open
// by default; folded once the reply is done, as "3 steps · 14 s". Folding or opening it during a
// run becomes the user's choice for every reply after (`steps` in the display preferences), as
// reasoning's does. A finished reply's steps are read from its transcript when first opened. The
// header badge (`StepsBadge`) opens the same element. A call waiting for the user keeps the element
// open, and the badge says so; what a step offers under its row is registered (`stepActions`).
import { useAtom, useAtomValue } from "@effect/atom-react"
import { WorkflowTurnContext } from "../workflowTurn.tsx"
import { Button } from "../../../ui/Button.tsx"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { PathEntry, Version, VersionBlock } from "@dreamspan/shared/chat.ts"
import type { ReasoningDisplay } from "@dreamspan/shared/chatApi.ts"
import { cleanToolResultDisplay, formatToolArgs } from "./toolDisplay.ts"
import { Link } from "@tanstack/react-router"
import { useEffect, useId, useState, useContext } from "react"
import { Icon, type IconName } from "../../../ui/Icon.tsx"
import { Spinner } from "../../../ui/Spinner.tsx"
import { showToast } from "../../../ui/Toast.tsx"
import { Tooltip } from "../../../ui/Tooltip.tsx"
import { useViewPrefs } from "../../../ui/viewPrefs.ts"
import { useAutoOpen } from "../autoOpen.ts"
import { executedStages, liveBlocks, liveSidecar, liveSteps, liveWaitingFor, type ChatSession } from "../session.ts"
import {
  excerpt,
  isOpen,
  postedSteps,
  statusText,
  stepsAutoOpen,
  stepsChoice,
  stepsText,
  stepsView,
  storedStepReads,
  subagentsWaitText
} from "./steps.ts"
import { useStepActions, waitsForUser } from "./stepActions.ts"

const effectIcon: Record<Extract<RolloutStep, { kind: "tool" }>["effect"], IconName> = {
  read: "search",
  chat_state: "edit",
  external: "external"
}

const cleanStepResult = (raw: string) => cleanToolResultDisplay(raw).text

interface Stored {
  readonly id: string
  readonly versionId: string
  readonly steps: ReadonlyArray<RolloutStep> | null
  readonly error: string | null
}

/** Finished replies' steps by version, read once a page: a finished run's transcript doesn't change. */
const reads = storedStepReads as Map<string, Promise<Stored>>

/** A finished reply's steps, read when first opened; null until they've come. */
function useStoredSteps(session: ChatSession, version: Version, wanted: boolean) {
  const [stored, setStored] = useState<Stored | null>(null)
  const id = version.id
  const key = version.blocks === undefined ? id : `${id}:${version.rowVersion}`
  useEffect(() => {
    if (!wanted) return
    let active = true
    let read = reads.get(key)
    if (!read) {
      read = session
        .call((client) => client("GetRolloutSteps", { versionId: id }))
        .then((result) =>
          result.ok
            ? { id: key, versionId: id, steps: result.value, error: null }
            : (reads.delete(key),
              { id: key, versionId: id, steps: null, error: `The steps couldn't be read: ${result.error.message}` })
        )
      reads.set(key, read)
    }
    void read.then((value) => active && setStored(value))
    return () => {
      active = false
    }
  }, [wanted, id, key, session])
  // An expanded trace in an edited reply keeps its rows while its new version is read.
  return stored &&
    (stored.id === key ||
      (version.blocks && stored.steps && (stored.versionId === id || stored.versionId === version.sourceVersionId)))
    ? stored
    : null
}

export function StepRow({
  step,
  index,
  version,
  session
}: {
  step: RolloutStep
  index: number
  version: Version
  session: ChatSession
}) {
  const [open, setOpen] = useState(false)
  const actions = useStepActions()
  const id = useId()
  if (step.kind === "refusal_branch") {
    const canOpen = step.discardedSteps.length > 0
    const probText = step.probability !== undefined ? ` (${Math.round(step.probability * 100)}%)` : ""
    const reasonLabel =
      step.method === "empty_body"
        ? "empty reply"
        : step.method === "system-one"
          ? `soft refusal${probText}`
          : step.method === "judge"
            ? "soft refusal"
            : step.reason
    return (
      <li className="flex flex-col gap-1" data-step="refusal_branch" data-step-index={index}>
        <div className="flex min-w-0 items-start gap-1.5 text-xs">
          <Tooltip
            label={
              canOpen
                ? `Click to ${open ? "hide" : "show"} discarded steps from this refused attempt`
                : "No intermediate steps were discarded."
            }
          >
            <button
              type="button"
              aria-expanded={canOpen ? open : undefined}
              aria-controls={canOpen ? id : undefined}
              aria-disabled={canOpen ? undefined : true}
              onClick={() => canOpen && setOpen(!open)}
              className="-ml-1 flex min-w-0 items-start gap-1.5 rounded-md px-1 py-0.5 text-left text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus aria-disabled:hover:bg-transparent"
            >
              <Icon name={open ? "down" : "right"} size={14} className={canOpen ? "mt-px" : "invisible mt-px"} />
              <Icon name="regenerate" size={14} className="mt-px text-warning" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-text">
                  Refused by {step.fromModel} → retried on {step.toModel}
                </span>
                <span className="text-muted">
                  {" "}
                  ({reasonLabel}
                  {canOpen ? ` · ${step.discardedSteps.length} discarded` : ""})
                </span>
              </span>
            </button>
          </Tooltip>
        </div>
        {open && canOpen && (
          <ul
            id={id}
            className="ml-5 flex flex-col gap-1 rounded-md border border-border bg-canvas px-2.5 py-2 text-xs text-muted"
          >
            {step.discardedSteps.map((child, childIndex) => (
              <StepRow key={childIndex} step={child} index={childIndex} version={version} session={session} />
            ))}
          </ul>
        )}
      </li>
    )
  }
  const body = step.kind === "tool" ? (step.result ?? "") : step.text
  const formattedArgs = step.kind === "tool" ? formatToolArgs(step.args) : null
  const hasResult = body.trim() !== ""
  const canOpen = hasResult || formattedArgs !== null
  const what =
    step.kind === "tool" ? "the tool call and result" : step.kind === "thinking" ? "this thinking" : "this text"
  return (
    <li className="flex flex-col gap-1" data-step={step.kind} data-step-index={index}>
      <div className="flex min-w-0 items-start gap-1.5 text-xs">
        <Tooltip label={canOpen ? `Click to ${open ? "hide" : "show"} ${what}` : "Nothing came back from this step."}>
          <button
            type="button"
            aria-expanded={canOpen ? open : undefined}
            aria-controls={canOpen ? id : undefined}
            aria-disabled={canOpen ? undefined : true}
            onClick={() => canOpen && setOpen(!open)}
            className="-ml-1 flex min-w-0 items-start gap-1.5 rounded-md px-1 py-0.5 text-left text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus aria-disabled:hover:bg-transparent"
          >
            <Icon name={open ? "down" : "right"} size={14} className={canOpen ? "mt-px" : "invisible mt-px"} />
            <Icon
              name={step.kind === "tool" ? effectIcon[step.effect] : step.kind === "thinking" ? "reasoning" : "note"}
              size={14}
              className="mt-px"
            />
            {step.kind === "tool" ? (
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-text">{step.label}</span>
                {step.title && <span> {step.title}</span>}
                {step.subtitle && <span className="block text-muted">{step.subtitle}</span>}
                {step.status === "running" && step.progress && (
                  <span className="block text-muted" data-step-progress aria-live="polite">
                    {step.progress}
                  </span>
                )}
              </span>
            ) : (
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-text">{step.kind === "thinking" ? "Thought" : "Wrote"}</span>{" "}
                {!open && (step.text.trim() ? excerpt(step.text) : "nothing")}
              </span>
            )}
          </button>
        </Tooltip>
        {step.kind === "tool" && (
          <span className="mt-0.5 ml-auto flex shrink-0 items-center" data-step-status={step.status}>
            {step.status === "running" ? (
              <Spinner className="size-3.5" />
            ) : step.status === "waiting" ? (
              <Icon name="help" size={14} className="text-warning" />
            ) : (
              <Icon
                name={step.status === "done" ? "check" : "close"}
                size={14}
                className={step.status === "done" ? "text-success" : "text-danger"}
              />
            )}
            <span className="sr-only">{statusText[step.status]}</span>
          </span>
        )}
      </div>
      {open && canOpen && (
        <div
          id={id}
          className="ml-5 flex flex-col gap-1.5 overflow-hidden rounded-md border border-border bg-canvas px-2.5 py-2 text-xs text-muted"
        >
          {step.kind === "tool" && formattedArgs !== null && (
            <div className="flex flex-col gap-0.5">
              <div className="font-sans text-[11px] font-medium text-muted">
                Call <span className="font-mono text-text">{step.tool}</span>
              </div>
              <pre className="max-h-40 overflow-auto font-mono text-xs whitespace-pre-wrap text-text [overflow-wrap:anywhere]">
                {formattedArgs}
              </pre>
            </div>
          )}
          {hasResult && (
            <div
              className={`flex flex-col gap-0.5 ${step.kind === "tool" && formattedArgs !== null ? "border-t border-border pt-1.5" : ""}`}
            >
              {step.kind === "tool" && formattedArgs !== null && (
                <div className="font-sans text-[11px] font-medium text-muted">Result</div>
              )}
              <pre className="max-h-64 overflow-auto font-mono text-xs whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                {step.kind === "tool" ? cleanStepResult(body) : body}
              </pre>
            </div>
          )}
        </div>
      )}
      {step.kind === "tool" &&
        actions.map((action) => <action.component key={action.id} step={step} version={version} session={session} />)}
    </li>
  )
}

export function Steps({ version, session }: { version: Version; session: ChatSession }) {
  if (session.snapshot().chat?.kind === "workshop") return null
  return <StepPanel version={version} session={session} />
}

function StageControls({ version, session }: { version: Version; session: ChatSession }) {
  const turn = useContext(WorkflowTurnContext)
  const live = useAtomValue(liveSidecar(version.id))
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const complete = version.status === "complete"
  const history = useAtomValue(executedStages(version.id))
  const recordedPost = history.filter((s) => s.phase === "post")
  // With only legacy phase metadata the server selects the version's first recorded post stage.
  const post = recordedPost.length
    ? recordedPost
    : version.splitPhases?.includes("post")
      ? [{ id: "post", name: "Post-sync" }]
      : []
  const background = turn.background.filter((stage) => !live.some((s) => (s.stageId ?? "sidecar") === stage.id))
  if (!live.length && (!complete || (!background.length && !post.length))) return null
  async function run(action: "stop" | "run" | "rerun_stage" | "delete_stage", id?: string, key = id ?? "sidecar") {
    if (pending.has(key)) return
    const entry = session.snapshot().entries.find((e) => e.version.id === version.id)
    if (!entry) return
    setPending((previous) => new Set(previous).add(key))
    try {
      const outcome =
        action === "stop"
          ? await session.stopSidecar(version.id, id)
          : action === "run"
            ? await session.runSidecar(version.id, id)
            : await session.splitSwipe(entry, action, id)
      if (!outcome.ok) showToast({ title: "Stage action failed", description: outcome.error.message })
    } finally {
      setPending((previous) => new Set([...previous].filter((p) => p !== key)))
    }
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {live.map((stage) => {
        const key = stage.stageId ?? "sidecar"
        const running = stage.status === "running"
        return (
          <span
            key={key}
            data-sidecar-status={stage.status}
            className={`inline-flex min-w-0 items-center gap-1 rounded-md border border-border px-2 text-xs ${running ? "text-muted" : "text-danger"}`}
          >
            <span className="truncate">
              {stage.stageName ?? stage.stageId ?? "Sidecar"} ·{" "}
              {running ? (stage.label ?? "Running…") : (stage.label ?? "Failed")}
            </span>
            <Button
              size="chip"
              variant="ghost"
              disabled={pending.has(key)}
              aria-label={`${running ? "Stop" : "Retry"} ${stage.stageName ?? stage.stageId ?? "Sidecar"}`}
              onClick={() => void run(running ? "stop" : "run", stage.stageId)}
            >
              {running ? "Stop" : "Retry"}
            </Button>
            {!running && (
              <Button
                size="chip"
                variant="ghost"
                aria-label={`Dismiss ${stage.stageName ?? stage.stageId ?? "Sidecar"} failure`}
                onClick={() => session.dismissFailedSidecar(version.id, stage.stageId)}
              >
                Dismiss
              </Button>
            )}
          </span>
        )
      })}
      {complete &&
        [
          ...post.map((stage) => ({ stage, detached: false })),
          ...background.map((stage) => ({ stage, detached: true }))
        ].map(({ stage, detached }) => {
          const canDelete = !detached || history.some((s) => s.phase === "sidecar" && s.id === stage.id)
          const target = detached || recordedPost.length ? stage.id : undefined
          return (
            <span
              key={`${detached}:${stage.id}`}
              className="inline-flex max-w-full items-center gap-1"
              data-stage-id={stage.id}
            >
              <Button
                size="chip"
                variant="ghost"
                disabled={pending.has(stage.id)}
                hint={
                  detached
                    ? "Start this stage in the background."
                    : "Run this stage in a new swipe with the same reply."
                }
                onClick={() => void run(detached ? "run" : "rerun_stage", target, stage.id)}
              >
                <span className="truncate">
                  {detached ? "Run" : "Rerun"} {stage.name}
                </span>
              </Button>
              {canDelete && (
                <Button
                  size="chip"
                  variant="ghost"
                  disabled={pending.has(stage.id)}
                  aria-label={`Delete ${stage.name}`}
                  hint={`Create a swipe without the changes from ${stage.name}.`}
                  onClick={() => void run("delete_stage", target, stage.id)}
                >
                  <Icon name="trash" size={12} /> Delete
                </Button>
              )}
            </span>
          )
        })}
    </div>
  )
}

export function StepPanel({
  version,
  session,
  trace,
  active = false
}: {
  version: Version
  session: ChatSession
  trace?: Extract<VersionBlock, { kind: "trace" }>
  active?: boolean
}) {
  const live = useAtomValue(liveSteps(version.id))
  const waitingFor = useAtomValue(liveWaitingFor(version.id))

  const posted = useAtomValue(postedSteps(version.id))
  const generating = version.status === "generating"
  const view = trace
    ? {
        running: active,
        count: trace.count,
        ms: null,
        live: generating ? (live?.slice(trace.start, trace.end) ?? []) : null,
        waitingFor: active ? waitingFor : 0
      }
    : stepsView(live, version.steps, generating, waitingFor)
  // The last steps streamed, shown at once if the element is opened right after the reply ends.
  const [lastLive, setLastLive] = useState<{ id: string; steps: ReadonlyArray<RolloutStep> } | null>(null)
  if (live !== null && live.length > 0 && (lastLive?.id !== version.id || lastLive.steps !== live))
    setLastLive({ id: version.id, steps: live })
  const viewer = useViewPrefs()
  const preferred: ReasoningDisplay = viewer.prefs.steps
  const { spoilerSafe } = useContext(WorkflowTurnContext)
  const [all, setAll] = useAtom(stepsChoice(version.id))
  const [choice, setChoice] = useState<{ all: typeof all; open: boolean; streaming: boolean } | null>(null)
  const chosen = trace && choice?.all === all ? choice : all
  const streaming = view?.running ?? false
  const phase = trace ? generating : streaming
  // A call waiting for the user stays in sight: the answer is in its row.
  const waiting = waitsForUser(view?.live)
  // Open on its own only after it has streamed a while, and folded a while after the reply (autoOpen.ts).
  // In spoiler-safe (DM) mode, live steps stay collapsed unless explicitly revealed.
  const sharedAuto = useAtom(stepsAutoOpen(version.id))
  const traceAuto = useState(false)
  const auto = useAutoOpen(
    streaming,
    streaming,
    !spoilerSafe && preferred === "expanded",
    trace ? traceAuto : sharedAuto
  )
  const open = view !== null && (waiting || isOpen(chosen, phase, spoilerSafe ? false : auto))
  const stored = useStoredSteps(session, version, open && view !== null && !generating)
  const id = useId()
  const hintId = useId()
  const stageControls =
    !trace && version.writer === "model" && !version.recorded ? (
      <StageControls key={version.id} session={session} version={version} />
    ) : null
  if (view === null) return stageControls
  const hint = waiting
    ? "The assistant is waiting for your answer below."
    : view.waitingFor > 0
      ? "The assistant goes on when its subagents report back. Stop ends the wait."
      : spoilerSafe && !open
        ? "Spoiler-safe mode: click to reveal the steps behind this reply."
        : open
          ? streaming
            ? "Click to hide the steps. Replies after this one show them folded too."
            : "Click to hide the steps"
          : streaming
            ? "Click to show the steps as they happen. Replies after this one show them open too."
            : "Click to show the steps behind this reply"
  const toggle = () => {
    if (waiting) return
    if (trace) setChoice({ all, open: !open, streaming: phase })
    else setAll({ open: !open, streaming })
    // During a run the choice sticks: later replies show their steps that way too (DESIGN §7.4).
    // In spoiler-safe mode, peeking once never flips the account-wide streaming preference.
    if (streaming && !spoilerSafe) {
      const steps: ReasoningDisplay = open ? "collapsed" : "expanded"
      if (steps !== preferred) void viewer.change({ steps })
    }
  }
  const saved = posted ?? stored?.steps ?? (lastLive?.id === version.id ? lastLive.steps : null)
  const steps = view.live ?? (trace ? (saved?.slice(trace.start, trace.end) ?? null) : saved)
  const publicDice = (steps ?? []).filter(
    (step): step is Extract<RolloutStep, { kind: "tool" }> =>
      step.kind === "tool" &&
      step.tool === "roll_dice" &&
      step.status === "done" &&
      (step.args as { readonly hidden?: boolean } | null)?.hidden !== true
  )

  return (
    <div
      className="flex flex-col gap-1"
      data-workshop-trace={trace?.id}
      data-steps-panel={streaming ? "running" : "done"}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Tooltip label={hint}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            aria-describedby={hintId}
            aria-disabled={waiting || undefined}
            onClick={toggle}
            className="-ml-1 flex w-fit max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-xs text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Icon name={open ? "down" : "right"} size={14} />
            <Icon name={spoilerSafe && !open ? "eyeOff" : "tool"} size={14} />
            {streaming ? (
              <>
                {waiting ? (
                  <span className="font-medium text-text" data-waiting="">
                    Waiting for you
                  </span>
                ) : view.waitingFor > 0 ? (
                  <span className="font-medium text-text" data-waiting-subagents={view.waitingFor}>
                    {subagentsWaitText(view.waitingFor)}
                  </span>
                ) : (
                  <span className="animate-pulse font-medium motion-reduce:animate-none" data-working="">
                    Working…
                  </span>
                )}
                {view.count > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{stepsText(view.count, null)}</span>
                  </>
                )}
              </>
            ) : (
              <span className="font-medium">
                {stepsText(view.count, view.ms)}
                {spoilerSafe && !open ? " (hidden)" : ""}
              </span>
            )}
          </button>
        </Tooltip>
        {!open &&
          publicDice.map((roll) => (
            <Tooltip key={roll.id} label={roll.subtitle ?? roll.title}>
              <span
                data-public-dice=""
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-medium text-text"
              >
                <Icon name="dice" size={12} className="text-accent" />
                <span>{roll.title}</span>
              </span>
            </Tooltip>
          ))}
        {stageControls}
        <span id={hintId} hidden>
          {hint}
        </span>
      </div>
      {open && (
        <div
          id={id}
          role="region"
          aria-label="Steps"
          aria-busy={streaming ? true : undefined}
          className="flex flex-col gap-1.5 border-l-2 border-border pl-3"
        >
          {steps === null ? (
            stored?.error ? (
              <p role="alert" className="text-xs text-danger">
                {stored.error}
              </p>
            ) : (
              <p className="text-xs text-muted">Loading the steps…</p>
            )
          ) : steps.length === 0 ? (
            <p className="text-xs text-muted">
              {view.waitingFor > 0 ? "No steps yet in this message." : "No steps were kept for this reply."}
            </p>
          ) : (
            <ol className="flex flex-col gap-1" aria-label="Steps of this reply">
              {steps.map((step, i) => (
                <StepRow
                  key={step.kind === "tool" ? step.id : `${step.kind}-${i}`}
                  step={step}
                  index={(trace?.start ?? 0) + i}
                  version={version}
                  session={session}
                />
              ))}
            </ol>
          )}
          {!streaming && version.context !== null && (
            <Tooltip label="Open this reply's run in the inspector">
              <Link
                to="/chats/$chatId/context/$versionId"
                params={{ chatId: session.id, versionId: version.id }}
                search={{
                  ...(session.snapshot().forkId === null ? {} : { fork: session.snapshot().forkId! }),
                  ...(version.splitPhases?.includes("prep") ? { phase: "prep" } : {})
                }}
                hash="run-steps"
                className="w-fit text-xs text-muted underline-offset-2 hover:text-text hover:underline focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none"
              >
                Open the run
              </Link>
            </Tooltip>
          )}
        </div>
      )}
      {viewer.error && (
        <p role="alert" className="text-xs text-danger">
          Your choice wasn’t saved: {viewer.error.message}
        </p>
      )}
    </div>
  )
}

/**
 * "3 steps · 14 s" in the message header (spec/AGENTIC.md §5.1), for a reply whose run made tool
 * calls; nothing for a plain one. A click opens or folds the steps in the message.
 */
export function StepsBadge({ entry, session }: { entry: PathEntry; session: ChatSession; generating: boolean }) {
  const version = entry.version
  const live = useAtomValue(liveSteps(version.id))
  const waitingFor = useAtomValue(liveWaitingFor(version.id))
  const generating = version.status === "generating"
  const liveLayout = useAtomValue(liveBlocks(version.id))
  const layout = liveLayout ?? version.blocks
  const traceCount = layout?.reduce((count, block) => count + (block.kind === "trace" ? block.count : 0), 0)
  const { spoilerSafe } = useContext(WorkflowTurnContext)
  const workshop = session.snapshot().chat?.kind === "workshop"
  const view =
    workshop && traceCount !== undefined
      ? { running: generating, count: traceCount, ms: null, live, waitingFor }
      : stepsView(live, version.steps, generating, waitingFor)
  const viewer = useViewPrefs()
  const [chosen, setChosen] = useAtom(stepsChoice(version.id))
  const auto = useAtomValue(stepsAutoOpen(version.id))
  if (view === null || (view.count === 0 && view.waitingFor === 0)) return null
  const streaming = view.running
  const waiting = waitsForUser(view.live)
  const open = waiting || isOpen(chosen, streaming, workshop || spoilerSafe ? false : auto)
  return (
    <Tooltip
      label={
        waiting
          ? "The assistant is waiting for your answer. Click to go to it."
          : view.waitingFor > 0
            ? "The assistant goes on when its subagents report back. Stop ends the wait."
            : open
              ? "Click to hide the steps"
              : "Click to show the steps behind this reply"
      }
    >
      <button
        type="button"
        aria-pressed={open}
        data-steps-badge=""
        onClick={(event) => {
          if (waiting) {
            const asked = event.currentTarget.closest("article")?.querySelector("[data-approval]")
            asked?.scrollIntoView({ block: "nearest" })
            return
          }
          setChosen({ open: !open, streaming })
          if (streaming && !spoilerSafe) {
            const steps: ReasoningDisplay = open ? "collapsed" : "expanded"
            if (steps !== viewer.prefs.steps) void viewer.change({ steps })
          }
          if (!open) {
            const panel = event.currentTarget.closest("article")?.querySelector("[data-steps-panel]")
            requestAnimationFrame(() => panel?.scrollIntoView({ block: "nearest" }))
          }
        }}
        className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-border px-2 text-xs font-medium whitespace-nowrap text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus aria-pressed:bg-surface-raised aria-pressed:text-text"
      >
        <Icon name={waiting ? "help" : "tool"} size={12} />
        {waiting
          ? "Waiting for you"
          : view.waitingFor > 0
            ? subagentsWaitText(view.waitingFor)
            : stepsText(view.count, view.ms)}
      </button>
    </Tooltip>
  )
}
