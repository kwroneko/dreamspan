import type { EntityId } from "@dreamspan/shared/chat.ts"
import { assert, describe, it } from "vitest"
import {
  clearCollectionRoll,
  getCollectionRoll,
  startCollectionRoll,
  stepCollectionRoll
} from "../src/features/characters/randomRoll.ts"

const id = (n: string) => n as EntityId

describe("collection random roll session", () => {
  it("returns null for an empty pool", () => {
    assert.isNull(startCollectionRoll([], "All"))
  })

  it("visits every unique card once before repeating, and supports Previous/Next", () => {
    const pool = [id("a"), id("b"), id("c"), id("a")]
    const started = startCollectionRoll(pool, "Never used")
    assert.isNotNull(started)
    const session = getCollectionRoll(started!.id)
    assert.isNotNull(session)
    assert.strictEqual(session!.poolSize, 3)
    assert.strictEqual(session!.label, "Never used")
    assert.isFalse(session!.canPrevious)
    assert.isTrue(session!.canNext)

    const seen = new Set<EntityId>([started!.entityId])
    const second = stepCollectionRoll(started!.id, "next")
    assert.isNotNull(second)
    assert.isFalse(seen.has(second!))
    seen.add(second!)

    const third = stepCollectionRoll(started!.id, "next")
    assert.isNotNull(third)
    assert.isFalse(seen.has(third!))
    seen.add(third!)
    assert.strictEqual(seen.size, 3)

    // Stepping back returns to second, then first; stepping forward replays history.
    assert.strictEqual(stepCollectionRoll(started!.id, "prev"), second)
    assert.strictEqual(stepCollectionRoll(started!.id, "prev"), started!.entityId)
    assert.isNull(stepCollectionRoll(started!.id, "prev"))
    assert.strictEqual(stepCollectionRoll(started!.id, "next"), second)
    assert.strictEqual(stepCollectionRoll(started!.id, "next"), third)

    // Next cycle reshuffles and never immediately repeats the current card.
    const fourth = stepCollectionRoll(started!.id, "next")
    assert.isNotNull(fourth)
    assert.notStrictEqual(fourth, third)

    clearCollectionRoll(started!.id)
    assert.isNull(getCollectionRoll(started!.id))
  })

  it("disables next when pool has only one card", () => {
    const started = startCollectionRoll([id("only")], "Favourites")
    assert.isNotNull(started)
    const view = getCollectionRoll(started!.id)
    assert.isNotNull(view)
    assert.isFalse(view!.canPrevious)
    assert.isFalse(view!.canNext)
    clearCollectionRoll(started!.id)
  })
})
