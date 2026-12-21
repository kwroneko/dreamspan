// The way into the history browser (AgentHistoryPage.tsx) from a stage card or the Summaries tab:
// a link, so it opens in a new browser tab too.
import type { VersionId } from "@dreamspan/shared/chat.ts"
import { LinkButton } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { useOpenBesideThis } from "../workshop/storyLink.tsx"
import { agentHistoryHref } from "./agentHistoryPlace.ts"
import type { ChatSession } from "./session.ts"

/**
 * Opens an agent's history beside the chat: at one swipe's run with `versionId`, else at the latest
 * work. `stageId` is the workflow stage's id, `""` for Reply.
 */
export function OpenAgentHistory({
  session,
  stageId,
  versionId
}: {
  session: ChatSession
  stageId: string
  versionId?: VersionId | undefined
}) {
  const { open, wide } = useOpenBesideThis()
  const view = session.snapshot()
  const entry = versionId === undefined ? undefined : view.entries.find((e) => e.version.id === versionId)
  const href = agentHistoryHref(session.id, {
    fork: view.forkId,
    stageId,
    ...(entry === undefined ? {} : { turn: entry.slotId, version: entry.version.id })
  })
  return (
    <LinkButton
      href={href}
      onOpen={() => open(href)}
      variant="ghost"
      className="h-6! gap-1! px-1.5! text-xs!"
      hint={`Opens what this agent received and did${entry === undefined ? " on this branch" : ", at this reply"}, updated as it works${wide ? ", beside the chat" : ""}.`}
    >
      <Icon name="history" size={11} />
      Agent history
    </LinkButton>
  )
}
