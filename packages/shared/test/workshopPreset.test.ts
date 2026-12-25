// Converting a story preset to a workshop preset (spec/WORKSHOP-CONTEXT.md §4.4): synthetic prompts only.
import { describe, expect, it } from "vitest"
import type { PresetPrompt } from "../src/docs/preset.ts"
import {
  choiceOf,
  conversionItems,
  convertToWorkshop,
  hasWorkshopSections,
  WORKSHOP_PIECE_IDS,
  WORKSHOP_PURPOSE,
  WORKSHOP_PURPOSE_CARDLESS,
  WORKSHOP_TURN,
  workshopDefaults,
  workshopSectionsAt,
  workshopSectionsFor
} from "../src/workshopPreset.ts"

const SECTIONS = ["workshopPurpose"]

const prompt = (identifier: string, content = "", marker = false): PresetPrompt => ({
  identifier,
  name: identifier,
  role: "system",
  content,
  system_prompt: marker,
  marker,
  injection_position: "relative",
  injection_depth: 4,
  injection_order: 100,
  injection_trigger: [],
  forbid_overrides: false
})

const story = {
  prompts: [
    prompt("main", "Write the next reply."),
    prompt("charDescription", "", true),
    prompt("personaDescription", "", true),
    prompt("scenario", "", true),
    prompt("style", "Use short paragraphs."),
    prompt("chatHistory", "", true),
    prompt("jailbreak", "Stay in character.")
  ],
  order: ["main", "charDescription", "personaDescription", "scenario", "style", "chatHistory", "jailbreak"].map(
    (identifier) => ({ identifier, enabled: true })
  )
}

describe("workshop preset conversion", () => {
  it("lists the story pieces to drop and the preset's own prompts to review; card and history stay", () => {
    expect(conversionItems(story).map((i) => [i.identifier, i.kind])).toEqual([
      ["personaDescription", "story"],
      ["scenario", "story"],
      ["style", "review"],
      ["jailbreak", "story"]
    ])
  })

  it("drops story pieces and keeps the user's prompts by default, adding the workshop pieces after the card", () => {
    const converted = convertToWorkshop(story, [])
    expect(converted.order.map((e) => e.identifier)).toEqual([
      "main",
      "charDescription",
      ...SECTIONS,
      "workspaceInstructions",
      "workshopFacts",
      "summaries",
      "skillsIndex",
      "cardSkills",
      "style",
      "chatHistory"
    ])
    expect(
      converted.order.filter((e) => WORKSHOP_PIECE_IDS.has(e.identifier) && e.enabled).map((e) => e.identifier)
    ).toEqual([...SECTIONS, "workshopFacts", "summaries"])
    expect(converted.prompts.map((p) => p.identifier)).not.toContain("scenario")
    // The original is untouched.
    expect(story.order).toHaveLength(7)
  })

  it("follows the user's choices: keep a story piece, drop a prompt, reword one, give instructions", () => {
    const converted = convertToWorkshop(
      story,
      [
        { identifier: "jailbreak", keep: true, content: "Answer plainly." },
        { identifier: "style", keep: false },
        { identifier: "scenario", keep: true, content: "ignored for a marker" }
      ],
      "  Keep cards under 400 tokens.  "
    )
    const byId = new Map(converted.prompts.map((p) => [p.identifier, p]))
    expect(byId.get("jailbreak")?.content).toBe("Answer plainly.")
    expect(byId.has("style")).toBe(false)
    expect(byId.get("scenario")?.content).toBe("")
    expect(byId.get("workspaceInstructions")?.content).toBe("Keep cards under 400 tokens.")
    expect(converted.order.find((e) => e.identifier === "workspaceInstructions")?.enabled).toBe(true)
  })

  it("converting a workshop preset again adds nothing twice", () => {
    const once = convertToWorkshop(story, [])
    const twice = convertToWorkshop(once, [])
    expect(twice.order.map((e) => e.identifier)).toEqual(once.order.map((e) => e.identifier))
    expect(twice.prompts).toHaveLength(once.prompts.length)
  })

  it("a section the user deleted doesn't come back when the preset is converted again", () => {
    const once = convertToWorkshop(story, [])
    const without = {
      prompts: once.prompts.filter((p) => p.identifier !== "workshopPurpose"),
      order: once.order.filter((e) => e.identifier !== "workshopPurpose")
    }
    expect(convertToWorkshop(without, []).prompts.map((p) => p.identifier)).not.toContain("workshopPurpose")
  })

  it("a kept Workshop turn prompt goes on alone: the sections are added off, and dropped it leaves them on", () => {
    const legacy = {
      prompts: [...story.prompts, prompt(WORKSHOP_TURN, "My own instructions.")],
      order: story.order
    }
    const on = (doc: ReturnType<typeof convertToWorkshop<typeof legacy>>) =>
      doc.order.filter((e) => e.enabled && SECTIONS.includes(e.identifier)).map((e) => e.identifier)
    const kept = convertToWorkshop(legacy, [])
    expect(kept.prompts.find((p) => p.identifier === WORKSHOP_TURN)?.content).toBe("My own instructions.")
    expect(on(kept)).toEqual([])
    expect(kept.order.find((e) => e.identifier === "workshopFacts")?.enabled).toBe(true)
    expect(on(convertToWorkshop(legacy, [{ identifier: WORKSHOP_TURN, keep: false }]))).toEqual(SECTIONS)
  })

  it("offers the sections only to a preset that has none of them", () => {
    expect(hasWorkshopSections(story.prompts)).toBe(false)
    expect(workshopSectionsFor(story.prompts).map((s) => s.prompt.identifier)).toEqual([...SECTIONS, "workshopFacts"])
    const one = [workshopSectionsFor(story.prompts)[0]!.prompt]
    expect(hasWorkshopSections(one)).toBe(true)
    expect(workshopSectionsFor(one)).toEqual([])
  })

  it("only skips copying the purpose when Main already sends it, and respects pending deletions", () => {
    const prompts = [{ ...prompt("main", WORKSHOP_PURPOSE), forbid_overrides: true }]
    const ids = (enabled: boolean) =>
      workshopSectionsFor(prompts, [{ identifier: "main", enabled }], ["workshopPurpose", "workshopFacts"]).map(
        (s) => s.prompt.identifier
      )
    expect(ids(true)).toEqual(["workshopFacts-2"])
    expect(ids(false)).toEqual(["workshopPurpose-2", "workshopFacts-2"])
  })

  it("uses the cardless fallback only when no character card is active", () => {
    expect(workshopDefaults(false, true).map((p) => p.prompt.content)).toEqual([WORKSHOP_PURPOSE])
    expect(workshopDefaults(false, false).map((p) => p.prompt.content)).toEqual([WORKSHOP_PURPOSE_CARDLESS])
    expect(workshopDefaults(true, false)).toEqual([])
  })

  it("keeps ordinary names and switches when adding sections or converting", () => {
    const ids = ["workshopPurpose", "workshopPurpose-2", "workshopFacts"]
    const old = {
      prompts: ids.map((id) => prompt(id, "User text")),
      order: ids.map((identifier) => ({ identifier, enabled: false }))
    }
    expect(hasWorkshopSections(old.prompts)).toBe(false)
    expect(conversionItems(old).map((i) => i.identifier)).toEqual(ids)
    const added = workshopSectionsFor(old.prompts)
    expect(added.map((s) => s.prompt.identifier)).toContain("workshopPurpose-3")
    expect(added.at(-1)?.prompt).toMatchObject({ identifier: "workshopFacts-2", dreamspan_workshop: "facts-v1" })
    const converted = convertToWorkshop(old, [])
    expect(converted.order.slice(-3)).toEqual(old.order)
    expect(converted.prompts.slice(0, 3)).toEqual(old.prompts)
    expect(workshopSectionsFor(converted.prompts)).toEqual([])
    expect(convertToWorkshop(converted, [])).toEqual(converted)
    expect(workshopSectionsFor([prompt(WORKSHOP_TURN, "  ")]).every((s) => s.enabled)).toBe(true)
  })

  it("puts the sections after the card above the history, not after card markers an import appended below it", () => {
    const ids = ["main", "charDefinitions", "notes", "chatHistory", "charDescription", "charPersonality"]
    const doc = {
      prompts: ids.map((id) => prompt(id, "", id !== "main" && id !== "notes")),
      order: ids.map((identifier) => ({ identifier, enabled: true }))
    }
    expect(workshopSectionsAt(doc.order)).toBe(2)
    const converted = convertToWorkshop(doc, []).order.map((e) => e.identifier)
    expect(converted.slice(0, 2 + SECTIONS.length)).toEqual(["main", "charDefinitions", ...SECTIONS])
    expect(converted.indexOf("workshopFacts")).toBeLessThan(converted.indexOf("chatHistory"))
  })

  it("applies replacement instructions when converting an existing workshop preset", () => {
    const once = convertToWorkshop(story, [], "Keep the old instructions.")
    const twice = convertToWorkshop(once, [], "Use the new instructions.")
    expect(twice.prompts.find((p) => p.identifier === "workspaceInstructions")?.content).toBe(
      "Use the new instructions."
    )
    expect(twice.order.find((p) => p.identifier === "workspaceInstructions")?.enabled).toBe(true)
    expect(once.prompts.find((p) => p.identifier === "workspaceInstructions")?.content).toBe(
      "Keep the old instructions."
    )
    const cleared = convertToWorkshop(once, [], "")
    expect(cleared.prompts.find((p) => p.identifier === "workspaceInstructions")?.content).toBe("")
    expect(cleared.order.find((p) => p.identifier === "workspaceInstructions")?.enabled).toBe(false)
    expect(convertToWorkshop(once, []).prompts).toEqual(once.prompts)
  })

  it("puts the pieces first when there is neither a main prompt nor a card", () => {
    const converted = convertToWorkshop(
      { prompts: [prompt("chatHistory", "", true)], order: [{ identifier: "chatHistory", enabled: true }] },
      []
    )
    expect(converted.order.map((e) => e.identifier)).toEqual([...WORKSHOP_PIECE_IDS, "chatHistory"])
  })
})

// Review of 7e301b2d9 (7): a prompt added to the preset after the draft was made has no choice
// kept; text typed for it keeps its default (Keep) and its identifier.
it("text typed for a prompt added since the draft keeps its default choice", () => {
  const added = { identifier: "addedPrompt", kind: "review" as const }
  expect({ ...choiceOf(added, {}), content: "New text" }).toEqual({
    identifier: "addedPrompt",
    keep: true,
    content: "New text"
  })
  const dropped = { identifier: "addedPrompt", keep: false }
  expect(choiceOf(added, { addedPrompt: dropped })).toBe(dropped)
})
