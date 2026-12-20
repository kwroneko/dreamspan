import { useState } from "react"
import { buttonClass } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { defaultSpeaker, nameOf, replyFaces, useCast } from "./cast.ts"
import { replyChange, ReplyPicker } from "./ReplyFrom.tsx"
import type { ChatSession } from "./session.ts"
import { composerChoice, useComposerChoice } from "./speaker.ts"

export function ReplyChoicesSetting({ session }: { session: ChatSession }) {
  const view = useCast()
  const choice = useComposerChoice(session)
  const [error, setError] = useState<string | null>(null)
  const faces = replyFaces(view.cast, choice.speaker ?? defaultSpeaker(view.cast))
  const picked = choice.replyFrom !== null && faces.includes(choice.replyFrom) ? choice.replyFrom : null
  const label = !choice.loaded ? "…" : (nameOf(view, picked) ?? (choice.noReplies ? "No one" : "Auto"))
  return (
    <div
      role="group"
      aria-label="Who replies"
      className="grid min-h-11 grid-cols-[auto_minmax(0,1fr)] items-center gap-2 border-t border-border py-2 text-sm"
    >
      <span>Next reply</span>
      <ReplyPicker
        label="Choose next reply"
        triggerClassName={`${buttonClass("ghost")} max-w-full min-w-0 justify-self-end text-accent!`}
        disabled={!choice.loaded || (!faces.length && !choice.noReplies)}
        hint={`Next reply: ${label}. Choose who replies next.`}
        chip={
          <>
            <span data-layout-name className="truncate">
              {label}
            </span>
            <Icon name="down" size={14} className="shrink-0" />
          </>
        }
        candidates={faces}
        muted={view.cast?.absent ?? []}
        away={view.cast?.away ?? []}
        picked={picked}
        noReplies={choice.noReplies}
        onPick={(pick) =>
          void composerChoice(session)
            .change(replyChange(pick))
            .then((result) => setError(result.ok ? null : result.error.message))
        }
      />
      {error && (
        <p role="alert" className="col-span-full text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
