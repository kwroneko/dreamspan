// A workshop beside a story not made yet (its Workshop tab with none, or New workshop): a pending
// chat like every new chat (DraftChatPage.tsx, `OpenDraftChat` with `side:<story>:<fork>`), shown
// in the tab as a saved one is, so its first send starts it in place and nothing moves. The tab's
// URL keeps its id (`side.draft`), so a reload reopens the same one; leaving the tab leaves it,
// and the server sweeps it (its typing to recovered texts).
import type { Chat, ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import { type ComponentType, type ReactNode, useMemo, useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { usePlaceParam } from "../../usePlaceParam.ts"
import { chatPlaceKey } from "../chat/chatPlace.ts"
import { forgetSideDraft, reopenSweptDraft } from "../chat/chatStarted.ts"
import { SkeletonMessages } from "../chat/SkeletonMessages.tsx"
import { usePendingDraftChat } from "../chat/usePendingDraftChat.ts"
import { sideDraftFor, SIDE_CHAT_SCOPE } from "./sideChat.ts"

/** What the side chat's surface tells its pending chat's host. */
export interface SideDraftHost {
  /** Its first turn started it. */
  readonly onStarted: (chat: Chat) => void
  /** Swept while shown: another opens in its place. */
  readonly onDeleted: () => void
}

export function PendingSideDraft({
  story,
  storyFork,
  header,
  onCreated,
  onGone,
  Surface
}: {
  story: ChatId
  /** The story branch shown: the workshop's first branch goes with it. */
  storyFork: ForkId | null
  /** The tab's header, for the workshop once it's open (null before). */
  header: (chat: Chat | null) => ReactNode
  onCreated: (chat: Chat) => void
  onGone: () => void
  /** The tab's chat surface for a chat, as for a saved one. */
  Surface: ComponentType<{
    chat: Chat
    draft: SideDraftHost
    storyFork: ForkId | null
    header: ReactNode
    onGone: () => void
  }>
}) {
  const draftFor = sideDraftFor(story, storyFork)
  const [named, setNamed] = usePlaceParam(chatPlaceKey(SIDE_CHAT_SCOPE, "draft"), "")
  const [initialReopen] = useState(() => reopenSweptDraft(draftFor, named === "" ? null : (named as ChatId)))
  const { chat, error, markStarted, onDeleted, retry, retryQuiet } = usePendingDraftChat({
    draftFor,
    initialReopen,
    onAlreadyStarted: (value, reopen) => {
      if (reopen !== null) forgetSideDraft(draftFor, reopen)
      onCreated(value)
    },
    onPendingOpened: (value) => {
      if (value.id !== named) setNamed(value.id, true)
    }
  })
  const host = useMemo<SideDraftHost>(
    () => ({
      onStarted: (made) => {
        if (!markStarted()) return
        forgetSideDraft(draftFor, made.id)
        onCreated(made)
      },
      onDeleted
    }),
    [draftFor, onCreated, markStarted, onDeleted]
  )
  if (chat !== null)
    return (
      <Surface key={chat.id} chat={chat} draft={host} storyFork={storyFork} header={header(chat)} onGone={onGone} />
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header(null)}
      {error ? (
        <div className="px-3 pt-2">
          <ErrorAlert
            error={error}
            actions={
              <Button hint="Retries opening the new workshop." variant="ghost" onClick={retry}>
                Try again
              </Button>
            }
          />
        </div>
      ) : (
        <SkeletonMessages onRetry={retryQuiet} />
      )}
    </div>
  )
}
