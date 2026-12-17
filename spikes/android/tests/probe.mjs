import assert from "node:assert/strict"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { Effect, Layer } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { AppApi } from "@dreamspan/shared/api.ts"
import { writeZip } from "./packages/server/src/formats/zip.ts"
import { once } from "node:events"
import { model as endpoint, description, prompt, reply, sawStory } from "./model.mjs"

const [port, cookie] = readFileSync("../ready", "utf8").split("\n")
const saved = existsSync("../state/fixture.json") && JSON.parse(readFileSync("../state/fixture.json", "utf8"))
endpoint.listen(saved ? saved.providerPort : 0, "127.0.0.1")
await once(endpoint, "listening")
const baseUrl = "http://127.0.0.1:" + endpoint.address().port + "/v1"

// Build a small CCv2 PNG without starting another copy of Sharp on the
// main thread. Dreamspan's worker must decode it to serve the WebP thumbnail.
function card(name = "Violet") {
  const chunk = (type, data) => {
    const bytes = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4),
      crc = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    crc.writeUInt32BE(crc32(bytes))
    return Buffer.concat([length, bytes, crc])
  }
  const data = {
    name,
    description,
    first_mes: "Welcome.",
    personality: "",
    scenario: "",
    mes_example: "",
    creator_notes: "",
    system_prompt: "",
    post_history_instructions: "",
    alternate_greetings: [],
    tags: [],
    creator: "Spike",
    character_version: "1",
    extensions: {}
  }
  const json = JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data })
  const rows = Buffer.alloc(256 * 257, 128)
  for (let i = 0; i < rows.length; i += 257) rows[i] = 0
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", Buffer.from([0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 0, 0, 0])),
    chunk("IDAT", deflateSync(rows)),
    chunk("tEXt", Buffer.from("chara\0" + Buffer.from(json).toString("base64"))),
    chunk("IEND", Buffer.alloc(0))
  ])
}

export async function probe(base, state, step) {
  const marker = join(state, "fixture.json")
  const previous = saved
  step("client")
  const request = async (path, body) => {
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      body,
      headers: { cookie, ...(body ? { "content-type": "application/octet-stream" } : {}) }
    })
    assert.equal(res.status, 200, path)
    return res
  }
  assert.equal((await fetch(base + "/healthz")).status, 403)
  const health = await request("/healthz")
  assert.equal(health.headers.get("x-generator-kind"), "provider")
  assert.equal(health.headers.get("x-client-build"), (await (await request("/build-id.json")).json()).buildId)
  const html = await (await request("/")).text()
  const script = html.match(/src="(\/assets\/[^"]+\.js)"/)[1]
  assert.match((await request(script)).headers.get("content-type"), /javascript/)

  step("RPC")
  const run = Effect.gen(function* () {
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Socket.layerWebSocket(base.replace("http:", "ws:") + "/rpc")),
        Layer.provide(Layer.succeed(Socket.WebSocketConstructor)((url) => new WebSocket(url, { headers: { cookie } }))),
        Layer.provide(RpcSerialization.layerJson)
      )
    )
    const api = yield* RpcClient.make(AppApi).pipe(Effect.provide(protocol))
    assert.equal((yield* api.Whoami()).handle, "local")
    let fixture = previous
    if (!fixture) {
      step("SillyTavern ZIP guards, preview and import")
      const root = yield* Effect.promise(async () => {
        const upload = (body, auth = true) => fetch(base + "/_android/st-zip", {
          method: "POST", headers: { ...(auth ? { cookie } : {}), "content-type": "application/zip" }, body
        })
        const entry = (name, data = "{}", deflate = true) => ({ name, data: Buffer.from(data), deflate })
        const settings = entry("settings.json", '{"username":"Sam"}', false)
        const broken = writeZip([settings])
        broken[30 + settings.name.length] ^= 1
        assert.equal((await upload(broken, false)).status, 403)
        for (const bad of [broken, writeZip([entry("../settings.json")]), writeZip([settings, settings]),
          writeZip([entry("secrets.json")]), Buffer.from("invalid")]) {
          assert.equal((await upload(bad)).status, 400)
          assert.ok(!existsSync("../st-import"))
        }
        const chat = [
          { user_name: "Sam", character_name: "Iris", chat_metadata: {} },
          { name: "Iris", is_user: false, mes: "Welcome." },
          { name: "Sam", is_user: true, mes: "What color?" },
          { name: "Iris", is_user: false, mes: "Blue.", swipe_id: 1, swipes: ["Red.", "Blue."] }
        ].map((line, i) => JSON.stringify({ ...line, send_date: new Date(1700000000000 + i * 60000).toISOString() }))
        const response = await upload(writeZip([settings, entry("characters/Iris.png", card("Iris"), false),
          entry("chats/Iris/Colors.jsonl", chat.join("\n")), entry("secrets.json"), entry("extensions/sample/settings.json")]))
        assert.equal(response.status, 200)
        const { root } = await response.json()
        assert.ok(!existsSync(join(root, "secrets.json")) && !existsSync(join(root, "extensions")))
        assert.ok(!existsSync("../st-import/backup.zip"))
        return root
      })
      const scan = yield* api.ScanStFolder({ path: root })
      assert.equal(scan.files.length, 3)
      const { plan: { planId } } = yield* api.StartStImportPlan({ folder: { root, prefix: "" } })
      let plan
      do {
        yield* Effect.sleep(30)
        plan = yield* api.GetStImportPlan({ planId })
      } while (plan.status === "running")
      assert.equal(plan.status, "done")
      const { importId } = yield* api.StartStPathImport({ path: root, prefix: "", plan: { planId, skip: [] } })
      let result
      do {
        yield* Effect.sleep(30)
        result = yield* api.GetStImport({ importId })
      } while (result.job.status === "running")
      assert.equal(result.job.status, "complete", result.job.error)
      assert.ok(result.latestChat, JSON.stringify(result.report))
      const migrated = result.latestChat.chatId
      step("PNG import")
      const imported = yield* Effect.promise(async () =>
        (await request("/library/import?name=violet.png", card())).json()
      )
      const entityId = imported.library.ref.entityId
      step("model setup")
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        apiKey: "android-fixture-only",
        settings: {
          name: "Synthetic only",
          baseUrl,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        }
      })
      const model = yield* api.AddUserModel({ connectionId: connection.id, key: "spike-model", overrides: {} })
      const defaults = yield* api.GetGenerationDefaults()
      yield* api.SetGenerationDefaults({
        defaults: { ...defaults, model: { connection: connection.id, model: model.id } }
      })
      step("chat")
      const { id: chatId } = yield* api.CreateChat({ title: "Lighthouse · offline fixture" })
      yield* api.ChangeCast({ chatId, slotId: null, change: { _tag: "Join", entityId } })
      const sent = yield* api.SendMessage({ chatId, parentSlotId: null, branch: false, content: prompt })
      const generated = yield* api.Generate({ chatId, parentSlotId: sent.entry.slotId, branch: false })
      fixture = { migrated, chatId, entityId, refId: imported.library.ref.id, providerPort: endpoint.address().port, slotId: generated.entry.slotId, versionId: generated.entry.version.id }
    }
    step("linked character and both swipes")
    if (previous) assert.ok(!existsSync("../st-import"))
    const migratedChat = yield* api.GetChat({ chatId: fixture.migrated })
    const leaf = migratedChat.activeLeafSlotId
    const participants = yield* api.GetCast({ chatId: fixture.migrated, slotId: leaf })
    assert.ok(participants.cards.some(c => c.name === "Iris" && participants.participants.includes(c.entityId)))
    const swipes = yield* api.ListVersions({ slotId: leaf })
    assert.deepEqual(swipes.map(v => v.content).sort(), ["Blue.", "Red."])
    const { chatId, entityId, slotId, versionId } = fixture
    step(previous ? "restore" : "reply")
    let version
    do {
      version = (yield* api.ListVersions({ slotId })).find((v) => v.id === versionId)
      if (version.status === "generating") yield* Effect.sleep(100)
    } while (version.status === "generating")
    assert.equal(version.status, "complete")
    assert.equal(version.content, reply)
    if (previous) {
      step("new reply with restored credential")
      const sent = yield* api.SendMessage({ chatId, parentSlotId: slotId, branch: false, content: "Again?" })
      const generated = yield* api.Generate({ chatId, parentSlotId: sent.entry.slotId, branch: false })
      const next = generated.entry.slotId
      do {
        version = (yield* api.ListVersions({ slotId: next })).find((v) => v.id === generated.entry.version.id)
        if (version.status === "generating") yield* Effect.sleep(100)
      } while (version.status === "generating")
      assert.equal(version.status, "complete")
      assert.equal(version.content, reply)
      fixture.slotId = next
      fixture.versionId = version.id
    }
    assert.ok(sawStory)
    step("thumbnail")
    const cast = yield* api.GetCast({ chatId, slotId })
    assert.ok(cast.participants.includes(entityId))
    const media = cast.cards.find((c) => c.entityId === entityId).avatarMediaId
    assert.ok(media)
    yield* Effect.promise(async () => {
      const thumbnail = await request("/library/media?id=" + media + "&w=192")
      const bytes = Buffer.from(await thumbnail.arrayBuffer())
      assert.equal(bytes.toString("ascii", 8, 12), "WEBP")
    })
    step("card and chat exports")
    yield* Effect.promise(async () => {
      const post = async (path, body) => {
        const res = await fetch(base + path, {
          method: "POST",
          headers: { cookie, "content-type": "application/json", "x-export-download": "native" },
          body: JSON.stringify(body)
        })
        assert.equal(res.status, 200, path)
        return res
      }
      const png = await post("/library/export", { refId: fixture.refId, format: "card-png" })
      assert.equal(Buffer.from(await png.arrayBuffer()).toString("ascii", 1, 4), "PNG")
      const prepared = await post("/library/chat-export", { chatId, forkId: null, scope: "branch", format: "jsonl" })
      const { key } = await prepared.json()
      const download = await request("/library/download?key=" + key)
      assert.ok((await download.text()).includes(reply))
    })
    writeFileSync(marker + ".tmp", JSON.stringify(fixture))
    renameSync(marker + ".tmp", marker)
  })
  await Effect.runPromise(Effect.scoped(run).pipe(Effect.timeout(60_000)))
  return previous ? "Restored reply" : "PNG + reply"
}

try {
  const result = await probe("http://127.0.0.1:" + port, "../state", console.log)
  assert.ok(!existsSync("../streaming"))
  console.log(result)
} finally {
  endpoint.close()
}
