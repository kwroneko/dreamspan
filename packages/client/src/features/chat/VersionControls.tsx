import type { PathEntry, Version } from "@dreamspan/shared/chat.ts"
import { Icon } from "../../ui/Icon.tsx"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { type Describe, VersionPicker } from "./VersionPicker.tsx"
import { positionOf } from "./position.ts"

/** The next version the arrows reach from `index` going `step`: hidden ones are skipped. */
export const stepFrom = (versions: ReadonlyArray<Version>, index: number, step: -1 | 1) => {
  let i = index + step
  while (versions[i]?.hidden) i += step
  return versions[i]
}

/**
 * `‹ 3/7 ›`: the swipes of a message or a summary, with the picker on the counter. One swipe
 * keeps ‹ disabled in place. Past the last one › makes another while `generated`: a message's
 * generates at once (`Versions`); a summary's does what `next` says, asking for one with the
 * next reply (SummarySwipes.tsx).
 */
export function SwipeArrows({
  count,
  shownId,
  shownHidden = false,
  title,
  generated,
  versions,
  position,
  flags,
  describe,
  next,
  onStep,
  onPick,
  onFlag,
  onOpen
}: {
  count: number
  shownId: string
  shownHidden?: boolean | undefined
  title: string
  /** › past the last swipe makes another; false leaves it disabled there, explained by `next`. */
  generated: boolean
  versions: ReadonlyArray<Version> | null
  position: number
  flags?: boolean | undefined
  describe?: Describe | undefined
  /** What › past the last swipe is called and explains, and whether it shows pressed. */
  next: { readonly label: string; readonly hint: string; readonly after: string; readonly pressed?: boolean }
  onStep: (step: -1 | 1) => void
  onPick: (version: Version) => void
  onFlag: (version: Version, flags: { starred?: boolean; hidden?: boolean }) => void
  onOpen: () => void
}) {
  // Until the list is read, the arrows go by the count; then they skip hidden versions.
  const listed = versions !== null && position >= 0
  const before = listed ? stepFrom(versions, position, -1) !== undefined : count > 1 && position !== 0
  const after = listed ? stepFrom(versions, position, 1) !== undefined : position >= 0 && position < count - 1
  const generates = position === -1 || !after
  return (
    <div className="flex shrink-0 items-center" role="group" aria-label="Swipes">
      <IconButton
        label="Previous swipe"
        hint={before ? "Shows the previous swipe." : "No previous swipe."}
        icon="left"
        disabled={!before}
        focusableWhenDisabled
        onClick={() => onStep(-1)}
      />
      <VersionPicker
        shownId={shownId}
        shownHidden={shownHidden}
        count={count}
        title={title}
        flags={flags}
        describe={describe}
        versions={versions}
        position={position}
        onOpen={onOpen}
        onPick={onPick}
        onFlag={onFlag}
      />
      <IconButton
        label={generates ? next.label : "Next swipe"}
        hint={generates ? next.hint : next.after}
        icon="right"
        disabled={generates && !generated}
        focusableWhenDisabled
        aria-pressed={generates && next.pressed !== undefined ? next.pressed : undefined}
        className={generates && next.pressed ? "bg-accent/15 text-accent! hover:text-accent!" : ""}
        onClick={() => onStep(1)}
      />
    </div>
  )
}

/**
 * A message's `‹ 3/7 ›`. Past the last version › always generates another, whoever wrote the
 * shown one: a model-written swipe in the voice of the message's speaker (the persona's turn for
 * a message on the user's side, as the composer's Generate writes it).
 */
export function Versions({
  entry,
  latest,
  versions,
  position,
  onStep,
  onPick,
  onFlag,
  onOpen,
  onRewriteKeepPrep
}: {
  entry: PathEntry
  /**
   * A model wrote this message's versions or speaks it. It no longer gates ›, which generates
   * past the last version on every message; kept for replacement contributions.
   */
  generated: boolean
  /** Whether this is the latest message, also exposed to replacement contributions. */
  latest?: boolean
  versions: ReadonlyArray<Version> | null
  position: number
  onStep: (step: -1 | 1) => void
  onPick: (version: Version) => void
  onFlag: (version: Version, flags: { starred?: boolean; hidden?: boolean }) => void
  onOpen: () => void
  /** Split-model message: generate a new flat swipe reusing Phase 1 Prep's work. */
  onRewriteKeepPrep?: (() => void) | undefined
}) {
  // The ArrowRight command acts on the last reply only (replyCommands.ts).
  const key = latest ? " (ArrowRight outside inputs)" : ""
  const { version } = entry
  const hoverReveal =
    "opacity-0 transition-[color,background-color,opacity] duration-100 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
  return (
    <div className="flex shrink-0 items-center">
      <div className="flex shrink-0 items-center">
        <IconButton
          label={version.hidden ? "Show this swipe in the arrows again" : "Hide this swipe from the arrows"}
          hint={
            version.hidden
              ? "Show this swipe in the swipe arrows again."
              : "Hide this swipe from the swipe arrows (kept in the Hidden tab)."
          }
          icon={version.hidden ? "eye" : "ghost"}
          aria-pressed={version.hidden}
          className={`${hoverReveal}${version.hidden ? " text-accent! hover:text-accent!" : ""}`}
          onClick={() => onFlag(version, { hidden: !version.hidden })}
        />
        <IconButton
          label={version.starred ? "Unstar this swipe" : "Star this swipe"}
          hint={version.starred ? "Remove star from this swipe." : "Star this swipe so you can find it later."}
          icon="star"
          filled={version.starred}
          aria-pressed={version.starred}
          className={version.starred ? "text-warning! hover:text-warning!" : hoverReveal}
          onClick={() => onFlag(version, { starred: !version.starred })}
        />
      </div>
      <SwipeArrows
        count={entry.versionCount}
        shownId={entry.version.id}
        shownHidden={version.hidden}
        title={`Swipes of message #${positionOf(entry) + 1}`}
        generated
        versions={versions}
        position={position}
        next={{
          label: "Generate another swipe",
          hint: `Generate another swipe of this message, written by the model as its speaker.${key}`,
          after: `Shows the next swipe; past the last, generates another.${key}`
        }}
        onStep={onStep}
        onPick={onPick}
        onFlag={onFlag}
        onOpen={onOpen}
      />
      {onRewriteKeepPrep && (
        <Tooltip label="Rewrite (keep prep): generate a new swipe keeping this turn’s prep work (rolls, lore lookups, and handoff).">
          <button
            type="button"
            onClick={onRewriteKeepPrep}
            className="ml-1 inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border px-1.5 text-xs font-medium text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Icon name="regenerate" size={12} />
            <span>Rewrite</span>
          </button>
        </Tooltip>
      )}
    </div>
  )
}
