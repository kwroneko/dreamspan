// A function's boxes: read-only for one that can't be changed here, or a form whose text is kept
// as it's typed (editor/durable.tsx) until Save or Discard. Saving names the revision the typing
// started from. When another was saved meanwhile the user chooses which to keep; nothing is
// overwritten unseen. Nothing here runs a function (testing.ts is where a fixture runner goes).
import { type FunctionDefinition, type FunctionRevisionId, functionUses } from "@dreamspan/shared/functions.ts"
import { useMemo, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { SlotOutlet } from "../../slots.tsx"
import { Button } from "../../ui/Button.tsx"
import { CodeEditor } from "../../ui/CodeEditor.tsx"
import { Field, Fieldset, Input, Textarea } from "../../ui/Field.tsx"
import { RevisionDiff } from "../../ui/RevisionDiff.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { useDurableForm } from "../editor/durable.tsx"
import { UserDraftUndo } from "../editor/userDraft.tsx"
import type { FunctionsContext } from "./data.ts"
import {
  definitionText,
  formChanged,
  formOf,
  type FormProblems,
  type FunctionField,
  type FunctionForm,
  readForm
} from "./definition.ts"
import { FunctionNeeds } from "./Needs.tsx"
import { type FunctionTestProps, functionTests } from "./testing.ts"

/** The boxes alone. Without `edit` they only read. */
function DefinitionFields({
  form,
  saved,
  problems = {},
  edit,
  fixedName = false,
  message = false
}: {
  form: FunctionForm
  /** What the change marks compare with. */
  saved: FunctionForm
  problems?: FormProblems
  edit?: ((change: Partial<FunctionForm>) => void) | undefined
  /** A saved function of a chat keeps its name: another name is another function. */
  fixedName?: boolean
  /** Offers a note on what changed, kept with the revision. */
  message?: boolean
}) {
  const readOnly = edit === undefined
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
        onChange={(value) => edit?.({ [key]: value })}
      />
      {problems[key] && (
        <p role="alert" className="text-sm text-danger">
          {problems[key]}
        </p>
      )}
    </Fieldset>
  )
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Name"
          about="What agents call it by, as fn.name."
          error={problems.name}
          {...(fixedName ? { description: "To use another name, duplicate it." } : {})}
        >
          <Input {...input("name", true)} maxLength={64} readOnly={readOnly || fixedName} />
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
) => Promise<boolean>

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
  /** Saves over `base`; true once it's saved and what's shown here is the new revision. */
  onSave: SaveDefinition
}) {
  const action = useAction()
  const saved = useMemo(() => formOf(definition, revisionId), [definition, revisionId])
  const form = useDurableForm<FunctionForm>(draftKey, "Function", saved)
  const { values } = form
  const read = useMemo(() => readForm(values), [values])
  // A box's problem shows once Save was tried, then follows the typing.
  const [tried, setTried] = useState(false)
  const [comparing, setComparing] = useState(false)
  const unsaved = formChanged(values, saved)
  const outdated = unsaved && values.base !== revisionId
  const uses = useMemo(() => (read.definition ? functionUses(read.definition) : null), [read.definition])
  const discard = () => {
    setTried(false)
    setComparing(false)
    action.clearError()
    void form.discard()
  }
  const save = () => {
    setTried(true)
    const next = read.definition
    if (next === null || outdated) return
    void form
      .commit(() => onSave(action.run, next, values.base as FunctionRevisionId | null, values.message))
      .then((ok) => {
        if (ok) setTried(false)
      })
  }
  const failed = tried && read.definition === null
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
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
                    form.edit({ base: revisionId })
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
        {outdated && comparing && definition !== null && (
          <RevisionDiff
            before={definitionText(definition)}
            after={
              read.definition
                ? definitionText(read.definition)
                : [values.name, values.description, values.parameters, values.result, values.body].join("\n")
            }
            beforeLabel="Saved"
            afterLabel="Yours"
          />
        )}
        <DefinitionFields
          form={values}
          saved={saved}
          problems={tried ? read.problems : {}}
          edit={form.ready ? form.edit : undefined}
          fixedName={fixedName}
          message={message}
        />
        {uses && <FunctionNeeds ctx={ctx} uses={uses} name={values.name} agent={agent} />}
        {failed && (
          <Alert tone="danger" title="Not saved">
            Fix what’s marked above, then save again.
          </Alert>
        )}
        <ErrorAlert error={action.error} title="Not saved" />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            variant="primary"
            pending={action.pending}
            disabled={!form.ready || !unsaved || outdated}
            focusableWhenDisabled
            hint={outdated ? "Choose which version to keep first." : unsaved ? saveHint : "Nothing has changed."}
          >
            {saveLabel}
          </Button>
          <Button
            variant="ghost"
            disabled={!unsaved || action.pending}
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
          revisionId,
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
  agent = null
}: {
  ctx: FunctionsContext
  definition: FunctionDefinition
  revisionId: FunctionRevisionId
  target: FunctionTestProps["target"]
  /** The name it's called by here, when attached under another. */
  name?: string
  agent?: string | null
}) {
  const form = useMemo(() => formOf(definition, revisionId), [definition, revisionId])
  const uses = useMemo(() => functionUses(definition), [definition])
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <DefinitionFields form={form} saved={form} />
      <FunctionNeeds ctx={ctx} uses={uses} name={name} agent={agent} />
      <SlotOutlet
        slot={functionTests}
        props={{ definition, revisionId, unsaved: false, target, agent: agent ?? ctx.agent?.id ?? null }}
      />
    </div>
  )
}
