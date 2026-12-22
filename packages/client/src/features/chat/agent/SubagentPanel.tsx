// A subagent under the `agent` call that started it (spec/SUBAGENTS.md §7): one collapsed row,
// "Subagent · Look things up · name", its model, "N steps · T s · $x" and its status. Opening it
// shows the task and the subagent's own steps, with the same rows (and answers to calls that ask
// first) as the reply's. Stop ends it alone, and the assistant carries on with what it had;
// Inspect opens its own run in the run inspector. A background subagent says so, its latest
// progress line shows under its facts, and one carried on by a message (`message_agent`) shows
// under that call's step, the same way (spec/SUBAGENTS.md §3.2, §4).
import type { SubagentRow, SubagentStatus } from "@dreamspan/shared/agent.ts"
import { Link } from "@tanstack/react-router"
import { useEffect, useId, useState } from "react"
import { ErrorAlert, useAction } from "../../../actions.tsx"
import { Button } from "../../../ui/Button.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { Spinner } from "../../../ui/Spinner.tsx"
import { Badge } from "../../../ui/Surface.tsx"
import { Tooltip } from "../../../ui/Tooltip.tsx"
import { FILES_PAGE } from "../../files/href.ts"
import { effortLabel } from "../../connections/ReasoningEffort.tsx"
import { formatCost } from "../versionMetrics.tsx"
import type { StepActionProps } from "./stepActions.ts"
import { StepRunContext } from "./scripts.ts"
import { StepRow } from "./Steps.tsx"
import { stepsText } from "./steps.ts"

const statusWords: Record<SubagentStatus, string> = {
  queued: "Queued",
  running: "Working",
  waiting: "Waiting for you",
  done: "Done",
  stopped: "Stopped",
  limit: "Stopped at its limit",
  failed: "Failed"
}

const statusTone = {
  queued: "neutral",
  running: "neutral",
  waiting: "warning",
  done: "success",
  stopped: "neutral",
  limit: "warning",
  failed: "danger"
} as const

/** "3 steps · 14 s · $0.012", as far as each is known; "cost unknown" once it ended unpriced. */
export const subagentFacts = (row: SubagentRow) =>
  [stepsText(row.count, row.ms), ...(row.cost ? [formatCost(row.cost)] : row.ms !== null ? ["cost unknown"] : [])].join(
    " · "
  )

/**
 * Its model as the row names it: "Same model · key", or the alias the assistant chose and the key;
 * then the reasoning effort its requests asked for, where they asked for one.
 */
const subagentModel = (row: SubagentRow) =>
  `${row.alias === "same" ? `Same model · ${row.model}` : `${row.alias} · ${row.model}`}${
    row.effort ? ` · ${effortLabel(row.effort)} effort` : ""
  }`

const isActive = (row: SubagentRow) => ["running", "waiting", "queued"].includes(row.status)

export function SubagentPanel(props: StepActionProps) {
  const row = props.step.subagent
  if (!row) return null
  // A script's row is read with the script, again and again while it works.
  return row.detached && isActive(row) && !props.script ? (
    <DetachedPanel key={row.rolloutId} {...props} initial={row} />
  ) : (
    <Panel {...props} row={row} />
  )
}

// The parent stream and its cached Steps may both have ended. Only poll while
// this row is mounted and the job is live. A failed refresh keeps Stop available.
function DetachedPanel({ initial, ...props }: StepActionProps & { initial: SubagentRow }) {
  const [row, setRow] = useState(initial)
  const {
    session,
    version: { id: versionId }
  } = props
  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const update = async () => {
      const result = await session.call((client) => client("GetRolloutSteps", { versionId }))
      if (closed) return
      if (result.ok) {
        const step = result.value.find((s) => s.kind === "tool" && s.subagent?.rolloutId === initial.rolloutId)
        if (step?.kind === "tool" && step.subagent) {
          setRow(step.subagent)
          if (!isActive(step.subagent)) return
        }
      }
      timer = setTimeout(update, result.ok ? 1500 : 5000)
    }
    void update()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [session, versionId, initial.rolloutId])
  return <Panel {...props} row={row} />
}

function Panel({ row, version, session }: StepActionProps & { row: SubagentRow }) {
  const [open, setOpen] = useState(false)
  const action = useAction()
  const id = useId()
  const live = isActive(row)
  // A call of its waiting for the user shows even while the row is folded (spec/SUBAGENTS.md §6.1).
  const asking = (row.steps ?? []).flatMap((child, i) =>
    child.kind === "tool" && child.status === "waiting" ? [{ child, i }] : []
  )
  const stop = () =>
    void action.run((client) => client("StopSubagent", { versionId: version.id, rolloutId: row.rolloutId }))
  return (
    <div
      className="ml-5 flex flex-col gap-1.5 rounded-md border border-border bg-surface p-2 text-xs"
      data-subagent={row.handle}
      data-subagent-status={row.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Tooltip
          label={`${row.typeExplanation ? `${row.typeExplanation} ` : ""}${open ? "Hides its task and steps." : "Shows its task and steps."}`}
        >
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
            className="flex min-w-0 flex-1 items-start gap-1.5 rounded-md px-1 py-0.5 text-left outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Icon name={open ? "down" : "right"} size={14} className="mt-px shrink-0 text-muted" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-medium text-text">Subagent</span>
              <span className="text-muted"> · {row.typeLabel}</span>
              {row.name && <span className="text-text"> · {row.name}</span>}
              <span className="block text-muted">
                {subagentModel(row)} · {subagentFacts(row)}
              </span>
              {row.detached && (
                <span className="block text-muted" data-subagent-detached="">
                  Detached · {row.handle} · {live ? "Can continue after this reply" : "Report in Steps"}
                </span>
              )}
              {row.background && (
                <span className="block text-muted" data-subagent-background="">
                  In the background
                </span>
              )}
              {row.forked && <span className="block text-muted">Started from this conversation</span>}
              {row.continued && <span className="block text-muted">Carried on with a message</span>}
              {row.resumed && <span className="block text-muted">Resumed where it stopped</span>}
              {row.folder && (
                <span className="block text-muted [overflow-wrap:anywhere]" data-subagent-folder="">
                  Works in {row.folder}
                </span>
              )}
              {row.copy && (
                <span
                  className="block text-muted [overflow-wrap:anywhere]"
                  data-subagent-copy={row.copy.kept === false ? "removed" : row.copy.kept ? "kept" : "working"}
                >
                  {row.copy.kept === false
                    ? "Its copy had no changes and was removed"
                    : `${row.copy.kept ? "Its copy" : "Works in its copy"}: ${row.copy.path}${row.copy.branch ? ` · branch ${row.copy.branch}` : ""}`}
                </span>
              )}
              {row.progress && (
                <span className="block text-text italic [overflow-wrap:anywhere]" data-subagent-progress="">
                  {row.progress}
                </span>
              )}
            </span>
          </button>
        </Tooltip>
        <span className="flex shrink-0 items-center gap-1.5">
          {live && <Spinner className="size-3.5" />}
          <Badge tone={statusTone[row.status]}>{statusWords[row.status]}</Badge>
          {live && (
            <Button
              variant="ghost"
              className="h-7 px-2 text-xs"
              pending={action.pending}
              hint={
                row.detached
                  ? "Stop this detached task."
                  : "Stops this subagent. The assistant gets what it has so far and carries on."
              }
              onClick={stop}
            >
              Stop
            </Button>
          )}
          {row.copy && row.copy.kept !== false && (
            <Tooltip label="Opens its copy in Files. Nothing in it is merged back on its own.">
              <Link
                to={FILES_PAGE}
                search={{ path: row.copy.path }}
                className="inline-flex h-7 items-center rounded-md px-2 text-xs text-muted hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none"
              >
                Open folder
              </Link>
            </Tooltip>
          )}
          <Tooltip label="Opens this subagent's own run: its instructions, tools, requests and costs.">
            <Link
              to="/chats/$chatId/context/$versionId"
              params={{ chatId: session.chatId, versionId: version.id }}
              search={{ subagent: row.rolloutId }}
              className="inline-flex h-7 items-center rounded-md px-2 text-xs text-muted hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none"
            >
              Inspect
            </Link>
          </Tooltip>
        </span>
      </div>
      {action.error && <ErrorAlert error={action.error} />}
      {!open && asking.length > 0 && (
        <div className="flex flex-col gap-1.5 pl-5" data-subagent-asking={row.handle}>
          <p className="font-medium text-text">{row.handle} is waiting for you</p>
          <StepRunContext.Provider value={row.rolloutId}>
            <ol className="flex flex-col gap-1" aria-label={`What ${row.handle} asks`}>
              {asking.map(({ child, i }) => (
                <StepRow key={i} step={child} index={i} version={version} session={session} />
              ))}
            </ol>
          </StepRunContext.Provider>
        </div>
      )}
      {open && (
        <div id={id} className="flex flex-col gap-1.5 pl-5">
          <p className="whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
            <span className="font-medium text-text">Task: </span>
            {row.task}
          </p>
          {row.detached && !live && (
            <p className="whitespace-pre-wrap text-text [overflow-wrap:anywhere]" data-subagent-report="">
              <span className="font-medium">{row.status === "done" ? "Report" : "Partial report"} </span>
              {row.report || "No report was written."}
            </p>
          )}
          {(row.steps ?? []).length === 0 ? (
            <p className="text-muted">{live ? "No steps yet." : "It took no steps."}</p>
          ) : (
            <StepRunContext.Provider value={row.rolloutId}>
              <ol className="flex flex-col gap-1" aria-label={`${row.handle}'s steps`}>
                {(row.steps ?? []).map((child, i) => (
                  <StepRow key={i} step={child} index={i} version={version} session={session} />
                ))}
              </ol>
            </StepRunContext.Provider>
          )}
        </div>
      )}
    </div>
  )
}
