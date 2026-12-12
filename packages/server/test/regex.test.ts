// Preset regex scripts on VM-timed standard V8 RegExp, and lorebook/section patterns on V8's
// linear-time engine (ARCHITECTURE §15).
import { describe, expect, it } from "vitest"
import { caseless, compile, compileLinear, makeRegexDeadline, run } from "../src/assembler/regex.ts"

const compiled = (source: string) => {
  const regex = compile(source)
  if (!(regex instanceof RegExp)) throw new Error(`${source} wasn't compiled`)
  return regex
}

const linear = (pattern: string, flags = "") => {
  const regex = compileLinear(pattern, flags)
  if (!(regex instanceof RegExp)) throw new Error(`${pattern} wasn't compiled: ${regex}`)
  expect(regex.flags).toContain("l")
  return regex
}

describe("preset regex scripts", () => {
  it("rewrites a case-insensitive pattern to match the same text", () => {
    const patterns = [
      "Hello",
      "[a-f]+x",
      "[^A-Z]",
      "\\bCat\\w*",
      "\\x41b",
      "(?<Name>bob)\\s",
      "a{2,3}B",
      "[\\x41-\\x43q]"
    ]
    const texts = [
      "hello HELLO HeLLo",
      "ABCDEFX abcx",
      "Q",
      "the CATS caterpillar",
      "AB ab aB",
      "BOB bob ",
      "AAB aab",
      "aBcQ abcq"
    ]
    for (const pattern of patterns) {
      const original = new RegExp(pattern, "gi")
      const rewritten = new RegExp(caseless(pattern), "g")
      for (const text of texts) {
        expect(
          [...text.matchAll(rewritten)].map((m) => m[0]),
          `${pattern} on ${text}`
        ).toEqual([...text.matchAll(original)].map((m) => m[0]))
      }
    }
  })

  it("runs ST's patterns including lookaheads, lookbehinds, backreferences, and Unicode properties", () => {
    expect(run(compiled("/<thinking>[\\s\\S]*?<\\/thinking>/gi"), "", [], "a<THINKING>x</thinking>b")).toBe("ab")
    expect(run(compiled("/(?<who>mira)/giu"), "[$<who>]", [], "Mira and MIRA")).toBe("[Mira] and [MIRA]")
    expect(run(compiled("/<(think|plan)>[\\s\\S]*?<\\/\\1>/gi"), "", [], "x<think>a</think><plan>b</plan>y")).toBe("xy")
    expect(run(compiled("/foo(?=bar)/g"), "baz", [], "foobar foo")).toBe("bazbar foo")
    expect(run(compiled("/(?<!no)yes/g"), "OK", [], "noyes yes")).toBe("noyes OK")
    expect(run(compiled("/\\p{L}+/gu"), "W", [], "café 123")).toBe("W 123")
    // Empty matches of a pattern with many groups.
    expect(run(compiled(`/${"(a*)".repeat(40)}/g`), "[$1]", [], "baab")).toBe("[]b[aa][]b[]")
    expect(run(compiled("/(?:)/g"), "-", [], "ab")).toBe("-a-b-")
    expect(compile("/[/")).toBeNull()
    // ST takes an unknown flag for part of the pattern, as written.
    expect(String(compile("/[a-z]/v"))).toBe("/\\/[a-z]\\/v/")
  })

  it("keeps compileLinear strict for lorebook keys and reply-section tags", () => {
    expect(run(linear("(a+)+$", "gi"), "x", [], `${"a".repeat(5000)}!`)).toBe(`${"a".repeat(5000)}!`)
    for (const [pattern, flags] of [
      ["(a)\\1", "g"],
      ["(?=a)a", ""],
      ["(a{1,30}){1,30}$", ""],
      ["\\p{L}+", "u"]
    ] as const) {
      expect(compileLinear(pattern, flags), pattern).toBe("unsafe")
    }
    expect(compileLinear("[", "")).toBeNull()
  })

  it("interrupts catastrophic backtracking and expensive patterns with the shared VM deadline", () => {
    for (const regex of [compiled("/(a+)+$/i"), linear(`${"(a*)".repeat(300)}b`)]) {
      const deadline = makeRegexDeadline(15)
      let started = false
      expect(
        deadline.run(() => {
          started = true
          regex.test(`${"a".repeat(100000)}!`)
        })
      ).toBe(false)
      expect(started).toBe(true)
      expect(deadline.expired).toBe(true)
    }
  })
})
