// This chat's Context setting (spec/CHARACTER-CONTEXT.md §2, §9.2 unit CU1): one shared context
// (the default: every reply sees the whole chat) or separate contexts (each character's reply sees
// only what it was present for). The choices are the server's registered context views, so a
// plugin's own view is offered too. It applies from the latest message on, on this branch, as
// every chat setting does.
import { ReferenceFolder } from "./agent/ReferenceFolder.tsx"
import { useActiveWorkflowSlots } from "../pickers/workflowSelection.ts"
import { useState, useSyncExternalStore } from "react"
import type { AppError } from "../../errors.ts"
import { RadioGroup } from "../../ui/Choice.tsx"
import { Fieldset } from "../../ui/Field.tsx"
import { contextChoices } from "./contextChoices.ts"
import type { ChatSession } from "./session.ts"

/** What the setting does, when, and what the model sees: one example, no internals. */
const CONTEXT_ABOUT =
  "Who sees what in a group chat, from the latest message on. With one shared context, every reply sees the whole chat. With separate contexts, each character's reply sees only what that character was there for. Example: you mark Wren away in the Cast tab while Mira and Tobin talk; Wren's next reply leaves their talk out, with a line saying she wasn't there for those messages. A narrator always sees everything."

/** Shown while separate contexts are on: what they cost. */
const SEPARATE_COST =
  "Costs more: once a character misses part of the chat, its replies start differently from the others', so less of the context is reused from the cache. Summaries also run once for each character that missed something, as well as once for the whole chat."

type SendPresence = "off" | "optional" | "required"
const PRESENT_ABOUT =
  "Requires Separate contexts. Let each reply say which characters are there for it, from the next reply on this branch. Anyone it leaves out is marked away starting with that message, and is back once a reply names them again. Example: Wren's reply has Mira walk out and names only Wren and Tobin, so Mira is away until a later reply names her. Your own character and a narrator never change this way."
export function ContextSetting({ session }: { session: ChatSession }) {
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<AppError | null>(null)
  const { usesReferences } = useActiveWorkflowSlots(session)
  const changePresence = async (mode: SendPresence) => {
    setPending("presence")
    const outcome = await session.changeCast({ _tag: "SendPresence", mode })
    setPending(null)
    setError(outcome.ok ? null : outcome.error)
  }
  if (cast === null) return null
  const { value, options } = contextChoices(cast, pending === "presence" ? null : pending)
  const change = async (view: string) => {
    setPending(view)
    const outcome = await session.changeCast({ _tag: "ContextPerSpeaker", view })
    setPending(null)
    setError(outcome.ok ? null : outcome.error)
  }
  return (
    <section aria-label="Context" className="flex flex-col gap-2">
      <Fieldset legend="Context" about={CONTEXT_ABOUT}>
        <RadioGroup
          aria-label="Context"
          value={value}
          disabled={pending !== null}
          onValueChange={(next) => void change(next)}
          options={options}
        />
        <p className="text-sm text-muted">
          One shared context also shares earlier messages and threads joined under separate contexts. A join explicitly
          kept separate stays separate.
        </p>
        {value === "separate" && <p className="text-sm text-warning">{SEPARATE_COST}</p>}
      </Fieldset>
      {(value === "separate" || cast.sendPresence !== undefined) && (
        <Fieldset legend="Who's in the scene" about={PRESENT_ABOUT}>
          <RadioGroup<SendPresence>
            aria-label="Who's in the scene"
            value={cast.sendPresence ?? "off"}
            disabled={pending !== null}
            onValueChange={(mode) => void changePresence(mode)}
            options={[
              { value: "off", label: "Replies don't say", description: "Only you, or a tool, mark someone away." },
              {
                value: "optional",
                label: "Replies may say",
                description: "A reply can name who's there when someone leaves or returns."
              },
              { value: "required", label: "Replies must say", description: "Every reply names who's there." }
            ]}
          />
        </Fieldset>
      )}
      {usesReferences && <ReferenceFolder session={session} />}
      {error && (
        <p role="alert" className="text-sm text-danger">
          Context wasn't changed: {error.message}
        </p>
      )}
    </section>
  )
}
