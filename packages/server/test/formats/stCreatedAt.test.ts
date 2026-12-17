import { spawnSync } from "node:child_process"
import { describe, expect, it } from "vitest"
import { parseStCreatedAt } from "../../src/formats/stCreatedAt.ts"
import { importCard } from "../../src/formats/cardImport.ts"
import { json, run, stCardV2 } from "./support.ts"

describe("ST installation creation time", () => {
  it.each([
    ["2024-07-12T01:31:37.123Z", Date.parse("2024-07-12T01:31:37.123Z")],
    [1720747897123, 1720747897123],
    ["1720747897123", 1720747897123],
    ["2024-07-12@01h31m37s123ms", Date.UTC(2024, 6, 12, 1, 31, 37, 123)],
    ["2024-7-12@01h31m37s", Date.UTC(2024, 6, 12, 1, 31, 37)],
    ["2024-6-5 @14h 56m 50s 682ms", Date.UTC(2024, 5, 5, 14, 56, 50, 682)],
    ["June 19, 2023 2:20pm", Date.UTC(2023, 5, 19, 14, 20)]
  ])("parses %s", (input, expected) => expect(parseStCreatedAt(input)).toBe(expected))
  it.each([undefined, null, "", "nonsense", {}, Infinity, NaN, 1e100, "2024-13-40@01h31m37s"])(
    "rejects invalid input %s",
    (input) => expect(parseStCreatedAt(input)).toBeNull()
  )
  it("carries local creation metadata separately from the card definition", () => {
    const source = { ...stCardV2(), create_date: "2024-7-12@01h31m37s" }
    const result = run(importCard(json(source)))
    expect(result.stCreatedAt).toBe(Date.UTC(2024, 6, 12, 1, 31, 37))
    expect(result.card.unknown_root_fields).not.toHaveProperty("create_date")
  })
  it("interprets ST humanized timestamps as UTC on a non-UTC host", () => {
    const module = new URL("../../src/formats/stCreatedAt.ts", import.meta.url).href
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { parseStCreatedAt } from ${JSON.stringify(module)}; console.log(parseStCreatedAt('2024-07-12@01h31m37s123ms'))`
      ],
      { env: { ...process.env, TZ: "Europe/Rome" }, encoding: "utf8" }
    )
    expect(child.status).toBe(0)
    expect(Number(child.stdout.trim())).toBe(Date.parse("2024-07-12T01:31:37.123Z"))
  })
})
