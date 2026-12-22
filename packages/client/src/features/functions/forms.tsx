// The small forms under a function's buttons: a copy under another name, publishing a chat's
// function to the library, and attaching a library revision to a chat. Each says what the name
// meets before anything is written; the server checks it again.
import {
  type FunctionDefinition,
  type FunctionRevisionId,
  functionUses,
  isFunctionName,
  type LibraryFunction
} from "@dreamspan/shared/functions.ts"
import { type ReactNode, useMemo, useRef, useState } from "react"
import { type ActionResult, ErrorAlert, useAction } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { Field, Input } from "../../ui/Field.tsx"
import { InlinePanel } from "../../ui/InlinePanel.tsx"
import { RevisionComparison } from "../../ui/RevisionDiff.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { useDurableText } from "../editor/durable.tsx"
import { focusRefused, useOnce, useWhileHere } from "./acting.ts"
import {
  agentLabel,
  type Branch,
  branchRowsNamed,
  type FunctionsContext,
  HERE,
  libraryFunctionNamed,
  readLibrary,
  type Run,
  useLoaded,
  useSettled
} from "./data.ts"
import { definitionText, NAME_PROBLEM } from "./definition.ts"
import { FunctionNeeds } from "./Needs.tsx"
import type { FunctionsPlace } from "./place.ts"
import { agentProblem, agentStanding, aliasState } from "./reach.ts"

/** Opens a function; one that's asked for after its form has gone isn't. */
type Open = (place: FunctionsPlace) => void

/** A refusal about the name: it belongs to the name's box. */
export const nameRefused = (error: AppError | null) =>
  error?.tag === "FunctionRefused" && (error.reason === "exists" || error.reason === "name_conflict")

/** A name kept as it's typed, and the checks every form of one shares. */
function useNameField(draftKey: string, initial: string) {
  const durable = useDurableText(draftKey, "Name", initial)
  const name = durable.text.trim()
  const settled = useSettled(name)
  const [busy, once] = useOnce()
  return { durable, name, settled, valid: isFunctionName(name), busy, once }
}

function NameForm({
  title,
  label,
  about,
  field,
  submit,
  submitLabel,
  submitHint,
  blocked = false,
  problem = null,
  action,
  onClose,
  children,
  extra
}: {
  title: string
  label: string
  about: string
  field: ReturnType<typeof useNameField>
  submit: () => Promise<boolean>
  submitLabel: string
  submitHint: string
  /** Not yet, or there's nothing to do; the form says why. */
  blocked?: boolean
  /** Why this name can't be used here. */
  problem?: string | null
  action: ReturnType<typeof useAction>
  onClose: () => void
  children?: ReactNode
  /** Beside the name. */
  extra?: ReactNode
}) {
  const { durable, valid, name, busy, once } = field
  const [tried, setTried] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const refused = nameRefused(action.error)
  const invalid = valid ? problem : name !== "" || tried ? NAME_PROBLEM : null
  return (
    <InlinePanel
      title={title}
      className="p-3"
      onClose={() => {
        // What's being made goes on, and ends the draft itself.
        if (!busy) void durable.discard()
        onClose()
      }}
    >
      <form
        ref={form}
        className="flex min-w-0 flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          setTried(true)
          const from = document.activeElement
          if (!valid || problem !== null) return focusRefused(form.current, from)
          if (blocked || !durable.ready) return
          void once(async () => {
            if (!(await durable.commit(submit))) focusRefused(form.current, from)
          })
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={label} about={about} error={invalid ?? (refused ? action.error?.message : null)}>
            <Input
              value={durable.text}
              readOnly={!durable.ready || busy}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(event) => {
                if (refused) action.clearError()
                durable.setText(event.currentTarget.value)
              }}
            />
          </Field>
          {extra}
        </div>
        {children}
        {!refused && <ErrorAlert error={action.error} title="Not done" />}
        {durable.draft.error && (
          <p role="alert" className="text-sm text-danger">
            The name couldn’t be kept: {durable.draft.error}
          </p>
        )}
        <div>
          <Button type="submit" variant="primary" hint={submitHint} pending={busy} disabled={blocked || !durable.ready}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </InlinePanel>
  )
}

/** The name a copy starts with. */
const copyName = (name: string) => `${name.slice(0, 60)}Copy`

/**
 * What was typed over a function that can't be saved over now, as a function of its own.
 * `save` makes it from the typing as it is by then, and ends the draft.
 */
export function SaveAsNewForm({
  draftKey,
  name,
  taken,
  valid,
  save,
  open,
  onClose
}: {
  draftKey: string
  name: string
  /** The function still has the name. */
  taken: boolean
  /** Whether what was typed makes a function. */
  valid: boolean
  save: (run: Run, name: string, open: Open) => Promise<boolean>
  open: Open
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, taken ? copyName(name) : name)
  const openNew = useWhileHere(open)
  return (
    <NameForm
      title="Save as a new function"
      label="Name of the new function"
      about="What agents call it by, as fn.name."
      field={field}
      submit={() => save(action.run, field.name, openNew)}
      submitLabel="Create"
      submitHint="Makes a new function from what you typed."
      blocked={!valid}
      action={action}
      onClose={onClose}
    >
      {!valid && <p className="text-sm text-muted">Fix what’s marked in the text first.</p>}
    </NameForm>
  )
}

export function DuplicateForm({
  draftKey,
  name,
  about,
  duplicate,
  open,
  onClose
}: {
  draftKey: string
  name: string
  about: string
  /** Makes the copy; where it is, once made. */
  duplicate: (run: Run, name: string) => Promise<FunctionsPlace | null>
  open: Open
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, copyName(name))
  const openCopy = useWhileHere(open)
  return (
    <NameForm
      title="Duplicate"
      label="Name of the copy"
      about={about}
      field={field}
      submit={async () => {
        const copy = await duplicate(action.run, field.name)
        if (copy) openCopy(copy)
        return copy !== null
      }}
      submitLabel="Create the copy"
      submitHint="Copies the saved version. Later changes to either leave the other alone."
      action={action}
      onClose={onClose}
    />
  )
}

/** A chat's function, copied to the library: a new entry, or a new revision of the one with that name. */
export function PublishForm({
  ctx,
  draftKey,
  branch,
  definition,
  revisionId,
  open,
  onClose
}: {
  ctx: FunctionsContext
  draftKey: string
  branch: Branch
  definition: FunctionDefinition
  revisionId: FunctionRevisionId
  open: Open
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, definition.name)
  const openEntry = useWhileHere(open)
  const { settled, valid } = field
  const existing = useLoaded(
    `publish:${settled}`,
    ctx.version,
    async (): Promise<ActionResult<{ entry: LibraryFunction; definition: FunctionDefinition } | null>> => {
      if (!isFunctionName(settled)) return { ok: true, value: null }
      const found = await libraryFunctionNamed(ctx.run, settled)
      if (!found.ok) return found
      if (found.value === null) return { ok: true, value: null }
      const source = await readLibrary(ctx.run, found.value.functionId)
      return source.ok
        ? { ok: true, value: { entry: source.value.function, definition: source.value.source.definition } }
        : source
    }
  )
  const into = existing.value?.entry
  // Not known yet, for the name as it's typed now: which of the two the button does isn't either.
  const checking = valid && (settled !== field.name || (existing.value === undefined && existing.error === null))
  const publish = async () => {
    const result = await action.run((client) =>
      client("ChangeLibraryFunction", {
        change: {
          _tag: "Publish",
          ...branch.at,
          name: definition.name,
          revisionId,
          as: field.name,
          ...(into ? { into: { functionId: into.functionId, expectedRevision: into.revisionId } } : {})
        }
      })
    )
    ctx.changed()
    if (result.ok && result.value)
      openEntry({ view: "library", item: { source: "library", functionId: result.value.functionId } })
    return result.ok
  }
  return (
    <NameForm
      title="Publish to your library"
      label="Library name"
      about="Your library keeps a copy of its own: changing this function later doesn’t change it."
      field={field}
      submit={publish}
      submitLabel={into ? "Add as a new revision" : "Publish"}
      submitHint={
        into
          ? "Makes this the newest revision of the library’s function. Chats that pinned an earlier one keep it."
          : "Adds the saved version to your library as a new function."
      }
      blocked={checking}
      action={action}
      onClose={onClose}
    >
      {existing.error && <ErrorAlert error={existing.error} title="Your library couldn’t be checked" />}
      {existing.value && valid && (
        <Alert title={`Your library has “${existing.value.entry.name}” already`}>
          <p>Publishing adds a revision to it. To keep both, use another name.</p>
        </Alert>
      )}
      {existing.value && valid && (
        <RevisionComparison
          label="Compare with the library’s version"
          before={definitionText(existing.value.definition)}
          after={definitionText({ ...definition, name: field.name })}
        />
      )}
    </NameForm>
  )
}

const EVERY = ""

/** An exact library revision under a name of this chat: a workshop's, or a story's agents'. */
export function AttachForm({
  ctx,
  draftKey,
  branch,
  functionId,
  revisionId,
  definition,
  open,
  onClose
}: {
  ctx: FunctionsContext
  draftKey: string
  branch: Branch
  functionId: LibraryFunction["functionId"]
  /** The revision that's pinned: the one shown. */
  revisionId: FunctionRevisionId
  definition: FunctionDefinition
  open: Open
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, definition.name)
  const openAttached = useWhileHere(open)
  const { settled, busy } = field
  // A workshop has one agent and its helpers: always for all of them.
  const [chosen, setChosen] = useState(ctx.agent?.id ?? EVERY)
  const agent = branch.workshop || chosen === EVERY ? null : chosen
  const agents = branch.agents.map((one) => ({ value: one.id, label: agentLabel(one) }))
  if (ctx.agent && !branch.agents.some((one) => one.id === ctx.agent!.id))
    agents.push({
      value: ctx.agent.id,
      label: branch.workflow === "ready" ? `${ctx.agent.name} (not in this workflow)` : ctx.agent.name
    })
  // Said before the revision is pinned: whether the one it's for can be reached in this chat at all.
  const standing = agentStanding(branch, agent)
  const unread = !branch.workshop && branch.workflow !== "ready" ? branch.workflow : null
  const chosenAgent = [...branch.agents, ...(ctx.agent ? [ctx.agent] : [])].find((one) => one.id === agent)
  const unreachable = agentProblem(unread ?? standing, chosenAgent ? `“${chosenAgent.name}”` : "This agent")
  const uses = useMemo(() => functionUses(definition), [definition])
  const rows = useLoaded(JSON.stringify(["attach", branch.at, settled]), ctx.version, () =>
    isFunctionName(settled)
      ? branchRowsNamed(ctx.run, branch.at, [settled])
      : Promise.resolve({ ok: true as const, value: [] })
  )
  const alias = rows.value === undefined ? null : aliasState(rows.value, agent, functionId)
  const same = alias?.state === "attached" && alias.revision === revisionId
  const attach = async () => {
    const result = await action.run((client) =>
      client("ChangeBranchFunction", {
        ...branch.at,
        change: {
          _tag: "Attach",
          alias: field.name,
          functionId,
          revisionId,
          agent,
          expectedRevision: alias?.state === "attached" ? alias.revision : null
        }
      })
    )
    ctx.changed()
    if (result.ok) openAttached({ view: "chat", item: { source: "attached", name: field.name, agent } })
    return result.ok
  }
  const moves = alias?.state === "attached" && !same
  return (
    <NameForm
      title={branch.workshop ? "Attach to this workshop" : "Attach to this story"}
      label="Name here"
      about="What agents call it by, as fn.name."
      field={field}
      submit={attach}
      submitLabel={moves ? "Move to this revision" : "Attach"}
      submitHint="Pins exactly this revision: later changes in your library don’t reach this chat until you update it."
      blocked={settled !== field.name || alias === null || same || standing === "loading"}
      problem={
        alias?.state !== "taken" || settled !== field.name
          ? null
          : alias.by === "local"
            ? `“${settled}” is taken here: this chat has a function of its own with this name. Pick another name.`
            : `“${settled}” is taken here by another attachment. Pick another name, or detach that one first.`
      }
      action={action}
      onClose={onClose}
      extra={
        branch.workshop ? undefined : (
          <Field label="For" about="Which agents of this story can call it.">
            <Select
              value={chosen}
              disabled={busy}
              items={[{ value: EVERY, label: "Every agent" }, ...agents]}
              onValueChange={setChosen}
            />
          </Field>
        )
      }
    >
      {rows.error && <ErrorAlert error={rows.error} title="The name couldn’t be checked" />}
      {unread === "loading" && (
        <p role="status" className="text-sm text-muted">
          Reading this chat’s workflow, to list its agents…
        </p>
      )}
      {unreachable && (
        <Alert tone="warning" title={unreachable.title}>
          {unreachable.text}
        </Alert>
      )}
      {same && <Alert>This revision is attached under this name already.</Alert>}
      {moves && <Alert>Another revision is attached under this name. Attaching moves it to this one.</Alert>}
      <FunctionNeeds ctx={ctx} uses={uses} name={field.name} agent={agent} />
      <p className="text-sm text-muted">It’s attached on this branch from here on. {HERE}</p>
    </NameForm>
  )
}
