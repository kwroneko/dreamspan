// What a script did with `scratch` (spec/JAVASCRIPT.md §8): the keys it read, missed and changed,
// whether its changes were kept, and why the store was emptied. Values are never recorded. While the
// agent's run is live, what it keeps now can be looked at on request.
//
// Those values are shown only as fresh as an answer of the server's: read again every moment, and
// gone at once when the connection drops, the page is hidden, a read fails or no answer comes.
import type { ScratchReport, ScratchReset, ScriptDetails } from "@dreamspan/shared/scriptDetails.ts"
import type { ScriptDetail, StepScratch } from "@dreamspan/shared/scriptSteps.ts"
import { useEffect, useId, useRef, useState } from "react"
import { Button } from "../../../ui/Button.tsx"
import { Tooltip } from "../../../ui/Tooltip.tsx"
import { bytesLabel } from "../../mcp/data.ts"
import { SCRIPT_POLL_MS, type ScriptSectionProps } from "./scripts.ts"
import { Code, heading } from "./scriptParts.tsx"

/** Without a newer answer for this long, what the last one showed may be gone: it is hidden. */
export const SCRATCH_STALE_MS = 5000

const RESETS: Record<ScratchReset["reason"], string> = {
  ended: "the agent finished",
  stopped: "the agent was stopped",
  resumed: "the reply was resumed",
  edited: "an earlier step was edited",
  permissions: "what the agent may use was reduced",
  restarted: "the server restarted"
}
const DISCARDS: Record<NonNullable<ScratchReport["discarded"]>, string> = {
  failed: "the script didn’t finish properly",
  cleared: "everything kept was cleared meanwhile",
  superseded: "another script changed it first",
  expired: "later scripts finished before they were saved",
  memory: "the server had no memory left for them",
  foreign: "they didn’t belong to this agent’s data"
}

/** "Cleared because the agent finished. 3 keys were lost." */
export const clearedText = ({ reason, keys }: Pick<ScratchReset, "reason" | "keys">, when = "Cleared") =>
  `${when} because ${RESETS[reason]}.${
    keys === null
      ? " Everything kept before was lost."
      : keys === 0
        ? ""
        : keys === 1
          ? " 1 key was lost."
          : ` ${keys} keys were lost.`
  }`

/** What became of a script's changes. Null when it made none. */
export const outcomeOf = (
  { outcome, discarded }: Pick<ScratchReport, "outcome" | "discarded">,
  { status, runLive }: Pick<ScriptDetail, "status" | "runLive">
): string | null => {
  if (outcome === "none") return null
  if (outcome === "committed") return "Its changes were kept."
  if (outcome === "discarded") return `Its changes weren’t kept: ${DISCARDS[discarded ?? "failed"]}.`
  if (status === "running") return "Its changes are kept once it finishes."
  return runLive ? "Its changes aren’t kept yet." : "Whether its changes were kept wasn’t recorded."
}

const used = ({ scratch, scratchResets }: ScriptDetails) =>
  scratchResets.length > 0 ||
  (scratch !== null &&
    (scratch.outcome !== "none" || scratch.reset !== undefined || scratch.read.length + scratch.missing.length > 0))

export function ScriptScratch({ script, version, session }: ScriptSectionProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const { details } = script
  // One still running hasn't reported yet, but its agent may keep something.
  if (!details || !(used(details) || (script.status === "running" && script.scratchLive))) return null
  const { scratch: report, scratchResets: resets } = details
  const outcome = report && outcomeOf(report, script)
  // One that came while it ran is on record both ways.
  const earlier =
    report?.reset && !(report.discarded === "cleared" && resets.some(({ reason }) => reason === report.reset!.reason))
      ? report.reset
      : undefined
  const changed = (action: ScratchReport["changes"][number]["action"]) =>
    report?.changes.filter((change) => change.action === action) ?? []
  return (
    <section aria-label="Scratch" className="flex flex-col gap-1" data-script-scratch={report?.outcome ?? ""}>
      <h4 className={heading}>Kept between scripts</h4>
      {earlier && <p className="text-muted">{clearedText(earlier, "Cleared earlier")}</p>}
      <Keys label="Read" keys={report?.read ?? []} />
      <Keys label="Not there" keys={report?.missing.map((key) => ({ key })) ?? []} />
      <Keys label="Added" keys={changed("added")} />
      <Keys label="Replaced" keys={changed("replaced")} />
      <Keys label="Deleted" keys={changed("deleted")} />
      {report?.truncated && <p className="text-muted">Not every key is listed.</p>}
      {report?.partial && <p className="text-muted">The script was cut off, so it may have done more.</p>}
      {outcome && <p className={report?.outcome === "discarded" ? "text-warning" : "text-muted"}>{outcome}</p>}
      {resets.map((reset, i) => (
        <p key={i} className="text-muted" data-scratch-reset={reset.reason}>
          {clearedText(reset)}
        </p>
      ))}
      {script.scratchLive && (
        <div>
          <Button
            size="chip"
            variant="ghost"
            aria-expanded={open}
            aria-controls={id}
            hint={open ? "Hides the values." : "Shows the values the agent keeps at the moment, until it finishes."}
            onClick={() => setOpen(!open)}
          >
            {open ? "Hide what’s kept now" : "Show what’s kept now"}
          </Button>
        </div>
      )}
      {open && script.scratchLive && (
        <div id={id}>
          <KeptNow key={script.id} script={script} version={version} session={session} />
        </div>
      )}
    </section>
  )
}

function Keys({
  label,
  keys
}: {
  label: string
  keys: ReadonlyArray<{ readonly key: string; readonly bytes?: number }>
}) {
  if (keys.length === 0) return null
  return (
    <p className="[overflow-wrap:anywhere]">
      <span className="text-muted">{label}: </span>
      {keys.map(({ key, bytes }, i) => (
        <span key={key}>
          {i > 0 && ", "}
          <span className="font-mono text-text">{key}</span>
          {bytes !== undefined && <span className="text-muted"> ({bytesLabel(bytes)})</span>}
        </span>
      ))}
    </p>
  )
}

/** `gone`: the run is over. Null while nothing recent enough is known. */
type Now = StepScratch | "gone" | "failed" | null

function useKeptNow({ script, version, session }: Omit<ScriptSectionProps, "step">, key: string | null): Now {
  const [now, setNow] = useState<Now>(null)
  const freshUntil = useRef(0)
  const scriptId = script.id
  useEffect(() => {
    let turn = 0
    let next: ReturnType<typeof setTimeout> | undefined
    const expire = () => setTimeout(() => setNow(null), Math.max(0, freshUntil.current - Date.now()))
    // The keys another key's read left showing keep their own limit.
    let stale: ReturnType<typeof setTimeout> | undefined = expire()
    const pause = () => {
      // An answer still on its way is from before, and shows nothing.
      turn++
      clearTimeout(next)
      clearTimeout(stale)
    }
    const hide = () => {
      pause()
      setNow(null)
    }
    const read = () => {
      const mine = ++turn
      clearTimeout(next)
      void session
        .call((client) =>
          client("GetStepScratch", { versionId: version.id, scriptId, ...(key === null ? {} : { key }) })
        )
        .then((result) => {
          if (mine !== turn) return
          clearTimeout(stale)
          setNow(result.ok ? (result.value ?? "gone") : "failed")
          if (result.ok && result.value === null) return
          if (result.ok) {
            freshUntil.current = Date.now() + SCRATCH_STALE_MS
            stale = expire()
          }
          next = setTimeout(read, result.ok ? SCRIPT_POLL_MS : 3 * SCRIPT_POLL_MS)
        })
    }
    const seen = () => (document.hidden ? hide() : read())
    if (!document.hidden) read()
    window.addEventListener("rp:disconnected", hide)
    window.addEventListener("rp:connected", seen)
    document.addEventListener("visibilitychange", seen)
    return () => {
      pause()
      window.removeEventListener("rp:disconnected", hide)
      window.removeEventListener("rp:connected", seen)
      document.removeEventListener("visibilitychange", seen)
      // Chosen again later, a key shows only what is read then.
      setNow((last) => (last !== null && typeof last === "object" ? { ...last, value: null } : last))
    }
  }, [session, version.id, scriptId, key])
  return now
}

function KeptNow(props: Omit<ScriptSectionProps, "step">) {
  const [key, setKey] = useState<string | null>(null)
  const now = useKeptNow(props, key)
  if (now === null) return <p className="text-muted">Reading what’s kept…</p>
  if (now === "gone") return <p className="text-muted">Nothing is kept any more.</p>
  if (now === "failed")
    return (
      <p role="alert" className="text-danger">
        It couldn’t be read. Trying again…
      </p>
    )
  if (now.entries.length === 0)
    return <p className="text-muted">Nothing is kept now.{now.reset && ` ${clearedText(now.reset)}`}</p>
  return (
    <div className="flex flex-col gap-1" data-scratch-now="">
      <p className="text-muted">
        {bytesLabel(now.bytes)} of {bytesLabel(now.maxBytes)}. Click a key to see its value.
      </p>
      <ul className="flex max-h-64 flex-col gap-0.5 overflow-auto" aria-label="Kept now">
        {now.entries.map((entry) => (
          <li key={entry.key}>
            <Tooltip label={entry.key === key ? "Hides its value." : "Shows its value."}>
              <button
                type="button"
                aria-expanded={entry.key === key}
                onClick={() => setKey(entry.key === key ? null : entry.key)}
                className="rounded-md px-1 py-0.5 text-left outline-none [overflow-wrap:anywhere] hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus"
              >
                <span className="font-mono text-text">{entry.key}</span>{" "}
                <span className="text-muted">{bytesLabel(entry.bytes)}</span>
              </button>
            </Tooltip>
            {entry.key === key &&
              (now.value?.key === key ? (
                <>
                  <Code text={now.value.text} />
                  {now.value.truncated && <p className="text-muted">Only the start is shown.</p>}
                </>
              ) : (
                <p className="text-muted">Reading its value…</p>
              ))}
          </li>
        ))}
      </ul>
    </div>
  )
}
