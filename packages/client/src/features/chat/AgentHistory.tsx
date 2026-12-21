// The way into the history browser (AgentHistoryPage.tsx) from a stage card or the Summaries tab:
// a link, so it opens in a new browser tab too.
import type { HistoryEventDetail } from "@dreamspan/shared/agentHistoryApi.ts"
import type { ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { useNavigate } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { usePlaceParam } from "../../usePlaceParam.ts"
import { Dialog } from "../../ui/Dialog.tsx"
import { LinkButton } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { useCanOpenBeside } from "../workbench/OpenBeside.tsx"
import { useWorkbench, useWorkbenchTab } from "../workbench/tab.tsx"
import { useChatPlaceKey } from "./chatPlace.ts"
import { agentHistoryHref } from "./agentHistoryPlace.ts"
import type { ChatSession, ChatView, Outcome } from "./session.ts"

/** A tab may already be showing this chat or agent at a different place. Always visit the new URL. */
export function useOpenHistoryLink() {
  const store = useWorkbench()
  const tab = useWorkbenchTab()
  const navigate = useNavigate()
  const wide = useCanOpenBeside()
  const open = (href: string) => {
    if (wide && store) store.openNextTo(tab ? store.frameOf(tab.tabId) : undefined, href)
    else void navigate({ href })
  }
  return { open, wide }
}

/**
 * Opens an agent's history beside the chat: at one swipe's run with `versionId`, else at the latest
 * work. `stageId` is the workflow stage's id, `""` for Reply.
 */
export function OpenAgentHistory({
  session,
  stageId,
  versionId,
  slotId
}: {
  session: ChatSession
  stageId: string
  versionId?: VersionId | undefined
  slotId?: SlotId | undefined
}) {
  const { open, wide } = useOpenHistoryLink()
  const view = session.snapshot()
  const turn = slotId ?? view.entries.find((e) => e.version.id === versionId)?.slotId
  const href = agentHistoryHref(session.id, {
    fork: view.forkId,
    stageId,
    ...(turn && versionId ? { turn, version: versionId } : {})
  })
  return (
    <LinkButton
      href={href}
      onOpen={() => open(href)}
      variant="ghost"
      className="h-6! gap-1! px-1.5! text-xs!"
      hint={`Opens what this agent received and did${turn === undefined ? " on this branch" : ", at this reply"}, updated as it works${wide ? ", beside the chat" : ""}.`}
    >
      <Icon name="history" size={11} />
      Agent history
    </LinkButton>
  )
}

/** A link to an earlier swipe opens its text over the story, leaving the selected version alone. */
export function HistoryMessage({ session, view }: { session: ChatSession; view: ChatView }) {
  const [slot] = usePlaceParam(useChatPlaceKey("slot"), "")
  const [version, setVersion] = usePlaceParam(useChatPlaceKey("version"), "")
  if (!slot || !version || !view.forkId) return null
  const entry = view.entries.find((e) => e.slotId === slot)
  if (!entry || entry.version.id === version) return null
  return (
    <HistorySwipe
      key={`${view.forkId}/${slot}/${version}`}
      session={session}
      forkId={view.forkId}
      slotId={entry.slotId}
      versionId={version as VersionId}
      close={() => setVersion("", true)}
    />
  )
}

function HistorySwipe({
  session,
  forkId,
  slotId,
  versionId,
  close
}: {
  session: ChatSession
  forkId: ForkId
  slotId: SlotId
  versionId: VersionId
  close: () => void
}) {
  const [read, setRead] = useState<Outcome<HistoryEventDetail> | null>(null)
  useEffect(() => {
    let active = true
    void session
      .call((client) =>
        client("ReadAgentHistoryEvent", { chatId: session.id, forkId, slotId, versionId, stageId: "", eventId: "story" })
      )
      .then((result) => {
        if (active) setRead(result)
      })
    return () => {
      active = false
    }
  }, [session, forkId, slotId, versionId])
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && close()}
      title="Swipe from agent history"
      description="The story currently uses a different swipe."
    >
      {read === null ? (
        <p className="text-sm text-muted">Loading the message…</p>
      ) : read.ok ? (
        <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{read.value.text}</p>
      ) : (
        <ErrorAlert error={read.error} />
      )}
    </Dialog>
  )
}
