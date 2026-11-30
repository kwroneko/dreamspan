import { describe, expect, it } from "vitest"
import { cardSearchPartsSummary, cardTextExcerpt, cardTextNeedle } from "../src/cardTextSearch.ts"

const marked = (text: string, needle: string) => {
  const e = cardTextExcerpt(text, needle)
  return e === null ? null : `${e.before ? "…" : ""}${e.text.slice(0, e.at)}[${e.text.slice(e.at, e.at + e.length)}]`
}

describe("card text excerpts", () => {
  it("starts a word or two before the first match, ignoring case and folding whitespace", () => {
    expect(marked("She keeps the\n\nNorth   Lighthouse lit", "north lighthouse")).toBe("…keeps the [North Lighthouse]")
    expect(marked("A quiet keeper of the North Lighthouse, humming", "lighthouse")?.startsWith("…the North [")).toBe(
      true
    )
    expect(marked("Lighthouse first", "LIGHT")).toBe("[Light]")
    expect(marked("Nothing here", "lighthouse")).toBeNull()
    expect(cardTextExcerpt("anything", "   ")).toBeNull()
  })

  it("marks the match where lower case changes the text's length", () => {
    // "İ" lowers to two UTF-16 units.
    const e = cardTextExcerpt("İstanbul harbour", "harbour")!
    expect(e.text.slice(e.at, e.at + e.length)).toBe("harbour")
  })

  it("keeps an excerpt short, a match inside a long word shown from its start", () => {
    const long = `${"x".repeat(40)}needle${"y".repeat(400)}`
    const e = cardTextExcerpt(long, "needle")!
    expect(e.text.length).toBeLessThanOrEqual(160)
    expect(e.text.slice(e.at, e.at + e.length)).toBe("needle")
    expect(e.at).toBeLessThanOrEqual(12)
  })

  it("trims the needle and folds its whitespace", () => {
    expect(cardTextNeedle("  red \n hair ")).toBe("red hair")
  })
})

describe("In: summaries", () => {
  it("names the choice", () => {
    expect(cardSearchPartsSummary(["name"])).toBe("Names")
    expect(cardSearchPartsSummary(["name", "description"])).toBe("Name + Description")
    expect(cardSearchPartsSummary(["description"])).toBe("Description")
    expect(cardSearchPartsSummary(["name", "description", "tags"])).toBe("3 of 7 parts")
    expect(
      cardSearchPartsSummary(["name", "description", "personality", "scenario", "first_mes", "creator_notes", "tags"])
    ).toBe("All text")
  })
})
