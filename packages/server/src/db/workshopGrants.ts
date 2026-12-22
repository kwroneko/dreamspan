import { withNoteChats, withSwipeState } from "./workshopEffects.ts"
// What the assistant may do in a workshop, and the calls that asked first (spec/WORKSHOP.md §3.4).
// Grants are the owner's rows, one a workshop, capability and target; approvals bind an answer to
// one call (its rollout, id and arguments' digest). Only the owner's own RPCs write either: the
// agent session hands its tools a writer without these operations (agent/tools.ts).
import { User } from "@dreamspan/shared/domain.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { ApprovalRefused } from "@dreamspan/shared/workshopApi.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import { query, transaction } from "./tx.ts"
import { displayEndOf } from "./displayPath.ts"
import type { StoryAt } from "@dreamspan/shared/chat.ts"
import { toRolloutEffect } from "./workshopEffects.ts"
import { withReversions } from "./changeReversals.ts"
import { childEffects, newestFirst, resumeLineage as lineage } from "./subagentEffects.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { callsFrom } from "../agent/steps.ts"
import { attributedEffects } from "./versionEffects.ts"
import { capabilityDefaults, resolveMode, workshopCapabilities } from "../agent/capabilities.ts"
import { writeClassGrant } from "./workshopSight.ts"
import { INSTRUCTION_TRUST, readSetting, writeSetting } from "./settings.ts"

type Sql = SqlClient.SqlClient

// Trust belongs to the owner and workshop across branches. Never restore it by
// replaying chat events or importing a card, and never store the file here.
const instructionTrust = (sql: Sql, userId: string, chatId: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ role: string }>`SELECT u.role FROM users u JOIN chats c ON c.owner_user_id = u.id
      WHERE u.id = ${userId} AND u.disabled_at IS NULL AND c.id = ${chatId} AND c.kind = 'workshop'
        AND c.deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM state_events WHERE chat_id = c.id AND key = 'workshop.attached')`
    if (!row) return yield* new NotFound({ entity: "workshop", id: chatId })
    const { value, revision } = yield* readSetting(sql, "user", userId, INSTRUCTION_TRUST)
    const all = (value ?? {}) as Record<string, Record<string, string>>
    return { admin: row.role === "admin", revision, trusted: all[chatId] ?? {}, all }
  })

/** A chat of the user's whose kind permits outside effects: a workshop. */
const ownedWorkshop = (sql: Sql, userId: string, chatId: string) =>
  Effect.gen(function* () {
    const [chat] = yield* sql<{ kind: string }>`SELECT kind FROM chats
      WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
    if (!chat || chatKinds.get(chat.kind)?.allowsOutside !== true)
      return yield* new NotFound({ entity: "workshop", id: chatId })
    return chat
  })

/** The rollout, in a chat the user owns. */
const ownedRollout = (sql: Sql, userId: string, rolloutId: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      chat_id: string
      status: string
    }>`SELECT r.chat_id, r.status FROM rollouts r JOIN chats c ON c.id = r.chat_id
      WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
    if (!row) return yield* new NotFound({ entity: "rollout", id: rolloutId })
    return row
  })

/** The same gate runs before a file read and, for portraits, inside the card transaction. */
export const authorizePluginTool = (
  sql: Sql,
  {
    userId,
    rolloutId,
    toolCallId,
    capability,
    digest,
    requireApproval,
    requireFiles,
    rollback
  }: Parameters<Parameters<typeof ReadOps.of>[0]["AuthorizePluginTool"]>[0]
) =>
  Effect.gen(function* () {
    const run = yield* ownedRollout(sql, userId, rolloutId)
    const [chat] = yield* sql`SELECT 1 FROM chats c WHERE c.id = ${run.chat_id} AND c.kind = 'workshop'
          AND NOT EXISTS (SELECT 1 FROM state_events WHERE chat_id = c.id AND key = 'workshop.attached')`
    const [user] = yield* sql<
      typeof User.Type
    >`SELECT id,handle,display_name AS displayName,role FROM users WHERE id = ${userId} AND disabled_at IS NULL`
    if (!chat || !user || run.status !== "running")
      return yield* new ApprovalRefused({
        message: requireFiles
          ? "This call needs a running, standalone workshop with Files."
          : "Plugin tools need a running, standalone workshop."
      })
    const grants = yield* sql<{
      capability: string
      mode: "off" | "ask" | "allow"
    }>`SELECT capability,mode FROM workshop_grants WHERE chat_id = ${run.chat_id}
          AND target = '' AND (expires_at IS NULL OR expires_at > ${Date.now()})`
    const standing = new Map(grants.map((g) => [g.capability, g.mode]))
    const mode = resolveMode({ workshopCapabilities, capabilityDefaults }, standing, capability, "outside")
    if (mode === "off") return yield* new ApprovalRefused({ message: "This capability is off in this workshop." })
    const filesMode = requireFiles
      ? resolveMode({ workshopCapabilities, capabilityDefaults }, standing, "files", "outside")
      : "allow"
    if (filesMode === "off") return yield* new ApprovalRefused({ message: "Files are off in this workshop." })
    if (requireApproval || filesMode === "ask" || (mode === "ask" && !rollback)) {
      const [approval] =
        yield* sql`SELECT 1 FROM tool_approvals WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}
            AND capability = ${capability} AND digest = ${digest ?? ""} AND status = 'used' AND (answer = 'allow' OR (${requireApproval || requireFiles ? 1 : 0} = 0 AND answer = 'allow_chat'))`
      if (!approval) return yield* new ApprovalRefused({ message: "This exact call needs your approval." })
    }
    return new User(user)
  })

const approvalCapabilityOff = Effect.fnUntraced(function* (
  sql: Sql,
  userId: string,
  chatId: string,
  capability: string,
  target: string
) {
  const grants = yield* sql<{ target: string; mode: "off" | "ask" | "allow" }>`SELECT target, mode
    FROM workshop_grants WHERE chat_id = ${chatId} AND owner_user_id = ${userId}
      AND capability = ${capability} AND target IN ('', ${target})
      AND (expires_at IS NULL OR expires_at > ${Date.now()})`
  if (target !== "" && grants.some((grant) => grant.target === target && grant.mode === "off")) return true
  const standing = grants.filter((grant) => grant.target === "").map((grant) => [capability, grant.mode] as const)
  return resolveMode({ workshopCapabilities, capabilityDefaults }, new Map(standing), capability, "outside") === "off"
})

const capabilityOff = () =>
  new ApprovalRefused({ message: "This capability is turned off. Look again before allowing it." })

export const writeGrant = (
  sql: Sql,
  userId: string,
  chatId: string,
  capability: string,
  mode: string | null,
  target = ""
) =>
  mode === null
    ? sql`DELETE FROM workshop_grants WHERE chat_id = ${chatId} AND capability = ${capability} AND target = ${target}`
    : sql`INSERT INTO workshop_grants ${sql.insert({
        chat_id: chatId,
        capability,
        target,
        owner_user_id: userId,
        mode,
        expires_at: null,
        updated_at: Date.now()
      })} ON CONFLICT (chat_id, capability, target) DO UPDATE SET mode = excluded.mode,
        expires_at = NULL, updated_at = excluded.updated_at`

export const makeWorkshopGrantWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    ClearCapabilityGrants: ({ capability }) =>
      sql<{ n: number }>`DELETE FROM workshop_grants WHERE capability = ${capability} RETURNING 1 AS n`.pipe(
        Effect.map((rows) => rows.length),
        transaction(sql, "ClearCapabilityGrants")
      ),
    WriteInstructionTrust: ({ userId, chatId, path, digest, revision }) =>
      Effect.gen(function* () {
        const { all, trusted } = yield* instructionTrust(sql, userId, chatId)
        if (digest === null) delete trusted[path]
        else trusted[path] = digest
        if (Object.keys(trusted).length) all[chatId] = trusted
        else delete all[chatId]
        yield* writeSetting(sql, "user", userId, INSTRUCTION_TRUST, all, revision)
      }).pipe(transaction(sql, "WriteInstructionTrust")),
    SetWorkshopGrant: ({ userId, chatId, capability, mode, target, consent }) =>
      Effect.gen(function* () {
        yield* ownedWorkshop(sql, userId, chatId)
        if (target !== undefined && target !== "") {
          // One target of a capability (an MCP server, spec/MCP.md §5.1): only its own row, and
          // Off ends that server's waiting "Run it again" questions in this workshop.
          yield* writeGrant(sql, userId, chatId, capability, mode, target)
          if (mode === "off")
            yield* sql`UPDATE tool_approvals SET status = CASE WHEN status = 'allowed' THEN 'used' ELSE 'cancelled' END
              WHERE capability = ${capability} AND status IN ('pending', 'allowed')
                AND json_extract(prompt_json, '$.rerun.connectionId') = ${target}
                AND rollout_id IN (SELECT id FROM rollouts WHERE chat_id = ${chatId})`
          return
        }
        yield* writeGrant(sql, userId, chatId, capability, mode)
        // Choosing a capability's standing anew also forgets what was allowed for exact content
        // under it (a card skill "allowed in this workshop"): the chip is where that is undone.
        yield* sql`DELETE FROM workshop_grants WHERE chat_id = ${chatId} AND capability = ${capability} AND target <> ''`
        // The consent the user gave with this choice, if any (§3.7): only with a grant that turns it on.
        if (consent !== undefined && mode !== null && mode !== "off")
          yield* writeGrant(sql, userId, chatId, capability, "allow", consent)
        if (mode === "off")
          yield* sql`UPDATE tool_approvals SET status = CASE WHEN status = 'allowed' THEN 'used' ELSE 'cancelled' END
            WHERE capability = ${capability} AND status IN ('pending', 'allowed')
              AND rollout_id IN (SELECT id FROM rollouts WHERE chat_id = ${chatId})`
      }).pipe(transaction(sql, "SetWorkshopGrant")),
    RequestToolApproval: ({ userId, rolloutId, toolCallId, digest, capability, prompt }) =>
      Effect.gen(function* () {
        const run = yield* ownedRollout(sql, userId, rolloutId)
        if (run.status !== "running") return yield* new ApprovalRefused({ message: "This run is no longer running." })
        if (yield* approvalCapabilityOff(sql, userId, run.chat_id, capability, prompt.rerun?.connectionId ?? ""))
          return yield* capabilityOff()
        const rows = yield* sql`INSERT INTO tool_approvals ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: toolCallId,
          digest,
          capability,
          prompt_json: JSON.stringify(prompt),
          status: "pending",
          answer: null,
          note: null,
          created_at: Date.now(),
          answered_at: null
        })} ON CONFLICT (rollout_id, tool_call_id) DO NOTHING RETURNING tool_call_id`
        if (rows.length !== 1)
          return yield* new ApprovalRefused({ message: "This call already asked. Use a new call." })
      }).pipe(transaction(sql, "RequestToolApproval")),
    AnswerToolApproval: ({ userId, rolloutId, toolCallId, digest, answer, note }) =>
      Effect.gen(function* () {
        const { chat_id } = yield* ownedRollout(sql, userId, rolloutId)
        const [row] = yield* sql<{
          status: string
          digest: string
          capability: string
          prompt_json: string
        }>`SELECT status, digest, capability, prompt_json
          FROM tool_approvals WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (!row) return yield* new NotFound({ entity: "approval", id: toolCallId })
        const asked = JSON.parse(row.prompt_json) as {
          storyAt?: StoryAt
          grantTarget?: unknown
          once?: unknown
          rerun?: { connectionId: string }
          scoped?: { card?: { entityId: string } }
        }
        // Allow always answers only a library class's question; for a card, the one the server
        // named when it asked (spec/WORKSHOP-CARDS.md §2.4), never one the answer names.
        if ((answer === "allow_card" || answer === "allow_always") && asked.scoped === undefined)
          return yield* new ApprovalRefused({ message: "This can't be allowed always." })
        if (answer === "allow_card" && asked.scoped?.card === undefined)
          return yield* new ApprovalRefused({ message: "This workshop has no assistant card to allow it for." })
        const expectedAt = asked.storyAt
        // Server-written with the request: the client's answer can't name other content.
        const target = typeof asked.grantTarget === "string" ? asked.grantTarget : ""
        // A positioned call is allowed only while its story branch still ends where it did when
        // asked (spec/WORKSHOP-BRANCHES.md §2.2: the server's position, not a tab's).
        if (answer !== "deny" && expectedAt) {
          const [fork] = yield* sql<{ id: string; tip_slot_id: string | null }>`SELECT f.id, f.tip_slot_id
            FROM forks f JOIN chats s ON s.id = f.chat_id WHERE f.id = ${expectedAt.forkId}
              AND s.id = ${expectedAt.chatId} AND s.owner_user_id = ${userId} AND s.deleted_at IS NULL
              AND f.deleted_at IS NULL`
          const leaf = fork ? yield* displayEndOf(sql, expectedAt.chatId, fork) : undefined
          if (leaf !== expectedAt.leafSlotId)
            return yield* new ApprovalRefused({
              message: "The story moved on since this was asked. Send the request again."
            })
        }
        if (row.digest !== digest)
          return yield* new ApprovalRefused({ message: "This answer is for a different request. Look again." })
        const [run] = yield* sql<{ status: string }>`SELECT status FROM rollouts WHERE id = ${rolloutId}`
        if (row.status !== "pending" || run?.status !== "running")
          return yield* new ApprovalRefused({ message: "This was already answered." })
        if (yield* approvalCapabilityOff(sql, userId, chat_id, row.capability, asked.rerun?.connectionId ?? ""))
          return yield* capabilityOff()
        // Running an interrupted MCP call again is one answer for one call (spec/MCP.md §8.3).
        // A question for this one call only (a server plugin's commit from Files) has no standing answer.
        if (answer === "allow_chat" && (row.capability === "mcp" || asked.once === true))
          return yield* new ApprovalRefused({ message: "This can only be answered for this call." })
        if (
          answer === "allow_chat" &&
          target === "" &&
          workshopCapabilities.get(row.capability)?.modes?.includes("allow") === false
        )
          return yield* new ApprovalRefused({ message: "This capability must ask each time." })
        // A standing answer (for the card, always) is kept in its setting; the row is this call's Allow.
        const stored = answer === "allow_card" || answer === "allow_always" ? "allow" : answer
        yield* sql`UPDATE tool_approvals SET status = ${answer === "deny" ? "denied" : "allowed"}, answer = ${stored},
          note = ${note}, answered_at = ${Date.now()} WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (answer === "allow_chat") {
          yield* ownedWorkshop(sql, userId, chat_id)
          yield* writeGrant(sql, userId, chat_id, row.capability, "allow", target)
        }
        if (answer === "allow_card" || answer === "allow_always")
          yield* writeClassGrant(
            sql,
            userId,
            row.capability,
            answer === "allow_card" ? asked.scoped!.card!.entityId : null
          )
      }).pipe(transaction(sql, "AnswerToolApproval")),
    SettleToolApproval: ({ userId, rolloutId, toolCallId, status }) =>
      Effect.gen(function* () {
        const run = yield* ownedRollout(sql, userId, rolloutId)
        if (status === "used" && run.status !== "running") return false
        if (status === "used") {
          const [approval] = yield* sql<{ capability: string }>`SELECT capability FROM tool_approvals
            WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
          const grants = yield* sql<{ capability: string; mode: "off" | "ask" | "allow" }>`SELECT capability, mode
            FROM workshop_grants WHERE chat_id = ${run.chat_id} AND owner_user_id = ${userId} AND target = ''
              AND (expires_at IS NULL OR expires_at > ${Date.now()})`
          if (
            !approval ||
            resolveMode(
              { workshopCapabilities, capabilityDefaults },
              new Map(grants.map((g) => [g.capability, g.mode])),
              approval.capability,
              "outside"
            ) === "off"
          )
            return false
        }
        const rows = yield* status === "used"
          ? sql`UPDATE tool_approvals SET status = 'used'
              WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId} AND status = 'allowed' RETURNING tool_call_id`
          : sql`UPDATE tool_approvals SET status = 'cancelled'
              WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId} AND status = 'pending' RETURNING tool_call_id`
        return rows.length === 1
      }).pipe(transaction(sql, "SettleToolApproval"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})

export const makeWorkshopGrantReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    ReadInstructionTrust: ({ userId, chatId }) =>
      instructionTrust(sql, userId, chatId).pipe(
        Effect.map(({ admin, revision, trusted }) => ({ admin, revision, trusted })),
        query("ReadInstructionTrust")
      ),
    WorkshopGrants: ({ userId, chatId, now, target }) =>
      Effect.gen(function* () {
        const [chat] = yield* sql<{ id: string }>`SELECT id FROM chats
          WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
        return yield* sql<{ capability: string; mode: "off" | "ask" | "allow" }>`SELECT capability, mode
          FROM workshop_grants WHERE chat_id = ${chatId} AND owner_user_id = ${userId} AND target = ${target ?? ""}
            AND (expires_at IS NULL OR expires_at > ${now}) ORDER BY capability`
      }).pipe(query("WorkshopGrants")),
    AuthorizePluginTool: (input) => authorizePluginTool(sql, input).pipe(query("AuthorizePluginTool")),
    ToolApprovalFor: ({ userId, rolloutId, toolCallId, digest }) =>
      Effect.gen(function* () {
        yield* ownedRollout(sql, userId, rolloutId)
        const runs = yield* lineage(sql, rolloutId)
        const [row] = yield* sql<{
          rollout_id: string
          status: "pending" | "allowed" | "denied" | "cancelled" | "used"
          note: string | null
          uncertain: number | null
        }>`SELECT a.rollout_id, a.status, a.note, json_extract(a.prompt_json, '$.uncertain') AS uncertain
          FROM tool_approvals a
          WHERE a.tool_call_id = ${toolCallId} AND a.digest = ${digest}
            AND a.rollout_id IN ${sql.in(runs.map((r) => r.id))}
          ORDER BY a.created_at DESC LIMIT 1`
        return row
          ? { rolloutId: row.rollout_id, status: row.status, note: row.note, uncertain: row.uncertain === 1 }
          : null
      }).pipe(query("ToolApprovalFor")),
    RolloutEffectsForRun: ({ userId, chatId, rolloutId }) =>
      Effect.gen(function* () {
        const run = yield* ownedRollout(sql, userId, rolloutId)
        if (run.chat_id !== chatId) return yield* new NotFound({ entity: "workshop rollout", id: rolloutId })
        const own = (yield* sql<
          Parameters<typeof toRolloutEffect>[0]
        >`SELECT * FROM rollout_effects WHERE rollout_id = ${rolloutId} AND undone_at IS NULL ORDER BY created_at DESC, tool_call_id DESC, seq DESC`).map(
          toRolloutEffect
        )
        // Its subagents' changes are the reply's too (spec/SUBAGENTS.md §8).
        const children = yield* childEffects(sql, [rolloutId], { undone: false })
        return yield* withReversions(sql, children.length === 0 ? own : [...own, ...children].sort(newestFirst))
      }).pipe(query("RolloutEffectsForRun")),
    RolloutEffectFor: (input) =>
      Effect.gen(function* () {
        yield* ownedRollout(sql, input.userId, input.rolloutId)
        const [row] = yield* sql<
          Parameters<typeof toRolloutEffect>[0]
        >`SELECT * FROM rollout_effects WHERE rollout_id = ${input.rolloutId} AND tool_call_id = ${input.toolCallId} AND seq = ${input.seq}`
        if (!row) return yield* new NotFound({ entity: "rollout effect", id: input.toolCallId })
        return (yield* withReversions(sql, [toRolloutEffect(row)]))[0]!
      }).pipe(query("RolloutEffectFor")),
    VersionEffects: ({ userId, versionId }) =>
      Effect.gen(function* () {
        const [version] = yield* sql<{ rollout_id: string | null; transcript: string | null }>`SELECT v.rollout_id,
            p.transcript_json AS transcript
          FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          LEFT JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
          WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!version) return yield* new NotFound({ entity: "version", id: versionId })
        if (version.rollout_id === null) return []
        // The changes of the calls its message and the run's later messages made (an earlier
        // message's are left out): its own run's, and those of calls it kept from the runs it
        // was resumed from. A kept call carries its result over; a call made again under the
        // same id has a result of its own, so an earlier run's change isn't listed for it.
        const transcript = JSON.parse(version.transcript ?? "[]") as ReadonlyArray<AgentMessage>
        const effects = yield* attributedEffects(sql, version.rollout_id, transcript, callsFrom(transcript, versionId))
        return yield* withSwipeState(sql, userId, yield* withNoteChats(sql, yield* withReversions(sql, effects)))
      }).pipe(query("VersionEffects"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
