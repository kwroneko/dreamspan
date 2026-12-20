import { createContext, useMemo, type ReactNode } from "react"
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
  spoilerSafe: boolean
  background: readonly WorkflowStage[]
  backgroundPlans: readonly BackgroundOption[]
}
const empty: Turn = { spoilerSafe: false, background: [], backgroundPlans: [] }
export const WorkflowTurnContext = createContext<Turn>(empty)

/** Share one execution plan across the timeline, independent of streamed text and picker changes. */
export function WorkflowTurnProvider({ session, children }: { session: ChatSession; children: ReactNode }) {
  const { doc, workshop, loaded, stageTriggers } = useWorkflowSelection(session)
  const turn = useMemo(() => {
    if (workshop) return empty
    if (!loaded) return { ...empty, spoilerSafe: true }
    if (!doc) return empty
    try {
      const plan = planWorkflowStages(doc)
      return {
        spoilerSafe: doc.spoiler_safe === true,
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
