// The history browser's reads (ARCHITECTURE.md, "Agent history"): what each workflow agent received and
// did, per turn and per attempt, from the runs' own records; paging; and other branches' work kept out.
import { assert, describe, it } from "@effect/vitest"
import type { HistoryPage, HistoryTurn } from "@dreamspan/shared/agentHistoryApi.ts"
import { DEFAULT_PRESET_REF, getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { builtinModelSlot, builtinPresetSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { Writer } from "../src/db/Database.ts"
import { client, outcome, posted, serverLayer, testConfig } from "./support/config.ts"
import { enforcingAnthropic } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { startMockProvider } from "./support/mockProvider.ts"

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string; readonly name: string }): WorkflowStage => ({
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "agent",
  presetSlot: "agent",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  ...overrides
})

const doc: WorkflowDoc = {
  schema_version: WORKFLOW_SCHEMA_VERSION,
  slots: {
    models: [builtinModelSlot("main"), builtinModelSlot("agent")],
    presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
    tools: []
  },
  stages: [
    stage({
      id: "research",
      name: "Research",
      continuity: "persistent",
      thinkingPreservation: "all",
      builtinTools: ["roll_dice"],
      instructions: "RESEARCH_STAGE",
      handoffs: [{ to: "reply", mode: "required" }]
    }),
    stage({
      id: "reply",
      name: "Writer",
      kind: "reply",
      after: ["research"],
      modelSlot: "main",
      presetSlot: "main"
    }),
    stage({
      id: "ledger",
      name: "Ledger",
      after: ["reply"],
      blocking: false,
      builtinTools: ["roll_dice"],
      instructions: "LEDGER_STAGE"
    })
  ]
}

const kinds = (turn: HistoryTurn) => turn.events.map((e) => e.kind)
const event = (turn: HistoryTurn, kind: string) => turn.events.find((e) => e.kind === kind)!

describe("agent history", () => {
  it.live(
    "reads each agent's own work, attempts and handoffs",
    () =>
      Effect.gen(function* () {
        const long = "The ledger page is long. ".repeat(60)
        let writes = 0
        const fake = enforcingAnthropic({
          reply: (body) => {
            const text = JSON.stringify(body)
            const last = JSON.stringify(body.messages.at(-1))
            if (text.includes("RESEARCH_STAGE"))
              return last.includes("tool_result")
                ? { thinking: "Research closes.", call: { name: "finish_stage", input: { brief: "RESEARCH_BRIEF" } } }
                : {
                    thinking: "Research opens.",
                    call: { name: "roll_dice", input: { expression: "1d20", reason: "Look" } }
                  }
            if (text.includes("LEDGER_STAGE")) return { thinking: "Ledger thinks.", text: long }
            writes++
            return { thinking: `Writer thinks ${writes}.`, text: `Mira answers ${writes}.` }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()
        const workflow = yield* api.CreateWorkflow({ label: "Three agents", doc })
        const preset = yield* writer.CreateEntity({
          userId: user.id,
          kind: "preset",
          label: "Agents",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: getBuiltinPreset(DEFAULT_PRESET_REF)!.doc
        })
        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: { tools: true },
          content: "Look at the door.",
          before: (chat) =>
            Effect.gen(function* () {
              const connection = (yield* api.ListConnections())[0]!.id
              const model = (yield* api.ListModels({ connectionId: connection, includeHidden: false }))[0]!.id
              yield* api.SetSlotModelBinding({
                scopeKey: slotScopeKey(workflow.id, "builtin", "model", "agent"),
                picks: [formatModelSlotPick({ connection, model })]
              })
              yield* api.SetSlotPresetBinding({
                scopeKey: slotScopeKey(workflow.id, "builtin", "preset", "agent"),
                binding: { ref: preset.ref.id }
              })
              yield* api.ChangeCast({
                chatId: chat.id,
                forkId: chat.currentForkId,
                slotId: chat.activeLeafSlotId,
                change: { _tag: "Workflow", ref: workflow.id }
              })
            })
        })
        const chatId = first.chat.id
        const ledgerDone = (count: number) =>
          eventually(() => first.events.filter((e) => e._tag === "Sidecar" && e.status === "done").length >= count)
        yield* ledgerDone(1)
        const read = (stageId: string) => api.ReadAgentHistory({ chatId, stageId, range: { _tag: "Bottom" } })

        const agents = yield* api.ListHistoryAgents({ chatId })
        assert.deepStrictEqual(
          agents.map((a) => [a.stageId, a.name, a.position, a.continuity, a.persistentFrom !== null, a.last !== null]),
          [
            ["research", "Research", "upstream", "persistent", true, true],
            ["", "Writer", "reply", "per_turn", false, true],
            ["ledger", "Ledger", "background", "per_turn", false, true]
          ]
        )

        const research = (yield* read("research")).turns.at(-1)!
        // A persistent agent's cue for the turn is saved, and replayed, with its other inputs.
        assert.deepStrictEqual(kinds(research), ["cue", "thinking", "tool", "thinking", "tool", "handoff_out", "story"])
        assert.strictEqual(research.run?.status, "finished")
        assert.strictEqual(research.run?.continuity, "persistent")
        assert.isTrue(research.run?.hasRequest)
        assert.include(event(research, "handoff_out"), {
          text: "RESEARCH_BRIEF",
          title: "Brief to Writer",
          stageId: ""
        })

        const reply = (yield* read("")).turns.at(-1)!
        assert.deepStrictEqual(kinds(reply), ["handoff_in", "thinking", "story"])
        assert.include(event(reply, "handoff_in"), { stageId: "research" })
        assert.include(event(reply, "handoff_in").text, "RESEARCH_BRIEF")
        assert.strictEqual(event(reply, "thinking").text, "Writer thinks 1.")
        assert.strictEqual(reply.run?.requestStageId, "reply")
        assert.isNull(reply.run?.continuity, "nothing recorded it")

        const ledger = (yield* read("ledger")).turns.at(-1)!
        assert.strictEqual(kinds(ledger)[0], "story", "it ran after the reply it reads")
        assert.notInclude(JSON.stringify(ledger), "Research opens.")
        assert.strictEqual(ledger.attempts.length, 1)

        // An unknown agent has turns, and no run in any of them.
        assert.isTrue((yield* read("nobody")).turns.every((t) => t.run === null && t.attempts.length === 0))

        // A stage id that used to name a non-reply agent cannot claim the current writer.
        assert.isTrue((yield* read("reply")).turns.every((t) => t.run === null && t.attempts.length === 0))

        // Long text comes whole when its event is opened; arguments only then.
        const at = { chatId, slotId: ledger.slotId, versionId: ledger.versionId }
        const wrote = ledger.events.find((e) => e.kind === "text")!
        assert.isTrue(wrote.truncated)
        assert.strictEqual(
          (yield* api.ReadAgentHistoryEvent({ ...at, stageId: "ledger", eventId: wrote.id })).text.trim(),
          long.trim()
        )
        const roll = research.events.find((e) => e.kind === "tool")!
        assert.include(
          (yield* api.ReadAgentHistoryEvent({ ...at, stageId: "research", eventId: roll.id })).args,
          "1d20"
        )

        // A rerun of the background agent is another attempt; the first can still be read.
        yield* api.RunSidecar({ versionId: ledger.versionId, stageId: "ledger" })
        yield* ledgerDone(2)
        const again = (yield* read("ledger")).turns.at(-1)!
        assert.deepStrictEqual(
          again.attempts.map((a) => a.selected),
          [false, true]
        )
        assert.strictEqual(again.run?.rolloutId, again.attempts[1]!.rolloutId)
        const earlier = yield* api.ReadAgentHistoryTurn({
          ...at,
          stageId: "ledger",
          rolloutId: again.attempts[0]!.rolloutId
        })
        assert.strictEqual(earlier.run?.rolloutId, again.attempts[0]!.rolloutId)
        assert.isFalse(earlier.run?.hasRequest, "the inspector shows the latest run's request")

        yield* writer.RecordStageRollout({
          ...at,
          userId: user.id,
          stageId: "ledger",
          rolloutId: again.run!.rolloutId
        })
        assert.strictEqual((yield* read("ledger")).turns.at(-1)!.run?.continuity, "persistent")
        const past = yield* api.ReadAgentHistoryTurn({ ...at, stageId: "ledger", rolloutId: earlier.run!.rolloutId })
        assert.isNull(past.run?.continuity)

        // Hidden thinking disappears from the list and direct event reads. Tool ids stay unchanged.
        yield* api.SetThinkingHidden({ versionId: reply.versionId, part: "reasoning", hidden: true })
        for (const [stageId, original] of [["", reply], ["research", research]] as const) {
          const hidden = (yield* read(stageId)).turns.at(-1)!
          assert.isTrue(hidden.reasoningHidden)
          assert.notInclude(kinds(hidden), "thinking")
          const eventId = event(original, "thinking").id
          assert.strictEqual(yield* outcome(api.ReadAgentHistoryEvent({ ...at, stageId, eventId })), "NotFound")
        }
        assert.strictEqual(event((yield* read("research")).turns.at(-1)!, "tool").id, roll.id)
        yield* api.SetThinkingHidden({ versionId: reply.versionId, part: "reasoning", hidden: false })

        // A swipe adds an attempt to every agent that ran again, and the shown one is read.
        const swiped = yield* api.Regenerate({
          slotId: reply.slotId,
          expectedRowVersion: yield* rowVersion(api, chatId)
        })
        yield* eventually(() => finished(first.events, swiped.version.id) !== undefined)
        yield* ledgerDone(3)
        const second = (yield* read("")).turns.at(-1)!
        assert.strictEqual(second.versionId, swiped.version.id)
        assert.deepStrictEqual(
          second.attempts.map((a) => [a.swipe, a.selected]),
          [
            [1, false],
            [2, true]
          ]
        )
        const old = yield* api.ReadAgentHistoryTurn({ ...at, stageId: "" })
        assert.strictEqual(event(old, "story").text, "Mira answers 1.")

        // Nothing carries a provider's signature.
        const everything = JSON.stringify([yield* read("research"), yield* read(""), yield* read("ledger"), old])
        assert.notMatch(everything, /signature|encrypted/i)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig()))),
    60_000
  )

  it.live("resolves unselected swipes through their fork replacements", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const chat = yield* api.CreateChat({ title: "Two paths" })
      const chatId = chat.id
      const { entry } = yield* posted(
        api.SendMessage({ chatId, parentSlotId: null, branch: false, content: "Original" })
      )
      const slotId = entry.slotId
      const forkId = (yield* api.CreateFork({ chatId, fromForkId: chat.currentForkId, atSlotId: slotId })).fork.id
      const copy = yield* api.AmendVersion({
        versionId: entry.version.id,
        forkId,
        expectedRowVersion: entry.version.rowVersion,
        content: "Branch copy"
      })
      assert.notStrictEqual(copy.id, entry.version.id)
      const window = yield* api.ReadPath({ chatId, forkId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 1 })
      yield* api.WriteVersion({ slotId, forkId, content: "Selected", expectedRowVersion: window.entries[0]!.rowVersion })
      const at = { chatId, forkId, slotId, stageId: "" }
      const old = yield* api.ReadAgentHistoryTurn({ ...at, versionId: copy.id })
      assert.strictEqual(event(old, "story").text, "Branch copy")
      assert.strictEqual(yield* outcome(api.ReadAgentHistoryTurn({ ...at, versionId: entry.version.id })), "NotFound")
      assert.strictEqual(
        yield* outcome(api.ReadAgentHistoryEvent({ ...at, versionId: entry.version.id, eventId: "story" })),
        "NotFound"
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("pages a long branch without repeating or losing turns", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const chat = yield* api.CreateChat({ title: "Long" })
      const writer = yield* Writer
      const user = yield* api.Whoami()
      const inputs: Array<{ slotId: HistoryTurn["slotId"]; versionId: HistoryTurn["versionId"]; amendCount: number }> = []
      let parent = null as HistoryTurn["slotId"] | null
      const slots: Array<HistoryTurn["slotId"]> = []
      for (let i = 0; i < 40; i++) {
        const sent = yield* posted(
          api.SendMessage({ chatId: chat.id, parentSlotId: parent, branch: false, content: `Message ${i}` })
        )
        parent = sent.entry.slotId
        slots.push(parent)
        inputs.push({ slotId: parent, versionId: sent.entry.version.id, amendCount: 0 })
      }
      yield* writer.SaveProviderCompaction({
        userId: user.id,
        chatId: chat.id,
        scopeKey: "test",
        providerKind: "anthropic",
        firstSlotId: slots[0]!,
        lastSlotId: slots[30]!,
        slotCount: 31,
        format: "anthropic_compaction",
        contentText: "Earlier messages",
        payloadJson: "{}",
        stageId: "",
        inputs: inputs.slice(0, 31)
      })
      const read = (range: Parameters<typeof api.ReadAgentHistory>[0]["range"]) =>
        api.ReadAgentHistory({ chatId: chat.id, stageId: "", range })
      const ids = (page: HistoryPage) => page.turns.map((t) => t.slotId)

      let page = yield* read({ _tag: "Bottom" })
      assert.isNull(page.newer)
      assert.isBelow(page.turns.length, 40)
      const seen = ids(page)
      while (page.older !== null) {
        page = yield* read({ _tag: "Older", before: page.older })
        seen.unshift(...ids(page))
      }
      assert.deepStrictEqual(seen, slots)

      page = yield* read({ _tag: "Around", slot: slots[20]! })
      assert.include(ids(page), slots[20]!)
      assert.deepStrictEqual(page.older, page.turns[0]!.slotId)
      const down = ids(page)
      while (page.newer !== null) {
        page = yield* read({ _tag: "Newer", after: page.newer })
        down.push(...ids(page))
      }
      assert.deepStrictEqual(down, slots.slice(slots.indexOf(down[0]!)))

      // What's loaded is read again as it stands, up to the tip or between its own ends.
      assert.deepStrictEqual(ids(yield* read({ _tag: "Span", first: slots[30]!, last: null })), slots.slice(30))
      assert.deepStrictEqual(ids(yield* read({ _tag: "Span", first: slots[3]!, last: slots[5]! })), slots.slice(3, 6))
      assert.isTrue((yield* read({ _tag: "Bottom" })).turns.every((t) => t.run === null))
      const early = yield* read({ _tag: "Span", first: slots[3]!, last: slots[5]! })
      assert.isTrue(early.turns.every((t) => t.providerCovered && !kinds(t).includes("compaction")))
      const last = (yield* read({ _tag: "Bottom" })).turns
      assert.include(kinds(last.find((t) => t.slotId === slots[30])!), "compaction")
      assert.isFalse(last.at(-1)!.providerCovered)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

const rowVersion = (api: Effect.Success<ReturnType<typeof client>>, chatId: HistoryChat) =>
  Effect.map(
    api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 1 }),
    (window) => window.entries.at(-1)!.rowVersion
  )
type HistoryChat = Parameters<Effect.Success<ReturnType<typeof client>>["ReadPath"]>[0]["chatId"]
