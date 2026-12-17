// Compact volatile-tail `<story_assets>` manifest builder (spec/IMAGE-MODELS-AND-SIDECAR.md §3.2):
// gives story agents and the Sidecar phase immediate awareness of existing backgrounds (with descriptions),
// saved branch assets, present cast card portraits/CCv3 assets, and recent illustrations without
// mutating the cached history prefix.
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"

const MAX_INLINE_BACKGROUNDS = 12
const MAX_INLINE_ASSETS = 12
const MAX_INLINE_RECENT = 3

const trimLine = (text: string, max = 140) => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

export const buildStoryAssetsManifest = (
  reader: Reader["Service"],
  input: {
    readonly userId: UserId
    readonly chatId: ChatId
    readonly forkId: ForkId | null
    readonly leafSlotId: SlotId | null
  }
): Effect.Effect<string> =>
  reader
    .ListStoryVisualAssets({
      userId: input.userId,
      chatId: input.chatId,
      forkId: input.forkId,
      leafSlotId: input.leafSlotId
    })
    .pipe(
      Effect.map((data) => {
        const sections: Array<string> = []

        if (data.activeBackground) {
          if (data.activeBackground.mode === "image") {
            const desc = data.activeBackground.description ? ` — ${trimLine(data.activeBackground.description)}` : ""
            sections.push(
              `Active background: "${data.activeBackground.name}" (mediaId="${data.activeBackground.mediaId}")${desc}`
            )
          } else {
            sections.push(`Active background: ${data.activeBackground.mode}`)
          }
        }

        const allBgs = [
          ...data.chatBackgrounds.map((b) => ({ ...b, scope: "chat" as const })),
          ...data.globalBackgrounds.map((b) => ({ ...b, scope: "global" as const }))
        ]
        if (allBgs.length > 0) {
          const shown = allBgs.slice(0, MAX_INLINE_BACKGROUNDS).map((b) => {
            const desc = b.description ? ` — ${trimLine(b.description)}` : ""
            return `- [${b.scope}] "${b.name}" (mediaId="${b.mediaId}")${desc}`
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
            const desc = a.description ? ` — ${trimLine(a.description)}` : ""
            return `- [${a.kind}] "${a.name}" (id="${a.id}", mediaId="${a.mediaId}")${desc}`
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
            if (main) parts.push(`portrait mediaId="${main.mediaId}"`)
            if (others.length > 0) {
              const preview = others
                .slice(0, 4)
                .map((a) => `${a.type}:${a.name}("${a.mediaId}")`)
                .join(", ")
              parts.push(`gallery: ${preview}${others.length > 4 ? ` +${others.length - 4}` : ""}`)
            }
            if (c.sdPrompt?.positive) parts.push(`tags: ${trimLine(c.sdPrompt.positive, 80)}`)
            return `- ${c.characterName}: ${parts.join("; ")}`
          })
          sections.push(`Present cast visual references:\n${lines.join("\n")}`)
        }

        if (data.recentAttachments.length > 0) {
          const lines = data.recentAttachments.slice(0, MAX_INLINE_RECENT).map((a) => {
            const who = a.speakerName ? `${a.speakerName}: ` : ""
            const alt = a.altText ? ` — ${trimLine(a.altText)}` : ""
            return `- ${who}mediaId="${a.mediaId}"${alt}`
          })
          sections.push(`Recent illustrations (for scene continuity):\n${lines.join("\n")}`)
        }

        if (sections.length === 0) return ""
        return `<story_assets>\nExisting visual assets on this branch. Reuse matching backgrounds/assets instead of regenerating; call list_assets for full details or inspect_image(media_id) to view an image.\n\n${sections.join("\n\n")}\n</story_assets>`
      }),
      Effect.orElseSucceed(() => "")
    )
