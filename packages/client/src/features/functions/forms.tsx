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
import { type ReactNode, useMemo, useState } from "react"
import { type ActionResult, ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Field, Input } from "../../ui/Field.tsx"
import { InlinePanel } from "../../ui/InlinePanel.tsx"
import { RevisionComparison } from "../../ui/RevisionDiff.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { useDurableText } from "../editor/durable.tsx"
import {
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
import { aliasState } from "./reach.ts"

/** A name kept as it's typed, and the checks every form of one shares. */
function useNameField(draftKey: string, initial: string) {
  const durable = useDurableText(draftKey, "Name", initial)
  const name = durable.text.trim()
  const settled = useSettled(name)
  return { durable, name, settled, valid: isFunctionName(name) }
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
  /** The name can't be used as it is; the form says why. */
  blocked?: boolean
  action: ReturnType<typeof useAction>
  onClose: () => void
  children?: ReactNode
  /** Beside the name. */
  extra?: ReactNode
}) {
  const { durable, valid, name } = field
  return (
    <InlinePanel
      title={title}
      className="p-3"
      onClose={() => {
        void durable.discard()
        onClose()
      }}
    >
      <form
        className="flex min-w-0 flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!valid || blocked) return
          void durable.commit(submit)
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={label} about={about} error={name !== "" && !valid ? NAME_PROBLEM : null}>
            <Input
              value={durable.text}
              readOnly={!durable.ready}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(event) => durable.setText(event.currentTarget.value)}
            />
          </Field>
          {extra}
        </div>
        {children}
        <ErrorAlert error={action.error} title="Not done" />
        <div>
          <Button
            type="submit"
            variant="primary"
            hint={submitHint}
            pending={action.pending}
            disabled={!valid || blocked || !durable.ready}
          >
            {submitLabel}
          </Button>
        </div>
      </form>
    </InlinePanel>
  )
}

export function DuplicateForm({
  draftKey,
  name,
  about,
  duplicate,
  onClose
}: {
  draftKey: string
  name: string
  about: string
  /** Makes the copy and opens it; true once made. */
  duplicate: (run: Run, name: string) => Promise<boolean>
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, `${name.slice(0, 60)}Copy`)
  return (
    <NameForm
      title="Duplicate"
      label="Name of the copy"
      about={about}
      field={field}
      submit={() => duplicate(action.run, field.name)}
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
  onPublished,
  onClose
}: {
  ctx: FunctionsContext
  draftKey: string
  branch: Branch
  definition: FunctionDefinition
  revisionId: FunctionRevisionId
  onPublished: (entry: LibraryFunction) => void
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, definition.name)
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
    if (result.ok && result.value) onPublished(result.value)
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
  onAttached,
  onClose
}: {
  ctx: FunctionsContext
  draftKey: string
  branch: Branch
  functionId: LibraryFunction["functionId"]
  /** The revision that's pinned: the one shown. */
  revisionId: FunctionRevisionId
  definition: FunctionDefinition
  onAttached: (name: string, agent: string | null) => void
  onClose: () => void
}) {
  const action = useAction()
  const field = useNameField(draftKey, definition.name)
  const { settled } = field
  // A workshop has one agent and its helpers: always for all of them.
  const [chosen, setChosen] = useState(ctx.agent?.id ?? EVERY)
  const agent = branch.workshop || chosen === EVERY ? null : chosen
  const agents =
    ctx.agent && !branch.agents.some((one) => one.id === ctx.agent!.id) ? [...branch.agents, ctx.agent] : branch.agents
  const uses = useMemo(() => functionUses(definition), [definition])
  const rows = useLoaded(JSON.stringify(["attach", branch.at, settled]), ctx.version, () =>
    isFunctionName(settled)
      ? branchRowsNamed(ctx.run, branch.at, settled)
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
    if (result.ok) onAttached(field.name, agent)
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
      blocked={settled !== field.name || alias === null || alias.state === "taken" || same}
      action={action}
      onClose={onClose}
      extra={
        branch.workshop ? undefined : (
          <Field label="For" about="Which agents of this story can call it.">
            <Select
              value={chosen}
              items={[
                { value: EVERY, label: "Every agent" },
                ...agents.map((one) => ({ value: one.id, label: one.name }))
              ]}
              onValueChange={setChosen}
            />
          </Field>
        )
      }
    >
      {rows.error && <ErrorAlert error={rows.error} title="The name couldn’t be checked" />}
      {alias?.state === "taken" && (
        <Alert tone="warning" title={`“${settled}” is taken here`}>
          {alias.by === "local"
            ? "This chat has a function of its own with this name. Pick another name."
            : "Another attachment has this name. Pick another name, or detach that one first."}
        </Alert>
      )}
      {same && <Alert>This revision is attached under this name already.</Alert>}
      {moves && <Alert>Another revision is attached under this name. Attaching moves it to this one.</Alert>}
      <FunctionNeeds ctx={ctx} uses={uses} name={field.name} agent={agent} />
      <p className="text-sm text-muted">It’s attached on this branch from here on. {HERE}</p>
    </NameForm>
  )
}
