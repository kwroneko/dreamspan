// What takes a server's stored secrets out of a script's record (spec/JAVASCRIPT.md §§6, 7): it needs
// only the secrets themselves, says when they changed, and fails when one can't be read. And how two
// records are compared when their secrets were taken out at different times. Synthetic secrets only.
import { assert, describe, it } from "@effect/vitest"
import type { McpConnectionId } from "@dreamspan/shared/mcp.ts"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { McpConnections } from "../src/mcp/McpConnections.ts"
import { actionDigest, makeUncertainDirect, uncheckedAction } from "../src/agent/javascript/liveRun.ts"
import { mcpToolFromFrozen } from "../src/agent/tools/mcp.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import { mayBeSame } from "../src/redacted.ts"
import { makeSecrets } from "../src/secrets.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const KEY = "sk-synthetic-first-0123456789"
const NEXT = "sk-synthetic-second-9876543210"

const setup = (dataDir: string) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("send")] })),
      (s) => Effect.promise(() => s.close())
    )
    const api = yield* client()
    const userId = (yield* api.Whoami()).id
    const { connection } = yield* api.CreateMcpConnection({
      settings: { name: "Slow", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 30 },
      apiKey: KEY
    })
    server.reset()
    const mcp = yield* McpConnections
    const frozen = {
      name: "mcp_slow_send",
      label: "Send",
      description: "",
      parameters: {},
      mcp: { connection: connection.id, connectionName: "Slow", tool: "send" }
    } as unknown as FrozenTool
    return {
      api,
      server,
      userId,
      connection,
      prepare: mcp.prepare(userId, connection.id),
      secrets: mcpToolFromFrozen(mcp, frozen)!.secrets!(userId),
      sql: (sql: string, ...params: Array<string>) => fixtureSql(dataDir, [{ sql, params }])
    }
  })

describe("a server's scrubber", () => {
  it.live("needs no usable route, and changes its version only with the secrets", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const t = yield* setup(config.dataDir)
      // Its own proxy would read the key, so no call is made. The key is still known.
      yield* t.api.SetMcpProxy({
        connectionId: t.connection.id,
        mode: "custom",
        url: "http://user:synthetic-proxy-pass@127.0.0.1:9"
      })
      assert.strictEqual((yield* Effect.flip(t.prepare))._tag, "McpRefused")
      const first = yield* t.secrets
      assert.strictEqual(first.scrub(`a ${KEY} b synthetic-proxy-pass`), "a [redacted] b [redacted]")
      assert.strictEqual((yield* t.secrets).version, first.version)

      const { rowVersion } = yield* t.api.GetMcpConnection({ connectionId: t.connection.id })
      yield* t.api.SetMcpKey({ connectionId: t.connection.id, apiKey: NEXT, expectedRowVersion: rowVersion })
      const second = yield* t.secrets
      assert.notStrictEqual(second.version, first.version)
      assert.strictEqual(second.scrub(`${KEY} ${NEXT}`), `${KEY} [redacted]`)
      for (const secret of [KEY, NEXT]) assert.notInclude(first.version + second.version, secret)
      assert.isEmpty(t.server.methods())
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("fails when a key or a sign-in can't be read, and has nothing to take out once the server is gone", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const t = yield* setup(config.dataDir)
      const secrets = makeSecrets(readFileSync(join(config.dataDir, "secret.key"), "utf8").trim())
      const signedIn = (enc: Uint8Array) =>
        t.sql(
          `UPDATE mcp_uses SET oauth_enc = unhex(?), oauth_origin = ?, oauth_expires_at = 5 WHERE connection_id = ?`,
          Buffer.from(enc).toString("hex"),
          new URL(t.server.streamableUrl).origin,
          t.connection.id
        )
      const tokens = {
        // Long expired, and for another address: neither keeps it from being taken out.
        serverUrl: "https://moved.example.test/mcp",
        client: { client_id: "app", client_secret: "synthetic-client-secret" },
        tokens: { access_token: "synthetic-access-token", refresh_token: "synthetic-refresh-token" },
        expiresAt: 5
      }
      const binding = `mcp:${t.connection.id}:${t.userId}:oauth`
      yield* signedIn(secrets.encrypt(JSON.stringify(tokens), binding))
      const { scrub } = yield* t.secrets
      const all = ["synthetic-client-secret", "synthetic-access-token", "synthetic-refresh-token", KEY]
      assert.strictEqual(scrub(all.join(" ")), all.map(() => "[redacted]").join(" "))

      yield* signedIn(secrets.encrypt("not JSON: synthetic-access-token", binding))
      assert.notInclude(JSON.stringify(yield* Effect.flip(t.secrets)), "synthetic-access-token")
      yield* signedIn(Buffer.from([1]))
      assert.propertyVal(yield* Effect.flip(t.secrets), "_tag", "McpRefused")
      yield* t.sql(
        "UPDATE mcp_uses SET oauth_enc = NULL, oauth_origin = NULL, oauth_expires_at = NULL WHERE connection_id = ?",
        t.connection.id
      )
      yield* t.secrets
      yield* t.sql("UPDATE credentials SET key_enc = x'01'")
      assert.propertyVal(yield* Effect.flip(t.secrets), "_tag", "McpRefused")

      const mcp = yield* McpConnections
      const gone = { name: "mcp_gone_send", mcp: { connection: "gone" as McpConnectionId, tool: "send" } }
      const absent = yield* mcpToolFromFrozen(mcp, gone as unknown as FrozenTool)!.secrets!(t.userId)
      assert.strictEqual(absent.scrub(KEY), KEY)
      assert.isEmpty(t.server.methods())
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})

describe("records with secrets taken out at different times", () => {
  it("may be the same only where the rest agrees", () => {
    const cases: ReadonlyArray<readonly [unknown, unknown, boolean]> = [
      [{ to: "a", key: "[redacted]" }, { key: "old", to: "a" }, true],
      [{ to: "a", key: "[redacted]" }, { key: "old", to: "b" }, false],
      [{ key: "x [redacted] y" }, { key: "x old y" }, true],
      [{ key: "x [redacted] y" }, { key: "x old z" }, false],
      [{ key: "x [redacted]" }, { key: "[redacted] y" }, true],
      [{ key: "x [redacted]" }, { key: "z [redacted]" }, false],
      [{ pin: "[redacted]" }, { pin: 123456 }, true],
      [{ key: "[redacted]" }, { key: ["old"] }, false],
      [["[redacted]", 1], ["old", 1], true],
      [["[redacted]"], ["old", 1], false],
      [{ "[redacted]": 1, to: "a" }, { old: 1, to: "a" }, true],
      [{ "[redacted]": 1, to: "a" }, { old: 1, to: "b" }, false],
      [{ to: "a" }, { to: "a", more: 1 }, false]
    ]
    for (const [a, b, same] of cases) {
      assert.strictEqual(mayBeSame(a, b), same, JSON.stringify([a, b]))
      assert.strictEqual(mayBeSame(b, a), same, JSON.stringify([b, a]))
    }
  })

  it("stand for one action in every stage, whichever secrets the asking one knows", () => {
    const without = (secret: string) => (tool: string, args: unknown) =>
      actionDigest(tool, JSON.parse(JSON.stringify(args).replaceAll(secret, "[redacted]")))
    const uncertain = makeUncertainDirect()
    const made = { toolCallId: "a:call_0", tool: "send", args: { to: "Mira", key: KEY } }
    uncertain.add(made, without(KEY)("send", made.args))
    // A stage that started after the key was replaced never knew the first one.
    assert.isTrue(uncertain.has("send", { to: "Mira", key: KEY }, without(NEXT)))
    // The same but for the key counts as the same.
    assert.isTrue(uncertain.has("send", { to: "Mira", key: NEXT }, without(NEXT)))
    assert.isFalse(uncertain.has("send", { to: "Tobin", key: NEXT }, without(NEXT)))
    assert.isFalse(uncertain.unchecked("send"))
    // One that ended while the key couldn't be read, live and as storage tells it.
    const blind = { toolCallId: "b:call_0", tool: "post", args: { key: NEXT } }
    uncertain.add(blind, uncheckedAction("post"))
    assert.isTrue(uncertain.unchecked("post"))
    assert.isFalse(uncertain.unchecked("send"))
    uncertain.settle(blind)
    assert.isFalse(uncertain.unchecked("post"))
    uncertain.restore([{ ...blind, toolCallId: "c:call_0", digest: uncheckedAction("post") }])
    assert.isTrue(uncertain.unchecked("post"))
  })
})
