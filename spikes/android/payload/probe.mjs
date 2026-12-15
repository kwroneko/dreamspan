import assert from "node:assert/strict"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { Effect, Layer } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { AppApi } from "@dreamspan/shared/api.ts"
import { cookie } from "./gate.mjs"
import { baseUrl, description, prompt, reply, sawStory } from "./model.mjs"

// Build a small CCv2 PNG without starting another copy of Sharp on the
// main thread. Dreamspan's worker must decode it to serve the WebP thumbnail.
function card() {
  const chunk = (type, data) => {
    const bytes = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4),
      crc = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    crc.writeUInt32BE(crc32(bytes))
    return Buffer.concat([length, bytes, crc])
  }
  const data = {
    name: "Violet",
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
  const previous = existsSync(marker) && JSON.parse(readFileSync(marker, "utf8"))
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
    assert.equal((yield* api.Whoami()).handle, "spike")
    let fixture = previous
    if (!fixture) {
      step("PNG import")
      const imported = yield* Effect.promise(async () =>
        (await request("/library/import?name=violet.png", card())).json()
      )
      const entityId = imported.library.ref.entityId
      step("model setup")
      const connection = yield* api.CreateConnection({
        kind: "openai-chat",
        apiKey: null,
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
      fixture = { chatId, entityId, slotId: generated.entry.slotId, versionId: generated.entry.version.id }
    }
    const { chatId, entityId, slotId, versionId } = fixture
    step(previous ? "restore" : "reply")
    let version
    do {
      version = (yield* api.ListVersions({ slotId })).find((v) => v.id === versionId)
      if (version.status === "generating") yield* Effect.sleep(100)
    } while (version.status === "generating")
    assert.equal(version.status, "complete")
    assert.equal(version.content, reply)
    if (!previous) assert.ok(sawStory)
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
    if (!previous) {
      writeFileSync(marker + ".tmp", JSON.stringify(fixture))
      renameSync(marker + ".tmp", marker)
    }
  })
  await Effect.runPromise(Effect.scoped(run).pipe(Effect.timeout(60_000)))
  return previous ? "Restored reply" : "PNG + reply"
}
