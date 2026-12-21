import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { SubagentRow } from "@dreamspan/shared/agent.ts"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"
import type { SubagentModelsAt } from "../db/subagentSettings.ts"
import type { ModelInput } from "../assembler/types.ts"
import { resolveMode, type CapabilityRegistries, capabilityDefaults, workshopCapabilities } from "./capabilities.ts"
import type { OfferContext, ToolContext, ToolOutput } from "./tools.ts"
import { toolDataPage, TOOL_RESULT_CHARS } from "./toolData.ts"

// Always require a positive per-workshop choice. A changed Ask first grant must
// not silently extend an earlier Allowed grant past the lifetime of the reply.
export const detachedGrant = (
  { reader, userId, chatId }: Pick<OfferContext, "reader" | "userId" | "chatId">,
  registries: CapabilityRegistries = { capabilityDefaults, workshopCapabilities }
) =>
  reader.WorkshopGrants({ userId, chatId, now: Date.now() }).pipe(
    Effect.map((rows) => {
      const grants = new Map(rows.map((r) => [r.capability, r.mode]))
      return (
        grants.get("subagents.detached") === "allow" &&
        resolveMode(registries, grants, "subagents", "read") === "allow" &&
        resolveMode(registries, grants, "subagents.detached", "read") === "allow"
      )
    }),
    Effect.orElseSucceed(() => false)
  )

export const detachedAllowed = (
  ctx: ToolContext,
  model: ModelInput,
  typeAvailable: (types: SubagentModelsAt["types"]) => boolean,
  registries: CapabilityRegistries
) =>
  Effect.gen(function* () {
    const { userId, chatId, rolloutId, versionId, reader } = ctx
    const position = yield* reader.DetachedPosition({ userId, rolloutId, versionId })
    if (!position || !(yield* detachedGrant(ctx, registries))) return false
    const at = JSON.parse(yield* reader.SubagentModelsAt({ userId, chatId, ...position })) as SubagentModelsAt
    return (
      typeAvailable(at.types) &&
      at.entries.some((e) => {
        const allowed = e.model ?? at.same
        return allowed?.modelId === model.modelId && allowed.connectionId === model.connectionId
      })
    )
  }).pipe(Effect.orElseSucceed(() => false))

export const detachedStarted = (row: SubagentRow): ToolOutput => ({
  text:
    row.status === "running" || row.status === "queued"
      ? `Detached task ${row.handle} (${row.status}). You can end this reply now. The report will reach a later reply on this branch. The user can stop it in Steps.`
      : `Detached task ${row.handle} (${row.status}). It has ended and was not restarted. Its report will reach a later reply on this branch.`,
  subagent: row
})

// Never wake a model for delivery. These are ordinary quoted report messages in
// the next turn's transcript, with the child UUID independent of provider ids.
export const detachedReports = (reader: Reader["Service"], userId: ToolContext["userId"], rolloutId: string) =>
  reader.DetachedReports({ userId, rolloutId }).pipe(
    Effect.map((rows) =>
      rows.map(({ id, handle, status, text }): AgentMessage => ({
        role: "rpApp",
        timestamp: Date.now(),
        detachedReport: id,
        report: { callId: id, handle },
        content: toolDataPage(text, {
          frame: `Detached task ${handle} (${status}).`,
          limit: Math.floor(TOOL_RESULT_CHARS / rows.length),
          more: () => "[Report shortened. The full report is in Steps.]"
        }).text
      }))
    ),
    Effect.orElseSucceed(() => [])
  )
