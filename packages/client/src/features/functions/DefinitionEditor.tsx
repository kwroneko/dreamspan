// A function's boxes: read-only for one that can't be changed here, or a form whose text is kept
// as it's typed (editor/durable.tsx) until Save or Discard. Saving names the revision the typing
// started from. When another was saved meanwhile the user chooses which to keep; nothing is
// overwritten unseen. Nothing here runs a function (testing.ts is where a fixture runner goes).
import { type FunctionDefinition, type FunctionRevisionId, functionUses } from "@dreamspan/shared/functions.ts"
import { useId, useMemo, useRef, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { SlotOutlet } from "../../slots.tsx"
import { Button } from "../../ui/Button.tsx"
import { CodeEditor } from "../../ui/CodeEditor.tsx"
import { Field, Fieldset, Input, Textarea } from "../../ui/Field.tsx"
import { RevisionDiff } from "../../ui/RevisionDiff.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { useDurableForm } from "../editor/durable.tsx"
import { UserDraftUndo } from "../editor/userDraft.tsx"
import { focusRefused, useOnce } from "./acting.ts"
import type { FunctionsContext } from "./data.ts"
import {
  definitionText,
  formChanged,
  formOf,
  type FormProblems,
  type FunctionField,
  type FunctionForm,
  formText,
  readForm,
  rebaseForm
} from "./definition.ts"
import { nameRefused } from "./forms.tsx"
import { FunctionNeeds } from "./Needs.tsx"
import { type FunctionTestProps, functionTests } from "./testing.ts"

/**
 * What's typed over a function, wherever it's shown: the one draft of it, and whether it says
 * anything the function doesn't. It stays when the function can't be edited any more.
 */
export function useDefinitionDraft(
  draftKey: string,
  definition: FunctionDefinition | null,
  revisionId: FunctionRevisionId | null
) {
  const saved = useMemo(() => formOf(definition, revisionId), [definition, revisionId])
  const form = useDurableForm<FunctionForm>(draftKey, "Function", saved)
  return { form, saved, changed: formChanged(form.values, saved) }
}

/** The boxes alone. Without `edit` they only read. */
export function DefinitionFields({
  form,
  saved,
  problems = {},
  edit,
  fixedName,
  message = false
}: {
  form: FunctionForm
  /** What the change marks compare with. */
  saved: FunctionForm
  problems?: FormProblems
  edit?: ((change: Partial<FunctionForm>) => void) | undefined
  /** The name can't be changed here: how to have another. */
  fixedName?: string | undefined
  /** Offers a note on what changed, kept with the revision. */
  message?: boolean
}) {
  const readOnly = edit === undefined
  const id = useId()
  const input = (key: FunctionField, mono = false) => ({
    value: form[key],
    readOnly,
    autoComplete: "off",
    ...(mono ? { spellCheck: false, className: "font-mono" } : {}),
    onChange: (event: { currentTarget: { value: string } }) => edit?.({ [key]: event.currentTarget.value })
  })
  const code = (key: "parameters" | "body" | "result", label: string, about: string, rows: number) => (
    <Fieldset legend={label} about={about}>
      <CodeEditor
        label={label}
        value={form[key]}
        base={saved[key]}
        mono
        language={key === "body" ? "javascript" : "json"}
        textActions={false}
        rows={rows}
        readOnly={readOnly}
        placeholder={key === "result" ? "Not checked" : undefined}
        contentAttributes={problems[key] ? { "aria-invalid": "true", "aria-describedby": `${id}-${key}` } : undefined}
        onChange={(value) => edit?.({ [key]: value })}
      />
      {problems[key] && (
        <p id={`${id}-${key}`} role="alert" className="text-sm text-danger">
          {problems[key]}
        </p>
      )}
    </Fieldset>
  )
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" about="What agents call it by, as fn.name." error={problems.name} description={fixedName}>
          <Input {...input("name", true)} maxLength={64} readOnly={readOnly || fixedName !== undefined} />
        </Field>
        <Field label="Group" about="Functions with the same group are listed together." error={problems.group}>
          <Input {...input("group")} maxLength={60} placeholder="None" />
        </Field>
      </div>
      <Field
        label="Description"
        about="Agents read this when they look for a function. Every agent of the chat can see it."
        error={problems.description}
      >
        <Textarea {...input("description")} rows={2} maxLength={1000} />
      </Field>
      {code(
        "parameters",
        "Input",
        "A JSON schema of the arguments. The code gets them as args. It describes an object.",
        6
      )}
      {code(
        "body",
        "Code",
        "The body of an async JavaScript function. It can use args, tools and fn, and gives its result with return. Every agent of the chat can read it.",
        14
      )}
      {code("result", "Result", "Optional: a JSON schema the result must match.", 3)}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Tools it needs"
          about="Names separated by commas. Tools written in the code as tools.name are found without listing them."
          error={problems.tools}
        >
          <Input {...input("tools", true)} fullWidth />
        </Field>
        <Field
          label="Functions it needs"
          about="Names separated by commas. Functions written in the code as fn.name are found without listing them."
          error={problems.functions}
        >
          <Input {...input("functions", true)} fullWidth />
        </Field>
      </div>
      {message && (
        <Field label="What changed" about="Kept with this revision in its history.">
          <Input {...input("message")} maxLength={500} fullWidth placeholder="Optional" />
        </Field>
      )}
    </div>
  )
}

export type SaveDefinition = (
  run: ReturnType<typeof useAction>["run"],
  definition: FunctionDefinition,
  base: FunctionRevisionId | null,
  message: string
) => Promise<FunctionRevisionId | null>

export function DefinitionEditor({
  ctx,
  draftKey,
  definition,
  revisionId,
  target,
  agent = null,
  fixedName = false,
  message = false,
  saveLabel = "Save",
  saveHint,
  onSave
}: {
  ctx: FunctionsContext
  /** What the typing is kept under (`function:…`), unique to the function. */
  draftKey: string
  /** The function as saved; null for a new one. */
  definition: FunctionDefinition | null
  revisionId: FunctionRevisionId | null
  target: FunctionTestProps["target"]
  agent?: string | null
  fixedName?: boolean
  message?: boolean
  saveLabel?: string
  saveHint: string
  /** Saves over `base`; the revision that made, once what's shown here has been read again, or null. */
  onSave: SaveDefinition
}) {
  const action = useAction()
  const element = useRef<HTMLFormElement>(null)
  // From the press until the draft has ended: keeping the draft comes first, and takes a while too.
  const [saving, once] = useOnce()
  // The revision saved here, until the function is read again: that can fail, or come later.
  const [made, setMade] = useState<{
    readonly over: FunctionRevisionId | null
    readonly revisionId: FunctionRevisionId
    readonly definition: FunctionDefinition
  } | null>(null)
  if (made !== null && made.over !== revisionId) setMade(null)
  const current = made !== null && made.over === revisionId ? made : { definition, revisionId }
  const { form, saved, changed: unsaved } = useDefinitionDraft(draftKey, current.definition, current.revisionId)
  const { values } = form
  const read = useMemo(() => readForm(values), [values])
  // A box's problem shows once Save was tried, then follows the typing.
  const [tried, setTried] = useState(false)
  const [comparing, setComparing] = useState(false)
  // Its own save isn't somebody else's: whether another came between shows once it's done.
  const outdated = !saving && unsaved && values.base !== current.revisionId
  const refusedName = !fixedName && nameRefused(action.error)
  const problems: FormProblems = {
    ...(tried ? read.problems : {}),
    ...(refusedName ? { name: action.error!.message } : {})
  }
  const uses = useMemo(() => (read.definition ? functionUses(read.definition) : null), [read.definition])
  const discard = () => {
    setTried(false)
    setComparing(false)
    action.clearError()
    void form.discard()
  }
  const edit = (change: Partial<FunctionForm>) => {
    if (refusedName && change.name !== undefined) action.clearError()
    // Typing starts from what's shown: when that's the saved revision, laid out differently or
    // about to be dropped by the save that made it, from that revision.
    const fresh = !formChanged({ ...values, message: saved.message }, saved)
    if (fresh) form.edit({ ...saved, ...(saving ? {} : { message: values.message }), ...change })
    else form.edit(change)
  }
  const save = () => {
    setTried(true)
    const next = read.definition
    const from = document.activeElement
    if (next === null) return focusRefused(element.current, from)
    if (outdated) return
    let after = values
    void once(async () => {
      const ok = await form.commit(
        async () => {
          const revision = await onSave(action.run, next, values.base as FunctionRevisionId | null, values.message)
          if (revision === null) return false
          setMade({ over: revisionId, revisionId: revision, definition: next })
          after = formOf(next, revision)
          return true
        },
        (typed) => rebaseForm(typed, values, after)
      )
      if (ok) setTried(false)
      else focusRefused(element.current, from)
    })
  }
  const failed = tried && read.definition === null
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        ref={element}
        className="flex min-w-0 flex-col gap-4"
        data-function-editor={draftKey}
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        {outdated && (
          <Alert
            tone="warning"
            title="This function changed while you were editing"
            actions={
              <>
                <Button
                  variant="ghost"
                  aria-pressed={comparing}
                  hint="Shows how your version differs from the saved one."
                  onClick={() => setComparing(!comparing)}
                >
                  Compare
                </Button>
                <Button
                  hint="Keeps what you typed. Save then replaces the version saved meanwhile, which stays in the history."
                  onClick={() => {
                    action.clearError()
                    form.edit({ base: current.revisionId })
                  }}
                >
                  Keep mine
                </Button>
                <Button variant="ghost" hint="Drops what you typed and shows the saved version." onClick={discard}>
                  Use the saved one
                </Button>
              </>
            }
          >
            Choose which to keep before saving.
          </Alert>
        )}
        {outdated && comparing && current.definition !== null && (
          <RevisionDiff
            before={definitionText(current.definition)}
            after={formText(values)}
            beforeLabel="Saved"
            afterLabel="Yours"
          />
        )}
        <DefinitionFields
          form={values}
          saved={saved}
          problems={problems}
          // A new function opens as itself once it's made: nothing typed meanwhile would go with it.
          edit={form.ready && !(saving && revisionId === null) ? edit : undefined}
          fixedName={fixedName ? "To use another name, duplicate it." : undefined}
          message={message}
        />
        {uses && <FunctionNeeds ctx={ctx} uses={uses} name={values.name} agent={agent} />}
        {failed && (
          <Alert tone="danger" title="Not saved">
            Fix what’s marked above, then save again.
          </Alert>
        )}
        {!refusedName && <ErrorAlert error={action.error} title="Not saved" />}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            variant="primary"
            pending={saving}
            disabled={!form.ready || !unsaved || outdated}
            focusableWhenDisabled
            hint={outdated ? "Choose which version to keep first." : unsaved ? saveHint : "Nothing has changed."}
          >
            {saveLabel}
          </Button>
          <Button
            variant="ghost"
            disabled={!unsaved || saving}
            focusableWhenDisabled
            hint={unsaved ? "Drops what you typed. It stays in the bin, under Recovered text." : "Nothing has changed."}
            onClick={discard}
          >
            Discard
          </Button>
          <UserDraftUndo draft={form.draft} />
          {form.refusedAction}
        </div>
        {form.draft.error && (
          <p role="alert" className="text-sm text-danger">
            What you typed couldn’t be kept: {form.draft.error}
          </p>
        )}
      </form>
      {/* Outside the form: a fixture's own boxes and buttons mustn't save the function. */}
      <SlotOutlet
        slot={functionTests}
        props={{
          definition: read.definition,
          revisionId: current.revisionId,
          unsaved: formChanged({ ...values, message: "" }, saved),
          target,
          agent: ctx.agent?.id ?? agent
        }}
      />
    </div>
  )
}

/** A definition that can't be changed where it's shown. */
export function DefinitionView({
  ctx,
  definition,
  revisionId,
  target,
  name = definition.name,
  agent = null,
  attachment
}: {
  ctx: FunctionsContext
  definition: FunctionDefinition
  revisionId: FunctionRevisionId
  target: FunctionTestProps["target"]
  /** The name it's called by here, when attached under another. */
  name?: string
  agent?: string | null
  attachment?: FunctionTestProps["attachment"]
}) {
  const form = useMemo(() => formOf(definition, revisionId), [definition, revisionId])
  const uses = useMemo(() => functionUses(definition), [definition])
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <DefinitionFields form={form} saved={form} />
      <FunctionNeeds ctx={ctx} uses={uses} name={name} agent={agent} />
      <SlotOutlet
        slot={functionTests}
        props={{
          definition,
          revisionId,
          unsaved: false,
          target,
          agent: agent ?? ctx.agent?.id ?? null,
          ...(attachment ? { attachment } : {})
        }}
      />
    </div>
  )
}
