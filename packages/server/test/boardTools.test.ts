// The map tools in real turns (ARCHITECTURE.md "Agent map tools"): a Game Master stage, a Writer
// without tools and a story helper against a scripted loopback provider. Synthetic stories only.
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { publicBoard } from "@dreamspan/shared/boardEngine.ts"
import type { Chat, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { STORY_HELPER } from "@dreamspan/shared/subagents.ts"
import { Effect } from "effect"
import sharp from "sharp"
import { BOARD_EXAMPLE } from "../src/agent/boardHelp.ts"
import { OFFSTAGE } from "../src/agent/boardEdits.ts"
import { boardTools } from "../src/agent/tools/boards.ts"
import type { RolloutTool, ToolContext } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, serverLayer, serverPort, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { stage } from "./support/javaScriptPlanner.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, json, type Recorded, sse } from "./support/mockProvider.ts"
import { type Call, isChild, mockProvider, resume, task, toolCall, toolResults } from "./support/subagentFlow.ts"

type Body = NonNullable<Recorded["body"]>
type Turn = Call | { readonly report: string } | { readonly fail: true }
type Script = (results: ReadonlyArray<string>, body: Body) => Turn

const MAPS = ["read_board", "edit_board", "preview_board", "query_board"]
const toolNames = (body: Body) =>
  ((body as { tools?: ReadonlyArray<{ function: { name: string } }> }).tools ?? []).map((t) => t.function.name)
const textOf = (body: Body) => JSON.stringify(body.messages)
const call = (name: string, args: unknown, id: string): Call => ({ name, args, id })
const finish = (brief: string, more: object = {}) => call("finish_stage", { brief, ...more }, "finish")
const revisionIn = (result: string) => JSON.parse(/Revision: (".*?")/.exec(result)![1]!) as string
const draftIn = (result: string) => /draft-[0-9a-f]{20}/.exec(result)![0]

/** A provider where each kind of request has its own script, told apart by its tools, or by its guidance in scripts. */
const table = Effect.gen(function* () {
  const none: Script = () => ({ report: "Nothing." })
  const scripts = { gm: none, helper: none, writer: "Mira waits at the oak door." }
  const seen: Record<"gm" | "helper" | "writer" | "scribe", Array<Body>> = {
    gm: [],
    helper: [],
    writer: [],
    scribe: []
  }
  const mock = yield* mockProvider((request, res) => {
    const body = request.body!
    const names = toolNames(body)
    const results = toolResults(body.messages as never)
    const kind = isChild(body as never)
      ? "helper"
      : names.includes("edit_board") || (names.includes("run_js") && textOf(body).includes("Keep a map only"))
        ? "gm"
        : names.includes("finish_stage")
          ? "scribe"
          : "writer"
    seen[kind].push(body)
    const turn: Turn =
      kind === "writer"
        ? { report: scripts.writer }
        : kind === "scribe"
          ? call("finish_stage", {}, "finish")
          : scripts[kind](results, body)
    if ("fail" in turn) return json(res, 400, { error: { message: "Synthetic failure" } })
    sse(res, "report" in turn ? completionChunks([turn.report], {}) : toolCall(turn, {}))
  })
  const api = yield* client()
  const reader = yield* Reader
  const userId = (yield* api.Whoami()).id as UserId
  const workflowOf = (stages: ReadonlyArray<WorkflowStage>) =>
    Effect.map(
      api.CreateWorkflow({
        label: "Maps",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [...stages]
        }
      }),
      (workflow) => workflow.id as string
    )
  const play = (ref: string, vision = true, before: Effect.Effect<void> = Effect.void) =>
    generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
      model: { tools: true, vision, context: 200_000 },
      before: (chat) =>
        Effect.andThen(
          before,
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref }
          })
        )
    })
  const next = (played: { readonly chat: Chat; readonly events: Parameters<typeof finished>[0] }, content: string) =>
    Effect.gen(function* () {
      const versionId = yield* task(api, yield* api.GetChat({ chatId: played.chat.id }), content)
      yield* eventually(() => finished(played.events, versionId) !== undefined)
      return finished(played.events, versionId)!
    })
  const maps = (chat: Chat, slotId: SlotId) =>
    reader.GetBoards({ userId, chatId: chat.id, forkId: chat.currentForkId, leafSlotId: slotId })
  return { api, scripts, seen, workflowOf, play, next, maps }
})

const server = (more = {}) => serverLayer(testConfig(more))
const { active: _active, revision: _revision, ...EXAMPLE } = BOARD_EXAMPLE
/** What of the example nobody but the Game Master may read. */
const SECRET = /Guard|guard|hidden from the player|HIDDEN|draft-|Revision/

describe("a Game Master with maps", () => {
  it.live("previews a map it can see, shows it, and plays on it the next turn", () =>
    Effect.gen(function* () {
      const t = yield* table
      t.scripts.gm = (results) =>
        [
          () => call("read_board", { help: true }, "call_1"),
          () => call("preview_board", EXAMPLE, "call_2"),
          () => call("edit_board", { revision: "", draft: draftIn(results[1]!), active: true }, "call_3"),
          () => finish("They reach the chapel.", { include_call_ids: ["call_3"] })
        ][results.length]!()
      const played = yield* t.play("builtin:ttrpg-gm")
      assert.strictEqual(played.version.status, "complete", JSON.stringify(played.version.error))
      for (const name of [...MAPS, "list_assets", "inspect_image"]) assert.include(toolNames(t.seen.gm[0]!), name)
      // Nothing makes images here, and the story's aren't listed on each turn for it.
      assert.notInclude(toolNames(t.seen.gm[0]!), "generate_image")
      assert.notInclude(textOf(t.seen.gm[0]!), "<story_assets>")
      assert.notInclude(textOf(t.seen.gm[0]!), "<story_map>")
      const finishing = (t.seen.gm[0] as { tools: ReadonlyArray<{ function: { name: string } }> }).tools.find(
        (tool) => tool.function.name === "finish_stage"
      )
      assert.include(JSON.stringify(finishing), "put what the next stage needs of it in the brief")
      const [help, preview, saved] = toolResults(t.seen.gm.at(-1)!.messages as never)
      assert.include(help, "[0,0] is A1")
      assert.include(preview, "Player view")
      assert.include(preview, "1 hidden from the player is left out")
      assert.notInclude(textOf(t.seen.gm[1]!), "data:image/png")
      assert.include(textOf(t.seen.gm[2]!), "data:image/png;base64,", "the model is sent the picture")
      assert.include(saved, "The map “Ruined chapel” is now shown: Mira at G10.")

      // The Writer has no tools, and is told what the player sees, no more.
      assert.lengthOf(toolNames(t.seen.writer[0]!), 0)
      const told = textOf(t.seen.writer[0]!)
      assert.include(told, "The map “Ruined chapel” is now shown: Mira at G10.")
      assert.notMatch(told, SECRET)
      const first = yield* t.maps(played.chat, played.version.slotId)
      assert.strictEqual(first.active, "chapel")
      assert.lengthOf(first.boards[0]!.items, EXAMPLE.put.length)
      // Open tabs hear that the state changed, and the cast names the map without its drawing.
      const cast = () =>
        Effect.flatMap(t.api.GetChat({ chatId: played.chat.id }), (chat) =>
          t.api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: chat.activeLeafSlotId })
        )
      const states = () => played.events.filter((event) => event._tag === "State").length
      const before = states()
      assert.isAbove(before, 0)
      assert.deepEqual((yield* cast()).boards, { revision: first.revision, active: "chapel", name: "Ruined chapel" })

      // The next turn: measured, then changed with the revision it read; the same provider ids again.
      t.scripts.gm = (results) =>
        [
          () => call("read_board", {}, "call_1"),
          () => call("query_board", { from: "mira", to: "G7" }, "call_2"),
          () =>
            call(
              "edit_board",
              {
                revision: revisionIn(results[0]!),
                patch: [
                  { id: "door", open: true },
                  { id: "mira", y: 6 },
                  { id: "guard", x: 8 }
                ]
              },
              "call_3"
            ),
          () => call("edit_board", { revision: revisionIn(results[0]!), patch: [{ id: "mira", y: 5 }] }, "call_4"),
          // What it read and measured is asked for too: neither may reach the Writer.
          () => finish("The door gives way.", { include_call_ids: ["call_1", "call_2", "call_3"] })
        ][results.length]!()
      const second = yield* t.next(played, "I force the door and step in.")
      const [read, measured, moved, stale] = toolResults(t.seen.gm.at(-1)!.messages as never)
      assert.include(read, "- guard: token “Guard” J4 [9,3] HIDDEN")
      assert.include(measured, "15 ft in a straight line")
      assert.include(measured, "Sight is blocked by door “Oak door”")
      assert.include(moved, "Oak door at G9 opened; Mira moved G10 → G7.")
      // Only the stage with the map tools is reminded, by the map's name alone, after the history.
      const opening = t.seen.gm.findLast((body) => toolResults(body.messages as never).length === 0)!
      const last = (opening.messages as ReadonlyArray<{ content: unknown }>).at(-1)!
      const reminder = "<story_map>The player sees the map “Ruined chapel”. Its state is in read_board.</story_map>"
      assert.include(JSON.stringify(last.content), reminder)
      assert.strictEqual(textOf(opening).split("<story_map>").length, 2)
      for (const body of [t.seen.writer.at(-1)!, t.seen.scribe.at(-1)!]) assert.notInclude(textOf(body), "<story_map>")
      const next = textOf(t.seen.writer.at(-1)!)
      assert.include(next, "Oak door at G9 opened; Mira moved G10 → G7.")
      assert.notMatch(next, /read_board|query_board|straight line/)
      assert.include(stale, "The maps changed since that revision")
      assert.notMatch(textOf(t.seen.writer.at(-1)!), SECRET)
      const items = (yield* t.maps(played.chat, second.slotId)).boards[0]!.items
      assert.include(
        items.find((i) => i.id === "guard"),
        { x: 8, hidden: true }
      )
      assert.strictEqual(items.find((i) => i.id === "mira")!.y, 6)
      assert.isAbove(states(), before)
      const shown = (yield* cast()).boards
      assert.include(shown, { active: "chapel", name: "Ruined chapel" })
      assert.notStrictEqual(shown!.revision, first.revision)
      // Each message keeps its own.
      assert.deepEqual(yield* t.maps(played.chat, played.version.slotId), first)
    }).pipe(Effect.scoped, Effect.provide(server()))
  )

  it.live("finds the art it was given, makes more with a bound image model, and builds the map on it", () =>
    Effect.gen(function* () {
      const picture = (background: string) =>
        Effect.promise(() =>
          sharp({ create: { width: 70, height: 50, channels: 3, background } })
            .png()
            .toBuffer()
        )
      const made = (yield* picture("#446688")).toString("base64")
      const images = yield* mockProvider((_request, res) => json(res, 200, { data: [{ b64_json: made }] }))
      const t = yield* table
      let plan = ""
      const setUp = Effect.gen(function* () {
        const port = yield* serverPort
        const bytes = new Uint8Array(yield* picture("#886644"))
        const sent = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/chat-backgrounds?name=Keep%20floor%20plan`, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: bytes
          }).then((response) => response.json() as Promise<{ mediaId: string }>)
        )
        plan = sent.mediaId
        const connection = yield* t.api.CreateConnection({
          kind: "openai-chat",
          settings: {
            name: "Images",
            baseUrl: `${images.url}/v1`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const model = yield* t.api.AddUserModel({
          connectionId: connection.id,
          key: "gpt-image-1",
          overrides: { imageGen: true, imageOnly: true }
        })
        yield* t.api.SetSlotToolBinding({
          scopeKey: slotScopeKey("builtin:ttrpg-gm", "builtin", "tool", "images"),
          items: [{ kind: "image_model", connection: connection.id, model: model.id }]
        })
      })
      const background = (results: ReadonlyArray<string>) =>
        /"mediaId":\s*"([^"]+)"|mediaId="?([\w-]+)/.exec(results[2]!)
      t.scripts.gm = (results) =>
        [
          () => call("list_assets", { kind: "background" }, "call_1"),
          () => call("inspect_image", { media_id: plan }, "call_2"),
          () => call("generate_image", { prompt: "A ruined keep from above, no figures" }, "call_3"),
          () => {
            const found = background(results)!
            const mediaId = found[1] ?? found[2]
            return call("preview_board", { ...EXAMPLE, set: { ...EXAMPLE.set, background: { mediaId } } }, "call_4")
          },
          () => call("edit_board", { revision: "", draft: draftIn(results[3]!), active: true }, "call_5"),
          () => finish("They reach the keep.", { include_call_ids: ["call_4"] })
        ][results.length]!()
      const played = yield* t.play("builtin:ttrpg-gm", true, Effect.orDie(setUp) as Effect.Effect<void>)
      assert.strictEqual(played.version.status, "complete", JSON.stringify(played.version.error))
      const results = toolResults(t.seen.gm.at(-1)!.messages as never)
      assert.include(results[0], "Keep floor plan")
      assert.include(results[0], plan)
      assert.include(toolNames(t.seen.gm[0]!), "generate_image")
      assert.notInclude(textOf(t.seen.gm[0]!), "<story_assets>")
      assert.include(textOf(t.seen.gm[2]!), "data:image/png;base64,", "it is shown the art it was given")
      assert.lengthOf(images.requests(), 1)
      assert.notInclude(results[3], "couldn't be drawn")
      const [board] = (yield* t.maps(played.chat, played.version.slotId)).boards
      assert.isString(board!.background?.mediaId)
      assert.notStrictEqual(board!.background!.mediaId, plan)
      assert.include(results[2], board!.background!.mediaId)
      assert.lengthOf(toolNames(t.seen.writer[0]!), 0)
      assert.notMatch(textOf(t.seen.writer[0]!), SECRET)
    }).pipe(Effect.scoped, Effect.provide(server()))
  )

  it.live("without vision gets positions instead of a picture, and an offstage change isn't handed on", () =>
    Effect.gen(function* () {
      const t = yield* table
      t.scripts.gm = (results) =>
        [
          () => call("preview_board", { ...EXAMPLE, view: "gm" }, "a"),
          () => call("edit_board", { revision: "", ...EXAMPLE }, "b"),
          () => finish("Rain.", { include_call_ids: ["b"] })
        ][results.length]!()
      const played = yield* t.play("builtin:ttrpg-gm", false)
      assert.strictEqual(played.version.status, "complete", JSON.stringify(played.version.error))
      const [preview, saved] = toolResults(t.seen.gm.at(-1)!.messages as never)
      assert.include(preview, "This model can't see pictures")
      assert.include(preview, "- guard: token “Guard” J4 [9,3] HIDDEN")
      assert.isTrue(saved!.startsWith(OFFSTAGE))
      assert.include(saved, "not shown")
      assert.notInclude(textOf(t.seen.gm.at(-1)!), "data:image")
      const told = textOf(t.seen.writer[0]!)
      assert.include(told, "Rain.")
      assert.notMatch(told, SECRET)
      assert.notMatch(told, /chapel/)
    }).pipe(Effect.scoped, Effect.provide(server()))
  )

  it.live("does the same from one script, seeing the picture and handing on only what shows", () =>
    Effect.gen(function* () {
      const t = yield* table
      yield* t.api.ChangeGenerationDefaults({ change: { javaScript: "only" } })
      const code = `
        const made = await tools.preview_board(${JSON.stringify(EXAMPLE)})
        showImage(made.images[0].handle)
        const { data } = await tools.read_board({})
        const saved = await tools.edit_board({ revision: data.revision, draft: made.data.draft, active: true })
        const way = await tools.query_board({ from: "mira", to: [6, 6] })
        const moved = await tools.edit_board({ revision: saved.data.revision, patch: [{ id: "guard", x: 8 }] })
        return { clear: way.data.clear, blockers: way.data.blockers, moved: moved.data.change, maps: await tools.read_board({}) }`
      t.scripts.gm = (results) =>
        results.length === 0
          ? call("run_js", { code }, "script")
          : finish("The chapel stands open.", { include_call_ids: ["script"] })
      const played = yield* t.play("builtin:ttrpg-gm")
      assert.strictEqual(played.version.status, "complete", JSON.stringify(played.version.error))
      const last = t.seen.gm.at(-1)!
      assert.notInclude(toolNames(last), "edit_board")
      const [result] = toolResults(last.messages as never)
      assert.include(result, "&quot;blockers&quot;:[&quot;door&quot;]")
      assert.include(result, OFFSTAGE)
      assert.include(textOf(last), "data:image/png;base64,")
      const told = textOf(t.seen.writer[0]!)
      assert.include(told, "is now shown: Mira at G10.")
      assert.notInclude(told, OFFSTAGE)
      assert.notMatch(told, SECRET)
      const items = (yield* t.maps(played.chat, played.version.slotId)).boards[0]!.items
      assert.strictEqual(items.find((i) => i.id === "guard")!.x, 8)
    }).pipe(Effect.scoped, Effect.provide(server({ javaScriptTools: true })))
  )

  it.live("keeps a draft through a stopped stage's Resume, and two stages' equal call ids apart", () =>
    Effect.gen(function* () {
      const t = yield* table
      const ref = yield* t.workflowOf([
        stage({ id: "gm", builtinTools: MAPS, handoffs: [{ to: "reply", mode: "optional" }] }),
        stage({ id: "reply", after: ["gm"] }),
        stage({ id: "after", after: ["reply"], builtinTools: MAPS })
      ])
      let broken = true
      t.scripts.gm = (results, body) => {
        if (textOf(body).includes("STAGE_after"))
          return results.length === 0
            ? call("read_board", {}, "call_0")
            : results.length === 1
              ? call("edit_board", { revision: revisionIn(results[0]!), patch: [{ id: "mira", x: 5 }] }, "call_1")
              : call("finish_stage", {}, "finish")
        if (results.length === 0) return call("preview_board", EXAMPLE, "call_0")
        if (results.length === 1)
          return broken
            ? { fail: true }
            : call("edit_board", { revision: "", draft: draftIn(results[0]!), active: true }, "call_1")
        return finish("Go on.")
      }
      const played = yield* t.play(ref)
      assert.notStrictEqual(played.version.status, "complete")
      assert.lengthOf((yield* t.maps(played.chat, played.version.slotId)).boards, 0)
      broken = false
      const resumed = yield* resume(t.api, played.chat, played.version.id)
      yield* eventually(() => finished(played.events, resumed) !== undefined)
      const version = finished(played.events, resumed)!
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      const set = yield* t.maps(played.chat, version.slotId)
      assert.strictEqual(set.active, "chapel")
      // The later stage's change too: its call_1 wasn't taken for the first stage's.
      assert.strictEqual(set.boards[0]!.items.find((i) => i.id === "mira")!.x, 5)
      assert.lengthOf(
        t.seen.gm.filter(
          (body) => textOf(body).includes("STAGE_gm") && toolResults(body.messages as never).length === 0
        ),
        1,
        "the preview wasn't made again"
      )
    }).pipe(Effect.scoped, Effect.provide(server()))
  )
})

describe("a map made by the story helper", () => {
  it.live("is previewed in the helper's own run and saved by its parent from the reference alone", () =>
    Effect.gen(function* () {
      const t = yield* table
      const ref = yield* t.workflowOf([
        stage({ id: "gm", builtinTools: [...MAPS, STORY_HELPER], handoffs: [{ to: "reply", mode: "optional" }] }),
        stage({ id: "reply", after: ["gm"] })
      ])
      t.scripts.helper = (results) =>
        results.length === 0
          ? call("preview_board", EXAMPLE, "call_1")
          : { report: `The chapel is ready: ${draftIn(results[0]!)}. One guard is hidden.` }
      t.scripts.gm = (results) =>
        results.length === 0
          ? call(STORY_HELPER, { task: "Make a map of the ruined chapel and report its draft." }, "call_1")
          : results.length === 1
            ? call("edit_board", { revision: "", draft: draftIn(results[0]!), active: true }, "call_2")
            : finish("They arrive.", { include_call_ids: ["call_1"] })
      const played = yield* t.play(ref)
      assert.strictEqual(played.version.status, "complete", JSON.stringify(played.version.error))
      const offered = toolNames(t.seen.helper[0]!)
      assert.includeMembers(offered, ["read_board", "preview_board", "query_board"])
      assert.notInclude(offered, "edit_board")
      assert.include(textOf(t.seen.helper[1]!), "data:image/png;base64,", "the helper sees it")
      const parent = textOf(t.seen.gm.at(-1)!)
      assert.notInclude(parent, "data:image")
      assert.notInclude(parent, "#6d7067", "the drawing never passed through the parent")
      const set = yield* t.maps(played.chat, played.version.slotId)
      assert.strictEqual(set.active, "chapel")
      assert.lengthOf(set.boards[0]!.items, EXAMPLE.put.length)
      assert.notMatch(textOf(t.seen.writer[0]!), SECRET)

      // Nobody else's run can save it: another chat's, or the same chat's next turn.
      const draft = draftIn(textOf(t.seen.helper[1]!))
      t.scripts.gm = (results) =>
        results.length === 0
          ? call("read_board", {}, "a")
          : results.length === 1
            ? call("edit_board", { revision: revisionIn(results[0]!), draft }, "b")
            : finish("No.")
      yield* t.next(played, "Again.")
      assert.include(toolResults(t.seen.gm.at(-1)!.messages as never)[1], `There is no draft ${draft}`)
      yield* t.play(ref)
      assert.include(toolResults(t.seen.gm.at(-1)!.messages as never)[1], `There is no draft ${draft}`)
    }).pipe(Effect.scoped, Effect.provide(server()))
  )
})

describe("a story helper that writes no usable report", () => {
  it.live("leaves its parent the reference of its own last preview", () =>
    Effect.gen(function* () {
      const t = yield* table
      const ref = yield* t.workflowOf([
        stage({ id: "gm", builtinTools: [...MAPS, STORY_HELPER], handoffs: [{ to: "reply", mode: "optional" }] }),
        stage({ id: "reply", after: ["gm"] })
      ])
      // The first works until its last request, which has no tools; the second one's request fails.
      t.scripts.helper = (results, body) =>
        textOf(body).includes("SECOND")
          ? results.length === 0
            ? call("preview_board", { ...EXAMPLE, board: "crypt" }, "call_1")
            : { fail: true }
          : toolNames(body).length === 0
            ? { report: "I ran out of steps." }
            : results.length === 0
              ? call("preview_board", EXAMPLE, "call_1")
              : call(
                  "preview_board",
                  { draft: draftIn(results.at(-1)!), patch: [{ id: "mira", x: results.length }] },
                  `call_${results.length + 1}`
                )
      t.scripts.gm = (results) =>
        [
          () => call(STORY_HELPER, { task: "Draw the chapel." }, "call_1"),
          () => call(STORY_HELPER, { task: "SECOND: draw the crypt." }, "call_2"),
          () => call("edit_board", { revision: "", draft: draftIn(results[0]!), active: true }, "call_3"),
          () => finish("They arrive.", { include_call_ids: ["call_1", "call_2"] })
        ][results.length]!()
      const played = yield* t.play(ref)
      assert.strictEqual(played.version.status, "complete", JSON.stringify(played.version.error))
      const [first, second] = toolResults(t.seen.gm.at(-1)!.messages as never)
      const previews = toolResults(
        t.seen.helper.findLast((body) => !textOf(body).includes("SECOND"))!.messages as never
      )
      assert.isAbove(previews.length, 2)
      assert.include(first, "I ran out of steps.")
      assert.include(first, `board chapel, reference ${draftIn(previews.at(-1)!)}`)
      assert.include(second, "It failed")
      assert.include(second, "board crypt, reference draft-")
      assert.notInclude(second, draftIn(first!))
      const [saved] = (yield* t.maps(played.chat, played.version.slotId)).boards
      assert.strictEqual(saved!.items.find((item) => item.id === "mira")!.x, previews.length - 1)
      // The helper is told about maps, and so is the stage that may ask it.
      assert.include(textOf(t.seen.helper[0]!), "For a task to prepare a map")
      assert.include(JSON.stringify(t.seen.gm[0]), "It can also prepare a map")
      assert.notMatch(textOf(t.seen.writer[0]!), SECRET)
    }).pipe(Effect.scoped, Effect.provide(server()))
  )
})

describe("who may do what with the maps", () => {
  it.live("a character with its own view, a stale draft, another user and a foreign picture", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const t = yield* table
      t.scripts.gm = (results) =>
        results.length === 0
          ? call("edit_board", { revision: "", ...EXAMPLE, active: true }, "a")
          : results.length === 1
            ? call(
                "edit_board",
                { revision: revisionIn(results[0]!), board: "lair", set: { name: "Lair", width: 5, height: 5 } },
                "b"
              )
            : finish("Go.")
      const { chat, version } = yield* t.play("builtin:ttrpg-gm")
      const reader = yield* Reader
      const writer = yield* Writer
      const registry = yield* ExecutionRegistry
      const userId = (yield* t.api.Whoami()).id as UserId
      for (const tool of boardTools) assert.isDefined(registry.rolloutTools.get(tool.id))
      const [rows] = yield* fixtureSql(config.dataDir, [
        { sql: "SELECT rollout_id AS id FROM versions WHERE id = ?", params: [version.id] }
      ])
      const rolloutId = rows![0]!.id as string
      // As if the turn were still going: a finished one can't change anything.
      yield* fixtureSql(config.dataDir, [
        { sql: "UPDATE rollouts SET status = 'running' WHERE id = ?", params: [rolloutId] }
      ])
      let calls = 0
      const use = (name: string, args: unknown, more: Partial<ToolContext> = {}) =>
        (boardTools.find((tool) => tool.id === name) as unknown as RolloutTool<unknown>).execute(
          {
            userId,
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: version.slotId,
            versionId: version.id as VersionId,
            rolloutId,
            toolCallId: `direct-${calls++}`,
            viewers: null,
            reader,
            writer,
            cache: new Map(),
            ...more
          } as unknown as ToolContext,
          args
        )
      const character = { viewers: ["mira"] }

      const seen = yield* use("read_board", {}, character)
      const whole = yield* use("read_board", {})
      assert.notMatch(seen.text, /Guard|lair/i)
      assert.match(whole.text, /Guard[\s\S]*|lair/i)
      const board = (whole.data as { board: Parameters<typeof publicBoard>[0] }).board
      assert.deepEqual((seen.data as { board: unknown }).board, publicBoard(board))
      const { revision } = whole.data as { revision: string }
      for (const [name, args] of [
        ["read_board", { board: "lair" }],
        ["edit_board", { revision, patch: [{ id: "mira", x: 1 }] }],
        ["preview_board", { patch: [{ id: "mira", x: 1 }] }],
        ["query_board", { from: "mira", to: "guard" }]
      ] as const)
        assert.isTrue((yield* use(name, args, character)).isError, name)
      assert.isUndefined((yield* use("read_board", {}, { ...character, stageId: "gm" })).isError)

      // A draft of the map as it was can't undo what was saved since.
      const preview = yield* use("preview_board", { patch: [{ id: "altar", x: 7 }] })
      const { draft } = preview.data as { draft: string }
      const again = yield* use("preview_board", { patch: [{ id: "altar", x: 7 }] })
      assert.strictEqual((again.data as { draft: string }).draft, draft)
      // The last preview is the last one asked for, also when it was made before.
      const other = yield* use("preview_board", { patch: [{ id: "altar", x: 8 }] })
      const last = () => reader.LastBoardDraft({ userId, rolloutId })
      assert.deepEqual(yield* last(), { ref: (other.data as { draft: string }).draft, board: "chapel" })
      yield* use("preview_board", { patch: [{ id: "altar", x: 7 }] })
      assert.deepEqual(yield* last(), { ref: draft, board: "chapel" })
      const moved = yield* use("edit_board", { revision, patch: [{ id: "mira", x: 5 }] })
      const now = (moved.data as { revision: string }).revision
      assert.include((yield* use("edit_board", { revision: now, draft })).text, "changed after that draft was made")

      // The run's own receipts don't answer with a draft, and another user has no way to one.
      assert.isNull(yield* reader.RolloutToolReceipt({ userId, rolloutId, toolCallId: draft }))
      assert.isNull(yield* reader.GetBoardDraft({ userId: "someone-else" as UserId, rolloutId, ref: draft }))
      assert.strictEqual(
        (yield* Effect.flip(
          writer.SaveBoardDraft({ userId: "someone-else" as UserId, rolloutId, ref: draft, draft: "{}" })
        ))._tag,
        "NotFound"
      )
      let full = again
      for (let x = 0; x < 14 && full.isError !== true; x++)
        for (const y of [3, 4]) full = yield* use("preview_board", { patch: [{ id: "altar", x, y }] })
      assert.include(full.text, "This run has made 16 map drafts")
      const picture = yield* use("edit_board", { revision: now, set: { background: { mediaId: "not-mine" } } })
      assert.include(picture.text, "There is no image not-mine")
      assert.isTrue(picture.isError)
      const [events] = yield* fixtureSql(config.dataDir, [
        { sql: "SELECT count(*) AS n FROM rollout_effects WHERE rollout_id = ?", params: [rolloutId] }
      ])
      assert.strictEqual(events![0]!.n, 0, "a draft is no change anyone is shown")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
