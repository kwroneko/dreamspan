// A persistent workflow stage as the summarizer addresses it (spec/PERSISTENT-AGENTS.md §3, §4). The
// plan names each history with summaries of its own by its audience key (db/lcmAudience.ts); a
// persistent stage's holds its agent token, and in separate contexts its speaker's identities too.
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { awayAt } from "@dreamspan/shared/knowledge.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import { agentToken, audienceIds, characterIds } from "../db/lcmAudience.ts"

/** One persistent stage of a workflow about to run, or done running, for a reply. */
export interface StageAgent {
  /** The bound workflow reference, not the underlying entity id. */
  readonly workflowKey: string
  /** The stage's id; empty for the workflow's Writer. */
  readonly stageId: string
  /** The reply's speaker, whose view the stage reads in separate contexts. */
  readonly speaker?: string | null
}

/**
 * Who speaks in a reply that names nobody: the first character present, as the assembler's cast has it
 * (`castOf`), so a stage waits for the view it is then assembled in.
 */
export const replySpeaker = (state: ChatState, named: string | null): string | null => {
  if (named !== null) return named
  const away = awayAt(state)
  const played = state.playedByMe.at(-1)
  return (
    [...state.participants, ...state.playedByMe].find(
      (e) => e !== played && !state.absent.includes(e) && !away.includes(e)
    ) ?? null
  )
}

/** The stage's token, as `audienceIds` names it in the audience of its summaries. */
export const stageAgentToken = (agent: Pick<StageAgent, "workflowKey" | "stageId">) =>
  stageToken(agent.workflowKey, agent.stageId)

/** The agent an audience key belongs to; undefined for the story's summaries and a character's view. */
export const audienceAgent = (audience: string | null) =>
  audience === null ? undefined : agentToken(audienceIds(audience))

/** Whether a token names a workflow's Writer, which runs for every reply. */
export const isWriterToken = (token: string) => {
  const [, stageId] = JSON.parse(token.slice("@agent:".length)) as [string, string]
  return stageId === ""
}

/**
 * The `provider_compactions.stage_id` of an audience's native compactions: the agent's token, or
 * empty for the story's own history. Null where a character's view restricts the history: a native
 * compaction can't leave out what the character missed, so there is none.
 */
export const nativeStageOf = (audience: string | null): string | null => {
  if (audience === null) return ""
  const ids = audienceIds(audience)
  return characterIds(ids) === undefined ? (agentToken(ids) ?? "") : null
}

/**
 * Which of a plan's audiences a stage reads when it runs for its speaker: the speaker's view of that
 * agent, else the agent's own over the whole path. Undefined: the plan keeps no summaries for it.
 */
export const stageAudience = (views: ReadonlyArray<string> | undefined, agent: StageAgent) => {
  const token = stageAgentToken(agent)
  const own = (views ?? []).filter((audience) => audienceAgent(audience) === token)
  const speaker = agent.speaker
  return (
    (speaker ? own.find((audience) => characterIds(audienceIds(audience))?.includes(speaker)) : undefined) ??
    own.find((audience) => characterIds(audienceIds(audience)) === undefined)
  )
}
