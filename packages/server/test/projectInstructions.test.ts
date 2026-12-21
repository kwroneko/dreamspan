import { mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { assert, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { toolWriter } from "../src/agent/tools.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { completionChunks, sse, startMockProvider } from "./support/mockProvider.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { tempDir } from "./support/tempDir.ts"

it.live(
  "discovers only eligible ancestors, validates the reviewed bytes and keeps revocation available",
  () => {
    const host = tempDir("instruction-host")
    const config = testConfig({ hostFolders: [host] })
    return Effect.gen(function* () {
      const api = yield* client()
      const user = yield* api.Whoami()
      const folder = join(config.dataDir, "files", user.id)
      const chat = yield* api.CreateWorkshop({})
      const at = { chatId: chat.id, slotId: null, forkId: null }
      const choose = (path: string, server = false) =>
        api.ChangeCast({ ...at, change: { _tag: "WorkshopFolder", path, ...(server ? { host: true as const } : {}) } })
      const review = () => api.ListProjectInstructions(at)
      const path = "/files/book/AGENTS.md"
      const file = join(folder, "book/AGENTS.md")
      yield* Effect.promise(async () => {
        await mkdir(join(folder, "book/chapter"), { recursive: true })
        await mkdir(join(folder, "books"))
        await mkdir(join(host, "project"))
        await writeFile(join(host, "AGENTS.md"), "outside the mount")
        await writeFile(join(host, "project/AGENTS.md"), "server file")
        await writeFile(join(folder, "AGENTS.md"), "root")
        await writeFile(file, "version one\r\n")
        await writeFile(join(folder, "books/AGENTS.md"), "sibling")
        await symlink(file, join(folder, "book/chapter/AGENTS.md"))
      })
      yield* choose("/files/book/chapter")
      const first = yield* review()
      assert.deepStrictEqual(
        first.sources.map((s) => s.path),
        ["/files/AGENTS.md", path]
      )
      assert.isTrue(first.sources.every((s) => !s.active))
      assert.strictEqual(first.sources[1]!.current?.text, "version one\r\n")
      const digest = first.sources[1]!.current!.digest
      const grant = { ...at, path, digest, revision: first.revision }
      assert.strictEqual(
        (yield* api.SetProjectInstructionTrust({ ...grant, path: "/files/books/AGENTS.md" }).pipe(Effect.flip))._tag,
        "GrantRefused"
      )
      yield* Effect.promise(() => writeFile(file, "version one\n"))
      assert.strictEqual((yield* api.SetProjectInstructionTrust(grant).pipe(Effect.flip))._tag, "GrantRefused")
      yield* Effect.promise(() => writeFile(file, "version one\r\n"))
      yield* api.SetProjectInstructionTrust(grant)
      assert.isTrue((yield* review()).sources[1]!.active)
      assert.isFalse("WriteInstructionTrust" in toolWriter(yield* Writer))
      const other = yield* api.CreateWorkshop({})
      assert.isTrue((yield* api.ListProjectInstructions({ ...at, chatId: other.id })).sources.every((s) => !s.active))
      yield* choose("/files/books")
      assert.isTrue((yield* review()).sources.every((s) => !s.active))
      yield* choose("/files/book")
      yield* Effect.promise(() => writeFile(file, "new version"))
      const changed = yield* review()
      assert.isFalse(changed.sources[1]!.active)
      assert.strictEqual(changed.sources[1]!.trustedDigest, digest)
      yield* Effect.promise(() => writeFile(file, "x".repeat(16385)))
      assert.isNull((yield* review()).sources[1]!.current)
      yield* Effect.promise(() => writeFile(file, Buffer.from([0xff])))
      assert.isNull((yield* review()).sources[1]!.current)
      yield* Effect.promise(() => unlink(file))
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "files", mode: "off" })
      const off = yield* review()
      assert.isTrue(off.sources.every((s) => !s.current && !s.active))
      yield* api.SetProjectInstructionTrust({ ...at, path, digest: null, revision: off.revision })
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "files", mode: "allow" })
      yield* Effect.promise(() => writeFile(file, "version one\r\n"))
      assert.strictEqual((yield* api.SetProjectInstructionTrust(grant).pipe(Effect.flip))._tag, "GrantRefused")
      assert.isNull((yield* review()).sources[1]!.trustedDigest)
      yield* choose(join(host, "project"), true)
      const server = yield* review()
      assert.deepStrictEqual(
        server.sources.map((s) => s.current?.text),
        ["server file"]
      )
      yield* api.SetProjectInstructionTrust({
        ...at,
        path: server.sources[0]!.path,
        digest: server.sources[0]!.current!.digest,
        revision: server.revision
      })
      yield* Effect.promise(async () => {
        await rename(join(host, "project"), join(host, "old"))
        await mkdir(join(host, "project"))
        await writeFile(join(host, "project/AGENTS.md"), "server file")
      })
      assert.isTrue((yield* review()).sources.every((s) => !s.active && !s.current))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  },
  60_000
)

it.live(
  "rechecks instructions at the provider boundary after tools, on Resume and on subsequent turns",
  () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const user = yield* api.Whoami()
      const folder = join(config.dataDir, "files", user.id)
      const file = join(folder, "project/AGENTS.md")
      const requests: string[] = []
      let resume = false
      let retry = false
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider(async (request, res) => {
            const messages = JSON.stringify(request.body?.messages)
            if (!messages?.includes("F2 SYNTHETIC")) return sse(res, completionChunks(["Ready."], {}))
            requests.push(messages)
            if (retry) {
              await writeFile(join(folder, "AGENTS.md"), "WITHDRAWN")
              res.writeHead(503, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: { message: "Retry synthetic request" } }))
              return
            }
            if (requests.length === 1) {
              await writeFile(file, "REPLACEMENT")
              return sse(res, [
                {
                  id: "tool",
                  object: "chat.completion.chunk",
                  model: "mock",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        tool_calls: [
                          { index: 0, id: "list", type: "function", function: { name: "list_files", arguments: "{}" } }
                        ]
                      },
                      finish_reason: null
                    }
                  ]
                },
                {
                  id: "tool",
                  object: "chat.completion.chunk",
                  model: "mock",
                  choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
                }
              ])
            }
            if (!resume) return
            sse(res, completionChunks(["Noted."], {}))
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: mock.url + "/v1", providerSettings: { toolLoading: "every" } },
        model: { context: 200000 }
      })
      yield* Effect.promise(async () => {
        await mkdir(join(folder, "project/sub"), { recursive: true })
        await writeFile(join(folder, "AGENTS.md"), "TRUSTED ROOT")
        await writeFile(file, "TRUSTED PROJECT")
        await writeFile(join(folder, "project/sub/AGENTS.md"), "UNTRUSTED IMPORT")
      })
      const chat = yield* api.CreateWorkshop({})
      const at = { chatId: chat.id, slotId: null, forkId: null }
      yield* api.ChangeCast({ ...at, change: { _tag: "WorkshopFolder", path: "/files/project/sub" } })
      for (const i of [0, 1]) {
        const { revision, sources } = yield* api.ListProjectInstructions(at)
        const source = sources[i]!
        yield* api.SetProjectInstructionTrust({ ...at, path: source.path, digest: source.current!.digest, revision })
      }
      const events: ChatEvent[] = []
      yield* api.SubscribeChat({ chatId: chat.id }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const start = () =>
        Effect.gen(function* () {
          const parentSlotId = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId
          const sent = yield* posted(
            api.SendMessage({ chatId: chat.id, parentSlotId, branch: false, content: "F2 SYNTHETIC" })
          )
          return (yield* posted(api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false })))
            .entry
        })
      const entry = yield* start()
      yield* eventually(() => requests.length >= 2 || !!finished(events, entry.version.id), 30000)
      assert.lengthOf(requests, 2)
      assert.include(requests[0]!, "TRUSTED PROJECT")
      assert.isBelow(requests[0]!.indexOf("TRUSTED ROOT"), requests[0]!.indexOf("TRUSTED PROJECT"))
      assert.include(requests[1]!, "TRUSTED ROOT")
      assert.notInclude(requests[1]!, "TRUSTED PROJECT")
      assert.isBelow(requests[1]!.indexOf("TRUSTED ROOT"), requests[1]!.indexOf("tool_calls"))
      yield* api.StopGeneration({ versionId: entry.version.id })
      yield* eventually(() => !!finished(events, entry.version.id))
      const { revision } = yield* api.ListProjectInstructions(at)
      yield* api.SetProjectInstructionTrust({ ...at, path: "/files/AGENTS.md", digest: null, revision })
      resume = true
      const slot = yield* (yield* Reader).GetSlot({ userId: user.id, slotId: entry.slotId })
      const resumed = yield* api.ResumeVersion({
        versionId: entry.version.id,
        expectedRowVersion: slot.entry.rowVersion
      })
      yield* eventually(() => !!finished(events, resumed.version.id))
      const next = yield* start()
      yield* eventually(() => !!finished(events, next.version.id))
      assert.lengthOf(requests, 4)
      for (const request of requests) {
        assert.notInclude(request, "UNTRUSTED IMPORT")
        assert.notInclude(request, "REPLACEMENT")
      }
      for (const request of requests.slice(2)) assert.notInclude(request, "TRUSTED ")
      const current = yield* api.ListProjectInstructions(at)
      const root = current.sources[0]!
      yield* api.SetProjectInstructionTrust({
        ...at,
        path: root.path,
        digest: root.current!.digest,
        revision: current.revision
      })
      retry = true
      const changed = yield* start()
      yield* eventually(() => !!finished(events, changed.version.id), 45000)
      assert.lengthOf(requests, 5, "a retry cannot resend withdrawn instructions")
      assert.include(requests[4]!, "TRUSTED ROOT")
      assert.strictEqual(finished(events, changed.version.id)!.status, "failed")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  },
  90_000
)
