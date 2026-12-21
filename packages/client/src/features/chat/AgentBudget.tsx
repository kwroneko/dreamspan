import type { LcmSettingsView } from "@dreamspan/shared/lcm.ts"
import { useEffect, useState, useSyncExternalStore } from "react"
import type { ChatSession } from "./session.ts"

export function AgentBudget({ settings }: { settings: LcmSettingsView }) {
  const { room, now, stage } = settings
  if (!room || !now) return <p className="text-sm text-muted">Context estimate unavailable.</p>
  const used = room.fixed + now.recent + now.layer
  const remaining = room.context - used - room.reply
  const n = (amount: number) => amount.toLocaleString()
  return (
    <div data-testid="agent-context-estimate" className="text-sm text-muted">
      <p>
        <span className="font-medium text-text">{stage?.name ?? "Writer"} · estimated context</span> {n(used)} of{" "}
        {n(room.context)} tokens
      </p>
      <p>
        {n(room.fixed)} fixed · {n(now.recent)} recent · {n(now.layer)} summaries · {n(room.reply)} reserved for output
      </p>
      <p className={remaining < 0 ? "text-danger" : undefined}>
        {remaining < 0 ? n(-remaining) + " over budget" : n(remaining) + " remaining"}. Any new handoffs are still
        pending.
      </p>
    </div>
  )
}

export function HistoryBudget({ session, stageId }: { session: ChatSession; stageId: string }) {
  const { forkId, leafSlotId, lcmVersion } = useSyncExternalStore(session.subscribe, session.snapshot)
  const [read, setRead] = useState<{ key: string; settings: LcmSettingsView } | null>(null)
  const key = JSON.stringify([stageId, forkId, leafSlotId, lcmVersion])
  useEffect(() => {
    let live = true
    void session
      .call((client) => client("GetLcmSettings", { chatId: session.id, stageId, forkId, leafSlotId }))
      .then((result) => {
        if (live && result.ok) setRead({ key, settings: result.value })
      })
    return () => {
      live = false
    }
  }, [session, stageId, forkId, leafSlotId, key])
  return read?.key === key ? <AgentBudget settings={read.settings} /> : null
}
