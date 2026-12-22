// The agent runs the next reply would start, in the preview of its request: how each calls its
// tools, what its first request offers, and what stops it (`DraftRequest.runs`). A plan, not a
// record: the turn plans again when it's sent.
import type { NextRunOffer } from "@dreamspan/shared/inspectorApi.ts"
import { Alert } from "../../../ui/Surface.tsx"
import { JavaScriptModeRow, JavaScriptOfferCard } from "./JavaScriptOffer.tsx"
import { RequestTools, toolsForRequest, toolTokens } from "./RequestTools.tsx"

type Runs = ReadonlyArray<NextRunOffer> | undefined

const WHEN = {
  before: "Runs before the reply",
  reply: "Writes the reply",
  after: "Runs after the reply",
  background: "Runs in the background"
} as const

/** The run that writes the reply: the one whose messages the preview shows. */
export const replyRun = (runs: Runs) => runs?.find(({ stage }) => stage === undefined || stage.when === "reply")

const counted = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`

/** A run's facts, as rows of a definition list. */
export function NextRunRows({ run }: { run: NextRunOffer }) {
  const tools = toolsForRequest(run.toolDeclarations)
  return (
    <>
      {run.javaScript && <JavaScriptModeRow offer={run.javaScript} planned={run} />}
      {tools && (
        <>
          <dt className="text-muted">Tools</dt>
          <dd className="tabular-nums">
            {tools.length === 0
              ? "None"
              : `${counted(tools.length, "definition")}, about ${counted(toolTokens(tools), "token")} in the first request`}
            {run.loadsTools && <span className="text-muted">. Tools that are loaded add to this.</span>}
          </dd>
        </>
      )}
      {run.addsToolRun && (
        <>
          <dt className="text-muted">Reply</dt>
          <dd>
            JavaScript makes this plain reply a tool run: the preset’s prefill isn’t sent, and the reply follows the
            output contract.
          </dd>
        </>
      )}
    </>
  )
}

/** A run's offer to scripts, then every definition of its first request. */
export function NextRunTools({ run }: { run: NextRunOffer }) {
  return (
    <>
      {run.javaScript && (
        <JavaScriptOfferCard
          offer={run.javaScript}
          declarations={run.toolDeclarations}
          attempts={run.toolDeclarations ? [{ id: run.toolDeclarations.latest, label: "First request" }] : []}
          planned={run}
        />
      )}
      <RequestTools tools={toolsForRequest(run.toolDeclarations) ?? []} />
    </>
  )
}

/** What can't start as it's set up: the turn, or only a background stage. */
export function NextRunProblems({ runs }: { runs: Runs }) {
  const refused = (runs ?? []).filter((run) => run.refused !== undefined)
  const background = refused.filter((run) => run.stage?.when === "background")
  const list = (of: ReadonlyArray<NextRunOffer>) => (
    <ul className="list-disc pl-5">
      {of.map((run, i) => (
        <li key={run.stage?.id ?? i}>
          {run.stage && `Stage “${run.stage.name}”: `}
          {run.refused}
        </li>
      ))}
    </ul>
  )
  const turn = refused.filter((run) => !background.includes(run))
  return (
    <>
      {turn.length > 0 && (
        <Alert tone="danger" title="This reply can’t be sent as it’s set up">
          {list(turn)}
        </Alert>
      )}
      {background.length > 0 && (
        <Alert tone="warning" title="A background stage can’t run as it’s set up">
          {list(background)}
        </Alert>
      )}
    </>
  )
}

/** The turn's other stages. Their messages come from the turn itself, so only their tools are known. */
export function NextStages({ runs }: { runs: Runs }) {
  const reply = replyRun(runs)
  const others = (runs ?? []).filter((run) => run !== reply && run.stage && run.refused === undefined)
  if (others.length === 0) return null
  return (
    <section aria-label="Other stages" className="flex flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">Other stages</h2>
        <p className="text-sm text-muted">Their messages depend on the turn, so only their tools are shown.</p>
      </div>
      {others.map((run) => (
        <section key={run.stage!.id} aria-label={run.stage!.name} className="flex min-w-0 flex-col gap-2">
          <h3 className="text-sm font-semibold [overflow-wrap:anywhere]">{run.stage!.name}</h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm [&_dd]:break-words">
            <dt className="text-muted">When</dt>
            <dd>{WHEN[run.stage!.when]}</dd>
            <NextRunRows run={run} />
          </dl>
          <NextRunTools run={run} />
        </section>
      ))}
    </section>
  )
}
