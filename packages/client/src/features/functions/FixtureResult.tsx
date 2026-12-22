// What a function's test gave (shared/functionTestApi.ts): how it ended, what it wrote to the
// console, and every call it made, in order, with those made inside other functions under them.
import type { FunctionTestResult, TestCall, TestExcerpt } from "@dreamspan/shared/functionTestApi.ts"
import { memo, useMemo, useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { Alert, Badge, Disclosure } from "../../ui/Surface.tsx"
import { callDepths, calledAs, laidOut } from "./fixtures.ts"

const FAILED: Record<Extract<FunctionTestResult["outcome"], { _tag: "Failed" }>["kind"], string> = {
  syntax: "The code can’t be read",
  schema: "The function’s schema can’t be used",
  input: "The input doesn’t match",
  result: "The result doesn’t match",
  limit: "The test went over a limit",
  error: "The code failed"
}

const sizeText = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KiB`)

interface ResultProps {
  readonly result: FunctionTestResult
  /** The function or the test was changed after it ran. */
  readonly outdated: boolean
  /** The call it had no result for has one now. */
  readonly supplied: boolean
  readonly addResult: (() => void) | undefined
}

function Excerpt({ label, excerpt, json = true }: { label: string; excerpt: TestExcerpt; json?: boolean }) {
  const text = useMemo(() => (json ? laidOut(excerpt) : excerpt.text), [excerpt, json])
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted">
        {label}
        {excerpt.cut && ` (the start of ${sizeText(excerpt.bytes)})`}
      </span>
      <pre
        tabIndex={0}
        aria-label={label}
        className="max-h-72 overflow-auto rounded-md border border-border bg-surface-raised p-2 font-mono text-xs whitespace-pre-wrap outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-focus"
      >
        {text}
      </pre>
    </div>
  )
}

function Outcome({ result, supplied, addResult }: Pick<ResultProps, "result" | "supplied" | "addResult">) {
  const { outcome, durationMs } = result
  switch (outcome._tag) {
    case "Returned":
      return (
        <>
          <Alert tone="success" title={`Finished in ${durationMs.toLocaleString()} ms`}>
            {outcome.value === null && "It returned nothing."}
          </Alert>
          {outcome.value && <Excerpt label="Returned" excerpt={outcome.value} />}
        </>
      )
    case "Failed": {
      const { at } = outcome
      return (
        <Alert tone="danger" title={FAILED[outcome.kind]}>
          <p className="whitespace-pre-wrap">{outcome.message}</p>
          {at && (
            <p className="mt-1 text-muted">
              {at.function === null ? "Line" : `fn.${at.function}, line`} {at.line}
              {at.column !== null && `, column ${at.column}`}
            </p>
          )}
        </Alert>
      )
    }
    case "MissingResult":
      return (
        <Alert
          tone="danger"
          title={`No result for call ${outcome.call} of ${calledAs("tools", outcome.tool)}`}
          actions={
            addResult && (
              <Button hint={`Adds an empty result for ${outcome.tool} above.`} onClick={addResult}>
                Add a result
              </Button>
            )
          }
        >
          {supplied
            ? "The test stopped there. That call has a result now: run it again."
            : "The test stopped there. Give that call a result, then run it again."}
        </Alert>
      )
  }
}

const STATUS: Record<TestCall["status"], { readonly label: string; readonly tone: "neutral" | "danger" | "warning" }> =
  {
    returned: { label: "Returned", tone: "neutral" },
    failed: { label: "Failed", tone: "danger" },
    missing: { label: "No result", tone: "danger" },
    unfinished: { label: "Not finished", tone: "warning" }
  }

function Call({ call, number, depth }: { call: TestCall; number: number; depth: number }) {
  const { label, tone } = STATUS[call.status]
  return (
    <li
      data-call={call.name}
      data-depth={depth}
      className="min-w-0 border-t border-border py-1.5 first:border-t-0"
      style={{ paddingInlineStart: `${Math.min(depth, 8)}rem` }}
    >
      <Disclosure
        lazy
        hint="Shows what the call was given and what it gave back."
        title={
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="tabular-nums">{number}.</span>
            <span className="min-w-0 font-mono text-text [overflow-wrap:anywhere]">
              {calledAs(call._tag === "Tool" ? "tools" : "fn", call.name)}
            </span>
            <Badge tone={tone}>{label}</Badge>
          </span>
        }
      >
        <Excerpt label="Given" excerpt={call.args} />
        {call.result && <Excerpt label="Gave back" excerpt={call.result} />}
        {call.status === "returned" && call.result === null && (
          <p className="text-sm text-muted">It returned nothing.</p>
        )}
      </Disclosure>
      {call.error !== null && (
        <p className="pb-1 pl-5 text-sm whitespace-pre-wrap text-danger [overflow-wrap:anywhere]">{call.error}</p>
      )}
    </li>
  )
}

const CALLS = 50

function Calls({ calls, callCount }: Pick<FunctionTestResult, "calls" | "callCount">) {
  const [limit, setLimit] = useState(CALLS)
  const depths = useMemo(() => callDepths(calls), [calls])
  if (callCount === 0) return <p className="text-sm text-muted">It called no tools or functions.</p>
  return (
    <section aria-label="Calls" className="flex min-w-0 flex-col gap-1">
      <h4 className="text-sm font-medium">
        {callCount === 1 ? "1 call" : `${callCount.toLocaleString()} calls, in order`}
      </h4>
      <ol className="flex min-w-0 flex-col">
        {calls.slice(0, limit).map((call, index) => (
          <Call key={index} call={call} number={index + 1} depth={depths[index]!} />
        ))}
      </ol>
      {calls.length > limit ? (
        <div>
          <Button variant="ghost" hint="Shows later calls." onClick={() => setLimit(limit + CALLS)}>
            Show more ({calls.length - limit})
          </Button>
        </div>
      ) : (
        callCount > calls.length && (
          <p className="text-sm text-muted">Only the first {calls.length.toLocaleString()} calls are kept.</p>
        )
      )}
    </section>
  )
}

// The boxes above change with every key typed; what a run gave doesn't.
const Given = memo(function Given({ result }: { result: FunctionTestResult }) {
  return (
    <>
      {result.logs.text !== "" && <Excerpt label="Console" excerpt={result.logs} json={false} />}
      <Calls calls={result.calls} callCount={result.callCount} />
    </>
  )
})

export function FixtureResult({ result, outdated, supplied, addResult }: ResultProps) {
  return (
    <section aria-label="Test result" className="flex min-w-0 flex-col gap-3">
      {outdated && (
        <p role="status" className="text-sm text-warning">
          Changed since this run. Run the test again to see what it does now.
        </p>
      )}
      <Outcome result={result} supplied={supplied} addResult={addResult} />
      <Given result={result} />
    </section>
  )
}
