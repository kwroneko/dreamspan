// A run with JavaScript whose servers' secrets can't be read, or change (spec/JAVASCRIPT.md §§6, 7): what
// it then starts, records and takes for the same action. The real server, runtime and journal; the
// provider and the MCP server are local, the tool and the keys synthetic.
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import {
  actionDigest,
  REPEAT_UNCHECKED,
  REPEATED_ACTION,
  uncertainActions,
  uncheckedAction
} from "../src/agent/javascript/liveRun.ts"
import { toolDataParts } from "../src/agent/toolData.ts"
import type { RolloutTool } from "../src/agent/tools.ts"
import { serverLayer } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually } from "./support/generation.ts"
import {
  chosen,
  config,
  description,
  edit,
  offerTool,
  outcome,
  run,
  transcriptOf,
  turns
} from "./support/javascriptSession.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { gate, parents, resume, task, toolResults, workshop } from "./support/subagentFlow.ts"

const PARCEL_KEY = "synthetic-parcel-key-7f3a9c1e"
const parcelTo = (to: string) => ({ to, key: PARCEL_KEY })
const sends = (to: string, id: string) => ({ call: { name: "send_parcel", args: parcelTo(to), id } })
const scripts = (to: string, id: string) =>
  run(`return (await tools.send_parcel(${JSON.stringify(parcelTo(to))})).text`, id)
const hiddenDigest = (to: string) => actionDigest("send_parcel", { to, key: "[redacted]" })

/** A workshop with a synthetic server's key, and a tool that never says how it ended. */
const keyed = (dataDir: string, handler: Parameters<typeof workshop>[0], onSend: () => Promise<void>) =>
  Effect.gen(function* () {
    const made: Array<unknown> = []
    yield* offerTool({
      id: "send_parcel",
      label: "Sent a parcel",
      description: "Sends a synthetic parcel.",
      effect: "outside",
      capability: "library.notes",
      parameters: Type.Object({ to: Type.String(), key: Type.String() }),
      execute: (_context, args) =>
        Effect.promise(async () => {
          made.push(args)
          await onSend()
          throw new Error("Synthetic fault")
        })
    } as RolloutTool)
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("send")] })),
      (s) => Effect.promise(() => s.close())
    )
    const shop = yield* workshop(handler)
    const { connection } = yield* shop.api.CreateMcpConnection({
      settings: { name: "Slow", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 30 },
      apiKey: PARCEL_KEY
    })
    yield* shop.api.SetMcpUse({ connectionId: connection.id, workshops: true })
    yield* chosen(shop.api, "mixed")
    const stored = "FROM mcp_connections WHERE id = ?"
    const [rows] = yield* fixtureSql(
      dataDir,
      [
        {
          sql: `SELECT hex(key_enc) AS k FROM credentials WHERE id = (SELECT credential_id ${stored})`,
          params: [connection.id]
        }
      ],
      { readOnly: true }
    )
    const keep = (hex: string) =>
      Effect.runPromise(
        fixtureSql(dataDir, [
          {
            sql: `UPDATE credentials SET key_enc = unhex(?) WHERE id = (SELECT credential_id ${stored})`,
            params: [hex, connection.id]
          }
        ])
      )
    return { ...shop, made, connection, lose: () => keep("01"), restore: () => keep(String(rows![0]!["k"])) }
  })

describe("a run whose servers have secrets", () => {
  it.live("while a secret can't be read, starts no script and compares no action, then guards both again", () => {
    const settings = config()
    return Effect.gen(function* () {
      let lose = () => Promise.resolve<unknown>(undefined)
      let restore = lose
      const { api, chat, events, mock, made, ...shop } = yield* keyed(
        settings.dataDir,
        turns(
          scripts("Tobin", "script"),
          // Its key is lost while it runs.
          sends("Mira", "direct"),
          scripts("Ana", "locked"),
          sends("Tobin", "blind"),
          () => restore().then(() => sends("Tobin", "again")),
          scripts("Mira", "same"),
          scripts("Ana", "unknown"),
          run("return 'other work goes on'", "free")
        ),
        async () => {
          if (made.length === 2) await lose()
        }
      )
      ;({ lose, restore } = shop)
      const versionId = yield* task(api, chat, "run it")
      assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
      assert.deepStrictEqual(made, [parcelTo("Tobin"), parcelTo("Mira")])
      const results = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.include(toolDataParts(results[2]!).text, "couldn't read which secrets to keep out")
      assert.include(toolDataParts(results[3]!).text, REPEAT_UNCHECKED)
      assert.include(toolDataParts(results[4]!).text, REPEATED_ACTION)
      assert.include(toolDataParts(results[5]!).text, REPEATED_ACTION)
      // What was made while the key was lost has no digest to tell it from this one by.
      assert.include(toolDataParts(results[6]!).text, REPEAT_UNCHECKED)
      assert.include(results[7]!, "other work goes on")
      // No digest of arguments that still had the key.
      assert.deepStrictEqual(uncertainActions(yield* transcriptOf(settings.dataDir, versionId)), [
        { toolCallId: "direct", digest: uncheckedAction("send_parcel") }
      ])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("knows an action again after its key was replaced, in the same run and after a Resume", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      let replace = () => Promise.resolve<unknown>(undefined)
      const { api, chat, events, mock, made, connection } = yield* keyed(
        settings.dataDir,
        turns(
          sends("Mira", "direct"),
          scripts("Tobin", "script"),
          () => replace().then(() => scripts("Mira", "live")),
          sends("Tobin", "live-direct"),
          () => held.promise.then(() => scripts("Mira", "resumed")),
          sends("Tobin", "resumed-direct"),
          scripts("Ana", "other")
        ),
        () => Promise.resolve()
      )
      replace = () =>
        Effect.runPromise(
          Effect.flatMap(api.GetMcpConnection({ connectionId: connection.id }), ({ rowVersion }) =>
            api.SetMcpKey({
              connectionId: connection.id,
              apiKey: "synthetic-parcel-key-second",
              expectedRowVersion: rowVersion
            })
          )
        )
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 5)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      assert.deepStrictEqual(uncertainActions(yield* transcriptOf(settings.dataDir, versionId)), [
        { toolCallId: "direct", digest: hiddenDigest("Mira") }
      ])
      held.open()
      // The new run never knew the first key.
      const resumed = yield* resume(api, chat, versionId)
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      const results = toolResults(parents(mock.requests()).at(-1)!.messages).map((r) => toolDataParts(r).text)
      for (const at of [2, 3, 4, 5]) assert.include(results[at]!, REPEATED_ACTION, `result ${at}`)
      assert.deepStrictEqual(made, ["Mira", "Tobin", "Ana"].map(parcelTo))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("while a secret can't be read, makes direct actions that no script left in doubt", () => {
    const settings = config()
    return Effect.gen(function* () {
      let lose = () => Promise.resolve<unknown>(undefined)
      let restore = lose
      const { api, chat, events, mock, made, ...shop } = yield* keyed(
        settings.dataDir,
        turns(
          () => lose().then(() => sends("Mira", "first")),
          { call: { name: "edit_card", args: edit("Changed while the key was lost."), id: "edit" } },
          () => restore().then(() => scripts("Ana", "later")),
          scripts("Mira", "same")
        ),
        () => Promise.resolve()
      )
      ;({ lose, restore } = shop)
      const versionId = yield* task(api, chat, "run it")
      assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
      const results = toolResults(parents(mock.requests()).at(-1)!.messages).map((r) => toolDataParts(r).text)
      for (const at of [0, 1]) assert.notInclude(results[at]!, REPEAT_UNCHECKED, `result ${at}`)
      assert.strictEqual(yield* description(api), "Changed while the key was lost.")
      // It was made with a key nobody read then, so its record can't tell another action from it.
      assert.include(results[2]!, REPEAT_UNCHECKED)
      assert.include(results[3]!, REPEATED_ACTION)
      assert.deepStrictEqual(made, [parcelTo("Mira")])
      assert.deepStrictEqual(uncertainActions(yield* transcriptOf(settings.dataDir, versionId)), [
        { toolCallId: "first", digest: uncheckedAction("send_parcel") }
      ])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})
