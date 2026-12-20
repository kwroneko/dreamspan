import { type ReactNode, useState } from "react"
import { SlotOutlet } from "../../slots.tsx"
import { castSections, replySettingIds } from "./presentation.tsx"
import { buttonClass } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { defaultSpeaker, nameOf, replyFaces, useCast } from "./cast.ts"
import { useDecisionPointOn } from "../decisions/index.tsx"
import { replyPolicyOf } from "./replyPolicy.ts"
import { replyChange, ReplyPicker } from "./ReplyFrom.tsx"
import type { ChatSession } from "./session.ts"
import { composerChoice, useComposerChoice } from "./speaker.ts"

/** Keep the three plug-in controls independent, with the per-send choice immediately below. */
export function ReplySettingsRow({ session, children }: { session: ChatSession; children?: ReactNode }) {
  return (
    <section
      aria-label="Who replies"
      className="flex flex-wrap items-end gap-x-4 gap-y-2 border-t border-border py-2 empty:hidden"
    >
      {replySettingIds.map((id) => (
        <SlotOutlet key={id} slot={castSections} only={id} props={{ session }} />
      ))}
      {children}
    </section>
  )
}

export function ReplyChoicesSetting({ session }: { session: ChatSession }) {
  const view = useCast()
  const choice = useComposerChoice(session)
  const [error, setError] = useState<string | null>(null)
  const faces = replyFaces(view.cast, choice.speaker ?? defaultSpeaker(view.cast))
  const picked = choice.replyFrom !== null && faces.includes(choice.replyFrom) ? choice.replyFrom : null
  const label = !choice.loaded ? "…" : (nameOf(view, picked) ?? (choice.noReplies ? "No one" : "Auto"))
  const order = replyPolicyOf(view.cast)?.label ?? "the chat’s reply order"
  const decision = useDecisionPointOn("next")
  return (
    <ReplySettingsRow session={session}>
      <div className="grid w-full grid-cols-[auto_minmax(6.5rem,1fr)] items-center gap-x-2 text-sm">
        <span>Next reply override</span>
        <ReplyPicker
          label="Next reply override"
          autoDetail={
            decision ? `A decision model can choose the speaker. Otherwise, use ${order}.` : `Follow ${order}.`
          }
          triggerClassName={`${buttonClass("ghost")} max-w-full min-w-0 justify-self-end text-accent!`}
          disabled={!choice.loaded || (!faces.length && !choice.noReplies)}
          hint={`Next reply override is set to ${label}. Choose who replies next.`}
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
        {choice.loaded && (picked !== null || choice.noReplies) && (
          <p className="col-span-full text-xs text-muted">
            {picked !== null
              ? `For one reply, then ${choice.noReplies ? "No one" : "Auto"}.`
              : "No replies to your messages until you change this."}
          </p>
        )}
        {error && (
          <p role="alert" className="col-span-full text-danger">
            {error}
          </p>
        )}
      </div>
    </ReplySettingsRow>
  )
}
