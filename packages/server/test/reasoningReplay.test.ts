// Earlier replies' own reasoning sent back in plain chats (the preset's `reasoning_send_back`,
// owner 2026-11-23), through real generation against fake providers: off by default, signed
// blocks replayed only to the model that wrote them and on the terms its provider checks (a
// bound-thinking Claude model: what preceded them unchanged, as an unbroken run, with the
// provider's drop_block opted into; an earlier Claude model and OpenAI Responses: any history,
// so with the preset's end-of-request text too), plain reasoning only where the provider
// documents taking it, and the thinking panels' indicator (`NextContext.thinking`) always the
// request's own decision. Tool runs keep their thinking at any setting. Synthetic chats only;
// nothing reaches a real provider.
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import type { Chat, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { GROUP_NUDGE } from "@dreamspan/shared/endOfRequest.ts"
import { DEFAULT_SECTION_PAIRS } from "@dreamspan/shared/replySections.ts"
import { Effect, Stream } from "effect"
import type { ServerResponse } from "node:http"
import type { RolloutTool } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { importStPreset } from "../src/formats/preset.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import { type AnthropicBody, enforcingAnthropic } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

type Api = Effect.Success<ReturnType<typeof client>>

const mockOf = (handler: (request: Recorded, res: ServerResponse) => void | Promise<void>) =>
  Effect.acquireRelease(
    Effect.promise(() => startMockProvider(handler)),
    (m) => Effect.promise(() => m.close())
  )

/** The imported ST default, with its turn text ("When a character speaks"), the end-of-request message. */
const withTurnText = importStPreset(JSON.stringify({ frequency_penalty: 0 })).document!.prompts
/** The same, its turn text emptied. */
const noTurnText = withTurnText.map((p) => (p.identifier === GROUP_NUDGE ? { ...p, content: "" } : p))

/** The preset: the reasoning send-back as given (absent: the default), and no end-of-request text unless asked. */
const presetWith = (reasoning: number | undefined, sections = 0, endText = false) => ({
  presetFields: {
    // The turn text is the request's last message, which a later request doesn't repeat: a
    // bound block written after it never fits again. Without it the request ends on the user's.
    prompts: endText ? withTurnText : noTurnText,
    reply_sections: {
      enabled: true,
      pairs: DEFAULT_SECTION_PAIRS,
      send_back: sections,
      ...(reasoning === undefined ? {} : { reasoning_send_back: reasoning })
    }
  }
})

type Block = { readonly type: string } & Record<string, unknown>
const thinkingIn = (body: AnthropicBody) =>
  body.messages.flatMap((m) =>
    m.role === "assistant" && Array.isArray(m.content)
      ? (m.content as Array<Block>).flatMap((b) => (b.type === "thinking" ? [String(b.thinking)] : []))
      : []
  )

/** A bound-thinking model (claudeThinking.ts `claudeBoundThinking`), and an earlier one. */
const BOUND = "claude-opus-5-5"
const EARLIER = "claude-opus-5"

/**
 * Mira's n-th reply thinks "Thought n." and says "Reply n.", from an endpoint that checks what
 * the model checks: the prefix and the run for a bound model, only the signature for an earlier one.
 */
const numbered = (
  options: { readonly relaxed?: boolean; readonly reportDropped?: (body: AnthropicBody) => ReadonlyArray<string> } = {}
) => {
  let n = 0
  return enforcingAnthropic({
    chain: true,
    ...options,
    reply: () => {
      n++
      return { thinking: `Thought ${n}.`, text: `Reply ${n}.` }
    }
  })
}

const anthropic = (
  api: Api,
  url: string,
  reasoning: number | undefined,
  sections = 0,
  options: { readonly key?: string; readonly endText?: boolean } = {}
) =>
  generateReply(api, {
    connection: { kind: "anthropic", baseUrl: url, apiKey: "sk-ant-made-up-for-tests-0000" },
    modelKey: options.key ?? BOUND,
    model: {},
    ...presetWith(reasoning, sections, options.endText)
  })

/** Every request was taken as sent: nothing refused, and nothing the provider had to drop. */
const clean = (fake: ReturnType<typeof numbered>) =>
  fake.verdicts.every((v) => v.verdict.ok && !(v.verdict.dropped?.length ?? 0))

/** The user says something, and Mira replies. */
const turn = (api: Api, chat: Chat, events: ReadonlyArray<ChatEvent>, content: string) =>
  Effect.gen(function* () {
    const current = yield* api.GetChat({ chatId: chat.id })
    const user = yield* posted(
      api.SendMessage({ chatId: chat.id, parentSlotId: current.activeLeafSlotId, branch: false, content })
    )
    const reply = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: user.entry.slotId, branch: false }))
    yield* eventually(() => finished(events, reply.entry.version.id) !== undefined)
    const version = finished(events, reply.entry.version.id)!
    assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
    return { user: user.entry, version }
  })

/** What the next request will send back, as the thinking panels read it. */
const nextSends = (api: Api, chat: Chat) =>
  Effect.map(api.GetNextContext({ chatId: chat.id, leafSlotId: null }), (next) => next.thinking)

/** What the request inspector notes on a reply's context. */
const issuesOf = (api: Api, versionId: VersionId) =>
  Effect.map(api.GetRunContext({ versionId }), (run) => run.issues.map((i) => i.kind))

/** What the reply itself shows under it. */
const shownIssues = (api: Api, versionId: VersionId) =>
  Effect.gen(function* () {
    const me = yield* api.Whoami()
    const version = yield* (yield* Reader).GetVersion({ userId: me.id, versionId })
    return (version.context?.issues ?? []).map((i) => i.kind)
  })

describe("provider reasoning sent back in plain chats", () => {
  for (const setting of [undefined, 0] as const)
    it.live(`${setting === undefined ? "by default" : "at 0"}, no request carries earlier reasoning`, () =>
      Effect.gen(function* () {
        const fake = numbered()
        const mock = yield* mockOf(fake.handler)
        const api = yield* client()
        const { chat, events, version } = yield* anthropic(api, mock.url, setting)
        assert.strictEqual(version.reasoning, "Thought 1.")
        yield* turn(api, chat, events, "The tide turns.")
        yield* turn(api, chat, events, "Mira laughs.")
        assert.isTrue(clean(fake))
        for (const { body } of fake.verdicts) assert.deepStrictEqual(thinkingIn(body), [])
        assert.isUndefined(yield* nextSends(api, chat), "nothing to show as sent")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )

  it.live("the setting absent and at 0 make the same requests, byte for byte", () =>
    Effect.gen(function* () {
      const bodies: Array<Array<string>> = []
      for (const setting of [undefined, 0] as const) {
        const sent: Array<string> = []
        const fake = numbered()
        yield* Effect.scoped(
          Effect.gen(function* () {
            const mock = yield* mockOf((request, res) => {
              sent.push(JSON.stringify(request.body))
              return fake.handler(request, res)
            })
            const api = yield* client()
            const { chat, events } = yield* anthropic(api, mock.url, setting)
            yield* turn(api, chat, events, "The tide turns.")
          }).pipe(Effect.provide(serverLayer(testConfig())))
        )
        bodies.push(sent)
      }
      assert.strictEqual(bodies[0]!.length, 2)
      assert.deepStrictEqual(bodies[0], bodies[1])
    })
  )

  it.live("N=2 sends the last 2 replies' signed thinking while nothing before them changed", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 2)
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      yield* turn(api, chat, events, "Mira laughs.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1.", "Thought 2."])
      const third = yield* turn(api, chat, events, "The lamp gutters.")
      // The oldest left the last 2: only the newest two go back.
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.filter((i) => i.part === "reasoning").map((i) => [i.sent, i.reason]),
        [
          [true, "sent"],
          [true, "sent"]
        ]
      )
      yield* turn(api, chat, events, "Night falls.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 3.", "Thought 4."])
      assert.isTrue(clean(fake), JSON.stringify(fake.verdicts.map((v) => v.verdict)))
      // The thinking block goes first in the reply's message, the text after it.
      const last = fake.verdicts.at(-1)!.body
      const replay = last.messages.find(
        (m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("Thought 4.")
      )!
      assert.deepStrictEqual(
        (replay.content as Array<Block>).map((b) => b.type),
        ["thinking", "text"]
      )
      assert.notInclude(yield* issuesOf(api, third.version.id), "reasoning_left_out")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("an edited earlier message drops the thinking after it, and keeps what's before it", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 3)
      const second = yield* turn(api, chat, events, "The tide turns.")
      yield* turn(api, chat, events, "Mira laughs.")
      // The user's message before reply 2 changes: reply 1 still fits, replies 2 and 3 don't.
      yield* api.EditVersion({
        slotId: second.user.slotId,
        sourceVersionId: second.user.version.id,
        content: "The tide turns early.",
        expectedRowVersion: second.user.rowVersion
      })
      const sends = yield* nextSends(api, chat)
      const reasons = new Map(sends!.items.filter((i) => i.part === "reasoning").map((i) => [i.versionId, i]))
      assert.strictEqual(reasons.size, 3)
      assert.deepStrictEqual([...reasons.values()].map((i) => i.reason).toSorted(), ["changed", "changed", "sent"])
      yield* turn(api, chat, events, "Night falls.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      assert.isTrue(clean(fake))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("another model doesn't get the thinking, and the inspector says why", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events, connection } = yield* anthropic(api, mock.url, 2)
      const other = yield* api.AddUserModel({ connectionId: connection.id, key: "claude-other-model", overrides: {} })
      const defaults = yield* api.GetGenerationDefaults()
      yield* api.SetGenerationDefaults({
        defaults: { ...defaults, model: { connection: connection.id, model: other.id } }
      })
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.map((i) => [i.part, i.sent, i.reason]),
        [["reasoning", false, "model"]]
      )
      const next = yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), [])
      assert.include(yield* issuesOf(api, next.version.id), "reasoning_left_out")
      // The inspector has it; the reply shows no note for it.
      assert.notInclude(yield* shownIssues(api, next.version.id), "reasoning_left_out")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("hidden thinking isn't sent within the last N, and still counts as one of them", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 1, 1)
      const second = yield* turn(api, chat, events, "The tide turns.")
      yield* api.SetThinkingHidden({ versionId: second.version.id, part: "reasoning", hidden: true })
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.filter((i) => i.part === "reasoning").map((i) => [i.versionId, i.sent, i.reason]),
        [[second.version.id, false, "hidden"]]
      )
      yield* turn(api, chat, events, "Mira laughs.")
      // Not reply 2's (hidden), and not reply 1's in its place.
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), [])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("an edited reply's thinking is never sent as a signed block", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 2)
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const reply = path.entries.at(-1)!
      yield* api.EditVersion({
        slotId: reply.slotId,
        sourceVersionId: reply.version.id,
        content: reply.version.content,
        reasoning: "Thought 1, edited.",
        expectedRowVersion: reply.rowVersion
      })
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.map((i) => [i.sent, i.reason]),
        [[false, "unrecorded"]]
      )
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), [])
      assert.notInclude(JSON.stringify(fake.verdicts.at(-1)!.body), "edited")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("with the preset's end-of-request text, an earlier Claude model takes the last N back", () =>
    Effect.gen(function* () {
      const fake = numbered({ relaxed: true })
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 2, 0, { key: EARLIER, endText: true })
      const second = yield* turn(api, chat, events, "The tide turns.")
      // The end text is the request's own last message, after the user's.
      const sent = fake.verdicts.at(-1)!.body.messages
      const user = sent.findLastIndex((m) => JSON.stringify(m.content).includes("The tide turns."))
      assert.isTrue(
        sent.slice(user + 1).some((m) => JSON.stringify(m.content).includes("Mira")),
        JSON.stringify(sent)
      )
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      yield* turn(api, chat, events, "Mira laughs.")
      // Any history before it: even an edited earlier message keeps every one.
      yield* api.EditVersion({
        slotId: second.user.slotId,
        sourceVersionId: second.user.version.id,
        content: "The tide turns early.",
        expectedRowVersion: second.user.rowVersion
      })
      yield* turn(api, chat, events, "Night falls.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 2.", "Thought 3."])
      assert.isTrue(clean(fake))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("with the end-of-request text, a bound model without native clear_at gets none, and the panel and inspector say why", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      // Use a prefix-bound model key without Anthropic 4.8/5.x `clear_at` support to verify the
      // disappearing end-of-request ("end") fallback and inspector note.
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: "claude-legacy-bound",
        model: { thinkingBinding: "prefix_bound" },
        ...presetWith(2, 0, true)
      })
      yield* turn(api, chat, events, "The tide turns.")
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.filter((i) => i.part === "reasoning").map((i) => [i.sent, i.reason]),
        [
          [false, "end"],
          [false, "end"]
        ]
      )
      const next = yield* turn(api, chat, events, "Mira laughs.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), [])
      assert.isTrue(clean(fake))
      const run = yield* api.GetRunContext({ versionId: next.version.id })
      assert.isTrue(run.issues.some((i) => i.kind === "reasoning_left_out" && i.message.includes("end-of-request")))
      assert.notInclude(yield* shownIssues(api, next.version.id), "reasoning_left_out")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a bound model's requests that send thinking back opt into the provider's check", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const headers: Array<string> = []
      const mock = yield* mockOf((request, res) => {
        headers.push(String(request.headers["anthropic-beta"] ?? ""))
        return fake.handler(request, res)
      })
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 1)
      yield* turn(api, chat, events, "The tide turns.")
      const binding = (i: number) =>
        (fake.verdicts[i]!.body as { thinking?: { block_binding?: unknown } }).thinking?.block_binding
      // The first request sends nothing back; the second does, with the setting and its beta.
      assert.isUndefined(binding(0))
      assert.notInclude(headers[0]!, "thinking-binding-controls-2026-08-01")
      assert.deepStrictEqual(thinkingIn(fake.verdicts[1]!.body), ["Thought 1."])
      assert.deepStrictEqual(binding(1), { prefix_mismatch_behavior: "drop_block" })
      assert.include(headers[1]!, "thinking-binding-controls-2026-08-01")
      // No mid-conversation effort messages, which the next request couldn't repeat as they were.
      for (const { body } of fake.verdicts)
        assert.isFalse(
          body.messages.some((m) => m.role === "system"),
          JSON.stringify(body.messages)
        )
      assert.isTrue(clean(fake))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("what the provider says it left out is in the request inspector only", () =>
    Effect.gen(function* () {
      const fake = numbered({
        reportDropped: (body) => (thinkingIn(body).length > 0 ? ["messages.2.content.0"] : [])
      })
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events } = yield* anthropic(api, mock.url, 1)
      const next = yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      const run = yield* api.GetRunContext({ versionId: next.version.id })
      assert.isTrue(
        run.issues.some((i) => i.kind === "reasoning_left_out" && i.message.includes("left out by the provider")),
        JSON.stringify(run.issues)
      )
      assert.notInclude(yield* shownIssues(api, next.version.id), "reasoning_left_out")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a bound model gets an unbroken run: hiding one in between keeps only the newer", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events, version: first } = yield* anthropic(api, mock.url, 3)
      const second = yield* turn(api, chat, events, "The tide turns.")
      const third = yield* turn(api, chat, events, "Mira laughs.")
      yield* api.SetThinkingHidden({ versionId: second.version.id, part: "reasoning", hidden: true })
      const sends = yield* nextSends(api, chat)
      const reason = new Map(sends!.items.filter((i) => i.part === "reasoning").map((i) => [i.versionId, i.reason]))
      assert.strictEqual(reason.get(first.id), "chain")
      assert.strictEqual(reason.get(second.version.id), "hidden")
      assert.strictEqual(reason.get(third.version.id), "sent")
      yield* turn(api, chat, events, "Night falls.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 3."])
      assert.isTrue(clean(fake))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  // The indicator is the request's own decision: what it says is sent is exactly what goes, on
  // a bound model (with and without the end-of-request text) and an earlier one.
  const indicatorCases = [
    ["bound", 0, "none"],
    ["bound", 2, "none"],
    ["bound", 2, "edit"],
    ["bound", 2, "hide"],
    ["bound", 3, "none"],
    ["bound, end text", 0, "none"],
    ["bound, end text", 2, "none"],
    ["bound, end text", 2, "edit"],
    ["bound, end text", 2, "hide"],
    ["earlier, end text", 0, "none"],
    ["earlier, end text", 2, "none"],
    ["earlier, end text", 2, "edit"],
    ["earlier, end text", 2, "hide"],
    ["earlier, end text", 3, "none"]
  ] as const
  for (const [model, n, change] of indicatorCases)
    it.live(`the indicator matches the request (${model}, N=${n}, ${change})`, () =>
      Effect.gen(function* () {
        const fake = numbered({ relaxed: model.startsWith("earlier") })
        const mock = yield* mockOf(fake.handler)
        const api = yield* client()
        const {
          chat,
          events,
          version: first
        } = yield* anthropic(api, mock.url, n, 0, {
          key: model.startsWith("earlier") ? EARLIER : BOUND,
          endText: model.endsWith("end text")
        })
        const second = yield* turn(api, chat, events, "The tide turns.")
        const third = yield* turn(api, chat, events, "Mira laughs.")
        if (change === "edit")
          yield* api.EditVersion({
            slotId: third.user.slotId,
            sourceVersionId: third.user.version.id,
            content: "Mira laughs aloud.",
            expectedRowVersion: third.user.rowVersion
          })
        if (change === "hide")
          yield* api.SetThinkingHidden({ versionId: second.version.id, part: "reasoning", hidden: true })
        const sends = yield* nextSends(api, chat)
        const said = new Set(
          (sends?.items ?? []).filter((i) => i.sent && i.part === "reasoning").map((i) => i.versionId)
        )
        yield* turn(api, chat, events, "Night falls.")
        const went = new Set(thinkingIn(fake.verdicts.at(-1)!.body))
        for (const [i, version] of [first, second.version, third.version].entries())
          assert.strictEqual(said.has(version.id), went.has(`Thought ${i + 1}.`), `reply ${i + 1}`)
        assert.isTrue(clean(fake))
        // Both Claude 5.x (via automatic `clear_at` ephemeral tail routing) and earlier models
        // preserve thinking cleanly with end-of-request text when nothing was edited.
        if (n > 0 && (model === "earlier, end text" || change === "none")) assert.isAbove(said.size, 0)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )
})

// --- OpenAI Responses: encrypted reasoning items

const responsesHandler = (showSummary = true) => {
  let n = 0
  return (request: Recorded, res: ServerResponse) => {
    n++
    const thought = {
      type: "reasoning",
      id: `rs_${n}`,
      summary: showSummary ? [{ type: "summary_text", text: `Plan ${n}.` }] : [],
      encrypted_content: `opaque-${n}`
    }
    const item = {
      type: "message",
      id: `msg_${n}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: `Reply ${n}.`, annotations: [] }]
    }
    sse(res, [
      { type: "response.output_item.added", output_index: 0, item: { ...thought, summary: [] } },
      ...(showSummary
        ? [{ type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: `Plan ${n}.` }]
        : []),
      { type: "response.output_item.done", output_index: 0, item: thought },
      { type: "response.output_item.added", output_index: 1, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: `Reply ${n}.` },
      { type: "response.output_item.done", output_index: 1, item },
      {
        type: "response.completed",
        response: {
          id: `resp_${n}`,
          status: "completed",
          model: "mock-model",
          output: [thought, item],
          usage: { input_tokens: 20, output_tokens: 5 }
        }
      }
    ])
  }
}

const reasoningItems = (body: Record<string, unknown> | null | undefined) =>
  ((body?.input ?? []) as Array<Record<string, unknown>>).flatMap((item) =>
    item.type === "reasoning" ? [String(item.encrypted_content)] : []
  )

describe("encrypted reasoning on OpenAI Responses", () => {
  it.live("sends an encrypted reasoning item back even with an empty summary", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler(false))
      const api = yield* client()
      const { chat, events, version } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "gpt-6.1-sol",
        model: {},
        ...presetWith(1)
      })
      assert.isNotOk(version.reasoning)
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), ["opaque-1"])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("N=2 sends the last 2 replies' reasoning items back, before their messages", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler())
      const api = yield* client()
      const { chat, events, version } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "gpt-6.1-sol",
        model: {},
        ...presetWith(2)
      })
      assert.strictEqual(version.reasoning, "Plan 1.")
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), ["opaque-1"])
      yield* turn(api, chat, events, "Mira laughs.")
      yield* turn(api, chat, events, "Night falls.")
      const input = mock.requests().at(-1)!.body!.input as Array<Record<string, unknown>>
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), ["opaque-2", "opaque-3"])
      const at = input.findIndex((item) => item.encrypted_content === "opaque-3")
      assert.strictEqual(input[at + 1]!.role, "assistant", "the reply's message follows its reasoning")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("with the preset's end-of-request text, the last N replies' items still go back", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler())
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "gpt-6.1-sol",
        model: {},
        ...presetWith(2, 0, true)
      })
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), ["opaque-1"])
      yield* turn(api, chat, events, "Mira laughs.")
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), ["opaque-1", "opaque-2"])
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.map((i) => [i.sent, i.reason]),
        [
          [true, "sent"],
          [true, "sent"]
        ]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("at the default, no reasoning item goes back", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler())
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        model: {},
        ...presetWith(undefined)
      })
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), [])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

// --- Chat Completions: plain reasoning only where the provider documents taking it

const completionsWithReasoning = (field: "reasoning" | "reasoning_content") => {
  let n = 0
  return (_request: Recorded, res: ServerResponse) => {
    n++
    sse(res, [
      {
        id: `c_${n}`,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", [field]: `Musing ${n}.` }, finish_reason: null }]
      },
      {
        id: `c_${n}`,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: `Reply ${n}.` }, finish_reason: null }]
      },
      { id: `c_${n}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      {
        id: `c_${n}`,
        object: "chat.completion.chunk",
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
      }
    ])
  }
}

const assistantsOf = (body: Record<string, unknown> | null | undefined) =>
  ((body?.messages ?? []) as Array<Record<string, unknown>>).filter((m) => m.role === "assistant")

describe("plain reasoning text", () => {
  it.live("OpenRouter takes it in `reasoning` on the reply's message", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(completionsWithReasoning("reasoning"))
      const api = yield* client()
      const { chat, events, version } = yield* generateReply(api, {
        connection: { kind: "openrouter", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "deepseek/deepseek-r1",
        model: {},
        ...presetWith(1)
      })
      assert.strictEqual(version.reasoning, "Musing 1.")
      yield* turn(api, chat, events, "The tide turns.")
      const replies = assistantsOf(mock.requests().at(-1)!.body)
      const reply = replies.find((m) => m.content === "Reply 1.")!
      assert.strictEqual(reply.reasoning, "Musing 1.")
      assert.isUndefined(reply.reasoning_details)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("gpt-6.2+ on OpenAI Responses routes end text via instructions and still binds reasoning to unchanged history (B5)", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler())
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "gpt-6.2-sol",
        model: {},
        ...presetWith(2, 0, true)
      })
      // With automatic ephemeral `instructions` routing, end-of-request text preserves Turn 1 reasoning!
      const sendsOk = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sendsOk?.items.map((i) => [i.sent, i.reason]),
        [[true, "sent"]]
      )
      // Editing an earlier message still invalidates prefix-bound GPT-6.2+ reasoning (`changed`).
      const path = yield* api.ReadPath({ chatId: chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const u1 = path.entries.find((e) => e.side === "user")!
      yield* api.EditVersion({
        slotId: u1.slotId,
        sourceVersionId: u1.version.id,
        content: "Edited Turn 1 user prompt.",
        expectedRowVersion: u1.rowVersion
      })
      const sendsAfterEdit = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sendsAfterEdit?.items.map((i) => [i.sent, i.reason]),
        [[false, "changed"]]
      )
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), [])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("deepseek sends reasoning_content back when cross-turn replay is enabled (B8)", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(completionsWithReasoning("reasoning_content"))
      const api = yield* client()
      const { chat, events, version } = yield* generateReply(api, {
        connection: { kind: "deepseek", baseUrl: `${mock.url}/v1`, apiKey: "synthetic-key" },
        modelKey: "deepseek-v4-flash",
        model: {},
        ...presetWith(1)
      })
      assert.strictEqual(version.reasoning, "Musing 1.")
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.map((i) => [i.sent, i.reason]),
        [[true, "sent"]]
      )
      yield* turn(api, chat, events, "The tide turns.")
      const replies = assistantsOf(mock.requests().at(-1)!.body)
      const reply = replies.find((m) => m.content === "Reply 1.")!
      assert.strictEqual(reply.reasoning_content, "Musing 1.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("openai-compatible sends reasoning_content back when cross-turn replay is enabled (B8)", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(completionsWithReasoning("reasoning_content"))
      const api = yield* client()
      const { chat, events, version } = yield* generateReply(api, {
        connection: { provider: "openai-compatible", kind: "openai-chat", baseUrl: `${mock.url}/v1`, apiKey: "synthetic-key" },
        modelKey: "glm-5.4",
        model: {},
        ...presetWith(1)
      })
      assert.strictEqual(version.reasoning, "Musing 1.")
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.map((i) => [i.sent, i.reason]),
        [[true, "sent"]]
      )
      yield* turn(api, chat, events, "The tide turns.")
      const body = mock.requests().at(-1)!.body as Record<string, unknown>
      const replies = assistantsOf(body)
      const reply = replies.find((m) => m.content === "Reply 1.")!
      assert.strictEqual(reply.reasoning_content, "Musing 1.")
      assert.deepStrictEqual(body.thinking, { type: "enabled", clear_thinking: false })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("openai-chat gets no earlier reasoning, and the indicator says why", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(completionsWithReasoning("reasoning_content"))
      const api = yield* client()
      const { chat, events, version } = yield* generateReply(api, {
        connection: { provider: "openai", kind: "openai-chat", baseUrl: `${mock.url}/v1`, apiKey: "synthetic-key" },
        model: {},
        ...presetWith(1)
      })
      assert.strictEqual(version.reasoning, "Musing 1.")
      const sends = yield* nextSends(api, chat)
      assert.deepStrictEqual(
        sends?.items.map((i) => [i.sent, i.reason]),
        [[false, "provider"]]
      )
      yield* turn(api, chat, events, "The tide turns.")
      assert.notInclude(JSON.stringify(mock.requests().at(-1)!.body), "Musing 1.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

// --- Tool runs keep their thinking whatever the setting

const lookup: RolloutTool<{ readonly topic: string }> = {
  id: "look_up",
  label: "Looked something up",
  effect: "read",
  description: "Looks up a detail of the story.",
  parameters: Type.Object({ topic: Type.String() }),
  execute: (_context, args) => Effect.succeed({ text: `${args.topic}: the keeper is Ansel.` })
}

describe("tool runs", () => {
  for (const setting of [undefined, 0] as const)
    it.live(`keep their thinking within the run with the send-back ${setting === undefined ? "absent" : "at 0"}`, () =>
      Effect.gen(function* () {
        const registry = yield* ExecutionRegistry
        yield* registry.rolloutTools.register(lookup as RolloutTool<never>)
        yield* registry.orchestrationModes.register({
          ...registry.orchestrationModes.get("default")!,
          plan: () => ({ strategy: "agent", tools: [lookup.id], contract: "final_text", turnCap: 6 })
        })
        const hasResult = (body: AnthropicBody) =>
          body.messages.some((m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("tool_result"))
        const fake = enforcingAnthropic({
          reply: (body) =>
            hasResult(body)
              ? { thinking: "Ansel keeps it.", text: "Ansel keeps the lamp." }
              : { thinking: "I should check the keeper.", call: { name: "look_up", input: { topic: "keeper" } } }
        })
        const mock = yield* mockOf(fake.handler)
        const api = yield* client()
        const { version } = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-test-model",
          model: {},
          state: [{ key: "agent.enabled" as const, value: { on: true } }],
          ...presetWith(setting)
        })
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        assert.isTrue(clean(fake))
        assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["I should check the keeper."])
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )
})

describe("adversarial hardening regressions", () => {
  it.live("OpenAI Responses 3-turn prefix-bound replay preserves Turn 1 + Turn 2 without false chain break", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler())
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "gpt-6.2",
        model: { thinkingBinding: "prefix_bound" },
        ...presetWith(3)
      })
      yield* turn(api, chat, events, "Turn 2 user.")
      yield* turn(api, chat, events, "Turn 3 user.")
      // On Turn 3, BOTH opaque-1 and opaque-2 must be sent (not falsely dropped as `chain`!).
      assert.deepStrictEqual(reasoningItems(mock.requests().at(-1)!.body), ["opaque-1", "opaque-2"])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("DeepSeek refuses to replay another model's private reasoning text", () =>
    Effect.gen(function* () {
      const fake = enforcingAnthropic({
        reply: () => ({ thinking: "Claude private thoughts.", text: "Claude reply." })
      })
      const mockAnt = yield* mockOf(fake.handler)
      const dsBodies: Array<Record<string, unknown>> = []
      const mockDs = yield* mockOf((req, res) => {
        dsBodies.push(req.body ?? {})
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.end(
          `data: ${JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "DS thought.", content: "DS reply." }, finish_reason: "stop" }]
          })}\n\ndata: [DONE]\n\n`
        )
      })
      const api = yield* client()
      const writer = yield* Writer
      const user = yield* api.Whoami()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mockAnt.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: "claude-opus-5-5",
        model: {},
        ...presetWith(2)
      })
      const dsConn = yield* api.CreateConnection({
        kind: "deepseek",
        provider: "deepseek",
        settings: {
          name: "DS",
          baseUrl: `${mockDs.url}/v1`,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-ds-test"
      })
      const dsModel = yield* api.AddUserModel({ connectionId: dsConn.id, key: "deepseek-reasoner", overrides: {} })
      yield* writer.AddStateEvent({
        userId: user.id,
        chatId: chat.id,
        slotId: null,
        versionId: null,
        scope: null,
        data: { key: "model.binding", value: { connection: dsConn.id, model: dsModel.id } }
      })
      yield* turn(api, chat, events, "Switch to DeepSeek.")
      assert.notInclude(
        JSON.stringify(dsBodies[0]),
        "Claude private thoughts.",
        "DeepSeek must never forward another model's private reasoning"
      )
      // Turn 3 on DeepSeek sends DeepSeek's OWN reasoning via `reasoning_content`.
      yield* turn(api, chat, events, "Second DeepSeek turn.")
      const dsMsgs = (dsBodies[1]?.messages ?? []) as Array<Record<string, unknown>>
      const dsAsst = dsMsgs.find((m) => m.role === "assistant" && String(m.content).includes("DS reply."))
      assert.strictEqual(dsAsst?.reasoning_content, "DS thought.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("non-thinking OpenAI Responses replies with textSignature never emit false provider warnings, and gpt-5.4+ sends reasoning.context all_turns", () =>
    Effect.gen(function* () {
      let turnNum = 0
      const bodies: Array<Record<string, unknown>> = []
      const mock = yield* mockOf((req, res) => {
        turnNum++
        bodies.push(req.body ?? {})
        const msgId = `msg_${turnNum}`
        res.writeHead(200, { "content-type": "text/event-stream" })
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: msgId, role: "assistant", content: [] } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: `Answer ${turnNum}.` },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", id: msgId, role: "assistant", content: [{ type: "output_text", text: `Answer ${turnNum}.` }] }
          },
          {
            type: "response.completed",
            response: {
              id: `resp_${turnNum}`,
              status: "completed",
              reasoning: { effort: "low", context: "all_turns" },
              usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
            }
          }
        ]
        res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""))
      })
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { provider: "openrouter", kind: "openrouter-responses", baseUrl: `${mock.url}/v1`, apiKey: "sk-or-test" },
        modelKey: "openai/gpt-5.4-mini",
        model: { reasoning: true, settings: { samplers: { reasoning_effort: "low" } } },
        ...presetWith(2)
      })
      const t2 = yield* turn(api, chat, events, "Second turn.")
      const issues = yield* issuesOf(api, t2.version.id)
      assert.notInclude(issues, "reasoning_left_out", "non-thinking textSignature-only reply must not emit false provider warning")
      const next = yield* nextSends(api, chat)
      assert.strictEqual(next?.items.length ?? 0, 0, "no fake reasoning items should be recorded for non-thinking replies")
      const sentReasoning = bodies[0]?.reasoning as Record<string, unknown> | undefined
      assert.strictEqual(sentReasoning?.context, "all_turns", "gpt-5.4-mini on openrouter-responses sends reasoning.context=all_turns")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("idle Workshops never emit a false volatile_tail blocker in Thinking Health", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const conn = yield* api.CreateConnection({
        kind: "anthropic",
        provider: "anthropic",
        settings: {
          name: "AntWs",
          baseUrl: mock.url,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-ant-made-up-for-tests-0000"
      })
      const model = yield* api.AddUserModel({
        connectionId: conn.id,
        key: "claude-fable-5-2",
        overrides: { context: 64_000, maxOutput: 2048, reasoning: true }
      })
      yield* api.ChangeGenerationDefaults({ change: { model: { connection: conn.id, model: model.id } } })
      const workshop = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
      const next = yield* nextSends(api, workshop)
      const blockers = (next?.health?.blockers ?? []).map((b) => b.code)
      assert.notInclude(blockers, "volatile_tail", "Workshops must not emit RP GROUP_NUDGE volatile_tail blocker")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("group chat on prefix-bound Claude preserves an unbroken thinking chain across speakers and shows replayed thinking in Request Inspector", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events, version: miraFirst, characters } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: BOUND,
        model: {},
        characters: ["Ansel"],
        state: [{ key: "thinking.settings" as const, value: { mode: "all" as const, lastN: 10 } }],
        ...presetWith(3, 0, true)
      })
      const ansel = characters[0]!
      const afterFirst = yield* api.GetChat({ chatId: chat.id })
      const anselPost = yield* posted(
        api.Generate({
          chatId: chat.id,
          parentSlotId: afterFirst.activeLeafSlotId,
          branch: false,
          speakerEntityId: ansel.entityId
        })
      )
      yield* eventually(() => finished(events, anselPost.entry.version.id) !== undefined)
      const anselVersion = finished(events, anselPost.entry.version.id)!
      assert.strictEqual(anselVersion.status, "complete", JSON.stringify(anselVersion.error))
      // Ansel's generation MUST receive Mira's Turn 1 thinking!
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      // Request Inspector for Ansel's reply shows Mira's replayed thinking on the assistant turn.
      const anselInspector = yield* api.GetRunContext({ versionId: anselVersion.id })
      assert.deepStrictEqual(
        anselInspector.messages.flatMap((m) => (m.thinking ? [{ role: m.role, text: m.thinking.text, signed: m.thinking.signed }] : [])),
        [{ role: "assistant", text: "Thought 1.", signed: true }]
      )
      // Next Request preview shows BOTH Mira's and Ansel's replayed thinking for Mira's upcoming turn!
      const nextPreview = yield* api.GetNextRequest({ chatId: chat.id, leafSlotId: null })
      assert.isNotNull(nextPreview)
      assert.deepStrictEqual(
        nextPreview!.messages.flatMap((m) => (m.thinking ? [m.thinking.text] : [])),
        ["Thought 1.", "Thought 2."]
      )
      // Next turn (Mira) sends BOTH Mira's Turn 1 and Ansel's Turn 2 thinking cleanly!
      const miraSecond = yield* turn(api, chat, events, "The lantern flickers.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1.", "Thought 2."])
      assert.isTrue(clean(fake), JSON.stringify(fake.verdicts.map((v) => v.verdict)))
      const sends = yield* nextSends(api, chat)
      const byVersion = new Map(
        (sends?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.strictEqual(byVersion.get(miraFirst.id)?.sent, true)
      assert.strictEqual(byVersion.get(anselVersion.id)?.sent, true)
      assert.strictEqual(byVersion.get(miraSecond.version.id)?.sent, true)
      assert.strictEqual(sends?.health?.preservedCount, 3)
      assert.strictEqual(sends?.health?.totalCount, 3)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("generated persona turn receives prior card thinking under by_writer, then reports user_role without breaking the card's thinking chain", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events, version: miraFirst } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: BOUND,
        model: {},
        state: [{ key: "thinking.settings" as const, value: { mode: "all" as const, lastN: 10 } }],
        ...presetWith(3, 0, true)
      })
      const cast = yield* api.GetCast({ chatId: chat.id, slotId: null })
      const personaId = cast.playedByMe[0]!
      const afterFirst = yield* api.GetChat({ chatId: chat.id })
      // Generate a turn as the user's persona (impersonation).
      const personaPost = yield* posted(
        api.Generate({
          chatId: chat.id,
          parentSlotId: afterFirst.activeLeafSlotId,
          branch: false,
          speakerEntityId: personaId
        })
      )
      yield* eventually(() => finished(events, personaPost.entry.version.id) !== undefined)
      const personaVersion = finished(events, personaPost.entry.version.id)!
      assert.strictEqual(personaVersion.status, "complete", JSON.stringify(personaVersion.error))
      // While generating the persona turn, Mira's earlier thinking IS sent!
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      const personaInspector = yield* api.GetRunContext({ versionId: personaVersion.id })
      assert.deepStrictEqual(
        personaInspector.messages.flatMap((m) => (m.thinking ? [m.thinking.text] : [])),
        ["Thought 1."]
      )
      // On the next card turn, the persona turn is projected as `role: "user"` (reports `user_role`),
      // while Mira's turn before it stays `sent: true` and Thinking Health stays 100% healthy.
      const beforeSecondCard = yield* nextSends(api, chat)
      const mapBefore = new Map(
        (beforeSecondCard?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.strictEqual(mapBefore.get(miraFirst.id)?.sent, true)
      assert.deepStrictEqual(mapBefore.get(personaVersion.id), {
        versionId: personaVersion.id,
        part: "reasoning",
        sent: false,
        reason: "user_role"
      })
      assert.strictEqual(beforeSecondCard?.health?.preservedCount, 1)
      assert.strictEqual(beforeSecondCard?.health?.totalCount, 1)
      // Now generate Mira's next turn directly after the generated persona turn!
      const afterPersona = yield* api.GetChat({ chatId: chat.id })
      const miraSecondPost = yield* posted(
        api.Generate({ chatId: chat.id, parentSlotId: afterPersona.activeLeafSlotId, branch: false })
      )
      yield* eventually(() => finished(events, miraSecondPost.entry.version.id) !== undefined)
      const miraSecond = finished(events, miraSecondPost.entry.version.id)!
      assert.strictEqual(miraSecond.status, "complete", JSON.stringify(miraSecond.error))
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])
      assert.isTrue(clean(fake), JSON.stringify(fake.verdicts.map((v) => v.verdict)))
      const afterSecondCard = yield* nextSends(api, chat)
      const mapAfter = new Map(
        (afterSecondCard?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.strictEqual(mapAfter.get(miraFirst.id)?.sent, true)
      assert.strictEqual(mapAfter.get(personaVersion.id)?.reason, "user_role")
      assert.strictEqual(mapAfter.get(miraSecond.id)?.sent, true)
      assert.strictEqual(afterSecondCard?.health?.preservedCount, 2)
      assert.strictEqual(afterSecondCard?.health?.totalCount, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("Request Inspector shows OpenAI Responses replayed reasoning (both summary and encrypted-only)", () =>
    Effect.gen(function* () {
      const mock = yield* mockOf(responsesHandler(false))
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "synthetic-key" },
        modelKey: "gpt-6.1-sol",
        model: {},
        ...presetWith(2)
      })
      const second = yield* turn(api, chat, events, "The tide turns.")
      const inspected = yield* api.GetRunContext({ versionId: second.version.id })
      const replayed = inspected.messages.flatMap((m) => (m.thinking ? [m.thinking] : []))
      assert.strictEqual(replayed.length, 1)
      assert.strictEqual(replayed[0]!.signed, true)
      assert.strictEqual(replayed[0]!.redacted, true)
      assert.strictEqual(replayed[0]!.text, "")
      const nextPreview = yield* api.GetNextRequest({ chatId: chat.id, leafSlotId: null })
      assert.isNotNull(nextPreview)
      const previewReplayed = nextPreview!.messages.flatMap((m) => (m.thinking ? [m.thinking] : []))
      assert.strictEqual(previewReplayed.length, 2)
      assert.isTrue(previewReplayed.every((t) => t.signed === true && t.redacted === true))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("Workshop Google Gemini turns with textSignature report sent: true, and unsigned/unrecorded Workshop reasoning reports unrecorded instead of being omitted", () =>
    Effect.gen(function* () {
      let n = 0
      const mock = yield* mockOf((_req, res) => {
        n++
        // Turn 1: Gemini attaches thoughtSignature only on the final text part (normal Gemini behavior).
        // Turn 2: Gemini returns visible thought text with NO signature on any part.
        const parts =
          n === 1
            ? [
                { text: "Gemini thought 1.", thought: true },
                { text: "Workshop answer 1.", thoughtSignature: "Z2VtaW5pLXNpZy0x" }
              ]
            : [
                { text: "Unsigned thought 2.", thought: true },
                { text: "Workshop answer 2." }
              ]
        sse(res, [
          {
            responseId: `resp-${n}`,
            candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 5 }
          }
        ])
      })
      const api = yield* client()
      const conn = yield* api.CreateConnection({
        kind: "google",
        provider: "google",
        settings: {
          name: "GemWs",
          baseUrl: mock.url,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "synthetic-google-key"
      })
      const model = yield* api.AddUserModel({
        connectionId: conn.id,
        key: "gemini-3-pro-preview",
        overrides: { context: 64_000, maxOutput: 2048, reasoning: true }
      })
      yield* api.ChangeGenerationDefaults({ change: { model: { connection: conn.id, model: model.id } } })
      const workshop = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
      const events: Array<ChatEvent> = []
      yield* api.SubscribeChat({ chatId: workshop.id }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const first = yield* turn(api, workshop, events, "Check the first detail.")
      const second = yield* turn(api, workshop, events, "Check the second detail.")
      const sends = yield* nextSends(api, workshop)
      const byVersion = new Map(
        (sends?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.deepStrictEqual(byVersion.get(first.version.id), {
        versionId: first.version.id,
        part: "reasoning",
        sent: true,
        reason: "sent"
      })
      assert.deepStrictEqual(byVersion.get(second.version.id), {
        versionId: second.version.id,
        part: "reasoning",
        sent: false,
        reason: "unrecorded"
      })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("separate contexts isolate thinking per character across divergences without leaking thoughts or breaking prefix-locked chains", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events, version: mira1, characters } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: BOUND,
        model: {},
        characters: ["Wren"],
        state: [
          { key: "thinking.settings" as const, value: { mode: "all" as const, lastN: 10 } },
          { key: "context.per_speaker" as const, value: "separate" }
        ],
        ...presetWith(3, 0, true)
      })
      const wren = characters[0]!
      const cast = yield* api.GetCast({ chatId: chat.id, slotId: null })
      const miraId = cast.participants.find((id) => id !== wren.entityId && !cast.playedByMe.includes(id))!

      const replyAs = (speakerEntityId: typeof miraId, userText: string) =>
        Effect.gen(function* () {
          const cur = yield* api.GetChat({ chatId: chat.id })
          const u = yield* posted(
            api.SendMessage({ chatId: chat.id, parentSlotId: cur.activeLeafSlotId, branch: false, content: userText })
          )
          const g = yield* posted(
            api.Generate({ chatId: chat.id, parentSlotId: u.entry.slotId, branch: false, speakerEntityId })
          )
          yield* eventually(() => finished(events, g.entry.version.id) !== undefined)
          const done = finished(events, g.entry.version.id)!
          assert.strictEqual(done.status, "complete", JSON.stringify(done.error))
          return { slotId: g.entry.slotId, version: done }
        })

      // Mark Wren away for Turn 2, then bring Wren back before Turn 3 (Mira speaks Turn 3 knowing Turn 2).
      const after1 = yield* api.GetChat({ chatId: chat.id })
      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: after1.activeLeafSlotId,
        change: { _tag: "Away", entityId: wren.entityId, away: true }
      })
      const mira2 = yield* replyAs(miraId, "Secret message while Wren is away.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])

      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: mira2.slotId,
        change: { _tag: "Away", entityId: wren.entityId, away: false }
      })
      const mira3 = yield* replyAs(miraId, "Wren returns to the harbor.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1.", "Thought 2."])

      // Turn 4: Wren speaks -> receives ZERO thinking from Mira (neither Turn 1 nor Turn 3, whose
      // thoughts could reference Turn 2 while Wren was away).
      const wren4 = yield* replyAs(wren.entityId, "Wren, what do you notice?")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), [])

      // Turn 5: Mira speaks -> replays ALL 3 of Mira's own thoughts (skipping Wren's Turn 4 cleanly,
      // and preserving Mira's own historyStart at depth 0 despite Wren's separate-context Turn 4 starting at depth 1!).
      const mira5 = yield* replyAs(miraId, "Mira, reply back.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1.", "Thought 2.", "Thought 3."])

      // Turn 6: Wren speaks -> replays Wren's own Turn 4 thought cleanly (skipping Mira's Turn 5).
      const wren6 = yield* replyAs(wren.entityId, "Wren, your turn again.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 4."])
      assert.isTrue(clean(fake), JSON.stringify(fake.verdicts.map((v) => v.verdict)))

      // NextContext for Mira (default first speaker) shows Mira's 4 turns preserved, Wren's turns as
      // `speaker`, and zero `thinking_dropped` blockers.
      const miraNext = yield* nextSends(api, chat)
      const miraNextMap = new Map(
        (miraNext?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.strictEqual(miraNextMap.get(mira1.id)?.sent, true)
      assert.strictEqual(miraNextMap.get(mira2.version.id)?.sent, true)
      assert.strictEqual(miraNextMap.get(mira3.version.id)?.sent, true)
      assert.strictEqual(miraNextMap.get(mira5.version.id)?.sent, true)
      assert.strictEqual(miraNextMap.get(wren4.version.id)?.reason, "speaker")
      assert.strictEqual(miraNextMap.get(wren6.version.id)?.reason, "speaker")
      assert.strictEqual(miraNext?.health?.preservedCount, 4)
      assert.strictEqual(miraNext?.health?.totalCount, 4)
      assert.isFalse(miraNext?.health?.blockers.some((b) => b.code === "thinking_dropped"))

      // With Mira away, NextContext previews Wren's separate context: Wren's 2 turns preserved,
      // Mira's visible turns marked `speaker`, missed Turn 2 omitted, zero `thinking_dropped`.
      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: wren6.slotId,
        change: { _tag: "Away", entityId: miraId, away: true }
      })
      const wrenNext = yield* nextSends(api, chat)
      const wrenNextMap = new Map(
        (wrenNext?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.strictEqual(wrenNextMap.get(wren4.version.id)?.sent, true)
      assert.strictEqual(wrenNextMap.get(wren6.version.id)?.sent, true)
      assert.strictEqual(wrenNextMap.get(mira1.id)?.reason, "speaker")
      assert.isUndefined(wrenNextMap.get(mira2.version.id), "missed Turn 2 is outside Wren's separate context")
      assert.strictEqual(wrenNextMap.get(mira3.version.id)?.reason, "speaker")
      assert.strictEqual(wrenNextMap.get(mira5.version.id)?.reason, "speaker")
      assert.strictEqual(wrenNext?.health?.preservedCount, 2)
      assert.strictEqual(wrenNext?.health?.totalCount, 2)
      assert.isFalse(wrenNext?.health?.blockers.some((b) => b.code === "thinking_dropped"))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("card-swap in a shared group chat isolates thinking per character and preserves each character's own prefix-locked chain", () =>
    Effect.gen(function* () {
      const fake = numbered()
      const mock = yield* mockOf(fake.handler)
      const api = yield* client()
      const { chat, events, version: mira1, characters } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: BOUND,
        model: {},
        characters: ["Wren"],
        state: [
          { key: "thinking.settings" as const, value: { mode: "all" as const, lastN: 10 } },
          { key: "cards.rotation" as const, value: { on: true } }
        ],
        ...presetWith(3, 0, true)
      })
      const wren = characters[0]!
      const cast = yield* api.GetCast({ chatId: chat.id, slotId: null })
      const miraId = cast.participants.find((id) => id !== wren.entityId && !cast.playedByMe.includes(id))!

      const replyAs = (speakerEntityId: typeof miraId, userText: string) =>
        Effect.gen(function* () {
          const cur = yield* api.GetChat({ chatId: chat.id })
          const u = yield* posted(
            api.SendMessage({ chatId: chat.id, parentSlotId: cur.activeLeafSlotId, branch: false, content: userText })
          )
          const g = yield* posted(
            api.Generate({ chatId: chat.id, parentSlotId: u.entry.slotId, branch: false, speakerEntityId })
          )
          yield* eventually(() => finished(events, g.entry.version.id) !== undefined)
          const done = finished(events, g.entry.version.id)!
          assert.strictEqual(done.status, "complete", JSON.stringify(done.error))
          return done
        })

      // Turn 2: Wren (only Wren's card in system prompt) skips Mira's Turn 1 thinking.
      const wren2 = yield* replyAs(wren.entityId, "Wren speaks.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), [])

      // Turn 3: Mira (only Mira's card in system prompt) replays Mira's Turn 1 thinking cleanly.
      const mira3 = yield* replyAs(miraId, "Mira replies.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 1."])

      // Turn 4: Wren replays Wren's Turn 2 thinking cleanly.
      const wren4 = yield* replyAs(wren.entityId, "Wren answers.")
      assert.deepStrictEqual(thinkingIn(fake.verdicts.at(-1)!.body), ["Thought 2."])
      assert.isTrue(clean(fake), JSON.stringify(fake.verdicts.map((v) => v.verdict)))

      // NextContext for Mira (default first speaker) shows Mira's 2 turns preserved, Wren's 2 turns
      // as `speaker`, and zero `thinking_dropped` blockers.
      const sends = yield* nextSends(api, chat)
      const byVersion = new Map(
        (sends?.items ?? []).filter((i) => i.part === "reasoning").map((i) => [i.versionId, i])
      )
      assert.strictEqual(byVersion.get(mira1.id)?.sent, true)
      assert.strictEqual(byVersion.get(mira3.id)?.sent, true)
      assert.strictEqual(byVersion.get(wren2.id)?.reason, "speaker")
      assert.strictEqual(byVersion.get(wren4.id)?.reason, "speaker")
      assert.strictEqual(sends?.health?.preservedCount, 2)
      assert.strictEqual(sends?.health?.totalCount, 2)
      assert.isFalse(sends?.health?.blockers.some((b) => b.code === "thinking_dropped"))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
