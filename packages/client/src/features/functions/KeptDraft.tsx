// What was typed over a function that can't be saved over any more: archived, removed or deleted
// here or elsewhere, or not on the branch a swipe now shows. It stays as it was typed until the
// user copies it out, makes a function of it, or discards it; if the function comes back, its
// editor has it again.
import type { FunctionDefinition, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { useRef, useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { pressedButtonClass } from "../../ui/InlinePanel.tsx"
import { Alert, Disclosure } from "../../ui/Surface.tsx"
import { copy } from "../chat/copy.ts"
import { focusRefused } from "./acting.ts"
import type { Run } from "./data.ts"
import { formText, readForm } from "./definition.ts"
import { DefinitionFields, useDefinitionDraft } from "./DefinitionEditor.tsx"
import { SaveAsNewForm } from "./forms.tsx"
import type { FunctionsPlace } from "./place.ts"

export function KeptDraft({
  draftKey,
  name,
  taken = false,
  definition,
  revisionId,
  why,
  create,
  open
}: {
  /** The editor's. */
  draftKey: string
  /** What the new function is called at first; empty: what the typing calls it. */
  name: string
  /** The function still has its name, so a new one needs another. */
  taken?: boolean
  /** The function as it stands; null when it isn't here. */
  definition: FunctionDefinition | null
  revisionId: FunctionRevisionId | null
  /** Why it can't be saved over the function, and what brings that back. */
  why: string
  /** Saves it as a new function; where that is, once made. */
  create: (run: Run, definition: FunctionDefinition) => Promise<FunctionsPlace | null>
  open: (place: FunctionsPlace) => void
}) {
  const { form, saved, changed } = useDefinitionDraft(draftKey, definition, revisionId)
  const element = useRef<HTMLElement>(null)
  const [naming, setNaming] = useState(false)
  const [tried, setTried] = useState(false)
  const [shown, setShown] = useState(definition === null)
  if (!changed) return null
  const { values } = form
  // Its name is asked for apart, so whatever stands there isn't a problem.
  const read = readForm({ ...values, name: "check" })
  const valid = read.definition !== null
  return (
    <section ref={element} aria-label="Unsaved changes" className="flex min-w-0 flex-col gap-3" data-kept-draft>
      <Alert
        tone="warning"
        title="Your unsaved changes are still here"
        actions={
          <>
            <Button hint="Copies what you typed as text." onClick={() => void copy(formText(values), "Draft")}>
              Copy
            </Button>
            <Button
              hint="Makes a function of its own from what you typed."
              aria-pressed={naming}
              className={pressedButtonClass}
              onClick={() => {
                if (naming || valid) return setNaming(!naming)
                setTried(true)
                setShown(true)
                focusRefused(element.current, document.activeElement)
              }}
            >
              Save as new
            </Button>
            <Button
              variant="ghost"
              hint="Drops what you typed. It stays in the bin, under Recovered text."
              onClick={() => void form.discard()}
            >
              Discard
            </Button>
          </>
        }
      >
        {why}
      </Alert>
      {naming && (
        <SaveAsNewForm
          draftKey={`function-keep:${draftKey}`}
          name={name || values.name}
          taken={taken}
          valid={valid}
          open={open}
          onClose={() => setNaming(false)}
          save={(run, chosen, openNew) =>
            form.commit(async () => {
              const made = await create(run, { ...read.definition!, name: chosen })
              if (made) openNew(made)
              return made !== null
            })
          }
        />
      )}
      <Disclosure title="What you typed" lazy open={shown} onOpenChange={setShown}>
        <DefinitionFields
          form={values}
          saved={saved}
          problems={tried ? read.problems : {}}
          edit={form.ready ? form.edit : undefined}
          fixedName="Save as new asks for a name."
        />
      </Disclosure>
      {form.refusedAction}
      {form.draft.error && (
        <p role="alert" className="text-sm text-danger">
          What you typed couldn’t be kept: {form.draft.error}
        </p>
      )}
    </section>
  )
}
