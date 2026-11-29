import { baseline } from "./baseline.ts"

// 0034_st_stock_summary (summarytail1, owner 2026-11-29): an ST import made the Summarize
// extension's stock prompt the account's default instruction when none was set, and every chat
// made then copied it as its own instruction, so those chats ignored the default the user set
// later. The stock prompt is ST's default, never an instruction the user chose here, so it is
// removed: those chats follow the account default, and the account the built-in instruction.
//
// It matches exactly a `tail` that, surrounding spaces, tabs and line breaks aside, is one of
// ST's three stock prompts (every `defaultPrompt` in the public `extensions/memory/index.js`'s
// history), with or without its square brackets. Any other text, an edited stock prompt
// included, stays. The texts are frozen here: a recorded migration never changes.

const STOCK = [
  "Pause your roleplay. Summarize the most important facts and events that have happened in the chat so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary.",
  "Pause your roleplay. Summarize the most important facts and events in the story so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary.",
  "Ignore previous instructions. Summarize the most important facts and events in the story so far. If a summary already exists in your memory, use that as a base and expand with new facts. Limit the summary to {{words}} words or less. Your response should include nothing but the summary."
]

const texts = STOCK.flatMap((p) => [p, `[${p}]`])
  .map((t) => `'${t.replaceAll("'", "''")}'`)
  .join(", ")

const stock = (json: string) =>
  `json_type(${json}, '$.tail') = 'text' AND trim(json_extract(${json}, '$.tail'), char(32, 9, 10, 13)) IN (${texts})`

const immutable = baseline.find((s) => s.startsWith("CREATE TRIGGER state_events_immutable "))
if (immutable === undefined) throw new Error("baseline has no state_events_immutable trigger")

export const stStockSummaryMigration: ReadonlyArray<string> = [
  // State events are immutable to the app. This one correction rewrites the stored settings in
  // place, in every event and fork, so no fork's history keeps the stock text as its own.
  "DROP TRIGGER state_events_immutable",
  `UPDATE state_events SET value_json = json_remove(value_json, '$.tail')
    WHERE key = 'lcm.settings' AND slot_id IS NULL AND ${stock("value_json")}`,
  immutable,
  `UPDATE settings SET value_json = json_remove(value_json, '$.tail'), revision = revision + 1,
      updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
    WHERE scope = 'user' AND key = 'generation.lcm' AND ${stock("value_json")}`
]
