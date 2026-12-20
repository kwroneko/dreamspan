// Fine-grained chat surfaces. Defaults and plugins use the same reversible registries.
import { useSyncExternalStore, type ComponentProps, type ComponentType, type ReactNode } from "react"
import type { PathEntry } from "@dreamspan/shared/chat.ts"
import type { ChatNote } from "@dreamspan/shared/chatSetupApi.ts"
import { makeRegistry } from "../../registry.ts"
import { defineSlot, SlotOutlet } from "../../slots.tsx"
import type { ChatCardActionProps } from "./CardForkDialogs.tsx"
import type { Versions } from "./VersionControls.tsx"
import type { LcmBoundary } from "./LcmBoundary.tsx"
import type { TimelineSummary } from "./TimelineSummary.tsx"
import type { CoverageRail } from "./CoverageRail.tsx"
import type { SummaryTabs } from "./SummaryTabs.tsx"
import type { LcmFields } from "./LcmFields.tsx"
import type { ChatSession, ChatView } from "./session.ts"

export const chatCardActions = defineSlot<ChatCardActionProps>("chat.card-actions")
/** Navigation immediately after Write as in a cast member's menu. */
export const castMemberNavigation = defineSlot<{
  session: ChatSession
  card: import("@dreamspan/shared/chat.ts").CastCard
}>("chat.cast-member-navigation")
export function ChatCardActions(props: ChatCardActionProps) {
  return <SlotOutlet slot={chatCardActions} props={props} />
}
/** Optional sections can summarize their own live data on the overview. */
export interface ChatSettingProps {
  session: ChatSession
  openDetail?: () => void
}
export const chatSettingSections = defineSlot<ChatSettingProps>("chat.setting-sections")
/**
 * Sections of the request inspector above the sent messages, with its other facts about the
 * request (ContextPage.tsx): whose context it was (ContextViewSection.tsx), an agent reply's
 * attempts at a reply (agent/RunSteps.tsx).
 */
export const runInspectorSections = defineSlot<{
  readonly run: import("@dreamspan/shared/inspectorApi.ts").RunContext
}>("inspector.run-sections")
/**
 * Sections of the request inspector after the sent messages, continuing them: an agent reply's
 * tools and steps (agent/RunSteps.tsx), the requests that followed the first.
 */
export const runInspectorTranscript = defineSlot<{
  readonly run: import("@dreamspan/shared/inspectorApi.ts").RunContext
}>("inspector.run-transcript")
/** These existing cast contributions appear together in This chat. Keep their IDs for plugins. */
export const replySettingIds = ["cast.reply-order", "cast.auto-replies", "cast.one-reply"]
/** Other contributions appear below the cast itself, including Add characters. */
export const castSections = defineSlot<{ session: ChatSession }>("chat.cast-sections")
/** The same sections in a chat not made yet: who answers first, Add characters. */
export const pendingCastSections = defineSlot<{ pending: import("./pendingChat.ts").PendingChat }>(
  "chat.pending-cast-sections"
)
/**
 * Rows at the top of a new chat's persona pickers, not started yet: the persona lock (DESIGN
 * §2.2). `card`: its one character (null: a group's, none, or more than one); `persona`: who the
 * user plays now (null: no persona).
 */
export const pendingPersonaPickerRows = defineSlot<{
  card: import("@dreamspan/shared/chat.ts").CastCard | null
  persona: import("@dreamspan/shared/chat.ts").CastCard | null
}>("chat.pending-persona-picker-rows")
/**
 * Rows of a character's tab in the chat panel under its actions, saved chat or pending: the
 * persona locked to them (DESIGN §2.2). `persona`: the tab is of the card the user plays.
 */
export const chatCharacterRows = defineSlot<{
  card: import("@dreamspan/shared/chat.ts").CastCard
  persona: boolean
  /** The chat's only character is this card (no other character at the branch shown). */
  single: boolean
}>("chat.character-rows")
/** Actions in an opened chat note's row, above its editor; `onChanged` reads the notes again. */
export const chatNoteActions = defineSlot<{ note: ChatNote; session: ChatSession; onChanged: () => void }>(
  "chat.note-actions"
)
/** The Summaries tab shows summaries.settings in its own view and other sections below the list. */
export const summaryPanelSections = defineSlot<{ session: ChatSession }>("chat.summary-panel-sections")
export const summarySettingFields = defineSlot<ComponentProps<typeof LcmFields>>("chat.summary-setting-fields")
export const timelineBoundaries = defineSlot<ComponentProps<typeof LcmBoundary>>("chat.timeline-boundaries")
export const timelineSummaries = defineSlot<ComponentProps<typeof TimelineSummary>>("chat.timeline-summaries")
export const timelineRails = defineSlot<ComponentProps<typeof CoverageRail>>("chat.timeline-rails")
/** What sticks below the chat's header over its summarized part: the Messages and Summaries tabs. */
export const timelineSwitchers = defineSlot<ComponentProps<typeof SummaryTabs>>("chat.timeline-switchers")
/**
 * In a message's header, after its name and its message details (messageDetails.tsx: time,
 * model): badges such as the rewrite mark. A detail the user can hide is a message detail instead.
 */
export const messageHeaderDetails = defineSlot<{ entry: PathEntry; session: ChatSession; generating: boolean }>(
  "message.header-details"
)
/** In a reply's reasoning header, beside its toggle: Copy reasoning, Collapse all (Reasoning.tsx). */
export interface ReasoningActionProps {
  readonly version: import("@dreamspan/shared/chat.ts").Version
  /** The reasoning as stored, or as streamed so far: never the rendered Markdown. */
  readonly text: string
  readonly streaming: boolean
  /** Which panel: the provider's reasoning, or the reply's own tagged sections (spec/REPLY-SECTIONS.md). */
  readonly kind: "reasoning" | "sections"
  /** The user hid it from the model on this version, in the fork shown (SetThinkingHidden). */
  readonly hidden: boolean
  /** Whether it's the reply's first panel shown (Collapse all shows once, there). */
  readonly first: boolean
  readonly session: ChatSession
}
export const reasoningActions = defineSlot<ReasoningActionProps>("message.reasoning-actions")
/**
 * The collapsible panels above a reply's text: the provider's Reasoning, then the reply's
 * own tagged sections ("Thinking in the reply", spec/REPLY-SECTIONS.md), each an entry here.
 */
export const reasoningPanels = defineSlot<{
  readonly version: import("@dreamspan/shared/chat.ts").Version
  readonly session: ChatSession
}>("message.reasoning-panels")
/**
 * The message stream around a message: `below` it (each message), and `above` it (the first
 * message of the path). The insertion editor opens here (insertMessage/).
 */
export const messageStream = defineSlot<{ entry: PathEntry; session: ChatSession; place: "above" | "below" }>(
  "chat.message-stream"
)
/**
 * Before a message's portrait, and first in a merged chat's header: its tick while messages are
 * being selected to delete together (selection/). Renders nothing otherwise.
 */
export const messageSelect = defineSlot<{ entry: PathEntry; session: ChatSession }>("message.select")
/** Under a reply: the guidance it was written with (guidanceEdit.tsx). */
export const messageDirections = defineSlot<{ entry: PathEntry; session: ChatSession }>("message.direction")
interface VersionNavigationContext {
  readonly entry: PathEntry
  readonly session: ChatSession
  readonly defaultStep: (step: -1 | 1) => Promise<void>
}
export const messageVersions = {
  id: "message.versions",
  ...makeRegistry<{
    readonly id: string
    readonly order: number
    readonly component: ComponentType<ComponentProps<typeof Versions>>
    /** Both arrow buttons and touch swipes dispatch here. Omit to decline gestures. */
    readonly step?: (context: VersionNavigationContext, direction: -1 | 1) => void | Promise<void>
  }>()
}
export const useVersionNavigation = () => {
  const snapshot = useSyncExternalStore(messageVersions.subscribe, messageVersions.snapshot, messageVersions.snapshot)
  return [...snapshot.entries].sort((a, b) => a.order - b.order).find((entry) => entry.step)
}
export interface ChatSurfaceProps {
  readonly session: ChatSession
  readonly view: ChatView
  readonly cast: import("./cast.ts").CastView
  readonly onOpenPanel: (tab: string | null) => void
  readonly wide: boolean
  readonly children: ReactNode
  /**
   * Providers left out: a chat shown inside another's panel (the workshop beside a story) skips
   * those that belong to the page, such as the portrait column and the editor tabs' workspace.
   */
  readonly except?: ReadonlySet<string>
}
export const chatSurfaceProviders = makeRegistry<{
  readonly id: string
  readonly order: number
  readonly component: ComponentType<ChatSurfaceProps>
}>()
export function ChatSurfaceProviders(props: ChatSurfaceProps) {
  const snapshot = useSyncExternalStore(
    chatSurfaceProviders.subscribe,
    chatSurfaceProviders.snapshot,
    chatSurfaceProviders.snapshot
  )
  return [...snapshot.entries]
    .filter((entry) => !props.except?.has(entry.id))
    .sort((a, b) => b.order - a.order)
    .reduce<ReactNode>(
      (children, entry) => (
        <entry.component key={entry.id} {...props}>
          {children}
        </entry.component>
      ),
      props.children
    )
}
/** Columns left of the messages, beside them on a wide screen: the portrait (`chat.portrait-column`). */
export const chatColumns = defineSlot<{ wide: boolean }>("chat.columns")
export const chatOverlays = defineSlot<{ session: ChatSession; view: ChatView }>("chat.overlays")
/** Actions beside a failed version's error, such as saving a context size its error states. */
export const versionFailureActions = defineSlot<{ version: import("@dreamspan/shared/chat.ts").Version }>(
  "message.failure-actions"
)
/**
 * Notes about the next request just above the composer, such as its images' token estimate, and
 * bars that act on the chat there (the selected messages' Delete).
 */
export const chatComposerNotes = defineSlot<{
  view: ChatView
  session: ChatSession
  onOpenNote?: ((refId?: string) => void) | undefined
}>("chat.composer-notes")

export const accountSettingSections = defineSlot<import("./ChatDefaults.tsx").SummaryDefaultsProps>(
  "chat.account-setting-sections"
)
export const chatComposer = defineSlot<ComponentProps<typeof import("./Composer.tsx").Composer>>("chat.composer")

/** The header's branch control (`chat.branches`: BranchControl.tsx). */
export const chatBranchControls = defineSlot<import("./BranchControl.tsx").BranchControlProps>("chat.branch-controls")
/** The header's buttons at the end of its row, after the branch control: the pin, the panel, ⋯. */
export const chatHeaderActions = defineSlot<import("./ChatHeader.tsx").ChatHeaderActionProps>("chat.header-actions")
/** What a chat is about, under its header's title (a workshop's story: features/workshop/storyLink.tsx). */
export const chatHeaderAbout = defineSlot<{ readonly view: import("./session.ts").ChatView }>("chat.header-about")
/** The same beside a chat's name in the sidebar's rows and the chat lists. */
export const chatRowAbout = defineSlot<{
  readonly chat: Pick<import("@dreamspan/shared/chat.ts").Chat, "id" | "kind">
}>("chat.row-about")
/** The same buttons in a chat not made yet (before the first send): the panel. */
export const pendingChatHeaderActions =
  defineSlot<import("./ChatHeader.tsx").PendingHeaderActionProps>("chat.pending-header-actions")
export const messagePreviews = defineSlot<{ entry: PathEntry; session: ChatSession }>("message.previews")
export const summaryPreviews = defineSlot<{
  /** The summary, as both a row of the Summaries tab and one in the chat's Summaries view have it. */
  summary: Pick<import("@dreamspan/shared/lcm.ts").LcmSummary, "id" | "level" | "from" | "to" | "revisionId">
  session: ChatSession
}>("summary.previews")

export const queuedPreviews = defineSlot<{ queued: import("@dreamspan/shared/chat.ts").QueuedMessage }>(
  "chat.queued-previews"
)
