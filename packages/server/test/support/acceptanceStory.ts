// The game master and compendium scenario of spec/JAVASCRIPT.md §§2, 8 and 10 on a real server: a
// scripted GM stage with roll_dice and a real MCP client's compendium tools, which hands off to a
// plain Writer. Everything the model does comes from the test's `GmStrategy`, so the same story runs
// with direct calls or, once sessions offer it, with one `run_js` call. Synthetic data, loopback only.
import type { ServerResponse } from "node:http"
import { builtinModelSlot, builtinPresetSlot, builtinToolSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { SlotId, Version, VersionId, VersionStatus } from "@dreamspan/shared/chat.ts"
import type { McpConnection } from "@dreamspan/shared/mcp.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { assert } from "@effect/vitest"
import { Effect, type Layer, type Scope } from "effect"
import { FINISH_STAGE } from "../../src/agent/workflowEngine.ts"
import type { AppConfigShape } from "../../src/config.ts"
import { prepareTokenizer } from "../../src/importer/tokenizer.ts"
import { type AcceptanceWire, type ModelCall, pairedResults, type SentCall } from "./acceptanceWires.ts"
import { client, posted, serverLayer, testConfig } from "./config.ts"
import { type FakeMcpServer, startFakeMcpServer } from "./fakeMcpServer.ts"
import { eventually, finished, generateReply } from "./generation.ts"
import { json, type Recorded, startMockProvider } from "./mockProvider.ts"
import { unquoteToolData } from "./toolData.ts"

/** What the search returns of a record; the fetch returns the whole record. */
interface CompendiumMatch {
  readonly id: string
  readonly name: string
  readonly room: string
  readonly summary: string
}
export interface CompendiumRecord extends CompendiumMatch {
  readonly targetAC: number
  readonly damage: string
  /** Only ever for the GM. */
  readonly secret: string
}
/** 1d20+4 is 5 to 24: the real dice always hit AC 5 and never AC 25. */
export const chapelGuard = (targetAC: number): CompendiumRecord => ({
  id: "npc-chapel-guard",
  name: "Chapel guard",
  room: "chapel",
  summary: "Watches the side door.",
  targetAC,
  damage: "2d4+1",
  secret: "Sworn to the drowned bell."
})
export const harborGuard: CompendiumRecord = {
  ...chapelGuard(12),
  id: "npc-harbor-guard",
  name: "Harbor guard",
  room: "harbor",
  secret: "Takes bribes in salt."
}
/** The only text the server sends of an answer unless `payloadAsText`; the data is structured. */
export const COMPENDIUM_LABEL = "Compendium answer ready."
const WRITER_REPLY = "The chapel bell tolls once."
const GM_INSTRUCTIONS = "ACCEPTANCE_GM: settle the guard's attack, then hand off."

/** The compendium as the story set it up, for a test or a strategy to revoke or break. */
interface CompendiumAccess {
  readonly api: Effect.Success<ReturnType<typeof client>>
  /** The user's connection to the server, as it was made. */
  readonly connection: McpConnection
  /** The server itself. */
  readonly compendium: FakeMcpServer
  /** Its tools' names as offered. */
  readonly names: { readonly search: string; readonly get: string }
}
/** What the GM's next request shows it. */
interface GmView extends CompendiumAccess {
  /** This turn's calls so far, in order, each with the result the request has under its id, unquoted. */
  readonly results: ReadonlyArray<{
    readonly id: string
    readonly call: ModelCall
    readonly text: string
    /** Whether the request marks it as an error, on the wires that can. */
    readonly failed?: boolean
  }>
}
/**
 * The scripted GM: from what the request shows, its next calls, sent as one turn. If it throws or
 * rejects, the story fails with that error at once.
 */
export type GmStrategy = (view: GmView) => ReadonlyArray<ModelCall> | Promise<ReadonlyArray<ModelCall>>
/** How a turn is expected to end. */
type TurnEnd = Exclude<VersionStatus, "generating">

export const finishStage = (brief: string): ModelCall => ({ name: FINISH_STAGE, args: { brief } })

interface ModelRequest {
  readonly from: "gm" | "writer"
  readonly recorded: Recorded
  /** The tools it offers, by name. */
  readonly tools: ReadonlyArray<string>
}
export interface AcceptanceTurn {
  readonly versionId: VersionId
  readonly slotId: SlotId
  /** The reply as the turn left it: an incomplete one has its status, error and partial text. */
  readonly version: Version
  /** Every request the provider got in the turn, whole and in order. */
  readonly requests: ReadonlyArray<ModelRequest>
  /** Every call the GM's model made, in order, finish_stage included. */
  readonly calls: ReadonlyArray<SentCall>
  /** Every `tools/call` the compendium got, by its own names, whichever path sent it. */
  readonly lookups: ReadonlyArray<ModelCall>
  /** From the user's message being sent to the reply being complete. */
  readonly wallMs: number
}

/** pi-ai declares it to Anthropic to anchor the cache; no model can call it. */
const PLACEHOLDER = "__pi_deferred_placeholder__"
const nameIn = (definition: Record<string, unknown>) =>
  String((definition.function as { name?: string } | undefined)?.name ?? definition.name)

const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties)
})

/** Starts the story and plays its first turn; `play` adds a turn, by another strategy if given. */
export const acceptanceStory = (options: {
  readonly wire: AcceptanceWire
  readonly records: ReadonlyArray<CompendiumRecord>
  /** Sends the structured payload as a text block too, as MCP recommends for older clients. */
  readonly payloadAsText?: boolean
  /** Fields over the GM's stage, such as its JavaScript mode. */
  readonly stage?: Partial<WorkflowStage>
  readonly gm: GmStrategy
  /** How the first turn is expected to end; by default complete, with the Writer's reply. */
  readonly ends?: TurnEnd
}) =>
  Effect.gen(function* () {
    const { wire } = options
    const fresh = () => ({
      requests: [] as Array<ModelRequest>,
      calls: [] as Array<SentCall>,
      lookups: [] as Array<ModelCall>,
      started: performance.now()
    })
    let turn = fresh()
    /** Every call of the whole story by its id, so no two share one. */
    const made = new Map<string, SentCall>()
    let gm = options.gm

    // The first error in the scripted provider ends the story: nothing after it means anything.
    let broken = false
    let breakStory!: (error: unknown) => void
    const breaks = new Promise<never>((_, reject) => {
      breakStory = (error) => {
        broken = true
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    breaks.catch(() => undefined)
    /** The wait for a turn, ended by that error instead of its own time limit. */
    const unlessBroken = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
      Effect.raceFirst(
        Effect.promise(() => breaks),
        wait
      )
    /** A status the app doesn't retry. */
    const refuse = (res: ServerResponse): void => {
      if (res.headersSent) res.end()
      else json(res, 400, { error: { message: "The scripted model broke." } })
    }

    /** This turn's calls with their results; an earlier turn's in the request are checked, then left out. */
    const shown = (body: Record<string, unknown>, calls: ReadonlyArray<SentCall>): GmView["results"] => {
      const paired = new Map(pairedResults(wire, body).map((result) => [result.id, result]))
      for (const { id, name } of paired.values())
        if (made.get(id)?.name !== name) throw new Error(`The model never made the call ${id} to ${name}.`)
      return calls.map((call) => {
        const result = paired.get(call.id)
        if (!result) throw new Error(`The request left out the call ${call.id} and its result.`)
        const { failed } = result
        const text = unquoteToolData(result.text)
        return { id: call.id, call, text, ...(failed === undefined ? {} : { failed }) }
      })
    }

    const compendium = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startFakeMcpServer({
          tools: [
            {
              name: "compendium_search",
              description: "Search the compendium by name or room.",
              inputSchema: object({ query: { type: "string" } })
            },
            {
              name: "compendium_get",
              description: "Get one compendium record.",
              inputSchema: object({ id: { type: "string" } })
            }
          ],
          call: async (name, args) => {
            turn.lookups.push({ name, args })
            const words = String(args.query).toLowerCase().split(/\s+/)
            const structuredContent =
              name === "compendium_search"
                ? {
                    matches: options.records
                      .filter((r) => words.some((word) => `${r.name} ${r.room}`.toLowerCase().includes(word)))
                      .map(({ id, name, room, summary }): CompendiumMatch => ({ id, name, room, summary }))
                  }
                : options.records.find((r) => r.id === args.id)
            if (!structuredContent) return { content: [{ type: "text", text: "No such record." }], isError: true }
            return {
              content: [
                { type: "text", text: COMPENDIUM_LABEL },
                ...(options.payloadAsText ? [{ type: "text", text: JSON.stringify(structuredContent) }] : [])
              ],
              structuredContent
            }
          }
        })
      ),
      (server) => Effect.promise(() => server.close())
    )
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startMockProvider(async (recorded, res) => {
          if (broken) return refuse(res)
          // A strategy can outlast the turn it was asked in.
          const asked = turn
          try {
            const body = recorded.body ?? {}
            const from = recorded.raw?.includes(GM_INSTRUCTIONS) ? "gm" : "writer"
            asked.requests.push({
              from,
              recorded,
              tools: wire
                .definitions(body)
                .map(nameIn)
                .filter((name) => name !== PLACEHOLDER)
            })
            if (from === "writer") {
              wire.say(res, WRITER_REPLY)
              return
            }
            const next = await gm({ ...access, results: shown(body, asked.calls) })
            // The app hung up, so the model's calls never reached it.
            if (res.destroyed) return
            const calls = next.map((call, i) => ({ ...call, id: `call_${made.size + i + 1}` }))
            for (const call of calls) made.set(call.id, call)
            asked.calls.push(...calls)
            wire.call(res, calls)
          } catch (error) {
            breakStory(error)
            refuse(res)
          }
        })
      ),
      (server) => Effect.promise(() => server.close())
    )

    const api = yield* client()
    const { connection, check } = yield* api.CreateMcpConnection({
      settings: {
        name: "Compendium",
        about: "Rules and rooms",
        transport: "streamable-http",
        url: compendium.streamableUrl,
        timeoutS: 30
      }
    })
    assert.isTrue(check.ok, check.detail)
    const exposed = (name: string) => connection.tools.find((tool) => tool.name === name)!.exposed
    const names = { search: exposed("compendium_search"), get: exposed("compendium_get") }
    const access: CompendiumAccess = { api, connection, compendium, names }

    const common = { enabled: true, blocking: true, modelSlot: "main", presetSlot: "main" } as const
    const workflow = yield* api.CreateWorkflow({
      label: "Acceptance",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: {
          models: [builtinModelSlot("main")],
          presets: [builtinPresetSlot("main")],
          tools: [builtinToolSlot("research")]
        },
        stages: [
          {
            ...common,
            id: "gm",
            name: "Game Master",
            kind: "stage",
            after: [],
            builtinTools: ["roll_dice"],
            toolSlots: ["research"],
            instructions: GM_INSTRUCTIONS,
            handoffs: [{ to: "reply", mode: "required" }],
            ...options.stage
          },
          {
            ...common,
            id: "reply",
            name: "Writer",
            kind: "reply",
            after: ["gm"],
            builtinTools: [],
            toolSlots: [],
            instructions: "",
            handoffs: []
          }
        ]
      }
    })
    yield* api.SetSlotToolBinding({
      scopeKey: slotScopeKey(workflow.id, "builtin", "tool", "research"),
      items: [{ kind: "mcp_server", connectionId: connection.id }]
    })

    const events: Array<ChatEvent> = []
    const { chat, version } = yield* unlessBroken(
      generateReply(api, {
        connection: { kind: wire.kind, baseUrl: `${mock.url}${wire.basePath}`, apiKey: "synthetic-key" },
        modelKey: wire.model,
        // The default for an unknown model has no room for a long result.
        model: { tools: true, context: 200_000 },
        content: "The guard swings at me.",
        events,
        before: (c) =>
          Effect.gen(function* () {
            yield* api.ChangeCast({
              chatId: c.id,
              forkId: c.currentForkId,
              slotId: c.activeLeafSlotId,
              change: { _tag: "Workflow", ref: workflow.id }
            })
            turn = fresh()
          })
      })
    )
    const ended = (versionId: VersionId, slotId: SlotId, ends: TurnEnd): AcceptanceTurn => {
      const done = finished(events, versionId)!
      assert.strictEqual(done.status, ends, JSON.stringify(done.error))
      if (ends === "complete") assert.strictEqual(done.content, WRITER_REPLY)
      return { versionId, slotId, version: done, ...turn, wallMs: Math.round(performance.now() - turn.started) }
    }
    const first = ended(version.id, version.slotId, options.ends ?? "complete")

    const play = (
      parentSlotId: SlotId,
      content: string,
      strategy: GmStrategy = options.gm,
      ends: TurnEnd = "complete"
    ) =>
      unlessBroken(
        Effect.gen(function* () {
          turn = fresh()
          gm = strategy
          const sent = yield* posted(api.SendMessage({ chatId: chat.id, parentSlotId, branch: false, content }))
          const { entry } = yield* posted(
            api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false })
          )
          yield* eventually(() => finished(events, entry.version.id) !== undefined)
          return ended(entry.version.id, entry.slotId, ends)
        })
      )
    return { ...access, records: options.records, provider: mock, chat, events, first, play }
  })

/** Runs a test of the story on a server of its own, with any settings of it over the defaults. */
export const runStory = <A, E>(
  test: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serverLayer>> | Scope.Scope>,
  config: Partial<AppConfigShape> = {}
) => test.pipe(Effect.scoped, Effect.provide(serverLayer(testConfig(config))))

/** Every string and key in a request, decoded, so nothing hides behind JSON's escapes. */
export const textIn = (value: unknown): string => {
  if (typeof value === "string") return value
  if (typeof value !== "object" || value === null) return ""
  return Object.entries(value)
    .map(([key, inner]) => (Array.isArray(value) ? textIn(inner) : `${key}\n${textIn(inner)}`))
    .join("\n")
}

/**
 * That the turn's one Writer request offers no tools and has exactly `handoff` from the GM, once.
 * Outside it nothing of the compendium may appear: no field of any record, tool name or payload key.
 */
export const assertPlainWriter = (
  turn: Pick<AcceptanceTurn, "requests">,
  records: ReadonlyArray<CompendiumRecord>,
  handoff: string
) => {
  const writers = turn.requests.filter((r) => r.from === "writer")
  assert.lengthOf(writers, 1)
  assert.isEmpty(writers[0]!.tools)
  const around = textIn(writers[0]!.recorded.body).split(
    `<stage_handoff from="Game Master">\n${handoff}\n</stage_handoff>`
  )
  assert.lengthOf(around, 2, "the Writer gets the GM's handoff once, word for word")
  // Its own earlier replies are the Writer's to see.
  const rest = around.join("\n").replaceAll(WRITER_REPLY, "").toLowerCase()
  for (const [field, value] of records.flatMap((record) => Object.entries(record)))
    if (typeof value === "string")
      assert.isFalse(rest.includes(value.toLowerCase()), `a record's ${field} reached the Writer: ${value}`)
  assert.notMatch(rest, /compendium|matches|targetac|tool_data|<stage_handoff/)
}

/**
 * What a turn cost, from what was really sent. Tokens are counted locally over JSON as it was on
 * the wire, so billed counts differ. Cache reads aren't here: a scripted provider has no cache.
 */
export const turnMetrics = (wire: AcceptanceWire, turn: AcceptanceTurn) =>
  Effect.promise(async () => {
    const count = await prepareTokenizer(wire.encoding)
    const sum = (texts: ReadonlyArray<string>) => texts.reduce((total, text) => total + count(text), 0)
    const from = (who: ModelRequest["from"]) => turn.requests.filter((r) => r.from === who)
    const gm = from("gm")
    return {
      gmRequests: gm.length,
      writerRequests: from("writer").length,
      modelCalls: turn.calls.length,
      lookups: turn.lookups.length,
      /** Every request of the turn, whole. */
      requestTokens: sum(turn.requests.map((r) => r.recorded.raw!)),
      /** The GM's tools, in each of its requests. */
      definitionTokens: count(JSON.stringify(wire.definitions(gm[0]!.recorded.body!))),
      /** What the model wrote to call tools. */
      argumentTokens: sum(turn.calls.map((call) => JSON.stringify(call.args))),
      /** Tool results, once each, though every later request carries them again. */
      returnedTokens: sum(
        pairedResults(wire, gm.at(-1)!.recorded.body!)
          .filter(({ id }) => turn.calls.some((call) => call.id === id))
          .map(({ text }) => text)
      ),
      wallMs: turn.wallMs
    }
  })
