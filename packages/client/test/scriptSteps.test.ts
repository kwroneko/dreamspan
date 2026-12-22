// A script in Steps (spec/JAVASCRIPT.md §7). Synthetic scripts and results only.
import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AsyncResult } from "effect/reactivity"
import { Cause, Option } from "effect"
import type { Version } from "@dreamspan/shared/chat.ts"
import {
  approval,
  call,
  detail,
  details,
  NONE,
  script,
  scratchReport,
  step,
  subagent,
  type Step,
  use
} from "./scriptFixtures.ts"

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
  callerOf,
  framePath,
  functionTree,
  listed,
  placed,
  scriptFacts,
  scriptOf,
  scriptSections,
  scriptStamp,
  tookText
} from "../src/features/chat/agent/scripts.ts"
import { ScriptFunctions, ScriptLog } from "../src/features/chat/agent/ScriptFunctions.tsx"
import { clearedText, outcomeOf, ScriptScratch } from "../src/features/chat/agent/ScriptScratch.tsx"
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
    // What is recorded beside its calls can change after its end, with the same calls.
    expect(scriptStamp(script({ noted: "0/0/1/0/" }))).not.toBe(before)
    expect(scriptStamp(script({ runLive: true }))).not.toBe(before)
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

  const section = (component: typeof ScriptLog, over: Parameters<typeof detail>[1]) =>
    renderToStaticMarkup(createElement(component, { script: detail([call("dsjs_a")], over), step: step(), ...common }))

  it("shows what it printed, and that the rest wasn't kept", () => {
    expect(section(ScriptLog, { details: details() })).toBe("")
    expect(section(ScriptLog, {})).toBe("")
    expect(section(ScriptLog, { details: details({ logs: ["one", "<two>"] }) })).toContain("one\n&lt;two&gt;")
    expect(section(ScriptLog, { details: details({ logs: ["one"], logsTruncated: true }) })).toContain(
      "Only the start was kept."
    )
    expect(section(ScriptLog, { details: details({ logsTruncated: true }) })).toContain("wasn’t kept")
  })

  it("shows each function under the one that called it, with its calls and how it ended", () => {
    // Two called at once: the second began before the first called its own.
    const functions = [
      use(0, "check", { callIds: ["dsjs_a"] }),
      use(1, "weigh", { status: "interrupted" }),
      use(2, "roll", { parent: 0, depth: 2, status: "failed", error: { code: "x", message: "No such die" } })
    ]
    expect(functionTree(functions).order.map((one) => one.name)).toEqual(["check", "roll", "weigh"])
    expect(framePath(functions, 2)).toEqual(["check", "roll"])
    expect([callerOf(functions, "dsjs_a"), callerOf(functions, "dsjs_b")]).toEqual([0, undefined])
    expect(listed(["Roll dice", "Look", "Roll dice"], 1)).toBe("Roll dice (2), 1 more")
    const html = section(ScriptFunctions, { details: details({ functions }) })
    expect(html).toMatch(/data-function="check".*Its calls: Search the library.*data-function="roll".*No such die/s)
    for (const text of ["40 ms", "Didn’t finish", "Failed"]) expect(html).toContain(text)
    const many = Array.from({ length: 300 }, (_, frame) => use(frame, "check"))
    const cut = section(ScriptFunctions, { details: details({ functions: many }) })
    expect(cut.match(/data-function-frame/g)).toHaveLength(20)
    expect(cut).toContain("Show all 300")
    expect(section(ScriptFunctions, { details: details() })).toBe("")
  })

  it("says what became of the keys it kept, and why they went, without a value", () => {
    const scratch = scratchReport({ outcome: "discarded", discarded: "cleared", truncated: true, partial: true })
    const html = section(ScriptScratch, {
      details: details({
        scratch: { ...scratch, reset: { reason: "permissions", keys: 2 } },
        scratchResets: [{ reason: "permissions", keys: 2, at: 1 }]
      })
    })
    for (const text of ["harbors", "90 B", "tides", "rows", "120 B", "Not every key is listed.", "cut off"])
      expect(html).toContain(text)
    expect(html).toContain("everything kept was cleared meanwhile")
    // The one that came while it ran is said once.
    expect(html.match(/what the agent may use was reduced/g)).toHaveLength(1)
    // Nothing is offered once the run is over.
    expect(html).not.toContain("Show what’s kept now")
    expect(section(ScriptScratch, { scratchLive: true, details: details({ scratch }) })).toContain(
      "Show what’s kept now"
    )
    // One that never touched it says nothing.
    const none = scratchReport({ outcome: "none", read: [], missing: [], changes: [] })
    expect(section(ScriptScratch, { scratchLive: true, details: details({ scratch: none }) })).toBe("")

    // A reset that came while it ran is said once, whatever the script itself came to.
    const reset = { reason: "permissions", keys: 2 } as const
    const after = (
      report: Partial<typeof scratch>,
      ...resets: ReadonlyArray<{ reason: "permissions"; keys: number }>
    ) =>
      section(ScriptScratch, {
        details: details({
          scratch: { ...scratch, reset, ...report },
          scratchResets: resets.map((one, at) => ({ ...one, at }))
        })
      })
    const failed = after({ discarded: "failed" }, reset)
    expect(failed).not.toContain("Cleared earlier")
    expect(failed.match(/what the agent may use was reduced. 2 keys were lost/g)).toHaveLength(1)
    // It was stopped because of it, so the script alone isn't to blame.
    expect(failed).toContain(
      "Its changes weren’t kept: the script didn’t finish properly, and everything kept was cleared."
    )
    const { discarded: _none, ...unchanged } = { ...none, reset }
    const idle = section(ScriptScratch, {
      details: details({ scratch: unchanged, scratchResets: [{ ...reset, at: 1 }] })
    })
    expect(idle).not.toContain("Cleared earlier")
    expect(idle).not.toContain("Its changes")
    expect(idle.match(/2 keys were lost/g)).toHaveLength(1)
    // Another reset than the one it was told of: both are said, and its failure is its own.
    const two = after({ discarded: "failed" }, { ...reset, keys: 1 })
    expect(two).toContain("Cleared earlier because what the agent may use was reduced. 2 keys were lost.")
    expect(two).toContain("Cleared because what the agent may use was reduced. 1 key was lost.")
    expect(two).toContain("Its changes weren’t kept: the script didn’t finish properly.")

    const live = { status: "completed", runLive: true } as const
    expect(outcomeOf({ outcome: "none" }, live)).toBeNull()
    expect(outcomeOf({ outcome: "committed" }, live)).toBe("Its changes were kept.")
    expect(outcomeOf({ outcome: "pending" }, live)).toBe("Its changes aren’t kept yet.")
    expect(outcomeOf({ outcome: "pending" }, { ...live, runLive: false })).toContain("wasn’t recorded")
    expect(outcomeOf({ outcome: "pending" }, { ...live, status: "running" })).toContain("once it finishes")
    expect(clearedText({ reason: "restarted", keys: null })).toBe(
      "Cleared because the server restarted. Everything kept before was lost."
    )
    expect(clearedText({ reason: "ended", keys: 0 })).toBe("Cleared because the agent finished.")
    expect(clearedText({ reason: "forked", keys: null }, "Cleared earlier")).toBe(
      "The subagent started without what the assistant kept."
    )
  })

  it("names the function a call comes from, and shows it beside a question", () => {
    const functions = [
      use(0, "outer"),
      use(1, "check", { parent: 0, depth: 2, callIds: ["dsjs_a"], status: "running" })
    ]
    const waiting = call("dsjs_a", {
      outcome: null,
      step: step({ id: "dsjs_a", tool: "create_card", status: "waiting", approval })
    })
    reads.list = AsyncResult.success([
      script({ status: "running", counts: { ...NONE, total: 1, open: 1, waiting: 1 } })
    ])
    reads.detail = AsyncResult.success(detail([waiting], { status: "running", details: details({ functions }) }))
    const html = row(step({ status: "running" }))
    expect(html).toContain("The code this comes from")
    expect(html).toContain("The function this comes from: check")
    expect(html).toContain("Called by outer › check")
  })

  it("a part registered later has a place of its own", () => {
    const remove = scriptSections.register({ id: "test.log", order: 35, component: () => null })
    expect(scriptSections.get("test.log")?.order).toBe(35)
    remove()
    expect(scriptSections.get("test.log")).toBeUndefined()
  })
})
