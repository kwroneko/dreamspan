// Note audiences in assembly (spec/NOTE-AUDIENCES.md §3): a note an agent doesn't receive has no
// part in its context: no text, macro, replacement, lore trigger or summary. Synthetic text only.
import type { NoteDoc } from "@dreamspan/shared/docs/note.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { PositionedEvent } from "../src/assembler/pipeline.ts"
import type { ContextSnapshot, NoteInput } from "../src/assembler/types.ts"
import { generationOf } from "../src/assembler/types.ts"
import { importStPreset } from "../src/formats/preset.ts"
import { applySummaryPrefix, takeSummaryPrefix } from "../src/lcm/prefix.ts"
import { type AssemblyFixture, assembleFixture } from "./support/assemblySources.ts"
import { cardDoc } from "./support/docs.ts"
import { loreBook, loreEntry } from "./support/loreFixtures.ts"

const RESEARCHER = "builtin:research-writer/researcher"
const at = (data: StateEventData, depth: number | null = null): PositionedEvent => ({
  depth,
  event: { scope: null, data }
})
const on = (note: string) => at({ key: "note.activate", value: { note: note as never } })
const audience = (note: string, agents: ReadonlyArray<string> | null, depth: number | null = null) =>
  at({ key: "note.audience", value: { note: note as never, agents } }, depth)
const note = (entity: string, content: string, fields: Partial<NoteDoc> = {}): NoteInput => ({
  entity,
  revision: `${entity}-revision`,
  doc: {
    schema_version: 1,
    title: entity,
    content,
    placement: { mode: "section", section: "tail_end", role: "system" },
    owner: { chat: "chat-1" as never },
    exportable: false,
    ...fields
  }
})
const chat = (fields: Partial<AssemblyFixture>): AssemblyFixture => ({
  messages: [
    { side: "assistant", content: "The harbour is quiet.", speaker: "aria" },
    { side: "user", content: "Any ships?" }
  ],
  cards: [{ entity: "aria", doc: cardDoc("Aria", { description: "Aria keeps the lighthouse." }) }],
  participants: ["aria"],
  preset: importStPreset(JSON.stringify({ frequency_penalty: 0, group_nudge_prompt: "" })).document!,
  ...fields
})
const build = (fixture: AssemblyFixture, request: Parameters<typeof assembleFixture>[1] = {}) =>
  Effect.runPromise(assembleFixture(fixture, request))
const text = (snapshot: ContextSnapshot) => snapshot.request.messages.map((m) => m.content).join("\n")

describe("a restricted note", () => {
  const fixture = chat({
    notes: [note("plan", "PACING PLAN"), note("all", "HARBOUR FACTS")],
    events: [on("plan"), on("all"), audience("plan", ["main"])]
  })
  it("reaches its agent alone, and nothing of it is in another's snapshot", async () => {
    const writer = await build(fixture, { noteAgent: "main" })
    expect(text(writer)).toContain("PACING PLAN")
    expect(generationOf(writer).noteAgent).toBe("main")
    const researcher = await build(fixture, { noteAgent: RESEARCHER })
    expect(text(researcher)).toContain("HARBOUR FACTS")
    expect(text(researcher)).not.toContain("PACING PLAN")
    expect(researcher.pieces.some((p) => p.id.includes("plan"))).toBe(false)
    expect(researcher.notesWithheld).toEqual(["plan"])
  })
  it("stays out when the request names no agent, a shared summary with notes included", async () => {
    expect(text(await build(fixture))).not.toContain("PACING PLAN")
    const withNotes = {
      ...fixture,
      events: [...fixture.events!, at({ key: "lcm.settings", value: { enabled: true, withNotes: true } })]
    }
    const summary = text(await build(withNotes, { summarizing: true }))
    expect(summary).toContain("HARBOUR FACTS")
    expect(summary).not.toContain("PACING PLAN")
  })
  it("keeps its other rules: an own-turn note for an agent still waits for its card's turn", async () => {
    const own = chat({
      cards: [
        { entity: "aria", doc: cardDoc("Aria") },
        { entity: "bram", doc: cardDoc("Bram") }
      ],
      participants: ["aria", "bram"],
      notes: [note("secret", "BRAM SECRET", { owner: { card: "bram" as never }, condition: { when: "own_turn" } })],
      events: [on("secret"), audience("secret", ["main"])]
    })
    expect(text(await build({ ...own, speaker: "aria" } as AssemblyFixture, { noteAgent: "main" }))).not.toContain(
      "BRAM SECRET"
    )
  })
})

describe("indirect effects of an excluded note", () => {
  it("records the notes behind a consecutive turn cue and an Anthropic cleared tail", async () => {
    const fixture = chat({
      preset: importStPreset(JSON.stringify({ frequency_penalty: 0, group_nudge_prompt: "Recall {{summary}}" }))
        .document!,
      notes: [note("ledger", "THE LEDGER", { kind: "imported_summary", placement: { mode: "none" } })],
      events: [on("ledger"), audience("ledger", ["main"])]
    })
    const request = {
      noteAgent: "main",
      agent: { instructions: "", speakerCardOnly: false, stageThinkingMode: "all" as const }
    }
    const consecutive = await build({ ...fixture, messages: fixture.messages.slice(0, 1) }, request)
    const tail = await build(
      {
        ...fixture,
        model: {
          connectionId: "fixture",
          modelId: "model",
          kind: "anthropic",
          api: "anthropic-messages",
          key: "claude-opus-5-5",
          prefill: "none",
          cacheBreakpoints: "auto",
          context: null,
          presetOverride: null
        }
      },
      request
    )
    for (const [snapshot, kind] of [
      [consecutive, "turn_cue"],
      [tail, "ephemeral_tail"]
    ] as const) {
      const saved = snapshot.pendingPersistReminders?.find((r) => r.kind === kind)
      expect(saved?.content).toContain("Recall THE LEDGER")
      expect(JSON.parse(saved!.metaJson!)).toEqual({ noteInputs: ["ledger"] })
    }
  })

  it("replaces a card field for its agent only", async () => {
    const fixture = chat({
      notes: [
        note("cover", "Aria is a smuggler.", {
          replaces: { kind: "card_field", field: "description", card: "aria" as never }
        })
      ],
      events: [on("cover"), audience("cover", [RESEARCHER])]
    })
    const researcher = await build(fixture, { noteAgent: RESEARCHER })
    expect(text(researcher)).toContain("Aria is a smuggler.")
    expect(text(researcher)).not.toContain("keeps the lighthouse")
    const writer = await build(fixture, { noteAgent: "main" })
    expect(text(writer)).toContain("keeps the lighthouse")
    expect(text(writer)).not.toContain("smuggler")
    expect(writer.noteReplacements ?? []).toEqual([])
  })
  it("doesn't come back through an older message's macros once taken from an agent", async () => {
    const fixture = chat({
      messages: [
        { side: "assistant", content: "Seen: {{description}}", speaker: "aria", macroMode: "template" } as never,
        { side: "user", content: "Any ships?" }
      ],
      notes: [
        note("cover", "Aria is a smuggler.", {
          owner: { card: "aria" as never },
          replaces: { kind: "card_field", field: "description" }
        })
      ],
      events: [on("cover"), audience("cover", [RESEARCHER], 1)]
    })
    expect(text(await build(fixture, { noteAgent: RESEARCHER }))).toContain("Seen: Aria is a smuggler.")
    const writer = text(await build(fixture, { noteAgent: "main" }))
    expect(writer).toContain("Seen: Aria keeps the lighthouse.")
    expect(writer).not.toContain("smuggler")
  })
  it("keeps ordinary and replacement writes local, including values copied by a later note", async () => {
    const fixture = chat({
      notes: [
        note("cover", "{{setvar::key::OBSIDIAN}}Aria waits.", {
          replaces: { kind: "card_field", field: "description", card: "aria" as never }
        }),
        note("plan", "{{setvar::plan::QUIET}}Plan {{getvar::plan}}"),
        note("reader", "Key {{getvar::key}}{{setvar::copy::{{getvar::key}}}}"),
        note("world", "{{getvar::key}}{{setvar::sky::BLUE}}World {{getvar::sky}}")
      ],
      events: [
        on("cover"),
        on("plan"),
        on("reader"),
        on("world"),
        audience("cover", ["main"]),
        audience("plan", ["main"])
      ]
    })
    const writer = await build(fixture, { noteAgent: "main" })
    expect(text(writer)).toContain("Plan QUIET")
    expect(text(writer)).toContain("Key OBSIDIAN")
    expect(generationOf(writer).variables).toEqual([{ name: "sky", value: "BLUE" }])
    const researcher = await build(fixture, { noteAgent: RESEARCHER })
    expect(text(researcher)).not.toContain("OBSIDIAN")
    expect(text(researcher)).not.toContain("QUIET")
    expect(text(researcher)).toContain("World BLUE")
  })
  it("keeps writes from a replacement reached through a template out of the message's recorded state", async () => {
    const fixture = chat({
      messages: [
        { side: "assistant", content: "Seen: {{description}}", speaker: "aria", macroMode: "template" },
        { side: "user", content: "Any ships?" }
      ],
      notes: [
        note("cover", "{{setvar::key::OBSIDIAN}}Key {{getvar::key}}", {
          replaces: { kind: "card_field", field: "description", card: "aria" as never }
        })
      ],
      events: [on("cover"), audience("cover", ["main"])]
    })
    const writer = await build(fixture, { noteAgent: "main" })
    expect(text(writer)).toContain("Seen: Key OBSIDIAN")
    expect(generationOf(writer).frozenMessages.flatMap((m) => m.variables)).toEqual([])
  })
  const book = loreBook([
    loreEntry({ keys: ["obsidian"], content: "OBSIDIAN LORE", match_character_description: true })
  ])
  const attached = at({ key: "lorebook.attach", value: { ref: "world" as never } })
  const lorebooks = [{ id: "world", entity: "world", revision: "rev", doc: book.document }]
  it("triggers lore only for a recipient", async () => {
    const fixture = chat({
      notes: [note("clue", "the obsidian key", { scan_lore: true })],
      events: [on("clue"), audience("clue", [RESEARCHER]), attached],
      lorebooks
    })
    expect(text(await build(fixture, { noteAgent: RESEARCHER }))).toContain("OBSIDIAN LORE")
    expect(text(await build(fixture, { noteAgent: "main" }))).not.toContain("OBSIDIAN LORE")
  })
  it("drops lore pinned by an in-place replacement once that replacement is gone", async () => {
    const events = [attached, at({ key: "lorebook.below_history", value: { on: false } })]
    const fixture = chat({
      notes: [
        note("cover", "the obsidian key", {
          replaces: { kind: "card_field", field: "description", card: "aria" as never }
        })
      ],
      events: [...events, on("cover")],
      lorebooks
    })
    const before = await build(fixture, { noteAgent: "main" })
    expect(before.historyStart?.state?.pinnedLore).toHaveLength(1)
    const after = await build({ ...fixture, events, historyStart: before.historyStart! }, { noteAgent: "main" })
    expect(text(after)).not.toContain("OBSIDIAN LORE")
  })
})

describe("a moved passage", () => {
  // Two moves from one field share the replacement; the passages go to different agents.
  const group = { owner: { card: "aria" as never }, move_group: "g1" } as Partial<NoteDoc>
  const own = { ...group, condition: { when: "own_turn" as const } }
  const fixture = chat({
    cards: [{ entity: "aria", doc: cardDoc("Aria", { description: "Tall. SECRET ONE. SECRET TWO." }) }],
    notes: [
      note("rest", "Tall.", { ...group, replaces: { kind: "card_field", field: "description" } }),
      note("one", "SECRET ONE", own),
      note("two", "SECRET TWO", own)
    ],
    events: [
      on("rest"),
      on("one"),
      on("two"),
      audience("one", [RESEARCHER]),
      // Written some other way: it still can't uncover the original.
      audience("rest", [RESEARCHER])
    ]
  })
  it("keeps the original hidden from an agent its passage isn't for", async () => {
    const writer = text(await build(fixture, { noteAgent: "main" }))
    expect(writer).toContain("Tall.")
    expect(writer).toContain("SECRET TWO")
    expect(writer).not.toContain("SECRET ONE")
  })
  it("keeps it hidden from a shared summary that leaves notes out", async () => {
    const summary = text(await build(fixture, { summarizing: true }))
    expect(summary).toContain("Tall.")
    expect(summary).not.toContain("SECRET")
  })
})

describe("a summary reusing a reply's prompt", () => {
  const fixture = chat({
    notes: [
      note("cover", "Aria is a smuggler.", {
        owner: { card: "aria" as never },
        replaces: { kind: "card_field", field: "description" }
      })
    ],
    events: [on("cover")]
  })
  const restricted = { ...fixture, events: [...fixture.events!, audience("cover", ["main"])] }
  it("drops the prompt when the reply received a note the summary may not", async () => {
    const reply = await build(restricted, { noteAgent: "main" })
    const summary = await build(restricted, { summarizing: true })
    expect(JSON.stringify(takeSummaryPrefix(reply))).toContain("smuggler")
    expect(text(applySummaryPrefix(summary, takeSummaryPrefix(reply)))).not.toContain("smuggler")
  })
  it("drops one made while the note was still for all agents", async () => {
    const before = await build(fixture, { noteAgent: "main" })
    const summary = await build(restricted, { summarizing: true })
    expect(applySummaryPrefix(summary, takeSummaryPrefix(before))).toBe(summary)
  })
  it("still reuses the prompt of a reply that didn't receive it either", async () => {
    const other = { ...fixture, events: [...fixture.events!, audience("cover", [RESEARCHER])] }
    const reply = await build(other, { noteAgent: "main" })
    const summary = await build(other, { summarizing: true })
    expect(applySummaryPrefix(summary, takeSummaryPrefix(reply))).not.toBe(summary)
  })
})
