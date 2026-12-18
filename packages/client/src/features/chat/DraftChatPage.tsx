// The new-chat pages (DESIGN §2.1, owner 2026-11-23): a new chat with a card
// (`/cards/$entityId/chat`), a group's (`/groups/$chatId/new`) or one with nobody in it yet
// (`/new/chat`) is a real chat, pending until its first turn (the server's `OpenDraftChat`),
// shown by the chat page itself: its greetings are messages, its composer, panels and request
// inspector the saved chat's. Nothing lists it and it changes nothing until it is started, so a
// page left behind leaves nothing (the server sweeps it, its typing to recovered texts).
//
// The URL keeps `?draft=<id>`, so a reload reopens the same chat; each fresh visit draws its
// greetings afresh. Once its first turn started it, the URL becomes the chat's own, in place.
import type { Chat, ChatId, EntityId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { DraftFor } from "@dreamspan/shared/draftChatApi.ts"
import { useNavigate, useParams, useSearch } from "@tanstack/react-router"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { beforeReply } from "./replyHooks.ts"
import { EMPTY_CHAT_TITLE } from "./ChatsPage.tsx"
import { useTitle } from "../shell.tsx"
import { type DraftHost, OpenChat } from "./ChatPage.tsx"
import { preloadChatPage } from "./chatPageLoader.ts"
import { useIsPanelTab } from "./panels.tsx"
import { carryPanelFocus } from "./ChatPanels.tsx"
import { seedChat } from "./session.ts"
import { rememberReplaced } from "./chatStarted.ts"
import { ChatSkeleton } from "./SkeletonMessages.tsx"
import { FinishMeantTitle, meantTitle } from "./meantTitle.tsx"
import { ROLL_PARAM } from "./RollBar.tsx"
import { usePendingDraftChat } from "./usePendingDraftChat.ts"

/** The search param naming the page's pending chat, so a reload reopens it. */
export const DRAFT_PARAM = "draft"

type DraftSearch = (search: Record<string, unknown>, chatId: ChatId) => Record<string, unknown>

function DraftChat({
  draftFor,
  onOpened,
  prepareSearch
}: {
  draftFor: DraftFor
  /** A pending chat was opened for the page: a fresh one, or (`reopened`) the one its URL named. */
  onOpened?: ((chat: Chat, reopened: boolean) => void) | undefined
  prepareSearch?: DraftSearch | undefined
}) {
  const search = useSearch({ strict: false }) as Record<string, unknown>
  const named =
    typeof search[DRAFT_PARAM] === "string" && search[DRAFT_PARAM] !== "" ? (search[DRAFT_PARAM] as ChatId) : null
  const navigate = useNavigate()
  useEffect(preloadChatPage, [])

  const { chat, error, markStarted, onDeleted, switchTo, retry, retryQuiet } = usePendingDraftChat({
    draftFor,
    initialReopen: named,
    beforeOpen: beforeReply,
    onAlreadyStarted: (value) => {
      void navigate({
        to: "/chats/$chatId",
        params: { chatId: value.id },
        search: ({ [DRAFT_PARAM]: _draft, [ROLL_PARAM]: _roll, ...prev }: Record<string, unknown>) => prev,
        replace: true
      })
    },
    onPendingOpened: (value, { reopened, replaced }) => {
      if (replaced !== null) rememberReplaced(value.id, replaced)
      // A reopened one too: a reload before the rename this tab meant for it still names it.
      onOpened?.(value, reopened)
      if (!reopened)
        void navigate({
          to: ".",
          search: (prev: Record<string, unknown>) => ({
            ...(prepareSearch?.(prev, value.id) ?? prev),
            [DRAFT_PARAM]: value.id
          }),
          replace: true,
          resetScroll: false
        })
    }
  })

  // The tab was sent to another of this entry's new chats (a workbench tab keeps its page, by
  // path): that one opens here, rather than the composer staying on the first.
  const [followed, setFollowed] = useState(named)
  if (named !== followed) {
    setFollowed(named)
    if (named !== null && chat !== null && named !== chat.id) {
      switchTo(named)
    }
  }
  // A new chat asked for with Guidance on (New chat with this cast) starts with it on, once.
  const [guidance] = useState(search.guidance === "on" && named === null)
  const host = useMemo<DraftHost>(
    () => ({
      guidance,
      onStarted: (view) => {
        if (view.chat === null || !markStarted()) return
        // The chat's own page opens on what this one shows, with no loading state in between.
        seedChat(view.chat.id, {
          chat: view.chat,
          forkId: view.forkId,
          leafSlotId: view.leafSlotId,
          entries: view.entries,
          older: view.older,
          newer: view.newer,
          cast: view.cast
        })
        // Focus on the panel's tabs stays on the same tab of the chat's own page.
        carryPanelFocus(view.chat.id, Boolean(document.activeElement?.closest("[data-chat-panel-tabs]")))
        void navigate({
          to: "/chats/$chatId",
          params: { chatId: view.chat.id },
          search: ({ [DRAFT_PARAM]: _draft, [ROLL_PARAM]: _roll, ...prev }: Record<string, unknown>) => prev,
          replace: true,
          resetScroll: false
        })
      },
      onDeleted
    }),
    [navigate, guidance, markStarted, onDeleted]
  )
  const fork = typeof search.fork === "string" && search.fork !== "" ? (search.fork as ForkId) : null
  const slot = typeof search.slot === "string" ? (search.slot as SlotId) : null
  const validPanel = useIsPanelTab(search.panel)
  const panel = validPanel ? (search.panel as string) : null
  if (chat !== null) return <OpenChat chatId={chat.id} fork={fork} slot={slot} panel={panel} draft={host} />
  return error ? (
    <div className="chat-column pt-4">
      <ErrorAlert
        error={error}
        actions={
          <Button hint="Retries opening the new chat." variant="ghost" onClick={retry}>
            Try again
          </Button>
        }
      />
    </div>
  ) : (
    // The chat page's own loading state, so nothing moves as the chat comes.
    <ChatSkeleton onRetry={retryQuiet} />
  )
}

function DraftChatPage({
  draftFor,
  onOpened,
  prepareSearch,
  pageTitle = "New chat"
}: {
  draftFor: DraftFor
  onOpened?: (chat: Chat, reopened: boolean) => void
  prepareSearch?: DraftSearch | undefined
  pageTitle?: string
}) {
  useTitle(pageTitle)
  return (
    <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Another entry is another chat. */}
      <DraftChat key={draftFor} draftFor={draftFor} onOpened={onOpened} prepareSearch={prepareSearch} />
    </div>
  )
}

/** /cards/$entityId/chat: a new chat with a card. */
export function CardDraftChatPage() {
  const { entityId } = useParams({ strict: false }) as { entityId: EntityId }
  return <CardDraftChat entityId={entityId} />
}

/** A new chat with a card of the user's, wherever its page is (a card source's card they hold, too). */
export function CardDraftChat({ entityId }: { entityId: EntityId }) {
  return <DraftChatPage draftFor={`card:${entityId}`} />
}

/** /groups/$chatId/new: a new chat with a group's characters, one of the group's chats. */
export function GroupDraftChatPage() {
  const { chatId } = useParams({ strict: false }) as { chatId: ChatId }
  return <DraftChatPage draftFor={`group:${chatId}`} />
}

/** /new/chat: a chat with nobody in it yet (the Chats page's New chat). */
export function EmptyDraftChatPage() {
  return <TitledDraftChatPage draftFor="empty" titleKey={EMPTY_CHAT_TITLE} />
}

/**
 * A new chat named by the title typed on the Chats page's start card (`titleKey`, its user
 * draft): a rename, which starts nothing; the title's draft ends once it's the chat's. A chat
 * started before the rename was seen through gets it on its own page (meantTitle.tsx).
 */
export function TitledDraftChatPage({
  draftFor,
  titleKey,
  pageTitle,
  prepareSearch
}: {
  draftFor: DraftFor
  titleKey: string
  pageTitle?: string
  prepareSearch?: DraftSearch
}) {
  const [opened, setOpened] = useState<ChatId | null>(null)
  // The name given, once read: a fresh chat opened after a sweep gets it too.
  const named = useRef<string | null>(null)
  const onOpened = useCallback(
    (chat: Chat, reopened: boolean) => {
      // Kept before the URL names the chat: a reload at once still names it as meant. A chat its
      // URL named takes only the rename this tab meant for it and hadn't seen through (a reload
      // before it), never what the start card holds now: that's for the next new chat.
      if (!reopened && meantTitle(chat.id) === null)
        meantTitle(chat.id, { name: named.current, from: chat.title, titleKey })
      setOpened(chat.id)
    },
    [titleKey]
  )
  const onNamed = useCallback((name: string) => {
    named.current ??= name
  }, [])
  return (
    <>
      <FinishMeantTitle chatId={opened} titleKey={titleKey} onNamed={onNamed} />
      <DraftChatPage
        draftFor={draftFor}
        onOpened={onOpened}
        prepareSearch={prepareSearch}
        {...(pageTitle === undefined ? {} : { pageTitle })}
      />
    </>
  )
}
