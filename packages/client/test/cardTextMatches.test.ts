import type { CardTextHit } from "@dreamspan/shared/cardTextSearch.ts"
import type { ShellCard } from "@dreamspan/shared/chatSetupApi.ts"
import { expect, test } from "vitest"
import { browseCards, type CardBrowse, textExcerpts } from "../src/features/characters/cardBrowse.tsx"

// Only what browsing reads: names, use, archive and persona flags.
const card = (id: string, label: string, extra: Partial<{ archivedAt: number; persona: boolean }> = {}) =>
  ({
    card: { entityId: id, label, name: label, subtitle: "", chats: 0 },
    archivedAt: extra.archivedAt ?? null,
    persona: extra.persona ?? false,
    favourite: false,
    recentAt: null
  }) as unknown as ShellCard
const hit = (id: string): CardTextHit =>
  ({
    entityId: id,
    part: "description",
    excerpt: { text: "a lighthouse", at: 2, length: 10, before: false }
  }) as CardTextHit
const browse: CardBrowse = { filter: "all", sort: "name", reversed: false, withPersonas: false, grouped: false }
const cards = [
  card("wren", "Wren"),
  card("keeper", "Lighthouse Keeper"),
  card("lark", "Lark"),
  card("old", "Old", { archivedAt: 1 }),
  card("me", "Me", { persona: true })
]
const ids = (list: ReadonlyArray<ShellCard>) => list.map((c) => c.card.entityId)

test("a card matches by name when names are searched, or by its text match", () => {
  const hits = new Map([
    ["wren", hit("wren")],
    ["keeper", hit("keeper")],
    ["old", hit("old")],
    ["me", hit("me")]
  ])
  expect(ids(browseCards(cards, browse, "lighthouse", { names: true, hits }))).toEqual(["keeper", "wren"])
  // Names unticked: only text matches; with nothing typed, every card of the filter.
  expect(ids(browseCards(cards, browse, "lark", { names: false, hits: new Map() }))).toEqual([])
  expect(ids(browseCards(cards, browse, "", { names: false, hits: new Map() }))).toEqual(["lark", "keeper", "wren"])
  // Filters and the archive rule stay: archived only under Archived, personas only with them.
  expect(ids(browseCards(cards, { ...browse, filter: "archived" }, "lighthouse", { names: true, hits }))).toEqual([
    "old"
  ])
  expect(ids(browseCards(cards, { ...browse, filter: "personas" }, "lighthouse", { names: true, hits }))).toEqual([
    "me"
  ])
  // Without text matches given, names alone, as before.
  expect(ids(browseCards(cards, browse, "lighthouse"))).toEqual(["keeper"])
})

test("only a card found by its text alone shows the excerpt", () => {
  const hits = new Map([
    ["wren", hit("wren")],
    ["keeper", hit("keeper")]
  ])
  const listed = browseCards(cards, browse, "lighthouse", { names: true, hits })
  expect([...textExcerpts(listed, "lighthouse", { names: true, hits }).keys()]).toEqual(["wren"])
  // Names not searched: a name that happens to match says nothing, so both show theirs.
  expect([...textExcerpts(listed, "lighthouse", { names: false, hits }).keys()].sort()).toEqual(["keeper", "wren"])
  expect(textExcerpts(listed, "", { names: true, hits }).size).toBe(0)
})
