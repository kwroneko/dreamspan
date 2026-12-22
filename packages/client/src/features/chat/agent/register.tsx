// Agent replies in the client (spec/AGENTIC.md §5, §6), as registered parts a plugin can replace:
// a stopped reply's Resume, the steps inside a reply and its header badge, the run inspector's
// tools and steps (with their edits), the Activity tab, tool permissions, and the answer to a
// call that waits for the user, under its step.
import { lazy, Suspense, type ComponentProps } from "react"
import { Loading } from "../../../ui/Spinner.tsx"
import { chatPanels, lazyPanel, type PanelProps } from "../panels.tsx"
import {
  chatSettingSections,
  messageDirections,
  messageHeaderDetails,
  reasoningPanels,
  runInspectorSections,
  runInspectorTranscript
} from "../presentation.tsx"
import { PostAndBackgroundStages, Steps, StepsBadge } from "./Steps.tsx"
import { cardDefinitionSections } from "../../editor/cardSections.ts"
import { invokeMessageAction, messageActions, viewOf } from "../messageActions.tsx"
import { resumeOffer } from "./resume.ts"
import { stepActions } from "./stepActions.ts"
import { ClarificationPanel } from "./ClarificationPanel.tsx"
import { ApprovalPanel } from "./ApprovalPanel.tsx"
import { ScriptCalls, ScriptCode, ScriptImages, ScriptResultSection } from "./ScriptSteps.tsx"
import { ScriptFunctions, ScriptLog } from "./ScriptFunctions.tsx"
import { ScriptScratch } from "./ScriptScratch.tsx"
import { scriptSections } from "./scripts.ts"
import { SubagentPanel } from "./SubagentPanel.tsx"

const RunSteps = lazy(() => import("./RunSteps.tsx").then((m) => ({ default: m.RunSteps })))
const RunAttempts = lazy(() => import("./RunSteps.tsx").then((m) => ({ default: m.RunAttempts })))
const AgentPermissionsSection = lazy(() =>
  import("./AgentPermissionsSection.tsx").then((m) => ({ default: m.AgentPermissionsSection }))
)
const AgentEditableFields = lazy(() =>
  import("./AgentEditableFields.tsx").then((m) => ({ default: m.AgentEditableFields }))
)

export const registerAgent = () => [
  // Resume (DESIGN §7.5 [D]): an agent reply that stopped or failed, carried on as a new version.
  messageActions.register({
    id: "message.resume",
    order: 25,
    group: "change",
    pinned: true,
    available: ({ entry }) => resumeOffer(entry.version) !== null,
    disabled: ({ entry }) => resumeOffer(entry.version)?.disabled ?? null,
    run: async ({ session, entry, report }) => report(await session.resumeVersion(entry)),
    describe: viewOf((context) => ({
      label: "Resume",
      icon: "play",
      hint: "Carries on this reply from where it stopped, as a new swipe.",
      onSelect: () => invokeMessageAction("message.resume", context, "button")
    }))
  }),
  // Above the reasoning: the steps came before the final turn's reasoning and text.
  reasoningPanels.register({ id: "agent.steps", order: 5, component: Steps }),
  // Below the prose: blocking post-write stages and independent async background stages.
  messageDirections.register({ id: "agent.post-and-background-stages", order: 5, component: PostAndBackgroundStages }),
  messageHeaderDetails.register({ id: "message.steps-badge", order: 15, component: StepsBadge }),
  // A call that asks the user first: what it will do, and Allow, Allow in this workshop, Decline.
  stepActions.register({ id: "agent.clarification", order: 11, component: ClarificationPanel }),
  stepActions.register({ id: "agent.approval", order: 10, component: ApprovalPanel }),
  // The subagent an `agent` call started (spec/SUBAGENTS.md §7): its row, with Stop and Inspect.
  stepActions.register({ id: "agent.subagent", order: 20, component: SubagentPanel }),
  // An opened script (spec/JAVASCRIPT.md §7): its code, what it did, what it gave back, and what it kept.
  scriptSections.register({ id: "script.code", order: 10, component: ScriptCode }),
  scriptSections.register({ id: "script.calls", order: 20, component: ScriptCalls }),
  scriptSections.register({ id: "script.functions", order: 25, component: ScriptFunctions }),
  scriptSections.register({ id: "script.images", order: 30, component: ScriptImages }),
  scriptSections.register({ id: "script.result", order: 40, component: ScriptResultSection }),
  scriptSections.register({ id: "script.log", order: 50, component: ScriptLog }),
  scriptSections.register({ id: "script.scratch", order: 60, component: ScriptScratch }),
  // Above the sent messages: how the run tried to reply. After them: its tools and steps.
  runInspectorSections.register({
    id: "inspector.reply-attempts",
    order: 10,
    component: (props: ComponentProps<typeof RunAttempts>) => (
      <Suspense fallback={null}>
        <RunAttempts {...props} />
      </Suspense>
    )
  }),
  runInspectorTranscript.register({
    id: "inspector.run-steps",
    order: 10,
    component: (props: ComponentProps<typeof RunSteps>) => (
      <Suspense fallback={<Loading label="Loading the steps…" />}>
        <RunSteps {...props} />
      </Suspense>
    )
  }),
  chatSettingSections.register({
    id: "settings.agent-permissions",
    order: 21,
    component: (props: ComponentProps<typeof AgentPermissionsSection>) => (
      <Suspense fallback={null}>
        <AgentPermissionsSection {...props} />
      </Suspense>
    )
  }),
  // A card's own Model may change list, under its prompt fields.
  cardDefinitionSections.register({
    id: "card.agent-editable-fields",
    order: 50,
    component: (props: ComponentProps<typeof AgentEditableFields>) => (
      <Suspense fallback={null}>
        <AgentEditableFields {...props} />
      </Suspense>
    )
  }),
  chatPanels.register({
    id: "activity",
    label: "Activity",
    description: "Model work in this chat that wrote no message: summaries and checks, with their tokens and cost.",
    order: 95,
    icon: "activity",
    component: lazyPanel(
      () =>
        import("./ActivityPanel.tsx").then((m) => ({
          default: (props: PanelProps) => <m.ActivityPanel {...props} />
        })),
      "activity"
    )
  })
]
