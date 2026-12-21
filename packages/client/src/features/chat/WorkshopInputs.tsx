import type { ForkId } from "@dreamspan/shared/chat.ts"
import type { WorkshopInput } from "@dreamspan/shared/workshopApi.ts"
import { useEffect, useState } from "react"
import { Button } from "../../ui/Button.tsx"
import type { ChatSession } from "./session.ts"

// Re-read on entry, submission and completion. While working, also follow submissions
// and deliveries from other tabs. No pending input is ever posted as a new turn.
export function WorkshopInputs({
  session,
  forkId,
  active,
  revision,
  recover
}: {
  session: ChatSession
  forkId: ForkId
  active: boolean
  revision: number
  recover: (text: string) => void
}) {
  const [inputs, setInputs] = useState<ReadonlyArray<WorkshopInput>>([])
  const [refresh, setRefresh] = useState(0)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const result = await session.call((client) => client("PendingWorkshopInputs", { chatId: session.chatId, forkId }))
      if (closed) return
      if (result.ok) setInputs(result.value)
      setError(result.ok ? null : result.error.message)
      if (active || !result.ok || result.value.some((row) => row.active)) timer = setTimeout(() => void read(), 2000)
    }
    void read()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [session, forkId, active, revision, refresh])
  const dismiss = async (id: string) => {
    const result = await session.call((client) => client("DismissWorkshopInput", { chatId: session.chatId, id }))
    if (result.ok) setRefresh((n) => n + 1)
    else setError(result.error.message)
  }
  if (!inputs.length && !error) return null
  return (
    <div aria-live="polite" className="flex max-h-40 flex-col gap-1 overflow-y-auto text-sm">
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {inputs.map((row) => (
        <div key={row.id} className="rounded-md border border-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{row.answer ? "Your answer" : "Your steer"}</span>
            <span className="text-muted">
              {row.active ? "Waiting for the next model request" : "Reply ended before delivery"}
            </span>
            {!row.active && (
              <>
                <Button
                  variant="ghost"
                  hint="Add this text to your draft without sending it."
                  onClick={() => recover(row.text)}
                >
                  Copy to composer
                </Button>
                <Button variant="ghost" hint="Hide this undelivered message." onClick={() => void dismiss(row.id)}>
                  Dismiss
                </Button>
              </>
            )}
          </div>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{row.text}</p>
        </div>
      ))}
    </div>
  )
}
