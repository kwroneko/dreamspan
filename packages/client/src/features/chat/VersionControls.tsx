import type { PathEntry, Version } from "@dreamspan/shared/chat.ts"
import { IconButton } from "../../ui/Tooltip.tsx"
import { VersionPicker } from "./VersionPicker.tsx"

/** The next version the arrows reach from `index` going `step`: hidden ones are skipped. */
export const stepFrom = (versions: ReadonlyArray<Version>, index: number, step: -1 | 1) => {
  let i = index + step
  while (versions[i]?.hidden) i += step
  return versions[i]
}

/**
 * `‹ 3/7 ›`: the versions of a message, with the version picker on the counter. A message
 * with one version keeps ‹ disabled in place. Past the last version › always generates another,
 * whoever wrote the shown one: a model-written swipe in the voice of the message's speaker (the
 * persona's turn for a message on the user's side, as the composer's Generate writes it).
 */
export function Versions({
  entry,
  latest,
  versions,
  position,
  onStep,
  onPick,
  onFlag,
  onOpen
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
}) {
  // Until the list is read, the arrows go by the count; then they skip hidden versions.
  const listed = versions !== null && position >= 0
  const before = listed ? stepFrom(versions, position, -1) !== undefined : entry.versionCount > 1 && position !== 0
  const after = listed
    ? stepFrom(versions, position, 1) !== undefined
    : position >= 0 && position < entry.versionCount - 1
  const generates = position === -1 || !after
  // The ArrowRight command acts on the last reply only (replyCommands.ts).
  const key = latest ? " (ArrowRight outside inputs)" : ""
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
        entry={entry}
        versions={versions}
        position={position}
        onOpen={onOpen}
        onPick={onPick}
        onFlag={onFlag}
      />
      <IconButton
        label={generates ? "Generate another swipe" : "Next swipe"}
        hint={
          generates
            ? `Generate another swipe of this message, written by the model as its speaker.${key}`
            : `Shows the next swipe; past the last, generates another.${key}`
        }
        icon="right"
        onClick={() => onStep(1)}
      />
    </div>
  )
}
