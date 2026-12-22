// The images a script chose, in the session's own loop (spec/JAVASCRIPT.md §§4, 6, 7, 10): when they
// are first shown, and when a Resume answers the call from its receipt. The real server, runtime,
// journal, media storage, `inspect_image` and MCP client; the provider and the MCP server are local,
// the pictures synthetic.
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot, builtinToolSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { Effect, Exit, Fiber } from "effect"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import sharp from "sharp"
import { stillAllowed } from "../src/agent/approvals.ts"
import { capabilityDefaults, workshopCapabilities } from "../src/agent/capabilities.ts"
import { detachedGrant } from "../src/agent/detachedWork.ts"
import type { AgentRun } from "../src/agent/session.ts"
import { TOOL_DATA_NOTICE, toolDataParts } from "../src/agent/toolData.ts"
import type { RolloutTool } from "../src/agent/tools.ts"
import { Reader } from "../src/db/Database.ts"
import { mediaPath } from "../src/db/media.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { storeMedia } from "../src/importer/mediaFiles.ts"
import { client, serverLayer } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually, generateReply } from "./support/generation.ts"
import { chosen, config, names, offerTool, outcome, run, turns } from "./support/javascriptSession.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, type Recorded, sse } from "./support/mockProvider.ts"
import {
  type Api,
  type Body,
  completions,
  cutAfterCall,
  gate,
  mockProvider,
  parents,
  resume,
  task,
  toolCall,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

const picture = (color: string) =>
  Effect.promise(() =>
    sharp({ create: { width: 4, height: 4, channels: 3, background: color } })
      .png()
      .toBuffer()
  )
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
/** The pictures a request sends, in order. */
const sentImages = (body: Body) =>
  [...JSON.stringify(body.messages).matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g)].map((found) => found[1])
const scriptResult = (body: Body) => toolResults(body.messages).at(-1)!

/** A tool that gives a picture it didn't save, and counts how often it was called. */
const camera = (shoot: () => Uint8Array, extra: Partial<RolloutTool> = {}) => {
  const calls: Array<string> = []
  const tool = {
    source: import.meta.url,
    id: "camera",
    label: "Took a picture",
    description: "Takes a picture.",
    effect: "read",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    summarize: () => "",
    execute: (context: { readonly toolCallId: string }) =>
      Effect.sync(() => {
        calls.push(context.toolCallId)
        return { text: "A picture.", images: [{ data: base64(shoot()), mimeType: "image/png" }] }
      }),
    ...extra
  } as unknown as RolloutTool
  return { tool, calls }
}

/** What the next run's model and host are like. */
interface Control {
  vision: boolean
  change: (agent: AgentRun) => Partial<AgentRun>
}
const controlled = Effect.gen(function* () {
  const control: Control = { vision: true, change: () => ({}) }
  const registry = yield* ExecutionRegistry
  const strategy = registry.replyStrategies.get("agent")!
  yield* registry.replyStrategies.register({
    ...strategy,
    run: (input) => {
      const { agent, generation } = input
      if (!agent || !generation.model) return strategy.run(input)
      return strategy.run({
        ...input,
        generation: { ...generation, model: { ...generation.model, vision: control.vision } },
        agent: { ...agent, ...control.change(agent) }
      })
    }
  })
  return control
})

/** A server whose tools answer with this picture, on in workshops. */
const atlas = (map: Uint8Array) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("maps"), fakeTool("legend")] })),
      (s) => Effect.promise(() => s.close())
    )
    server.state.call = () =>
      Promise.resolve({ content: [{ type: "image", data: base64(map), mimeType: "image/png" }] })
    const connect = (api: Api) =>
      Effect.gen(function* () {
        const { connection } = yield* api.CreateMcpConnection({
          settings: { name: "Atlas", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 30 }
        })
        server.reset()
        yield* api.SetMcpUse({ connectionId: connection.id, workshops: true })
        return connection
      })
    return { connect, calls: () => server.methods().filter((m) => m === "tools/call").length }
  })
/** A picture in the account's library. */
const inLibrary = (dataDir: string, userId: string, id: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    yield* storeMedia(dataDir, sha256, bytes)
    yield* fixtureSql(dataDir, [
      {
        sql: `INSERT INTO media_assets(id,sha256,mime,width,height,byte_size,path,created_at)
          VALUES(?,?,'image/png',4,4,?,?,1)`,
        params: [id, sha256, bytes.byteLength, mediaPath(sha256)]
      },
      { sql: "INSERT INTO media_refs(media_id,owner_user_id) VALUES(?,?)", params: [id, userId] }
    ])
  })

describe("the images a script chose, in a workshop", () => {
  it.live(
    "come back from its receipt each time, less those that may not be seen now",
    () => {
      const settings = config()
      return Effect.gen(function* () {
        const [photo, map, portrait] = yield* Effect.all([picture("blue"), picture("red"), picture("green")])
        const control = yield* controlled
        const cam = camera(() => photo, { capability: "library.write" })
        yield* offerTool(cam.tool)
        const held = gate()
        const { api, chat, events, mock } = yield* workshop(
          turns(
            run(`
            const shots = await tools.camera({})
            const maps = await tools.mcp_atlas_maps({})
            const found = await tools.inspect_image({ media_id: "portrait" })
            for (const from of [shots, maps, found]) showImage(from.images[0].handle)
            return "<b>three</b>"`),
            () => held.promise.then(() => "Done.")
          )
        )
        const server = yield* atlas(map)
        const connection = yield* server.connect(api)
        yield* inLibrary(settings.dataDir, (yield* api.Whoami()).id, "portrait", portrait)
        yield* chosen(api, "mixed")

        /** The request after the script's result, once its run is stopped and that result is lost again. */
        const lost = <E, R>(start: Effect.Effect<VersionId, E, R>, requests: number) =>
          Effect.gen(function* () {
            const versionId = yield* start
            yield* eventually(() => parents(mock.requests()).length === requests)
            yield* api.StopGeneration({ versionId })
            yield* outcome(events, versionId)
            yield* cutAfterCall(settings.dataDir, versionId, "outer")
            return { versionId, body: parents(mock.requests()).at(-1)! }
          })
        const first = yield* lost(task(api, chat, "look"), 2)
        let last = first
        const again = Effect.gen(function* () {
          last = yield* lost(resume(api, chat, last.versionId), parents(mock.requests()).length + 1)
          return last.body
        })
        const text = scriptResult(first.body)
        assert.include(text, "&lt;b&gt;three&lt;/b&gt;")
        const all = [photo, map, portrait].map(base64)
        assert.deepStrictEqual(sentImages(first.body), all, text)

        // The same bytes and images, however often its result is lost.
        for (const time of ["once more", "and again"]) {
          const body = yield* again
          assert.strictEqual(scriptResult(body), text, time)
          assert.deepStrictEqual(sentImages(body), all, time)
        }

        const revision = (yield* api.ListMcpConnections()).find((c) => c.id === connection.id)!.catalogRevision
        const maps = (on: boolean) => ({
          connectionId: connection.id,
          tools: { choices: { maps: { on } }, reviewedRevision: revision }
        })
        const grant = (mode: "allow" | "off") =>
          api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode })
        const without = (n: number) =>
          `Of the 3 images this script chose, image ${n} isn't shown now: it is no longer available.`
        const cases: ReadonlyArray<
          readonly [
            string,
            Effect.Effect<unknown, unknown>,
            Effect.Effect<unknown, unknown>,
            ReadonlyArray<string>,
            string
          ]
        > = [
          [
            "a model without vision",
            Effect.sync(() => (control.vision = false)),
            Effect.sync(() => (control.vision = true)),
            [],
            "The 3 images this script chose aren't shown now: this model does not accept images."
          ],
          [
            "the server turned off",
            api.SetMcpUse({ connectionId: connection.id, workshops: false }),
            api.SetMcpUse({ connectionId: connection.id, workshops: true }),
            [all[0]!, all[2]!],
            without(2)
          ],
          [
            "the server's tool turned off",
            api.SetMcpUse(maps(false)),
            api.SetMcpUse(maps(true)),
            [all[0]!, all[2]!],
            without(2)
          ],
          [
            "permissions that can't be read",
            Effect.sync(
              () =>
                (control.change = (agent) => ({
                  reader: { ...agent.reader, WorkshopGrants: () => Effect.die("synthetic") }
                }))
            ),
            Effect.sync(() => (control.change = () => ({}))),
            [all[2]!],
            "Of the 3 images this script chose, images 1 and 2 aren't shown now: they couldn't be loaded."
          ],
          ["a capability turned off", grant("off"), grant("allow"), [all[1]!, all[2]!], without(1)],
          [
            "a tool that left the run",
            Effect.sync(() => (control.change = (agent) => ({ tools: agent.tools.filter((t) => t.id !== "camera") }))),
            Effect.sync(() => (control.change = () => ({}))),
            [all[1]!, all[2]!],
            without(1)
          ],
          [
            "the run's host",
            Effect.sync(
              () =>
                (control.change = () => ({
                  scriptHost: { imageAllowed: ({ tool }) => Effect.succeed(tool !== "inspect_image") }
                }))
            ),
            Effect.sync(() => (control.change = () => ({}))),
            [all[0]!, all[1]!],
            without(3)
          ]
        ]
        for (const [what, take, give, left, why] of cases) {
          yield* take
          const body = yield* again
          assert.deepStrictEqual(sentImages(body), [...left], what)
          const { text: said, frame } = toolDataParts(scriptResult(body))
          assert.strictEqual(said, "<b>three</b>", what)
          assert.include(frame, why, what)
          assert.lengthOf(scriptResult(body).split(TOOL_DATA_NOTICE), 2, what)
          yield* give
        }
        // All of it back: a refusal then took nothing from the record. Then one is really gone.
        const back = yield* again
        assert.strictEqual(scriptResult(back), text)
        assert.deepStrictEqual(sentImages(back), all)
        yield* fixtureSql(settings.dataDir, [
          { sql: "DELETE FROM media_refs WHERE media_id = 'portrait'" },
          { sql: "DELETE FROM media_assets WHERE id = 'portrait'" }
        ])
        const gone = yield* again
        assert.deepStrictEqual(sentImages(gone), all.slice(0, 2))
        assert.include(toolDataParts(scriptResult(gone)).frame, without(3))

        // No receipt ran anything again.
        assert.lengthOf(cam.calls, 1)
        assert.strictEqual(server.calls(), 1)
        held.open()
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    },
    120_000
  )

  it.live(
    "come from a shared file a saved function read, while that share still gives it",
    () => {
      const settings = config()
      return Effect.gen(function* () {
        const cave = yield* picture("red")
        const held = gate()
        const saved = {
          name: "chart",
          description: "Synthetic.",
          parameters: { type: "object" },
          body: `return (await tools.read_file({ path: "/files/Shared/wren/Maps/cave.png" })).images[0].handle`,
          expectedRevision: null
        }
        const { api, chat, events, mock } = yield* workshop(
          turns(
            run(`await tools.save_function(${JSON.stringify(saved)}); return "saved"`, "save"),
            run(`showImage(await fn.chart({})); return "one"`),
            () => held.promise.then(() => "Done.")
          )
        )
        const folder = join(settings.dataDir, "files", "wren", "Maps")
        const file = join(folder, "cave.png")
        mkdirSync(folder, { recursive: true })
        writeFileSync(file, cave)
        const { ino, dev, birthtimeMs } = statSync(folder)
        yield* fixtureSql(settings.dataDir, [
          { sql: "INSERT INTO users(id,handle,display_name,role,created_at) VALUES('wren','wren','Wren','user',1)" },
          {
            sql: `INSERT INTO file_shares(id,owner_user_id,path,inode,device,birth_ms,grantee_user_id,mode,created_at)
              VALUES('share','wren','/files/Maps',?,?,?,?,'view',1)`,
            params: [ino, dev, birthtimeMs > 0 ? birthtimeMs : null, (yield* api.Whoami()).id]
          }
        ])
        const suspended = (at: number | null) =>
          fixtureSql(settings.dataDir, [{ sql: "UPDATE file_shares SET suspended_at=?", params: [at] }])
        yield* chosen(api, "only")

        let last = yield* task(api, chat, "look")
        yield* eventually(() => parents(mock.requests()).length === 3)
        const live = parents(mock.requests()).at(-1)!
        assert.strictEqual(toolDataParts(scriptResult(live)).text, "one", scriptResult(live))
        assert.deepStrictEqual(sentImages(live), [base64(cave)], scriptResult(live))
        const again = Effect.gen(function* () {
          yield* api.StopGeneration({ versionId: last })
          yield* outcome(events, last)
          yield* cutAfterCall(settings.dataDir, last, "outer")
          const sent = parents(mock.requests()).length
          last = yield* resume(api, chat, last)
          yield* eventually(() => parents(mock.requests()).length === sent + 1)
          return parents(mock.requests()).at(-1)!
        })
        const back = (body: Body, when: string) => {
          assert.strictEqual(scriptResult(body), scriptResult(live), when)
          assert.deepStrictEqual(sentImages(body), [base64(cave)], when)
        }
        const missing = (body: Body, why: string) => {
          assert.isEmpty(sentImages(body), why)
          const { text, frame } = toolDataParts(scriptResult(body))
          assert.strictEqual(text, "one", why)
          assert.include(frame, `The image this script chose isn't shown now: ${why}.`)
        }
        back(yield* again, "from its receipt")
        yield* suspended(1)
        missing(yield* again, "it is no longer available")
        yield* suspended(null)
        // The file is there, but nobody can say what it holds.
        chmodSync(file, 0)
        missing(yield* again, "it couldn't be loaded")
        chmodSync(file, 0o600)
        back(yield* again, "readable again")
        held.open()
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    },
    60_000
  )

  it.live(
    "are first shown only to a model with vision, and only while their server may be used",
    () => {
      const settings = config()
      return Effect.gen(function* () {
        const map = yield* picture("red")
        const control = yield* controlled
        let keeps = false
        let turnOff: Effect.Effect<unknown, unknown> = Effect.void
        yield* offerTool({
          ...camera(() => map).tool,
          id: "between",
          execute: () => Effect.as(Effect.orDie(Effect.suspend(() => turnOff)), { text: "Done." })
        } as unknown as RolloutTool)
        const show = run(`
        const maps = await tools.mcp_atlas_maps({})
        await tools.between({})
        showImage(maps.images[0].handle)
        return "one"`)
        const { api, chat, events, mock } = yield* workshop(
          turns(
            () => Promise.resolve(keeps ? run(`scratch.set("rows", [1, 2])`, "keep") : show),
            () => Promise.resolve(keeps ? show : "Done.")
          )
        )
        const connection = yield* (yield* atlas(map)).connect(api)
        const use = (workshops: boolean) => api.SetMcpUse({ connectionId: connection.id, workshops })
        yield* chosen(api, "mixed")
        const ask = Effect.gen(function* () {
          const version = yield* outcome(events, yield* task(api, chat, "look"))
          assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
          const body = parents(mock.requests()).at(-1)!
          // The earlier replies' images are in the history.
          const since = body.messages.findLastIndex((m) => JSON.stringify(m.content ?? "").includes("Workshop task:"))
          return { ...toolDataParts(scriptResult(body)), images: sentImages({ messages: body.messages.slice(since) }) }
        })
        const seen = yield* ask
        assert.strictEqual(seen.text, "one")
        assert.deepStrictEqual(seen.images, [base64(map)])
        assert.notInclude(seen.frame, "No image is shown")
        control.vision = false
        const blind = yield* ask
        assert.strictEqual(blind.text, "one")
        assert.isEmpty(blind.images)
        assert.include(blind.frame, "No image is shown. This model does not accept images.")
        control.vision = true

        // With scratch on but empty, losing the server doesn't end the script: only its image goes.
        turnOff = use(false)
        const off = yield* ask
        assert.strictEqual(off.text, "one")
        assert.isEmpty(off.images)
        assert.include(off.frame, "No image is shown. An image handle is unknown, expired or no longer available.")

        // One that began with kept data is ended by the same loss, and shows nothing either.
        yield* use(true)
        keeps = true
        turnOff = Effect.void
        const again = yield* ask
        assert.strictEqual(again.text, "one")
        assert.deepStrictEqual(again.images, [base64(map)])
        turnOff = use(false)
        const ended = yield* ask
        assert.include(ended.frame, "was interrupted before it returned")
        assert.notStrictEqual(ended.text, "one")
        assert.isEmpty(ended.images)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    },
    60_000
  )

  it.live(
    "don't come back from the receipt once detached work is no longer allowed",
    () => {
      const settings = config()
      return Effect.gen(function* () {
        const photo = yield* picture("blue")
        const control = yield* controlled
        const cam = camera(() => photo, { capability: "library.write" })
        yield* offerTool(cam.tool)
        const held = gate()
        const { api, chat, events, mock } = yield* workshop(
          turns(run(`showImage((await tools.camera({})).images[0].handle); return "one"`), () =>
            held.promise.then(() => "Done.")
          )
        )
        const detached = (mode: "allow" | "off") =>
          api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents.detached", mode })
        yield* chosen(api, "mixed")
        yield* detached("allow")
        const first = yield* task(api, chat, "look")
        yield* eventually(() => parents(mock.requests()).length === 2)
        yield* api.StopGeneration({ versionId: first })
        yield* outcome(events, first)
        yield* cutAfterCall(settings.dataDir, first, "outer")

        // The app never resumes a detached task, so this reply stands in for one: the same live
        // permission decides, asked anew each time.
        const reader = yield* Reader
        const where = { reader, userId: (yield* api.Whoami()).id, chatId: chat.id }
        control.change = () => ({ subagent: { authorize: detachedGrant(where), writeNow: "Write it now." } })
        const second = yield* resume(api, chat, first)
        yield* eventually(() => parents(mock.requests()).length === 3)
        assert.deepStrictEqual(sentImages(parents(mock.requests()).at(-1)!), [base64(photo)])
        yield* api.StopGeneration({ versionId: second })
        yield* outcome(events, second)
        yield* cutAfterCall(settings.dataDir, second, "outer")

        yield* detached("off")
        const third = yield* resume(api, chat, second)
        assert.strictEqual((yield* outcome(events, third)).status, "failed")
        // Nothing more is sent, and what is saved for the call has its text alone.
        assert.lengthOf(parents(mock.requests()), 3)
        const [saved] = yield* fixtureSql(
          settings.dataDir,
          [
            {
              sql: "SELECT p.transcript_json AS transcript FROM rollout_payloads p JOIN versions v ON v.rollout_id = p.rollout_id WHERE v.id = ?",
              params: [third]
            }
          ],
          { readOnly: true }
        )
        const messages = JSON.parse(String(saved![0]!["transcript"])) as ReadonlyArray<{
          readonly toolCallId?: string
          readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>
        }>
        const { content } = messages.findLast((m) => m.toolCallId === "outer")!
        assert.deepStrictEqual(
          content.map((part) => part.type),
          ["text"]
        )
        const { text, frame } = toolDataParts(content[0]!.text!)
        assert.strictEqual(text, "one")
        assert.include(frame, "The image this script chose isn't shown now: it is no longer available.")
        assert.lengthOf(cam.calls, 1)
        held.open()
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    },
    60_000
  )
})

const stage = (id: string, after: ReadonlyArray<string> = []): WorkflowStage => ({
  id,
  name: id,
  enabled: true,
  kind: id === "reply" ? "reply" : "stage",
  after: [...after],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: ["camera"],
  toolSlots: [],
  instructions: id === "reply" ? "" : `STAGE_${id}`,
  handoffs: [],
  javaScript: "only"
})

describe("the images a stage's script chose", () => {
  it.live("come back from that stage's own receipt, whose long text is paged as before", () => {
    const settings = config()
    return Effect.gen(function* () {
      const pictures = yield* Effect.all([picture("red"), picture("blue")])
      yield* controlled
      let shots = 0
      const cam = camera(() => pictures[shots++]!)
      const registry = yield* ExecutionRegistry
      yield* registry.rolloutTools.register(cam.tool)
      const held = gate()
      const mock = yield* mockProvider((request: Recorded, res) => {
        const body = request.body as unknown as Body
        const since = body.messages.slice(
          body.messages.findLastIndex((m) => m.role === "user" && sentImages({ messages: [m] }).length === 0)
        )
        // Both stages' scripts have the same provider id.
        if (toolsDone(since) === 0)
          return sse(
            res,
            toolCall(run(`showImage((await tools.camera({})).images[0].handle); return "a&b ".repeat(8000)`).call, {})
          )
        const scout = names(body).includes("finish_stage")
        const go = () =>
          sse(
            res,
            toolCall(
              scout
                ? { name: "finish_stage", args: {}, id: "finish" }
                : { name: "send_message", args: { message: "Mira nods." }, id: "send" },
              {}
            )
          )
        void (scout ? held.promise : Promise.resolve()).then(() => {
          if (!res.destroyed) go()
        })
      })
      const api = yield* client()
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [stage("scout"), stage("reply", ["scout"])]
        }
      })
      const events: Array<ChatEvent> = []
      const reply = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true, context: 200_000 },
        preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
        events,
        before: (chat) =>
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
      }).pipe(Effect.forkScoped)
      const requests = () => completions(mock.requests())
      yield* eventually(() => requests().length === 2)
      const live = requests()[1]!
      const answering = () => events.flatMap((e) => (e._tag === "Steps" ? [e.versionId] : [])).at(-1)
      yield* eventually(() => answering() !== undefined)
      yield* api.StopGeneration({ versionId: answering()! })
      const { version, chat } = yield* Fiber.join(reply)
      assert.deepStrictEqual(sentImages(live), [base64(pictures[0]!)])
      yield* cutAfterCall(settings.dataDir, version.id, "outer")
      held.open()
      const resumed = yield* resume(api, chat, version.id)
      const ended = yield* outcome(events, resumed)
      assert.strictEqual(ended.status, "complete", JSON.stringify(ended.error))
      const [again, , answered] = requests().slice(2)
      assert.strictEqual(scriptResult(again!), scriptResult(live))
      assert.isAtMost(scriptResult(again!).length, 16_000)
      assert.lengthOf(scriptResult(again!).split(TOOL_DATA_NOTICE), 2)
      assert.deepStrictEqual(sentImages(again!), [base64(pictures[0]!)])
      // The Reply's script, under the same id, ran and has its own.
      assert.deepStrictEqual(sentImages(answered!), [base64(pictures[1]!)])
      assert.lengthOf(cam.calls, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live(
    "go with the stage's own tool slot, narrowed since",
    () => {
      const settings = config()
      return Effect.gen(function* () {
        const map = yield* picture("red")
        const control = yield* controlled
        const held = gate()
        const mock = yield* mockProvider((request: Recorded, res) => {
          if (toolsDone((request.body as unknown as Body).messages) === 0)
            return sse(
              res,
              toolCall(run(`showImage((await tools.mcp_atlas_maps({})).images[0].handle); return "one"`).call, {})
            )
          void held.promise.then(() => {
            if (!res.destroyed) sse(res, completionChunks(["Mira nods."], {}))
          })
        })
        const api = yield* client()
        const server = yield* atlas(map)
        const connection = yield* server.connect(api)
        const workflow = yield* api.CreateWorkflow({
          label: "Synthetic",
          doc: {
            schema_version: WORKFLOW_SCHEMA_VERSION,
            slots: {
              models: [builtinModelSlot("main")],
              presets: [builtinPresetSlot("main")],
              tools: [builtinToolSlot("research")]
            },
            stages: [{ ...stage("reply"), builtinTools: [], toolSlots: ["research"] }]
          }
        })
        const bind = (tools?: ReadonlyArray<string>) =>
          api.SetSlotToolBinding({
            scopeKey: slotScopeKey(workflow.id, "builtin", "tool", "research"),
            items: [{ kind: "mcp_server", connectionId: connection.id, ...(tools ? { tools: [...tools] } : {}) }]
          })
        yield* bind()
        const events: Array<ChatEvent> = []
        const reply = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
          model: { tools: true, context: 200_000 },
          preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
          events,
          before: (chat) =>
            api.ChangeCast({
              chatId: chat.id,
              forkId: chat.currentForkId,
              slotId: chat.activeLeafSlotId,
              change: { _tag: "Workflow", ref: workflow.id }
            })
        }).pipe(Effect.forkScoped)
        const requests = () => completions(mock.requests())
        yield* eventually(() => requests().length === 2)
        const answering = () => events.flatMap((e) => (e._tag === "Steps" ? [e.versionId] : [])).at(-1)
        yield* eventually(() => answering() !== undefined)
        yield* api.StopGeneration({ versionId: answering()! })
        const { version, chat } = yield* Fiber.join(reply)
        yield* cutAfterCall(settings.dataDir, version.id, "outer")
        let last = version.id
        /** Each resumed run, and what it sends after the script's result. */
        const ran: Array<AgentRun> = []
        const again = (change: Control["change"] = () => ({})) =>
          Effect.gen(function* () {
            control.change = (agent) => {
              ran.push(agent)
              return change(agent)
            }
            const sent = requests().length
            last = yield* resume(api, chat, last)
            yield* eventually(() => requests().length === sent + 1)
            yield* api.StopGeneration({ versionId: last })
            yield* outcome(events, last)
            yield* cutAfterCall(settings.dataDir, last, "outer")
            const body = requests().at(-1)!
            return { images: sentImages(body), ...toolDataParts(scriptResult(body)) }
          })
        assert.deepStrictEqual(sentImages(requests()[1]!), [base64(map)])
        const whole = yield* again()
        assert.strictEqual(whole.text, "one")
        assert.deepStrictEqual(whole.images, [base64(map)])

        // The stage's bindings can't be read: not shown, and not called gone.
        const unread = yield* again((agent) => {
          const { story, ...access } = agent.permit!.access!
          const broken = { ...access, story: { ...story!, workflowBindingsNow: Effect.fail("synthetic") } }
          return { permit: Object.assign(agent.permit!.bind(null), { access: broken }) }
        })
        assert.strictEqual(unread.text, "one")
        assert.isEmpty(unread.images)
        assert.include(unread.frame, "The image this script chose isn't shown now: it couldn't be loaded.")

        yield* bind(["legend"])
        const narrowed = yield* again()
        assert.strictEqual(narrowed.text, "one")
        assert.isEmpty(narrowed.images)
        assert.include(narrowed.frame, "The image this script chose isn't shown now: it is no longer available.")
        // The run still has the tool: it is the slot as it is now that decides.
        assert.include(
          [...ran.at(-1)!.tools, ...(ran.at(-1)!.scriptTools ?? [])].map((tool) => tool.id),
          "mcp_atlas_maps"
        )

        yield* bind(["legend", "maps"])
        assert.deepStrictEqual((yield* again()).images, [base64(map)])
        assert.strictEqual(server.calls(), 1)
        held.open()
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    },
    60_000
  )
})

describe("access to what a tool gave earlier", () => {
  it.effect("follows a stage's live server bindings, and never asks", () =>
    Effect.gen(function* () {
      const connection = {
        id: "server",
        use: { stories: false, workshops: false, tools: {}, reviewedRevision: 1 },
        catalogRevision: 1,
        tools: [{ name: "maps", firstRevision: 1, problem: null }]
      }
      const modes = new Map<string, string>()
      const reader = {
        McpStoryConnections: () => Effect.succeed([connection]),
        WorkshopGrants: () => Effect.succeed([...modes].map(([capability, mode]) => ({ capability, mode })))
      }
      type Bindings = ReadonlyMap<string, ReadonlySet<string> | null>
      const allowed = (
        bindings: Bindings | Effect.Effect<Bindings | null, string>,
        tool: object = { capability: "mcp", effect: "external", mcp: { connection: "server", tool: "maps" } },
        asks = true,
        choicesNow: Effect.Effect<Readonly<Record<string, boolean>>, string> = Effect.succeed({ server: false })
      ) =>
        stillAllowed(
          {
            registries: { workshopCapabilities, capabilityDefaults },
            reader,
            userId: "user",
            chatId: "chat",
            rolloutId: "run",
            story: {
              mcpChoices: { server: true },
              choicesNow,
              workflowBindingsNow: Effect.isEffect(bindings) ? bindings : Effect.succeed(bindings)
            }
          } as never,
          tool as never,
          { asks }
        )
      assert.isTrue(yield* allowed(new Map([["server", null]])))
      assert.isTrue(yield* allowed(new Map([["server", new Set(["maps"])]])))
      assert.isFalse(yield* allowed(new Map([["server", new Set(["other"])]])))
      assert.isFalse(yield* allowed(new Map()))
      // Without bindings of its own the branch's choices count, as they are now.
      const branch = Effect.succeed(null)
      assert.isFalse(yield* allowed(branch))
      assert.isTrue(yield* allowed(branch, undefined, true, Effect.succeed({ server: true })))
      // Neither "gone" nor the frozen choices stand in for what can't be read.
      const unread = Effect.fail("synthetic")
      assert.isTrue(Exit.isFailure(yield* Effect.exit(allowed(unread))))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(allowed(branch, undefined, true, unread))))

      const files = { capability: "files", effect: "read" }
      modes.set("files", "ask")
      assert.isTrue(yield* allowed(new Map(), files))
      assert.isFalse(yield* allowed(new Map(), files, false), "a run that can't ask")
      modes.set("files", "off")
      assert.isFalse(yield* allowed(new Map(), files))
      assert.isFalse(yield* allowed(new Map(), { effect: "read", requiredCapabilities: ["files"] }))
      assert.isTrue(yield* allowed(new Map(), { effect: "read" }))
      assert.isFalse(yield* allowed(new Map(), { effect: "external" }))
    })
  )
})
