// Functions beside a workflow stage's Tool calls (spec/JAVASCRIPT.md §9, Editor). What it opens is
// the chat's, not the workflow's: it stands only where the workflow edited is the one the open
// story uses, since a stage of any other is no agent there.
import { DEFAULT_WORKFLOW_REF } from "@dreamspan/shared/builtins/workflows.ts"
import type { WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { useEffect, useEffectEvent, useSyncExternalStore } from "react"
import { usePlaceList } from "../../usePlaceParam.ts"
import type { ChatSession } from "../chat/session.ts"
import { noSnapshot, noSubscribe } from "../pickers/defaults.ts"
import { useJavaScriptSettings } from "../pickers/javaScript.ts"
import { FunctionsButton, functionsPrefix, stageAgent } from "./index.tsx"

type Stage = Pick<WorkflowStage, "id" | "name" | "kind">

/** Whether `refId` is the workflow the session's story runs at the branch shown. */
function useStoryRuns(session: ChatSession | null | undefined, refId: string) {
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  if (!view?.chat || view.chat.kind === "workshop" || !view.cast) return false
  return (view.cast.workflowBinding?.ref ?? DEFAULT_WORKFLOW_REF) === refId
}

export function StageFunctions({
  stage,
  refId,
  session
}: {
  stage: Stage
  /** The workflow's library or built-in ref, as the chat's own choice names it. */
  refId: string
  session: ChatSession | null | undefined
}) {
  const { enabled } = useJavaScriptSettings()
  const here = useStoryRuns(session, refId)
  if (!enabled || !here) return null
  return (
    <div className="flex">
      <FunctionsButton session={session} agent={stageAgent(refId, stage)} />
    </div>
  )
}

/**
 * A stage's button is there only while the stage is expanded, which the URL doesn't keep: a
 * reload or a link with a stage's functions open expands that stage, and the panel opens with it.
 */
export function OpenFunctionsStage({
  refId,
  stages,
  onOpen
}: {
  refId: string
  stages: ReadonlyArray<Stage>
  onOpen: (stageId: string) => void
}) {
  const [open] = usePlaceList("open")
  const id = stages.find((stage) => {
    const prefix = functionsPrefix(stageAgent(refId, stage).id)
    return open.some((one) => one.startsWith(prefix))
  })?.id
  const show = useEffectEvent(onOpen)
  useEffect(() => {
    if (id !== undefined) show(id)
  }, [id])
  return null
}
