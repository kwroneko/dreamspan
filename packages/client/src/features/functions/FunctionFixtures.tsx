// Testing a function in its editor (spec/JAVASCRIPT.md §9, Editor): an input, the results its
// tools give in order, and what came of the last run. It runs only when the user presses Run test,
// and what's in the function's boxes then, saved or not. The test's own boxes are one durable
// draft per function (editor/durable.tsx); what a run gave is kept only while it's shown.
import { functionUses } from "@dreamspan/shared/functions.ts"
import { type FunctionTestResult, MAX_TEST_RESULTS, MAX_TEST_TOOLS } from "@dreamspan/shared/functionTestApi.ts"
import { Deferred, Effect } from "effect"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Checkbox } from "../../ui/Choice.tsx"
import { CodeEditor } from "../../ui/CodeEditor.tsx"
import { Field, Fieldset, Input, Textarea } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Alert, Disclosure } from "../../ui/Surface.tsx"
import { IconButton } from "../../ui/Tooltip.tsx"
import { useDurableForm, useOpenPlace } from "../editor/durable.tsx"
import { UserDraftUndo } from "../editor/userDraft.tsx"
import { definitionText } from "./definition.ts"
import {
  EMPTY_FIXTURES,
  type FixtureForm,
  fixtureKey,
  type FixtureProblems,
  moved,
  NEW_RESULT,
  newTool,
  placeOf,
  readFixtures,
  replaced,
  requestOf,
  type ResultForm,
  type RunFunctionTest,
  type ToolForm,
  toolName,
  USUAL_CODE,
  withResultFor
} from "./fixtures.ts"
import { FixtureResult } from "./FixtureResult.tsx"
import type { FunctionTestProps } from "./testing.ts"

const DRAFT = "Function test"
const useFixtureForm = (key: string) => useDurableForm<FixtureForm>(key, DRAFT, EMPTY_FIXTURES)
type FixtureDraft = ReturnType<typeof useFixtureForm>
const isEmpty = (form: FixtureForm) => JSON.stringify(form) === JSON.stringify(EMPTY_FIXTURES)

/** The new function last tested in this tab: once created it's another function, and takes its test along. */
interface LastNew {
  readonly key: string
  readonly place: string
  readonly definition: string
}
let lastNew: LastNew | null = null
const setLastNew = (next: LastNew | null) => {
  lastNew = next
}

export function FunctionFixtures(props: FunctionTestProps & { readonly runTest: RunFunctionTest }) {
  const [open, setOpen] = useOpenPlace("function-test")
  // While the boxes don't make a function its name can't be read: it's still the one it had.
  const [name, setName] = useState(props.definition?.name ?? null)
  if (props.definition !== null && props.definition.name !== name) setName(props.definition.name)
  const key = fixtureKey(props, name)
  return (
    <Disclosure
      title="Test"
      lazy
      open={open}
      onOpenChange={setOpen}
      hint="Try the code with an input and tool results you write. Real tools aren’t used."
    >
      {key === null ? (
        <p className="text-sm text-muted">Fix what’s wrong in the function’s boxes to test it.</p>
      ) : (
        <Fixtures key={key} {...props} draftKey={key} />
      )}
    </Disclosure>
  )
}

function Fixtures({
  draftKey,
  runTest,
  ...props
}: FunctionTestProps & { readonly runTest: RunFunctionTest; readonly draftKey: string }) {
  const { definition, revisionId, unsaved } = props
  const form = useFixtureForm(draftKey)
  const { values } = form
  const { fixtures, problems } = readFixtures(values)
  const edit = form.ready ? form.edit : undefined
  const [tried, setTried] = useState(false)
  const shownProblems: FixtureProblems = tried ? problems : new Map()

  const text = definition === null ? null : definitionText(definition)
  const place = placeOf(props)
  const untouched = isEmpty(values)
  useEffect(() => {
    if (revisionId !== null || text === null) return
    setLastNew(untouched ? null : { key: draftKey, place, definition: text })
  }, [revisionId, text, untouched, draftKey, place])
  const [from, setFrom] = useState(() =>
    revisionId !== null && !unsaved && lastNew?.place === place && lastNew.definition === text ? lastNew.key : null
  )

  const action = useAction()
  const [ran, setRan] = useState<{ readonly of: string; readonly result: FunctionTestResult } | null>(null)
  const stop = useRef<(() => void) | null>(null)
  // Leaving stops it: nobody would see what it gives.
  useEffect(() => () => stop.current?.(), [])
  const request = definition === null || fixtures === null ? null : requestOf(props, definition, fixtures)
  const run = async () => {
    setTried(true)
    if (request === null || stop.current !== null) return
    const stopped = Deferred.makeUnsafe<null>()
    stop.current = () => void Deferred.doneUnsafe(stopped, Effect.succeed(null))
    setRan(null)
    // The call losing the race is interrupted, and the server with it.
    const answer = await action.run((client) => Effect.raceFirst(Deferred.await(stopped), runTest(client, request)))
    stop.current = null
    if (answer.ok && answer.value !== null) setRan({ of: JSON.stringify(request), result: answer.value })
  }

  const setTools = (tools: ReadonlyArray<ToolForm>) => edit?.({ tools })
  const resultCount = values.tools.reduce((sum, { results }) => sum + results.length, 0)
  const full = resultCount >= MAX_TEST_RESULTS
  const toolsFull = full || values.tools.length >= MAX_TEST_TOOLS
  const names = new Set(values.tools.map(({ tool }) => toolName(tool)))
  const without = definition === null ? [] : functionUses(definition).tools.filter((tool) => !names.has(tool))
  const missing = ran?.result.outcome._tag === "MissingResult" ? ran.result.outcome.tool : null
  return (
    <>
      {from !== null && <TakeAlong from={from} into={form} done={() => setFrom(null)} />}
      <Fieldset legend="Test input" about="The arguments, as a JSON object. The code gets them as args.">
        <CodeEditor
          label="Test input"
          value={values.input}
          base={values.input}
          mono
          language="json"
          textActions={false}
          rows={3}
          readOnly={edit === undefined}
          onChange={(input) => edit?.({ input })}
        />
        <Problem text={shownProblems.get("input")} />
      </Fieldset>
      <Fieldset
        legend="Tool results"
        about="What each tool gives the code: its first call gets the first result, and so on. Functions it calls with fn run too, and their tools take results from here."
      >
        {values.tools.map((tool, index) => (
          <ToolResults
            key={index}
            tool={tool}
            index={index}
            problems={shownProblems}
            full={full}
            edit={edit && ((next) => setTools(replaced(values.tools, index, next)))}
            remove={() => setTools(values.tools.filter((_, at) => at !== index))}
          />
        ))}
        {without.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-sm text-muted">The code uses</span>
            {without.map((tool) => (
              <Button
                key={tool}
                hint={`Adds a result for ${tool}.`}
                className="max-w-full"
                disabled={edit === undefined || toolsFull}
                onClick={() => setTools([...values.tools, newTool(tool)])}
              >
                <Icon name="plus" />
                <span className="truncate font-mono text-xs">tools.{tool}</span>
              </Button>
            ))}
          </div>
        )}
        <div>
          <Button
            variant="ghost"
            disabled={edit === undefined || toolsFull}
            focusableWhenDisabled
            hint={
              toolsFull
                ? `A test has at most ${MAX_TEST_TOOLS} tools and ${MAX_TEST_RESULTS} results.`
                : "Adds a tool by name."
            }
            onClick={() => setTools([...values.tools, newTool("")])}
          >
            <Icon name="plus" />
            Add a tool
          </Button>
        </div>
      </Fieldset>
      {tried && request === null && (
        <Alert tone="danger" title="Not run">
          {definition === null
            ? "Fix what’s wrong in the function’s boxes first."
            : (problems.get("size") ?? "Fix what’s marked above, then run it again.")}
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          pending={action.pending}
          disabled={edit === undefined || from !== null}
          focusableWhenDisabled
          hint="Runs the code as it’s written now, once. Nothing is saved and no real tool is used."
          onClick={() => void run()}
        >
          <Icon name="play" />
          Run test
        </Button>
        <Button
          variant="ghost"
          disabled={!action.pending}
          focusableWhenDisabled
          hint={action.pending ? "Stops the test." : "No test is running."}
          onClick={() => stop.current?.()}
        >
          Stop
        </Button>
        <Button
          variant="ghost"
          disabled={edit === undefined || untouched}
          focusableWhenDisabled
          hint={
            untouched
              ? "The test is empty."
              : "Empties the input and the results. They stay in the bin, under Recovered text."
          }
          onClick={() => {
            setTried(false)
            setRan(null)
            action.clearError()
            void form.discard()
          }}
        >
          Clear
        </Button>
        <UserDraftUndo draft={form.draft} />
        {form.refusedAction}
      </div>
      {form.draft.error && <Problem text={`What you typed couldn’t be kept: ${form.draft.error}`} />}
      <ErrorAlert error={action.error} title="The test wasn’t run" />
      {ran && (
        <FixtureResult
          result={ran.result}
          outdated={ran.of !== (request && JSON.stringify(request))}
          addResult={
            missing !== null && edit && !(names.has(missing) ? full : toolsFull)
              ? () => setTools(withResultFor(values.tools, missing))
              : undefined
          }
        />
      )}
    </>
  )
}

/** Moves the test of a function just created to it, unless it has one, and ends the new function's. */
function TakeAlong({ from, into, done }: { from: string; into: FixtureDraft; done: () => void }) {
  const source = useFixtureForm(from)
  const take = useEffectEvent(() => {
    if (isEmpty(into.values)) into.edit(source.values)
    void source.commit(async () => true).then(done)
  })
  const taken = useRef(false)
  const ready = source.ready && into.ready
  useEffect(() => {
    if (!ready || taken.current) return
    taken.current = true
    setLastNew(null)
    take()
  }, [ready])
  return null
}

const Problem = ({ text }: { text: string | undefined }) =>
  text === undefined ? null : (
    <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">
      {text}
    </p>
  )

/** Results shown at first, and how many more each time. */
const FIRST_RESULTS = 10
const MORE_RESULTS = 25

function ToolResults({
  tool,
  index,
  problems,
  full,
  edit,
  remove
}: {
  tool: ToolForm
  index: number
  problems: FixtureProblems
  /** No room for another result. */
  full: boolean
  edit: ((next: ToolForm) => void) | undefined
  remove: () => void
}) {
  const [limit, setLimit] = useState(FIRST_RESULTS)
  const { results } = tool
  const name = toolName(tool.tool)
  // One with a problem is shown however far down it is.
  const shown = results.reduce(
    (most, _, at) => (problems.has(`data:${index}:${at}`) ? Math.max(most, at + 1) : most),
    limit
  )
  const setResults = (next: ReadonlyArray<ResultForm>) => edit?.({ ...tool, results: next })
  return (
    <section
      aria-label={name === "" ? "New tool" : `Results of tools.${name}`}
      data-fixture-tool={name}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex min-w-0 items-end justify-between gap-2">
        <Field label="Tool" about="Its name, as the code calls it." error={problems.get(`tool:${index}`)}>
          <Input
            value={tool.tool}
            readOnly={edit === undefined}
            maxLength={210}
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => edit?.({ ...tool, tool: event.currentTarget.value })}
          />
        </Field>
        <IconButton
          label={name === "" ? "Remove this tool" : `Remove tools.${name}`}
          hint="Removes the tool and its results. Undo brings them back."
          icon="trash"
          disabled={edit === undefined}
          onClick={remove}
        />
      </div>
      <ol className="flex min-w-0 flex-col gap-3">
        {results.slice(0, shown).map((result, at) => (
          <li key={at} className="border-t border-border pt-3">
            <ResultBoxes
              result={result}
              number={at + 1}
              count={results.length}
              problem={problems.get(`data:${index}:${at}`)}
              edit={edit && ((change) => setResults(replaced(results, at, { ...result, ...change })))}
              move={(to) => {
                setResults(moved(results, at, to))
                setLimit(Math.max(limit, to + 1))
              }}
              remove={() => setResults(results.filter((_, other) => other !== at))}
            />
          </li>
        ))}
      </ol>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {results.length > shown && (
          <Button
            variant="ghost"
            hint="Shows more of this tool’s results."
            onClick={() => setLimit(shown + MORE_RESULTS)}
          >
            Show more ({results.length - shown})
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={edit === undefined || full}
          focusableWhenDisabled
          hint={full ? `A test has at most ${MAX_TEST_RESULTS} results.` : "Adds the result of the next call."}
          onClick={() => {
            setLimit(Math.max(shown, results.length + 1))
            setResults([...results, NEW_RESULT])
          }}
        >
          <Icon name="plus" />
          Add a result
        </Button>
      </div>
      <Checkbox
        checked={tool.repeatLast}
        disabled={edit === undefined}
        hint="Further calls get the last result again. Without this, a call with no result left ends the test."
        onCheckedChange={(repeatLast) => edit?.({ ...tool, repeatLast })}
      >
        Repeat the last result
      </Checkbox>
    </section>
  )
}

function ResultBoxes({
  result,
  number,
  count,
  problem,
  edit,
  move,
  remove
}: {
  result: ResultForm
  number: number
  count: number
  problem: string | undefined
  edit: ((change: Partial<ResultForm>) => void) | undefined
  move: (to: number) => void
  remove: () => void
}) {
  const readOnly = edit === undefined
  return (
    <div role="group" aria-label={`Result ${number}`} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <span className="text-sm font-medium">Call {number}</span>
          <Segmented
            label={`What call ${number} does`}
            size="compact"
            inlineDescription={false}
            value={result.fails ? "fails" : "returns"}
            options={[
              { value: "returns", label: "Returns", description: "The call gives the code this text and data." },
              { value: "fails", label: "Fails", description: "The call throws an error the code can catch." }
            ]}
            onValueChange={(kind) => edit?.({ fails: kind === "fails" })}
          />
        </div>
        <div className="flex items-center">
          <IconButton
            label={`Move result ${number} up`}
            icon="up"
            disabled={readOnly || number === 1}
            onClick={() => move(number - 2)}
          />
          <IconButton
            label={`Move result ${number} down`}
            icon="down"
            disabled={readOnly || number === count}
            onClick={() => move(number)}
          />
          <IconButton
            label={`Remove result ${number}`}
            icon="trash"
            disabled={readOnly || count === 1}
            onClick={remove}
          />
        </div>
      </div>
      {result.fails ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Message">
            <Input
              value={result.message}
              readOnly={readOnly}
              maxLength={2000}
              fullWidth
              onChange={(event) => edit?.({ message: event.currentTarget.value })}
            />
          </Field>
          <Field label="Code" about="What the code reads as error.code.">
            <Input
              value={result.code}
              readOnly={readOnly}
              maxLength={100}
              placeholder={USUAL_CODE}
              spellCheck={false}
              className="font-mono"
              onChange={(event) => edit?.({ code: event.currentTarget.value })}
            />
          </Field>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Text" about="What the code reads as result.text.">
            <Textarea
              value={result.text}
              readOnly={readOnly}
              rows={3}
              onChange={(event) => edit?.({ text: event.currentTarget.value })}
            />
          </Field>
          <Field label="Data" about="Optional JSON, which the code reads as result.data." error={problem}>
            <Textarea
              value={result.data}
              readOnly={readOnly}
              rows={3}
              spellCheck={false}
              placeholder="None"
              className="font-mono"
              onChange={(event) => edit?.({ data: event.currentTarget.value })}
            />
          </Field>
        </div>
      )}
    </div>
  )
}
