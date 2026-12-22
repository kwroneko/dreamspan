// A function's revisions, newest first: who saved each, how it differs from the one in use, and,
// before it's put back or pinned, whether what it calls is there. Reading one never runs it.
import {
  type FunctionDefinition,
  type FunctionHistoryPage,
  type FunctionRevision,
  type FunctionRevisionId,
  type FunctionSourceView,
  functionUses
} from "@dreamspan/shared/functions.ts"
import { useMemo, useState } from "react"
import { type ActionResult, ErrorAlert } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { RevisionDiff } from "../../ui/RevisionDiff.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { type FunctionsContext, useLoaded } from "./data.ts"
import { definitionText } from "./definition.ts"
import { FunctionNeeds } from "./Needs.tsx"

type HistoryPage = typeof FunctionHistoryPage.Type

const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** Where a revision came from, in words. */
export const originText = (revision: Pick<FunctionRevision, "origin" | "copiedFromRevisionId" | "createdAt">) =>
  `${revision.copiedFromRevisionId === null ? "Saved" : "Copied from another function"} by ${
    revision.origin === "agent" ? "an agent" : "you"
  }, ${when(revision.createdAt)}`

export function FunctionHistory({
  ctx,
  place,
  name,
  agent = null,
  current,
  list,
  read,
  use
}: {
  ctx: FunctionsContext
  /** The function's place: what the reads are kept under. */
  place: string
  /** What it's called here. */
  name: string
  agent?: string | null
  /** The revision in use, which the others are compared with. */
  current: { readonly revisionId: FunctionRevisionId; readonly definition: FunctionDefinition }
  list: (offset: number) => Promise<ActionResult<HistoryPage>>
  read: (revisionId: FunctionRevisionId) => Promise<ActionResult<FunctionSourceView>>
  /** Puts an earlier revision in use; left out where that can't be done. */
  use?:
    | {
        readonly label: string
        readonly hint: string
        readonly pending: boolean
        readonly error: AppError | null
        readonly run: (revisionId: FunctionRevisionId) => void
      }
    | undefined
}) {
  const [pages, setPages] = useState(1)
  const [open, setOpen] = useState<FunctionRevisionId | null>(null)
  const history = useLoaded(place, `${ctx.version}:${pages}`, async (): Promise<ActionResult<HistoryPage>> => {
    const items: Array<FunctionRevision> = []
    let offset: number | null = 0
    for (let page = 0; page < pages && offset !== null; page++) {
      const result: ActionResult<HistoryPage> = await list(offset)
      if (!result.ok) return result
      items.push(...result.value.items)
      offset = result.value.nextOffset
    }
    return { ok: true, value: { items, nextOffset: offset } }
  })
  const retry = (
    <Button variant="ghost" hint="Reads the history again." onClick={() => void history.reload()}>
      Try again
    </Button>
  )
  if (history.value === undefined)
    return history.error ? (
      <ErrorAlert error={history.error} title="The history couldn’t be read" actions={retry} />
    ) : (
      <Loading label="Loading history…" />
    )
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ErrorAlert error={history.error} title="This history may be out of date" actions={retry} />
      <ol aria-label="Revisions" className="flex min-w-0 flex-col divide-y divide-border">
        {history.value.items.map((revision) => {
          const inUse = revision.revisionId === current.revisionId
          const shown = open === revision.revisionId
          return (
            <li
              key={revision.revisionId}
              className="flex min-w-0 flex-col gap-2 py-2"
              data-revision={revision.revisionId}
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-sm">
                  <span className="flex flex-wrap items-center gap-2">
                    {originText(revision)}
                    {inUse && <Badge tone="accent">In use</Badge>}
                  </span>
                  {revision.message && (
                    <span className="text-xs text-muted [overflow-wrap:anywhere]">{revision.message}</span>
                  )}
                </div>
                {!inUse && (
                  <Button
                    variant={shown ? "secondary" : "ghost"}
                    aria-expanded={shown}
                    hint="Shows this revision against the one in use."
                    onClick={() => setOpen(shown ? null : revision.revisionId)}
                  >
                    <Icon name="compare" />
                    Compare
                  </Button>
                )}
              </div>
              {shown && !inUse && (
                <RevisionPreview
                  ctx={ctx}
                  place={`${place}@${revision.revisionId}`}
                  name={name}
                  agent={agent}
                  current={current.definition}
                  read={() => read(revision.revisionId)}
                  use={use && { ...use, run: () => use.run(revision.revisionId) }}
                />
              )}
            </li>
          )
        })}
      </ol>
      {history.value.nextOffset !== null && (
        <div>
          <Button variant="ghost" hint="Reads earlier revisions." onClick={() => setPages(pages + 1)}>
            Show older
          </Button>
        </div>
      )}
    </div>
  )
}

/** One revision against the one in use, what it calls, and the button that puts it in use. */
export function RevisionPreview({
  ctx,
  place,
  name,
  agent = null,
  current,
  read,
  use
}: {
  ctx: FunctionsContext
  place: string
  name: string
  agent?: string | null
  current: FunctionDefinition
  read: () => Promise<ActionResult<FunctionSourceView>>
  use?:
    | {
        readonly label: string
        readonly hint: string
        readonly pending: boolean
        readonly error: AppError | null
        readonly run: () => void
      }
    | undefined
}) {
  // A revision never changes: it's read once.
  const source = useLoaded(place, 0, read)
  const definition = source.value?.definition
  const uses = useMemo(() => (definition ? functionUses(definition) : null), [definition])
  if (definition === undefined || uses === null)
    return source.error ? (
      <ErrorAlert
        error={source.error}
        title="This revision couldn’t be read"
        actions={
          <Button variant="ghost" hint="Reads the revision again." onClick={() => void source.reload()}>
            Try again
          </Button>
        }
      />
    ) : (
      <Loading label="Loading revision…" />
    )
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <RevisionDiff
        before={definitionText(current)}
        after={definitionText(definition)}
        beforeLabel="In use"
        afterLabel="This revision"
      />
      <FunctionNeeds ctx={ctx} uses={uses} name={name} agent={agent} />
      {use && (
        <>
          <ErrorAlert error={use.error} title="Not changed" />
          <div>
            <Button hint={use.hint} pending={use.pending} onClick={use.run}>
              {use.label}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
