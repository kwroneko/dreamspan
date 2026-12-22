import { Type, type Static } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import {
  type ChatBackgroundEntry,
  type SceneBackground,
  sceneBackgroundName
} from "@dreamspan/shared/chatBackgrounds.ts"
import { resolveChat } from "../exposures/builtins.ts"
import { savedToolResult } from "../toolData.ts"
import type { RolloutTool, ToolContext, ToolOutput } from "../tools.ts"
import { posix } from "node:path"

const strict = { additionalProperties: false } as const
const backgroundName = Type.String({ minLength: 1, maxLength: 255 })

const readGalleries = (ctx: ToolContext, chatId?: ChatId) =>
  Effect.gen(function* () {
    const global = yield* ctx.reader.ListChatBackgrounds({ userId: ctx.userId })
    const local = chatId === undefined ? [] : yield* ctx.reader.ListChatBackgrounds({ userId: ctx.userId, chatId })
    return { local, global }
  })

class AmbiguousBackgroundError extends Error {
  readonly _tag = "AmbiguousBackgroundError"
}

const readStoryGalleries = (ctx: ToolContext) =>
  ctx.reader
    .ListStoryVisualAssets({
      userId: ctx.userId,
      chatId: ctx.chatId,
      forkId: ctx.forkId,
      leafSlotId: ctx.leafSlotId,
      versionId: ctx.versionId,
      rolloutId: ctx.rolloutId
    })
    .pipe(Effect.map((res) => ({ local: res.chatBackgrounds, global: res.globalBackgrounds })))

const findImage = (
  name: string,
  { local, global }: { local: ReadonlyArray<ChatBackgroundEntry>; global: ReadonlyArray<ChatBackgroundEntry> }
) =>
  Effect.gen(function* () {
    const byId = [...local, ...global].find((entry) => entry.mediaId === name)
    if (byId) return byId
    for (const entries of [local, global]) {
      const matches = entries.filter((entry) => entry.name.toLowerCase() === name.toLowerCase())
      if (matches.length === 1) return matches[0]!
      if (matches.length > 1)
        return yield* Effect.fail(
          new AmbiguousBackgroundError("Several images have that name. List backgrounds and select one by mediaId.")
        )
    }
    return yield* Effect.fail(new Error("No available image has that name or mediaId. Use list to see your choices."))
  })

const safely = <E>(effect: Effect.Effect<ToolOutput, E>) =>
  effect.pipe(
    Effect.catch((error) => {
      const failure = error as { _tag?: string; message?: string }
      const text =
        failure._tag === "NotFound"
          ? "That chat or background is unavailable."
          : failure._tag === "StorageError" || failure._tag === "RpcClientError"
            ? "The background change could not be saved."
            : (failure.message ?? "The background change could not be saved.")
      return Effect.succeed({ text, isError: true })
    })
  )

const isSolid = (choice: string) => choice === "solid" || choice === "none"

const setChatBgParameters = Type.Object(
  {
    background: backgroundName,
    name: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 255,
        description:
          "Short memorable name when registering a newly generated or rollout mediaId as a reusable background."
      })
    ),
    description: Type.Optional(
      Type.String({
        maxLength: 1000,
        description:
          "Concise 1-2 sentence visual description (setting, lighting, time of day) so future turns know what this background depicts and can reuse it."
      })
    )
  },
  strict
)

export const setChatBackground: RolloutTool<Static<typeof setChatBgParameters>> = {
  source: import.meta.url,
  id: "set_chat_background",
  label: "Set scene background",
  effect: "chat_state",
  explanation: "Change the scene background using this chat’s images, the global gallery, or a newly generated image.",
  description:
    "Change the scene background for this reply and the messages that follow it. Give an existing gallery image name or mediaId, a newly generated/rollout mediaId (with a short name and 1-2 sentence visual description so future turns can reuse it), 'solid' for a plain background, 'default' to follow the account setting again, or 'list' to see available backgrounds with their descriptions.",
  parameters: setChatBgParameters,
  returns:
    "{background:{mode:'image'|'solid'|'default', mediaId?, name?, description?}}; with 'list': {local:[{mediaId, name, description?}], global:[{mediaId, name, description?}]}",
  summarize: ({ background, name }) => name?.trim() || background,
  execute: (ctx, { background, name, description }) =>
    safely(
      Effect.gen(function* () {
        const selection = background.trim()
        if (selection === "list") {
          const galleries = yield* readStoryGalleries(ctx)
          return { text: JSON.stringify(galleries), data: galleries }
        }
        let value: SceneBackground
        if (selection === "default") value = { mode: "default" }
        else if (isSolid(selection)) value = { mode: "solid" }
        else {
          const galleries = yield* readStoryGalleries(ctx)
          const existing = yield* findImage(selection, galleries).pipe(
            Effect.catch((err) => (err instanceof AmbiguousBackgroundError ? Effect.fail(err) : Effect.succeed(null)))
          )
          if (existing) {
            const desc = description?.trim() || existing.description
            value = {
              mode: "image",
              mediaId: existing.mediaId,
              name: existing.name,
              ...(desc ? { description: desc } : {})
            }
          } else {
            if (selection.length > 100) {
              return {
                text: "No available image has that name or mediaId. Use list to see your choices.",
                isError: true
              }
            }
            // Treat as a rollout/owned mediaId to register into the chat-local gallery.
            const label = name?.trim() || selection.slice(0, 64)
            const desc = description?.trim()
            value = {
              mode: "image",
              mediaId: selection,
              name: label,
              ...(desc ? { description: desc } : {})
            }
          }
        }
        const saved = yield* ctx.writer.ApplyRolloutEffect({
          userId: ctx.userId,
          rolloutId: ctx.rolloutId,
          toolCallId: ctx.toolCallId,
          events: [{ key: "chat.background", value }],
          result: savedToolResult(ctx, `Background: ${sceneBackgroundName(value)}`)
        })
        if (!saved.replayed) ctx.onDisplayChanged?.()
        return { text: saved.result, data: { background: value } }
      })
    )
}

const setupParameters = Type.Object(
  {
    scope: Type.Optional(Type.Union([Type.Literal("default"), Type.Literal("workshop"), Type.Literal("chat")])),
    chat: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    background: Type.Optional(backgroundName),
    file: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    name: Type.Optional(backgroundName),
    opacity: Type.Optional(Type.Integer({ minimum: 50, maximum: 100 })),
    fit: Type.Optional(Type.Union([Type.Literal("cover"), Type.Literal("contain"), Type.Literal("tile")])),
    blur: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 }))
  },
  strict
)

export const setBackground: RolloutTool<Static<typeof setupParameters>> = {
  source: import.meta.url,
  id: "set_background",
  label: "Change a background",
  effect: "setup",
  capability: "chats.setup",
  replyTool: false,
  storyRead: "account",
  parameters: setupParameters,
  description:
    "Change a background with Undo. Scope is default (main account background), workshop (workshop account background), or chat (the current chat, or a chat name/id). Use background with an image name/mediaId, solid, inherit (workshop or chat), or list. Or provide a PNG, JPEG, GIF or WebP file under /files, /attachments, or media:<mediaId>, and an optional gallery name. For default or workshop you can also change account-wide opacity (50–100), fit or blur (0–16).",
  summarize: ({ scope, background, file }) => [scope ?? "default", background ?? file].filter(Boolean).join(" · "),
  mustAsk: (ctx, { file }) =>
    file === undefined || file.trim().startsWith("media:")
      ? Effect.succeed(false)
      : ctx.reader
          .WorkshopGrants({
            userId: ctx.userId,
            chatId: ctx.chatId,
            now: Date.now()
          })
          .pipe(Effect.map((grants) => grants.some((grant) => grant.capability === "files" && grant.mode === "ask"))),
  describe: (_ctx, { scope, chat, background, file, fit, opacity, blur }) =>
    Effect.succeed({
      title: "Change a background",
      rows: Object.entries({ scope: scope ?? "default", chat, background, file, fit, opacity, blur })
        .filter(([, value]) => value !== undefined)
        .map(([label, value]) => ({ label, value: String(value) })),
      ...(file === undefined ? {} : { once: true })
    }),
  execute: (ctx, { scope = "default", chat, background, file, name, ...appearance }) =>
    safely(
      Effect.gen(function* () {
        const key = { userId: ctx.userId, rolloutId: ctx.rolloutId, toolCallId: ctx.toolCallId }
        const receipt = yield* ctx.reader.RolloutToolReceipt(key)
        if (receipt) return { ...receipt, replayed: true }
        if (chat !== undefined && scope !== "chat")
          return yield* Effect.fail(new Error("Use scope chat to name a chat."))
        if (scope === "chat" && Object.keys(appearance).length > 0)
          return yield* Effect.fail(new Error("Use scope default or workshop for account-wide appearance."))
        if (file !== undefined && background !== undefined)
          return yield* Effect.fail(new Error("Give either an existing background or a file."))
        if (file === undefined && background === undefined && Object.keys(appearance).length === 0)
          return yield* Effect.fail(new Error("Give a background, a file or appearance settings."))
        if (name !== undefined && file === undefined)
          return yield* Effect.fail(new Error("Give a gallery name only when importing a file."))
        const chatId =
          scope === "chat" ? (chat === undefined ? ctx.chatId : (yield* resolveChat(ctx, chat)).id) : undefined
        const selection = background?.trim()
        if (selection === "list") {
          const prefs = yield* ctx.reader.GetDisplayPrefs({ userId: ctx.userId })
          const galleries = yield* readGalleries(ctx, chatId)
          return {
            text: JSON.stringify({
              ...galleries,
              main: prefs.chatBackground,
              workshop: prefs.workshopBackground,
              ...(chatId === undefined
                ? {}
                : { chat: prefs.chatBackgrounds[chatId] === undefined ? "inherit" : prefs.chatBackgrounds[chatId] })
            })
          }
        }
        const choice =
          selection === undefined || selection === "inherit"
            ? selection
            : isSolid(selection)
              ? null
              : (yield* findImage(selection, yield* readGalleries(ctx, chatId))).mediaId
        const path = file?.trim()
        const isMediaRef = path !== undefined && path.startsWith("media:")
        const label =
          path === undefined
            ? undefined
            : name?.trim() || (isMediaRef ? "Generated background" : posix.basename(path).slice(0, 255))
        const save = (
          media?: NonNullable<Parameters<ToolContext["writer"]["AgentSetBackground"]>[0]["imported"]>["media"]
        ) =>
          ctx.writer
            .AgentSetBackground({
              ...key,
              ...(ctx.approvalDigest === undefined ? {} : { approvalDigest: ctx.approvalDigest }),
              scope,
              ...(chatId === undefined ? {} : { chatId }),
              ...(choice === undefined ? {} : { choice }),
              appearance,
              ...(media === undefined ? {} : { imported: { media, name: label! } }),
              result: savedToolResult(ctx, "Saved the background.")
            })
            .pipe(
              Effect.tap(() => Effect.sync(() => ctx.onDisplayChanged?.())),
              Effect.uninterruptible
            )
        let text: string
        if (path === undefined) text = yield* save()
        else {
          if (!isMediaRef && (!/^\/(files|attachments)\/.+/.test(path) || path.split("/").includes("..")))
            return yield* Effect.fail(
              new Error(
                "Use a file under /files or /attachments, or media:<mediaId>, without parent-directory segments."
              )
            )
          if (!ctx.portraits) return yield* Effect.fail(new Error("Background files are unavailable in this workshop."))
          text = yield* ctx.portraits.background(ctx, path, save)
        }
        return { text }
      })
    )
}
