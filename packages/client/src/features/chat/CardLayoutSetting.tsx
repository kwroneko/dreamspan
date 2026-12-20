// Card rotation applies independently of tools; otherwise cards follow the preset's layout.
import { useState, useSyncExternalStore } from "react"
import { Switch } from "../../ui/Choice.tsx"
import type { ChatSession } from "./session.ts"

export function CardLayoutSetting({ session }: { session: ChatSession }) {
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const [pending, setPending] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (cast === null) return null
  const on = pending ?? cast.cardsRotation === true
  const change = async (next: boolean) => {
    setPending(next)
    const outcome = await session.changeCast({ _tag: "CardsRotation", on: next })
    setPending(null)
    setError(outcome.ok ? null : `Card swap wasn't changed: ${outcome.error.message}`)
  }
  return (
    <section aria-label="Cards" className="flex flex-col gap-2 border-t border-border py-2">
      <Switch
        trailing
        about="Your persona stays in the prompt. With card swap off, the preset controls where all character cards appear."
        checked={on}
        disabled={pending !== null}
        onCheckedChange={(next) => void change(next)}
        description={
          on
            ? "Only the replying character’s card is sent. This reduces prompt caching."
            : "Send only the replying character’s card."
        }
      >
        Card swap
      </Switch>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
