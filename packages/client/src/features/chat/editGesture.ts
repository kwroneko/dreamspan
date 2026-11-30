// A double-click on text opening its edit with the caret where it landed: the rules a message
// keeps (Message.tsx) and a summary in the chat's Summaries view keeps the same (TimelineSummary.tsx).
import { type CaretSpot, type EditCaret, locateEditCaret } from "../../ui/editCaret.ts"

/** Whether a click or tap landed on something that acts on its own. */
export const onControl = (target: EventTarget | null) =>
  target instanceof Element &&
  target.closest("button, a, input, textarea, select, summary, [role='menuitem'], [role='button']")

/** Whether a double-click may open Edit here: not on a control, the version arrows or an image. */
export const canEditFrom = (target: EventTarget | null) =>
  !onControl(target) &&
  !(target instanceof Element && target.closest("[role='group'][aria-label='Swipes'], [data-text-tool], img, label"))

/** A double-click this close to its first press is on the spot pressed. */
export const SAME_SPOT_PX = 8

/** A third click within this long of a double-click selects a paragraph instead of editing. */
export const TRIPLE_CLICK_MS = 450

/** Where an edit of `source` opens for a double-click on `spot` (ui/editCaret.ts); null where unknown. */
export const locateSpot = (spot: CaretSpot | null, source: string): EditCaret | null =>
  spot && locateEditCaret(spot, source)

/**
 * After the wait: whether the double-click still means Edit. A selection spanning words (a
 * double-click drag, a triple-click's paragraph) is the user selecting text to copy.
 */
export const selectingText = () => /\s/.test(window.getSelection()?.toString().trim() ?? "")
