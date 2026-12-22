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
import { inspectImageTool } from "../src/agent/tools/visualMedia.ts"
import { stageBoundaryMessage } from "../src/agent/workflowEngine.ts"
import { mediaPath } from "../src/db/media.ts"
import type { Writer } from "../src/db/Database.ts"
import { storeMedia } from "../src/importer/mediaFiles.ts"
import { type AnyTool, type Options, runJs, SERVER, type Setup, test, tool } from "./support/runJs.ts"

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
      assert.deepStrictEqual(
        run!.media.map((image) => image.available),
        [true, true, true]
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
          allowed: () => Effect.succeed(true)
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
      const cases = [
        [{ vision: false }, tools, [], "The 2 images this script chose aren't shown now: this model does not accept"],
        [{ host: { imageAllowed: () => Effect.succeed(false) } }, tools, [], "The 2 images"],
        [{ host: { imageAllowed: () => Effect.die("synthetic") } }, tools, [], "The 2 images"],
        [
          { host: { imageAllowed: ({ tool: name }) => Effect.succeed(name === "camera") } },
          tools,
          [photo],
          "Of the 2 images this script chose, image 2 isn't shown now: it is no longer available."
        ],
        // Its tool isn't offered any more.
        [{ missing: [camera(photo)] }, [inspect], [portrait], "image 1 isn't shown now"]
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

  test("goes with its chat, bytes too, unless something else holds it", (t) =>
    Effect.gen(function* () {
      const [own, shared] = yield* Effect.all([picture("blue"), picture("green")])
      yield* inLibrary(t, "shared", shared)
      yield* runJs(t, show("camera"), [camera(own, shared)], seeing(t))
      assert.strictEqual((yield* kept(t))[1], "shared")
      yield* endRun(t, "completed")
      const { id } = yield* t.writer.DeleteChat({ userId: t.userId, chatId: t.chatId })
      yield* t.writer.PurgeBinItem({ userId: t.userId, itemId: id })
      assert.isEmpty(yield* rows(t, "SELECT script_id FROM script_images"))
      assert.deepStrictEqual(
        (yield* rows(t, "SELECT id FROM media_assets")).map((row) => row["id"]),
        ["shared"]
      )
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
        dropStageIds: [""]
      })
      assert.isString(swipe.version.id)
      assert.deepStrictEqual(yield* kept(t, "swipe"), [portrait])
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
