// Phase 2: Opt-in in-distribution Append-Only RP — built-in preset, append-on-trigger lorebooks
// with epoch dedupe, persisted group turn cues, working_context omission on append-only,
// persistent+constructed unrestricted mode, and byte-exact prefix preservation on enforcingAnthropic.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  APPEND_ONLY_RP_PRESET_REF,
  builtinAppendOnlyRpPresetDoc,
  getBuiltinPreset,
  listBuiltinPresets
} from "@dreamspan/shared/builtins/presets.ts"
import { GROUP_NUDGE } from "@dreamspan/shared/endOfRequest.ts"
import { LOREBOOK_SCHEMA_VERSION, newLorebookEntry, type LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { enforcingAnthropic, type AnthropicBody } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { startMockProvider } from "./support/mockProvider.ts"

const unmark = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(unmark)
  if (value !== null && typeof value === "object") {
    const { cache_control: _marker, ...rest } = value as Record<string, unknown>
    return Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, unmark(v)]))
  }
  return value
}

describe("Phase 2: opt-in Append-Only RP", () => {
  it("exposes builtin:append-only-rp preset without volatile tail prompts or prefill", () => {
    const preset = getBuiltinPreset(APPEND_ONLY_RP_PRESET_REF)
    assert.isDefined(preset)
    assert.strictEqual(preset!.ref, APPEND_ONLY_RP_PRESET_REF)
    assert.isTrue(listBuiltinPresets().some((p) => p.ref === APPEND_ONLY_RP_PRESET_REF))
    const nudgePrompt = preset!.doc.prompts.find((p) => p.identifier === GROUP_NUDGE)
    assert.strictEqual(nudgePrompt?.content, "[Next speaker: {{speaker}}]")
    assert.strictEqual(preset!.doc.prefill.assistant, "")
    assert.isFalse(preset!.doc.prompts.some((p) => p.identifier === "jailbreak"))
    assert.isFalse(preset!.doc.prompts.some((p) => p.identifier === "newestMessage"))
  })

  it.live(
    "appends triggered lorebooks inline once per epoch and preserves signed thinking across turns on claude-opus-5-5",
    () =>
      Effect.gen(function* () {
        let turn = 0
        const bodies: Array<AnthropicBody> = []
        const fake = enforcingAnthropic({
          reply: (body) => {
            bodies.push(body)
            turn++
            return {
              thinking: `RP thought ${turn}.`,
              text: `Mira replies on turn ${turn}.`
            }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()

        // Create a lorebook with a keyword-triggered entry ("lantern")
        const bookDoc: LorebookDoc = {
          schema_version: LOREBOOK_SCHEMA_VERSION,
          name: "Harbor Lore",
          description: "",
          scan_depth: null,
          token_budget: null,
          recursive_scanning: null,
          extensions: {},
          entries: [
            {
              ...newLorebookEntry(1),
              comment: "Keeper's Lantern",
              keys: ["lantern"],
              content: "The brass lantern burns blue whenever mist rolls in.",
              position: "before_char"
            }
          ]
        }
        const createdBook = yield* writer.CreateEntity({
          userId: user.id,
          kind: "lorebook",
          label: "Harbor Lore",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: bookDoc
        })
        const createdPreset = yield* writer.CreateEntity({
          userId: user.id,
          kind: "preset",
          label: "Append-Only RP",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: builtinAppendOnlyRpPresetDoc
        })

        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: {},
          content: "Hello Mira."
        })
        const chatId = first.chat.id
        const branch1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const leaf1 = branch1.entries.at(-1)!
        // Switch chat into Append-Only RP + Thinking = All + attach Harbor Lore + Append-Only preset
        yield* api.ChangeThinkingSettings({
          chatId,
          change: { contextMode: "append_only", continuity: "per_turn", mode: "all" }
        })
        yield* api.ChangeCast({
          chatId,
          slotId: leaf1.slotId,
          change: { _tag: "Lorebook", ref: createdBook.ref.id, active: true }
        })
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "preset.binding", value: { ref: createdPreset.ref.id } }
        })

        // Turn 2: mention "lantern" -> triggers lore inline on Turn 2 user message (NOT Turn 0!)
        const m2 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: leaf1.slotId,
            branch: false,
            content: "Tell me about the lantern."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        // Verify lore reminder was persisted in turn_reminders on m2
        const remindersAfter2 = yield* api.ListTurnReminders({ chatId, leafSlotId: r2.entry.slotId })
        assert.isTrue(
          remindersAfter2.some((r) => r.kind === "lore" && r.content.includes("brass lantern burns blue")),
          "lore entry persisted in turn_reminders"
        )

        // Turn 3: mention "lantern" again -> lore must NOT re-trigger, and Turn 2's signed thinking MUST be sent!
        const m3 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: r2.entry.slotId,
            branch: false,
            content: "Does the lantern flicker?"
          })
        )
        const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

        // Lore entry was persisted ONCE (not duplicated on m3)
        const remindersAfter3 = yield* api.ListTurnReminders({ chatId, leafSlotId: r3.entry.slotId })
        const loreCount = remindersAfter3.filter((r) => r.kind === "lore").length
        assert.strictEqual(loreCount, 1, "lore entry does not re-trigger within the same epoch")

        // Enforcing Anthropic accepted Turn 3 with Turn 2's signed thinking intact and zero drops!
        assert.isAbove(bodies.length, 2)
        const req2 = bodies[1]!
        const req3 = bodies[2]!
        assert.deepStrictEqual(
          unmark(req3.messages.slice(0, req2.messages.length)),
          unmark(req2.messages),
          "Turn 3 replays Turn 2's prefix byte-for-byte"
        )
        const req3Thinking = req3.messages.flatMap((m) =>
          m.role === "assistant" && Array.isArray(m.content)
            ? (m.content as Array<{ type: string; thinking?: string }>).flatMap((b) =>
                b.type === "thinking" ? [b.thinking ?? ""] : []
              )
            : []
        )
        assert.include(req3Thinking, "RP thought 2.", "Turn 2 signed thinking survived into Turn 3")
        assert.isTrue(
          fake.verdicts.every((v) => v.verdict.ok && !(v.verdict.dropped?.length ?? 0)),
          JSON.stringify(fake.verdicts.map((v) => v.verdict))
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("omits <working_context> pins on append_only stages while keeping them on constructed stages", () =>
    Effect.gen(function* () {
      const fake = enforcingAnthropic({
        reply: () => ({ thinking: "Think.", text: "Reply." })
      })
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() => startMockProvider(fake.handler)),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const reader = yield* Reader
      const writer = yield* Writer
      const user = yield* api.Whoami()
      const first = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: "claude-opus-5-5",
        model: {}
      })
      const chatId = first.chat.id
      const branch = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const leaf = branch.entries.at(-1)!
      // Add a working pin
      yield* writer.AddStateEvent({
        userId: user.id,
        chatId,
        slotId: null,
        versionId: null,
        scope: null,
        data: {
          key: "agent.working_pin",
          value: {
            id: "pin-1",
            title: "Harbor Map",
            content: "Dock 4 is north of the beacon.",
            pinnedAtDepth: 1
          }
        }
      })
      // In Constructed mode -> <working_context> IS injected
      const constructedCtx = yield* reader.AssembleContext({
        userId: user.id,
        chatId,
        slotId: leaf.slotId,
        versionId: leaf.version.id,
        now: Date.now(),
        timeZone: "UTC",
        frozen: {}
      })
      assert.include(constructedCtx.generation, "Dock 4 is north of the beacon.")

      // In Append-Only mode -> <working_context> is OMITTED
      yield* api.ChangeThinkingSettings({ chatId, change: { contextMode: "append_only" } })
      const appendOnlyCtx = yield* reader.AssembleContext({
        userId: user.id,
        chatId,
        slotId: leaf.slotId,
        versionId: leaf.version.id,
        now: Date.now(),
        timeZone: "UTC",
        frozen: {}
      })
      assert.notInclude(appendOnlyCtx.generation, "Dock 4 is north of the beacon.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
