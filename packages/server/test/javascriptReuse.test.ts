// Saved functions reused across turns, stages and stories (spec/JAVASCRIPT.md §10 JS4), in Mixed and
// JavaScript only: a GM's own function used by another stage a turn later, a Workshop's library
// function pinned by two stories, and hundreds of functions searched and archived. Every function is
// written, changed and called by scripts of real runs; only the model is scripted, on a loopback
// provider. Synthetic data only.
import type { ServerResponse } from "node:http"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { Chat, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { toolDataParts } from "../src/agent/toolData.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, posted, serverLayer } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { chosen, config, type Mode, MODES, names, outcome } from "./support/javascriptSession.ts"
import { completionChunks, type Recorded, sse } from "./support/mockProvider.ts"
import {
  type Api,
  type Body,
  mockProvider,
  parents,
  type Reply,
  stepsEvents,
  task,
  toolCall,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

type StageId = "gm" | "scribe" | "reply"
const WORKSHOP = "workshop"
const PROSE = "The bell tolls once."

/** Who sent a request: a stage by its instructions, the Workshop by its task, else nobody scripted. */
const sender = (body: Body): StageId | typeof WORKSHOP | undefined => {
  const all = JSON.stringify(body.messages)
  return (
    (["gm", "scribe", "reply"] as const).find((id) => all.includes(`STAGE_${id}`)) ??
    (all.includes("Workshop task:") ? WORKSHOP : undefined)
  )
}
const thisTurn = (body: Body) => body.messages.slice(body.messages.findLastIndex((m) => m.role === "user"))

/** A model that runs, for each sender, the scripts it is given, one a request, and then ends its turn. */
const scriptedModel = () => {
  let scripts: Partial<Record<string, ReadonlyArray<string>>> = {}
  let ids = 0
  const handler = (request: Recorded, res: ServerResponse) => {
    const body = request.body as unknown as Body
    const from = sender(body)
    const code = from && scripts[from]?.[toolsDone(thisTurn(body))]
    const next: Reply =
      code !== undefined
        ? { call: { name: "run_js", args: { code }, id: `call_${++ids}` } }
        : from === "gm" || from === "scribe"
          ? { call: { name: "finish_stage", args: {}, id: `call_${++ids}` } }
          : PROSE
    sse(res, typeof next === "string" ? completionChunks([next], {}) : toolCall(next.call, {}))
  }
  return { handler, run: (next: typeof scripts) => void (scripts = next) }
}
type Model = ReturnType<typeof scriptedModel>

/** What each script of the sender's last turn returned, as its model was told. */
const returned = (bodies: ReadonlyArray<Body>, from: string) =>
  toolResults(thisTurn(bodies.findLast((body) => sender(body) === from)!)).map((text) => toolDataParts(text).text)

const nothingAsked = (events: ReadonlyArray<ChatEvent>) =>
  assert.isEmpty(
    stepsEvents(events).flatMap((e) =>
      e.steps.filter((s) => s.kind === "tool" && (s.status === "waiting" || s.approval))
    )
  )

/** A workflow of the game master, who alone has dice, perhaps a scribe with no tool of its own, and a plain Writer. */
const createWorkflow = (api: Api, mode: Mode, stages: ReadonlyArray<StageId>) =>
  api.CreateWorkflow({
    label: "Synthetic",
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
      stages: stages.map((id, at): WorkflowStage => ({
        id,
        name: id,
        enabled: true,
        kind: id === "reply" ? "reply" : "stage",
        after: stages.slice(0, at).slice(-1),
        blocking: true,
        modelSlot: "main",
        presetSlot: "main",
        builtinTools: id === "gm" ? ["roll_dice"] : [],
        toolSlots: [],
        instructions: `STAGE_${id}`,
        handoffs: [],
        ...(id === "reply" ? {} : { javaScript: mode })
      }))
    }
  })

/** A story under the workflow with its first turn played; `play` plays another by the scripts given. */
const story = (
  api: Api,
  mock: { readonly url: string; readonly requests: () => ReadonlyArray<Recorded> },
  model: Model,
  workflow: Effect.Success<ReturnType<typeof createWorkflow>>,
  first: Parameters<Model["run"]>[0],
  before: (chat: Chat) => Effect.Effect<unknown, unknown, Writer> = () => Effect.void
) =>
  Effect.gen(function* () {
    const reader = yield* Reader
    const events: Array<ChatEvent> = []
    const turnOf = (from: number, versionId: VersionId, slotId: SlotId) =>
      Effect.gen(function* () {
        const done = finished(events, versionId)!
        assert.deepStrictEqual([done.status, done.content], ["complete", PROSE], JSON.stringify(done.error))
        nothingAsked(events)
        const bodies = mock
          .requests()
          .slice(from)
          .map((r) => r.body as unknown as Body)
        const writers = bodies.filter((body) => sender(body) === "reply")
        assert.deepStrictEqual(
          writers.map((body) => names(body)),
          [[]],
          "one plain Writer request"
        )
        return { versionId, slotId, bodies }
      })
    let from = mock.requests().length
    model.run(first)
    const { chat, version } = yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
      model: { tools: true, context: 200_000 },
      preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
      events,
      before: (c) =>
        Effect.gen(function* () {
          yield* api.ChangeCast({
            chatId: c.id,
            forkId: c.currentForkId,
            slotId: c.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
          yield* before(c)
        })
    })
    const opening = yield* turnOf(from, version.id, version.slotId)
    let leaf = opening.slotId
    const play = (scripts: Parameters<Model["run"]>[0]) =>
      Effect.gen(function* () {
        from = mock.requests().length
        model.run(scripts)
        const sent = yield* posted(
          api.SendMessage({ chatId: chat.id, parentSlotId: leaf, branch: false, content: "And then?" })
        )
        const { entry } = yield* posted(
          api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false })
        )
        yield* eventually(() => finished(events, entry.version.id) !== undefined)
        leaf = entry.slotId
        return yield* turnOf(from, entry.version.id, entry.slotId)
      })
    /** Each use of a saved function in a reply, by the stage that made it, as its record has it. */
    const uses = (versionId: VersionId) =>
      Effect.gen(function* () {
        const userId = (yield* api.Whoami()).id as UserId
        const { rolloutId } = yield* reader.RolloutMaterial({ userId, versionId })
        const scripts = yield* reader.RolloutScripts({ userId, rolloutId, steps: true })
        return scripts.flatMap(({ scope, details }) =>
          (details?.functions ?? []).map((use) => ({ stage: scope, ...use }))
        )
      })
    return { chat, first: opening, play, uses }
  })

/** A script that saves a function, as a story's own or (from a Workshop) in the library. */
const saving = (tool: "save_function" | "save_library_function", definition: object, more = "expectedRevision: null") =>
  `return (await tools.${tool}({ ...${JSON.stringify({ parameters: { type: "object" }, ...definition })}, ${more} })).data`
const live = <A, E>(
  test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof story>> | Effect.Services<ReturnType<typeof workshop>>>
) => test.pipe(Effect.scoped, Effect.provide(serverLayer(config())))

for (const mode of MODES)
  describe(`saved functions in ${mode === "only" ? "JavaScript only" : "Mixed"}`, () => {
    it.live(
      "a GM saves and revises one unasked; another stage uses the revision next turn, without the GM's dice",
      () =>
        live(
          Effect.gen(function* () {
            const model = scriptedModel()
            const mock = yield* mockProvider(model.handler)
            const api = yield* client()
            const workflow = yield* createWorkflow(api, mode, ["gm", "scribe", "reply"])
            const check = (rule: string, sign: string) => ({
              name: "check",
              description: "The margin over a target.",
              body: `/* ${rule} */ return { margin: args.total ${sign} args.target }`
            })
            const { chat, first, play, uses } = yield* story(api, mock, model, workflow, {
              gm: [
                saving("save_function", check("synthetic-rule-one", "+")),
                `return await fn.check({ total: 17, target: 14 })`,
                saving(
                  "save_function",
                  check("synthetic-rule-two", "-"),
                  `expectedRevision: (await tools.read_function({ name: "check" })).data.revision`
                ),
                saving("save_function", {
                  name: "strike",
                  description: "Rolls against a target.",
                  body: `const { data } = await tools.roll_dice({ expression: "1d20" })
                  return { total: data.total, ...(await fn.check({ total: data.total, target: args.target })) }`
                }),
                `return await fn.check({ total: 17, target: 14 })`
              ]
            })
            const [created, before, revised, , after] = returned(first.bodies, "gm")
            assert.deepStrictEqual([before, after], ['{"margin":31}', '{"margin":3}'])
            const [one, two] = [created!, revised!].map((text) => JSON.parse(text) as { revision: string })
            assert.notStrictEqual(one!.revision, two!.revision)

            const second = yield* play({
              gm: [`return await fn.strike({ target: 10 })`],
              scribe: [
                `return await fn.check({ total: 17, target: 14 })`,
                `return [typeof tools.roll_dice, await fn.strike({ target: 10 }).catch((e) => e.message)]`
              ]
            })
            const rolled = JSON.parse(returned(second.bodies, "gm")[0]!) as { total: number; margin: number }
            assert.strictEqual(rolled.margin, rolled.total - 10)
            const [margin, refused] = returned(second.bodies, "scribe")
            assert.strictEqual(margin, '{"margin":3}')
            const [type, why] = JSON.parse(refused!) as [string, string]
            assert.strictEqual(type, "undefined")
            // Where strike calls the dice, which aren't there for it either: it has its caller's tools.
            assert.strictEqual(why, "TypeError: not a function (fn.strike line 1, column 39)")

            // By the record, every use after the edit ran its exact revision, and the scribe's strike rolled nothing.
            assert.deepStrictEqual(
              (yield* uses(first.versionId)).map((use) => [use.stage, use.name, use.revisionId]),
              [
                ["gm", "check", one!.revision],
                ["gm", "check", two!.revision]
              ]
            )
            const later = yield* uses(second.versionId)
            assert.deepStrictEqual(
              later.map((use) => [use.stage, use.name, use.status, use.callIds.length]),
              [
                ["gm", "strike", "completed", 1],
                ["gm", "check", "completed", 0],
                ["scribe", "check", "completed", 0],
                ["scribe", "strike", "failed", 0]
              ]
            )
            for (const use of later.filter((each) => each.name === "check"))
              assert.strictEqual(use.revisionId, two!.revision)

            // Nobody is sent a source: the first turn has them only in the GM's own calls, the second nowhere.
            for (const body of [...first.bodies, ...second.bodies]) {
              if (sender(body) === "scribe") assert.notInclude(names(body), "roll_dice")
              if (sender(body) !== "reply" && mode === "only")
                assert.sameMembers(names(body), ["run_js", "finish_stage"])
              // Its own calls are left out only for the GM, who wrote them.
              const told = sender(body) === "gm" ? body.messages.filter((m) => m.role !== "assistant") : body.messages
              assert.notMatch(JSON.stringify({ ...body, messages: told }), /synthetic-rule/)
            }
            assert.notMatch(JSON.stringify(second.bodies), /synthetic-rule/)
            const { total } = yield* api.ListBranchFunctions({
              chatId: chat.id,
              forkId: chat.currentForkId,
              status: "active"
            })
            assert.strictEqual(total, 2)
          })
        )
    )

    it.live("a Workshop's library function serves two stories, each at the revision it pinned", () =>
      live(
        Effect.gen(function* () {
          const model = scriptedModel()
          const { mock, api, chat, events } = yield* workshop(model.handler)
          yield* chosen(api, mode)
          /**
           * `library.write` and `library.functions` are at their defaults: the Workshop may change the library,
           * and asks before looking through its functions. The fixture allows the other library classes.
           */
          const work = (content: string, ...scripts: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              model.run({ [WORKSHOP]: scripts })
              const version = yield* outcome(events, yield* task(api, chat, content))
              assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
              nothingAsked(events)
              return returned(parents(mock.requests()), WORKSHOP)
            })
          const toll = (rule: string, strokes: number) => ({
            name: "toll",
            description: "How often the bell tolls.",
            body: `/* ${rule} */ return { strokes: ${strokes} * args.hours }`
          })
          const [made] = yield* work("write it", saving("save_library_function", toll("synthetic-bell-one", 1)))
          const { id, revision } = JSON.parse(made!) as { id: FunctionId; revision: FunctionRevisionId }

          const workflow = yield* createWorkflow(api, mode, ["gm", "reply"])
          const attach = (to: Chat, revisionId: FunctionRevisionId, expectedRevision: FunctionRevisionId | null) =>
            api.ChangeBranchFunction({
              chatId: to.id,
              forkId: to.currentForkId,
              change: { _tag: "Attach", alias: "bell", functionId: id, revisionId, agent: null, expectedRevision }
            })
          const use = { gm: [`return [await fn.bell({ hours: 3 }), typeof tools.save_library_function]`] }
          const open = story(api, mock, model, workflow, use, (c) => attach(c, revision, null))
          const [harbor, chapel] = [yield* open, yield* open]
          for (const { first } of [harbor, chapel])
            assert.deepStrictEqual(returned(first.bodies, "gm"), ['[{"strokes":3},"undefined"]'])

          // The Workshop knows what it made on an earlier turn, so it opens and revises that unasked too.
          const [edited] = yield* work(
            "ring twice",
            saving(
              "save_library_function",
              toll("synthetic-bell-two", 2),
              `id: "${id}", expectedRevision: (await tools.read_library_function({ id: "${id}" })).data.revision`
            )
          )
          const newer = (JSON.parse(edited!) as { revision: FunctionRevisionId }).revision
          assert.notStrictEqual(newer, revision)
          yield* attach(chapel.chat, newer, revision)

          for (const [at, strokes, pinned] of [
            [harbor, 3, revision],
            [chapel, 6, newer]
          ] as const) {
            const turn = yield* at.play(use)
            assert.deepStrictEqual(returned(turn.bodies, "gm"), [`[{"strokes":${strokes}},"undefined"]`])
            assert.deepStrictEqual(
              (yield* at.uses(turn.versionId)).map((one) => [one.name, one.functionId, one.revisionId, one.status]),
              [["bell", id, pinned, "completed"]]
            )
            const { items } = yield* api.ListBranchFunctions({
              chatId: at.chat.id,
              forkId: at.chat.currentForkId,
              status: "active"
            })
            assert.deepStrictEqual(
              items.map((one) => [one.name, one.revisionId, one.updateAvailable]),
              [["bell", pinned, pinned === revision]]
            )
            // Neither story was ever sent a source, of its own revision or the other.
            assert.notMatch(JSON.stringify([at.first.bodies, turn.bodies]), /synthetic-bell/)
          }
        })
      )
    )

    it.live("hundreds are searched and archived by scripts, and a request doesn't grow with them", () =>
      live(
        Effect.gen(function* () {
          const model = scriptedModel()
          const mock = yield* mockProvider(model.handler)
          const api = yield* client()
          const writer = yield* Writer
          const userId = (yield* api.Whoami()).id as UserId
          const workflow = yield* createWorkflow(api, mode, ["gm", "reply"])
          const { chat, first, play } = yield* story(api, mock, model, workflow, {})
          // 200 rules in use and 100 old ones, of which one group is to go.
          for (let i = 0; i < 300; i++)
            yield* writer.ChangeBranchFunction({
              userId,
              chatId: chat.id,
              forkId: chat.currentForkId,
              change: {
                _tag: "Save",
                definition: {
                  name: i < 200 ? `rule_${i}` : `old_${i}`,
                  description: i === 137 ? "Counts the lanterns." : `Synthetic rule. ${"Padding. ".repeat(20)}`,
                  group: i < 200 ? `Set ${i % 20}` : "Old",
                  parameters: { type: "object" },
                  body: `return ${i}`
                },
                expectedRevision: null
              }
            })

          const second = yield* play({
            gm: [
              `return [catalog.search("lanterns"), (await tools.list_functions({ query: "lanterns" })).data]`,
              `let archived = 0
               for (;;) {
                 const { data } = await tools.list_functions({ group: "Old", limit: 50 })
                 if (data.functions.length === 0) return archived
                 for (const { name, revision } of data.functions) {
                   await tools.remove_function({ name, expectedRevision: revision, action: "archive" })
                   archived++
                 }
               }`,
              `return [Object.keys(fn).length, typeof fn.old_250, await fn.rule_137({}), catalog.search("old_250")]`
            ]
          })
          const [found, archived, left] = returned(second.bodies, "gm")
          const [match, listed] = JSON.parse(found!) as [
            string,
            { total: number; functions: ReadonlyArray<{ name: string }> }
          ]
          assert.strictEqual(match, 'fn.rule_137: "Counts the lanterns."')
          assert.deepStrictEqual([listed.total, listed.functions.map((one) => one.name)], [1, ["rule_137"]])
          assert.strictEqual(archived, "100")
          const [count, type, value, gone] = JSON.parse(left!) as [number, string, number, string]
          assert.deepStrictEqual([count, type, value], [200, "undefined", 137])
          assert.notMatch(gone, /fn\.old_/)

          const third = yield* play({
            gm: [
              `const { data } = await tools.list_functions({ status: "archived", query: "old_250" })
               const [{ name, revision }] = data.functions
               return (await tools.remove_function({ name, expectedRevision: revision, action: "restore" })).data.callable`,
              `return [Object.keys(fn).length, await fn.old_250({})]`
            ]
          })
          assert.deepStrictEqual(returned(third.bodies, "gm"), ["true", "[201,250]"])

          // The offer itself: Only's index counts them all and names the first twelve, never an archived one.
          // Mixed has no index, so it names none.
          const [none, all, fewer] = [first, second, third].map(({ bodies }) =>
            bodies.find((body) => sender(body) === "gm")!
          )
          const numbered = (name: string, ids: ReadonlyArray<number>) => ids.map((id) => `${name}_${id}`)
          for (const [body, count, listed] of [
            [all!, "300", numbered("old", [200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211])],
            [fewer!, "200", numbered("rule", [0, 1, 10, 100, 101, 102, 103, 104, 105, 106, 107, 108])]
          ] as const) {
            const sent = JSON.stringify(body)
            assert.isAtMost(sent.length - JSON.stringify(none).length, 1_000)
            assert.deepStrictEqual(
              [
                [...sent.matchAll(/fn \((\d+) saved functions?\)/g)].map((match) => match[1]),
                sent.match(/\b(?:rule|old)_\d+/g) ?? []
              ],
              mode === "only" ? [[count], listed] : [[], []]
            )
          }
        })
      )
    )
  })
