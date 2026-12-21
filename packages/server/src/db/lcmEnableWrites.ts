import { enabledStageFields, enableFollowers } from "./lcmEnableTargets.ts"
import { stageContexts, stageStateAt } from "./stageAudience.ts"
import { ownedBy } from "./lcmStage.ts"
import { requireSummaries } from "./chatKindPolicy.ts"
import { eventApplies, forkAt } from "./forkState.ts"
import { stateOfKeys } from "./stateRead.ts"
import { resolveStateWorkflow, WORKFLOW_STATE_KEYS } from "./workflowReads.ts"
import { readDefaults } from "./generationSettings.ts"
import { resolveLcm } from "@dreamspan/shared/lcmSettings.ts"
import type { ContextLcmChange } from "@dreamspan/shared/lcmSettings.ts"
import { persistentAgents, stageLcmFields, stateWorkflowRef } from "@dreamspan/shared/stageLcm.ts"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
// Enabling LCM on a chat and holding its backfill to what the user approved (spec/LCM.md §2.7,
// §2.11). Bounded preparation precedes one publication transaction: the imported summary becomes the first level over the run
// it covers (or the run is just shown), the switch is written, and the backfill is recorded. It
// never generates; the next reply, or "Summarize now", plans the work.
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  imageExcludedIn,
  inFork,
  nextSeq,
  originalSql,
  shownIn,
  shownVersionDeletedIn,
  slotDeletedIn,
  viewAt,
  writeOverride
} from "./forkState.ts"
import { gatheredImages } from "./lcmImages.ts"
import { insertedOnPath, pathView } from "./lcmDisplay.ts"
import { dropUnheldReruns, rerunRequests } from "./lcmFork.ts"
import { pathSegments } from "./pathSegments.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { tokensOf } from "../assembler/st.ts"
import type { Bin } from "./bin.ts"
import { makeGraphWrites } from "./graphWrites.ts"
import {
  BACKFILL_KIND,
  type BackfillPayload,
  backfillOf,
  backfillTokenAt,
  capFor,
  expectedPerRequest,
  spentSince
} from "./lcmBackfill.ts"
import type { ImportedSummary } from "./lcmImported.ts"
import { NotFound, StorageError, type WriteOps } from "./ops.ts"
import { LcmSettingsInvalid } from "@dreamspan/shared/lcm.ts"
import { transaction } from "./tx.ts"

/** Why settings with a target at or above its maximum can't be stored, or null. */
export const orderProblem = (s: Record<string, unknown>) => {
  const over = (target: string, max: string) =>
    typeof s[target] === "number" && typeof s[max] === "number" && (s[target] as number) >= (s[max] as number)
  return over("recentTarget", "recentMax")
    ? `The recent messages' target (${(s.recentTarget as number).toLocaleString("en-US")}) must be below their maximum (${(s.recentMax as number).toLocaleString("en-US")}).`
    : over("layerTarget", "layerMax")
      ? `The summary block's target (${(s.layerTarget as number).toLocaleString("en-US")}) must be below its maximum (${(s.layerMax as number).toLocaleString("en-US")}).`
      : null
}

/** The effective version after the covered run is shown; deleted/failed text still has none. */
const effective = (sql: SqlClient.SqlClient, fork: string | null) =>
  sql`NOT ${slotDeletedIn(sql, fork, "s")} AND NOT ${shownVersionDeletedIn(sql, fork, "v")}
    AND v.status NOT IN ('generating', 'failed') AND v.content_length > 0`

export const makeLcmEnableWriteHandlers = (bin: Bin) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const graph = makeGraphWrites(sql, bin.drafts)
    const reject = (operation: string, message: string) =>
      new StorageError({ operation, reason: "constraint", message })
    const ownedChat = (userId: UserId, chatId: string, leafSlotId: string | null) =>
      Effect.gen(function* () {
        const [row] = leafSlotId
          ? yield* sql`SELECT 1 FROM slots s JOIN chats c ON c.id = s.chat_id
              WHERE s.id = ${leafSlotId} AND c.id = ${chatId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
          : yield* sql`SELECT 1 FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "chat", id: chatId })
      })
    /**
     * A persistent agent's own settings in the branch's workflow, Main's that it follows, and how to
     * write them: the whole entry, as one chat-wide event of this branch. NotFound for a stage the
     * workflow doesn't have, or that keeps no history.
     */
    const stageSettings = (
      userId: UserId,
      chatId: ChatId,
      forkId: ForkId | string | null,
      leafSlotId: SlotId | null,
      stageId: string,
      expectedWorkflow?: string
    ) =>
      Effect.gen(function* () {
        const state = yield* stateOfKeys(sql, chatId, leafSlotId, forkId, [
          ...WORKFLOW_STATE_KEYS,
          "lcm.settings",
          "lcm.stage_settings"
        ])
        if (expectedWorkflow !== undefined && expectedWorkflow !== stateWorkflowRef(state))
          return yield* new NotFound({ entity: "workflow agent", id: stageId })
        const workflow = yield* resolveStateWorkflow(sql, userId, state)
        if (!workflow || !persistentAgents(workflow.doc).some((stage) => stage.id === stageId))
          return yield* new NotFound({ entity: "workflow agent", id: stageId })
        return {
          own: stageLcmFields(state, stageId) ?? {},
          main: resolveLcm(state.lcm, (yield* readDefaults(sql, userId)).lcm),
          write: (own: Readonly<Record<string, unknown>>) =>
            graph.insertStateEvent(
              userId,
              chatId,
              null,
              null,
              null,
              {
                key: "lcm.stage_settings",
                value: { workflow: stateWorkflowRef(state), stageId, ...own } as never
              },
              forkId
            )
        }
      })
    const save = (id: string, payload: BackfillPayload) =>
      sql`UPDATE jobs SET payload_json = ${JSON.stringify(payload)}, updated_at = ${Date.now()} WHERE id = ${id}`

    return {
      StageLcmEnable: ({ userId, chatId, leafSlotId, forkId, stageId, choice, approved, imported, runId }) =>
        Effect.gen(function* () {
          yield* ownedChat(userId, chatId, leafSlotId)
          yield* requireSummaries(sql, chatId)
          const token = yield* backfillTokenAt(sql, userId, chatId, leafSlotId, stageId)
          if (approved.stageToken !== undefined && approved.stageToken !== (token ?? null))
            return yield* reject("StageLcmEnable", "The workflow agent changed.")
          // Only the ordinary story prepares an imported range. A private history needs no
          // staging rows or visibility override. Its token pins the choice until publication.
          if (token) {
            if (choice !== "scratch" || imported || (runId && runId !== token))
              return yield* reject("StageLcmEnable", "An agent cannot adopt a chat import.")
            return { runId: token, ready: true }
          }
          if (!runId) {
            if (choice === "adopt" && !imported)
              return yield* reject("StageLcmEnable", "This chat has no imported summary to adopt.")
            yield* sql`UPDATE lcm_enable_runs SET phase = 'cancelled' WHERE chat_id = ${chatId} AND published = 0 AND phase <> 'cancelled'`
            const id = uuidv7()
            const targetForkId = yield* viewAt(sql, chatId, leafSlotId)
            yield* sql`INSERT INTO lcm_enable_runs(id, chat_id, payload_json, cursor, phase)
              VALUES (${id}, ${chatId}, ${JSON.stringify({ leafSlotId, choice, approved, imported, forkId: targetForkId })},
                ${imported?.lastSlotId ?? null}, ${imported ? "gather" : "ready"})`
            return { runId: id, ready: !imported }
          }
          const [run] = yield* sql<{
            payload_json: string
            cursor: string | null
            gathered: number
            copied: number
            phase: string
            images_json: string | null
          }>`
            SELECT * FROM lcm_enable_runs WHERE id = ${runId} AND chat_id = ${chatId} AND published = 0`
          if (!run || run.phase === "cancelled") return yield* new NotFound({ entity: "enable run", id: runId })
          const payload = JSON.parse(run.payload_json) as { imported: ImportedSummary; choice: string; forkId: string }
          if (payload.forkId !== (yield* viewAt(sql, chatId, leafSlotId)))
            return yield* reject("StageLcmEnable", "The enable fork changed.")
          const source = payload.imported
          if (run.phase === "gather") {
            // The range as the fork it was offered in shows it.
            const fork = yield* viewAt(sql, chatId, leafSlotId)
            const rows = yield* sql<{
              id: string
              parent: string | null
              depth: number
              version_id: string | null
              amend_count: number
              generating: number
              images_json: string | null
              withheld_json: string | null
              attached: number
            }>`
              WITH RECURSIVE chain(id, parent, depth, n) AS (
                SELECT id, parent_slot_id, depth, 1 FROM slots WHERE id = ${run.cursor} AND chat_id = ${chatId}
                UNION ALL SELECT s.id, s.parent_slot_id, s.depth, c.n + 1 FROM slots s JOIN chain c ON s.id = c.parent WHERE c.n < 500
              ) SELECT c.id, c.parent, c.depth,
                CASE WHEN ${effective(sql, fork)} THEN v.id END AS version_id,
                CASE WHEN ${effective(sql, fork)} THEN (SELECT count(*) FROM version_history h WHERE h.version_id = v.id) ELSE 0 END AS amend_count,
                coalesce(v.status = 'generating', 0) AS generating,
                CASE WHEN ${effective(sql, fork)} THEN (SELECT json_group_array(a.media_id) FROM (SELECT media_id FROM version_attachments
                  WHERE version_id = v.id AND kind <> 'file' AND NOT ${imageExcludedIn(sql, fork, `(${originalSql("v")})`, "media_id")} ORDER BY ordinal) a) END AS images_json,
                CASE WHEN ${effective(sql, fork)} THEN (SELECT json_group_array(a.media_id) FROM (SELECT media_id FROM version_attachments
                  WHERE version_id = v.id AND kind <> 'file' AND ${imageExcludedIn(sql, fork, `(${originalSql("v")})`, "media_id")} ORDER BY ordinal) a) END AS withheld_json,
                CASE WHEN ${effective(sql, fork)} THEN EXISTS(SELECT 1 FROM version_attachments a WHERE a.version_id = v.id) ELSE 0 END AS attached
              FROM chain c JOIN slots s ON s.id = c.id LEFT JOIN versions v ON v.id = ${shownIn(sql, fork, "s")}
              ORDER BY c.depth DESC`
            if (
              !rows.length ||
              rows.some((r, n) => r.depth !== source.slotCount - 1 - run.gathered - n || r.generating)
            )
              return yield* reject("StageLcmEnable", "The imported range changed. Review the offer again.")
            yield* sql`INSERT INTO lcm_enable_slots ${sql.insert(rows.map((r) => ({ run_id: runId, ordinal: r.depth, slot_id: r.id, version_id: r.version_id, amend_count: r.amend_count })))}`
            // The images the imported summary is taken as written with: what this fork sends for its range.
            if (run.images_json !== null || rows.some((r) => r.attached)) {
              const earlier = rows.toReversed()
              const list = (json: string | null) => (json ? (JSON.parse(json) as Array<string>) : [])
              const images = gatheredImages(
                run.images_json,
                earlier.flatMap((r) => list(r.images_json)),
                earlier.flatMap((r) => list(r.withheld_json))
              )
              yield* sql`UPDATE lcm_enable_runs SET images_json = ${images} WHERE id = ${runId}`
            }
            const last = rows.at(-1)!
            const gathered = run.gathered + rows.length
            if (gathered === source.slotCount && (last.id !== source.firstSlotId || last.parent !== null))
              return yield* reject("StageLcmEnable", "The imported range changed.")
            yield* sql`UPDATE lcm_enable_runs SET cursor = ${last.parent}, gathered = ${gathered},
              phase = ${gathered === source.slotCount ? (payload.choice === "adopt" ? "create" : "ready") : "gather"} WHERE id = ${runId}`
          } else if (run.phase === "create") {
            yield* sql`UPDATE lcm_enable_runs SET phase = 'copy' WHERE id = ${runId}`
            const revisionId = uuidv7(),
              now = Date.now()
            yield* sql`INSERT INTO summary_revisions ${sql.insert({
              id: revisionId,
              summary_id: runId,
              content: source.content,
              token_count: tokensOf({ content: source.content }),
              origin: "imported",
              created_at: now
            })}`
            yield* sql`INSERT INTO summaries ${sql.insert({
              id: runId,
              chat_id: chatId,
              level: 1,
              selected_revision_id: revisionId,
              first_slot_id: source.firstSlotId,
              last_slot_id: source.lastSlotId,
              slot_count: source.slotCount,
              status: "complete",
              created_at: now,
              images_json: run.images_json,
              note_ids_json: JSON.stringify([source.noteEntity])
            })}`
          } else if (run.phase === "copy") {
            yield* sql`INSERT INTO summary_inputs(summary_id, ordinal, slot_id, version_id, amend_count)
              SELECT run_id, ordinal, slot_id, version_id, amend_count FROM lcm_enable_slots
              WHERE run_id = ${runId} AND ordinal >= ${run.copied} ORDER BY ordinal LIMIT 500`
            const copied = Math.min(source.slotCount, run.copied + 500)
            yield* sql`UPDATE lcm_enable_runs SET copied = ${copied}, phase = ${copied === source.slotCount ? "ready" : "copy"} WHERE id = ${runId}`
          }
          const [updated] = yield* sql<{ phase: string }>`SELECT phase FROM lcm_enable_runs WHERE id = ${runId}`
          return { runId, ready: updated!.phase === "ready" }
        }).pipe(inFork(sql, chatId, forkId, leafSlotId), transaction(sql, "StageLcmEnable")),

      ChangeLcmSettings: ({ userId, chatId, change, forkId, stageId, workflow }) =>
        Effect.gen(function* () {
          yield* ownedChat(userId, chatId, null)
          if (stageId) {
            const { own, main, write } = yield* stageSettings(userId, chatId, forkId ?? null, null, stageId, workflow)
            const next: Record<string, unknown> = { ...own }
            const { summarizer, ...fields } = change
            for (const [key, value] of Object.entries(fields)) {
              if (value === undefined) continue
              if (value === null) delete next[key]
              else next[key] = value
            }
            if (summarizer !== undefined) {
              delete next["connection"]
              delete next["model"]
              delete next["agentModel"]
              if (summarizer === "agent") next["agentModel"] = true
              else if (summarizer !== null) Object.assign(next, summarizer)
            }
            // A pair set here is checked with the half that is Main's; one left inverted by a later
            // change of Main is repaired where it is read (`stageLcmState`).
            const set = (key: keyof ContextLcmChange) => change[key] !== undefined && change[key] !== null
            const pairs = {
              ...(set("recentTarget") || set("recentMax")
                ? {
                    recentTarget: next["recentTarget"] ?? main.recentTarget,
                    recentMax: next["recentMax"] ?? main.recentMax
                  }
                : {}),
              ...(set("layerTarget") || set("layerMax")
                ? { layerTarget: next["layerTarget"] ?? main.layerTarget, layerMax: next["layerMax"] ?? main.layerMax }
                : {})
            }
            const problem = orderProblem(pairs) ?? orderProblem(next)
            if (problem) return yield* new LcmSettingsInvalid({ message: problem })
            yield* write(next)
            return
          }
          if (change.summarizer !== undefined || change.enabled === null)
            return yield* new LcmSettingsInvalid({ message: "Only a workflow agent's settings can follow the chat's." })
          const [latest] = yield* sql<{ value_json: string }>`SELECT value_json FROM state_events e
            WHERE chat_id = ${chatId} AND slot_id IS NULL AND scope IS NULL AND key = 'lcm.settings' AND ${eventApplies(sql, forkId ?? (yield* forkAt(sql, chatId, null)), "e")}
            ORDER BY seq DESC LIMIT 1`
          const settings: Record<string, unknown> = latest
            ? (JSON.parse(latest.value_json) as Record<string, unknown>)
            : { enabled: false }
          for (const [key, value] of Object.entries(change)) {
            if (value === undefined) continue
            if (value === null) delete settings[key]
            else settings[key] = value
          }
          const problem = orderProblem(settings)
          if (problem) return yield* new LcmSettingsInvalid({ message: problem })
          yield* graph.insertStateEvent(
            userId,
            chatId,
            null,
            null,
            null,
            {
              key: "lcm.settings",
              value: settings as never
            },
            forkId ?? null
          )
        }).pipe(transaction(sql, "ChangeLcmSettings")),

      EnableLcm: ({
        userId,
        chatId,
        leafSlotId,
        forkId,
        stageId,
        workflow,
        agentEnable,
        followers = [],
        choice,
        approved,
        runId,
        switchOff
      }) =>
        Effect.gen(function* () {
          yield* ownedChat(userId, chatId, leafSlotId)
          yield* requireSummaries(sql, chatId)
          const token = yield* backfillTokenAt(sql, userId, chatId, leafSlotId, stageId)
          if (approved.stageToken !== undefined && approved.stageToken !== (token ?? null))
            return yield* reject("EnableLcm", "The workflow agent changed.")
          // Recheck the entire set in the publication transaction, including histories
          // that needed zero requests. A changed workflow or switch needs a fresh offer.
          if (stageId && followers.length) return yield* reject("EnableLcm", "Only Main enables followers.")
          if (!stageId) {
            const main = yield* stageStateAt(sql, chatId, leafSlotId)
            const expected = enableFollowers(main, yield* stageContexts(sql, userId, main))
            if (
              expected.length !== followers.length ||
              expected.some((context, i) => (context?.token ?? null) !== followers[i]?.stageToken)
            )
              return yield* reject("EnableLcm", "The agents following the Writer changed. Review the estimate again.")
          }
          let unhidden = 0
          let summaryId: string | null = null
          if (token) {
            if (choice !== "scratch" || (runId && runId !== token))
              return yield* reject("EnableLcm", "The enable choice changed.")
          } else if (runId) {
            const [run] = yield* sql<{ payload_json: string; phase: string }>`SELECT * FROM lcm_enable_runs
              WHERE id = ${runId} AND chat_id = ${chatId} AND published = 0`
            if (!run || run.phase !== "ready")
              return yield* reject("EnableLcm", "The imported range is still being prepared.")
            const payload = JSON.parse(run.payload_json) as {
              imported: ImportedSummary | null
              choice: string
              leafSlotId: string
              forkId: string
            }
            if (
              payload.choice !== choice ||
              payload.leafSlotId !== leafSlotId ||
              payload.forkId !== (yield* viewAt(sql, chatId, leafSlotId))
            )
              return yield* reject("EnableLcm", "The enable choice changed.")
            unhidden = payload.imported?.hidden ?? 0
            if (choice === "adopt") {
              summaryId = runId
              yield* sql`UPDATE summaries SET sealed = 1 WHERE id = ${summaryId}`
            }
            const seq = yield* nextSeq(sql, chatId)
            yield* sql`INSERT INTO fork_overrides (id, chat_id, fork_id, seq, kind, target_id, flag)
              VALUES (${uuidv7()}, ${chatId}, ${payload.forkId}, ${seq}, 'hide_range', ${runId}, 0)`
            yield* sql`UPDATE lcm_enable_runs SET published = 1 WHERE id = ${runId}`
          } else if (choice === "adopt") return yield* reject("EnableLcm", "Adoption needs a prepared range.")
          const now = Date.now()
          // The switch, keeping the chat's other settings.
          const [latest] = yield* sql<{ value_json: string }>`SELECT value_json FROM state_events e
            WHERE chat_id = ${chatId} AND slot_id IS NULL AND scope IS NULL AND key = 'lcm.settings' AND ${eventApplies(sql, forkId ?? (yield* forkAt(sql, chatId, leafSlotId)), "e")}
            ORDER BY seq DESC LIMIT 1`
          const settings = latest ? (JSON.parse(latest.value_json) as Record<string, unknown>) : {}
          if (stageId) {
            // Apply the approved choice in the same transaction as the backfill. The list's
            // generic Enable keeps its previous default when no specific mode was picked.
            const { own, main, write } = yield* stageSettings(
              userId,
              chatId,
              forkId ?? (yield* forkAt(sql, chatId, leafSlotId)),
              leafSlotId,
              stageId,
              workflow
            )
            const mode = agentEnable ?? (main.enabled && latest ? "follow" : "on")
            if (mode !== "on" && !main.enabled)
              return yield* reject("EnableLcm", "The Writer's summaries are now off. Review the settings again.")
            yield* write(enabledStageFields(own, mode))
          } else
            yield* graph.insertStateEvent(
              userId,
              chatId,
              null,
              null,
              null,
              {
                key: "lcm.settings",
                value: { ...settings, enabled: true } as never
              },
              forkId ?? (yield* forkAt(sql, chatId, leafSlotId))
            )
          // The imported summary note goes off with it, visibly: an ordinary switch at the leaf (DESIGN §8 [P]).
          for (const note of token ? [] : (switchOff ?? []))
            yield* graph.insertStateEvent(
              userId,
              chatId,
              leafSlotId,
              null,
              null,
              {
                key: "note.deactivate",
                value: { note }
              },
              forkId ?? null
            )
          const fork = yield* viewAt(sql, chatId, leafSlotId)
          for (const allowance of [{ ...approved, stageToken: token ?? null }, ...followers]) {
            const history = allowance.stageToken ?? null
            // A previous backfill of this history is over once the user chooses again.
            yield* sql`UPDATE jobs SET status = 'complete', updated_at = ${now}
              WHERE kind = ${BACKFILL_KIND} AND status = 'processing' AND json_extract(payload_json, '$.chatId') = ${chatId}
                AND json_extract(payload_json,'$.stageToken') IS ${history}
                AND coalesce(json_extract(payload_json,'$.forkId'),(SELECT current_fork_id FROM chats WHERE id=${chatId})) IS ${fork}`
            if (allowance.jobs > 0) {
              const payload: BackfillPayload = {
                chatId,
                ...(history ? { stageToken: history } : {}),
                forkId: fork,
                leafSlotId,
                choice,
                startedAt: now,
                armed: true,
                paused: false,
                capped: false,
                drive: false,
                approvedTokens: allowance.tokens,
                approvedCost: allowance.cost,
                currency: allowance.currency,
                ...capFor(allowance, { tokens: 0, cost: 0 }),
                ...expectedPerRequest(allowance)
              }
              yield* sql`INSERT INTO jobs ${sql.insert({
                id: uuidv7(),
                owner_user_id: userId,
                kind: BACKFILL_KIND,
                status: "processing",
                request_class: "background",
                payload_json: JSON.stringify(payload),
                created_at: now,
                updated_at: now
              })}`
            }
          }
          return { unhidden, summaryId }
        }).pipe(inFork(sql, chatId, forkId, leafSlotId), transaction(sql, "EnableLcm")),

      // Reset summaries (DESIGN §8): this fork's view only. Rows stay for the forks that select them.
      ResetSummaries: ({ userId, chatId, leafSlotId, forkId, stageId, approved }) =>
        Effect.gen(function* () {
          yield* ownedChat(userId, chatId, leafSlotId)
          yield* requireSummaries(sql, chatId)
          const fork = (yield* viewAt(sql, chatId, leafSlotId))!
          const [tip] = yield* sql<{ tip: string | null }>`SELECT tip_slot_id AS tip FROM forks WHERE id = ${fork}`
          // The whole branch: its tip's path, else the leaf's, with the slots it shows inserted.
          const leaf = tip?.tip ?? leafSlotId
          const token = yield* backfillTokenAt(sql, userId, chatId, leaf, stageId)
          if (approved.stageToken !== undefined && approved.stageToken !== (token ?? null))
            return yield* reject("ResetSummaries", "The workflow agent changed.")
          const shown = yield* pathView(sql, chatId, leaf)
          const summaries = yield* sql<{ id: string; first_slot_id: string }>`${pathSegments(sql, chatId, leaf, null)},
            path(id) AS MATERIALIZED (
              SELECT p.id FROM segments g CROSS JOIN slots p ON p.chain_id = g.chain_id AND p.depth BETWEEN g.lo AND g.hi
            ) SELECT s.id, s.first_slot_id FROM ${shown ? sql`(SELECT id FROM path UNION SELECT value FROM json_each(${insertedOnPath(shown)})) path` : sql`path`}
              CROSS JOIN summaries s INDEXED BY summaries_last_slot ON s.last_slot_id = path.id
            WHERE s.chat_id = ${chatId} AND s.sealed = 1 AND ${ownedBy(sql, "s", token)} ORDER BY s.rowid`
          // Superseded by itself: unselected and covering nothing in this fork (readSummary's `retired`).
          for (const summary of summaries)
            yield* writeOverride(
              sql,
              { id: fork, chatId },
              {
                kind: "summary_superseded",
                targetId: summary.id,
                slotId: summary.first_slot_id,
                valueId: summary.id,
                flag: null
              }
            )
          const mine = new Set(
            (yield* sql<{ id: string }>`SELECT r.id FROM summary_reruns r JOIN summaries s ON s.id = r.summary_id
                WHERE r.chat_id = ${chatId} AND ${ownedBy(sql, "s", token)}
              UNION SELECT r.id FROM summary_reruns r JOIN summarization_jobs j ON j.id = r.job_id
                WHERE r.chat_id = ${chatId} AND ${ownedBy(sql, "j", token)}`).map((r) => r.id)
          )
          const requests = (yield* rerunRequests(sql, chatId)).filter((r) => mine.has(r.id))
          for (const request of requests)
            yield* writeOverride(
              sql,
              { id: fork, chatId },
              {
                kind: "summary_rerun",
                targetId: request.summary_id ?? request.job_id!,
                slotId: null,
                valueId: null,
                flag: 0
              }
            )
          yield* dropUnheldReruns(
            sql,
            chatId,
            requests.map((r) => r.id)
          )
          const now = Date.now()
          const running = yield* sql<{
            id: string
            rollout_id: string | null
          }>`SELECT id, rollout_id FROM summarization_jobs j
            WHERE chat_id = ${chatId} AND fork_id = ${fork} AND status = 'processing' AND ${ownedBy(sql, "j", token)}`
          for (const job of running)
            if (job.rollout_id !== null)
              yield* sql`UPDATE rollouts SET status = 'interrupted', completed_at = ${now}, updated_at = ${now}
                WHERE id = ${job.rollout_id} AND status = 'running'`
          // Queued, running and failed work of this fork ends, with no result, so nothing reads it as a
          // replacement. Legacy jobs without a fork are shared and stay.
          yield* sql`UPDATE summarization_jobs AS j SET status = 'complete', rollout_id = NULL, result_summary_id = NULL, updated_at = ${now}
            WHERE chat_id = ${chatId} AND fork_id = ${fork} AND status IN ('pending', 'processing', 'failed')
              AND ${ownedBy(sql, "j", token)}`
          yield* sql`UPDATE jobs SET status = 'complete', updated_at = ${now}
            WHERE kind = ${BACKFILL_KIND} AND status = 'processing' AND json_extract(payload_json, '$.chatId') = ${chatId}
              AND json_extract(payload_json,'$.stageToken') IS ${token ?? null}
              AND coalesce(json_extract(payload_json,'$.forkId'),(SELECT current_fork_id FROM chats WHERE id=${chatId})) IS ${fork}`
          // As enabling from scratch and then Summarize now: begun and driven at once.
          if (approved.jobs > 0) {
            const payload: BackfillPayload = {
              chatId,
              ...(token ? { stageToken: token } : {}),
              forkId: fork,
              leafSlotId,
              choice: "scratch",
              startedAt: now,
              armed: false,
              paused: false,
              capped: false,
              drive: true,
              approvedTokens: approved.tokens,
              approvedCost: approved.cost,
              currency: approved.currency,
              ...capFor(approved, { tokens: 0, cost: 0 }),
              ...expectedPerRequest(approved)
            }
            yield* sql`INSERT INTO jobs ${sql.insert({
              id: uuidv7(),
              owner_user_id: userId,
              kind: BACKFILL_KIND,
              status: "processing",
              request_class: "background",
              payload_json: JSON.stringify(payload),
              created_at: now,
              updated_at: now
            })}`
          }
          return { retired: summaries.length, stopped: running.map((j) => j.id) }
        }).pipe(inFork(sql, chatId, forkId, leafSlotId), transaction(sql, "ResetSummaries")),

      SetBackfill: ({ userId, chatId, forkId, stageId, backfillToken, action, approved }) =>
        Effect.gen(function* () {
          yield* ownedChat(userId, chatId, null)
          const token =
            (action === "begin" || action === "finish") && backfillToken !== undefined
              ? (backfillToken ?? undefined)
              : yield* backfillTokenAt(sql, userId, chatId, null, stageId)
          if (approved?.stageToken !== undefined && approved.stageToken !== (token ?? null))
            return yield* reject("SetBackfill", "The workflow agent changed.")
          const row = yield* backfillOf(sql, chatId, forkId, token)
          if (!row || row.ownerUserId !== userId) return yield* new NotFound({ entity: "backfill", id: chatId })
          if (row.status === "complete") return
          const { id, ownerUserId: _owner, status: _status, ...payload } = row
          if (action === "finish") {
            yield* sql`UPDATE jobs SET status = 'complete', updated_at = ${Date.now()} WHERE id = ${id}`
          } else if (action === "pause") {
            yield* save(id, { ...payload, paused: true })
          } else if (action === "begin") {
            yield* save(id, { ...payload, armed: false })
          } else if (action === "drive") {
            yield* save(id, { ...payload, armed: false, drive: true })
          } else {
            // Continue: a new cap of 150% of what is left, counted from what has been spent.
            if (!approved) return yield* reject("SetBackfill", "Continuing needs the estimate of what is left.")
            const spent = yield* spentSince(sql, chatId, row.startedAt, row.forkId, token)
            yield* save(id, {
              ...payload,
              paused: false,
              capped: false,
              armed: false,
              approvedTokens: spent.tokens + approved.tokens,
              approvedCost:
                row.approvedCost === null || approved.cost === null ? null : (spent.cost ?? 0) + approved.cost,
              ...capFor(approved, { tokens: spent.tokens, cost: spent.cost }),
              ...expectedPerRequest(approved)
            })
          }
        }).pipe(inFork(sql, chatId, forkId, null), transaction(sql, "SetBackfill"))
    } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
  })
