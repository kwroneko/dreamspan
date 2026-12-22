// Pictures a script reads from files and shows (spec/JAVASCRIPT.md §§4, 6, 7): the file each came from
// is checked again when it is shown and whenever its result is given again. The real file tools,
// runtime, executor, journal and storage, over synthetic folders and pictures.
import { NewVersion } from "@dreamspan/shared/chat.ts"
import type { StoredStateEventData } from "@dreamspan/shared/state.ts"
import { assert, describe } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import { chmodSync, cpSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import sharp from "sharp"
import { imageSourceStands, recoverScriptResult } from "../src/agent/javascript/recordedResult.ts"
import { makeRolloutMediaHost } from "../src/agent/mediaHost.ts"
import { makeFileTools } from "../src/agent/tools/files.ts"
import { makeStoryFileTools } from "../src/agent/tools/storyFiles.ts"
import { imageSourceCheck, type ToolImageInfo } from "../src/agent/tools.ts"
import { ImageSource } from "../src/db/imageSource.ts"
import { makeHostFolders } from "../src/files/hostFolders.ts"
import { locateFolder, locateFolderStrictly } from "../src/files/workingFolder.ts"
import { type AnyTool, type Options, runJs, type Setup, test, tool } from "./support/runJs.ts"
import { tempDir } from "./support/tempDir.ts"

const picture = (color: string) =>
  Effect.promise(() =>
    sharp({ create: { width: 4, height: 4, channels: 3, background: color } })
      .png()
      .toBuffer()
  )
const shown = (bytes: Uint8Array) => [{ data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" }]
const put = (path: string, bytes: Uint8Array) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}
const GONE = "The image this script chose isn't shown now: it is no longer available."
const UNREAD = "The image this script chose isn't shown now: it couldn't be loaded."

/** The shipped file tools over this server's folders, and the ways a test takes access away. */
const world = (t: Setup, appSource?: () => Promise<string | null>) =>
  Effect.gen(function* () {
    const filesDir = join(t.dataDir, "files")
    const own = join(filesDir, t.userId)
    mkdirSync(own, { recursive: true })
    const server = tempDir("server-pictures")
    const dirs = { dataDir: t.dataDir, filesDir, homesDir: join(t.dataDir, "env-home") }
    const files = makeFileTools({
      ...dirs,
      reader: t.reader,
      writer: t.writer,
      hostFolders: makeHostFolders([server], [t.dataDir]),
      ...(appSource ? { appSource } : {}),
      sandboxes: { list: () => [], get: () => undefined },
      holding: (_hashes: unknown, effect: unknown) => effect
    } as never)
    const story = makeStoryFileTools({
      ...dirs,
      locateFolder: (userId, stored) => Effect.promise(() => locateFolder(join(filesDir, userId), stored)),
      locateFolderStrictly: (userId, stored) =>
        Effect.tryPromise({
          try: () => locateFolderStrictly(join(filesDir, userId), stored),
          catch: (error) => error
        })
    })
    const readFile = files.tools.find((each) => each.id === "read_file") as unknown as AnyTool
    const refRead = story.tools.find((each) => each.id === "ref_read_file") as unknown as AnyTool
    const state = (data: typeof StoredStateEventData.Type) =>
      t.writer.AddStateEvent({
        userId: t.userId,
        chatId: t.chatId,
        forkId: t.forkId,
        slotId: null,
        versionId: null,
        scope: null,
        data
      })
    const context = { forkId: t.forkId, slotId: t.slotId, leafSlotId: null, versionId: t.versionId } as const
    const options = (more: Options = {}): Options => ({
      vision: true,
      media: makeRolloutMediaHost({ ...t, rolloutId: t.rolloutId }),
      ...more,
      context: { ...context, ...more.context }
    })
    /** One script that reads a picture and shows it, `then` in between. Called again: its recorded result. */
    const show = (reading: AnyTool, path: string, more: Options = {}, then?: AnyTool) =>
      runJs(
        t,
        `const { images } = await tools.${reading.id}({ path: ${JSON.stringify(path)} })
         ${then ? `await tools.${then.id}({})` : ""}
         showImage(images[0].handle)
         return images`,
        [reading, ...(then ? [then] : [])],
        options(more)
      )
    return { own, filesDir, server, readFile, refRead, state, context, options, show }
  })

/** Another account's folder with one picture, shared with this one as the app would record it. */
const sharing = (t: Setup, filesDir: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const folder = join(filesDir, "wren", "Maps")
    put(join(folder, "cave.png"), bytes)
    yield* t.sql({
      sql: "INSERT INTO users(id,handle,display_name,role,created_at) VALUES('wren','wren','Wren','user',1)"
    })
    const grant = (id: string) => {
      const { ino, dev, birthtimeMs } = statSync(folder)
      return t.sql({
        sql: `INSERT INTO file_shares(id,owner_user_id,path,inode,device,birth_ms,grantee_user_id,mode,created_at)
          VALUES(?,'wren','/files/Maps',?,?,?,?,'view',1)`,
        params: [id, ino, dev, birthtimeMs > 0 ? birthtimeMs : null, t.userId]
      })
    }
    const revoke = t.sql({ sql: "DELETE FROM file_shares" })
    yield* grant("share")
    return { folder, grant, revoke, path: "/files/Shared/wren/Maps/cave.png" }
  })

const isGone = (out: Effect.Success<ReturnType<typeof runJs>>, why: string) => {
  assert.isUndefined(out.result.images, why)
  assert.include(out.frame, GONE, why)
}

type Shown = ReturnType<typeof runJs>
const isUnread = (out: Effect.Success<Shown>, why: string) => {
  assert.isUndefined(out.result.images, why)
  assert.include(out.frame, UNREAD, why)
}
/** What is said of the picture while the app can't open `folder`, which is there all the while. */
const unreadable = (folder: string, again: Shown, why: string, mode = 0) =>
  Effect.gen(function* () {
    const before = statSync(folder).mode & 0o777
    chmodSync(folder, mode)
    isUnread(yield* again.pipe(Effect.ensuring(Effect.sync(() => chmodSync(folder, before)))), why)
  })

describe("a picture from a folder another account shares", () => {
  test("is shown again only while that share gives that file", (t) =>
    Effect.gen(function* () {
      const w = yield* world(t)
      const [cave, other] = yield* Effect.all([picture("red"), picture("blue")])
      const { folder, grant, revoke, path } = yield* sharing(t, w.filesDir, cave)
      const again = w.show(w.readFile, path)
      const live = yield* again
      assert.deepStrictEqual(live.result.images, shown(cave), live.result.text)
      assert.deepStrictEqual((yield* again).result.images, shown(cave))

      yield* t.sql({ sql: "UPDATE file_shares SET suspended_at=1" })
      isGone(yield* again, "suspended")
      yield* t.sql({ sql: "UPDATE file_shares SET suspended_at=NULL" })
      yield* t.sql({ sql: "UPDATE users SET disabled_at=1 WHERE id='wren'" })
      isGone(yield* again, "its owner's account is off")
      yield* t.sql({ sql: "UPDATE users SET disabled_at=NULL WHERE id='wren'" })
      assert.deepStrictEqual((yield* again).result.images, shown(cave))

      yield* unreadable(folder, again, "its folder can't be opened")
      yield* unreadable(dirname(folder), again, "nor the one above it")
      assert.deepStrictEqual((yield* again).result.images, shown(cave))

      put(join(folder, "cave.png"), other)
      isGone(yield* again, "another picture under its name")
      rmSync(join(folder, "cave.png"))
      isGone(yield* again, "no file")
      put(join(folder, "cave.png"), cave)
      assert.deepStrictEqual((yield* again).result.images, shown(cave))

      // The same bytes at the same path, in another folder.
      renameSync(folder, `${folder}-old`)
      cpSync(`${folder}-old`, folder, { recursive: true })
      isGone(yield* again, "the folder was replaced")
      rmSync(folder, { recursive: true })
      renameSync(`${folder}-old`, folder)
      yield* revoke
      isGone(yield* again, "no longer shared")
      // Sharing it anew is another decision of its owner's: the tool may read it, the old result stays.
      yield* grant("another")
      isGone(yield* again, "another share")
      const fresh = yield* w.show(w.readFile, path, { outer: "fresh" })
      assert.deepStrictEqual(fresh.result.images, shown(cave))
    }))

  test("isn't shown at all when the share ends while the script runs", (t) =>
    Effect.gen(function* () {
      const w = yield* world(t)
      const cave = yield* picture("red")
      const { revoke, path } = yield* sharing(t, w.filesDir, cave)
      const stop = tool("stop_sharing", () => Effect.orDie(Effect.as(revoke, { text: "done" })))
      const out = yield* w.show(w.readFile, path, {}, stop)
      assert.isUndefined(out.result.isError, out.result.text)
      assert.isUndefined(out.result.images)
      assert.include(out.frame, "No image is shown.")
      const [stored] = yield* t.sql({ sql: "SELECT * FROM script_images" })
      assert.isEmpty(stored)
    }))

  test("is one that couldn't be loaded when its folder can't be read any more while the script runs", (t) =>
    Effect.gen(function* () {
      const w = yield* world(t)
      const { folder, path } = yield* sharing(t, w.filesDir, yield* picture("red"))
      const close = tool("close_folder", () => Effect.sync(() => (chmodSync(folder, 0), { text: "done" })))
      const out = yield* w
        .show(w.readFile, path, {}, close)
        .pipe(Effect.ensuring(Effect.sync(() => chmodSync(folder, 0o755))))
      assert.isUndefined(out.result.images)
      assert.include(out.frame, "No image is shown. An image couldn't be loaded.")
    }))

  test("keeps its source to the host, and through a Resume", (t) =>
    Effect.gen(function* () {
      const w = yield* world(t)
      const cave = yield* picture("red")
      const { revoke, path } = yield* sharing(t, w.filesDir, cave)
      const live = yield* w.show(w.readFile, path)
      // The script returned all it was given of the image.
      assert.deepStrictEqual(JSON.parse(live.text), [{ handle: "image_1", mimeType: "image/png" }])
      const read = t.reader.ScriptImages({
        userId: t.userId,
        rolloutId: t.rolloutId,
        scope: null,
        outerCallId: "outer"
      })
      const source = Schema.decodeUnknownSync(ImageSource)((yield* read)[0]!.source)
      assert.strictEqual(source.kind, "share")
      assert.deepInclude(source, { kind: "share", shareId: "share", ownerId: "wren", file: ["cave.png"] })
      const steps = JSON.stringify(yield* t.reader.RolloutScripts({ ...t, detail: true, steps: true }))
      assert.notInclude(steps, "shareId")
      assert.notInclude(live.result.text, "shareId")
      const kept = (live.result as { readonly imageInfo?: ReadonlyArray<ToolImageInfo> }).imageInfo ?? []
      assert.isTrue(kept.every((info) => info.source === undefined))

      const transcript = JSON.stringify([
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "outer", name: "run_js", arguments: { code: "" } }],
          timestamp: 1
        }
      ])
      yield* t.sql(
        { sql: "UPDATE rollouts SET status='interrupted' WHERE id=?", params: [t.rolloutId] },
        { sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id=?", params: [transcript, t.rolloutId] },
        {
          sql: "UPDATE version_records SET status='stopped' WHERE id=(SELECT id FROM versions WHERE rollout_id=?)",
          params: [t.rolloutId]
        }
      )
      const { entry } = yield* t.reader.GetSlot({ userId: t.userId, slotId: t.slotId, forkId: t.forkId })
      yield* t.writer.StartResumedVersion({
        userId: t.userId,
        versionId: t.versionId,
        forkId: t.forkId,
        expectedRowVersion: entry.rowVersion,
        rolloutId: "resumed",
        version: new NewVersion({
          speakerEntityId: null,
          writer: "model",
          content: "",
          status: "generating",
          macroMode: "verbatim",
          origin: "resumed",
          sourceVersionId: t.versionId as never
        }),
        transcript,
        steps: 1,
        keptCalls: ["outer"],
        branch: null
      })
      const resumed: Setup = { ...t, rolloutId: "resumed" }
      const again = runJs(
        resumed,
        "",
        [w.readFile],
        w.options({ media: makeRolloutMediaHost(resumed), dangling: true })
      )
      assert.deepStrictEqual((yield* again).result.images, shown(cave))
      yield* revoke
      isGone(yield* again, "no longer shared")
    }))
})

test("a picture from an admin's folder on the server needs that folder, chosen here, and the role", (t) =>
  Effect.gen(function* () {
    const w = yield* world(t)
    const plan = yield* picture("green")
    const project = join(w.server, "project")
    const spare = join(w.server, "spare")
    for (const folder of [project, spare]) put(join(folder, "plan.png"), plan)
    const choose = (path: string) =>
      w.state({ key: "workshop.folder", value: { path, inode: statSync(path).ino, host: true } })
    const role = (name: string) => t.sql({ sql: "UPDATE users SET role=? WHERE id=?", params: [name, t.userId] })
    yield* choose(project)
    const again = w.show(w.readFile, "plan.png")
    const live = yield* again
    assert.deepStrictEqual(live.result.images, shown(plan), live.result.text)
    assert.deepStrictEqual((yield* again).result.images, shown(plan))
    yield* role("user")
    isGone(yield* again, "no admin")
    yield* role("admin")
    yield* unreadable(project, again, "its folder can't be opened")
    yield* unreadable(w.server, again, "nor the one above it")
    yield* choose(spare)
    isGone(yield* again, "another folder with an equal file")
    yield* choose(project)
    assert.deepStrictEqual((yield* again).result.images, shown(plan))
    renameSync(project, `${project}-old`)
    isGone(yield* again, "no folder")
    // The same bytes at the same path, in another folder, also once that one is chosen.
    cpSync(`${project}-old`, project, { recursive: true })
    isGone(yield* again, "the folder was replaced")
    yield* choose(project)
    isGone(yield* again, "the new folder was chosen")
    rmSync(project, { recursive: true })
    renameSync(`${project}-old`, project)
    yield* choose(project)
    assert.deepStrictEqual((yield* again).result.images, shown(plan))
    rmSync(join(project, "plan.png"))
    isGone(yield* again, "no file")

    put(join(project, "plan.png"), plan)
    const demote = tool("demote", () => Effect.orDie(Effect.as(role("user"), { text: "done" })))
    const out = yield* w.show(w.readFile, "plan.png", { outer: "live" }, demote)
    assert.isUndefined(out.result.images)
    assert.include(out.frame, "No image is shown.")
  }))

test("a picture from a story's reference folder needs that folder attached", (t) =>
  Effect.gen(function* () {
    const w = yield* world(t)
    const map = yield* picture("orange")
    for (const folder of ["Campaign", "Other"]) put(join(w.own, folder, "maps", "keep.png"), map)
    const attach = (name: string) =>
      w.state({
        key: "story.reference_folder",
        value: { path: `/files/${name}`, inode: statSync(join(w.own, name)).ino }
      })
    const detach = w.state({ key: "story.reference_folder", value: { path: null, inode: null } })
    yield* attach("Campaign")
    const again = w.show(w.refRead, "maps/keep.png")
    const live = yield* again
    assert.deepStrictEqual(live.result.images, shown(map), live.result.text)
    assert.deepStrictEqual((yield* again).result.images, shown(map))
    yield* detach
    isGone(yield* again, "detached")
    yield* attach("Other")
    isGone(yield* again, "another folder with an equal file")
    yield* attach("Campaign")
    // Moved in Files, it is still the one attached.
    mkdirSync(join(w.own, "Old"))
    renameSync(join(w.own, "Campaign"), join(w.own, "Old", "Campaign"))
    assert.deepStrictEqual((yield* again).result.images, shown(map))
    // It may be in a folder that can't be opened, or listed by name alone.
    yield* unreadable(join(w.own, "Old"), again, "a folder on the way can't be opened")
    yield* unreadable(join(w.own, "Old"), again, "its entries can't be read", 0o444)
    yield* attach("Old/Campaign")
    yield* unreadable(join(w.own, "Old"), again, "the folder above it can't be opened")
    assert.deepStrictEqual((yield* again).result.images, shown(map))
    renameSync(join(w.own, "Old", "Campaign"), join(w.server, "Campaign"))
    isGone(yield* again, "no folder")
    renameSync(join(w.server, "Campaign"), join(w.own, "Old", "Campaign"))
    const taking = tool("detach", () => Effect.orDie(Effect.as(detach, { text: "done" })))
    const out = yield* w.show(w.refRead, "maps/keep.png", { outer: "live" }, taking)
    assert.isUndefined(out.result.images)
    assert.include(out.frame, "No image is shown.")
  }))

test("a picture a user attached needs the account's copy, and one from the app's source that source", (t) =>
  Effect.gen(function* () {
    const source = tempDir("app-source")
    let copy: () => Promise<string | null> = () => Promise.resolve(source)
    const w = yield* world(t, () => copy())
    const bytes = yield* picture("purple")
    const kept = yield* t.writer.RecordAttachmentCopy({
      userId: t.userId,
      path: "/files/map.png",
      inode: null,
      maxAddedBytes: bytes.byteLength,
      media: {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mime: "image/png",
        byteSize: bytes.byteLength,
        width: 4,
        height: 4
      }
    })
    const assets = yield* t.sql({ sql: "SELECT path FROM media_assets WHERE id=?", params: [kept!.mediaId] })
    put(join(t.dataDir, String(assets[0]![0]!.path)), bytes)
    const attached = w.show(w.readFile, `/attachments/${kept!.mediaId}`)
    const live = yield* attached
    assert.deepStrictEqual(live.result.images, shown(bytes), live.result.text)
    yield* t.sql({ sql: "ALTER TABLE file_versions RENAME TO file_versions_away" })
    isUnread(yield* attached, "the account's copies can't be read")
    yield* t.sql({ sql: "ALTER TABLE file_versions_away RENAME TO file_versions" })
    assert.deepStrictEqual((yield* attached).result.images, shown(bytes))
    yield* t.sql({ sql: "DELETE FROM file_versions WHERE origin='attachment'" })
    isGone(yield* attached, "the copy was removed")

    const file = join(source, "spec", "plan.png")
    put(file, bytes)
    const app = w.show(w.readFile, "/app-source/spec/plan.png", { outer: "app" })
    assert.deepStrictEqual((yield* app).result.images, shown(bytes))
    yield* unreadable(join(source, "spec"), app, "its folder can't be opened")
    copy = () => Promise.resolve(null)
    isUnread(yield* app, "the source couldn't be copied")
    copy = () => Promise.reject(new Error("synthetic"))
    isUnread(yield* app, "copying it failed")
    copy = () => Promise.resolve(source)
    assert.deepStrictEqual((yield* app).result.images, shown(bytes))
    rmSync(file)
    isGone(yield* app, "no file")
  }))

test("a picture of the account's own Files is its own, whatever became of the file", (t) =>
  Effect.gen(function* () {
    const w = yield* world(t)
    const [first, second] = yield* Effect.all([picture("red"), picture("blue")])
    const path = join(w.own, "preview.png")
    put(path, first)
    const redraw = tool("redraw", () => Effect.sync(() => (put(path, second), { text: "done" })))
    const again = w.show(w.readFile, "/files/preview.png", {}, redraw)
    const live = yield* again
    assert.deepStrictEqual(live.result.images, shown(first), live.result.text)
    rmSync(path)
    assert.deepStrictEqual((yield* again).result.images, shown(first))
    // A subagent kept to its copy can't have the reply's.
    const kept = w.show(w.readFile, "/files/preview.png", {
      context: { workspace: { start: "/files/copy", root: "/files/copy" } }
    })
    isGone(yield* kept, "outside its copy")
  }))

test("a file tool's picture without its source, or one nobody can answer for, isn't shown", (t) =>
  Effect.gen(function* () {
    const w = yield* world(t)
    const bytes = yield* picture("red")
    put(join(w.own, "a.png"), bytes)
    const gives = (info: ToolImageInfo | undefined, extra: Partial<AnyTool> = {}) =>
      tool(
        "read_file",
        () => Effect.succeed({ text: "a", images: shown(bytes), ...(info ? { imageInfo: [info] } : {}) }),
        { ...extra, parameters: w.readFile.parameters }
      )
    const own = { kind: "files", accountId: t.userId, path: "/files/a.png" } as const
    const checked = { [imageSourceCheck]: () => Effect.succeed(true) }
    const LOST = "No image is shown. An image handle is unknown, expired or no longer available."
    const FAILED = "No image is shown. An image couldn't be loaded."
    const cases: ReadonlyArray<readonly [string, AnyTool, string | null]> = [
      ["checked", gives({ source: own }, checked), null],
      ["no source", gives(undefined, checked), LOST],
      ["no check", gives({ source: own }), LOST],
      ["denied", gives({ source: own }, { [imageSourceCheck]: () => Effect.succeed(false) }), LOST],
      ["unknown", gives({ source: own }, { [imageSourceCheck]: () => Effect.fail("synthetic") }), FAILED],
      ["no file tool", gives(undefined), null]
    ]
    for (const [outer, reading, why] of cases) {
      const out = yield* w.show(reading, "/files/a.png", { outer })
      assert.deepStrictEqual(out.result.images, why === null ? shown(bytes) : undefined, outer)
      if (why === null) assert.notInclude(out.frame, "No image is shown.", outer)
      else assert.include(out.frame, why, outer)
    }
    // Of an image that can't be checked and one that is gone, the second is what the model hears of.
    const pair = tool(
      "read_file",
      () =>
        Effect.succeed({
          text: "two",
          images: [...shown(bytes), ...shown(bytes)],
          imageInfo: [{ source: own }, { source: { ...own, path: "/files/gone.png" } }]
        }),
      {
        [imageSourceCheck]: (_context, source) =>
          source.kind === "files" && source.path === own.path ? Effect.fail("synthetic") : Effect.succeed(false)
      }
    )
    const both = yield* runJs(
      t,
      `for (const image of (await tools.read_file({})).images) showImage(image.handle)`,
      [pair],
      w.options({ outer: "both" })
    )
    assert.isUndefined(both.result.images)
    assert.include(both.frame, LOST)
    const { context } = w.options()
    const where = { ...t, ...context } as never
    assert.isFalse(yield* imageSourceStands(w.readFile, where, { kind: "later", accountId: t.userId }))
    assert.isFalse(yield* imageSourceStands(w.readFile, where, { ...own, accountId: "wren" }))
    assert.isFalse(yield* imageSourceStands(w.refRead, where, own))
    assert.isFalse(yield* imageSourceStands(undefined, where, null))

    // From the receipt, as a session gives it: by the row's own source and the tool there now.
    yield* w.show(w.readFile, "/files/a.png", { outer: "real" })
    const receipt = (outerCallId: string, reading: AnyTool | undefined) =>
      recoverScriptResult({
        reader: t.reader,
        media: w.options().media,
        userId: t.userId,
        rolloutId: t.rolloutId,
        scope: null,
        outerCallId,
        recorded: { text: "a", isError: false },
        vision: true,
        allowed: () => Effect.succeed(true),
        resolve: () => reading,
        context: where
      })
    assert.deepStrictEqual((yield* receipt("real", w.readFile)).images, shown(bytes))
    assert.isUndefined((yield* receipt("real", undefined)).images)
    assert.include((yield* receipt("real", gives(undefined))).frame ?? "", GONE)
    const failing = gives(undefined, { [imageSourceCheck]: () => Effect.fail("synthetic") })
    const unread = yield* receipt("real", failing)
    assert.isUndefined(unread.images)
    assert.include(unread.frame ?? "", UNREAD)
    // A row from before sources were kept.
    yield* t.sql({ sql: "DROP TRIGGER script_images_fixed" }, { sql: "UPDATE script_images SET source_json=NULL" })
    assert.include((yield* receipt("real", w.readFile)).frame ?? "", GONE)
  }))
