// The composer's next-reply strip (fcomposer): the cache chip's states, and controls whose
// placement follows the width, as a plugin's can.
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import type { CacheWarmth } from "@dreamspan/shared/inspectorApi.ts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cacheNotes,
  cacheState,
  compactTokens,
  uncachedText,
  uncachedTotal
} from "../src/features/chat/CacheIndicator.tsx"
import {
  availableComposerControls,
  composerControls,
  type ComposerControlContext
} from "../src/features/chat/composerControls.tsx"
import { registerComposerControls } from "../src/features/chat/registerComposerControls.tsx"
import { contextText } from "../src/features/chat/ContextChip.tsx"
import { nextRequestHref, nextRequestOf, nextRequests } from "../src/features/chat/nextRequest.ts"
import { REST_MS, restedText } from "../src/features/chat/restedText.ts"
import type { ChatSession } from "../src/features/chat/session.ts"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})

const warmth = (over: Partial<CacheWarmth>): CacheWarmth => ({
  lastRequestAt: 1_000,
  ttlS: 300,
  expiresAt: 301_000,
  verified: true,
  prefixTokens: 2_926,
  changed: null,
  ...over
})

it("follows only the chat tab that opened the next request", () => {
  const chat = "chat" as ChatId
  const a = { leaf: null, fork: "fork-a" as ForkId, revision: 1, pending: false }
  const b = { leaf: null, fork: "fork-b" as ForkId, revision: 1, pending: false }
  const first = Symbol()
  const second = Symbol()
  const href = nextRequestHref(chat, a.leaf, a.fork, "tab-a")
  const opened = nextRequestOf(Object.fromEntries(new URLSearchParams(href.split("?")[1])))
  nextRequests.publish(first, chat, "tab-a", a)
  nextRequests.publish(second, chat, "tab-b", b)
  try {
    expect(opened).toEqual({ chat, leaf: null, fork: a.fork, chatTab: "tab-a" })
    expect(nextRequests.find(chat, opened.chatTab)).toEqual(a)
    const changed = { ...a, revision: 2 }
    nextRequests.publish(first, chat, "tab-a", changed)
    expect(nextRequests.find(chat, opened.chatTab)).toEqual(changed)
    nextRequests.withdraw(first)
    expect(nextRequests.find(chat, opened.chatTab)).toBeNull()
    expect(nextRequests.find(chat, "tab-b")).toEqual(b)
  } finally {
    nextRequests.withdraw(first)
    nextRequests.withdraw(second)
  }
})

describe("the cache chip", () => {
  it("writes token counts compactly, and 0 for what isn't worth a chip", () => {
    expect(
      [4, 340, 949, 950, 2_926, 9_949, 9_950, 96_906, 1_000_000, 1_048_576, 1_250_000, 2_000_000].map(compactTokens)
    ).toEqual(["0", "340", "950", "1.0k", "2.9k", "9.9k", "10k", "97k", "1M", "1M", "1.3M", "2M"])
  })

  it("shows a changed prefix whatever the TTL, warm while it lasts, then what expiry re-sends", () => {
    const changed = { reason: "Preset prompt “Main Prompt” reads differently.", tokens: 2_926 }
    // DESIGN §5.5: the rewrite warning shows without a known TTL.
    expect(cacheState(warmth({ ttlS: null, expiresAt: null, changed }), 0)).toEqual({
      kind: "uncached",
      tokens: 2_926,
      why: changed.reason,
      expired: false
    })
    expect(cacheState(warmth({ changed }), 2_000)?.kind).toBe("uncached")
    expect(cacheState(warmth({}), 2_000)).toEqual({ kind: "warm", verified: true })
    expect(cacheState(warmth({}), 301_000)).toEqual({
      kind: "uncached",
      tokens: 2_926,
      expired: true,
      why: "More than 5 minutes passed since the last request, so the provider's cache has expired."
    })
    expect(cacheState(warmth({ prefixTokens: 15_367, requestTokens: 18_407 }), 301_000)).toEqual({
      kind: "uncached",
      tokens: 18_407,
      previouslyCached: 15_367,
      expired: true,
      why: "More than 5 minutes passed since the last request, so the provider's cache has expired."
    })
  })

  it("shows the uncached count alone, short enough that the chip never grows", () => {
    expect(uncachedText(7_046)).toBe("↻ 7.0k uncached")
    expect(uncachedText(2_926)).toBe("↻ 2.9k uncached")
    expect(uncachedText(130_000).length).toBeLessThanOrEqual(17)
  })

  it("takes the total from the estimate itself, and shows none rather than one below the uncached part", () => {
    const changed = { reason: "Message 2 was edited, or another of its swipes chosen.", tokens: 2_926 }
    // The normal case: the estimate's own total, counted as its uncached part is.
    expect(uncachedTotal(2_926, warmth({ changed, requestTokens: 96_906 }))).toBe(96_906)
    expect(uncachedTotal(2_926, warmth({ changed, requestTokens: 2_926 }))).toBe(2_926)
    // A total below the uncached part (an expired cache counted on the last request) isn't raised to it.
    const lower = uncachedTotal(7_046, warmth({ prefixTokens: 7_046, requestTokens: 5_000 }))
    expect(lower).toBeUndefined()
    // No total in the estimate.
    const missing = uncachedTotal(2_926, warmth({ changed }))
    expect(missing).toBeUndefined()
    expect(uncachedTotal(2_926, null)).toBeUndefined()
  })

  it("shows nothing when the estimate rounds to 0, or without a TTL and with nothing changed", () => {
    expect(cacheState(warmth({ changed: { reason: "The context's layout changed.", tokens: 4 } }), 0)).toBeNull()
    expect(cacheState(warmth({ prefixTokens: 3 }), 301_000)).toBeNull()
    expect(cacheState(warmth({ ttlS: null, expiresAt: null }), 0)).toBeNull()
    expect(cacheState(null, 0)).toBeNull()
  })

  it("keeps other parts' notes per chat, replaced or removed by key", () => {
    const session = {} as ChatSession
    const notes = cacheNotes(session)
    const seen = vi.fn()
    const unsubscribe = notes.subscribe(seen)
    notes.set("insert:a", { short: "re-reads 2 messages", text: "The model will re-read 2 messages." })
    const first = notes.snapshot()
    notes.set("insert:a", { short: "re-reads 2 messages", text: "The model will re-read 2 messages." })
    expect(notes.snapshot()).toBe(first)
    notes.set("insert:a", null)
    expect(notes.snapshot()).toEqual([])
    expect(seen).toHaveBeenCalledTimes(2)
    expect(cacheNotes(session)).toBe(notes)
    expect(cacheNotes({} as ChatSession)).not.toBe(notes)
    unsubscribe()
  })
})

describe("strip and box placements", () => {
  let dispose: Array<() => void>
  beforeEach(() => {
    dispose = registerComposerControls()
  })
  afterEach(() => {
    for (const close of dispose.reverse()) close()
  })
  const reply = { candidates: [], muted: [], next: null, picked: null, onPick: () => {} }
  const context = (compact: boolean, candidates: number) =>
    ({
      compact,
      reply: { ...reply, candidates: Array.from({ length: candidates }, (_, i) => `synthetic-${i}`) },
      guidance: false,
      leaf: undefined,
      leafGenerating: false
    }) as unknown as ComposerControlContext
  const ids = (placement: Parameters<typeof availableComposerControls>[0], c: ComposerControlContext) =>
    availableComposerControls(placement, c).map((entry) => entry.id)

  // The chips every chat kind has first, in the same places (model, preset, the next request's size,
  // its cache), then a kind's own: a story's Next (owner, 2026-11-25).
  const order = ["composer.model", "composer.preset", "composer.context", "composer.cache", "composer.next"]
  it("puts the chips every chat kind has first and a story's Next after them, Next keeping its place without a choice", () => {
    expect(ids("strip", context(false, 1))).toEqual(order)
    expect(ids("strip", context(false, 3))).toEqual(order)
  })

  it("keeps earlier text and the guidance switch in the box at every width: the text has a row of its own", () => {
    for (const compact of [false, true]) {
      expect(ids("tools", context(compact, 1))).toEqual(["composer.history"])
      expect(ids("strip", context(compact, 1))).not.toContain("composer.history")
      expect(ids("actions", context(compact, 1))).toEqual(["composer.guidance", "composer.generate", "composer.send"])
    }
  })

  it("takes a plugin's control in a placement it names per context", () => {
    const close = composerControls.register({
      id: "synthetic.chip",
      order: 35,
      placement: ({ compact }) => (compact ? "tools" : "strip"),
      component: () => null
    })
    expect(ids("strip", context(false, 1))).toEqual([
      "composer.model",
      "composer.preset",
      "synthetic.chip",
      "composer.context",
      "composer.cache",
      "composer.next"
    ])
    expect(ids("tools", context(true, 1))).toEqual(["synthetic.chip", "composer.history"])
    close()
    expect(ids("strip", context(false, 1))).not.toContain("synthetic.chip")
  })
})

describe("the context chip", () => {
  it("shows the next request's size against the context the model allows", () => {
    expect(contextText(24_112, 128_000)).toBe("24k / 128k")
    expect(contextText(50_521, 1_000_000)).toBe("51k / 1M")
    expect(contextText(2_926, 8_192)).toBe("2.9k / 8.2k")
    expect(contextText(2_926, null)).toBe("~2.9k")
  })
})

describe("the composer's rested text", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  // A store like the composer draft's: every keystroke notifies.
  const store = () => {
    let text = ""
    const listeners = new Set<() => void>()
    return {
      type: (next: string) => {
        text = next
        for (const listener of listeners) listener()
      },
      watch: (listener: () => void) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
      read: () => text
    }
  }

  it("hears nothing while 40 characters are typed at human speed, then exactly once at the pause", () => {
    const draft = store()
    const rested = restedText(draft.watch, draft.read)
    const heard = vi.fn()
    const unsubscribe = rested.subscribe(heard)
    const typed = "Synthetic forty characters typed slowly."
    expect(typed).toHaveLength(40)
    for (let i = 1; i <= typed.length; i++) {
      draft.type(typed.slice(0, i))
      // About 180 ms between keys: well under the pause.
      vi.advanceTimersByTime(180)
    }
    expect(heard).not.toHaveBeenCalled()
    expect(rested.snapshot()).toBe("")
    vi.advanceTimersByTime(REST_MS - 180 - 1)
    expect(heard).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(heard).toHaveBeenCalledTimes(1)
    expect(rested.snapshot()).toBe(typed)
    // Nothing more without typing.
    vi.advanceTimersByTime(10 * REST_MS)
    expect(heard).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it("rests at once when the box loses focus or is emptied (a send), and not for text back as it was", () => {
    const draft = store()
    const rested = restedText(draft.watch, draft.read)
    const heard = vi.fn()
    const unsubscribe = rested.subscribe(heard)
    draft.type("Synthetic")
    rested.flush()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(rested.snapshot()).toBe("Synthetic")
    draft.type("Synthetic!")
    draft.type("Synthetic")
    vi.advanceTimersByTime(REST_MS)
    expect(heard).toHaveBeenCalledTimes(1)
    draft.type("")
    expect(heard).toHaveBeenCalledTimes(2)
    expect(rested.snapshot()).toBe("")
    unsubscribe()
    // Not watched while nothing listens.
    draft.type("Synthetic")
    vi.advanceTimersByTime(REST_MS)
    expect(heard).toHaveBeenCalledTimes(2)
  })
})
