// Automatic provider-native ephemeral tail routing (Anthropic Claude 4.8/5.x `clear_at`),
// default-preset RP thinking preservation with lorebooks, OOC direction, tail notes, and
// `<working_context>` pins, plus legacy `builtin:append-only-rp` lookup compatibility.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  DEFAULT_PRESET_REF,
  getBuiltinPreset,
  listBuiltinPresets
} from "@dreamspan/shared/builtins/presets.ts"
import { LOREBOOK_SCHEMA_VERSION, newLorebookEntry, type LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import { NOTE_SCHEMA_VERSION, type NoteDoc } from "@dreamspan/shared/docs/note.ts"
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

describe("Automatic ephemeral tail routing & RP thinking preservation", () => {
  it("hides legacy builtin:append-only-rp from the preset catalog while resolving legacy refs to builtin:default", () => {
    assert.isFalse(listBuiltinPresets().some((p) => p.ref === "builtin:append-only-rp"))
    const legacy = getBuiltinPreset("builtin:append-only-rp")
    const def = getBuiltinPreset(DEFAULT_PRESET_REF)
    assert.isDefined(legacy)
    assert.strictEqual(legacy!.ref, def!.ref)
  })

  it.live(
    "routes lorebooks (loreBelowHistory), tail notes, and one-turn OOC direction via Anthropic clear_at while preserving signed thinking across turns",
    () =>
      Effect.gen(function* () {
        let turn = 0
        const bodies: Array<AnthropicBody> = []
        const fake = enforcingAnthropic({
          reply: (body) => {
            bodies.push(structuredClone(body))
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

        // Create a keyword-triggered lorebook ("lantern") — default `loreBelowHistory` places it in the tail!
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

        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: {},
          content: "Hello Mira."
        })
        const chatId = first.chat.id
        const branch1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const leaf1 = branch1.entries.at(-1)!

        // Enable Preserve thinking = All + attach Harbor Lore + attach a tail note (using the DEFAULT preset!)
        yield* api.ChangeThinkingSettings({
          chatId,
          change: { continuity: "per_turn", mode: "all" }
        })
        yield* api.ChangeCast({
          chatId,
          slotId: leaf1.slotId,
          change: { _tag: "Lorebook", ref: createdBook.ref.id, active: true }
        })
        const tailNoteDoc: NoteDoc = {
          schema_version: NOTE_SCHEMA_VERSION,
          owner: { chat: chatId },
          title: "Scene HUD",
          content: "Weather: thick harbor fog.",
          placement: { mode: "tail", role: "system" },
          exportable: true
        }
        const tailNote = yield* writer.CreateEntity({
          userId: user.id,
          kind: "note",
          label: "Scene HUD",
          subtitle: "",
          schemaVersion: NOTE_SCHEMA_VERSION,
          origin: "user",
          sourcePath: null,
          doc: tailNoteDoc
        })
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId,
          slotId: leaf1.slotId,
          versionId: leaf1.version.id,
          scope: null,
          data: { key: "note.activate", value: { note: tailNote.ref.entityId } }
        })

        // Turn 2: mention "lantern" AND pass a one-turn OOC direction -> both ride in `{ role: "system", clear_at: "next_user_message" }`!
        const m2 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: leaf1.slotId,
            branch: false,
            content: "Tell me about the lantern."
          })
        )
        const r2 = yield* posted(
          api.Generate({
            chatId,
            parentSlotId: m2.entry.slotId,
            branch: false,
            direction: "Keep tension atmospheric."
          })
        )
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        // Verify Turn 2 emitted a `clear_at: "next_user_message"` system message carrying lore, tail note, and direction
        // AND placed an explicit `cache_control` breakpoint on the preceding `user` turn.
        const req2 = bodies[1]!
        const lastMsg2 = req2.messages.at(-1)!
        const prevMsg2 = req2.messages.at(-2)!
        assert.strictEqual(lastMsg2.role, "system")
        assert.strictEqual(lastMsg2.clear_at, "next_user_message")
        assert.strictEqual(prevMsg2.role, "user")
        assert.isTrue(
          Array.isArray(prevMsg2.content) && prevMsg2.content.some((b) => b.cache_control !== undefined),
          "preceding user message carries explicit cache_control breakpoint before clear_at tail"
        )
        const tail2Text = JSON.stringify(lastMsg2.content)
        assert.include(tail2Text, "brass lantern burns blue")
        assert.include(tail2Text, "Weather: thick harbor fog.")
        assert.include(tail2Text, "Keep tension atmospheric.")

        // Verify ephemeral_tail reminder was persisted on Turn 2's reply slot/version
        const remindersAfter2 = yield* api.ListTurnReminders({ chatId, leafSlotId: r2.entry.slotId })
        assert.isTrue(
          remindersAfter2.some((r) => r.kind === "ephemeral_tail" && r.content.includes("Keep tension atmospheric.")),
          "ephemeral_tail persisted on reply version for prefix replay"
        )

        // Turn 3: NO direction, NO "lantern" -> Turn 2's clear_at tail replays verbatim before Turn 2's reply,
        // preserving Turn 2's signed thinking with ZERO prefix drops on enforcingAnthropic!
        const m3 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: r2.entry.slotId,
            branch: false,
            content: "Walk toward the dock."
          })
        )
        const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

        assert.isAbove(bodies.length, 2)
        const req3 = bodies[2]!
        assert.deepStrictEqual(
          unmark(req3.messages.slice(0, req2.messages.length)),
          unmark(req2.messages),
          "Turn 3 replays Turn 2's exact prefix (including its clear_at system message) byte-for-byte"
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

  it.live("keeps <working_context> pins available even when thinking preservation is on", () =>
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
      yield* api.ChangeThinkingSettings({ chatId, change: { mode: "all", continuity: "persistent" } })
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
      const assembled = yield* reader.AssembleContext({
        userId: user.id,
        chatId,
        slotId: leaf.slotId,
        versionId: leaf.version.id,
        now: Date.now(),
        timeZone: "UTC",
        frozen: {}
      })
      assert.include(assembled.generation, "Dock 4 is north of the beacon.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
