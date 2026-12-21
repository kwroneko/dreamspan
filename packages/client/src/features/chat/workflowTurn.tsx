import { createContext, useMemo, type ReactNode } from "react"
import { persistentAgents } from "@dreamspan/shared/stageLcm.ts"
import { effectiveStageTrigger, planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import type { StageTrigger, WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"
import type { ChatSession } from "./session.ts"

interface BackgroundOption {
  readonly stage: WorkflowStage
  readonly startsBeforeReply: boolean
  readonly trigger: StageTrigger
}

interface Turn {
  hasWorkflowHistory?: boolean
  spoilerSafe: boolean
  background: readonly WorkflowStage[]
  backgroundPlans: readonly BackgroundOption[]
  /** The agents with a history of their own (spec/PERSISTENT-AGENTS.md); null until the workflow is read. */
  agents: readonly WorkflowStage[] | null
}
const empty: Turn = { spoilerSafe: false, background: [], backgroundPlans: [], agents: [] }
export const WorkflowTurnContext = createContext<Turn>(empty)

/** Share one execution plan across the timeline, independent of streamed text and picker changes. */
export function WorkflowTurnProvider({ session, children }: { session: ChatSession; children: ReactNode }) {
  const { doc, workshop, loaded, stageTriggers } = useWorkflowSelection(session)
  const turn = useMemo(() => {
    if (workshop) return empty
    if (!loaded) return { ...empty, spoilerSafe: true, agents: null }
    if (!doc) return empty
    try {
      const plan = planWorkflowStages(doc)
      return {
        spoilerSafe: doc.spoiler_safe === true,
        agents: persistentAgents(doc),
        hasWorkflowHistory: doc.stages.some((s) => s.enabled && (s.kind !== "reply" || s.continuity === "persistent")),
        background: plan.backgroundStages.map((p) => p.stage),
        backgroundPlans: plan.backgroundStages.map((p) => ({
          stage: p.stage,
          startsBeforeReply: p.startsBeforeReply,
          trigger: effectiveStageTrigger(p.stage, stageTriggers)
        }))
      }
    } catch {
      return empty
    }
  }, [doc, workshop, loaded, stageTriggers])
  return <WorkflowTurnContext value={turn}>{children}</WorkflowTurnContext>
}
