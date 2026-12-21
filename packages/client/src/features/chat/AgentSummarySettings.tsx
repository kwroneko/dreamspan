import { AgentBudget } from "./AgentBudget.tsx"
// What a persistent agent's summary settings add over the chat's (spec/PERSISTENT-AGENTS.md §4):
// whether it follows the Writer, whether it summarizes at all, the model that writes its
// summaries, and how its next compaction runs. The other settings are the same controls the chat
// has (LcmFields.tsx), each following the Writer's until changed here.
import type { AgentSummarizer, ContextLcmChange } from "@dreamspan/shared/lcmSettings.ts"
import type { AgentEnable, CompactionMethod, LcmSettingsView } from "@dreamspan/shared/lcm.ts"
import { type ReactNode, useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { ModelSelect } from "../pickers/ModelPicker.tsx"
import { EnableLcmDialog } from "./EnableLcmDialog.tsx"
import { modelValue, parseModelValue, useModelChoices } from "./modelChoices.ts"
import type { ChatSession } from "./session.ts"

type Stage = NonNullable<LcmSettingsView["stage"]>
type StageWrite = (change: ContextLcmChange) => Promise<string | null>

const reasons: Record<CompactionMethod["reason"], string> = {
  disabled: "summaries are off here.",
  chosen: "chosen in Compaction mode.",
  thinking_on: "Preserve thinking is on and the model supports it.",
  thinking_off: "Preserve thinking is off.",
  unsupported: "the model has no compaction of its own.",
  no_model: "no model is chosen."
}
/** How older messages are compacted here, and why: "Dreamspan LCM: Preserve thinking is off." */
export const compactionText = ({ method, reason }: CompactionMethod) =>
  `${method === "native" ? "Provider-native" : method === "lcm" ? "Dreamspan LCM" : "Nothing is compacted"}: ${reasons[reason]}`

export function CompactionLine({ compaction }: { compaction: CompactionMethod | undefined }) {
  return compaction ? (
    <p data-testid="compaction-method" className="text-sm text-muted">
      <span className="font-medium text-text">Next compaction</span> {compactionText(compaction)}
    </p>
  ) : null
}

/** Every setting of the agent's own, given back to the Writer's. */
export const followWriter = (customized: ReadonlyArray<string>): ContextLcmChange =>
  Object.fromEntries(customized.map((field) => [field, null])) as ContextLcmChange

/**
 * The settings as the shared controls show them for an agent: its own fields are its own, and
 * every other one follows, wherever the Writer has it from.
 */
export const agentFields = (view: LcmSettingsView, stage: Stage): LcmSettingsView => ({
  ...view,
  resolved: {
    ...view.resolved,
    from: Object.fromEntries(
      Object.keys(view.resolved.from).map((field) => [
        field,
        stage.customized.includes(field) ? ("chat" as const) : ("account" as const)
      ])
    )
  }
})

type ModelMode = "follow" | "agent" | "own"
const modeOf = (own: AgentSummarizer | null): ModelMode => (own === null ? "follow" : own === "agent" ? "agent" : "own")

export const needsApproval = (value: AgentEnable, mainOn: boolean, enabled: boolean, hasHistory: boolean) =>
  hasHistory && !enabled && (value === "on" || mainOn)

export function AgentSummarySettings({
  session,
  settings,
  stage,
  write,
  children
}: {
  session: ChatSession
  settings: LcmSettingsView
  stage: Stage
  write: StageWrite
  children: ReactNode
}) {
  const [problem, setProblem] = useState<string | null>(null)
  const [enabling, setEnabling] = useState<AgentEnable | null>(null)
  const save = async (change: ContextLcmChange) => setProblem(await write(change))
  const own = stage.customized.length
  const mainOn = stage.main["enabled"] === true
  const enabled = !stage.customized.includes("enabled") ? "follow" : settings.resolved.enabled ? "on" : "off"
  const chooseEnabled = (value: AgentEnable | "off") => {
    // All three ways to enable must show the estimate before changing any settings.
    const hasHistory = session.snapshot().leafSlotId !== null
    if (value !== "off" && needsApproval(value, mainOn, settings.resolved.enabled, hasHistory)) {
      setEnabling(value)
      return
    }
    void save(
      value === "followAll" ? followWriter(stage.customized) : { enabled: value === "follow" ? null : value === "on" }
    )
  }
  const picked = stage.summarizer !== null && stage.summarizer !== "agent" ? stage.summarizer : null
  const models = useModelChoices(
    true,
    [picked, stage.model, stage.summaryModel].flatMap((m) => (m ? [modelValue(m.connection, m.model)] : []))
  )
  const label = (model: Stage["model"]) =>
    model ? (models.find((m) => m.value === modelValue(model.connection, model.model))?.label ?? null) : null
  // "Another model" waits for the model: nothing is written until one is picked.
  const [picking, setPicking] = useState(false)
  const mode = picking ? "own" : modeOf(stage.summarizer)
  const chooseMode = (next: ModelMode) => {
    setPicking(next === "own")
    if (next !== "own") void save({ summarizer: next === "agent" ? "agent" : null })
  }
  const writes = label(stage.summaryModel)
  return (
    <>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
        <p data-testid="agent-follows" className="text-sm text-muted">
          {own === 0
            ? "Follows the Writer's summary settings."
            : `${own} ${own === 1 ? "setting" : "settings"} of its own. The rest follow the Writer's.`}
        </p>
        {own > 0 && (
          <Button
            hint="Drops every setting of this agent's own, so it follows the Writer's again."
            onClick={() => chooseEnabled("followAll")}
          >
            Follow the Writer
          </Button>
        )}
      </div>
      <Field label="Summaries" about="Whether this agent's older messages and work are summarized.">
        <Select
          ariaLabel="This agent's summaries"
          value={enabled}
          onValueChange={chooseEnabled}
          items={[
            {
              value: "follow",
              label: `Follow the Writer (${mainOn ? "on" : "off"})`,
              description: "On or off as the chat's are."
            },
            { value: "on", label: "On", description: "On for this agent, also while the chat's are off." },
            {
              value: "off",
              label: "Off",
              description: "This agent's oldest messages are left out when they don't fit."
            }
          ]}
        />
      </Field>
      <Field
        label="Summary model"
        about="Writes this agent's summaries from here on, on this branch."
        description={writes ? `Written with ${writes}.` : undefined}
      >
        <Select
          ariaLabel="This agent's summary model"
          value={mode}
          onValueChange={chooseMode}
          items={[
            {
              value: "follow",
              label: "Follow the Writer's choice",
              description: "The chat's summary model, or this agent's own model when the chat uses its current one."
            },
            {
              value: "agent",
              label: "This agent's model",
              description: `The model the agent works with${label(stage.model) ? `: ${label(stage.model)}` : ""}.`
            },
            { value: "own", label: "Another model", description: "Pick a model for this agent's summaries." }
          ]}
        />
      </Field>
      {mode === "own" && (
        <ModelSelect
          ariaLabel="Model for this agent's summaries"
          items={models}
          value={picked ? modelValue(picked.connection, picked.model) : null}
          placeholder="Choose a model"
          onValueChange={(value) => {
            setPicking(false)
            void save({ summarizer: parseModelValue(value) })
          }}
        />
      )}
      <CompactionLine compaction={settings.compaction} />
      <AgentBudget settings={settings} />
      {problem && (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      )}
      {children}
      {enabling && (
        <EnableLcmDialog
          session={session}
          stageId={stage.id}
          agent={stage.name}
          workflow={stage.workflow}
          agentEnable={enabling}
          onOpenChange={(open) => {
            if (!open) setEnabling(null)
          }}
        />
      )}
    </>
  )
}
