// The names the prompt uses for you and the character, `{{user}}` and `{{char}}` (DESIGN §5.3):
// they follow the cast, and can be kept fixed so choosing a speaker never changes them.
import { useDurableText } from "../editor/durable.tsx"
import { useState, useSyncExternalStore } from "react"
import { Button } from "../../ui/Button.tsx"
import { Field, Input } from "../../ui/Field.tsx"
import { useCast } from "./cast.ts"
import type { ChatSession } from "./session.ts"

const LABELS = {
  user: { label: "Your name", follows: "Follows your persona" },
  char: { label: "Character name", follows: "Follows the cast" }
} as const

function Binding({
  session,
  name,
  resolved,
  pinned
}: {
  session: ChatSession
  name: "user" | "char"
  resolved: string
  pinned: boolean
}) {
  // Kept as typed; until something is, it shows the value as it resolves (a remote change too).
  const typed = useDurableText(`macro:${session.id}:${name}`, "Name", resolved)
  const text = typed.text
  const setText = typed.setText
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const write = async (value: string | null) => {
    setPending(true)
    const result = await session.changeCast({ _tag: "MacroBinding", name, value })
    setPending(false)
    setError(result.ok ? null : result.error.message)
    if (result.ok) void typed.commit(async () => true)
  }
  const { label, follows } = LABELS[name]
  const changed = text !== resolved
  return (
    <form
      aria-label={`${label} in prompts`}
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (!pending && (!pinned || changed)) void write(text)
      }}
    >
      <Field
        label={
          <>
            {label} <code className="font-mono text-xs font-normal text-muted">{`{{${name}}}`}</code>
          </>
        }
        description={
          <span className="line-clamp-3 text-xs [overflow-wrap:anywhere]">
            {pinned ? "Pinned" : follows}
            {changed && ` · Currently using ${resolved || "(empty)"}`}
          </span>
        }
        error={error}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Input value={text} onValueChange={setText} disabled={pending} />
          {(!pinned || changed) && (
            <Button
              type="submit"
              pending={pending}
              hint="Use this name in prompts even when the persona or cast changes."
            >
              {pinned ? "Save" : "Pin"}
            </Button>
          )}
          {pinned && (
            <Button
              type="button"
              disabled={pending}
              hint={name === "user" ? "Follow your persona again." : "Follow the cast again."}
              onClick={() => void write(null)}
            >
              Unpin
            </Button>
          )}
        </div>
      </Field>
    </form>
  )
}

export function MacroBindings({ session }: { session: ChatSession }) {
  const { cast } = useCast()
  const forkId = useSyncExternalStore(session.subscribe, () => session.snapshot().forkId)
  if (!cast) return null
  return (
    <section aria-label="Names in prompts" className="flex flex-col gap-3">
      {(["user", "char"] as const).map((name) => (
        <Binding
          key={`${session.id}:${forkId}:${name}`}
          session={session}
          name={name}
          resolved={cast.macroNames[name]}
          pinned={cast.macroBindings[name] !== undefined}
        />
      ))}
    </section>
  )
}
