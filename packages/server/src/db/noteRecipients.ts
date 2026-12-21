// The names of the workflow stages in notes' audiences (spec/NOTE-AUDIENCES.md): a stage since
// removed keeps the name its workflow last gave it, so its assignment can be recognised.
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { NoteRecipient } from "@dreamspan/shared/chatSetupApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

/** What each stage id is called: its workflow's current text, or the last that had the stage. */
export const recipientNames = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  ids: ReadonlyArray<string>
) {
  return yield* Effect.forEach(
    ids,
    Effect.fnUntraced(function* (id) {
      if (id === WRITER_AGENT) return { id, name: "Writer", workflow: null } satisfies NoteRecipient
      const at = id.lastIndexOf("/")
      const ref = id.slice(0, at)
      const stage = id.slice(at + 1)
      if (isBuiltinRef(ref)) {
        const workflow = getBuiltinWorkflow(ref)
        const name = workflow?.doc.stages.find((s) => s.id === stage)?.name ?? null
        return { id, name, workflow: workflow?.label ?? null } satisfies NoteRecipient
      }
      // The current revision first, then the latest that still had the stage.
      const [row] = yield* sql<{ label: string; name: string | null }>`
        SELECT r.label, json_extract(s.value, '$.name') AS name
        FROM entity_refs r JOIN entities e ON e.id = r.entity_id
          LEFT JOIN (entity_revisions v JOIN json_each(v.doc_json, '$.stages') s)
            ON v.entity_id = r.entity_id AND json_extract(s.value, '$.id') = ${stage}
        WHERE r.id = ${ref} AND e.owner_user_id = ${userId} AND e.kind = 'workflow'
        ORDER BY v.id = r.head_revision_id DESC, v.created_at DESC, v.id DESC LIMIT 1`
      return { id, name: row?.name ?? null, workflow: row?.label ?? null } satisfies NoteRecipient
    })
  )
})
