import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { PathEntry } from "@dreamspan/shared/chat.ts"
import { fixtureSql } from "./lcmFixtures.ts"

/** Private cues belong to a selected persistent attempt, just as in an actual workflow. */
export const recordResearch = (
  dataDir: string,
  chatId: string,
  ref: string,
  rows: readonly Pick<PathEntry, "slotId" | "version">[],
  stageId = "research"
) =>
  fixtureSql(
    dataDir,
    rows.flatMap((row) => {
      const id = uuidv7()
      return [
        {
          sql: "INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at) VALUES (?,?,'generation','completed','assistant','interactive',1,1)",
          params: [id, chatId]
        },
        { sql: "INSERT INTO rollout_payloads(rollout_id,transcript_json) VALUES (?, '[]')", params: [id] },
        {
          sql: "INSERT INTO stage_rollouts(chat_id,slot_id,version_id,stage_id,rollout_id,workflow_key,continuity,created_at) SELECT ?,?,?,?, ?,entity_id,'persistent',1 FROM entity_refs WHERE id=?",
          params: [chatId, row.slotId, row.version.id, stageId, id, ref]
        }
      ]
    })
  )
