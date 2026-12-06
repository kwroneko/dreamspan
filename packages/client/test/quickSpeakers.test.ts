import { CastCard, type EntityId, type PathEntry } from "@dreamspan/shared/chat.ts"
import { Cast } from "@dreamspan/shared/chatSetupApi.ts"
import { expect, it } from "vitest"
import { quickSpeakers } from "../src/features/chat/cast.ts"

const id = (name: string) => name as EntityId

const card = (entityId: EntityId, name: string, persona = false) =>
  new CastCard({
    entityId,
    name,
    label: name,
    persona,
    inBin: false,
    talkativeness: 0.5,
    lorebook: false,
    avatarMediaId: null
  })

const castOf = (participants: Array<EntityId>, playedByMe: Array<EntityId>, cards: Array<CastCard>) =>
  new Cast({
    slotId: null,
    participants,
    absent: [],
    playedByMe,
    model: null,
    preset: null,
    lorebooks: [],
    cardLorebooksOff: [],
    listedLorebooks: [],
    loreBelowHistory: true,
    macroBindings: {},
    macroNames: { user: "User", char: "" },
    rolesProjection: null,
    roleProjections: [],
    cards
  })

const turn = (speaker: EntityId | null) => ({ version: { speakerEntityId: speaker } }) as unknown as PathEntry

it("includes newly added unspoken cast members after recent speakers", () => {
  const ana = id("ana")
  const mira = id("mira")
  const narrator = id("narrator")
  const cast = castOf(
    [ana, mira, narrator],
    [ana],
    [card(ana, "Ana", true), card(mira, "Mira"), card(narrator, "Narrator")]
  )

  expect(quickSpeakers([turn(ana), turn(mira)], cast, ana)).toEqual([mira, narrator])
})

it("orders recent speakers most-recent-first, then remaining cast (playedByMe, then participants)", () => {
  const ana = id("ana")
  const bo = id("bo")
  const mira = id("mira")
  const tobin = id("tobin")
  const wren = id("wren")
  const cast = castOf(
    [ana, mira, tobin, wren, bo],
    [ana, bo],
    [card(ana, "Ana", true), card(bo, "Bo", true), card(mira, "Mira"), card(tobin, "Tobin"), card(wren, "Wren")]
  )

  expect(quickSpeakers([turn(mira), turn(ana), turn(wren), turn(mira)], cast, ana, 4)).toEqual([mira, wren, bo, tobin])
})

it("caps at count (default 3) and excludes the current speaker", () => {
  const ana = id("ana")
  const mira = id("mira")
  const tobin = id("tobin")
  const wren = id("wren")
  const kade = id("kade")
  const cast = castOf(
    [ana, mira, tobin, wren, kade],
    [ana],
    [card(ana, "Ana", true), card(mira, "Mira"), card(tobin, "Tobin"), card(wren, "Wren"), card(kade, "Kade")]
  )

  expect(quickSpeakers([turn(tobin)], cast, ana)).toEqual([tobin, mira, wren])
  expect(quickSpeakers([turn(tobin)], cast, tobin)).toEqual([ana, mira, wren])
})

it("ignores departed speakers and null speakers without displacing active cast members", () => {
  const ana = id("ana")
  const mira = id("mira")
  const wren = id("wren")
  const departedA = id("departed-a")
  const departedB = id("departed-b")
  const departedC = id("departed-c")
  const cast = castOf([ana, mira, wren], [ana], [card(ana, "Ana", true), card(mira, "Mira"), card(wren, "Wren")])

  expect(quickSpeakers([turn(mira), turn(departedA), turn(null), turn(departedB), turn(departedC)], cast, ana)).toEqual(
    [mira, wren]
  )
})

it("returns cast members in an empty chat and skips missing cards or null cast", () => {
  const ana = id("ana")
  const mira = id("mira")
  const ghost = id("ghost")
  const cast = castOf([ana, mira, ghost], [ana], [card(ana, "Ana", true), card(mira, "Mira")])

  expect(quickSpeakers([], cast, ana)).toEqual([mira])
  expect(quickSpeakers([], null, ana)).toEqual([])
  expect(quickSpeakers([turn(mira)], cast, ana, 0)).toEqual([])
})
