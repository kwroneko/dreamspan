// Compact volatile-tail `<story_assets>` manifest builder (spec/IMAGE-MODELS-AND-SIDECAR.md §3.2):
// gives story agents and the Sidecar phase immediate awareness of existing backgrounds (with descriptions),
// saved branch assets, present cast card portraits/CCv3 assets, and recent illustrations without
// mutating the cached history prefix.
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"

const MAX_INLINE_BACKGROUNDS = 12
const MAX_INLINE_ASSETS = 12
const MAX_INLINE_RECENT = 3

const safeText = (text: string, max = 140) => {
  // Collapse whitespace/control chars and neutralize `<` / `>` so untrusted card names,
  // asset names, or descriptions cannot forge closing `</story_assets>` tags or inject lines.
  const flat = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/\s+/g, " ")
    .trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

export const buildStoryAssetsManifest = (
  reader: Reader["Service"],
  input: {
    readonly userId: UserId
    readonly chatId: ChatId
    readonly forkId: ForkId | null
    readonly leafSlotId: SlotId | null
    readonly versionId?: VersionId | undefined
    readonly rolloutId?: string | undefined
  }
): Effect.Effect<string> =>
  reader
    .ListStoryVisualAssets({
      userId: input.userId,
      chatId: input.chatId,
      forkId: input.forkId,
      leafSlotId: input.leafSlotId,
      ...(input.versionId ? { versionId: input.versionId } : {}),
      ...(input.rolloutId ? { rolloutId: input.rolloutId } : {})
    })
    .pipe(
      Effect.map((data) => {
        const sections: Array<string> = []

        if (data.activeBackground) {
          if (data.activeBackground.mode === "image") {
            const desc = data.activeBackground.description ? ` — ${safeText(data.activeBackground.description)}` : ""
            sections.push(
              `Active background: "${safeText(data.activeBackground.name ?? "", 80)}" (mediaId="${safeText(data.activeBackground.mediaId ?? "", 100)}")${desc}`
            )
          } else {
            sections.push(`Active background: ${safeText(data.activeBackground.mode, 32)}`)
          }
        }

        const allBgs = [
          ...data.chatBackgrounds.map((b) => ({ ...b, scope: "chat" as const })),
          ...data.globalBackgrounds.map((b) => ({ ...b, scope: "global" as const }))
        ]
        if (allBgs.length > 0) {
          const shown = allBgs.slice(0, MAX_INLINE_BACKGROUNDS).map((b) => {
            const desc = b.description ? ` — ${safeText(b.description)}` : ""
            return `- [${b.scope}] "${safeText(b.name, 80)}" (mediaId="${safeText(b.mediaId, 100)}")${desc}`
          })
          if (allBgs.length > MAX_INLINE_BACKGROUNDS) {
            shown.push(
              `- (+${allBgs.length - MAX_INLINE_BACKGROUNDS} more backgrounds; call list_assets(kind="background"))`
            )
          }
          sections.push(`Reusable backgrounds:\n${shown.join("\n")}`)
        }

        if (data.storyAssets.length > 0) {
          const shown = data.storyAssets.slice(0, MAX_INLINE_ASSETS).map((a) => {
            const desc = a.description ? ` — ${safeText(a.description)}` : ""
            return `- [${safeText(a.kind, 32)}] "${safeText(a.name, 80)}" (id="${safeText(a.id, 64)}", mediaId="${safeText(a.mediaId, 100)}")${desc}`
          })
          if (data.storyAssets.length > MAX_INLINE_ASSETS) {
            shown.push(
              `- (+${data.storyAssets.length - MAX_INLINE_ASSETS} more saved assets; call list_assets(kind="asset"))`
            )
          }
          sections.push(`Saved branch assets:\n${shown.join("\n")}`)
        }

        const presentCards = data.cardAssets.filter(
          (c) => c.present && (c.assets.length > 0 || Boolean(c.sdPrompt?.positive))
        )
        if (presentCards.length > 0) {
          const lines = presentCards.map((c) => {
            const main = c.assets.find((a) => a.type.toLowerCase() === "icon" && a.name.toLowerCase() === "main")
            const others = c.assets.filter((a) => a !== main)
            const parts: Array<string> = []
            if (main) parts.push(`portrait mediaId="${safeText(main.mediaId, 100)}"`)
            if (others.length > 0) {
              const preview = others
                .slice(0, 4)
                .map((a) => `${safeText(a.type, 24)}:${safeText(a.name, 48)}("${safeText(a.mediaId, 100)}")`)
                .join(", ")
              parts.push(`gallery: ${preview}${others.length > 4 ? ` +${others.length - 4}` : ""}`)
            }
            if (c.sdPrompt?.positive) parts.push(`tags: ${safeText(c.sdPrompt.positive, 80)}`)
            return `- ${safeText(c.characterName, 80)}: ${parts.join("; ")}`
          })
          sections.push(`Present cast visual references:\n${lines.join("\n")}`)
        }

        if (data.recentAttachments.length > 0) {
          const lines = data.recentAttachments.slice(0, MAX_INLINE_RECENT).map((a) => {
            const who = a.speakerName ? `${safeText(a.speakerName, 60)}: ` : ""
            const alt = a.altText ? ` — ${safeText(a.altText)}` : ""
            return `- ${who}mediaId="${safeText(a.mediaId, 100)}"${alt}`
          })
          sections.push(`Recent illustrations (for scene continuity):\n${lines.join("\n")}`)
        }

        if (sections.length === 0) return ""
        return `<story_assets>\nExisting visual assets on this branch. Reuse matching backgrounds/assets instead of regenerating; call list_assets or inspect_image(media_id) to view an image and inspect its stored generation prompt & settings (model, aspect ratio, seed, references) for making variations.\n\n${sections.join("\n\n")}\n</story_assets>`
      }),
      Effect.orElseSucceed(() => "")
    )
