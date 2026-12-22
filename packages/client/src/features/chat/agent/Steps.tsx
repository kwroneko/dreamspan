// An agent reply's steps (spec/AGENTIC.md §5.1; DESIGN §7.4): inline in the version, above its
// reasoning and text, with multi-stage workflows presented as a 3 + 1 layout:
//   1. Pre-write & Reply stages (collapsed `Steps` above prose; expanded into named stage sections
//      grouped into parallel waves, each with Inspector + Redo).
//   2. Message body & Rewrite/Swipe footer (Message.tsx).
//   3. Post-write blocking stages (own collapsed row below prose; expanded into named waves with
//      Inspector + Redo + Delete).
//   +1. Background async stages (own independent top-level row & live spinner below prose; expanded
//      into named waves with Stop/Retry/Dismiss + Inspector + Redo + Delete + Run controls).
import { useAtom, useAtomValue } from "@effect/atom-react"
import { WorkflowTurnContext } from "../workflowTurn.tsx"
import { Button } from "../../../ui/Button.tsx"
import { OpenAgentHistory } from "../AgentHistory.tsx"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { PathEntry, Version, VersionBlock } from "@dreamspan/shared/chat.ts"
import type { ReasoningDisplay } from "@dreamspan/shared/chatApi.ts"
import { RUN_JS } from "@dreamspan/shared/scriptJournal.ts"
import type { ScriptCallView } from "@dreamspan/shared/scriptSteps.ts"
import { cleanToolResultDisplay, formatToolArgs } from "./toolDisplay.ts"
import { Link } from "@tanstack/react-router"
import { type ReactNode, useEffect, useId, useState, useContext } from "react"
import { Icon, type IconName } from "../../../ui/Icon.tsx"
import { Spinner } from "../../../ui/Spinner.tsx"
import { showToast } from "../../../ui/Toast.tsx"
import { Tooltip } from "../../../ui/Tooltip.tsx"
import { useViewPrefs } from "../../../ui/viewPrefs.ts"
import { useAutoOpen } from "../autoOpen.ts"
import {
  executedStages,
  liveBlocks,
  liveSidecar,
  liveStages,
  liveSteps,
  liveWaitingFor,
  storedStepsRevision,
  type ChatSession
} from "../session.ts"
import {
  activeWaveLabel,
  bandStepCount,
  finishedBandSummary,
  groupStagesIntoWaves,
  mergeDisplayStages,
  partitionStepsForBand,
  type DisplayStage
} from "./stageBands.ts"
import {
  backgroundChoice,
  excerpt,
  isOpen,
  postedSteps,
  postWriteChoice,
  statusText,
  stepsAutoOpen,
  stepsChoice,
  stepsText,
  stepsView,
  storedStepReads,
  subagentsWaitText
} from "./steps.ts"
import { Ended } from "./scriptParts.tsx"
import { ScriptRow } from "./ScriptSteps.tsx"
import { outcomeText } from "./scripts.ts"
import { type StepActionProps, useStepActions, waitsForUser } from "./stepActions.ts"

const effectIcon: Record<Extract<RolloutStep, { kind: "tool" }>["effect"], IconName> = {
  read: "search",
  chat_state: "edit",
  external: "external"
}

const cleanStepResult = (raw: string) => cleanToolResultDisplay(raw).text

const PRE_WRITE_POSITIONS: ReadonlySet<DisplayStage["position"]> = new Set(["upstream", "reply"])
const POST_WRITE_POSITIONS: ReadonlySet<DisplayStage["position"]> = new Set(["downstream"])
const BACKGROUND_POSITIONS: ReadonlySet<DisplayStage["position"]> = new Set(["background"])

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
  const revision = useAtomValue(storedStepsRevision(version.id))
  const [stored, setStored] = useState<Stored | null>(null)
  const id = version.id
  const baseKey = version.blocks === undefined ? id : `${id}:${version.rowVersion}`
  const key = revision === 0 ? baseKey : `${baseKey}:r${revision}`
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

const publicDiceIn = (steps: ReadonlyArray<RolloutStep> | null | undefined) =>
  (steps ?? []).filter(
    (step): step is Extract<RolloutStep, { kind: "tool" }> =>
      step.kind === "tool" &&
      step.tool === "roll_dice" &&
      step.status === "done" &&
      (step.args as { readonly hidden?: boolean } | null)?.hidden !== true
  )

function PublicDicePills({ rolls }: { rolls: ReadonlyArray<Extract<RolloutStep, { kind: "tool" }>> }) {
  if (rolls.length === 0) return null
  return (
    <>
      {rolls.map((roll) => (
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
    </>
  )
}

interface StepRowProps {
  step: RolloutStep
  index: number
  version: Version
  session: ChatSession
}

/** One step. A script's is a row over the calls its code made. */
export function StepRow(props: StepRowProps) {
  const { step, ...row } = props
  return step.kind === "tool" && step.tool === RUN_JS ? (
    <ScriptRow {...row} step={step} plain={<PlainStepRow {...props} />} />
  ) : (
    <PlainStepRow {...props} />
  )
}

export function PlainStepRow({
  step,
  index,
  version,
  session,
  call,
  script,
  children
}: StepRowProps & {
  /** A script's call: how it ended and what it changed, which a direct step reads from its reply. */
  call?: Pick<ScriptCallView, "outcome" | "effects">
  script?: StepActionProps["script"]
  /** More about the step, between its line and what can be done about it. */
  children?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const actions = useStepActions()
  const id = useId()
  if (step.kind === "text" && step.humanInput)
    return (
      <li data-step="user-input" className="rounded-md border border-border p-2 text-sm">
        <p className="font-medium">{step.humanInput === "steer" ? "You steered this reply" : "You answered"}</p>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{step.text}</p>
      </li>
    )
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
            ) : call?.outcome ? (
              <Ended
                text={outcomeText[call.outcome]}
                done={call.outcome === "completed"}
                uncertain={call.outcome === "unknown"}
              />
            ) : (
              <Icon
                name={step.status === "done" ? "check" : "close"}
                size={14}
                className={step.status === "done" ? "text-success" : "text-danger"}
              />
            )}
            {!call?.outcome && <span className="sr-only">{statusText[step.status]}</span>}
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
      {children}
      {step.kind === "tool" &&
        actions.map((action) => (
          <action.component
            key={action.id}
            step={step}
            version={version}
            session={session}
            {...(call ? { effects: call.effects } : {})}
            {...(script ? { script } : {})}
          />
        ))}
    </li>
  )
}

function useStageRunner(version: Version, session: ChatSession) {
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const run = async (
    action: "stop" | "run" | "rerun_stage" | "delete_stage" | "rewrite_keep_upstream",
    stageId?: string,
    key = `${action}:${stageId ?? "sidecar"}`
  ) => {
    if (pending.has(key)) return
    const entry = session.snapshot().entries.find((e) => e.version.id === version.id)
    if (!entry && action !== "stop" && action !== "run") return
    setPending((previous) => new Set(previous).add(key))
    try {
      const outcome =
        action === "stop"
          ? await session.stopSidecar(version.id, stageId)
          : action === "run"
            ? await session.runSidecar(version.id, stageId)
            : await session.splitSwipe(entry!, action, stageId)
      if (!outcome.ok) showToast({ title: "Stage action failed", description: outcome.error.message })
    } finally {
      setPending((previous) => new Set([...previous].filter((p) => p !== key)))
    }
  }
  return { pending, run }
}

function StageCard({
  stage,
  steps,
  loadingSteps,
  stepsError,
  version,
  session,
  pending,
  onRun
}: {
  stage: DisplayStage
  steps: ReadonlyArray<RolloutStep>
  loadingSteps: boolean
  stepsError: string | null
  version: Version
  session: ChatSession
  pending: ReadonlySet<string>
  onRun: ReturnType<typeof useStageRunner>["run"]
}) {
  const complete = version.status === "complete" && version.writer === "model" && !version.recorded
  const fork = session.snapshot().forkId
  const canInspect =
    stage.status !== "running" && stage.hasContext && (version.context !== null || stage.position === "background")
  const canRedo =
    complete && stage.status !== "running" && (stage.legacyPhase !== "prep" || stage.position !== "upstream")
  const canDelete =
    complete && stage.status !== "running" && (stage.position === "downstream" || stage.position === "background")
  const redoAction = stage.legacyPhase === "write" ? ("rewrite_keep_upstream" as const) : ("rerun_stage" as const)
  const redoTarget = stage.legacyPhase ? undefined : stage.id
  const redoKey = `${redoAction}:${stage.id}`
  const deleteKey = `delete_stage:${stage.id}`
  const stopKey = `stop:${stage.id}`
  const retryKey = `run:${stage.id}`
  const counted = steps.filter((s) => s.kind === "tool" || s.kind === "refusal_branch" || s.asked === true).length
  const displayStepCount = steps.length > 0 ? counted : (stage.stepCount ?? 0)
  const redoHint =
    stage.kind === "reply"
      ? "Redo Reply and every stage that depends on it in a new swipe, keeping earlier stages."
      : stage.position === "upstream"
        ? `Redo ${stage.name} and every stage after it in a new swipe, keeping earlier and parallel stages.`
        : stage.position === "background"
          ? `Redo ${stage.name} and dependent background stages in a new swipe with the same reply.`
          : `Redo ${stage.name} and later stages in a new swipe with the same reply.`

  return (
    <section
      data-stage-card={stage.id}
      data-stage-id={stage.id}
      data-stage-status={stage.status}
      aria-label={stage.name}
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-surface/50 px-2.5 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          {stage.status === "running" ? (
            <Spinner className="size-3.5" />
          ) : stage.status === "failed" ? (
            <Icon name="close" size={13} className="text-danger" />
          ) : stage.status === "stopped" ? (
            <Icon name="stop" size={12} className="text-warning" />
          ) : (
            <Icon name="check" size={13} className="text-success" />
          )}
          <span className="truncate font-medium text-text">{stage.name}</span>
          {stage.status === "running" && stage.liveLabel ? (
            <span className="truncate text-muted">· {stage.liveLabel}</span>
          ) : stage.status === "stopped" ? (
            <span className="text-muted">· stopped</span>
          ) : displayStepCount > 0 ? (
            <span className="shrink-0 text-muted">· {stepsText(displayStepCount, null)}</span>
          ) : null}
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
          {stage.position === "background" && stage.status === "running" && (
            <Button
              size="chip"
              variant="ghost"
              disabled={pending.has(stopKey)}
              aria-label={`Stop ${stage.name}`}
              onClick={() => void onRun("stop", stage.id, stopKey)}
            >
              <Icon name="stop" size={11} /> Stop
            </Button>
          )}
          {stage.position === "background" && stage.status === "failed" && (
            <>
              <Button
                size="chip"
                variant="ghost"
                disabled={pending.has(retryKey)}
                aria-label={`Retry ${stage.name}`}
                onClick={() => void onRun("run", stage.id, retryKey)}
              >
                <Icon name="regenerate" size={11} /> Retry
              </Button>
              <Button
                size="chip"
                variant="ghost"
                aria-label={`Dismiss ${stage.name} failure`}
                onClick={() => session.dismissFailedSidecar(version.id, stage.id)}
              >
                Dismiss
              </Button>
            </>
          )}
          {canInspect && (
            <Tooltip label={`Inspect ${stage.name}'s request and turns`}>
              <Link
                to="/chats/$chatId/context/$versionId"
                params={{ chatId: session.id, versionId: version.id }}
                search={{
                  ...(fork === null ? {} : { fork }),
                  ...(stage.legacyPhase ? { phase: stage.legacyPhase } : { stageId: stage.id })
                }}
                hash="run-steps"
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Icon name="search" size={11} />
                <span>Inspector</span>
              </Link>
            </Tooltip>
          )}
          <OpenAgentHistory
            session={session}
            stageId={stage.kind === "reply" ? "" : stage.id}
            versionId={version.id}
            slotId={version.slotId}
          />
          {canRedo && (
            <Button
              size="chip"
              variant="ghost"
              disabled={pending.has(redoKey)}
              aria-label={`Redo ${stage.name}`}
              hint={redoHint}
              onClick={() => void onRun(redoAction, redoTarget, redoKey)}
            >
              <Icon name="regenerate" size={11} /> Redo
            </Button>
          )}
          {canDelete && (
            <Button
              size="chip"
              variant="ghost"
              disabled={pending.has(deleteKey)}
              aria-label={`Delete ${stage.name}`}
              hint={`Create a swipe without the changes from ${stage.name}.`}
              onClick={() => void onRun("delete_stage", redoTarget, deleteKey)}
            >
              <Icon name="trash" size={11} /> Delete
            </Button>
          )}
        </div>
      </div>
      {stage.status === "failed" && stage.liveLabel && (
        <p role="alert" className="text-xs text-danger">
          {stage.liveLabel}
        </p>
      )}
      {steps.length > 0 ? (
        <ol className="flex flex-col gap-1" aria-label={`Steps of ${stage.name}`}>
          {steps.map((step, i) => (
            <StepRow
              key={step.kind === "tool" ? step.id : `${stage.id}-${step.kind}-${i}`}
              step={step}
              index={i}
              version={version}
              session={session}
            />
          ))}
        </ol>
      ) : loadingSteps ? (
        <p className="text-xs text-muted">Loading steps…</p>
      ) : stepsError ? (
        <p role="alert" className="text-xs text-danger">
          {stepsError}
        </p>
      ) : stage.status === "running" ? (
        <p className="text-xs text-muted">Working…</p>
      ) : (
        <p className="text-xs text-muted">No tool steps.</p>
      )}
    </section>
  )
}

function StageWaveList({
  band,
  stages,
  byStage,
  untagged,
  loadingSteps,
  stepsError,
  version,
  session
}: {
  band: "pre_write" | "post_write" | "background"
  stages: ReadonlyArray<DisplayStage>
  byStage: ReadonlyMap<string, ReadonlyArray<RolloutStep>>
  untagged: ReadonlyArray<RolloutStep>
  loadingSteps: boolean
  stepsError: string | null
  version: Version
  session: ChatSession
}) {
  const { pending, run } = useStageRunner(version, session)
  const waves = groupStagesIntoWaves(stages)
  return (
    <div className="@container flex flex-col gap-2" data-stage-band={band}>
      {waves.map((wave, waveIndex) => {
        const parallel = wave.length > 1
        return (
          <div
            key={wave.map((s) => s.id).join(",")}
            data-stage-wave={parallel ? "parallel" : "serial"}
            className="flex flex-col gap-1"
          >
            {parallel && (
              <div className="flex items-center gap-1 text-[11px] font-medium text-muted">
                <Icon name="threads" size={12} />
                <span>Parallel ({wave.length})</span>
              </div>
            )}
            <div className={parallel ? "grid grid-cols-1 gap-2 @min-[36rem]:grid-cols-2" : "flex flex-col gap-2"}>
              {wave.map((stage) => (
                <StageCard
                  key={`${waveIndex}:${stage.id}`}
                  stage={stage}
                  steps={byStage.get(stage.id) ?? []}
                  loadingSteps={loadingSteps && stage.status !== "running"}
                  stepsError={stepsError}
                  version={version}
                  session={session}
                  pending={pending}
                  onRun={run}
                />
              ))}
            </div>
          </div>
        )
      })}
      {untagged.length > 0 && (
        <ol className="flex flex-col gap-1" aria-label="Additional steps">
          {untagged.map((step, i) => (
            <StepRow
              key={step.kind === "tool" ? step.id : `untagged-${step.kind}-${i}`}
              step={step}
              index={i}
              version={version}
              session={session}
            />
          ))}
        </ol>
      )}
    </div>
  )
}

export function Steps({ version, session }: { version: Version; session: ChatSession }) {
  if (session.snapshot().chat?.kind === "workshop") return null
  return <StepPanel version={version} session={session} />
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
  const stagesLive = useAtomValue(liveStages(version.id))
  const sidecarsLive = useAtomValue(liveSidecar(version.id))
  const history = useAtomValue(executedStages(version.id))
  const waitingFor = useAtomValue(liveWaitingFor(version.id))
  const posted = useAtomValue(postedSteps(version.id))
  const generating = version.status === "generating"
  const workshop = trace !== undefined || session.snapshot().chat?.kind === "workshop"
  const bands = workshop
    ? { preWrite: [], postWrite: [], background: [] }
    : mergeDisplayStages({
        version,
        liveStages: stagesLive,
        liveSidecars: sidecarsLive,
        executedFallback: history
      })
  const hasStageMeta =
    !workshop && (bands.preWrite.length > 0 || bands.postWrite.length > 0 || bands.background.length > 0)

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

  const preWriteRunning = hasStageMeta
    ? generating &&
      (bands.preWrite.some((s) => s.status === "running") || (bands.postWrite.length === 0 && (view?.running ?? false)))
    : (view?.running ?? false)
  const streaming = preWriteRunning
  const phase = trace ? generating : streaming
  // A call waiting for the user stays in sight: the answer is in its row.
  const waiting = waitsForUser(view?.live)
  const sharedAuto = useAtom(stepsAutoOpen(version.id))
  const traceAuto = useState(false)
  const auto = useAutoOpen(
    streaming,
    streaming,
    !spoilerSafe && preferred === "expanded",
    trace ? traceAuto : sharedAuto
  )
  const open = (view !== null || hasStageMeta) && (waiting || isOpen(chosen, phase, spoilerSafe ? false : auto))
  const stored = useStoredSteps(session, version, open && !generating)
  const id = useId()
  const hintId = useId()

  const saved = posted ?? stored?.steps ?? (lastLive?.id === version.id ? lastLive.steps : null)
  const rawSteps = view?.live ?? (trace ? (saved?.slice(trace.start, trace.end) ?? null) : saved)

  if (hasStageMeta) {
    const partitioned = partitionStepsForBand(rawSteps, bands.preWrite, PRE_WRITE_POSITIONS)
    const stepsLoaded = rawSteps !== null
    const hasUpstream = bands.preWrite.some((s) => s.position === "upstream")
    const preStepCount = bandStepCount(
      bands.preWrite,
      stepsLoaded,
      partitioned,
      bands.postWrite.length === 0 ? (view?.count ?? 0) : 0
    )
    const showPreWrite = hasUpstream || preWriteRunning || preStepCount > 0 || waiting || waitingFor > 0
    if (!showPreWrite) return null

    const hint = waiting
      ? "The assistant is waiting for your answer below."
      : waitingFor > 0
        ? "The assistant goes on when its subagents report back. Stop ends the wait."
        : spoilerSafe && !open
          ? "Spoiler-safe mode: click to reveal the stages and steps behind this reply."
          : open
            ? streaming
              ? "Click to hide the stages and steps. Replies after this one show them folded too."
              : "Click to hide the stages and steps"
            : streaming
              ? "Click to show the stages and steps as they happen. Replies after this one show them open too."
              : "Click to show the stages and steps behind this reply"

    const toggle = () => {
      if (waiting) return
      setAll({ open: !open, streaming })
      if (streaming && !spoilerSafe) {
        const nextPref: ReasoningDisplay = open ? "collapsed" : "expanded"
        if (nextPref !== preferred) void viewer.change({ steps: nextPref })
      }
    }

    const upstreamStages = bands.preWrite.filter((s) => s.position === "upstream")
    const runningLabel = !spoilerSafe ? activeWaveLabel(bands.preWrite, "") : ""
    const finishedLabel =
      preStepCount > 0
        ? `${stepsText(preStepCount, bands.postWrite.length === 0 ? (view?.ms ?? null) : null)}${spoilerSafe && !open ? " (hidden)" : ""}`
        : spoilerSafe && !open
          ? `${upstreamStages.length === 1 ? "1 stage" : `${upstreamStages.length} stages`} (hidden)`
          : upstreamStages.length === 1
            ? upstreamStages[0]!.name
            : `${upstreamStages.length} stages`
    const preStepsFlat = [...partitioned.untagged, ...[...partitioned.byStage.values()].flat()]
    const publicDice = publicDiceIn(preStepsFlat)

    return (
      <div className="flex flex-col gap-1" data-steps-panel={streaming ? "running" : "done"}>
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
                  ) : waitingFor > 0 ? (
                    <span className="font-medium text-text" data-waiting-subagents={waitingFor}>
                      {subagentsWaitText(waitingFor)}
                    </span>
                  ) : (
                    <span className="animate-pulse font-medium motion-reduce:animate-none" data-working="">
                      Working…
                    </span>
                  )}
                  {runningLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{runningLabel}</span>
                    </>
                  )}
                  {preStepCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{stepsText(preStepCount, null)}</span>
                    </>
                  )}
                </>
              ) : (
                <span className="font-medium">{finishedLabel}</span>
              )}
            </button>
          </Tooltip>
          {!open && <PublicDicePills rolls={publicDice} />}
          <span id={hintId} hidden>
            {hint}
          </span>
        </div>
        {open && (
          <div
            id={id}
            role="region"
            aria-label="Stages and steps"
            aria-busy={streaming ? true : undefined}
            className="flex flex-col gap-1.5 border-l-2 border-border pl-3"
          >
            <StageWaveList
              band="pre_write"
              stages={bands.preWrite}
              byStage={partitioned.byStage}
              untagged={partitioned.untagged}
              loadingSteps={!generating && rawSteps === null && !stored?.error}
              stepsError={stored?.error ?? null}
              version={version}
              session={session}
            />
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

  // Single-stage or workshop reply: unchanged compact flat step list.
  if (view === null) return null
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
    if (streaming && !spoilerSafe) {
      const steps: ReasoningDisplay = open ? "collapsed" : "expanded"
      if (steps !== preferred) void viewer.change({ steps })
    }
  }
  const steps = rawSteps
  const publicDice = publicDiceIn(steps)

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
            {trace?.userInputs && (
              <span className="font-medium text-text">
                · {trace.userInputs === 1 ? "Your input" : `${trace.userInputs} messages from you`}
              </span>
            )}
          </button>
        </Tooltip>
        {!open && <PublicDicePills rolls={publicDice} />}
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
                  key={step.kind === "tool" ? `${i}:${step.id}` : `${step.kind}-${i}`}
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
 * Below-message Band 3 (Post-write blocking stages) and Band 4 (+1 Background async stages).
 * Registered in `messageDirections` so post-write and async work appear cleanly beneath the prose,
 * each with its own independent collapsed summary, live spinner, and stage-separated expanded view.
 */
export function PostAndBackgroundStages({ entry, session }: { entry: PathEntry; session: ChatSession }) {
  const { version } = entry
  if (session.snapshot().chat?.kind === "workshop") return null
  if (version.writer !== "model" || version.recorded) return null
  return <PostAndBackgroundPanels version={version} session={session} />
}

function PostAndBackgroundPanels({ version, session }: { version: Version; session: ChatSession }) {
  const turn = useContext(WorkflowTurnContext)
  const live = useAtomValue(liveSteps(version.id))
  const stagesLive = useAtomValue(liveStages(version.id))
  const sidecarsLive = useAtomValue(liveSidecar(version.id))
  const history = useAtomValue(executedStages(version.id))
  const posted = useAtomValue(postedSteps(version.id))
  const generating = version.status === "generating"
  const complete = version.status === "complete"

  const bands = mergeDisplayStages({
    version,
    liveStages: stagesLive,
    liveSidecars: sidecarsLive,
    executedFallback: history
  })
  const knownBackgroundIds = new Set(bands.background.map((s) => s.id))
  const unrunBackground = complete
    ? turn.backgroundPlans
        .filter((plan) => !knownBackgroundIds.has(plan.stage.id))
        .map((plan) => ({
          id: plan.stage.id,
          name: plan.stage.name,
          manual: plan.trigger === "manual"
        }))
    : []

  const hasPost = bands.postWrite.length > 0
  const hasBg = bands.background.length > 0 || unrunBackground.length > 0
  if (!hasPost && !hasBg) return null

  return (
    <div className="mt-1 flex flex-col gap-1">
      {hasPost && (
        <PostWriteBand
          version={version}
          session={session}
          stages={bands.postWrite}
          live={generating ? live : null}
          posted={posted}
          generating={generating}
          spoilerSafe={turn.spoilerSafe}
        />
      )}
      {hasBg && (
        <BackgroundBand
          version={version}
          session={session}
          stages={bands.background}
          unrun={unrunBackground}
          posted={posted}
          complete={complete}
          spoilerSafe={turn.spoilerSafe}
        />
      )}
    </div>
  )
}

function PostWriteBand({
  version,
  session,
  stages,
  live,
  posted,
  generating,
  spoilerSafe
}: {
  version: Version
  session: ChatSession
  stages: ReadonlyArray<DisplayStage>
  live: ReadonlyArray<RolloutStep> | null
  posted: ReadonlyArray<RolloutStep> | null
  generating: boolean
  spoilerSafe: boolean
}) {
  const [open, setOpen] = useAtom(postWriteChoice(version.id))
  const running = generating && stages.some((s) => s.status === "running")
  const stored = useStoredSteps(session, version, open && !generating)
  const id = useId()
  const rawSteps = running ? live : (posted ?? stored?.steps ?? null)
  const partitioned = partitionStepsForBand(rawSteps, stages, POST_WRITE_POSITIONS)
  const stepTotal = bandStepCount(stages, rawSteps !== null, partitioned)
  const postStepsFlat = [...partitioned.byStage.values()].flat()
  const publicDice = publicDiceIn(postStepsFlat)
  const label = running
    ? `Post-write · ${spoilerSafe && !open ? "Running…" : activeWaveLabel(stages, "Running…")}${stepTotal > 0 ? ` · ${stepsText(stepTotal, null)}` : ""}`
    : finishedBandSummary("Post-write", stages, stepTotal, spoilerSafe && !open)
  const hint =
    spoilerSafe && !open
      ? "Spoiler-safe mode: click to reveal post-write stages."
      : open
        ? "Click to hide post-write stages"
        : "Click to inspect or redo post-write stages"

  return (
    <div className="flex flex-col gap-1" data-post-write-panel={running ? "running" : "done"}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Tooltip label={hint}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
            className="-ml-1 flex w-fit max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-xs text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Icon name={open ? "down" : "right"} size={14} />
            {running ? (
              <Spinner className="size-3.5" />
            ) : (
              <Icon name={spoilerSafe && !open ? "eyeOff" : "layers"} size={14} />
            )}
            <span className={running ? "animate-pulse font-medium motion-reduce:animate-none" : "font-medium"}>
              {label}
            </span>
          </button>
        </Tooltip>
        {!open && <PublicDicePills rolls={publicDice} />}
      </div>
      {open && (
        <div
          id={id}
          role="region"
          aria-label="Post-write stages"
          aria-busy={running ? true : undefined}
          className="flex flex-col gap-1.5 border-l-2 border-border pl-3"
        >
          <StageWaveList
            band="post_write"
            stages={stages}
            byStage={partitioned.byStage}
            untagged={[]}
            loadingSteps={!running && rawSteps === null && !stored?.error}
            stepsError={stored?.error ?? null}
            version={version}
            session={session}
          />
        </div>
      )}
    </div>
  )
}

function BackgroundBand({
  version,
  session,
  stages,
  unrun,
  posted,
  complete,
  spoilerSafe
}: {
  version: Version
  session: ChatSession
  stages: ReadonlyArray<DisplayStage>
  unrun: ReadonlyArray<{ readonly id: string; readonly name: string; readonly manual?: boolean }>
  posted: ReadonlyArray<RolloutStep> | null
  complete: boolean
  spoilerSafe: boolean
}) {
  const [open, setOpen] = useAtom(backgroundChoice(version.id))
  const { pending, run } = useStageRunner(version, session)
  const id = useId()
  const runningStages = stages.filter((s) => s.status === "running")
  const failedStages = stages.filter((s) => s.status === "failed")
  const stoppedStages = stages.filter((s) => s.status === "stopped")
  const doneStages = stages.filter((s) => s.status === "done")
  const anyRunning = runningStages.length > 0
  const anyFailed = failedStages.length > 0
  const hasPersisted = stages.some((s) => s.status !== "running")
  const stored = useStoredSteps(session, version, open && hasPersisted)

  // Quiet inline trigger when no background stages have run yet on this complete message.
  if (stages.length === 0) {
    if (!complete || unrun.length === 0) return null
    return (
      <div className="flex flex-wrap items-center gap-1" data-background-panel="idle">
        <span className="inline-flex items-center gap-1 text-xs text-muted">
          <Icon name="activity" size={13} />
          <span>Background</span>
        </span>
        {unrun.map((stage) => {
          const key = `run:${stage.id}`
          return (
            <Button
              key={stage.id}
              size="chip"
              variant="ghost"
              data-stage-id={stage.id}
              disabled={pending.has(key)}
              hint={
                stage.manual ? "Run this on-demand stage in the background." : "Start this stage in the background."
              }
              onClick={() => void run("run", stage.id, key)}
            >
              <span className="truncate">Run {stage.name}</span>
            </Button>
          )
        })}
      </div>
    )
  }

  const rawSteps = posted ?? stored?.steps ?? null
  const partitioned = partitionStepsForBand(rawSteps, stages, BACKGROUND_POSITIONS)
  const stepTotal = bandStepCount(stages, rawSteps !== null, partitioned)
  const bgStepsFlat = [...partitioned.byStage.values()].flat()
  const publicDice = publicDiceIn(bgStepsFlat)

  const panelState = anyRunning ? "running" : anyFailed ? "failed" : "done"
  const progressSuffix =
    anyRunning && stages.length > runningStages.length ? ` (${doneStages.length}/${stages.length})` : ""
  const summaryLabel = anyRunning
    ? `Background · ${spoilerSafe && !open ? `${runningStages.length === 1 ? "1 running" : `${runningStages.length} running`}` : activeWaveLabel(stages, "Running…")}${progressSuffix}`
    : anyFailed
      ? `Background · ${failedStages.length === 1 ? `${failedStages[0]!.name} failed` : `${failedStages.length} failed`}`
      : `${finishedBandSummary("Background", stages, stepTotal, spoilerSafe && !open)}${stoppedStages.length > 0 && !(spoilerSafe && !open) ? " · stopped" : ""}`

  const hint = anyRunning
    ? "Background stages are running independently. Click to inspect or manage them."
    : spoilerSafe && !open
      ? "Spoiler-safe mode: click to reveal background stages."
      : open
        ? "Click to hide background stages"
        : "Click to inspect, redo, or remove background stages"

  const singleRunning = runningStages.length === 1 ? runningStages[0]! : null
  const singleFailed = !anyRunning && failedStages.length === 1 ? failedStages[0]! : null

  return (
    <div
      className="flex flex-col gap-1"
      data-background-panel={panelState}
      data-sidecar-status={anyRunning ? "running" : anyFailed ? "failed" : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Tooltip label={hint}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
            className={`-ml-1 flex w-fit max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-xs outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus ${
              anyFailed && !anyRunning ? "text-danger hover:text-danger" : "text-muted hover:text-text"
            }`}
          >
            <Icon name={open ? "down" : "right"} size={14} />
            {anyRunning ? (
              <Spinner className="size-3.5" />
            ) : anyFailed ? (
              <Icon name="alert" size={14} className="text-danger" />
            ) : (
              <Icon name={spoilerSafe && !open ? "eyeOff" : "activity"} size={14} />
            )}
            <span className={anyRunning ? "animate-pulse font-medium motion-reduce:animate-none" : "font-medium"}>
              {summaryLabel}
            </span>
          </button>
        </Tooltip>
        {!open && singleRunning && (
          <Button
            size="chip"
            variant="ghost"
            disabled={pending.has(`stop:${singleRunning.id}`)}
            aria-label={`Stop ${singleRunning.name}`}
            onClick={() => void run("stop", singleRunning.id, `stop:${singleRunning.id}`)}
          >
            Stop
          </Button>
        )}
        {!open && singleFailed && (
          <>
            <Button
              size="chip"
              variant="ghost"
              disabled={pending.has(`run:${singleFailed.id}`)}
              aria-label={`Retry ${singleFailed.name}`}
              onClick={() => void run("run", singleFailed.id, `run:${singleFailed.id}`)}
            >
              Retry
            </Button>
            <Button
              size="chip"
              variant="ghost"
              aria-label={`Dismiss ${singleFailed.name} failure`}
              onClick={() => session.dismissFailedSidecar(version.id, singleFailed.id)}
            >
              Dismiss
            </Button>
          </>
        )}
        {!open && complete && !anyRunning && !anyFailed && unrun.length > 0 && (
          <>
            {unrun.map((stage) => {
              const key = `run:${stage.id}`
              return (
                <Button
                  key={stage.id}
                  size="chip"
                  variant="ghost"
                  data-stage-id={stage.id}
                  disabled={pending.has(key)}
                  hint={
                    stage.manual ? "Run this on-demand stage in the background." : "Start this stage in the background."
                  }
                  onClick={() => void run("run", stage.id, key)}
                >
                  <span className="truncate">Run {stage.name}</span>
                </Button>
              )
            })}
          </>
        )}
        {!open && <PublicDicePills rolls={publicDice} />}
      </div>
      {open && (
        <div
          id={id}
          role="region"
          aria-label="Background stages"
          aria-busy={anyRunning ? true : undefined}
          className="flex flex-col gap-1.5 border-l-2 border-border pl-3"
        >
          <StageWaveList
            band="background"
            stages={stages}
            byStage={partitioned.byStage}
            untagged={[]}
            loadingSteps={hasPersisted && rawSteps === null && !stored?.error}
            stepsError={stored?.error ?? null}
            version={version}
            session={session}
          />
          {complete && unrun.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {unrun.map((stage) => {
                const key = `run:${stage.id}`
                return (
                  <Button
                    key={stage.id}
                    size="chip"
                    variant="ghost"
                    data-stage-id={stage.id}
                    disabled={pending.has(key)}
                    hint={
                      stage.manual
                        ? "Run this on-demand stage in the background."
                        : "Start this stage in the background."
                    }
                    onClick={() => void run("run", stage.id, key)}
                  >
                    <Icon name="play" size={11} />
                    <span className="truncate">Run {stage.name}</span>
                  </Button>
                )
              })}
            </div>
          )}
        </div>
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
  const stagesLive = useAtomValue(liveStages(version.id))
  const sidecarsLive = useAtomValue(liveSidecar(version.id))
  const history = useAtomValue(executedStages(version.id))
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
  const [postOpen, setPostOpen] = useAtom(postWriteChoice(version.id))
  const auto = useAtomValue(stepsAutoOpen(version.id))
  if (view === null || (view.count === 0 && view.waitingFor === 0)) return null

  const bands = workshop
    ? null
    : mergeDisplayStages({
        version,
        liveStages: stagesLive,
        liveSidecars: sidecarsLive,
        executedFallback: history
      })
  const hasPrePanel =
    !bands ||
    bands.preWrite.length === 0 ||
    bands.preWrite.some((s) => s.position === "upstream") ||
    bands.preWrite.some((s) => (s.stepCount ?? 0) > 0) ||
    bands.postWrite.length === 0
  const targetsPostWrite = !hasPrePanel && !!bands && bands.postWrite.length > 0

  const streaming = view.running
  const waiting = waitsForUser(view.live)
  const open = targetsPostWrite
    ? postOpen
    : waiting || isOpen(chosen, streaming, workshop || spoilerSafe ? false : auto)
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
            const asked = event.currentTarget.closest("article")?.querySelector("[data-approval], [data-clarification]")
            asked?.scrollIntoView({ block: "nearest" })
            return
          }
          if (targetsPostWrite) {
            setPostOpen(!postOpen)
            if (!postOpen) {
              const panel = event.currentTarget.closest("article")?.querySelector("[data-post-write-panel]")
              requestAnimationFrame(() => panel?.scrollIntoView({ block: "nearest" }))
            }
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
