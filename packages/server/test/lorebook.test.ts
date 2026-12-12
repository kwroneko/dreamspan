import type { LorebookEntry } from "@dreamspan/shared/docs/lorebook.ts"
import { describe, expect, it } from "vitest"
import { loreEffectsAt, loreEntryKey, loreIdentity } from "../src/assembler/loreTiming.ts"
import { matchLorebooks } from "../src/assembler/lorebook.ts"
import { loreEntry as entry, loreBook as book } from "./support/loreFixtures.ts"
import { activationCases } from "./support/lorebookCases.ts"

type Input = Parameters<typeof matchLorebooks>
const run = (entries: ReadonlyArray<Partial<LorebookEntry>>, messages = ["cat"], settings: Partial<Input[2]> = {}) =>
  matchLorebooks(
    [book(entries.map((fields, uid) => entry(fields, uid)))],
    { messages },
    { budget: 25000, ...settings },
    () => 0.5,
    (text) => text.length
  )

describe("ST 1.19.0 activation table", () => {
  for (const c of activationCases) {
    it(`${c.id} ${c.title}${c.difference ? ` — deliberate scope difference: ${c.difference}` : ""}`, () => {
      const result = matchLorebooks(
        [book(c.entries.map((fields, uid) => entry(fields, uid)))],
        {
          messages: c.messages,
          ...(c.speaker ? { speaker: c.speaker } : {}),
          effects: new Map(
            c.entries.map((fields, uid) => {
              const value = entry(fields, uid)
              const sticky = c.effects?.sticky?.[String(uid)]
              const cooldown = c.effects?.cooldown?.[String(uid)]
              const key = loreIdentity("synthetic", value)
              const at = sticky?.start ?? cooldown?.start ?? 0
              const effects = loreEffectsAt({
                count: c.messages.length,
                activations:
                  c.effects && !c.dryRun
                    ? [
                        {
                          id: c.id,
                          at,
                          entries: [
                            {
                              key,
                              sticky: sticky ? sticky.end - sticky.start : 0,
                              cooldown: cooldown ? cooldown.end - cooldown.start : (value.cooldown ?? 0)
                            }
                          ]
                        }
                      ]
                    : []
              })
              return [loreEntryKey("synthetic", value), effects.get(key) ?? { sticky: false, cooldown: false }]
            })
          ),
          ...(c.descriptions ? { descriptions: c.descriptions } : {}),
          ...(c.injections ? { injections: c.injections } : {}),
          ...(c.trigger ? { trigger: c.trigger } : {})
        },
        { budget: 25000, wholeWords: false, recursive: false, ...c.settings },
        () => c.random ?? 0.5,
        (text) => text.length
      )
      expect(result.activated.map(({ entry }) => entry.uid).sort((a, b) => a - b)).toEqual(c.expected)
      if (!c.difference) expect(c.expected).toEqual(c.stExpected)
      const sorted = c.expected
        .slice()
        .sort((a, b) => (c.entries[b]?.order ?? 100) - (c.entries[a]?.order ?? 100) || a - b)
      expect(result.activated.map(({ entry }) => entry.uid)).toEqual(sorted)
      expect(result.activated.length + result.skipped.length).toBe(c.entries.length)
      if (c.id === "R08") expect(result.issues).toContainEqual(expect.objectContaining({ code: "unsafe_regex" }))
    })
  }
})

describe("lorebook matcher contract", () => {
  it("decision admissions participate in groups, cooldown, recursion and timing receipts", () => {
    const entries = [
      entry({ keys: ["missing"], content: "dragon", sticky: 2 }),
      entry({ keys: ["dragon"], content: "A dragon answers." }, 1),
      entry({ constant: true, group: "only-one", order: 200, content: "The winner." }, 2),
      entry({ keys: ["missing"], group: "only-one", content: "The loser." }, 3),
      entry({ keys: ["missing"], content: "Cooling down." }, 4)
    ]
    const result = matchLorebooks(
      [book(entries)],
      {
        messages: ["No keywords."],
        decisions: new Map([
          ["synthetic:0", 0.99],
          ["synthetic:3", 0.99],
          ["synthetic:4", 0.99]
        ]),
        effects: new Map([[loreEntryKey("synthetic", entries[4]!), { sticky: false, cooldown: true }]])
      },
      { budget: 1000, recursive: true },
      () => 0.5,
      (text) => text.length
    )
    expect(result.activated.map((a) => a.entry.uid)).toEqual([2, 0, 1])
    expect(result.activated.find((a) => a.entry.uid === 0)).toMatchObject({
      why: { kind: "decision", probability: 0.99 },
      entry: { sticky: 2 }
    })
    expect(result.activated.find((a) => a.entry.uid === 1)?.step).toBe(1)
    expect(result.skipped.map((s) => [s.entry.uid, s.reason])).toEqual([
      [3, "group"],
      [4, "cooldown"]
    ])
  })

  it("keeps book identity with overlapping uids and does not mutate inputs", () => {
    const books = [
      book([entry({ keys: ["cat"], content: "dragon" })], {}, "one"),
      book([entry({ keys: ["dragon"] })], {}, "two")
    ]
    const before = structuredClone(books)
    const result = matchLorebooks(
      books,
      { messages: [" cat "] },
      { budget: 100 },
      () => 0.5,
      (text) => text.length
    )
    expect(result.activated.map(({ book, entry, step, why }) => ({ book, uid: entry.uid, step, why }))).toEqual([
      { book: "one", uid: 0, step: 0, why: { kind: "keys", primaryKey: "cat", secondaryKeys: [] } },
      { book: "two", uid: 0, step: 1, why: { kind: "keys", primaryKey: "dragon", secondaryKeys: [] } }
    ])
    expect(books).toEqual(before)
  })

  it("returns matched secondary keys, constant activation and each exclusion reason", () => {
    const result = run(
      [
        { keys: ["no", "cat"], secondary_keys: ["red", "blue"], content: "x" },
        { constant: true, order: 99, content: "x" },
        { keys: ["cat"], secondary_keys: ["no"] },
        { keys: ["cat"], probability: 0 },
        { keys: ["cat"], group: "g" },
        { keys: ["cat"], group: "g" },
        { keys: ["cat"], content: "oversized" }
      ],
      ["cat red"],
      { budget: 6, recursive: false, wholeWords: false }
    )
    expect(result.activated[0]?.why).toEqual({
      kind: "keys",
      primaryKey: "cat",
      secondaryKeys: ["red"],
      logic: "and_any"
    })
    expect(result.skipped.map(({ entry, reason }) => [entry.uid, reason])).toEqual([
      [2, "secondary"],
      [3, "probability"],
      [5, "group"],
      [6, "budget"],
      [1, "budget"]
    ])
    expect(run([{ constant: true }]).activated[0]?.why).toEqual({ kind: "constant" })
  })

  it("uses book defaults and explicit entry overrides; whole words and recursion default on", () => {
    const books = [
      book([entry({ keys: ["cat"], content: "dragon", scan_depth: 2 }), entry({ keys: ["dragon"] }, 1)], {
        scan_depth: 1
      })
    ]
    expect(
      matchLorebooks(
        books,
        { messages: ["dog", "cat"] },
        { budget: 100 },
        () => 0.5,
        (text) => text.length
      ).activated.map(({ entry }) => entry.uid)
    ).toEqual([0, 1])
    expect(run([{ keys: ["cat"] }], ["concatenate"]).activated).toEqual([])
    expect(
      matchLorebooks(
        [book([entry({ keys: ["cat"] })], { scan_depth: 0 })],
        { messages: ["cat"] },
        { budget: 100 },
        () => 0.5,
        (text) => text.length
      ).activated
    ).toEqual([])
    expect(
      matchLorebooks(
        [
          book([entry({ keys: ["cat"], content: "dragon" }), entry({ keys: ["dragon"] }, 1)], {
            recursive_scanning: false
          })
        ],
        { messages: ["cat"] },
        { budget: 100 },
        () => 0.5,
        (text) => text.length
      ).activated
    ).toHaveLength(1)
  })

  it("caps book budgets and uses injected token counts including the appended newline", () => {
    const calls: Array<string> = []
    const books = [book([entry({ constant: true, content: "long content" })], { token_budget: 3 })]
    const counter = (text: string) => {
      calls.push(text)
      return text ? 2 : 0
    }
    expect(matchLorebooks(books, { messages: [] }, { budget: 3 }, () => 0.5, counter).activated).toHaveLength(1)
    expect(calls).toContain("long content\n")
    expect(
      matchLorebooks(
        books,
        { messages: [] },
        { budget: 100 },
        () => 0.5,
        (text) => text.length
      ).skipped[0]?.reason
    ).toBe("budget")
  })

  it("does not reroll failed probability entries in recursive passes", () => {
    let rolls = 0
    const result = matchLorebooks(
      [book([entry({ keys: ["cat"], probability: 0 }), entry({ constant: true, content: "dragon" }, 1)])],
      { messages: ["cat"] },
      { budget: 100 },
      () => {
        rolls++
        return 0.5
      },
      (text) => text.length
    )
    expect(rolls).toBe(1)
    expect(result.skipped[0]?.reason).toBe("probability")
  })

  it("caps recursion and reports unfinished activation", () => {
    const result = run(
      [{ keys: ["cat"], content: "dragon" }, { keys: ["dragon"], content: "castle" }, { keys: ["castle"] }],
      ["cat"],
      { maxSteps: 2 }
    )
    expect(result.activated.map(({ step }) => step)).toEqual([0, 1])
    expect(result.issues).toContainEqual(expect.objectContaining({ uid: 2, code: "recursion_limit" }))
  })

  it("runs catastrophic backtracking patterns on the linear engine", () => {
    const result = run([{ keys: ["/(a+)+$/i"] }], ["a".repeat(10000) + "!"])
    expect(result.activated).toEqual([])
    expect(result.issues).toEqual([])
  })

  it("R29 bounds expensive linear patterns deterministically and keeps literal entries usable", () => {
    const pattern = `/${"(a*)".repeat(300)}b/`
    const result = run([{ keys: [pattern] }, { keys: ["a"] }], ["a".repeat(100000)], { wholeWords: false })
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([1])
    expect(result.skipped[0]?.reason).toBe("regex")
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "regex_limit", key: pattern.slice(0, 160) }))
  })

  it("reports invalid literal fallback, unsupported regexes and excessive patterns", () => {
    const result = run(
      [{ keys: ["/[/"] }, { keys: ["/(?=cat)cat/"] }, { keys: [`/${"a".repeat(2001)}/`] }],
      ["/[/ cat"]
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
    expect(result.issues.map(({ code }) => code)).toEqual(["invalid_regex", "unsafe_regex", "regex_limit"])
  })

  it("keeps the empty chat sentinel before descriptions and injected text", () => {
    const books = [book([entry({ keys: ["/^\\x01\\n\\x01cat$/"], match_scenario: true })])]
    const result = matchLorebooks(
      books,
      { messages: [], descriptions: { scenario: "cat" } },
      { budget: 100 },
      () => 0.5,
      (text) => text.length
    )
    expect(result.activated).toHaveLength(1)
  })

  it("reports invalid syntax once with affected entry examples", () => {
    const result = run([{ keys: ["/[/"] }, { keys: ["/[/"] }], ["/[/"])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]).toMatchObject({ code: "invalid_regex", count: 2, examples: [{ uid: 0 }, { uid: 1 }] })
  })

  it("caps rewritten patterns as well as their original spelling", () => {
    const result = run([{ keys: [`/${"a".repeat(501)}/i`] }])
    expect(result.issues[0]?.code).toBe("regex_limit")
  })

  it("advances delayed pass thresholds only with recursion enabled", () => {
    const entries = [{ keys: ["cat"], delay_until_recursion: 2 }]
    expect(run(entries).activated[0]?.step).toBe(2)
    expect(run(entries, ["cat"], { recursive: false }).activated).toEqual([])
  })

  it("scoring compares even opted-out candidates before selecting an override", () => {
    const result = run([
      { keys: ["cat", "cat"], group: "g", use_group_scoring: false },
      { keys: ["cat"], group: "g", use_group_scoring: true, group_override: true }
    ])
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
  })

  it("shares the scripts' documented ASCII-case and Unicode regex limitations", () => {
    expect(run([{ keys: ["/É/i"] }], ["é"]).activated).toEqual([])
    expect(run([{ keys: ["/^\\x01.$/u"] }], ["😀"]).activated).toEqual([])
  })

  it("accepts a known primary match even when another primary pattern is refused", () => {
    const result = run([{ keys: ["/(?=cat)cat/", "cat"], secondary_keys: ["red"] }], ["cat red"])
    expect(result.activated).toHaveLength(1)
    expect(result.issues[0]?.code).toBe("unsafe_regex")
  })

  it("fails closed when a negative secondary condition cannot be safely tested", () => {
    const result = run([{ keys: ["cat"], secondary_keys: ["/(?=cat)cat/"], selective_logic: "not_any" }])
    expect(result.skipped[0]?.reason).toBe("regex")
  })
})

describe("Astra review regressions", () => {
  it("K14 long plain whole-word keywords never compile as native regexes", () => {
    const key = "a".repeat(100000)
    expect(run([{ keys: [key] }], [key], { recursive: false }).activated).toHaveLength(1)
  })

  it("D25 trailing empty messages do not add ST sentinels", () => {
    expect(run([{ keys: ["/cat$/"] }], ["cat", ""]).activated).toHaveLength(1)
    expect(run([{ keys: ["/^\\x01\\n\\x01cat$/"] }], ["", "cat"]).activated).toHaveLength(1)
    expect(run([{ keys: ["/cat$/"] }], ["cat", " "]).activated).toHaveLength(0)
  })

  it("G18 secondary scoring needs primary slots, not a matching primary", () => {
    const result = run(
      [
        {
          keys: [" cat "],
          secondary_keys: ["red", "blue"],
          selective: false,
          group: "g",
          use_group_scoring: true,
          order: 1
        },
        { keys: ["cat"], group: "g", use_group_scoring: true, order: 2 }
      ],
      ["cat red blue"],
      { wholeWords: false }
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
    expect(
      run([
        { constant: true, keys: ["dog"], secondary_keys: ["cat"], group: "g", use_group_scoring: true, order: 1 },
        { constant: true, keys: ["dog"], group: "g", use_group_scoring: true, order: 2 }
      ]).activated.map(({ entry }) => entry.uid)
    ).toEqual([0])
  })

  it("G19 empty scoring slots match without activation's truthiness gate", () => {
    expect(
      run([
        { keys: ["cat", ""], group: "g", use_group_scoring: true, order: 1 },
        { keys: ["cat"], group: "g", use_group_scoring: true, order: 2 }
      ]).activated.map(({ entry }) => entry.uid)
    ).toEqual([0])
  })

  it("B10 a book's exhausted budget does not spend or stop other books", () => {
    const result = matchLorebooks(
      [
        book(
          [
            entry({ constant: true, content: "long", order: 200 }),
            entry({ constant: true, content: "", order: 150 }, 1)
          ],
          { token_budget: 2 },
          "small"
        ),
        book([entry({ constant: true, content: "x" })], {}, "other")
      ],
      { messages: [] },
      { budget: 3 },
      () => 0.5,
      (text) => text.length
    )
    expect(result.activated.map(({ book }) => book)).toEqual(["other"])
    expect(result.skipped.map(({ reason }) => reason)).toEqual(["budget", "budget"])
  })

  it("R23 short regex activations replay identically without the old 200 ms cutoff", () => {
    const entries = Array.from({ length: 3000 }, (_, i) => ({ keys: [`/cat|absent${i}/`], content: "x" }))
    const first = run(entries, ["cat"], { budget: 1e9, recursive: false })
    // Deliberate safety departure: ST has no aggregate token-counter work cap.
    expect(first.activated).toHaveLength(2827)
    expect(first.replayable).toBe(true)
    expect(first.issues).toEqual([
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("tokenCharacters") })
    ])
    expect(run(entries, ["cat"], { budget: 1e9, recursive: false })).toEqual(first)
  })

  it.each([
    ["R24", "/(cat)\\1/", /backreference/i, /repeat.*literal/i],
    ["R25", "/(?=cat)cat/", /lookahead/i, /secondary.*AND ANY/i],
    ["R26", "/cat(?!fish)/", /negative lookahead/i, /secondary.*NOT ANY/i],
    ["R27", "/(?<=(cat))cat/", /lookbehind.*captur/i, /remove.*captur/i],
    ["R28", "/\\p{L}/u", /Unicode property/i, /explicit.*class/i]
  ])("%s refused regex explains the construct and a remedy", (_, key, construct, remedy) => {
    const result = run([{ keys: [key as string] }])
    expect(result.issues[0]?.detail).toMatch(construct as RegExp)
    expect(result.issues[0]?.detail).toMatch(remedy as RegExp)
  })

  it("L01 limits aggregate scanning across entries", () => {
    const result = run(
      Array.from({ length: 1000 }, () => ({ keys: ["missing"], scan_depth: 1000, match_whole_words: false })),
      ["A".repeat(1000000)],
      { recursive: false }
    )
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("scannedCharacters") })
    )
  })

  it("L02 limits aggregate scanning across keys within one entry", () => {
    const result = run(
      [{ keys: Array.from({ length: 10000 }, (_, i) => `missing${i}`), match_whole_words: false }],
      ["A".repeat(250000)],
      {
        recursive: false
      }
    )
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "work_limit" }))
  })

  it("L03 bounds total text sent to the token counter", () => {
    let characters = 0
    const result = matchLorebooks(
      [book(Array.from({ length: 1000 }, (_, i) => entry({ constant: true, content: "a".repeat(2000) }, i)))],
      { messages: [] },
      { budget: 1e9, recursive: false },
      () => 0.5,
      (text) => {
        characters += text.length
        return text.length
      }
    )
    expect(characters).toBeLessThanOrEqual(8000000)
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("tokenCharacters") })
    )
  })

  it("L03b estimateByLength charges O(N) tokenCharacters and matches Math.ceil(len/4) budgets", () => {
    const entries = Array.from({ length: 500 }, (_, i) => entry({ constant: true, content: "a".repeat(2000) }, i))
    const result = matchLorebooks(
      [book(entries)],
      { messages: [] },
      { budget: 1e9, hardBudget: 1e9, recursive: false, estimateByLength: true },
      () => 0.5,
      (text) => Math.ceil(text.length / 4)
    )
    expect(result.activated).toHaveLength(500)
    expect(result.issues).toEqual([])
    expect(result.work.tokenCharacters).toBe(500 * 2001)
    // Exact parity on budget boundaries with estimateTokens.
    const small = Array.from({ length: 20 }, (_, i) => entry({ constant: true, content: "x".repeat(37 + i) }, i))
    const exact = matchLorebooks(
      [book(small)],
      { messages: [] },
      { budget: 120, hardBudget: 110, recursive: false },
      () => 0.5,
      (text) => Math.ceil(text.length / 4)
    )
    const fast = matchLorebooks(
      [book(small)],
      { messages: [] },
      { budget: 120, hardBudget: 110, recursive: false, estimateByLength: true },
      () => 0.5,
      (text) => Math.ceil(text.length / 4)
    )
    expect(fast.activated.map((a) => a.entry.uid)).toEqual(exact.activated.map((a) => a.entry.uid))
    expect(fast.skipped.map((s) => [s.entry.uid, s.reason])).toEqual(exact.skipped.map((s) => [s.entry.uid, s.reason]))
  })

  it("L04 collapses repeated regex refusals and bounds issue collection", () => {
    const result = run([{ keys: Array.from({ length: 2000 }, (_, i) => `/(?=cat)${i}/`) }])
    expect(result.issues.length).toBeLessThanOrEqual(2)
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("issueCount") })
    )
  })
})

describe("deterministic lorebook work bounds", () => {
  it("L05 stops the 10,000-entry long-buffer reproduction at a fixed amount of work", () => {
    const result = run(
      Array.from({ length: 10000 }, () => ({ keys: ["missing"], scan_depth: 1000, match_whole_words: false })),
      Array.from({ length: 1000 }, () => "A".repeat(1000)),
      { recursive: false }
    )
    expect(result.work.scannedCharacters).toBeLessThanOrEqual(128000000)
    expect(result.work.keyEvaluations).toBeLessThan(1000)
    expect(result.work.buffers).toBe(1)
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("scannedCharacters") })
    ])
    expect(result.skipped).toHaveLength(10000)
    expect(result.replayable).toBe(true)
  })

  it("L06 bounds even empty key slots by the number of evaluations", () => {
    const result = run([{ keys: Array.from({ length: 150000 }, () => "") }])
    expect(result.work.keyEvaluations).toBe(100000)
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("keyEvaluations") })
    ])
  })

  it("L07 bounds aggregate regex work independently of scanned character work", () => {
    const result = run(
      [{ keys: Array.from({ length: 20 }, (_, i) => `/${"a?".repeat(100)}z${i}/`) }],
      ["a".repeat(500)],
      {
        recursive: false,
        workLimits: { regexWork: 150000 }
      }
    )
    expect(result.work.regexWork).toBe(202 * 501)
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("regexWork") })
    ])
  })

  it("L08 counts the invariant prefix once and preserves non-additive tokenization", () => {
    const calls: Array<string> = []
    const result = matchLorebooks(
      [
        book([
          entry({ keys: ["cat"], content: "dragon", order: 200 }),
          entry({ keys: ["dragon"], content: "a" }, 1),
          entry({ keys: ["dragon"], content: "b" }, 2)
        ])
      ],
      { messages: ["cat"] },
      { budget: 5 },
      () => 0.5,
      (text) => {
        calls.push(text)
        return text === "a\nb\n" ? 10 : text ? 1 : 0
      }
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0, 1])
    // The next pass reuses the count from the first admission.
    expect(calls.filter((text) => text === "dragon\n")).toHaveLength(1)
    expect(calls).toContain("a\nb\n")
  })

  it("L09 unscored constants do not build or scan buffers", () => {
    const result = run([{ constant: true }], ["a".repeat(1000000)])
    expect(result.work.buffers).toBe(0)
    expect(result.work.scannedCharacters).toBe(1)
  })

  it("L10 issue summaries keep only a count and the first three bounded examples", () => {
    const result = run([{ keys: Array.from({ length: 100000 }, () => `/(?=cat)${"x".repeat(200)}/`) }])
    expect(result.work.issueCount).toBe(1000)
    expect(result.issues).toHaveLength(2)
    expect(result.issues[0]?.count).toBe(1000)
    expect(result.issues[0]?.examples).toHaveLength(3)
    expect(result.issues[0]?.examples.every((example) => example.key!.length <= 160)).toBe(true)
    expect(result.issues[1]?.code).toBe("work_limit")
  })

  it("L11 preserves completed admissions when the next token count exhausts work", () => {
    const result = run(
      [
        { constant: true, content: "a" },
        { constant: true, content: "b" }
      ],
      [],
      { recursive: false, workLimits: { tokenCharacters: 2 } }
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
    expect(result.skipped.map(({ entry, reason }) => [entry.uid, reason])).toEqual([[1, "work_limit"]])
    expect(result.work.tokenCharacters).toBe(2)
  })

  it("R30 the emergency guard explicitly marks partial results as not replayable", () => {
    const result = run([{ keys: ["/(a+)+$/i"] }], ["a".repeat(50000) + "!"], { regexMs: 0 })
    expect(result.replayable).toBe(false)
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "regex_timeout", detail: expect.stringContaining("not replayable") })
    ])
  })

  it("R31 oversized malformed slash patterns are refused before parsing (safety departure from ST)", () => {
    const key = `/${"(".repeat(2001)}/`
    const result = run([{ keys: [key] }], [key])
    expect(result.activated).toHaveLength(0)
    expect(result.issues[0]?.code).toBe("regex_limit")
  })

  it("L12 evaluation failures become issues with the completed partial result", () => {
    const result = matchLorebooks(
      [book([entry({ constant: true, content: "a" }), entry({ constant: true, content: "b" }, 1)])],
      { messages: [] },
      { budget: 100 },
      () => 0.5,
      (text) => {
        if (text === "a\nb\n") throw new Error("synthetic tokenizer failure")
        return text.length
      }
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
    expect(result.issues[0]).toMatchObject({
      code: "evaluation_error",
      detail: expect.stringContaining("synthetic tokenizer failure")
    })
    expect(result.skipped[0]?.reason).toBe("error")
  })
})

describe("second Astra review regressions", () => {
  it("L13 bounds compiled regex expansion before retaining large programs", () => {
    const result = run(
      [{ keys: Array.from({ length: 32 }, (_, i) => `/(?:${"a".repeat(1900)}${String(i).padStart(4, "0")}){16}/`) }],
      ["z"],
      { recursive: false }
    )
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "work_limit", detail: expect.stringContaining("compiledUnits") })
    ])
  })

  it.each([false, true])("L14 the typical 500-entry depth-10 book admits five entries (recursion %s)", (recursive) => {
    const entries = Array.from({ length: 500 }, (_, i) => ({
      keys: [`Person${i}`, `Alias${i}`, `Title${i}`],
      content: `Lore for person ${i}. `.padEnd(500, "l")
    }))
    const messages = Array.from({ length: 3000 }, (_, i) =>
      (i < 10 ? "Person0 Person1 Person2 Person3 Person4. " : "Old conversation. ").padEnd(2000, "x")
    )
    const result = run(entries, messages, { scanDepth: 10, recursive, budget: 8192 })
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0, 1, 2, 3, 4])
    expect(result.issues).toEqual([])
  })
})

describe("lorebook memory and workload envelopes", () => {
  it.each(["literal", "repeats", "nested", "count", "caseless", "captures", "alternatives", "combined"] as const)(
    "L15 %s patterns stay within the compiled-memory proxy",
    (kind) => {
      const keys = Array.from({ length: 5000 }, (_, i) => {
        const id = String(i).padStart(4, "0")
        if (kind === "combined")
          return i < 4000 || i > 4008
            ? `/x${i.toString(36)}/`
            : `/(?:${"(a?)".repeat(450)}${id}){${i === 4008 ? 8 : 16}}/`
        if (kind === "repeats") return `/(?:${"a".repeat(1900)}${id}){16}/`
        if (kind === "nested") return `/(?:(?:${"a".repeat(970)}${id}){16}){16}/`
        if (kind === "captures") return `/(?:${"(a?)".repeat(450)}${id}){16}/`
        if (kind === "alternatives")
          return `/(?:${Array.from({ length: 100 }, () => "a".repeat(12)).join("|")}${id}){16}/`
        if (kind === "count") return `/x${i.toString(36)}/`
        if (kind === "caseless") return `/${"a".repeat(450)}${id}/i`
        return `/${"a".repeat(1990)}${id}/`
      })
      const result = run([{ keys }], [], { recursive: false, scanDepth: 0 })
      expect(result.issues.filter(({ code }) => code === "work_limit")).toHaveLength(1)
      expect(result.issues.filter(({ code }) => code !== "work_limit").map(({ code }) => code)).toEqual(
        kind === "nested" ? ["unsafe_regex"] : []
      )
      expect(result.work.patterns).toBeLessThanOrEqual(4096)
      expect(result.work.patternCharacters).toBeLessThanOrEqual(131072)
      expect(result.work.compiledUnits).toBeLessThanOrEqual(262144)
      if (kind === "combined") {
        expect(result.work.patterns).toBe(4096)
        expect(result.work.compiledUnits).toBeGreaterThan(260000)
      }
      expect(result.work.compiledUnits).toBeGreaterThan(kind === "repeats" || kind === "nested" ? 240000 : 10000)
      expect(result.replayable).toBe(true)
    }
  )

  for (const size of [300, 500, 1000])
    for (const depth of [2, 5, 10])
      for (const length of [2000, 4000]) {
        it(`L16 typical ${size} entries, depth ${depth}, ${length}-character messages`, () => {
          const result = run(
            Array.from({ length: size }, (_, i) => ({
              keys: [`Person${i}`, `Alias${i}`, `Title${i}`],
              content: `Lore for person ${i}. `.padEnd(500, "l")
            })),
            Array.from({ length: 3000 }, (_, i) =>
              (i < 10 ? "Person0 Person1 Person2 Person3 Person4. " : "Old conversation. ").padEnd(length, "x")
            ),
            { scanDepth: depth, budget: 8192 }
          )
          expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0, 1, 2, 3, 4])
          expect(result.issues).toEqual([])
          expect(result.work.scannedCharacters).toBeLessThan(300000)
          expect(result.work.bufferCharacters).toBeLessThan(500000)
        })
      }

  it("L17 substring keys also have a wide typical-workload margin", () => {
    const result = run(
      Array.from({ length: 500 }, (_, i) => ({
        keys: [`Person${i}.`, `Alias${i}`, `Title${i}`],
        content: "l".repeat(500)
      })),
      Array.from({ length: 10 }, () => "Person0. Person1. Person2. Person3. Person4. ".padEnd(4000, "x")),
      { scanDepth: 10, wholeWords: false, budget: 8192 }
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0, 1, 2, 3, 4])
    expect(result.issues).toEqual([])
    expect(result.work.scannedCharacters).toBeLessThan(128000000)
  })

  it("L18 caches regex evaluations per distinct buffer while counting duplicate scoring slots", () => {
    const result = run(
      [
        { keys: ["/cat/", "/cat/"], group: "g", use_group_scoring: true },
        { keys: ["/cat/"], group: "g", use_group_scoring: true }
      ],
      ["cat"],
      { recursive: false }
    )
    expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
    expect(result.work.regexWork).toBe(12)
    expect(result.work.matchResults).toBe(1)
    expect(result.work.patterns).toBe(1)
  })

  it("L19 bounds word-index storage even for many distinct tiny words", () => {
    const result = run([{ keys: ["cat"] }], ["one two three four"], { workLimits: { indexedWords: 3 } })
    expect(result.work.indexedWords).toBe(3)
    expect(result.issues[0]?.detail).toContain("indexedWords")
  })

  it("L20 counts escaped braces and character classes literally in the compilation proxy", () => {
    const result = run([{ keys: ["/a\\{999999999\\}/", "/[{999999999}]/"] }], ["z"], { recursive: false })
    expect(result.issues).toEqual([])
    expect(result.work.compiledUnits).toBeLessThan(40)
    const escapedSlash = run([{ keys: ["/\\\\{999999999}/"] }], ["z"])
    expect(escapedSlash.issues[0]?.detail).toContain("compiledUnits")
  })

  it("D26 a shallow buffer retains an empty slot when an older nonempty message exists", () => {
    expect(run([{ keys: ["/^\\x01cat\\n\\x01$/"] }], ["cat", "", "older"], { scanDepth: 2 }).activated).toHaveLength(1)
  })
})

it("L21 a 500-entry book of ASCII word-boundary regex keys shares the word index", () => {
  const result = run(
    Array.from({ length: 500 }, (_, i) => ({
      keys: [`/\\bPerson${i}\\b/`, `/\\bAlias${i}\\b/`, `/\\bTitle${i}\\b/`],
      content: "l".repeat(500)
    })),
    Array.from({ length: 10 }, () => "Person0 Person1 Person2 Person3 Person4. ".padEnd(4000, "x")),
    { scanDepth: 10, budget: 8192 }
  )
  expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0, 1, 2, 3, 4])
  expect(result.issues).toEqual([])
  expect(result.work.regexWork).toBe(0)
})

it("L22 a typical mixed book uses cached substring matches for exact ASCII regexes", () => {
  const result = run(
    Array.from({ length: 500 }, (_, i) => ({
      keys: ["Person", "Alias", "Title"].map((prefix) => (i < 50 ? `/(?:${prefix}${i})/` : `${prefix}${i}`)),
      content: "l".repeat(500)
    })),
    Array.from({ length: 10 }, () => "Person0 Person1 Person2 Person3 Person4. ".padEnd(4000, "x")),
    { scanDepth: 10, budget: 8192 }
  )
  expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0, 1, 2, 3, 4])
  expect(result.issues).toEqual([])
  expect(result.work.regexWork).toBe(0)
})

describe("reviewed lorebook CPU allowance", () => {
  it.each([false, true])("L23 combined compilation, regex and scan work stops replayably (nested %s)", (nested) => {
    const count = nested ? 2 : 125
    const keys = Array.from(
      { length: count },
      (_, i) => `/${nested ? "(".repeat(600) + "a" + ")*".repeat(600) : "a?".repeat(10)}z${String(i).padStart(3, "0")}/`
    )
    for (const [i, length] of [1900, 1900, 1900, 1900, 1900, 1900, 1899, 80, 18].entries()) {
      const suffix = `x${i}){${i === 8 ? 2 : 16}}`
      const slots = length - 3 - suffix.length
      keys.push(`/(?:${"(a?)".repeat(Math.floor(slots / 4))}${"a".repeat(slots % 4)}${suffix}/`)
    }
    while (keys.length < 4095) keys.push(`/x${keys.length.toString(36).padStart(4, "0")}/`)
    let characters = keys.reduce((sum, key) => sum + key.length - 2, 0)
    for (let i = count + 9; characters < 61440; i++) {
      const padding = Math.min(1990, 61440 - characters)
      keys[i] = keys[i]!.slice(0, -1) + "a".repeat(padding) + "/"
      characters += padding
    }
    const length = Math.floor(((nested ? 500000 : 1000000000) - 1 - 262143) / (count * (keys[0]!.length - 2)))
    const messages = ["a".repeat(length - 1)]
    if (nested) messages.push("a".repeat(333245 - length - 2))
    const entries = [
      { keys, scan_depth: 0 },
      { keys: keys.slice(0, count), scan_depth: 1 },
      {
        keys: Array<string>(2000).fill("ab"),
        scan_depth: nested ? 2 : 1,
        match_whole_words: false,
        case_sensitive: true
      }
    ]
    const result = run(entries, messages, { recursive: false })
    expect(result.replayable).toBe(true)
    expect(result.work.scannedCharacters + 256 * result.work.regexWork).toBeLessThanOrEqual(128000000)
    expect(result.issues.filter(({ code }) => code === "work_limit")).toEqual([
      expect.objectContaining({ detail: expect.stringContaining("combined scan/regex") })
    ])
    expect(result.issues.some(({ code }) => code === "regex_timeout")).toBe(false)
    for (let i = 0; i < 2; i++) expect(run(entries, messages, { recursive: false })).toEqual(result)
  })

  it.each(["", "g", "m", "s", "u", "gmsu"])(
    "L24 caches exact non-sticky ASCII substring regexes (flags %s)",
    (flags) => {
      const key = `/(?:cat_42)/${flags}`
      const result = run(
        [
          { keys: [key, key], group: "g", use_group_scoring: true },
          { keys: [key], group: "g", use_group_scoring: true }
        ],
        ["concatenate_cat_42s"],
        { recursive: false }
      )
      expect(result.activated.map(({ entry }) => entry.uid)).toEqual([0])
      expect(result.work.regexWork).toBe(0)
      expect(result.work.matchResults).toBe(1)
      expect(result.issues).toEqual([])
    }
  )

  it.each([
    ["/(?:cat)/y", "cat", false],
    ["/(?:cat)/i", "CAT", true],
    ["/^(?:cat)/", "cat", false],
    ["/(?:cat|dog)/", "dog", true],
    ["/(?:cat)+$/", "cats", false],
    ["/(?:é)/", "é", true]
  ] as const)("L25 keeps engine semantics for %s", (key, message, matched) => {
    const result = run([{ keys: [key] }], [message], { recursive: false })
    expect(result.activated).toHaveLength(matched ? 1 : 0)
    expect(result.work.regexWork).toBeGreaterThan(0)
    expect(result.issues).toEqual([])
  })
})

it.each([62499, 62500])("L26 enforces the 250,000-unit per-regex boundary (%s characters)", (length) => {
  const result = run([{ keys: ["/a?zz/"] }], ["a".repeat(length)], { recursive: false })
  expect(result.replayable).toBe(true)
  expect(result.activated).toEqual([])
  expect(result.work.regexWork).toBe(length === 62499 ? 250000 : 0)
  expect(result.issues).toEqual(length === 62499 ? [] : [expect.objectContaining({ code: "regex_limit" })])
})
