import type { PathEntry, Version } from "@dreamspan/shared/chat.ts"
import { IconButton } from "../../ui/Tooltip.tsx"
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
 * keeps disabled navigation in place; past the last one › generates another (`generated`), or
 * does what `next` says (a summary's asks for one with the next reply).
 */
export function SwipeArrows({
  count,
  shownId,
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
  title: string
  /** A model writes these swipes, so › past the last one makes another. */
  generated: boolean
  versions: ReadonlyArray<Version> | null
  position: number
  flags?: boolean | undefined
  describe?: Describe | undefined
  /** What › past the last swipe is called and explains, and whether it shows pressed. */
  next?: { readonly label: string; readonly hint: string; readonly pressed?: boolean } | undefined
  onStep: (step: -1 | 1) => void
  onPick: (version: Version) => void
  onFlag: (version: Version, flags: { starred?: boolean; hidden?: boolean }) => void
  onOpen: () => void
}) {
  // Until the list is read, the arrows go by the count; then they skip hidden versions.
  const listed = versions !== null && position >= 0
  const before = listed ? stepFrom(versions, position, -1) !== undefined : count > 1 && position !== 0
  const after = listed ? stepFrom(versions, position, 1) !== undefined : position >= 0 && position < count - 1
  const generates = generated && (position === -1 || !after)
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
        label={generates ? (next?.label ?? "Generate another swipe") : "Next swipe"}
        hint={
          !generated && !after
            ? "No next swipe."
            : generates
              ? (next?.hint ?? "Generate another swipe (ArrowRight outside inputs, on the last reply)")
              : next
                ? "Shows the next swipe."
                : "Next swipe (ArrowRight outside inputs, on the last reply; generates past last)"
        }
        icon="right"
        disabled={!generated && !after}
        focusableWhenDisabled
        aria-pressed={generates && next?.pressed !== undefined ? next.pressed : undefined}
        className={generates && next?.pressed ? "bg-accent/15 text-accent! hover:text-accent!" : ""}
        onClick={() => onStep(1)}
      />
    </div>
  )
}

/** A message's `‹ 3/7 ›`. */
export function Versions({
  entry,
  generated,
  versions,
  position,
  onStep,
  onPick,
  onFlag,
  onOpen
}: {
  entry: PathEntry
  /** A model writes this message's versions, so › past the last one generates another. */
  generated: boolean
  /** Whether this is the latest message, also exposed to replacement contributions. */
  latest?: boolean
  versions: ReadonlyArray<Version> | null
  position: number
  onStep: (step: -1 | 1) => void
  onPick: (version: Version) => void
  onFlag: (version: Version, flags: { starred?: boolean; hidden?: boolean }) => void
  onOpen: () => void
}) {
  return (
    <SwipeArrows
      count={entry.versionCount}
      shownId={entry.version.id}
      title={`Swipes of message #${positionOf(entry) + 1}`}
      generated={generated}
      versions={versions}
      position={position}
      onStep={onStep}
      onPick={onPick}
      onFlag={onFlag}
      onOpen={onOpen}
    />
  )
}
