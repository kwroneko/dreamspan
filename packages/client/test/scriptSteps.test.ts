// A script in Steps (spec/JAVASCRIPT.md §7). Synthetic scripts and results only.
import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AsyncResult } from "effect/reactivity"
import { Cause, Option } from "effect"
import type { Version } from "@dreamspan/shared/chat.ts"
import { approval, call, detail, NONE, script, step, subagent, type Step } from "./scriptFixtures.ts"

const reads = vi.hoisted(() => ({
  list: undefined as unknown,
  detail: undefined as unknown,
  asked: [] as Array<string>
}))
vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})
vi.mock("../src/features/chat/agent/scripts.ts", async (original) => ({
  ...(await original<typeof import("../src/features/chat/agent/scripts.ts")>()),
  versionScriptsAtom: () => "list",
  scriptDetailAtom: (key: string) => {
    reads.asked.push(key)
    return "detail"
  }
}))
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomRefresh: () => () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === "list" ? reads.list : atom === "detail" ? reads.detail : AsyncResult.initial(false)
}))
import {
  placed,
  scriptFacts,
  scriptOf,
  scriptSections,
  scriptStamp,
  tookText
} from "../src/features/chat/agent/scripts.ts"
import { ScriptCalls, ScriptCode, ScriptResultSection } from "../src/features/chat/agent/ScriptSteps.tsx"
import { stepActions } from "../src/features/chat/agent/stepActions.ts"
import { StepRow } from "../src/features/chat/agent/Steps.tsx"

const version = { id: "v1" } as Version
const common = { version, session: {} as never }
const row = (of: Step) => renderToStaticMarkup(createElement(StepRow, { step: of, index: 0, ...common }))

afterEach(() => {
  reads.list = undefined
  reads.detail = undefined
  reads.asked = []
})

describe("what a script's row says", () => {
  it("counts every way its calls ended apart from done, and its time", () => {
    expect(scriptFacts(script())).toBe("2 calls · 2 s")
    expect(scriptFacts(script({ counts: NONE, ms: null }))).toBe("no calls")
    expect(
      scriptFacts(
        script({
          counts: { ...NONE, total: 5, completed: 1, failed: 1, refused: 1, cancelled: 1, unknown: 1 },
          ms: 340
        })
      )
    ).toBe("5 calls · 1 failed · 1 refused · 1 not done · 1 may have happened · 340 ms")
    expect(tookText(999)).toBe("999 ms")
  })

  it("is found by the step's stage or subagent, since call ids repeat", () => {
    const own = script()
    const stage = script({ id: "s2", stageId: "scout" })
    const helper = script({ id: "s3", rolloutId: "sub", subagent: true })
    const all = [helper, stage, own]
    const staged = step({ stage: { id: "scout", name: "Scout" } } as Partial<Step>)
    expect(scriptOf(all, step(), null)).toBe(own)
    expect(scriptOf(all, staged, null)).toBe(stage)
    expect(scriptOf([own], staged, null)).toBe(own)
    expect(scriptOf(all, step(), "sub")).toBe(helper)
    expect(scriptOf([helper], step(), null)).toBeNull()
  })

  it("is read again only when a call was made, asked or ended", () => {
    const before = scriptStamp(script())
    expect(scriptStamp(script({ ms: 9 }))).toBe(before)
    expect(scriptStamp(script({ counts: { ...NONE, total: 2, open: 1, waiting: 1 } }))).not.toBe(before)
  })

  it("puts a call's question on the call's own row, under whichever key it was asked", () => {
    const shown = { asking: true, open: false }
    for (const key of ["dsjs_a", "dsjs_a:ask", "dsjs_a:class:library.cards"]) {
      const asked = step({ status: "waiting", approval: { ...approval, toolCallId: key } })
      // Not read yet: the step keeps it.
      expect(placed(asked, [], shown).own).toBe(asked)
      expect(placed(asked, [call("dsjs_ab")], shown).own.approval).toBeDefined()
      const working = call("dsjs_a", { outcome: null, step: step({ id: "dsjs_a", status: "running" }) })
      const now = placed(asked, [working], shown)
      expect([now.own.approval, now.own.status]).toEqual([undefined, "running"])
      expect(now.calls[0]!.step.approval!.toolCallId).toBe(key)
      expect(now.calls[0]!.step.status).toBe("waiting")
    }
  })

  it("shows an answered question nowhere, while the call may ask the next one", () => {
    const shown = { asking: true, open: true }
    const asked = step({ status: "waiting", approval })
    const allowed = call("dsjs_a", {
      outcome: null,
      answered: ["dsjs_a"],
      step: step({ id: "dsjs_a", status: "running" })
    })
    const now = placed(asked, [allowed], shown)
    expect([now.own.approval, now.calls[0]!.step.approval]).toEqual([undefined, undefined])
    const next = step({ status: "waiting", approval: { ...approval, toolCallId: "dsjs_a:ask" } })
    expect(placed(next, [allowed], shown).calls[0]!.step.approval!.toolCallId).toBe("dsjs_a:ask")
    // One that ended asks nothing.
    expect(placed(asked, [call("dsjs_a")], shown).calls[0]!.step.approval).toBeUndefined()
  })

  it("shows a subagent once, on the call that started it; folded, a working one stays on the step", () => {
    const helper = call("dsjs_a", {
      outcome: null,
      step: step({ id: "dsjs_a", status: "running", subagent: subagent({ status: "queued" }) })
    })
    const live = step({ status: "running", subagent: subagent() })
    const opened = placed(live, [helper], { asking: true, open: true })
    expect(opened.own.subagent).toBeUndefined()
    expect(opened.calls[0]!.step.subagent!.status).toBe("running")
    expect(placed(live, [helper], { asking: true, open: false }).own.subagent).toBeDefined()
    // Another call's isn't this one.
    const other = step({ status: "running", subagent: subagent({ rolloutId: "other" }) })
    expect(placed(other, [helper], { asking: true, open: true }).own.subagent).toBeDefined()
    // Waiting, its call shows folded too, so the step has none.
    const waiting = step({ status: "waiting", subagent: subagent({ status: "waiting" }) })
    const folded = placed(waiting, [helper], { asking: true, open: false })
    expect(folded.own.subagent).toBeUndefined()
    expect(folded.calls[0]!.step.subagent!.status).toBe("waiting")
  })

  it("offers no answer to what can no longer take one", () => {
    const own = call("dsjs_a", { outcome: null, step: step({ id: "dsjs_a", status: "waiting", approval }) })
    const [shown] = placed(step({ status: "running" }), [own], { asking: false, open: true }).calls
    expect([shown!.step.approval, shown!.step.status]).toEqual([undefined, "running"])
  })
})

describe("the rows", () => {
  it("folded: facts and the start of the result, with nothing more read", () => {
    reads.list = AsyncResult.success([script({ counts: { ...NONE, total: 2, completed: 1, failed: 1 } })])
    const html = row(step())
    expect(html).toContain('data-script="s1"')
    expect(html).toContain("2 calls · 1 failed · 2 s")
    expect(html).toContain("Two harbors")
    expect(html).toContain('aria-expanded="false"')
    expect(reads.asked).toEqual([])
  })

  it("asking: the call and the code it comes from show while the script is folded", () => {
    const asked = call("dsjs_a", {
      outcome: null,
      step: step({ id: "dsjs_a", tool: "create_card", label: "Create a card", status: "waiting", approval })
    })
    reads.list = AsyncResult.success([
      script({ status: "running", ms: null, counts: { ...NONE, total: 2, completed: 1, open: 1, waiting: 1 } })
    ])
    reads.detail = AsyncResult.success(detail([call("dsjs_done"), asked], { status: "running", result: null }))
    const seen: Array<string | undefined> = []
    const remove = stepActions.register({
      id: "test.answers",
      order: 1,
      component: ({ step }) => {
        if (step.approval) seen.push(step.id)
        return null
      }
    })
    const html = row(step({ status: "waiting", approval }))
    remove()
    expect(reads.asked).toEqual(["v1 s1"])
    expect(html).toContain('data-script-asking="s1"')
    expect(html).toContain("await tools.create_card({})")
    expect(html).toContain("Create a card")
    expect(html).not.toContain("dsjs_done")
    // Answered in one place.
    expect(seen).toEqual(["dsjs_a"])
  })

  it("without a recorded script, or when it can't be read, the step stays as any other", () => {
    reads.list = AsyncResult.success([])
    expect(row(step())).not.toContain("data-script")
    reads.list = AsyncResult.failure(Cause.fail("offline"))
    const html = row(step())
    expect(html).toContain("Run code")
    expect(html).toContain("The script couldn’t be read.")
    // A read that fails once while the script runs keeps what was shown.
    reads.list = AsyncResult.failure(Cause.fail("offline"), {
      previousSuccess: Option.some(AsyncResult.success([script()]))
    })
    const kept = row(step())
    expect(kept).toContain("2 calls · 2 s")
    expect(kept).not.toContain("couldn’t be read")
  })

  it("opened: the code, its calls in order with how each ended, then the result", () => {
    const calls = [
      call("first", { ms: 14_000, loads: ["maps"] }),
      call("second", {
        outcome: "unknown",
        step: step({ id: "second", tool: "bash", label: "Run a command", status: "error" }),
        error: { code: "unknown", message: "It was still running." } as never,
        media: [{ id: "gone.png", available: false }]
      }),
      call("third", { clipped: true, data: '{"rows":1}' })
    ]
    const props = { ...common, step: step(), script: detail(calls) }
    const html = [ScriptCode, ScriptCalls, ScriptResultSection]
      .map((part) => renderToStaticMarkup(createElement(part, props)))
      .join("")
    const at = ["await tools.create_card", "first", "Run a command", "third", "Two harbors"].map((text) =>
      html.indexOf(text)
    )
    expect(at.every((n) => n >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    for (const text of [
      "14 s · Loaded maps",
      "May have happened",
      "It was still running.",
      "1 image is no longer kept",
      "Show all of it"
    ])
      expect(html).toContain(text)
  })

  it("a part registered later has a place of its own", () => {
    const remove = scriptSections.register({ id: "test.log", order: 35, component: () => null })
    expect(scriptSections.get("test.log")?.order).toBe(35)
    remove()
    expect(scriptSections.get("test.log")).toBeUndefined()
  })
})
