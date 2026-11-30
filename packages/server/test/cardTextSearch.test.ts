// The library's search in card text besides names (SearchCardText, db/cardTextSearch.ts): the
// parts asked, the head revision only, archived cards found (the lists filter them), deleted
// ones not, short words without the index, and the trigram index used for longer ones.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { textField } from "@dreamspan/shared/editing.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { cardTextSearchSql } from "../src/db/cardTextSearch.ts"
import { client, testConfig, withServer } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

type Api = Effect.Success<ReturnType<typeof client>>

/** A user's own save of one text field of a card. */
const edit = (api: Api, refId: RefId, key: string, content: string) =>
  Effect.gen(function* () {
    const field = textField([key])
    const before = yield* api.OpenEditor({ refId })
    const draft = yield* api.SaveEditorDraft({
      refId,
      field,
      content,
      draftId: null,
      expectedRowVersion: null,
      expectedSession: null,
      baseRevisionId: before.ref.headRevisionId
    })
    yield* api.CommitEditorDrafts({
      refId,
      expectedRowVersion: before.ref.rowVersion,
      fields: [{ field, draftId: draft.id, expectedRowVersion: draft.rowVersion }],
      message: null
    })
  })

describe("card text search", () => {
  it.live("finds the words in the parts asked, at the card's head, with the line around them", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const wren = yield* api.CreateCard({
        label: "Wren",
        name: "Wren",
        description: "A quiet\nkeeper of the North Lighthouse, who hums old sea shanties while she works the lamp."
      })
      const lark = yield* api.CreateCard({ label: "Lark", name: "Lark", description: "A baker." })
      yield* edit(api, lark.id, "scenario", "The bakery by the lighthouse at dawn.")
      yield* edit(api, lark.id, "creator_notes", "Lighthouse-adjacent.")
      const search = (text: string, parts: ReadonlyArray<"description" | "scenario" | "creator_notes" | "tags">) =>
        api.SearchCardText({ text, parts })

      const inDescription = yield* search("lighthouse", ["description"])
      assert.deepStrictEqual(
        inDescription.map((h) => h.entityId),
        [wren.entityId]
      )
      const hit = inDescription[0]!
      assert.strictEqual(hit.part, "description")
      // A word or two before the match, whitespace as single spaces; the match marked.
      assert.strictEqual(hit.excerpt.text.slice(hit.excerpt.at, hit.excerpt.at + hit.excerpt.length), "Lighthouse")
      assert.isTrue(hit.excerpt.before)
      assert.isTrue(hit.excerpt.text.startsWith("the North Lighthouse"), hit.excerpt.text)

      // Several parts: each card once, by its first part with the words.
      const both = yield* search("LIGHTHOUSE", ["description", "scenario", "creator_notes"])
      assert.sameMembers(
        both.map((h) => `${h.entityId}:${h.part}`),
        [`${wren.entityId}:description`, `${lark.entityId}:scenario`]
      )
      // Anywhere in a word, not only at its start.
      assert.deepStrictEqual(
        (yield* search("ighthou", ["scenario"])).map((h) => h.entityId),
        [lark.entityId]
      )

      // Short words are matched without the index, in the parts asked only.
      assert.deepStrictEqual(
        (yield* search("by", ["scenario"])).map((h) => h.entityId),
        [lark.entityId]
      )
      assert.lengthOf(yield* search("by", ["tags"]), 0)

      // An edit moves the card's head: the old text no longer matches, the new one does.
      yield* edit(api, wren.id, "description", "A cartographer of drowned coasts.")
      assert.lengthOf(yield* search("lighthouse", ["description"]), 0)
      assert.lengthOf(yield* search("cartographer", ["description"]), 1)

      // Archived cards are found (the lists keep them under Archived); deleted ones aren't.
      yield* api.SetRefArchived({ refId: wren.id, archived: true })
      assert.lengthOf(yield* search("cartographer", ["description"]), 1)
      yield* fixtureSql(config.dataDir, [
        { sql: "UPDATE entities SET deleted_at = 1 WHERE id = ?", params: [wren.entityId] }
      ])
      assert.lengthOf(yield* search("cartographer", ["description"]), 0)
    }).pipe(Effect.scoped, withServer(config))
  })

  it.live("looks words up in the trigram index, in the chosen columns", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const userId = (yield* api.Whoami()).id
      const { sql, params } = cardTextSearchSql(userId, 'say "hi"', ["description", "tags"])
      assert.strictEqual(params[0], '{description tags} : "say ""hi"""')
      const [plan] = yield* fixtureSql(config.dataDir, [{ sql: `EXPLAIN QUERY PLAN ${sql}`, params }], {
        readOnly: true
      })
      const details = plan!.map((row) => String(row.detail))
      assert.isTrue(
        details.some((d) => /VIRTUAL TABLE INDEX/.test(d)),
        details.join("\n")
      )
      assert.isFalse(
        details.some((d) => /SCAN t\b/.test(d)),
        details.join("\n")
      )
    }).pipe(Effect.scoped, withServer(config))
  })
})
