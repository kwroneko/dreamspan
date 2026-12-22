// A reply whose `run_js` calls are played by hand over the real journal, for what Steps reads of
// them. Synthetic chats, code and results only.
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import { NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { newCardDoc } from "@dreamspan/shared/editing.ts"
import type { ScriptRecovery } from "@dreamspan/shared/scriptJournal.ts"
import { assert, it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import type { ScratchActors } from "../../src/agent/javascript/scratchActors.ts"
import { scriptJournal } from "../../src/agent/scriptJournal.ts"
import { Reader, Writer } from "../../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./config.ts"
import { fixtureSql } from "./lcmFixtures.ts"
import { OPEN_LIBRARY } from "./libraryGrants.ts"

export const CODE = "const found = await tools.search_library({ query: 'harbor' })\nreturn found.text"
const TOOLS = [
  {
    name: "search_library",
    description: "",
    parameters: {},
    label: "Search the library",
    titleField: "query",
    effect: "read"
  },
  {
    name: "create_card",
    description: "",
    parameters: {},
    label: "Create a card",
    titleField: "name",
    effect: "library"
  },
  { name: "roll_dice", description: "", parameters: {}, label: "Roll dice", effect: "read" },
  {
    name: "maps__find",
    description: "",
    parameters: {},
    label: "Maps: find",
    effect: "mcp",
    mcp: {
      connection: "c1",
      connectionName: "Maps",
      host: "maps.example",
      key: "maps",
      catalogRevision: 1,
      tool: "find",
      listedAt: 1
    }
  },
  { name: "agent", description: "", parameters: {}, label: "Start a subagent", effect: "read" }
]

export const setup = (dataDir: string, kind: "workshop" | "generation" = "workshop") =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const sql = (...statements: ReadonlyArray<Parameters<typeof fixtureSql>[1][number]>) =>
      fixtureSql(dataDir, statements)
    const reply = (parentSlotId: SlotId | null) =>
      Effect.gen(function* () {
        const said = yield* writer.AppendMessage({
          userId,
          chatId: chat.id,
          forkId: chat.currentForkId,
          parentSlotId,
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
        yield* sql(
          {
            sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
              VALUES(?,?,?,?,'running',?,'assistant','interactive','default',1,1)`,
            params: [rolloutId, chat.id, said.forkId, kind, said.slotId]
          },
          {
            sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
            params: [rolloutId, JSON.stringify({ agent: { contract: "final_text", tools: TOOLS } })]
          },
          { sql: "UPDATE versions SET rollout_id=? WHERE id=?", params: [rolloutId, said.version.id] }
        )
        return { versionId: said.version.id, slotId: said.slotId, rolloutId }
      })
    const own = yield* reply(chat.activeLeafSlotId as SlotId | null)
    /** A run spawned by the reply's: a background stage's or a subagent's. */
    const spawn = (id: string, role: "sidecar" | "subagent", name: string, callId: string, at = 1) =>
      sql(
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,started_at,spawned_by_rollout_id,spawned_by_call_id,agent_handle)
            VALUES(?,?,?,'running',?,'interactive',1,1,?,?,?,?)`,
          params: [id, chat.id, kind, role, at, own.rolloutId, callId, name]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
          params: [id, JSON.stringify(role === "sidecar" ? { sidecar: { stageId: name } } : {})]
        }
      )
    const journalOf = (rolloutId: string, scope: string | null = null) =>
      scriptJournal({ reader, writer, userId, rolloutId, scope })
    return {
      api,
      reader,
      writer,
      userId,
      chat,
      sql,
      reply,
      spawn,
      journalOf,
      ...own,
      journal: journalOf(own.rolloutId)
    }
  })
export type Setup = Effect.Success<ReturnType<typeof setup>>

export const began = (t: Setup, outer = "1", run = t.journal) =>
  Effect.map(run.start(outer, CODE), (started) => {
    assert.strictEqual(started.state, "started")
    return started.scriptId!
  })
export const dispatched = (
  t: Setup,
  scriptId: string,
  tool: string,
  recovery: ScriptRecovery,
  args: unknown = {},
  run = t.journal
) =>
  Effect.gen(function* () {
    const issued = yield* run.issue(scriptId, { tool, recovery, args })
    yield* run.dispatch(scriptId, issued.callId)
    return issued
  })
/** A row as `askUser` or a permit writes it, answered where `status` says so. */
export const asked = (
  t: Setup,
  rolloutId: string,
  toolCallId: string,
  status: "pending" | "used" = "pending",
  extra: Partial<ApprovalPrompt> = {}
) => {
  const prompt: ApprovalPrompt = {
    rolloutId,
    toolCallId,
    digest: `d-${toolCallId}`,
    capability: "library.cards",
    capabilityLabel: "Look through your cards",
    title: "Look through your cards",
    rows: [],
    uncertain: false,
    ...extra
  }
  const answer = status === "used" ? "allow" : null
  return Effect.as(
    t.sql({
      sql: `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,answer,answered_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,(SELECT count(*) FROM tool_approvals))`,
      params: [
        rolloutId,
        toolCallId,
        prompt.digest,
        prompt.capability,
        JSON.stringify(prompt),
        status,
        answer,
        answer && 1
      ]
    }),
    prompt
  )
}
export const makeCard = (t: Setup, toolCallId: string, name: string) =>
  t.writer.AgentCreateEntity({
    userId: t.userId,
    rolloutId: t.rolloutId,
    toolCallId,
    kind: "card",
    label: name,
    doc: newCardDoc(name),
    tags: []
  })
export const tag = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => (error as { readonly _tag: string })._tag)

export const test = (
  name: string,
  body: (
    dataDir: string
  ) => Effect.Effect<void, unknown, Reader | Writer | ScratchActors | HttpServer.HttpServer | Scope.Scope>
) =>
  it.live(name, () => {
    const config = testConfig()
    return body(config.dataDir).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
