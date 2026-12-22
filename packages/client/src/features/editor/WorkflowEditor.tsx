import { useContext, useState } from "react"
import { DEFAULT_WORKING_BUDGET, MAX_WORKING_BUDGET, MIN_WORKING_BUDGET } from "@dreamspan/shared/agentLimits.ts"
import type { WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { validateDoc } from "@dreamspan/shared/editing.ts"
import { Switch } from "../../ui/Choice.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { TabRow } from "../../ui/Tabs.tsx"
import type { ChatSession } from "../chat/session.ts"
import { OpenFunctionsStage } from "../functions/StageFunctions.tsx"
import { NumberField, TextField } from "./controls.tsx"
import { SearchNavigation } from "./searchNavigation.ts"
import { type EditorStore, useWorkingDoc } from "./store.ts"
import { WorkflowStages } from "./WorkflowStages.tsx"
import { WorkflowSlots } from "./WorkflowSlots.tsx"

const tabs = [
  { value: "stages", label: "Stages", description: "Execution order, tools, instructions and handoffs." },
  { value: "slots", label: "Slots", description: "Models, presets and tools you can choose in chat." },
  { value: "options", label: "Options", description: "Description, spoilers and working context." }
] as const
type Section = (typeof tabs)[number]["value"]
type Props = { layout: "column" | "document"; session?: ChatSession | null | undefined }
export type WorkflowView = Props & { doc: WorkflowDoc; store?: EditorStore | undefined; refId: string }

export function WorkflowEditor(
  props: Props & ({ readOnly: true; doc: WorkflowDoc; refId: string } | { readOnly?: false; store: EditorStore })
) {
  return props.readOnly ? <WorkflowBody {...props} /> : <EditableWorkflow {...props} />
}

function EditableWorkflow({ store, ...props }: Props & { store: EditorStore }) {
  const doc = useWorkingDoc(store) as WorkflowDoc
  return <WorkflowBody {...props} store={store} refId={store.refId} doc={doc} />
}

function WorkflowBody(props: WorkflowView) {
  const { doc, store } = props
  const match = useContext(SearchNavigation)
  const [last, setLast] = useState<typeof match>(null)
  const [page, setPage] = useState<Section>("stages")
  const [expanded, setExpanded] = useState<readonly string[]>([])
  if (match !== last) {
    setLast(match)
    if (match) {
      const [group, target] = match.path
      setPage(group === "slots" ? "slots" : group === "stages" ? "stages" : "options")
      if (group === "stages" && typeof target === "string" && target.startsWith("id="))
        setExpanded([...new Set([...expanded, target.slice(3)])])
    }
  }
  // Shared validation includes schema bounds and validateWorkflowDoc's graph and slot checks.
  const validation = validateDoc("workflow", doc)
  return (
    <div className="@container flex min-w-0 flex-col gap-4 text-sm [overflow-wrap:anywhere]">
      <TabRow
        label="Workflow sections"
        tabs={tabs}
        value={page}
        onValueChange={setPage}
        className="@max-[24rem]:[&_[role=tab]]:px-1.5"
      />
      {!validation.ok && (
        <Alert tone="warning" title="Fix these issues before saving">
          <ul className="list-disc pl-4">
            {validation.problems.map((problem, i) => (
              <li key={i}>{problem}</li>
            ))}
          </ul>
        </Alert>
      )}
      {props.session && (
        <OpenFunctionsStage
          refId={props.refId}
          stages={doc.stages}
          onOpen={(id) => {
            setPage("stages")
            setExpanded((before) => (before.includes(id) ? before : [...before, id]))
          }}
        />
      )}
      {page === "stages" ? (
        <WorkflowStages {...props} expanded={expanded} setExpanded={setExpanded} />
      ) : page === "slots" ? (
        <WorkflowSlots {...props} />
      ) : (
        <div className="flex max-w-3xl flex-col gap-4">
          {store ? (
            <TextField store={store} path={["description"]} label="Description" rows={3} />
          ) : (
            <p>{doc.description || "No description"}</p>
          )}
          <Switch
            disabled={!store}
            checked={!!doc.spoiler_safe}
            onCheckedChange={(v) => store?.setValue(["spoiler_safe"], v)}
            about="Keep behind-the-scenes details out of the steps shown during a turn."
          >
            Spoiler-safe steps (DM mode)
          </Switch>
          {store ? (
            <NumberField
              store={store}
              path={["working_budget"]}
              label="Working context budget (tokens)"
              integer
              optional
              min={MIN_WORKING_BUDGET}
              max={MAX_WORKING_BUDGET}
              about={`Leave blank for ${DEFAULT_WORKING_BUDGET} tokens. Choose ${MIN_WORKING_BUDGET} to ${MAX_WORKING_BUDGET}.`}
            />
          ) : (
            <p>Working context budget · {doc.working_budget ?? DEFAULT_WORKING_BUDGET} tokens</p>
          )}
        </div>
      )}
    </div>
  )
}
