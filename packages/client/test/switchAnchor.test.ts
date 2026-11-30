// The item a switch between Messages and Summaries keys on (owner, 2026-11-30): the first whose
// top is in the upper half of the area under the bar, else the one crossing a third of the way
// down; a sliver peeking in at the top never wins.
import { expect, it } from "vitest"
import { switchAnchor } from "../src/features/chat/switchAnchor.ts"

/** The area under a 36px bar in a 600px list: 36 to 636. */
const AREA = { top: 36, bottom: 636 }
const item = (top: number, height: number) => ({ top, bottom: top + height })

it("passes over a sliver at the top for the item in front", () => {
  // The previous one shows 40px under the bar; the next starts just below it.
  expect(switchAnchor([item(-200, 276), item(84, 300), item(392, 300)], AREA)).toBe(1)
})

it("takes a long item spanning the whole area", () => {
  expect(switchAnchor([item(-900, 2400)], AREA)).toBe(0)
  // Partway through a long one whose successor starts in the lower half: still the long one.
  expect(switchAnchor([item(-900, 1300), item(408, 300)], AREA)).toBe(0)
})

it("takes the top item when it sits exactly at the bar", () => {
  expect(switchAnchor([item(36, 120), item(164, 120)], AREA)).toBe(0)
  // Rounding a fraction above the bar still counts as at it.
  expect(switchAnchor([item(35.7, 120), item(164, 120)], AREA)).toBe(0)
})

it("takes a short item at the top before the others", () => {
  expect(switchAnchor([item(40, 28), item(76, 140), item(224, 140), item(372, 140)], AREA)).toBe(0)
})

it("lets an item starting above the area win only by crossing a third of the way down", () => {
  // The first starts above and reaches past the third (236); the second starts in the lower half.
  expect(switchAnchor([item(-100, 400), item(400, 200)], AREA)).toBe(0)
  // The first starts above and ends before the third; the second starts in the upper half.
  expect(switchAnchor([item(-100, 200), item(110, 200)], AREA)).toBe(1)
})

it("finds nothing in an empty area, and falls back to an item lower down when nothing crosses the third", () => {
  expect(switchAnchor([], AREA)).toBe(-1)
  expect(switchAnchor([item(500, 100)], AREA)).toBe(0)
  expect(switchAnchor([item(-300, 320)], AREA)).toBe(-1)
})
