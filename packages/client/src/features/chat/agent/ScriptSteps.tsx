// A `run_js` call in Steps (spec/JAVASCRIPT.md §7): one collapsed row with its calls' counts, its
// time and the start of its result. Opened, it shows the code, then the calls the code made as the
// same rows a direct call has, with their answers, changes, images and subagents, then the result.
// A call that asks the user shows while the row is folded, with the code it comes from beside it.
//
// The rows come from the script journal, never from the transcript, so what the model was really
// sent stays the inspector's to show. They sit inside the Steps panel and are read once it is open,
// so spoiler-safe mode, which keeps that panel folded, covers the script and its calls as one.
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { ScriptCallView, ScriptDetail } from "@dreamspan/shared/scriptSteps.ts"
import type { Version } from "@dreamspan/shared/chat.ts"
import { Option } from "effect"
import { AsyncResult, Atom } from "effect/reactivity"
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react"
import { Button } from "../../../ui/Button.tsx"
import { ContentImage } from "../../../ui/ContentImage.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { mediaUrl } from "../../../ui/mediaImage.ts"
import { usePortraitViewer } from "../../../ui/Portrait.tsx"
import { Spinner } from "../../../ui/Spinner.tsx"
import { Disclosure } from "../../../ui/Surface.tsx"
import { Tooltip } from "../../../ui/Tooltip.tsx"
import { attachmentPicture } from "../attachmentPictures.ts"
import { bytesLabel } from "../../mcp/data.ts"
import { storedStepsRevision, type ChatSession } from "../session.ts"
import {
  atWork,
  callerOf,
  framePath,
  placed,
  readSoon,
  SCRIPT_POLL_MS,
  scriptDetailAtom,
  scriptEnd,
  scriptFacts,
  scriptOf,
  type ScriptSectionProps,
  scriptStamp,
  StepRunContext,
  tookText,
  useScriptSections,
  versionScriptsAtom,
  waits
} from "./scripts.ts"
import { AskingFunction } from "./ScriptFunctions.tsx"
import { Code, Ended, heading } from "./scriptParts.tsx"
import { PlainStepRow } from "./Steps.tsx"
import { useStepActions } from "./stepActions.ts"
import { excerpt } from "./steps.ts"
import { cleanToolResultDisplay } from "./toolDisplay.ts"

type ToolStep = Extract<RolloutStep, { kind: "tool" }>

/** Nothing asked for yet. */
const unread = Atom.make(AsyncResult.initial<ScriptDetail, never>())

/** Reads after a run's end, for a scratch reset that is recorded just after it. */
const LAST_READS = 2

/**
 * The step's script: read again when the step changes, and every so often while it runs. `open`: one
 * that used scratch is followed until its run has ended, since that is settled and cleared later.
 */
function useStepScript(version: Version, step: ToolStep, open: boolean) {
  const registry = useContext(RegistryContext)
  const atom = versionScriptsAtom(version.id)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const run = useContext(StepRunContext)
  const revision = useAtomValue(storedStepsRevision(version.id))
  // One failed read keeps what the last one showed.
  const scripts = Option.getOrNull(AsyncResult.value(result))
  const script = scripts && scriptOf(scripts, step, run)
  const missing = scripts !== null && script === null
  // What a call says of its progress, several times a second, changes nothing in the list.
  const seen = `${step.status}:${step.approval?.toolCallId ?? ""}:${step.subagent?.status ?? ""}:${revision}`
  const last = useRef<string | null>(null)
  useEffect(() => {
    const before = last.current
    last.current = seen
    // Another row's earlier read may be older than this script.
    if (before === null ? missing : before !== seen) readSoon(`scripts ${version.id}`, refresh)
  }, [seen, missing, refresh, version.id])
  const live =
    step.status === "running" ||
    step.status === "waiting" ||
    script?.status === "running" ||
    // Its detached subagents work on after it.
    (script?.working ?? 0) > 0
  const follows = open && script?.scratch === true
  const following = follows && script.runLive
  useEffect(() => {
    // It may have been cleared while the row was folded, when nothing asked.
    if (follows) readSoon(`scripts ${version.id}`, refresh)
  }, [follows, refresh, version.id])
  const left = useRef(0)
  useEffect(() => {
    // After the last read ends, so a slow connection still gets one through.
    if (result.waiting) return
    if (following) left.current = LAST_READS
    else if (!live) {
      if (!follows || left.current === 0) return
      left.current--
    }
    // One read serves every script of the reply: the first row whose time is up asks for it.
    const read = () => {
      if (!registry.get(atom).waiting) refresh()
    }
    const timer = setTimeout(read, AsyncResult.isFailure(result) ? 3 * SCRIPT_POLL_MS : SCRIPT_POLL_MS)
    return () => clearTimeout(timer)
  }, [live, follows, following, result, refresh, registry, atom])
  return { script, missing, failed: AsyncResult.isFailure(result) && scripts === null, refresh }
}

/**
 * The opened script, read again when a call of it was made, asked or ended, and after a failed read.
 * What an earlier read showed stays, with the failure said beside it.
 */
function useScriptDetail(version: Version, script: ReturnType<typeof scriptOf>, step: ToolStep, wanted: boolean) {
  const atom = wanted && script ? scriptDetailAtom(`${version.id} ${script.id}`) : unread
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const detail = Option.getOrNull(AsyncResult.value(result))
  const failed = AsyncResult.isFailure(result)
  const stamp = wanted && script ? scriptStamp(script) : null
  // The live step hears of a question or subagent before the list does.
  const seen =
    stamp &&
    `${stamp} ${step.approval?.toolCallId ?? ""} ${step.subagent?.rolloutId ?? ""}:${step.subagent?.status ?? ""}`
  // One read while the row was open before may be older than the script is now.
  const behind = stamp !== null && detail !== null && scriptStamp(detail) !== stamp
  const last = useRef<string | null>(null)
  useEffect(() => {
    const before = last.current
    last.current = seen
    if (seen !== null && (before === null ? behind : before !== seen)) refresh()
  }, [seen, behind, refresh])
  // A subagent at work changes nothing the script counts.
  const delegating = detail?.calls.some((call) => atWork(call.step.subagent)) ?? false
  useEffect(() => {
    if (result.waiting || !(failed || delegating)) return
    const timer = setTimeout(refresh, failed ? 3 * SCRIPT_POLL_MS : SCRIPT_POLL_MS)
    return () => clearTimeout(timer)
  }, [failed, delegating, result, refresh])
  return { detail, failed, refresh }
}

/** The code as the step has it, before its script is read. */
const submitted = (args: unknown) => {
  const code = (args as { readonly code?: unknown } | null | undefined)?.code
  return typeof code === "string" && code !== "" ? code : null
}

function Unreadable({ retry }: { retry: () => void }) {
  return (
    <p role="alert" className="ml-5 flex flex-wrap items-center gap-2 text-xs text-danger">
      The script couldn’t be read.
      <Button size="chip" variant="ghost" hint="Reads the script and its calls again." onClick={retry}>
        Try again
      </Button>
    </p>
  )
}

export function ScriptRow({
  step,
  index,
  version,
  session,
  plain
}: {
  step: ToolStep
  index: number
  version: Version
  session: ChatSession
  /** The step as any other tool's: where no script was recorded, its code and result are all there is. */
  plain: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const actions = useStepActions()
  const sections = useScriptSections()
  const { script, missing, failed, refresh } = useStepScript(version, step, open)
  const asks = (script?.counts.waiting ?? 0) > 0
  const read = useScriptDetail(
    version,
    script,
    step,
    open || asks || step.status === "waiting" || step.subagent?.status === "waiting"
  )
  // A run refuses a call before its script starts, and older runs had no journal.
  if (missing && step.status !== "running" && step.status !== "waiting") return plain
  if (failed)
    return (
      <>
        {plain}
        <li>
          <Unreadable retry={refresh} />
        </li>
      </>
    )

  const end = script ? scriptEnd(script.status) : null
  const result = cleanToolResultDisplay(step.result ?? script?.preview ?? "").text
  const now = placed(step, read.detail?.calls ?? [], { asking: asks && !read.failed, open })
  const detail = read.detail && { ...read.detail, calls: now.calls }
  const asking = now.calls.filter(waits)
  // Shown on this row only while the call it belongs to isn't read yet.
  const own = now.own
  const ownAsks = own.approval !== undefined || own.subagent?.status === "waiting"
  const waiting = asks || own.status === "waiting" || asking.length > 0 || ownAsks
  const source = detail?.source ?? submitted(step.args)
  return (
    <li
      className="flex flex-col gap-1"
      data-step="tool"
      data-step-index={index}
      data-script={script?.id}
      data-script-status={script?.status}
    >
      <div className="flex min-w-0 items-start gap-1.5 text-xs">
        <Tooltip label={open ? "Hides the code and what it did." : "Shows the code and each call it made."}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
            className="-ml-1 flex min-w-0 items-start gap-1.5 rounded-md px-1 py-0.5 text-left text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Icon name={open ? "down" : "right"} size={14} className="mt-px" />
            <Icon name="code" size={14} className="mt-px" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-medium text-text">{step.label}</span>
              {script && <span data-script-facts=""> {scriptFacts(script)}</span>}
              {!open && result.trim() !== "" && <span className="block text-muted">{excerpt(result)}</span>}
              {step.status === "running" && step.progress && (
                <span className="block text-muted" data-step-progress aria-live="polite">
                  {step.progress}
                </span>
              )}
            </span>
          </button>
        </Tooltip>
        <span className="mt-0.5 ml-auto flex shrink-0 items-center gap-1" data-step-status={step.status}>
          {waiting ? (
            <>
              <Icon name="help" size={14} className="text-warning" />
              <span className="sr-only">Waiting for you</span>
            </>
          ) : end === null && own.status === "running" ? (
            <>
              <Spinner className="size-3.5" />
              <span className="sr-only">Running</span>
            </>
          ) : (
            <Ended
              text={end?.text ?? (step.status === "done" ? "Done" : "Failed")}
              done={end?.done ?? step.status === "done"}
            />
          )}
        </span>
      </div>
      {!open && (asking.length > 0 || ownAsks) && (
        <div className="ml-5 flex flex-col gap-1.5" data-script-asking={script?.id ?? step.id}>
          {source !== null && (
            <Disclosure title="The code this comes from" hint="Shows the whole script this call is part of.">
              <Code text={source} />
            </Disclosure>
          )}
          {detail && asking.length > 0 && (
            <Calls calls={asking} script={detail} version={version} session={session} label="What it asks" />
          )}
        </div>
      )}
      {open && (
        <div id={id} className="ml-5 flex flex-col gap-2 border-l-2 border-border pl-3 text-xs">
          {detail
            ? sections.map((section) => (
                <section.component key={section.id} script={detail} step={step} version={version} session={session} />
              ))
            : !read.failed && <p className="text-muted">Loading the script…</p>}
        </div>
      )}
      {read.failed && <Unreadable retry={read.refresh} />}
      {actions.map((action) => (
        <action.component
          key={action.id}
          step={own}
          version={version}
          session={session}
          {...(script ? { script: { id: script.id, changes: script.changes } } : {})}
        />
      ))}
    </li>
  )
}

/** The code as it was submitted. */
export function ScriptCode({ script }: ScriptSectionProps) {
  return (
    <section aria-label="Code" className="flex flex-col gap-0.5">
      <h4 className={heading}>Code</h4>
      <Code text={script.source} />
    </section>
  )
}

/** Every call, in the order the code made them, whichever finished first. */
export function ScriptCalls({ script, version, session }: ScriptSectionProps) {
  return (
    <section aria-label="Calls" className="flex flex-col gap-0.5">
      <h4 className={heading}>{script.calls.length === 0 ? "It made no calls" : "What it did"}</h4>
      {script.calls.length > 0 && (
        <Calls calls={script.calls} script={script} version={version} session={session} label="Calls the code made" />
      )}
    </section>
  )
}

function Calls({
  calls,
  script,
  version,
  session,
  label
}: {
  calls: ReadonlyArray<ScriptCallView>
  script: ScriptDetail
  version: Version
  session: ChatSession
  label: string
}) {
  return (
    <ol className="flex flex-col gap-1" aria-label={label}>
      {calls.map((call) => (
        <Call
          key={call.step.id}
          call={call}
          index={script.calls.findIndex((one) => one.step.id === call.step.id)}
          script={script}
          version={version}
          session={session}
        />
      ))}
    </ol>
  )
}

function Call({
  call: read,
  index,
  script,
  version,
  session
}: {
  call: ScriptCallView
  index: number
  script: ScriptDetail
  version: Version
  session: ChatSession
}) {
  const [wanted, setWanted] = useState(0)
  const [got, setGot] = useState<{ readonly key: string; readonly call: ScriptCallView | null } | null>(null)
  const callId = read.step.id
  const settled = read.outcome !== null
  // Asked again once the call has ended: what was read before then lacks its result.
  const key = `${script.id} ${callId} ${settled} ${wanted}`
  useEffect(() => {
    if (wanted === 0) return
    let current = true
    void session
      .call((client) => client("GetStepScript", { versionId: version.id, scriptId: script.id, callId }))
      .then((result) => {
        if (current) setGot({ key, call: result.ok ? (result.value.calls[0] ?? null) : null })
      })
    return () => {
      current = false
    }
  }, [wanted, key, session, version.id, script.id, callId])
  const whole = got?.call && (got.call.outcome !== null || !settled) ? got.call : null
  const loading = wanted > 0 && got?.key !== key
  const failed = wanted > 0 && !loading && whole === null
  // The uncut bodies, with everything else as last read.
  const { result: cut, ...rest } = read.step
  const result = whole ? whole.step.result : cut
  const step = { ...rest, ...(whole ? { args: whole.step.args } : {}), ...(result === undefined ? {} : { result }) }
  const data = whole ? whole.data : read.data
  const functions = script.details?.functions ?? []
  const frame = callerOf(functions, callId)
  const facts = [
    ...(frame === undefined ? [] : [`Called by ${framePath(functions, frame).join(" › ")}`]),
    ...(read.ms !== null && read.ms >= 1000 ? [tookText(read.ms)] : []),
    ...(read.approval === "used" || read.approval === "allowed"
      ? ["You allowed it"]
      : read.approval === "denied"
        ? ["You declined it"]
        : []),
    ...(read.loads.length > 0 ? [`Loaded ${read.loads.join(", ")}`] : []),
    ...(read.droppedArgsBytes === undefined
      ? []
      : [`Its arguments (${bytesLabel(read.droppedArgsBytes)}) were too large to keep`]),
    ...(read.truncated ? ["Only the start of its result was kept"] : [])
  ]
  return (
    <PlainStepRow
      step={step}
      index={index}
      version={version}
      session={session}
      call={read}
      script={{ id: script.id, changes: script.changes, effects: script.calls.flatMap((call) => call.effects) }}
    >
      {(facts.length > 0 || (read.error && read.outcome !== "completed")) && (
        <div className="ml-5 text-xs text-muted [overflow-wrap:anywhere]">
          {read.error && read.outcome !== "completed" && <p className="text-text">{read.error.message}</p>}
          {facts.length > 0 && <p>{facts.join(" · ")}</p>}
        </div>
      )}
      {frame !== undefined && waits(read) && (
        <AskingFunction frame={frame} functions={functions} script={script} version={version} session={session} />
      )}
      {data !== undefined && (
        <Disclosure className="ml-5" title="Data" hint="Shows the structured value the code got from this call." lazy>
          <Code text={data} />
        </Disclosure>
      )}
      {read.clipped && whole === null && (
        <span className="ml-5 flex flex-wrap items-center gap-2 text-xs text-muted">
          <Button
            size="chip"
            variant="ghost"
            pending={loading}
            hint="This call’s arguments and result are long: loads the rest of them."
            onClick={() => setWanted(wanted + 1)}
          >
            Show all of it
          </Button>
          {failed && (
            <span role="alert" className="text-danger">
              It couldn’t be read. Try again.
            </span>
          )}
        </span>
      )}
      <Images media={read.media} label={`Images from ${read.step.label}`} />
    </PlainStepRow>
  )
}

function Images({ media, label }: { media: ScriptCallView["media"]; label: string }) {
  const viewer = usePortraitViewer()
  if (media.length === 0) return null
  const gone = media.filter((image) => !image.available).length
  return (
    <div className="ml-5 flex flex-wrap items-center gap-1.5 text-xs text-muted" role="group" aria-label={label}>
      {media.map(
        (image, i) =>
          image.available && (
            <button
              key={image.id}
              type="button"
              aria-label={`Open image ${i + 1}`}
              onClick={() => viewer?.open(attachmentPicture(image.id, `Image ${i + 1}`))}
              className="rounded-md border border-border outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <ContentImage
                src={mediaUrl(image.id, 208)}
                alt=""
                loading="lazy"
                className="max-h-24 max-w-full rounded-md object-contain"
              />
            </button>
          )
      )}
      {gone > 0 && <span>{gone === 1 ? "1 image is no longer kept" : `${gone} images are no longer kept`}</span>}
    </div>
  )
}

/** The images the code chose to show the model. */
export function ScriptImages({ script }: ScriptSectionProps) {
  if (script.media.length === 0) return null
  return (
    <section aria-label="Images shown to the model" className="flex flex-col gap-0.5">
      <h4 className={heading}>Shown to the model</h4>
      <Images media={script.media} label="Images shown to the model" />
    </section>
  )
}

/** What the script gave back, or how it failed: the calls above it stand either way. */
export function ScriptResultSection({ script }: ScriptSectionProps) {
  const text = script.result === null ? "" : cleanToolResultDisplay(script.result.text).text
  if (script.result === null && script.error === null) return null
  return (
    <section aria-label="Result" className="flex flex-col gap-0.5">
      <h4 className={heading}>Result</h4>
      {script.error && <p className="text-danger [overflow-wrap:anywhere]">{script.error.message}</p>}
      {text.trim() !== "" && <Code text={text} />}
      {text.trim() === "" && script.error === null && <p className="text-muted">It returned nothing.</p>}
    </section>
  )
}
