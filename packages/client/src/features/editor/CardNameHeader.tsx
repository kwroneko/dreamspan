import { CenterHeaderContent, compactHeaderControls } from "../../ui/CenterHeader.tsx"
import { useSearchHighlights } from "./searchHighlights.ts"
// The shared four-row card header (owner, 2026-11-03): name/version/save, nickname,
// Persona and chats/token counts (Persona last in the side panel). Names retain their rename questions.
import { renameQuestion } from "@dreamspan/shared/cardNames.ts"
import { useAtomValue } from "@effect/atom-react"
import { cardTokenTexts, sumCardTokens } from "@dreamspan/shared/cardTokens.ts"
import { ChatId, type EntityId, ForkId } from "@dreamspan/shared/chat.ts"
import { textField } from "@dreamspan/shared/editing.ts"
import type { NoteEntry } from "@dreamspan/shared/editorApi.ts"
import { useSearch } from "@tanstack/react-router"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Fragment, type ReactNode, useMemo, useState, useSyncExternalStore } from "react"
import { AppClient } from "../../rpc.ts"
import { CardSurface } from "../cardForks/surfaces.tsx"
import { useSession } from "../../session.ts"
import { DISPLAY_HINT, NICKNAME_HINT, VERSION_HINT } from "./cardNameHints.ts"
import { InlineRename } from "../../ui/InlineRename.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import type { Caller } from "./caller.ts"
import { type CardSaved, type RenameAnswer, showCardSaved } from "./cardSaved.ts"
import { checkCardNames } from "./checkCardNames.ts"
import { useSearchMatch } from "./searchNavigation.ts"
import { EditorStore, useEditorState, useText, useWorkingDoc } from "./store.ts"
import { openEditorStore, subscribeOpenEditors } from "./openEditors.ts"
import { MACROS_COUNTED, useCountMacros } from "./countMacros.ts"
import { tokenizerText, tokensText, useTokenCounts } from "./tokenCounts.ts"

/** The chat the editor is opened from, for "only in this chat". */
export interface RenameChat {
  readonly chatId: string
  readonly forkId: string | null
}

/**
 * The text of a card's notes on in every chat by default, as chats send it (what ST counts as
 * its Character's Note): a note's own text, a linked note's shared note's, nothing for a link
 * to a shared note in the bin.
 */
function useDefaultNotes(refId: string): ReadonlyArray<string> {
  const atom = useMemo(
    () => AppClient.query("ListCardNotes", { cardRefId: refId as never }, { reactivityKeys: ["library"] }),
    [refId]
  )
  const notes = useAtomValue(atom)
  const entries = AsyncResult.isSuccess(notes) ? notes.value : NO_ENTRIES
  // A note open in an editor here counts as it's typed, as the card's own fields do; the read
  // has the rest as they were last sent to the server (their drafts included).
  const sentTexts = () =>
    entries
      .flatMap(({ ref, sent }) => {
        if (sent === undefined) return []
        const store = openEditorStore(ref.id)
        const working = store instanceof EditorStore && store.snapshot !== null ? store.working().doc : null
        const on = (working ?? sent).on_by_default === true
        // A linked slot's text is its shared note's, which its own editor doesn't hold.
        const content = typeof sent.link === "string" || working === null ? sent.content : working.content
        return on && typeof content === "string" ? [content] : []
      })
      .join("\u0000")
  const subscribe = useMemo(() => subscribeLiveNotes(entries.map(({ ref }) => ref.id)), [entries])
  const joined = useSyncExternalStore(subscribe, sentTexts)
  return useMemo(() => (joined === "" ? NO_NOTES : joined.split("\u0000")), [joined])
}
const NO_NOTES: ReadonlyArray<string> = []
const NO_ENTRIES: ReadonlyArray<NoteEntry> = []

/** Told when one of `refIds`' open editors changes, or one opens or closes. */
const subscribeLiveNotes = (refIds: ReadonlyArray<string>) => (listener: () => void) => {
  let stores: Array<() => void> = []
  const watch = () => {
    for (const stop of stores) stop()
    stores = refIds.flatMap((refId) => {
      const store = openEditorStore(refId)
      return store instanceof EditorStore ? [store.subscribe("working")(listener)] : []
    })
  }
  watch()
  const stopOpen = subscribeOpenEditors(() => {
    watch()
    listener()
  })
  return () => {
    stopOpen()
    for (const stop of stores) stop()
  }
}

/**
 * The card's total and permanent token counts, as ST's character panel has them
 * (@dreamspan/shared/cardTokens.ts), with the chat model's tokenizer, counted as you type.
 */
function CardTokens({ store }: { store: EditorStore }) {
  const notes = useDefaultNotes(store.refId)
  const parts = cardTokenTexts(useWorkingDoc(store), notes)
  const expand = useCountMacros(store)
  const { counts, tokenizer, pending } = useTokenCounts(parts.map((part) => expand(part.text)))
  const known = counts.every((count) => count !== null)
  const sums = sumCardTokens(
    parts,
    counts.map((count) => count ?? 0)
  )
  const shown = (n: number) => (known ? tokensText(n, tokenizer, pending).replace(/ tokens$/, "") : "…")
  return (
    <Tooltip
      label={
        <>
          Total: every card field a chat can send: its name, description, personality, scenario, first message, example
          messages, its own system prompt and post-history instructions, and its notes on by default. Permanent: what
          every request carries: the name, description, personality, scenario and those notes. {MACROS_COUNTED}{" "}
          {tokenizerText(tokenizer)}
        </>
      }
    >
      <span
        tabIndex={0}
        data-card-tokens
        aria-busy={pending || undefined}
        className="w-fit max-w-full truncate rounded text-xs leading-4 text-muted tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {shown(sums.total)} tokens · {shown(sums.permanent)} permanent
      </span>
    </Tooltip>
  )
}

/**
 * Beside the save cluster, Persona's line is chosen by the row's own width against what it needs
 * when on (owner, 2026-11-30: "If there's not enough space to fit it as on, it goes on its own line
 * even when off"): the cluster's 140 px less its 8 px pull, a 4 px gap and the pressed toggle's
 * 88 px make 224 px (14rem). A container query on the row, so pressing it never changes the
 * choice, and a resize crosses the threshold once.
 */
const PERSONA_ROW_FIT =
  "@container/persona-row flex-wrap gap-1 @max-[14rem]/persona-row:[&_[data-persona-folder]]:basis-full"

/**
 * The shared Persona and chats/token rows; the side panel centres Persona above the bottom counts.
 * `actions`: the save cluster, given to the Persona row (the side panel's) so the name has its row to itself.
 */
export function CardTokensRow({
  store,
  entityId,
  label,
  panel = false,
  actions
}: {
  store: EditorStore
  entityId: string
  label: string
  panel?: boolean
  actions?: ReactNode
}) {
  // The panel button owns its aligned box; no part extends into the portrait gutter.
  const persona = (
    <div
      data-card-header-row="persona"
      data-persona-align-start={panel || undefined}
      className={`flex min-h-7 min-w-0 items-center ${panel ? "flex-1" : "h-7"} ${actions ? PERSONA_ROW_FIT : ""}`}
    >
      {actions && (
        // Before Persona, an icon button as they are (32 px squares); pulled left so the first icon
        // lines up with the names above. At the panel minimum (a row under the cluster's 132 px) the
        // buttons drop their gaps rather than run past the row.
        <div
          data-card-header-actions
          className="-ml-2 flex items-center gap-1 @max-[8.25rem]/persona-row:gap-0 @max-[8.25rem]/persona-row:[&_[role=group]]:gap-0"
        >
          {actions}
        </div>
      )}
      <CardSurface
        placement="header"
        entityId={entityId as EntityId}
        label={label}
        {...(actions ? { compact: true } : {})}
      />
    </div>
  )
  const chats = <CardSurface placement="chats" entityId={entityId as EntityId} label={label} />
  return (
    <>
      {persona}
      <div
        data-card-header-row="usage"
        className={`flex min-w-0 max-w-full items-center gap-1 text-xs leading-4 text-muted [&>a]:shrink-0 ${
          panel
            ? "[&>span:has(+a)]:after:ml-1 [&>span:has(+a)]:after:content-['·']"
            : "[&>a+span]:before:mr-1 [&>a+span]:before:content-['·']"
        }`}
      >
        {!panel && chats}
        <CardTokens store={store} />
        {panel && chats}
      </div>
    </>
  )
}

/**
 * The display name, version and nickname of the card in `store`, renamed in place. `title` is
 * the heading's level and size; `after` sits beside the title (the favourite star).
 */
export function CardNameHeader({
  store,
  call,
  current,
  heading = "h2",
  after,
  saveControls,
  centerTitle,
  centerAfter
}: {
  store: EditorStore
  call: Caller
  /** The chat it's edited from; else the URL's (`renameChat`, `renameFork`), as the full editor's page has it. */
  current?: RenameChat | undefined
  heading?: "h1" | "h2"
  after?: ReactNode
  centerTitle?: ReactNode
  centerAfter?: ReactNode
  saveControls?: ReactNode
}) {
  const userId = useSession().user.id
  const ref = useEditorState(store).snapshot!.ref
  const name = useText(store, ["name"]) ?? ""
  const nickname = useText(store, ["nickname"]) ?? ""
  const version = useText(store, ["character_version"]) ?? ""
  const url = useSearch({ strict: false }) as { renameChat?: unknown; renameFork?: unknown }
  const [problem, setProblem] = useState<string | null>(null)
  // Search's Go to a match in a name opens its field with the match selected.
  const nameHighlights = useSearchHighlights(store, ["name"])
  const nicknameHighlights = useSearchHighlights(store, ["nickname"])
  const versionHighlights = useSearchHighlights(store, ["character_version"])
  const nameMatch = useSearchMatch(["name"])
  const versionMatch = useSearchMatch(["character_version"])
  const nicknameMatch = useSearchMatch(["nickname"])
  const chat = (() => {
    if (current?.forkId) return { chatId: current.chatId as ChatId, forkId: current.forkId as ForkId }
    const chatId = Schema.decodeUnknownOption(ChatId)(url.renameChat)
    const forkId = Schema.decodeUnknownOption(ForkId)(url.renameFork)
    return chatId._tag === "Some" && forkId._tag === "Some" ? { chatId: chatId.value, forkId: forkId.value } : null
  })()

  /** Asks the registered question and waits for its answer; none registered: go ahead. */
  const ask = (change: CardSaved) =>
    new Promise<RenameAnswer | undefined>((resolve) =>
      showCardSaved(userId, change, (_stay, answer) => resolve(answer))
    )

  /** Writes the names and sends them now: live text is what's sent. */
  const write = (names: { readonly name?: string; readonly nickname?: string; readonly version?: string }) => {
    for (const [path, value] of [
      [["name"], names.name],
      [["nickname"], names.nickname],
      [["character_version"], names.version]
    ] as const) {
      if (value === undefined) continue
      store.setText(path, value)
      void store.save(textField(path))
    }
  }

  /** A display name or version pair another card has is refused here, as Save refuses it. */
  const clashes = async (nextName: string, nextVersion: string) => {
    const result = await call((client) => checkCardNames(client, nextName, nextVersion, ref))
    setProblem(result.ok ? null : result.error.message)
    return !result.ok
  }

  const rename = async (after: { readonly name: string; readonly nickname: string }) => {
    const before = { name, nickname }
    const question = renameQuestion(before, after)
    if (question === null) {
      write(after)
      return true
    }
    const answer = await ask({
      entityId: ref.entityId,
      oldName: question.oldName,
      newName: question.newName,
      atConfirm: true,
      display: question.kind === "display",
      ...(chat ? { current: chat } : {})
    })
    if (answer === "cancel") return false
    write(answer === "keep" ? { name: after.name, nickname: before.name } : after)
    return true
  }

  const Title = heading
  // With nothing else on the row (the side panel moves its save cluster down), the name comes first.
  const namePriority = centerTitle !== undefined || (saveControls === undefined && after === undefined)
  const Identity = centerTitle ? CenterHeaderContent : Fragment
  // Each row fits its own text; the title pencil follows its last visible line.
  return (
    <>
      <Identity>
        <div
          data-card-header-row="identity"
          className={`relative flex w-full min-w-0 items-center gap-1 ${centerTitle ? `[--card-name-min:1rem] ${compactHeaderControls}` : ""}`}
        >
          <div className="flex min-w-[min(100%,calc(2*var(--card-name-min)+0.25rem))] flex-1 items-center gap-1 has-[[data-renaming]]:min-w-[min(100%,calc(4*var(--card-name-min)+0.75rem))]">
            <InlineRename
              place={`card-name:${store.refId}`}
              value={name}
              label="the display name"
              hint={DISPLAY_HINT}
              fieldLabel="Display name"
              goTo={nameMatch}
              highlights={nameHighlights}
              // In the column header the name's switcher comes first: the version gives up its room
              // before the name does, so a short name always shows whole (at 390 px the old 60% cap
              // left "Card 390" as "Car…" beside an empty version's "Add …").
              className={`min-w-[var(--card-name-min)]! shrink data-[renaming]:min-w-[calc(3*var(--card-name-min)+0.5rem)]! data-[renaming]:max-w-none ${centerTitle ? "max-w-[calc(100%_-_var(--card-name-min)_-_2rem)]" : namePriority ? "max-w-[calc(100%_-_var(--card-name-min)_-_0.25rem)]" : "max-w-[min(60%,calc(100%_-_var(--card-name-min)_-_0.25rem))]"}`}
              onRename={async (next) => !(await clashes(next, version)) && rename({ name: next, nickname })}
            >
              {/* The pencil beside the heading, not in it: the heading's name is the card's name. */}
              <Tooltip label={DISPLAY_HINT}>
                <Title
                  aria-label={name || "Unnamed card"}
                  data-card-name
                  data-layout-name
                  className={`min-w-0 truncate font-semibold ${heading === "h1" ? "text-2xl leading-8" : "text-lg leading-7"}`}
                >
                  {centerTitle ?? (name || "Unnamed card")}
                </Title>
              </Tooltip>
            </InlineRename>
            <InlineRename
              place={`card-version:${store.refId}`}
              value={version}
              label="the version"
              hint={VERSION_HINT}
              fieldLabel="Version"
              goTo={versionMatch}
              highlights={versionHighlights}
              allowEmpty
              // Leave the full editor's name switcher room for text beside its chevron.
              className={`min-w-[var(--card-name-min)]! shrink text-xs text-muted data-[renaming]:min-w-[calc(3*var(--card-name-min)+0.5rem)]! ${centerTitle ? "shrink-[100] max-w-[calc(40%_-_0.25rem)] data-[renaming]:max-w-none" : namePriority ? "shrink-[100]" : ""}`}
              onRename={async (next) => {
                if (await clashes(name, next)) return false
                write({ version: next })
              }}
            >
              <Tooltip label={VERSION_HINT}>
                {version ? (
                  <span data-card-version data-layout-name className="min-w-0 truncate text-xs text-muted">
                    {version}
                  </span>
                ) : (
                  // On a phone the header keeps only the pencil for an empty version; its hint says what it does.
                  <span
                    data-card-version
                    className={`min-w-0 truncate text-xs text-muted/70 ${centerTitle ? "max-sm:sr-only" : ""}`}
                  >
                    Add a version
                  </span>
                )}
              </Tooltip>
            </InlineRename>
          </div>
          {after}
          {saveControls}
          {centerAfter}
          {problem && (
            <p
              role="alert"
              data-layout-overlay="Rename error below the identity row"
              className="absolute top-full right-0 z-20 max-w-full bg-surface text-sm text-danger"
            >
              {problem}
            </p>
          )}
        </div>
      </Identity>
      {/* The nickname row keeps the header's 28 px rhythm beside the portrait: its pencil, alone on
        the row, is 28 px. */}
      <div
        data-card-header-row="nickname"
        className="flex min-h-7 min-w-0 max-w-full items-center [&_[data-rename-pencil]]:size-7!"
      >
        <InlineRename
          place={`card-nickname:${store.refId}`}
          value={nickname}
          label="the nickname"
          hint={NICKNAME_HINT}
          fieldLabel="In-chat nickname"
          goTo={nicknameMatch}
          highlights={nicknameHighlights}
          allowEmpty
          className="w-fit max-w-full text-sm"
          onRename={(next) => rename({ name, nickname: next })}
        >
          <Tooltip label={NICKNAME_HINT}>
            {nickname ? (
              <span data-card-nickname data-layout-name className="min-w-0 truncate text-muted">
                In chat: {nickname}
              </span>
            ) : (
              <span data-card-nickname className="truncate text-muted/70">
                Add an in-chat nickname
              </span>
            )}
          </Tooltip>
        </InlineRename>
      </div>
    </>
  )
}

/** Four compact rows beside the portrait; the portrait defines the header height. */
export function CardHeader({ portrait, children }: { portrait: ReactNode; children: ReactNode }) {
  return (
    <div data-card-header data-editor-header className="@container/card-header flex items-start gap-3">
      {portrait}
      {/* --card-name-min: a name or version box's least width, its pencil and a character of text, so
        neither is ever squeezed to its pencil alone. */}
      <div
        data-card-header-rows
        className="flex min-w-0 flex-1 flex-col gap-1 has-[[data-persona-align-start]]:self-stretch [--card-name-min:2.25rem] @max-[25rem]/card-header:[--card-name-min:2.125rem] @max-[18rem]/card-header:[--card-name-min:1.875rem] @max-[25rem]/card-header:[&_[data-card-header-row=identity]_:is(button,a.size-8)]:size-6! @max-[18rem]/card-header:[&_[data-card-header-row=identity]_:is(button,a.size-8)]:size-5!"
      >
        {children}
      </div>
    </div>
  )
}
