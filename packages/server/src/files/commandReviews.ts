import { stripVTControlCharacters } from "node:util"
import type { RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import { OUTPUT_KEEP_MS } from "./commandOutput.ts"

type Review = NonNullable<RolloutEffect["commandReview"]>
type Call = Pick<RolloutEffect, "rolloutId" | "toolCallId">
// An excerpt can end in the middle of an escape sequence. Remove residual
// control bytes too, preserving line breaks and tabs in the plain-text preview.
const plain = (text: string) => stripVTControlCharacters(text).replace(/(?![\n\t])\p{Cc}/gu, "")
const key = (call: Call) => JSON.stringify([call.rolloutId, call.toolCallId])

/** Short-lived previews for the same owner-checked Changes and step reads. No log reads
 * or cursor advances. The receipt and version history remain independent of this cache. */
export const makeCommandReviews = () => {
  const accounts = new Map<string, Map<string, { at: number; review: Review }>>()
  return {
    record(userId: string, call: Call, review: Review) {
      let rows = accounts.get(userId)
      if (!rows) accounts.set(userId, (rows = new Map()))
      rows.delete(key(call))
      rows.set(key(call), {
        at: Date.now(),
        review: { ...review, changes: plain(review.changes), output: plain(review.output) }
      })
      if (rows.size > 200) rows.delete(rows.keys().next().value!)
    },
    prune(now: number) {
      for (const [id, rows] of accounts) {
        for (const [key, row] of rows) if (now - row.at > OUTPUT_KEEP_MS) rows.delete(key)
        if (!rows.size) accounts.delete(id)
      }
    },
    inspect(userId: string, effects: ReadonlyArray<RolloutEffect>) {
      const rows = accounts.get(userId)
      return effects.map((effect) => {
        const row = effect.kind === "shell.run" && rows?.get(key(effect))
        return row ? { ...effect, commandReview: row.review } : effect
      })
    }
  }
}
