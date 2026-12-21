// Whose summaries a chat shows (SummaryStage.tsx): the session's switch between the Writer's and a
// persistent agent's, the reader's place across it, and what is kept per agent. Synthetic data only.
import type { ChatId, ForkId, PathEntry, SlotId } from "@dreamspan/shared/chat.ts"
import type { LcmSettingsView, LcmState, LcmSummary } from "@dreamspan/shared/lcm.ts"
import { summaryDraftField } from "@dreamspan/shared/drafts.ts"
import { AtomRegistry } from "effect/reactivity"
import { afterEach, describe, expect, it, vi } from "vitest"

// rpc.ts reads the page's location when imported.
vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
const { ChatSession } = await import("../src/features/chat/session.ts")
const { placeForStage } = await import("../src/features/chat/SummaryBar.tsx")
const { stageOfUrl } = await import("../src/features/chat/SummaryStage.tsx")
const { agentFields, compactionText, followWriter, needsApproval } =
  await import("../src/features/chat/AgentSummarySettings.tsx")
const { summaryScope } = await import("../src/features/chat/summaryScope.ts")
const { readSummarySwipes } = await import("../src/features/chat/SummarySwipes.tsx")
const { draftTarget, SummaryDraft } = await import("../src/features/chat/summaryDraft.ts")
const { instructionTarget } = await import("../src/features/chat/instructionDraft.ts")
const { fieldTabKey, instructionTabHref, instructionTabTarget, summaryTabHref, summaryTabTarget } =
  await import("../src/features/editor/fieldTab.ts")

const summary = (id: string, from: number, to: number) =>
  ({ id, from, to, firstSlotId: `s${from}`, lastSlotId: `s${to}` }) as unknown as LcmSummary
const layer = (...layer: Array<LcmSummary>) =>
  ({ enabled: true, leafSlotId: "s9", layer, jobs: [], failed: [] }) as unknown as LcmState

type Input = { readonly stageId?: string; readonly forkId: ForkId | null }
type Answer = { readonly ok: boolean; readonly value?: unknown; readonly error?: { readonly message: string } }

/** A session on a loaded branch whose requests wait until the test answers them. */
const opened = () => {
  const s = new ChatSession("chat-1" as ChatId, null, AtomRegistry.make(), "user")
  const asked: Array<{ tag: string; input: Input; answer: (value: Answer) => Promise<void> }> = []
  const internals = s as unknown as {
    view: object
    call: (request: (client: (tag: string, input: Input) => unknown) => unknown) => Promise<Answer>
  }
  internals.view = { ...s.snapshot(), forkId: "f1", leafSlotId: "s9", loading: false }
  internals.call = (request) =>
    new Promise((resolve) => {
      request((tag, input) =>
        asked.push({
          tag,
          input,
          answer: async (value) => {
            resolve(value)
            await new Promise((done) => setTimeout(done, 0))
          }
        })
      )
    })
  const ask = (stageId: string | undefined) => {
    const at = asked.findIndex((a) => a.tag === "GetLcmState" && a.input.stageId === stageId)
    return asked.splice(at, 1)[0]!
  }
  return { s, asked, ask }
}
const ok = (value: unknown): Answer => ({ ok: true, value })

describe("the session's summaries", () => {
  it("cancels a delayed swipe list even when the reader switches back before it arrives", async () => {
    const { s, asked } = opened()
    const id = summary("shared", 1, 2).id
    const read = readSummarySwipes(s, id, s.lcmTarget(), summaryScope(s, id))
    const request = asked[0]!
    expect(request.tag).toBe("ListSummarySwipes")
    expect(request.input).toMatchObject({ forkId: "f1", summaryId: id })
    s.setLcmStage("research")
    s.setLcmStage("")
    await request.answer(ok([{ selected: true }, { selected: false }]))
    expect(await read).toBeNull()
  })

  it("remembers a timeline row separately across branches, workflows and agents", () => {
    const { s } = opened()
    const scope = (forkId: string, ref: string, lcmShown: string) => {
      Object.assign(s.snapshot(), { forkId, cast: { workflowBinding: { ref } }, lcmShown })
      return summaryScope(s, "shared")
    }
    const original = scope("f1", "a", "research")
    expect(scope("f2", "a", "research")).not.toBe(original)
    expect(scope("f1", "b", "research")).not.toBe(original)
    expect(scope("f1", "a", "critic")).not.toBe(original)
    expect(scope("f1", "a", "research")).toBe(original)
  })

  it("shows an agent's in one step, once they are read", async () => {
    const { s, ask } = opened()
    const main = layer(summary("main", 1, 4))
    const own = layer(summary("own", 1, 6))
    void s.rereadLcm()
    await ask(undefined).answer(ok(main))
    expect(s.snapshot()).toMatchObject({ lcmStage: "", lcmShown: "", lcm: main, mainLcm: main })

    s.setLcmStage("lore")
    // The Writer's stay until then, under the Writer's name, and requests are still about them.
    expect(s.snapshot()).toMatchObject({ lcmStage: "lore", lcmShown: "", lcm: main })
    expect(s.lcmTarget()).toEqual({ forkId: "f1" })
    await ask("lore").answer(ok(own))
    expect(s.snapshot()).toMatchObject({ lcmShown: "lore", lcm: own, mainLcm: main })
    expect(s.lcmTarget()).toEqual({ forkId: "f1", stageId: "lore" })

    // A newer read of the Writer's changes only the Writer's.
    const later = layer(summary("main", 1, 4), summary("main-2", 5, 8))
    await ask(undefined).answer(ok(later))
    expect(s.snapshot()).toMatchObject({ lcm: own, mainLcm: later })
  })

  it("drops an agent's late answer after another choice", async () => {
    const { s, ask } = opened()
    s.setLcmStage("lore")
    s.setLcmStage("art")
    await ask("lore").answer(ok(layer(summary("lore", 1, 2))))
    expect(s.snapshot()).toMatchObject({ lcmStage: "art", lcmShown: "", lcm: null })
    const art = layer(summary("art", 1, 3))
    await ask("art").answer(ok(art))
    expect(s.snapshot()).toMatchObject({ lcmShown: "art", lcm: art })
    s.setLcmStage("")
    expect(s.snapshot()).toMatchObject({ lcmStage: "", lcmShown: "art" })
  })

  it("says why an agent's first read failed, never showing the Writer's as its own", async () => {
    const { s, ask } = opened()
    const main = layer(summary("main", 1, 4))
    void s.rereadLcm()
    await ask(undefined).answer(ok(main))
    s.setLcmStage("lore")
    await ask("lore").answer({ ok: false, error: { message: "Gone" } })
    expect(s.snapshot()).toMatchObject({ lcmShown: "lore", lcm: null, lcmError: { message: "Gone" }, mainLcm: main })
    s.setLcmStage("")
    // The Writer's come back even when reading them again fails.
    await ask(undefined).answer({ ok: false, error: { message: "Offline" } })
    await ask(undefined).answer({ ok: false, error: { message: "Offline" } })
    expect(s.snapshot()).toMatchObject({ lcmShown: "", lcm: main, lcmError: null })
  })

  it("lets the list place the reader before the new summaries show", async () => {
    const { s, ask } = opened()
    const own = layer(summary("own", 1, 6))
    const seen: Array<unknown> = []
    const off = s.onLcmTransition((next, show) => {
      seen.push(next, s.snapshot().lcmShown)
      show()
      seen.push(s.snapshot().lcmShown)
    })
    s.setLcmStage("lore")
    await ask("lore").answer(ok(own))
    expect(seen).toEqual([own, "", "lore"])
    off()
  })
})

describe("the reader's place across agents", () => {
  const item = (top: number, dataset: Record<string, string>) => ({
    dataset,
    parentElement: null,
    getBoundingClientRect: () => ({ top, bottom: top + 200, height: 200 })
  })
  const list = (...items: Array<ReturnType<typeof item>>) =>
    ({
      getBoundingClientRect: () => ({ top: 100, bottom: 700, height: 600 }),
      querySelectorAll: () => items
    }) as unknown as HTMLElement
  const entries = [5, 6, 7].map((n) => ({ slotId: `s${n}`, depth: n - 1, position: n - 1 }) as unknown as PathEntry)
  const lcm = layer(summary("main", 1, 4))

  it("goes from a summary to the one over the same messages, where it was", () => {
    const next = layer(summary("own", 1, 6))
    expect(
      placeForStage(list(item(130, { timelineSummary: "main" })), null, { entries, lcm, next, key: "k" })
    ).toMatchObject({ reading: { slot: "s6", summary: "own", offset: 30 }, open: false })
  })
  it("goes from a message to the summary that stands in for it, or keeps the message", () => {
    const at = list(item(150, { slot: "s5" }))
    expect(
      placeForStage(at, null, { entries, lcm, next: layer(summary("own", 1, 6)), key: "k" })?.reading
    ).toMatchObject({ summary: "own", offset: 50 })
    const kept = placeForStage(at, null, { entries, lcm, next: null, key: "k" })
    expect(kept).toEqual({ reading: { key: "k", slot: "s5", offset: 50 }, flash: null, open: false })
  })
  it("opens the window at the messages of a summary the agent has none for", () => {
    const kept = placeForStage(list(item(130, { timelineSummary: "main" })), null, {
      entries,
      lcm,
      next: { ...layer(summary("own", 1, 6)), enabled: false },
      key: "k"
    })
    expect(kept).toMatchObject({ reading: { slot: "s1", offset: 30 }, open: true })
  })
})

describe("an agent's settings", () => {
  const view = {
    resolved: { recentMax: 9000, layerMax: 4000, from: { recentMax: "chat", layerMax: "chat", when: "builtin" } }
  } as unknown as LcmSettingsView
  it("marks only its own fields as its own, wherever the Writer has the others from", () => {
    const stage = { customized: ["recentMax"] } as unknown as NonNullable<LcmSettingsView["stage"]>
    expect(agentFields(view, stage).resolved.from).toEqual({
      recentMax: "chat",
      layerMax: "account",
      when: "account"
    })
  })
  it("asks before enabling through On, Follow, or the bulk reset", () => {
    for (const choice of ["on", "follow", "followAll"] as const) {
      expect(needsApproval(choice, true, false, true)).toBe(true)
      expect(needsApproval(choice, false, false, true)).toBe(choice === "on")
      expect(needsApproval(choice, true, true, true)).toBe(false)
      expect(needsApproval(choice, true, false, false)).toBe(false)
    }
  })
  it("gives every one back to follow the Writer", () => {
    expect(followWriter(["enabled", "recentMax", "summarizer"])).toEqual({
      enabled: null,
      recentMax: null,
      summarizer: null
    })
  })
  it("says how compaction runs and why", () => {
    expect(compactionText({ method: "lcm", reason: "thinking_off" })).toBe("Dreamspan LCM: Preserve thinking is off.")
  })
})

describe("what is kept per agent", () => {
  afterEach(() => vi.restoreAllMocks())
  const url = (href: string) => new URL(href, "http://tab.invalid")

  it("falls back to the Writer for an agent the workflow lacks", () => {
    const agents = [{ id: "lore", name: "Lorekeeper" }]
    expect(stageOfUrl("lore", agents)).toBe("lore")
    expect(stageOfUrl("gone", agents)).toBe("")
  })
  it("names the agent in a draft's requests, and keeps the one it was opened for", async () => {
    let lcmShown = "lore"
    const inputs: Array<unknown> = []
    const host = {
      snapshot: () => ({ forkId: "f1" as ForkId, lcmShown }),
      call: (request: (client: (tag: string, input: unknown) => void) => void) => {
        request((_tag, input) => void inputs.push(input))
        return Promise.resolve({ ok: true, value: null })
      }
    } as unknown as ConstructorParameters<typeof SummaryDraft>[0]
    const draft = new SummaryDraft(host, "user", { id: "sum", revisionId: "r1", content: "", rowVersion: 1 } as never)
    lcmShown = ""
    void draft.stateText(3)
    expect(inputs).toEqual([{ forkId: "f1", stageId: "lore", summaryId: "sum", seq: 3 }])
    expect(draftTarget(host)).toEqual({ forkId: "f1" })
  })
  it("separates same-named agents in different workflows, including the draft backup", () => {
    const base = { chatId: "chat", forkId: "fork", stageId: "research", workflow: "builtin:first" }
    const other = { ...base, workflow: "second" }
    const instruction = { ...base, leafSlotId: "leaf" }
    const text = { ...base, summaryId: "shared", label: "Summary" }
    expect(instructionTabTarget(url(instructionTabHref(instruction)))).toEqual(instruction)
    expect(summaryTabTarget(url(summaryTabHref(text)))).toEqual(text)
    expect(fieldTabKey(url(instructionTabHref(instruction)))).not.toBe(
      fieldTabKey(url(instructionTabHref({ ...instruction, ...other })))
    )
    expect(fieldTabKey(url(summaryTabHref(text)))).not.toBe(fieldTabKey(url(summaryTabHref({ ...text, ...other }))))
    expect(instructionTarget("chat", "fork", "research", base.workflow)).not.toBe(
      instructionTarget("chat", "fork", "research", other.workflow)
    )
    expect(summaryDraftField("fork", "research", base.workflow)).not.toBe(
      summaryDraftField("fork", "research", other.workflow)
    )
    expect(summaryDraftField("fork")).toBe("fork")
  })
  it("keeps text tabs and the instruction's draft apart, and the chat's as they were", () => {
    const own = { chatId: "c1", forkId: "f1", summaryId: "sum", label: "Summary", stageId: "lore" }
    const { stageId: _, ...main } = own
    expect(summaryTabTarget(url(summaryTabHref(own)))).toEqual(own)
    expect(fieldTabKey(url(summaryTabHref(own)))).not.toBe(fieldTabKey(url(summaryTabHref(main))))
    const text = { chatId: "c1", forkId: "f1", leafSlotId: "s9" as SlotId, stageId: "lore" }
    expect(instructionTabTarget(url(instructionTabHref(text)))).toEqual(text)
    expect(instructionTarget("c1", "f1")).toBe("chat:c1:fork:f1")
    expect(instructionTarget("c1", "f1", "lore")).not.toBe(instructionTarget("c1", "f1"))
  })
})
