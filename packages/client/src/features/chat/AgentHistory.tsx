// The way into the history browser (AgentHistoryPage.tsx) from a stage card or the Summaries tab:
// a link, so it opens in a new browser tab too.
import type { TurnCompaction } from "@dreamspan/shared/lcm.ts"
import type { HistoryEventDetail } from "@dreamspan/shared/agentHistoryApi.ts"
import type { EntityId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { useNavigate } from "@tanstack/react-router"
import { useEffect, useState, useSyncExternalStore } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { usePlaceParam } from "../../usePlaceParam.ts"
import { Dialog } from "../../ui/Dialog.tsx"
import { LinkButton } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Disclosure } from "../../ui/Surface.tsx"
import { useCanOpenBeside } from "../workbench/OpenBeside.tsx"
import { useWorkbench, useWorkbenchTab } from "../workbench/tab.tsx"
import { useChatPlaceKey } from "./chatPlace.ts"
import { agentHistoryHref, SUMMARIES_OF } from "./agentHistoryPlace.ts"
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
  slotId,
  attempt,
  event
}: {
  session: ChatSession
  stageId: string
  versionId?: VersionId | undefined
  slotId?: SlotId | undefined
  attempt?: string
  event?: string
}) {
  const { open, wide } = useOpenHistoryLink()
  const viewer = useSyncExternalStore(session.subscribe, () => session.snapshot().lcmViewer)
  const view = session.snapshot()
  const turn = slotId ?? view.entries.find((e) => e.version.id === versionId)?.slotId
  const href = agentHistoryHref(session.id, {
    fork: view.forkId,
    viewer,
    stageId,
    ...(turn && versionId ? { turn, version: versionId } : {}),
    ...(attempt ? { attempt } : {}),
    ...(event ? { event } : {})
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
      {event ? "Open agent history" : "Agent history"}
    </LinkButton>
  )
}

interface TurnWorkProps {
  session: ChatSession
  stageId: string
  agent: string
  turn: TurnCompaction
}

/** One marker for a turn, even if the agent compacted between several exchanges. */
export function TurnWorkMarker({ session, stageId, agent, turn }: TurnWorkProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-1 px-3 text-xs text-muted">
      <span>
        {agent} compacted earlier steps{turn.events.length > 1 ? ` ×${turn.events.length}` : ""}
        {turn.events.every((event) => !event.preview) && " (provider text private)"}
      </span>
      <OpenAgentHistory
        session={session}
        stageId={stageId}
        slotId={turn.slotId}
        versionId={turn.versionId}
        attempt={turn.rolloutId}
        event={turn.events[0]!.id}
      />
    </div>
  )
}

/** The history link opens the full event among the original calls and results. */
export function TurnWorkSummaries({
  session,
  stageId,
  turns
}: Pick<TurnWorkProps, "session" | "stageId"> & { turns: readonly TurnCompaction[] | undefined }) {
  if (!turns?.length) return null
  return (
    <section aria-label="In-turn summaries" className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">Earlier steps within turns</h3>
      <p className="text-xs text-muted">Open a summary in agent history to see the original steps alongside it.</p>
      {turns.map((turn) => (
        <Disclosure
          key={turn.versionId}
          lazy
          className="rounded-md border border-border px-3 py-2 text-sm"
          title={`Message ${turn.number} · ${turn.events.length === 1 ? "1 compaction" : `${turn.events.length} compactions`}`}
        >
          {turn.events.map((event) => (
            <div key={event.id} className="mt-2 border-t border-border pt-2">
              <p className="whitespace-pre-wrap break-words">
                {event.preview || "The provider kept this summary private."}
              </p>
              <OpenAgentHistory
                session={session}
                stageId={stageId}
                slotId={turn.slotId}
                versionId={turn.versionId}
                attempt={turn.rolloutId}
                event={event.id}
              />
            </div>
          ))}
        </Disclosure>
      ))}
    </section>
  )
}

/** A link to an earlier swipe opens its text over the story, leaving the selected version alone. */
export function HistoryMessage({ session, view }: { session: ChatSession; view: ChatView }) {
  const [slot] = usePlaceParam(useChatPlaceKey("slot"), "")
  const [version, setVersion] = usePlaceParam(useChatPlaceKey("version"), "")
  const [viewer] = usePlaceParam(SUMMARIES_OF, "")
  if (!slot || !version || !view.forkId || viewer !== (view.lcmViewer ?? "")) return null
  const entry = view.entries.find((e) => e.slotId === slot)
  if (!entry || entry.version.id === version) return null
  return (
    <HistorySwipe
      key={`${view.forkId}/${slot}/${version}/${viewer}`}
      session={session}
      viewer={view.lcmViewer}
      forkId={view.forkId}
      slotId={entry.slotId}
      versionId={version as VersionId}
      close={() => setVersion("", true)}
    />
  )
}

function HistorySwipe({
  session,
  viewer,
  forkId,
  slotId,
  versionId,
  close
}: {
  session: ChatSession
  viewer: EntityId | null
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
        client("ReadAgentHistoryEvent", {
          chatId: session.id,
          forkId,
          ...(viewer ? { viewer } : {}),
          slotId,
          versionId,
          stageId: "",
          eventId: "story"
        })
      )
      .then((result) => {
        if (active) setRead(result)
      })
    return () => {
      active = false
    }
  }, [session, forkId, viewer, slotId, versionId])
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
