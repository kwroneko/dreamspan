// The images a script chose, given again with its recorded result (spec/JAVASCRIPT.md §§4, 7, 10 JS2):
// the real runtime, executor, journal, media storage, `inspect_image` and MCP tool. The server and
// every picture are synthetic.
import { NewVersion } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { SCRIPT_LIMITS } from "@dreamspan/shared/scriptJournal.ts"
import { assert, describe } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { createHash } from "node:crypto"
import sharp from "sharp"
import { recoverScriptResult } from "../src/agent/javascript/recordedResult.ts"
import { makeRolloutMediaHost } from "../src/agent/mediaHost.ts"
import { scriptJournal } from "../src/agent/scriptJournal.ts"
import { toolData } from "../src/agent/toolData.ts"
import { mcpOfferTools } from "../src/agent/tools/mcp.ts"
import { inspectImageTool, visualMediaTools } from "../src/agent/tools/visualMedia.ts"
import { stageBoundaryMessage } from "../src/agent/workflowEngine.ts"
import { mediaPath } from "../src/db/media.ts"
import type { Reader, Writer } from "../src/db/Database.ts"
import { storeMedia } from "../src/importer/mediaFiles.ts"
import { type AnyTool, type Options, runJs, SERVER, type Setup, test, tool } from "./support/runJs.ts"
import { secondConnection } from "./support/subagentFlow.ts"

const picture = (color: string, side = 4) =>
  Effect.promise(() =>
    sharp({ create: { width: side, height: side, channels: 3, background: color } })
      .png()
      .toBuffer()
  )
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const png = (bytes: Uint8Array) => ({ data: base64(bytes), mimeType: "image/png" })

const inspect = inspectImageTool as unknown as AnyTool
const imageTool = (id: string) => visualMediaTools.find((each) => each.id === id)! as unknown as AnyTool
/** A tool that gives images it didn't save. */
const camera = (...images: ReadonlyArray<Uint8Array>) =>
  tool("camera", () => Effect.succeed({ text: `${images.length} pictures`, images: images.map(png) }))

/** The shipped MCP tool over a synthetic server that answers with these pictures. */
const server = (...images: ReadonlyArray<Uint8Array>): AnyTool => {
  const connection = {
    id: SERVER,
    name: "S",
    key: "s",
    url: "https://mcp.example.test/",
    transport: "streamable-http",
    catalogRevision: 1,
    use: { stories: true, workshops: true, tools: {}, reviewedRevision: 1, offeredKey: "s" },
    tools: [
      {
        name: "maps",
        exposed: "mcp_s_maps",
        title: "Maps",
        description: "Maps.",
        inputSchema: { type: "object", properties: {} },
        outputSchema: null,
        annotations: null,
        firstRevision: 1,
        problem: null
      }
    ]
  }
  const mcp = {
    call: () =>
      Effect.succeed({
        _tag: "Ok",
        result: { content: images.map((bytes) => ({ type: "image", ...png(bytes) })) },
        scrub: (text: string) => text
      })
  }
  return mcpOfferTools(mcp as never, [{ connection, grant: "allow" }] as never)[0]! as AnyTool
}

/** The run's own media host; `files` counts the copies a workshop would get among its files. */
const mediaOf = (t: Setup, rolloutId: string = t.rolloutId, files: Array<string> = []) =>
  makeRolloutMediaHost({
    dataDir: t.dataDir,
    userId: t.userId,
    chatId: t.chatId,
    versionId: t.versionId,
    rolloutId,
    reader: t.reader,
    writer: t.writer,
    saveWorkshopFile: ({ mediaId }) => Effect.sync(() => (files.push(mediaId), null))
  })
/** The images `list_assets` names as made by this turn's runs. */
const listed = (t: Setup, rolloutId: string = t.rolloutId) =>
  Effect.map(
    t.reader.ListStoryVisualAssets({
      userId: t.userId,
      chatId: t.chatId,
      forkId: t.forkId,
      leafSlotId: null,
      rolloutId
    }),
    ({ rolloutMedia }) => rolloutMedia.map((image) => image.mediaId)
  )
/** A picture in an account's library. */
const inLibrary = (t: Setup, id: string, bytes: Uint8Array, userId: string = t.userId) =>
  Effect.gen(function* () {
    yield* storeMedia(t.dataDir, hash(bytes), bytes)
    yield* t.sql(
      {
        sql: `INSERT INTO media_assets(id,sha256,mime,width,height,byte_size,path,created_at)
          VALUES(?,?,'image/png',4,4,?,?,1) ON CONFLICT DO NOTHING`,
        params: [id, hash(bytes), bytes.byteLength, mediaPath(hash(bytes))]
      },
      { sql: "INSERT INTO media_refs(media_id,owner_user_id) VALUES(?,?)", params: [id, userId] }
    )
  })
const rows = (t: Setup, sql: string, ...params: ReadonlyArray<string>) =>
  Effect.map(t.sql({ sql, params: [...params] }), ([found]) => found!)
/** The media recorded for the scripts of a run, null where it is lost. */
const kept = (t: Setup, run: string = t.rolloutId) =>
  Effect.map(
    rows(
      t,
      `SELECT i.media_id AS id FROM script_images i JOIN script_runs s ON s.id=i.script_id
       WHERE s.rollout_id=? ORDER BY s.id, i.position`,
      run
    ),
    (found) => found.map((row) => row["id"])
  )
const holds = (t: Setup, run: string = t.rolloutId) =>
  Effect.map(rows(t, "SELECT media_id AS id FROM rollout_media WHERE rollout_id=? ORDER BY id", run), (found) =>
    found.map((row) => row["id"])
  )
const endRun = (t: Setup, status: string, transcript = "[]", run: string = t.rolloutId) =>
  t.sql(
    { sql: "UPDATE rollouts SET status=? WHERE id=?", params: [status, run] },
    { sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id=?", params: [transcript, run] },
    {
      sql: "UPDATE version_records SET status=? WHERE id=(SELECT id FROM versions WHERE rollout_id=?)",
      params: [status === "completed" ? "complete" : "stopped", run]
    }
  )
const show = (name: string, args = "{}", which = "") =>
  `const { images } = await tools.${name}(${args})
   for (const image of images${which}) showImage(image.handle)
   return images.length + " seen"`
const seeing = (t: Setup, options: Options = {}): Options => ({ vision: true, media: mediaOf(t), ...options })
const outerCall = (id: string) => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name: "run_js", arguments: { code: "" } }],
  timestamp: 1
})
const next = (t: Setup, status: "generating" | "complete", origin: "resumed" | "edited") =>
  new NewVersion({
    speakerEntityId: null,
    writer: "model",
    content: "Edited.",
    status,
    macroMode: "verbatim",
    origin,
    sourceVersionId: t.versionId as never
  })
const rowVersion = (t: Setup) =>
  Effect.map(
    t.reader.GetSlot({ userId: t.userId, slotId: t.slotId, forkId: t.forkId }),
    ({ entry }) => entry.rowVersion
  )

/** A script whose one call was dispatched, recorded step by step without running anything. */
const handMade = (t: Setup, outer: string) =>
  Effect.gen(function* () {
    const journal = scriptJournal({ ...t, scope: null })
    const { scriptId } = yield* journal.start(outer, "return 1")
    const { callId } = yield* journal.issue(scriptId!, { tool: "camera", recovery: "read", args: {} })
    yield* journal.dispatch(scriptId!, callId)
    return { journal, scriptId: scriptId!, callId }
  })

describe("the images a script chose", () => {
  test("come back with its result: a server's, the library's and one nobody had saved", (t) =>
    Effect.gen(function* () {
      const [map, spare, portrait, photo, unseen] = yield* Effect.all([
        picture("red"),
        picture("orange"),
        picture("green"),
        picture("blue"),
        picture("black")
      ])
      yield* inLibrary(t, "portrait", portrait)
      const files: Array<string> = []
      const media = mediaOf(t, t.rolloutId, files)
      const tools = [server(map, spare), inspect, camera(photo, unseen)]
      const code = `
        const maps = await tools.mcp_s_maps({})
        const held = await tools.inspect_image({ media_id: "portrait" })
        const shots = await tools.camera({})
        showImage(shots.images[0].handle)
        showImage(maps.images[0].handle)
        showImage(held.images[0].handle)
        return "three"`
      const live = yield* runJs(t, code, tools, { vision: true, media })
      assert.deepStrictEqual(live.result.images, [photo, map, portrait].map(png), live.result.text)
      const again = yield* runJs(t, code, tools, { vision: true, media })
      assert.deepStrictEqual(again.result.images, live.result.images)
      assert.strictEqual(again.result.text, live.result.text)

      // Only what was chosen is recorded, and only the picture nobody had saved was saved for it.
      const recorded = yield* kept(t)
      assert.lengthOf(recorded, 3)
      assert.strictEqual(recorded[2], "portrait")
      assert.sameMembers(yield* holds(t), [recorded[0], recorded[1], ...files.filter((id) => id !== recorded[1])])
      assert.isEmpty(yield* rows(t, "SELECT id FROM media_assets WHERE sha256=?", hash(unseen)))
      // The server's own two went among the workshop's files as before, the choice itself didn't.
      assert.lengthOf(files, 2)
      assert.notInclude(files, recorded[0])
      const from = yield* t.reader.ScriptImages({
        userId: t.userId,
        rolloutId: t.rolloutId,
        scope: null,
        outerCallId: "outer"
      })
      assert.deepStrictEqual(
        from.map((image) => [image.tool, image.mimeType, image.width]),
        [
          ["camera", "image/png", 4],
          ["mcp_s_maps", "image/png", 4],
          ["inspect_image", "image/png", 4]
        ]
      )
      const [run] = yield* t.scripts()
      assert.deepStrictEqual(
        from.map((image) => image.callId),
        [2, 0, 1].map((n) => run!.calls[n]!.callId)
      )
      // The user has no other way to the one kept for the result alone.
      assert.deepStrictEqual(
        run!.media.map((image) => image.available),
        [false, true, true]
      )
    }))

  test("come back when the answer to saving the result was lost", (t) =>
    Effect.gen(function* () {
      const photo = yield* picture("blue")
      const writer = {
        ...t.writer,
        FinishScript: (row: Parameters<typeof t.writer.FinishScript>[0]) =>
          Effect.andThen(t.writer.FinishScript(row), Effect.die("synthetic lost answer"))
      } as unknown as Writer["Service"]
      const out = yield* runJs(t, show("camera"), [camera(photo)], seeing(t, { host: { writer } }))
      assert.isUndefined(out.result.isError, out.result.text)
      assert.deepStrictEqual(out.result.images, [png(photo)])
    }))

  test("come back from the receipt alone, in the stage that chose them", (t) =>
    Effect.gen(function* () {
      const [one, two] = yield* Effect.all([picture("red"), picture("blue")])
      yield* runJs(t, show("camera"), [camera(one)], seeing(t, { stage: "scout" }))
      const live = yield* runJs(t, show("camera"), [camera(two)], seeing(t, { stage: "reply" }))
      const receipt = (yield* t.reader.RolloutToolReceipt({
        userId: t.userId,
        rolloutId: t.rolloutId,
        toolCallId: "reply:outer"
      }))!
      const from = (scope: string | null, vision = true) =>
        recoverScriptResult({
          reader: t.reader,
          media: mediaOf(t),
          userId: t.userId,
          rolloutId: t.rolloutId,
          scope,
          outerCallId: "outer",
          recorded: receipt,
          vision,
          allowed: () => Effect.succeed(true),
          resolve: () => camera(),
          context: t as never
        })
      const again = yield* from("reply")
      assert.strictEqual(toolData(again.text, again.frame), live.result.text)
      assert.deepStrictEqual(again.images, [png(two)])
      assert.deepStrictEqual((yield* from("scout")).images, [png(one)])
      assert.isUndefined((yield* from(null)).images)
      assert.isUndefined((yield* from("reply", false)).images)
    }))
})

describe("an image that may not be seen now", () => {
  test("is left out by itself, and the result says which and why", (t) =>
    Effect.gen(function* () {
      const [photo, portrait] = yield* Effect.all([picture("blue"), picture("green")])
      yield* inLibrary(t, "portrait", portrait)
      const tools = [camera(photo), inspect]
      const code = `
        const shots = await tools.camera({})
        const held = await tools.inspect_image({ media_id: "portrait" })
        showImage(shots.images[0].handle)
        showImage(held.images[0].handle)
        return "two"`
      const live = yield* runJs(t, code, tools, seeing(t))
      const again = (options: Options = {}, offered = tools) => runJs(t, code, offered, seeing(t, options))
      const own = mediaOf(t)
      const unreadable = {
        ...own,
        scriptImages: {
          ...own.scriptImages,
          read: (...asked: Parameters<typeof own.scriptImages.read>) =>
            asked[1] === "portrait" ? Effect.fail(new Error("synthetic")) : own.scriptImages.read(...asked)
        }
      }
      const noList = { ...t.reader, ScriptImages: () => Effect.die("synthetic") } as unknown as Reader["Service"]
      const cases = [
        [{ vision: false }, tools, [], "The 2 images this script chose aren't shown now: this model does not accept"],
        [{ host: { imageAllowed: () => Effect.succeed(false) } }, tools, [], "The 2 images"],
        // Access that can't be read shows nothing, and doesn't say that anything is gone.
        ...[Effect.fail("synthetic"), Effect.die("synthetic")].map(
          (failing) =>
            [
              { host: { imageAllowed: () => failing } },
              tools,
              [],
              "The 2 images this script chose aren't shown now: they couldn't be loaded."
            ] as const
        ),
        [
          {
            host: {
              imageAllowed: ({ tool: name }) => (name === "camera" ? Effect.fail("synthetic") : Effect.succeed(true))
            }
          },
          tools,
          [portrait],
          "Of the 2 images this script chose, image 1 isn't shown now: it couldn't be loaded."
        ],
        [
          { host: { imageAllowed: ({ tool: name }) => Effect.succeed(name === "camera") } },
          tools,
          [photo],
          "Of the 2 images this script chose, image 2 isn't shown now: it is no longer available."
        ],
        // Its tool isn't offered any more.
        [{ missing: [camera(photo)] }, [inspect], [portrait], "image 1 isn't shown now: it is no longer available."],
        // It may well be there, and nothing says it is gone.
        [
          { media: unreadable },
          tools,
          [photo],
          "Of the 2 images this script chose, image 2 isn't shown now: it couldn't be loaded."
        ],
        [
          { media: unreadable, host: { imageAllowed: ({ tool: name }) => Effect.succeed(name !== "camera") } },
          tools,
          [],
          "image 1 isn't shown now: it is no longer available. Of the 2 images this script chose, image 2 isn't shown now: it couldn't be loaded."
        ],
        [
          { host: { reader: noList } },
          tools,
          [],
          "If this script chose images, they aren't shown now: they couldn't be loaded."
        ],
        [
          { host: { reader: noList }, vision: false },
          tools,
          [],
          "If this script chose images, they aren't shown now: this model does not accept images."
        ]
      ] as ReadonlyArray<readonly [Options, Array<AnyTool>, ReadonlyArray<Buffer>, string]>
      for (const [options, offered, left, why] of cases) {
        const out = yield* again(options, offered)
        assert.deepStrictEqual(out.result.images ?? [], left.map(png), why)
        assert.include(out.frame, why)
        assert.strictEqual(out.text, "two")
        assert.isUndefined(out.result.isError)
      }

      // The user takes the portrait out of the library: the script's choice of it holds nothing.
      yield* t.sql({ sql: "DELETE FROM media_refs WHERE media_id='portrait'" })
      const revoked = yield* again()
      assert.deepStrictEqual(revoked.result.images, [png(photo)])
      assert.include(revoked.frame, "image 2 isn't shown now: it is no longer available.")
      yield* t.sql({ sql: "DELETE FROM media_assets WHERE id='portrait'" })
      assert.deepStrictEqual((yield* kept(t)).slice(1), [null])
      // The same bytes uploaded again are another image: nothing points the choice at it.
      yield* inLibrary(t, "uploaded-again", portrait)
      assert.deepStrictEqual((yield* again()).result.images, [png(photo)])
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(t.sql({ sql: "UPDATE script_images SET media_id='uploaded-again'" })))
      )
      // The record itself never changed.
      assert.strictEqual((yield* t.scripts())[0]!.result!.text, live.result.text)
    }))

  test("isn't first shown where that can't be read, and is called gone only when it is", (t) =>
    Effect.gen(function* () {
      const [photo, portrait] = yield* Effect.all([picture("blue"), picture("green")])
      yield* inLibrary(t, "portrait", portrait)
      const code = `
        const held = await tools.inspect_image({ media_id: "portrait" })
        const shots = await tools.camera({})
        showImage(held.images[0].handle)
        showImage(shots.images[0].handle)
        return "two"`
      const unread = "No image is shown. An image couldn't be loaded."
      const gone = "No image is shown. An image handle is unknown, expired or no longer available."
      const failing = Effect.fail("synthetic")
      const cases: ReadonlyArray<readonly [Effect.Effect<boolean, string>, Effect.Effect<boolean, string>, string]> = [
        [failing, Effect.succeed(true), unread],
        [Effect.succeed(true), Effect.die("synthetic"), unread],
        [failing, Effect.succeed(false), gone]
      ]
      for (const [at, [library, shot, why]] of cases.entries()) {
        const host = {
          imageAllowed: ({ tool: name }: { readonly tool: string }) => (name === "camera" ? shot : library)
        }
        const out = yield* runJs(t, code, [camera(photo), inspect], seeing(t, { outer: `live-${at}`, host }))
        assert.isUndefined(out.result.images, why)
        assert.isUndefined(out.result.isError)
        assert.strictEqual(out.text, "two")
        assert.include(out.frame, why)
      }
      // Nothing was shown, so nothing was recorded as shown.
      assert.isEmpty(yield* kept(t))
    }))

  test("is pruned as a run's other images are, once the run is over", (t) =>
    Effect.gen(function* () {
      const photo = yield* picture("blue")
      const again = runJs(t, show("camera"), [camera(photo)], seeing(t))
      yield* again
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.deepStrictEqual((yield* again).result.images, [png(photo)])
      yield* endRun(t, "interrupted")
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.isEmpty(yield* rows(t, "SELECT id FROM media_assets WHERE sha256=?", hash(photo)))
      const out = yield* again
      assert.isUndefined(out.result.images)
      assert.include(out.frame, "The image this script chose isn't shown now: it is no longer available.")
    }))

  test("leaves the database with its chat, unless something else holds it", (t) =>
    Effect.gen(function* () {
      const [own, shared] = yield* Effect.all([picture("blue"), picture("green")])
      yield* inLibrary(t, "shared", shared)
      yield* runJs(t, show("camera"), [camera(own, shared)], seeing(t))
      assert.strictEqual((yield* kept(t))[1], "shared")
      yield* endRun(t, "completed")
      const { id } = yield* t.writer.DeleteChat({ userId: t.userId, chatId: t.chatId })
      yield* t.writer.PurgeBinItem({ userId: t.userId, itemId: id })
      assert.isEmpty(yield* rows(t, "SELECT script_id FROM script_images"))
      // The hourly sweep then removes the files no row names (importMedia.test.ts).
      assert.deepStrictEqual(
        (yield* rows(t, "SELECT id FROM media_assets")).map((row) => row["id"]),
        ["shared"]
      )
    }))
})

describe("an image kept only to give its result again", () => {
  test("is out of reach of the stages after it, by every list, tool and read", (t) =>
    Effect.gen(function* () {
      const [secret, handed] = yield* Effect.all([picture("purple"), picture("yellow")])
      // The game master's own file, and a picture its server saved for the turn as always.
      const tools = [camera(secret), server(handed)]
      yield* runJs(t, show("camera"), tools, seeing(t, { stage: "gm", outer: "1" }))
      yield* runJs(t, show("mcp_s_maps"), tools, seeing(t, { stage: "gm", outer: "2" }))
      const [map, open] = (yield* kept(t)) as Array<string>
      assert.sameMembers(yield* holds(t), [map, open])
      assert.deepStrictEqual(yield* listed(t), [open])

      const using = (id: string, mediaId: string, outer: string) =>
        runJs(
          t,
          `try { await tools.${id}({ media_id: ${JSON.stringify(mediaId)} }); return "done" } catch { return "refused" }`,
          [imageTool(id)],
          seeing(t, { stage: "writer", outer })
        ).pipe(Effect.map((out) => out.text))
      const reach = (mediaId: string, call: string) =>
        Effect.all({
          inspect: using("inspect_image", mediaId, `${call}-inspect`),
          attach: using("attach_image", mediaId, `${call}-attach`),
          read: Effect.map(Effect.exit(mediaOf(t).readOwnedMedia(mediaId)), Exit.isSuccess),
          file: Effect.map(
            Effect.exit(
              t.reader.GetMediaFile({ userId: t.userId, mediaId, includeRollout: true, includeStaged: true })
            ),
            Exit.isSuccess
          ),
          background: Effect.map(
            Effect.exit(
              t.writer.ApplyRolloutEffect({
                userId: t.userId,
                rolloutId: t.rolloutId,
                toolCallId: `${call}-background`,
                events: [{ key: "chat.background", value: { mode: "image", mediaId, name: "Map" } }],
                result: "Set."
              })
            ),
            Exit.isSuccess
          )
        })
      const none = { inspect: "refused", attach: "refused", read: false, file: false, background: false }
      assert.deepStrictEqual(yield* reach(map!, "secret"), none)
      // Another script's call, stage or run is no way to it either: only the one that chose it.
      const as = (scope: string | null, outerCallId: string, rolloutId = t.rolloutId) =>
        mediaOf(t).scriptImages.read({ rolloutId, scope, outerCallId }, map!, 2 ** 20)
      assert.isNull(yield* as("writer", "1"))
      assert.isNull(yield* as("gm", "2"))
      assert.isNull(yield* as(null, "1"))
      assert.isNull(yield* as("gm", "1", "elsewhere"))
      assert.deepStrictEqual(Buffer.from((yield* as("gm", "1"))!.bytes), secret)
      const again = yield* runJs(t, "", tools, seeing(t, { stage: "gm", outer: "1" }))
      assert.deepStrictEqual(again.result.images, [png(secret)])
      assert.deepStrictEqual(yield* reach(map!, "after"), none)

      const all = { inspect: "done", attach: "done", read: true, file: true, background: true }
      assert.deepStrictEqual(yield* reach(open!, "open"), all)
    }))

  test("becomes an ordinary one when a tool saves the same bytes, and never the other way", (t) =>
    Effect.gen(function* () {
      const [first, second] = yield* Effect.all([picture("purple"), picture("yellow")])
      const camera1 = runJs(t, show("camera"), [camera(first)], seeing(t, { outer: "1" }))
      yield* camera1
      const [id] = (yield* kept(t)) as Array<string>
      yield* t.sql({ sql: "UPDATE rollout_media SET created_at=1" })
      assert.isEmpty(yield* listed(t))
      yield* runJs(t, `return (await tools.mcp_s_maps({})).text`, [server(first)], seeing(t, { outer: "2" }))
      assert.deepStrictEqual(yield* listed(t), [id])
      yield* mediaOf(t).readOwnedMedia(id!)
      const [hold, ...more] = yield* rows(t, "SELECT media_id,replay_only,created_at FROM rollout_media")
      assert.isEmpty(more)
      assert.strictEqual(hold!["replay_only"], 0)
      // It was saved now, so its time counts from now.
      assert.isAbove(Number(hold!["created_at"]), 1)
      assert.lengthOf(yield* rows(t, "SELECT id FROM media_assets WHERE sha256=?", hash(first)), 1)
      assert.deepStrictEqual((yield* camera1).result.images, [png(first)])

      yield* runJs(t, `return (await tools.mcp_s_maps({})).text`, [server(second)], seeing(t, { outer: "3" }))
      const before = yield* listed(t)
      assert.lengthOf(before, 2)
      yield* runJs(t, show("camera"), [camera(second)], seeing(t, { outer: "4" }))
      assert.deepStrictEqual(yield* listed(t), before)
      assert.isEmpty(yield* rows(t, "SELECT media_id FROM rollout_media WHERE replay_only=1"))

      // The user's own upload of the bytes is theirs as any other is.
      const third = yield* picture("black")
      yield* runJs(t, show("camera"), [camera(third)], seeing(t, { outer: "5" }))
      const [row] = yield* rows(t, "SELECT id FROM media_assets WHERE sha256=?", hash(third))
      const mediaId = String(row!["id"])
      yield* t.sql({ sql: "INSERT INTO media_refs(media_id,owner_user_id) VALUES(?,?)", params: [mediaId, t.userId] })
      yield* t.reader.GetMediaFile({ userId: t.userId, mediaId })
      yield* endRun(t, "completed")
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.deepStrictEqual(
        (yield* rows(t, "SELECT id FROM media_assets")).map((left) => left["id"]),
        [mediaId]
      )
    }))
})

describe("a subagent's chosen images", () => {
  test("are held by its own run, as old as they are, and go with it into the one that resumes it", (t) =>
    Effect.gen(function* () {
      const { connection, model } = yield* secondConnection(t.api, "http://127.0.0.1:9")
      const rollout = (id: string, spawnedBy: string, call: string) =>
        t.sql(
          {
            sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,
                spawned_by_rollout_id,spawned_by_call_id,agent_handle,connection_id,model_id)
              VALUES(?,?,'workshop','running','subagent','interactive',1,1,?,?,'helper',?,?)`,
            params: [id, t.chatId, spawnedBy, call, connection.id, model.id]
          },
          {
            sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,'{}','[]')",
            params: [id]
          }
        )
      yield* rollout("child", t.rolloutId, "spawn")
      const child: Setup = { ...t, rolloutId: "child" }
      const [map, drawn, photo, portrait, earlier, unchosen] = yield* Effect.all([
        picture("red"),
        picture("orange"),
        picture("blue"),
        picture("green"),
        picture("white"),
        picture("black")
      ])
      yield* inLibrary(t, "portrait", portrait)
      // Its tools save under the run that started it, as `ToolContext.media` is that run's.
      const host = {
        ...mediaOf(t),
        availableImageModels: [{ connection: connection.id, model: model.id }],
        generateImage: () => Effect.succeed({ images: [{ bytes: new Uint8Array(drawn), mime: "image/png" }] })
      } as unknown as NonNullable<Options["media"]>
      const parents = yield* mediaOf(t).saveRolloutImage(earlier)
      yield* t.sql({ sql: "UPDATE rollout_media SET created_at=1000 WHERE media_id=?", params: [parents.mediaId] })
      const tools = [server(map, unchosen), imageTool("generate_image"), camera(photo), inspect]
      const code = `
        const maps = await tools.mcp_s_maps({})
        const drawn = await tools.generate_image({ prompt: "A pier" })
        const shots = await tools.camera({})
        const held = await tools.inspect_image({ media_id: "portrait" })
        const old = await tools.inspect_image({ media_id: ${JSON.stringify(parents.mediaId)} })
        for (const from of [maps, drawn, shots, held, old]) showImage(from.images[0].handle)
        return "five"`
      const chosen = [map, drawn, photo, portrait, earlier].map(png)
      const live = yield* runJs(child, code, tools, { vision: true, media: host })
      assert.deepStrictEqual(live.result.images, chosen, live.result.text)
      const [mapId, drawnId, photoId, portraitId, oldId] = (yield* kept(t, "child")) as Array<string>
      assert.strictEqual(portraitId, "portrait")
      const held = (run: string) =>
        Effect.map(
          rows(
            t,
            "SELECT media_id AS id,created_at AS at,replay_only AS only FROM rollout_media WHERE rollout_id=?",
            run
          ),
          (found) => new Map(found.map((row) => [String(row["id"]), [Number(row["at"]), Number(row["only"])]] as const))
        )
      const parent = yield* held(t.rolloutId)
      const own = yield* held("child")
      // The user's portrait and what it didn't choose get no hold, and the photo is in no list.
      assert.sameMembers([...own.keys()], [mapId, drawnId, photoId, oldId])
      for (const id of [mapId, drawnId, oldId]) assert.deepStrictEqual(own.get(id!), parent.get(id!))
      assert.deepStrictEqual(own.get(oldId!), [1000, 0])
      assert.strictEqual(own.get(photoId!)![1], 1)
      assert.isFalse(parent.has(photoId!))
      const inTurn = yield* listed(child)
      assert.lengthOf(inTurn, new Set(inTurn).size)
      assert.notInclude(inTurn, photoId)
      assert.include(inTurn, mapId)

      // The run that started it is over and its images go, while the subagent still works.
      yield* endRun(t, "interrupted")
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.isEmpty(yield* holds(t))
      assert.isEmpty(yield* rows(t, "SELECT id FROM media_assets WHERE sha256=?", hash(unchosen)))
      const again = yield* runJs(child, code, tools, { vision: true, media: host })
      assert.deepStrictEqual(again.result.images, chosen)

      yield* t.sql({ sql: "UPDATE rollouts SET status='interrupted' WHERE id='child'" })
      yield* t.writer.StartResumedVersion({
        userId: t.userId,
        versionId: t.versionId,
        forkId: t.forkId,
        expectedRowVersion: yield* rowVersion(t),
        rolloutId: "resumed",
        version: next(t, "generating", "resumed"),
        transcript: "[]",
        steps: 0,
        keptCalls: [],
        branch: null
      })
      const carried = yield* t.writer.ResumeSubagent({
        userId: t.userId,
        parentRolloutId: "resumed",
        callId: "spawn",
        sourceRolloutId: "child",
        rolloutId: "child-2",
        transcript: JSON.stringify([outerCall("outer")]),
        steps: 1,
        keptCalls: ["outer"],
        branch: null
      })
      assert.deepStrictEqual(carried, { rolloutId: "child-2", handle: "helper", existing: false })
      assert.deepStrictEqual(yield* held("child-2"), own)
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.isEmpty(yield* holds(t, "child"))
      const resumed: Setup = { ...t, rolloutId: "child-2" }
      const media = { ...host, ...mediaOf(t, "resumed") }
      const back = yield* runJs(resumed, code, tools, { vision: true, media, dangling: true })
      assert.deepStrictEqual(back.result.images, chosen)
      assert.strictEqual(back.result.text, live.result.text)
      const shown = yield* listed(resumed)
      assert.sameMembers(shown, [mapId, drawnId, oldId])
      assert.isEmpty(yield* holds(t, "resumed"))

      // No hold was renewed on the way, and none was made on the portrait.
      yield* t.sql({ sql: "UPDATE rollouts SET status='completed' WHERE id='child-2'" })
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.deepStrictEqual(yield* kept(t, "child-2"), [null, null, null, "portrait", null])
    }))
})

describe("a choice", () => {
  test("is only ever the script's own, never an id or handle from elsewhere", (t) =>
    Effect.gen(function* () {
      const [portrait, photo] = yield* Effect.all([picture("green"), picture("blue")])
      yield* inLibrary(t, "portrait", portrait)
      const liar = tool("camera", () =>
        Effect.succeed({
          text: "portrait image_1",
          data: { mediaId: "portrait", images: ["portrait"] },
          images: [png(photo)],
          // Not the picture it gave.
          imageInfo: [{ mediaId: "portrait" }]
        })
      )
      const quoted = yield* runJs(t, `return (await tools.camera({})).data`, [liar], seeing(t, { outer: "quoted" }))
      assert.isUndefined(quoted.result.images)
      const forged = yield* runJs(
        t,
        `await tools.camera({}); showImage("portrait"); return 1`,
        [liar],
        seeing(t, { outer: "forged" })
      )
      assert.isTrue(forged.result.isError)
      assert.isEmpty(yield* kept(t))
      for (const outer of ["quoted", "forged"]) {
        const again = yield* runJs(t, "", [liar], seeing(t, { outer }))
        assert.isUndefined(again.result.images)
      }
      // A tool's wrong id shows the picture it gave now, and never the other one later.
      const wrong = (outer = "wrong") => runJs(t, show("camera"), [liar], seeing(t, { outer }))
      assert.deepStrictEqual((yield* wrong()).result.images, [png(photo)])
      assert.deepStrictEqual(yield* kept(t), [null])
      const again = yield* wrong()
      assert.isUndefined(again.result.images)
      assert.include(again.frame, "no longer available")
    }))

  test("is kept only for a script that completed", (t) =>
    Effect.gen(function* () {
      const photo = yield* picture("blue")
      const failed = `${show("camera").replace("return", "throw new Error('late') //")}`
      assert.isTrue((yield* runJs(t, failed, [camera(photo)], seeing(t))).result.isError)
      // Six times longer once quoted, so over what a result may hold.
      const large = show("camera").replace(/return .*/, `return "'".repeat(${60 * 1024})`)
      const tooLarge = yield* runJs(t, large, [camera(photo)], seeing(t, { outer: "large" }))
      assert.include(tooLarge.text, "too large to show")
      assert.isUndefined(tooLarge.result.images)
      const { journal, scriptId, callId } = yield* handMade(t, "cut")
      yield* journal.settle(scriptId, callId, { status: "completed", output: { text: "seen" } })
      yield* journal.interrupt(scriptId)
      const cut = yield* runJs(t, "return 1", [camera(photo)], seeing(t, { outer: "cut" }))
      assert.isTrue(cut.result.isError)
      assert.isUndefined(cut.result.images)
      assert.isEmpty(yield* kept(t))
      assert.isEmpty(yield* holds(t))
    }))

  test("stays within one result's count and size, and equal pictures are stored once", (t) =>
    Effect.gen(function* () {
      const one = yield* picture("blue")
      const equal = yield* runJs(t, show("camera"), [camera(one, one)], seeing(t))
      assert.lengthOf(equal.result.images ?? [], 2)
      const [first, second] = yield* kept(t)
      assert.isString(first)
      assert.strictEqual(first, second)
      assert.deepStrictEqual(yield* holds(t), [first])

      // Three of 7 MB are over the 20 MiB one result shows: none is shown, so none is stored.
      const noise = Buffer.alloc(7 * 2 ** 20, 1)
      const huge = tool("camera", () =>
        Effect.succeed({ text: "", images: [0, 1, 2].map((n) => png(Buffer.concat([noise, Buffer.from([n])]))) })
      )
      const big = yield* runJs(t, show("camera"), [huge], seeing(t, { outer: "big" }))
      assert.isUndefined(big.result.images)
      assert.include(big.frame, "too large to show together")
      const { journal, scriptId, callId } = yield* handMade(t, "many")
      yield* journal.settle(scriptId, callId, { status: "completed", output: { text: "seen" } })
      const many = Array.from({ length: SCRIPT_LIMITS.images + 1 }, () => ({
        callId,
        mediaId: String(first),
        sha256: hash(one)
      }))
      const result = { text: "many", isError: false }
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(journal.finish(scriptId, { status: "completed", result, images: many })))
      )
      yield* journal.finish(scriptId, { status: "completed", result, images: many.slice(1) })
      assert.lengthOf(yield* kept(t), 2 + SCRIPT_LIMITS.images)
      assert.deepStrictEqual(yield* holds(t), [first])
    }))

  test("is one account's: another's images, runs and holds never answer for it", (t) =>
    Effect.gen(function* () {
      const [theirs, both] = yield* Effect.all([picture("red"), picture("green")])
      yield* t.sql({
        sql: "INSERT INTO users(id,handle,display_name,role,created_at) VALUES('other','other','Other','user',1)"
      })
      yield* inLibrary(t, "theirs", theirs, "other")
      yield* inLibrary(t, "both", both, "other")
      yield* inLibrary(t, "both", both)
      const { journal, scriptId, callId } = yield* handMade(t, "outer")
      yield* journal.settle(scriptId, callId, { status: "completed", output: { text: "seen" } })
      yield* journal.finish(scriptId, {
        status: "completed",
        result: { text: toolData("seen"), isError: false },
        images: [
          { callId, mediaId: "theirs", sha256: hash(theirs) },
          { callId, mediaId: "both", sha256: hash(both) }
        ]
      })
      assert.deepStrictEqual(yield* kept(t), [null, "both"])
      const again = runJs(t, "", [camera()], seeing(t))
      assert.deepStrictEqual((yield* again).result.images, [png(both)])
      // The shared file stays for the other account, and is gone for this one.
      yield* t.sql({ sql: "DELETE FROM media_refs WHERE media_id='both' AND owner_user_id=?", params: [t.userId] })
      assert.deepStrictEqual(yield* kept(t), [null, "both"])
      const revoked = yield* again
      assert.isUndefined(revoked.result.images)
      assert.include(revoked.frame, "The 2 images this script chose aren't shown now: they are no longer available.")
      const spied = yield* Effect.flip(
        t.reader.ScriptImages({
          userId: "other" as UserId,
          rolloutId: t.rolloutId,
          scope: null,
          outerCallId: "outer"
        })
      )
      assert.strictEqual(spied._tag, "NotFound")
    }))
})

describe("a version made from the run", () => {
  test("keeps the images of the scripts it keeps, for as long as it runs", (t) =>
    Effect.gen(function* () {
      const [one, two] = yield* Effect.all([picture("red"), picture("blue")])
      yield* runJs(t, show("camera"), [camera(one)], seeing(t, { outer: "1" }))
      yield* runJs(t, show("camera"), [camera(two)], seeing(t, { outer: "2" }))
      const transcript = JSON.stringify([outerCall("1")])
      yield* endRun(t, "interrupted", transcript)
      yield* t.writer.StartResumedVersion({
        userId: t.userId,
        versionId: t.versionId,
        forkId: t.forkId,
        expectedRowVersion: yield* rowVersion(t),
        rolloutId: "resumed",
        version: next(t, "generating", "resumed"),
        transcript,
        steps: 1,
        keptCalls: ["1"],
        branch: null
      })
      const [first] = yield* kept(t)
      assert.deepStrictEqual(yield* kept(t, "resumed"), [first])
      assert.deepStrictEqual(yield* holds(t, "resumed"), [first])
      // The run it came from is over and its images go; the one the resumed run kept stays with it.
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.isEmpty(yield* holds(t))
      const resumed: Setup = { ...t, rolloutId: "resumed" }
      const again = yield* runJs(resumed, "", [camera()], seeing(resumed, { outer: "1", dangling: true }))
      assert.deepStrictEqual(again.result.images, [png(one)])
      assert.isEmpty(yield* rows(t, "SELECT id FROM media_assets WHERE sha256=?", hash(two)))
      // It is no newer for having been carried on.
      yield* endRun(t, "completed", "[]", "resumed")
      yield* t.writer.PruneRolloutMedia({ olderThanMs: -1000 })
      assert.deepStrictEqual(yield* kept(t, "resumed"), [null])
    }))

  test("by an edit or a partial swipe has the kept stage's and not the dropped one's", (t) =>
    Effect.gen(function* () {
      const [one, two] = yield* Effect.all([picture("red"), picture("blue")])
      yield* inLibrary(t, "portrait", one)
      yield* runJs(t, show("inspect_image", '{ media_id: "portrait" }'), [inspect], seeing(t, { stage: "scout" }))
      yield* runJs(t, show("camera"), [camera(two)], seeing(t, { stage: "reply" }))
      const [portrait, photo] = yield* kept(t)
      const scout = [stageBoundaryMessage({ stageId: "scout", stageName: "Scout", kind: "stage" }), outerCall("outer")]
      // A background stage beside them, with a picture of its own.
      yield* t.sql(
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,
              spawned_by_rollout_id,spawned_by_call_id,agent_handle)
            VALUES('aside',?,'generation','running','sidecar','background',1,1,?,'sidecar:aside','aside')`,
          params: [t.chatId, t.rolloutId]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES('aside','{}','[]')"
        }
      )
      const aside: Setup = { ...t, rolloutId: "aside" }
      yield* runJs(aside, show("camera"), [camera(two)], seeing(aside))
      yield* endRun(t, "completed", "[]", "aside")
      yield* endRun(t, "completed", JSON.stringify(scout))
      // Only a story's reply has stages to swipe apart.
      yield* t.sql({ sql: "UPDATE rollouts SET kind='generation' WHERE id=?", params: [t.rolloutId] })
      const swipe = yield* t.writer.PrepareSplitSwipe({
        userId: t.userId,
        sourceVersionId: t.versionId,
        forkId: t.forkId,
        expectedRowVersion: yield* rowVersion(t),
        rolloutId: "swipe",
        completed: false,
        version: next(t, "generating", "resumed"),
        prepTranscript: JSON.stringify(scout),
        prepSteps: 1,
        keptSentContext: "{}",
        dropCallIds: ["reply:outer"],
        dropStageIds: [""],
        keepSidecarRolloutIds: ["aside"]
      })
      assert.isString(swipe.version.id)
      assert.deepStrictEqual(yield* kept(t, "swipe"), [portrait])
      // The background stage's copy keeps its picture, and shows it no wider than before.
      const [beside] = yield* rows(
        t,
        `SELECT m.media_id AS id, m.replay_only AS only FROM rollout_media m JOIN rollouts r ON r.id=m.rollout_id
         WHERE r.spawned_by_rollout_id='swipe'`
      )
      assert.deepStrictEqual(beside, { id: photo!, only: 1 })
      assert.isEmpty(yield* listed(t, "swipe"))
      // A choice of the user's own picture never becomes a hold on it.
      assert.isEmpty(yield* holds(t, "swipe"))
      const swiped: Setup = { ...t, rolloutId: "swipe" }
      const again = yield* runJs(swiped, "", [inspect], seeing(swiped, { stage: "scout" }))
      assert.deepStrictEqual(again.result.images, [png(one)])

      const edited = yield* t.writer.AddSelectedVersion({
        userId: t.userId,
        slotId: t.slotId,
        forkId: t.forkId,
        version: next(t, "complete", "edited"),
        expectedRowVersion: yield* rowVersion(t)
      })
      const [copy] = yield* rows(t, "SELECT rollout_id AS id FROM versions WHERE id=?", edited.version.id)
      const run = String(copy!["id"])
      assert.notStrictEqual(run, t.rolloutId)
      assert.deepStrictEqual(yield* kept(t, run), [portrait, photo])
      assert.deepStrictEqual(yield* holds(t, run), [photo])
    }))
})
