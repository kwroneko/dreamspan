// `run_js` called as a session calls it, over the real script runtime, executor, journal and storage.
// The tools its scripts call, and the chat, are synthetic.
import { NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ScriptRun } from "@dreamspan/shared/scriptJournal.ts"
import { Type } from "@earendil-works/pi-ai"
import { it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import type { PermitInput, PermitResult } from "../../src/agent/approvals.ts"
import { javaScriptCatalog } from "../../src/agent/javascript/catalog.ts"
import { type JavaScriptHost, javaScriptTool } from "../../src/agent/javascript/runTool.ts"
import { scriptJournal } from "../../src/agent/scriptJournal.ts"
import { toolDataParts } from "../../src/agent/toolData.ts"
import { rollDice } from "../../src/agent/tools/dice.ts"
import { callState, makeToolExecutor } from "../../src/agent/toolExecutor.ts"
import { frozenTool, type RolloutTool, type ToolContext, type ToolOutput } from "../../src/agent/tools.ts"
import { Reader, Writer } from "../../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./config.ts"
import { fixtureSql } from "./lcmFixtures.ts"
import { OPEN_LIBRARY } from "./libraryGrants.ts"

export type AnyTool = RolloutTool<never>
export type Execute = (context: ToolContext, args: { readonly n?: number }) => Effect.Effect<ToolOutput, never>

export const tool = (id: string, execute: Execute, extra: Partial<AnyTool> = {}): AnyTool =>
  ({
    id,
    label: id,
    description: id,
    effect: "read",
    // As one of ours, so that what an interruption proves of it is known.
    source: rollDice.source,
    parameters: Type.Object({ n: Type.Optional(Type.Integer()) }, { additionalProperties: false }),
    execute,
    ...extra
  }) as unknown as AnyTool
/** The one MCP connection `setup` makes. */
export const SERVER = "server"
/** A workshop whose reply is being written: the run the scripts are in. */
export const setup = (dataDir: string) =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const said = yield* writer.AppendMessage({
      userId,
      chatId: chat.id,
      forkId: chat.currentForkId,
      parentSlotId: chat.activeLeafSlotId as SlotId | null,
      branch: false,
      commitDraft: null,
      version: new NewVersion({
        speakerEntityId: null,
        writer: "model",
        content: "",
        status: "generating",
        macroMode: "verbatim",
        origin: "generated"
      })
    })
    const rolloutId = `run-${said.version.id}`
    const sql = (...statements: Parameters<typeof fixtureSql>[1]) => fixtureSql(dataDir, statements)
    yield* sql(
      {
        sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
          VALUES(?,?,?,'workshop','running',?,'assistant','interactive','default',1,1)`,
        params: [rolloutId, chat.id, said.forkId, said.slotId]
      },
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
        params: [rolloutId, JSON.stringify({ agent: { contract: "final_text" } })]
      },
      { sql: "UPDATE versions SET rollout_id=? WHERE id=?", params: [rolloutId, said.version.id] },
      {
        sql: "INSERT INTO mcp_connections(id,owner_user_id,name,key,transport,url,created_at,updated_at) VALUES(?,?,'S','s','streamable-http','https://mcp.example.test/',1,1)",
        params: [SERVER, userId]
      }
    )
    const scripts = (scope: string | null = null) =>
      Effect.map(
        scriptJournal({ reader, writer, userId, rolloutId, scope }).scripts({ detail: true }),
        (all): ReadonlyArray<ScriptRun> => all.filter((s) => s.scope === scope)
      )
    /** What the calls left in the reply's state. */
    const saved = Effect.map(
      sql({
        sql: "SELECT value_json AS v FROM state_events WHERE key='var.set' AND version_id=? ORDER BY seq",
        params: [said.version.id]
      }),
      ([rows]) => rows!.map((row) => JSON.parse(String(row["v"])) as { name: string; value: number })
    )
    return {
      api,
      reader,
      writer,
      userId,
      chatId: chat.id,
      forkId: said.forkId,
      slotId: said.slotId,
      versionId: said.version.id,
      rolloutId,
      dataDir,
      sql,
      scripts,
      saved
    }
  })
export type Setup = Effect.Success<ReturnType<typeof setup>>

export interface Options {
  /** Offered but gone, as a name frozen with the run whose tool isn't there any more. */
  readonly missing?: ReadonlyArray<AnyTool>
  readonly host?: Partial<JavaScriptHost>
  readonly permit?: (input: PermitInput) => Effect.Effect<PermitResult>
  readonly outer?: string
  readonly dangling?: boolean
  readonly vision?: boolean
  readonly media?: ToolContext["media"]
  readonly stage?: string
  readonly story?: boolean
  /** Tools of the offer that a loading call has to load. */
  readonly deferred?: ReadonlyArray<string>
  readonly sight?: ToolContext["sight"]
  /** Where the call stands in its chat, for tools that read there. */
  readonly context?: Partial<ToolContext>
}

/** One `run_js` call, as the session makes it: checked, run and settled. The text is what a model gets. */
export const runJs = (t: Setup, code: string, tools: ReadonlyArray<AnyTool>, options: Options = {}) =>
  Effect.gen(function* () {
    const outer = options.outer ?? "outer"
    const cache = new Map<string, unknown>()
    const claimed = new Set([outer])
    const offered = [...tools, ...(options.missing ?? [])].map((each) => ({
      ...frozenTool(each),
      ...(options.deferred?.includes(each.id) ? { deferred: true as const } : {})
    }))
    const scoped = (id: string) => (options.stage === undefined ? id : `${options.stage}:${id}`)
    const { reader, writer } = t
    const runTool = javaScriptTool({
      config: { memoryMb: 256, totalMemoryMb: 4096, activeSeconds: 15 },
      catalog: javaScriptCatalog({ tools: offered, images: true }),
      reader,
      writer,
      scope: options.stage ?? null,
      resolve: (name) => tools.find((each) => each.id === name),
      ...options.host
    }) as unknown as AnyTool
    const executor = makeToolExecutor({
      userId: t.userId,
      rolloutId: t.rolloutId,
      reader,
      writer,
      tools: [runTool, ...tools],
      offered: [frozenTool(runTool), ...offered],
      admits: () => true,
      quotesAll: options.story !== true,
      allowsOutside: options.story !== true,
      scoped,
      context: (toolCallId, parentCallId) =>
        ({
          userId: t.userId,
          chatId: t.chatId,
          rolloutId: t.rolloutId,
          toolCallId,
          ...(parentCallId ? { parentCallId } : {}),
          vision: options.vision === true,
          ...(options.media ? { media: options.media } : {}),
          viewers: null,
          leafSlotId: null,
          cache,
          offer: { kind: "workshop", tools: offered, loaded: new Set(), cardSkills: [] },
          ...(options.sight ? { sight: options.sight } : {}),
          ...options.context,
          reader,
          // A stage's own storage adds its scope, as the session gives it to tools.
          writer: {
            ...writer,
            ApplyRolloutEffect: (row: Parameters<typeof writer.ApplyRolloutEffect>[0]) =>
              writer.ApplyRolloutEffect({ ...row, toolCallId: scoped(row.toolCallId) })
          }
        }) as unknown as ToolContext,
      cache,
      onWaiting: () => {},
      claim: (id) => !claimed.has(id) && !!claimed.add(id),
      over: () => undefined,
      irreversible: () => {},
      ...(options.permit ? { permit: options.permit } : {})
    })
    const own = yield* executor.attempt({
      tool: runTool,
      id: outer,
      args: { code },
      dangling: options.dangling === true,
      state: callState()
    })
    const { result, quote } = yield* executor.settle({ tool: runTool, id: outer, own })
    const parts = toolDataParts(result.text)
    return { result, quote, text: parts.text, frame: parts.frame ?? "" }
  })

export const test = (
  name: string,
  body: (t: Setup) => Effect.Effect<void, unknown, Reader | Writer | HttpServer.HttpServer | Scope.Scope>
) =>
  it.live(name, () => {
    const config = testConfig()
    return Effect.flatMap(setup(config.dataDir), body).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
