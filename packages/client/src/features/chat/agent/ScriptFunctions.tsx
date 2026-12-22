// What a script printed, and the stored functions it ran (spec/JAVASCRIPT.md §§4, 9): each call of a
// function under the one that called it, with the calls its own code made and, on request, the exact
// revision's code. Sections of an opened script, so spoiler-safe mode covers them with it.
import type { ScriptDetails } from "@dreamspan/shared/scriptDetails.ts"
import type { ScriptDetail, StepFunction } from "@dreamspan/shared/scriptSteps.ts"
import type { Version } from "@dreamspan/shared/chat.ts"
import { useEffect, useState } from "react"
import { Button } from "../../../ui/Button.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { Spinner } from "../../../ui/Spinner.tsx"
import { Disclosure } from "../../../ui/Surface.tsx"
import type { ChatSession } from "../session.ts"
import { framePath, functionTree, listed, type ScriptSectionProps, tookText } from "./scripts.ts"
import { Code, Ended, heading } from "./scriptParts.tsx"

/** Function calls shown before the user asks for the rest: a loop can make hundreds. */
const SHOWN_FUNCTIONS = 20

/** What the code printed with `console`, as far as it was kept. */
export function ScriptLog({ script }: ScriptSectionProps) {
  const { logs = [], logsTruncated = false } = script.details ?? {}
  if (logs.length === 0 && !logsTruncated) return null
  return (
    <section aria-label="Log" className="flex flex-col gap-0.5">
      <h4 className={heading}>Log</h4>
      {logs.length > 0 && <Code text={logs.join("\n")} />}
      {logsTruncated && (
        <p className="text-muted">{logs.length > 0 ? "Only the start was kept." : "What it printed wasn’t kept."}</p>
      )}
    </section>
  )
}

interface Source {
  readonly script: Pick<ScriptDetail, "id">
  readonly version: Version
  readonly session: ChatSession
}

/** The function a frame ran, read when it is first shown. */
function FunctionSource({ script, version, session, frame }: Source & { frame: number }) {
  const [asked, setAsked] = useState(0)
  const [read, setRead] = useState<StepFunction | "erased" | "failed" | null>(null)
  useEffect(() => {
    let current = true
    void session
      .call((client) => client("GetStepFunction", { versionId: version.id, scriptId: script.id, frame }))
      .then((result) => {
        if (current) setRead(result.ok ? (result.value ?? "erased") : "failed")
      })
    return () => {
      current = false
    }
  }, [asked, session, version.id, script.id, frame])
  if (read === null) return <p className="text-muted">Loading its code…</p>
  if (read === "erased") return <p className="text-muted">This function was deleted for good, and its code with it.</p>
  if (read === "failed")
    return (
      <p role="alert" className="flex flex-wrap items-center gap-2 text-danger">
        Its code couldn’t be read.
        <Button
          size="chip"
          variant="ghost"
          hint="Reads the function’s code again."
          onClick={() => {
            setRead(null)
            setAsked(asked + 1)
          }}
        >
          Try again
        </Button>
      </p>
    )
  return (
    <div className="flex flex-col gap-1" data-function-revision={read.revisionId}>
      {read.definition.description !== "" && (
        <p className="text-muted [overflow-wrap:anywhere]">{read.definition.description}</p>
      )}
      <Code text={read.definition.body} />
      <p className="text-muted [overflow-wrap:anywhere]">
        Saved {new Date(read.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} ·
        revision <span className="font-mono">{read.revisionId}</span>
      </p>
    </div>
  )
}

/** Beside a call that asks the user: the function whose code wants it, beside the script's own code. */
export function AskingFunction({
  frame,
  functions,
  ...source
}: Source & { frame: number; functions: ScriptDetails["functions"] }) {
  const path = framePath(functions, frame)
  return (
    <Disclosure
      className="ml-5"
      title={`The function this comes from: ${path.at(-1) ?? ""}`}
      hint="Shows the code of the saved function that asks for this."
      lazy
    >
      <div className="flex flex-col gap-1 text-xs">
        {path.length > 1 && <p className="text-muted [overflow-wrap:anywhere]">Called as {path.join(" › ")}</p>}
        <FunctionSource {...source} frame={frame} />
      </div>
    </Disclosure>
  )
}

type Use = ScriptDetails["functions"][number]
const functionEnd = { completed: "Done", failed: "Failed", interrupted: "Didn’t finish" } as const

/** Every call of a stored function, under the one that called it. */
export function ScriptFunctions({ script, version, session }: ScriptSectionProps) {
  const [all, setAll] = useState(false)
  const functions = script.details?.functions ?? []
  if (functions.length === 0) return null
  const { order, under } = functionTree(functions)
  const shown = new Set((all ? order : order.slice(0, SHOWN_FUNCTIONS)).map((use) => use.frame))
  const labels = new Map(script.calls.map(({ step }) => [step.id, step.label]))
  const rows = (parent: number | null) => {
    const uses = (under.get(parent) ?? []).filter((use) => shown.has(use.frame))
    if (uses.length === 0) return null
    return (
      <ol
        className={parent === null ? "flex flex-col gap-1" : "ml-1.5 flex flex-col gap-1 border-l border-border pl-2.5"}
      >
        {uses.map((use) => (
          <li key={use.frame} className="flex flex-col gap-1" data-function={use.name} data-function-frame={use.frame}>
            <FunctionUse use={use} labels={labels} source={{ script, version, session }} />
            {rows(use.frame)}
          </li>
        ))}
      </ol>
    )
  }
  return (
    <section aria-label="Functions" className="flex flex-col gap-0.5">
      <h4 className={heading}>Saved functions it ran</h4>
      {rows(null)}
      {order.length > shown.size && (
        <div>
          <Button size="chip" variant="ghost" hint="Lists every call of a function." onClick={() => setAll(true)}>
            Show all {order.length}
          </Button>
        </div>
      )}
    </section>
  )
}

function FunctionUse({ use, labels, source }: { use: Use; labels: ReadonlyMap<string, string>; source: Source }) {
  // One closed with its script has no end of its own.
  const ms = use.endedAt === null || use.status === "interrupted" ? null : Math.max(0, use.endedAt - use.startedAt)
  const calls = use.callIds.flatMap((id) => labels.get(id) ?? [])
  return (
    <>
      <div className="flex min-w-0 items-start gap-1.5">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-mono text-text">{use.name}</span>
          {ms !== null && <span className="text-muted"> {tookText(Math.round(ms))}</span>}
          {calls.length > 0 && <span className="block text-muted">Its calls: {listed(calls)}</span>}
          {use.error && use.status !== "completed" && <span className="block text-text">{use.error.message}</span>}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1" data-function-status={use.status}>
          {use.status === "running" ? (
            <>
              <Spinner className="size-3.5" />
              <span className="sr-only">Running</span>
            </>
          ) : (
            <Ended text={functionEnd[use.status]} done={use.status === "completed"} />
          )}
        </span>
      </div>
      <Disclosure
        title={
          <span className="flex items-center gap-1">
            <Icon name="code" size={14} /> Its code
          </span>
        }
        hint="Shows the function exactly as it ran here."
        lazy
      >
        <FunctionSource {...source} frame={use.frame} />
      </Disclosure>
    </>
  )
}
