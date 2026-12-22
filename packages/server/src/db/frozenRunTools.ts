// The JavaScript records of a saved run, for the Steps reads (spec/JAVASCRIPT.md §7).
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import type { SqlClient, SqlError } from "effect/sql"
import { callsRunJs, stageRecord } from "../agent/javascript/frozenTools.ts"
import { hydratePayloadValue } from "./rolloutPayloadCodec.ts"

interface RunRecords {
  /** The run's own: in a turn of several stages, its reply's. */
  readonly own: unknown
  /** A stage's: as it was last saved with the sent context, else as the turn started with it. */
  readonly stage: (stageId: string) => unknown
}

const NONE: RunRecords = { own: undefined, stage: () => undefined }

/**
 * Read from the whole payload, since its metadata columns needn't hold definitions, and only for
 * a transcript with a `run_js` call: any other run's steps cost what they did.
 */
export const runRecords = (
  sql: SqlClient.SqlClient,
  rolloutId: string,
  messages: ReadonlyArray<AgentMessage>
): Effect.Effect<RunRecords, SqlError.SqlError> =>
  Effect.gen(function* () {
    if (!callsRunJs(messages)) return NONE
    const [row] = yield* sql<{
      readonly snapshot: string | null
      readonly snapshot_blob: Uint8Array | null
      readonly sent: string | null
      readonly sent_blob: Uint8Array | null
    }>`
      SELECT context_snapshot_json AS snapshot, context_snapshot_blob AS snapshot_blob,
        sent_context_json AS sent, sent_context_blob AS sent_blob
      FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
    const snapshot = yield* hydratePayloadValue<{
      readonly agent?: { readonly javaScript?: unknown; readonly stageId?: string }
      readonly workflow?: { readonly javaScript?: unknown }
    }>(sql, row?.snapshot, row?.snapshot_blob)
    const sent = yield* hydratePayloadValue<{ readonly javaScript?: unknown }>(sql, row?.sent, row?.sent_blob)
    // A saved null stands too: that stage was to run again and has no record of its own yet.
    const stage = (stageId: string) => {
      const later = stageRecord(sent?.javaScript, stageId)
      return later === undefined ? stageRecord(snapshot?.workflow?.javaScript, stageId) : later
    }
    const { javaScript, stageId } = snapshot?.agent ?? {}
    return { own: javaScript ?? (stageId === undefined ? undefined : stage(stageId)), stage }
  })
