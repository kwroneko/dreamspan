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
  registries: CapabilityRegistries = { capabilityDefaults, workshopCapabilities },
  files = false
) =>
  reader.WorkshopGrants({ userId, chatId, now: Date.now() }).pipe(
    Effect.map((rows) => {
      const grants = new Map(rows.map((r) => [r.capability, r.mode]))
      return (
        grants.get("subagents.detached") === "allow" &&
        (!files || resolveMode(registries, grants, "files", "read") === "allow") &&
        resolveMode(registries, grants, "subagents", "read") === "allow" &&
        resolveMode(registries, grants, "subagents.detached", "read") === "allow"
      )
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reading detached task permissions failed", cause).pipe(Effect.as(false))
    )
  )

export const detachedAllowed = (
  ctx: ToolContext,
  childId: string,
  model: ModelInput,
  typeAllowed: (at: SubagentModelsAt) => boolean,
  registries: CapabilityRegistries
) => {
  let verifiedVersion: string | null = null
  return Effect.gen(function* () {
    const { userId, chatId, rolloutId, versionId, reader } = ctx
    const parentModel = ctx.subagentHost?.input.generation.model
    const position = yield* reader.DetachedPosition({ userId, rolloutId, versionId, childId, verifiedVersion })
    if (!position || !(yield* detachedGrant(ctx, registries))) return false
    verifiedVersion = position.verifiedVersion
    const at = JSON.parse(
      yield* reader.SubagentModelsAt({
        userId,
        chatId,
        forkId: position.forkId,
        leafSlotId: position.leafSlotId,
        ...(parentModel
          ? {
              sameBinding: {
                connection: parentModel.connectionId,
                model: parentModel.modelId
              }
            }
          : {})
      })
    ) as SubagentModelsAt
    return (
      typeAllowed(at) &&
      at.entries.some((e) => {
        // "same" refers to the launching reply, independent of later model switches.
        const allowed = e.model ?? parentModel
        return allowed?.modelId === model.modelId && allowed.connectionId === model.connectionId
      })
    )
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Checking detached task authority failed", cause).pipe(Effect.as(false))
    )
  )
}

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
      rows.map(({ id, handle, status, text, pending, offset }, index): AgentMessage => {
        const page = toolDataPage(text, {
          frame: `Detached task ${handle} (${status}).${offset ? " Continued report." : ""}${index === 0 ? ` ${pending} pending, showing ${rows.length}.` : ""}`,
          limit: Math.floor(TOOL_RESULT_CHARS / rows.length),
          more: () => "[Report continues on a later reply. The full report is in Steps.]"
        })
        return {
          role: "rpApp",
          timestamp: Date.now(),
          detachedReport: id,
          detachedOffset: offset,
          ...(page.end < text.length ? { detachedNext: offset + page.end } : {}),
          report: { callId: id, handle },
          content: page.text
        }
      })
    ),
    Effect.catchCause((cause) => Effect.logWarning("Reading detached task reports failed", cause).pipe(Effect.as([])))
  )
