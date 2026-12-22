import { visibleBlockText } from "@dreamspan/shared/chat.ts"
import { workshopBlocks } from "../agent/workshopBlocks.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { activeRunSummaries } from "../agent/compaction.ts"
import { messageBounds, placedSteps } from "../agent/steps.ts"
import { attachedElements, inlineLimit } from "../agent/libraryView.ts"
import type { HistoryLibraryItem } from "../assembler/types.ts"
import { libraryDocuments } from "./libraryAttachments.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { childCalls } from "./scriptJournal.ts"
import type { FrozenTool } from "../agent/tools.ts"

/** One set-based, owner/chat-scoped read. A rollout's prefix is never summary material. */
export const workshopTranscript = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  versions: ReadonlyArray<string>,
  countText: Effect.Effect<(text: string) => number>,
  window: number | null | undefined
) {
  const found = new Map<string, { transcript?: string; library?: ReadonlyArray<string> }>()
  const [chat] = yield* sql<{
    kind: string
  }>`SELECT kind FROM chats WHERE id=${chatId} AND owner_user_id=${userId} AND deleted_at IS NULL`
  if (!chatKinds.get(chat?.kind ?? "")?.summaryTranscript || !versions.length) return found
  const attachments = yield* sql<{ id: string; library: string }>`
    SELECT v.id, ${libraryDocuments(sql)} AS library
    FROM json_each(${JSON.stringify(versions)}) wanted CROSS JOIN versions v ON v.id = wanted.value
    JOIN slots s ON s.id = v.slot_id
    WHERE s.chat_id = ${chatId} AND EXISTS (SELECT 1 FROM version_library l WHERE l.version_id = v.id)`
  if (attachments.length) {
    const count = yield* countText
    for (const { id, library } of attachments) {
      const items = JSON.parse(library) as ReadonlyArray<HistoryLibraryItem>
      if (items.length) {
        // The message's items share the inline limit, as in its request (`attachedElements`).
        found.set(id, { library: attachedElements(items, count, inlineLimit(window)) })
      }
    }
  }
  const rows = yield* sql<{
    id: string
    transcript: string | null
    snapshot: string | null
    rollout: string
    content: string
  }>`
    SELECT v.id,v.content,p.transcript_json AS transcript,${sql.literal(sqlSnapshotMeta("p"))} AS snapshot,r.id AS rollout
    FROM json_each(${JSON.stringify(versions)}) wanted CROSS JOIN version_records v ON v.id=wanted.value
    JOIN slots s ON s.id=v.slot_id JOIN rollouts r ON r.id=v.rollout_id JOIN rollout_payloads p ON p.rollout_id=r.id
    WHERE s.chat_id=${chatId} AND r.chat_id=${chatId} AND r.kind='workshop'`
  for (const row of rows) {
    if (!row.transcript) continue
    const messages = JSON.parse(row.transcript) as Array<AgentMessage>
    const tools =
      (JSON.parse(row.snapshot ?? "{}") as { agent?: { tools?: ReadonlyArray<FrozenTool> } }).agent?.tools ?? []
    const steps = placedSteps(messages, tools, true, row.id)
    const bounds = messageBounds(messages, row.id, true)
    const summaries = activeRunSummaries(messages).filter(
      (s) =>
        s.from > bounds.after &&
        s.through <= bounds.through + 1 &&
        steps.some((p) => p.message >= s.from && p.message < s.through)
    )
    const blocks = workshopBlocks(messages, tools, true, row.id)
    const visible = new Set(
      row.content === visibleBlockText(blocks)
        ? blocks.flatMap((block) => (block.kind === "text" ? [block.id] : []))
        : []
    )
    const material = steps.flatMap(({ step, message, part }) => {
      if (step.kind === "text" && visible.has(`text:${message}:${part}`)) return []
      if (summaries.some((s) => message >= s.from && message < s.through)) return []
      return step.kind === "thinking" ? [] : [step]
    })
    // Include undone state independently of generated prose. Summaries can never authorize Undo.
    // A script's changes are listed under the `run_js` call the transcript shows.
    const stepIds = steps.flatMap(({ step }) => (step.kind === "tool" ? [step.id] : []))
    const outerOf = new Map((yield* childCalls(sql, row.rollout, stepIds)).map((child) => [child.receipt, child.outer]))
    const effects = yield* sql<{ call: string; kind: string; target: string; title: string; undone: number | null }>`
      SELECT tool_call_id AS call,kind,target_id AS target,title,undone_at AS undone FROM rollout_effects
      WHERE rollout_id=${row.rollout} AND tool_call_id IN (SELECT value FROM json_each(${JSON.stringify([...stepIds, ...outerOf.keys()])})) ORDER BY created_at,tool_call_id,seq`
    found.set(row.id, {
      ...found.get(row.id),
      transcript: JSON.stringify({
        version: row.id,
        summaries: summaries.map((s) => ({ id: s.id, from: s.from, through: s.through, content: s.content })),
        steps: material,
        changes: effects.map((e) => ({
          ...e,
          call: outerOf.get(e.call) ?? e.call,
          state: e.undone === null ? "completed" : "undone"
        }))
      })
    })
  }
  return found
})

/** Estimate the same attachment and transcript material the leaf request will carry. */
export const workshopText = (
  text: string,
  material: { transcript?: string; library?: ReadonlyArray<string> } | undefined
) => [text, ...(material?.library ?? []), material?.transcript ?? ""].filter(Boolean).join("\n")
