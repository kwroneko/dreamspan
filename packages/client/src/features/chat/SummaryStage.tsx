// Whose summaries a chat shows, when its workflow has agents that keep a history of their own
// (spec/PERSISTENT-AGENTS.md §5): the Writer's, or one agent's. The choice is the pane's URL
// (`summaryStage`, absent for the Writer), so a reload or a copied link shows the same, and the
// chat's session follows it: the timeline, the coverage rail and the Summaries tab change together.
import type { WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { MAIN_STAGE } from "@dreamspan/shared/stageLcm.ts"
import { useContext, useEffect, useSyncExternalStore } from "react"
import { usePlaceNotice, usePlaceParam } from "../../usePlaceParam.ts"
import { Select } from "../../ui/Select.tsx"
import { TabRow } from "../../ui/Tabs.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { SUMMARY_STAGE_PARAM } from "./chatViewParams.ts"
import type { ChatSession } from "./session.ts"
import { WorkflowTurnContext } from "./workflowTurn.tsx"

type Agent = Pick<WorkflowStage, "id" | "name">

/** The agent the URL names, or the Writer when the branch's workflow has no such agent. */
export const stageOfUrl = (raw: string, agents: ReadonlyArray<Agent>) =>
  agents.some((agent) => agent.id === raw) ? raw : MAIN_STAGE

/** Keeps the session to the URL, once the branch's workflow is read; an agent it lacks leaves the URL. */
export function StageOfUrl({ session }: { session: ChatSession }) {
  const { agents } = useContext(WorkflowTurnContext)
  const [raw, setRaw] = usePlaceParam(SUMMARY_STAGE_PARAM, "")
  const stage = agents === null ? null : stageOfUrl(raw, agents)
  usePlaceNotice(
    stage !== null && raw !== stage ? "This agent is unavailable on this branch. Showing the Writer’s summaries." : null
  )
  useEffect(() => {
    if (stage === null) return
    session.setLcmStage(stage)
    if (raw !== stage) setRaw(stage, true)
  }, [session, stage, raw, setRaw])
  return null
}

const WRITER = "The Writer's summaries: what the chat's replies read."
const about = (agent: Agent) => `What ${agent.name} reads: the messages it shares with the chat, and its own work.`

/** The agents offered, whose summaries were asked for, and the choice. */
export function useSummaryStage(session: ChatSession) {
  const { agents } = useContext(WorkflowTurnContext)
  const stage = useSyncExternalStore(session.subscribe, () => session.snapshot().lcmStage)
  const [, setRaw] = usePlaceParam(SUMMARY_STAGE_PARAM, "")
  return {
    agents: agents ?? [],
    stage,
    name: agents?.find((agent) => agent.id === stage)?.name ?? null,
    choose: (stageId: string) => setRaw(stageId, true)
  }
}

/** Over the Summaries tab: the Writer, then each agent. */
export function SummaryStageTabs({ session }: { session: ChatSession }) {
  const { agents, stage, choose } = useSummaryStage(session)
  const main = useSyncExternalStore(session.subscribe, () => session.snapshot().mainLcm)
  if (agents.length === 0) return null
  const badge = (active = false, failed = false) =>
    active || failed ? (
      <span className={failed ? "text-xs text-danger" : "text-xs text-muted"} role="status">
        {active ? "Summarizing…" : "Failed"}
      </span>
    ) : undefined
  return (
    <div data-testid="summary-stages" className="shrink-0 px-4 pt-2">
      <TabRow
        label="Whose summaries"
        tabs={[
          // `writer:` can't be a stage's id: ids are plain slugs.
          {
            value: "writer:",
            label: "Writer",
            description: WRITER,
            after: badge(
              main?.jobs.some((j) => j.status !== "failed"),
              !!main?.failed.length || main?.jobs.some((j) => j.status === "failed")
            )
          },
          ...agents.map((agent) => {
            const work = main?.agentWork?.find((i) => i.stageId === agent.id)
            return {
              value: agent.id,
              label: agent.name,
              description: about(agent),
              after: badge(work?.active, work?.failed)
            }
          })
        ]}
        value={stage === MAIN_STAGE ? "writer:" : stage}
        onValueChange={(value) => choose(value === "writer:" ? MAIN_STAGE : value)}
      />
    </div>
  )
}

/** The same choice at the end of the chat's Messages and Summaries bar. */
export function SummaryStageSelect({
  agents,
  stage,
  onChoose
}: {
  agents: ReadonlyArray<Agent>
  stage: string
  onChoose: (stageId: string) => void
}) {
  return (
    <Tooltip label="Whose summaries the chat shows.">
      <span className="flex w-28 shrink-0 sm:w-40" data-summary-stage="">
        <Select
          ariaLabel="Whose summaries"
          className="h-7! px-2!"
          items={[
            { value: MAIN_STAGE, label: "Writer", description: WRITER },
            ...agents.map((agent) => ({ value: agent.id, label: agent.name, description: about(agent) }))
          ]}
          value={stage}
          onValueChange={onChoose}
        />
      </span>
    </Tooltip>
  )
}
