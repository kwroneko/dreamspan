// A story and a workshop beside it, with a scripted loopback provider: what the side chat tests share.
import type { ServerResponse } from "node:http"
import { assert } from "@effect/vitest"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { Chat, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Effect, Stream } from "effect"
import { makeLibrarySight } from "../../src/agent/librarySight.ts"
import { projectToolOutput } from "../../src/agent/javascript/results.ts"
import { toolDataBody } from "../../src/agent/toolData.ts"
import { type ToolContext, toolWriter } from "../../src/agent/tools.ts"
import { Reader, Writer } from "../../src/db/Database.ts"
import { ExecutionRegistry } from "../../src/execution.ts"
import { client, posted } from "./config.ts"
import { presetDoc } from "./docs.ts"
import { eventually, finished, generateReply } from "./generation.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./mockProvider.ts"

export interface PresetFacts {
  readonly id?: string
  readonly entityId?: string
  readonly name?: string
  readonly from: string
  readonly builtIn?: boolean
  readonly revision?: string
  readonly note?: string
  readonly stages?: ReadonlyArray<string>
}
interface StageFacts {
  readonly stage: string
  readonly preset: string
  readonly from?: string
}
export interface Facts {
  readonly workflow?: {
    readonly id?: string
    readonly name?: string
    readonly from?: string
    readonly note?: string
    readonly stages?: ReadonlyArray<StageFacts>
  }
  readonly preset: PresetFacts
  readonly stagePresets?: ReadonlyArray<PresetFacts>
  readonly model: { readonly model: string; readonly connection: string; readonly name: string; readonly from: string }
}
export const factsIn = (text: string) => JSON.parse(toolDataBody(text)) as Facts

export type Grants = ReadonlyArray<{ capability: string; mode: "off" | "ask" | "allow" }>
export type Step = readonly [name: string, args: unknown]
interface Message {
  readonly role: string
  readonly content?: unknown
}

const TRIGGER = "Workshop task:"
const CHILD = "You are a subagent"
const call = ([name, args]: Step, id: string) => [
  {
    id: "cmpl-tool",
    object: "chat.completion.chunk",
    model: "mock",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
        },
        finish_reason: null
      }
    ]
  },
  {
    id: "cmpl-tool",
    object: "chat.completion.chunk",
    model: "mock",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
  }
]

/** The story “Ledger”, following the account's preset (“Preset”), and what a test does beside it. */
export const besideStory = Effect.gen(function* () {
  let steps: ReadonlyArray<Step> = []
  /** Run once, before the reply's call at this index goes out. */
  let between: { readonly at: number; readonly run: () => Promise<unknown> } | undefined
  /** The calls of the subagent a reply starts, once `after` settles. */
  let child: { readonly steps: ReadonlyArray<Step>; readonly after: Promise<unknown> } | undefined
  const mock = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startMockProvider((request: Recorded, res: ServerResponse) => {
        const messages = (request.body as unknown as { messages: ReadonlyArray<Message> }).messages
        if (child && JSON.stringify(messages[0]?.content ?? "").includes(CHILD)) {
          const { steps: own, after } = child
          const at = messages.filter((m) => m.role === "tool").length
          const next = own[at]
          return void after.then(() => sse(res, next ? call(next, `child-${at}`) : completionChunks(["Done."], {})))
        }
        const from = messages.findLastIndex((m) => m.role === "user" && JSON.stringify(m.content).includes(TRIGGER))
        const done = messages.slice(from).filter((m) => m.role === "tool").length
        const step = from < 0 ? undefined : steps[done]
        const send = () => sse(res, step ? call(step, `call-${from}-${done}`) : completionChunks(["Done."], {}))
        if (!step || between?.at !== done) return send()
        const { run } = between
        between = undefined
        void run().then(send)
      })
    ),
    (m) => Effect.promise(() => m.close())
  )
  const api = yield* client()
  const story = yield* generateReply(api, {
    connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
    model: {}
  })
  const userId = (yield* api.Whoami()).id
  const writer = yield* Writer
  const preset = (label: string, text: string) =>
    writer
      .CreateEntity({
        userId,
        kind: "preset",
        label,
        subtitle: "",
        doc: presetDoc([
          { identifier: "main", content: text },
          { identifier: "chatHistory", content: "" }
        ]) as never,
        schemaVersion: 1,
        origin: "user",
        sourcePath: null
      })
      .pipe(Effect.map((made) => made.ref))
  const change = (value: CastChange, forkId?: ForkId) =>
    Effect.gen(function* () {
      const now = yield* api.GetChat({ chatId: story.chat.id })
      yield* api.ChangeCast({
        chatId: now.id,
        forkId: forkId ?? now.currentForkId,
        slotId: now.activeLeafSlotId,
        change: value
      })
    })
  /**
   * One workshop reply making these calls. Every question gets `answer` (worked out while it is open,
   * where it is a function), and is kept in `asked`; `titles` is every title its steps showed while it ran.
   */
  const reply = (
    workshop: Chat,
    calls: ReadonlyArray<Step>,
    answer: "allow" | "deny" | ((prompt: ApprovalPrompt) => Effect.Effect<"allow" | "deny", unknown>) = "deny"
  ) =>
    Effect.gen(function* () {
      steps = calls
      const events: Array<ChatEvent> = []
      const asked: Array<ApprovalPrompt> = []
      const titles: Array<readonly [tool: string, title: string]> = []
      yield* api.SubscribeChat({ chatId: workshop.id }).pipe(
        Stream.runForEach((batch) =>
          Effect.gen(function* () {
            events.push(...batch)
            for (const event of batch)
              if (event._tag === "Steps")
                for (const step of event.steps) {
                  if (step.kind === "tool") titles.push([step.tool, step.title])
                  if (step.kind === "tool" && step.approval) {
                    const prompt = step.approval
                    if (asked.some((a) => a.digest === prompt.digest && a.toolCallId === prompt.toolCallId)) continue
                    asked.push(prompt)
                    yield* api.AnswerToolApproval({
                      rolloutId: prompt.rolloutId,
                      toolCallId: prompt.toolCallId,
                      digest: prompt.digest,
                      answer: typeof answer === "string" ? answer : yield* Effect.orDie(answer(prompt))
                    })
                  }
                }
          })
        ),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const chat = yield* api.GetChat({ chatId: workshop.id })
      const sent = yield* posted(
        api.SendMessage({
          chatId: chat.id,
          parentSlotId: chat.activeLeafSlotId,
          branch: false,
          content: `${TRIGGER} go on.`
        })
      )
      const { entry } = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false }))
      const versionId = entry.version.id as VersionId
      yield* eventually(() => finished(events, versionId) !== undefined)
      const transcript = yield* api.GetRunTranscript({ versionId })
      const results = transcript.entries
        .flatMap((e) => (e.role === "toolResult" ? [{ isError: e.isError, text: e.text }] : []))
        .slice(-calls.length)
      assert.lengthOf(results, calls.length)
      return { asked, results, titles, versionId }
    }).pipe(Effect.scoped)
  const beside = (grants: Grants = [], forkId?: ForkId) =>
    api.CreateWorkshop({ attachTo: story.chat.id, ...(forkId ? { attachFork: forkId } : {}), grants })
  /** What the assistant is told of the story's setup. */
  const facts = (workshop: Chat) =>
    reply(workshop, [["get_cast", { chat: story.chat.id }]]).pipe(
      Effect.map(({ results }) => {
        assert.isFalse(results[0]!.isError, results[0]!.text)
        const { text } = results[0]!
        // A script calling the tool gets the same facts, unquoted.
        const script = projectToolOutput({
          callId: "child",
          output: { text, dataOnly: true },
          registerImage: () => undefined
        })
        assert.isTrue(script.ok)
        if (script.ok) assert.deepStrictEqual(JSON.parse(script.result.text), factsIn(text))
        return factsIn(text)
      })
    )
  const mainPrompt = (refId: RefId) =>
    Effect.map(
      api.OpenEditor({ refId }),
      ({ doc }) =>
        (doc as { prompts: ReadonlyArray<{ identifier: string; content: string }> }).prompts.find(
          (p) => p.identifier === "main"
        )!.content
    )
  /** Does this just before the next workshop reply's call at `at`, while that reply runs. */
  const midReply = <E>(at: number, change: Effect.Effect<unknown, E>) => {
    between = { at, run: () => Effect.runPromise(change) }
  }
  /** The next subagent makes these calls, once `after` settles. */
  const subagent = (own: ReadonlyArray<Step>, after: Promise<unknown>) => {
    child = { steps: own, after }
  }
  /** The story's next reply: what was sent, and how it ended. */
  const storyReply = Effect.gen(function* () {
    const before = mock.requests().length
    const now = yield* api.GetChat({ chatId: story.chat.id })
    const { entry } = yield* posted(
      api.Generate({ chatId: now.id, parentSlotId: now.activeLeafSlotId!, branch: false })
    )
    yield* eventually(() => finished(story.events, entry.version.id as VersionId) !== undefined)
    const { status } = finished(story.events, entry.version.id as VersionId)!
    return { sent: JSON.stringify(mock.requests().slice(before)), status, versionId: entry.version.id }
  })
  const storyRequest = Effect.map(storyReply, ({ sent }) => sent)
  return {
    mock,
    api,
    userId,
    story,
    preset,
    change,
    reply,
    midReply,
    subagent,
    beside,
    facts,
    mainPrompt,
    storyReply,
    storyRequest
  }
})

/** A workshop's view beside the story, made as a reply makes it. */
export const sightBeside = (
  f: Effect.Success<typeof besideStory>,
  workshop: Effect.Success<ReturnType<Effect.Success<typeof besideStory>["beside"]>>,
  over: Partial<Reader["Service"]> = {}
) => Effect.map(contextBeside(f, workshop, over), ({ sight }) => sight)

/** What a tool of a reply beside the story is given; `rolloutId` names its run, if it is to write. */
export const contextBeside = (
  f: Effect.Success<typeof besideStory>,
  workshop: Effect.Success<ReturnType<Effect.Success<typeof besideStory>["beside"]>>,
  over: Partial<Reader["Service"]> = {},
  rolloutId = "sight"
) =>
  Effect.gen(function* () {
    const story = yield* f.api.GetChat({ chatId: f.story.chat.id })
    const reader = { ...(yield* Reader), ...over } as Reader["Service"]
    const writer = yield* Writer
    const registries = yield* ExecutionRegistry
    const { userId } = f
    const make = makeLibrarySight({ reader, writer, registries, userId, chatId: workshop.id, rolloutId })
    const context: ToolContext = {
      userId,
      chatId: workshop.id,
      forkId: workshop.currentForkId,
      leafSlotId: workshop.activeLeafSlotId,
      slotId: "unused" as SlotId,
      versionId: "unused" as VersionId,
      rolloutId,
      toolCallId: "call",
      storyAt: { chatId: story.id, forkId: story.currentForkId!, leafSlotId: story.activeLeafSlotId },
      reader,
      writer: toolWriter(writer),
      viewers: null,
      cache: new Map()
    }
    return { ...context, sight: make(context, () => {}) }
  })

/** The user links these books to a preset, in place of any before. */
export const linkBooks = (
  f: Effect.Success<typeof besideStory>,
  refId: RefId,
  books: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }>
) =>
  Effect.gen(function* () {
    const writer = yield* Writer
    const { ref, doc } = yield* f.api.OpenEditor({ refId })
    const { ref: saved } = yield* writer.EditRef({
      userId: f.userId,
      refId,
      doc: { ...doc, lorebooks: books },
      expectedRowVersion: ref.rowVersion,
      message: null,
      commitDraft: null
    })
    return saved
  })
