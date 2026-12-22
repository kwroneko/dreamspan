// General-purpose story media & visual asset tools (spec/IMAGE-MODELS-AND-SIDECAR.md §3):
// usable in any story phase (single-model, Prep, Sidecar, Post-sync) with native image providers
// or MCP image servers alike.
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { isImageGenModel } from "@dreamspan/shared/providers.ts"
import type { RolloutEffectRecord } from "@dreamspan/shared/workshopApi.ts"
import { Type, type Static } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { ImageGenerationMeta } from "../../db/ops.ts"
import type { ImageAspectRatio, ImageGenReference, ImageReferenceRole } from "../../providers/imageGen.ts"
import { BOARD_TOOL_IDS } from "../boardEdits.ts"
import { savedToolResult } from "../toolData.ts"
import {
  parallelRead,
  type BoundImageModel,
  type RolloutTool,
  type ToolContext,
  type ToolImageInfo,
  type ToolOutput
} from "../tools.ts"

const VALID_BUILTIN_ASPECT_RATIOS = new Set<ImageAspectRatio>(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"])

const formatGenerationMeta = (meta: ImageGenerationMeta): string => {
  const lines: Array<string> = [`Prompt: ${meta.prompt}`]
  if (meta.negativePrompt) lines.push(`Negative prompt: ${meta.negativePrompt}`)
  if (meta.revisedPrompt && meta.revisedPrompt !== meta.prompt) lines.push(`Revised prompt: ${meta.revisedPrompt}`)
  const settings: Array<string> = []
  if (meta.modelKey) settings.push(`model=${meta.modelKey}`)
  if (meta.aspectRatio) settings.push(`aspect_ratio=${meta.aspectRatio}`)
  if (meta.seed !== undefined) settings.push(`seed=${meta.seed}`)
  if (meta.steps !== undefined) settings.push(`steps=${meta.steps}`)
  if (meta.scale !== undefined) settings.push(`scale=${meta.scale}`)
  if (meta.transparent) settings.push("transparent=true")
  if (settings.length > 0) lines.push(`Settings: ${settings.join(", ")}`)
  if (meta.referenceMediaIds?.length) lines.push(`Reference mediaIds: ${meta.referenceMediaIds.join(", ")}`)
  if (meta.mcpTool) lines.push(`MCP tool: ${meta.mcpTool}`)
  if (meta.mcpArgsJson) lines.push(`MCP args: ${meta.mcpArgsJson}`)
  return lines.join("\n")
}

/** The same details for scripts: what `formatGenerationMeta` shows, so no connection or model ids. */
const generationData = ({ connectionId: _connection, modelId: _model, ...shown }: ImageGenerationMeta) => shown

const strict = { additionalProperties: false } as const
const MAX_GENERATE_PER_ROLLOUT = 3
const MAX_GENERATE_PER_WORKSHOP_ROLLOUT = 8
const MAX_INSPECT_BYTES = 5 * 1024 * 1024
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024
const GEN_COUNT_KEY = "visualMedia:generateCount"

const safely = <E>(effect: Effect.Effect<ToolOutput, E>) =>
  effect.pipe(
    Effect.catch((error) => {
      const failure = error as { _tag?: string; message?: string }
      const text =
        failure._tag === "NotFound"
          ? "That image or chat asset is unavailable."
          : failure._tag === "StorageError" || failure._tag === "RpcClientError"
            ? "Could not read or save visual assets right now."
            : (failure.message ?? "The visual tool call failed.")
      return Effect.succeed({ text, isError: true })
    })
  )

// --- list_assets ---------------------------------------------------------------------

const listAssetsParams = Type.Object(
  {
    kind: Type.Optional(
      Type.Union([
        Type.Literal("all"),
        Type.Literal("background"),
        Type.Literal("character"),
        Type.Literal("asset"),
        Type.Literal("recent")
      ])
    ),
    query: Type.Optional(Type.String({ maxLength: 200 }))
  },
  strict
)

const listAssetsTool: RolloutTool<Static<typeof listAssetsParams>> = {
  source: import.meta.url,
  id: "list_assets",
  label: "Listed visual assets",
  effect: "read",
  [parallelRead]: true,
  explanation:
    "List cast card portraits/CCv3 assets, saved backgrounds/assets with descriptions, and recent chat images.",
  description:
    "List available visual assets on this branch: the active scene background, saved chat & global backgrounds (with descriptions), branch-saved reusable assets (character reference sheets, locations), present cast card portraits and CCv3 gallery assets (icons, expressions, backgrounds), and recent message illustrations. Filter optionally by kind ('all', 'background', 'character', 'asset', 'recent') or a search query.",
  parameters: listAssetsParams,
  returns:
    "{activeBackground?, chatBackgrounds?:[{mediaId, name, description?}], globalBackgrounds?:[{mediaId, name, description?}], storyAssets?:[{id, mediaId, name, kind, description}], cardAssets?:[{characterName, assets:[{mediaId, name, type}]}], recentAttachments?:[{mediaId}], rolloutMedia?:[{mediaId}]}",
  summarize: ({ kind, query }) =>
    [kind && kind !== "all" ? kind : null, query?.trim() || null].filter(Boolean).join(" · "),
  execute: (ctx, { kind = "all", query }) =>
    safely(
      Effect.gen(function* () {
        const res = yield* ctx.reader.ListStoryVisualAssets({
          userId: ctx.userId,
          chatId: ctx.chatId,
          forkId: ctx.forkId,
          leafSlotId: ctx.leafSlotId,
          versionId: ctx.versionId,
          rolloutId: ctx.rolloutId
        })
        const q = query?.trim().toLowerCase() ?? ""
        const matches = (...parts: ReadonlyArray<string | null | undefined>) =>
          !q || parts.some((p) => p && p.toLowerCase().includes(q))

        const out: Record<string, unknown> = {}
        if (kind === "all" || kind === "background") {
          out.activeBackground = res.activeBackground
          out.chatBackgrounds = res.chatBackgrounds.filter((b) => matches(b.name, b.description, b.mediaId))
          out.globalBackgrounds = res.globalBackgrounds.filter((b) => matches(b.name, b.description, b.mediaId))
        }
        if (kind === "all" || kind === "asset" || kind === "background") {
          out.storyAssets = res.storyAssets.filter((a) => matches(a.name, a.description, a.kind, a.mediaId))
        }
        if (kind === "all" || kind === "character") {
          out.cardAssets = res.cardAssets
            .map((c) => ({
              ...c,
              assets: c.assets.filter((a) => matches(c.characterName, a.name, a.type, a.description, a.mediaId))
            }))
            .filter((c) => c.assets.length > 0 || matches(c.characterName, c.sdPrompt?.positive))
        }
        if (kind === "all" || kind === "recent") {
          out.recentAttachments = res.recentAttachments.filter((a) => matches(a.altText, a.speakerName, a.mediaId))
          out.rolloutMedia = res.rolloutMedia
        }
        return { text: JSON.stringify(out, null, 2), data: out }
      })
    )
}

// --- inspect_image -------------------------------------------------------------------

const inspectImageParams = Type.Object(
  {
    media_id: Type.String({
      minLength: 1,
      maxLength: 100,
      description: "The mediaId of a card portrait, gallery asset, background, recent illustration, or generated image."
    })
  },
  strict
)

export const inspectImageTool: RolloutTool<Static<typeof inspectImageParams>> = {
  source: import.meta.url,
  id: "inspect_image",
  label: "Inspected an image",
  effect: "read",
  [parallelRead]: true,
  explanation: "Load a card portrait, background, or chat image by mediaId into vision context on demand.",
  description:
    "View an image by its mediaId (from list_assets, <story_assets>, or an earlier tool call) and inspect its stored generation prompt & settings (model, aspect ratio, seed, negative prompt, references) so you can verify visual details or create variations.",
  parameters: inspectImageParams,
  returns: "{mediaId, mimeType, bytes, generation?:{prompt, modelKey?, aspectRatio?, seed?, …}}",
  summarize: ({ media_id }) => media_id,
  execute: (ctx, { media_id }) =>
    safely(
      Effect.gen(function* () {
        if (!ctx.media) return { text: "Image inspection is unavailable in this run.", isError: true }
        const id = media_id.trim()
        const file = yield* ctx.media.readOwnedMedia(id, { maxBytes: MAX_INSPECT_BYTES })
        const gen = yield* ctx.reader
          .GetMediaGeneration({ userId: ctx.userId, mediaId: id })
          .pipe(Effect.orElseSucceed(() => null))
        const metaBlock = gen ? `\n\nGeneration details:\n${formatGenerationMeta(gen)}` : ""
        const data = {
          mediaId: id,
          mimeType: file.mime,
          bytes: file.bytes.byteLength,
          ...(gen ? { generation: generationData(gen) } : {})
        }
        if (!ctx.vision) {
          return {
            data,
            text: `Loaded image ${id} (${file.mime}, ${file.bytes.byteLength} bytes), but the current model does not support vision input.${metaBlock}`
          }
        }
        return {
          text: `Inspecting image ${id} (${file.mime}, ${Math.round(file.bytes.byteLength / 1024)} KB).${metaBlock}`,
          data,
          images: [{ data: Buffer.from(file.bytes).toString("base64"), mimeType: file.mime }],
          imageInfo: [{ mediaId: id }]
        }
      })
    )
}

// --- generate_image ------------------------------------------------------------------

const AspectRatioSchema = Type.Union([
  Type.Literal("1:1"),
  Type.Literal("16:9"),
  Type.Literal("9:16"),
  Type.Literal("4:3"),
  Type.Literal("3:4"),
  Type.Literal("3:2"),
  Type.Literal("2:3")
])

const ReferenceSpecSchema = Type.Object(
  {
    media_id: Type.String({ minLength: 1, maxLength: 100 }),
    role: Type.Optional(
      Type.Union([Type.Literal("character"), Type.Literal("style"), Type.Literal("outfit"), Type.Literal("scene")])
    ),
    caption: Type.Optional(Type.String({ maxLength: 500 })),
    strength: Type.Optional(Type.Number({ minimum: 0, maximum: 5 }))
  },
  strict
)

const generateImageBaseFields = {
  prompt: Type.String({
    minLength: 1,
    maxLength: 8000,
    description: "Detailed visual prompt describing subject, composition, lighting, setting, mood, and style."
  }),
  negative_prompt: Type.Optional(Type.String({ maxLength: 2000 })),
  variation_of: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 100,
      description:
        "Optional mediaId of an existing image to make a variation of: automatically inherits its stored generation settings (model, aspect_ratio, negative_prompt, steps, scale, transparent) unless overridden, and passes it as a visual reference."
    })
  ),
  aspect_ratio: Type.Optional(AspectRatioSchema),
  reference_media_ids: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 100 }), {
      maxItems: 4,
      description:
        "Optional mediaIds (card portraits, saved character sheets, or previous scene images) for consistency."
    })
  ),
  references: Type.Optional(
    Type.Array(ReferenceSpecSchema, {
      maxItems: 4,
      description:
        "Optional structured references with role ('character', 'style', 'outfit', 'scene') and optional caption/strength."
    })
  ),
  transparent: Type.Optional(
    Type.Boolean({
      description: "Request transparent background where supported (e.g. NovelAI V5 / OpenAI Images / OpenRouter)."
    })
  ),
  seed: Type.Optional(Type.Integer({ minimum: 0, maximum: 4294967295 })),
  steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  scale: Type.Optional(Type.Number({ minimum: 0, maximum: 30 }))
}

const generateImageParams = Type.Object(
  {
    ...generateImageBaseFields,
    model: Type.Optional(
      Type.String({
        maxLength: 300,
        description:
          "Optional model key or '<connectionId> <modelId>' override; omit to use the chat/account default image model (or the source image's model when variation_of is set)."
      })
    )
  },
  strict
)

const generateImageSingleModelParams = Type.Object({ ...generateImageBaseFields }, strict)

const boundModelDisplayName = (entry: BoundImageModel): string =>
  entry.label?.trim() || entry.modelKey?.trim() || entry.model

const formatBoundImageModelLine = (entry: BoundImageModel, index: number): string => {
  const name = boundModelDisplayName(entry)
  const note = entry.note?.trim()
  return note ? `${index + 1}. ${name} (${note})` : `${index + 1}. ${name}`
}

const matchBoundImageModel = (models: ReadonlyArray<BoundImageModel>, query: string): BoundImageModel | undefined => {
  const trimmed = query.trim()
  if (!trimmed) return models[0]
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10)
    if (idx >= 1 && idx <= models.length) return models[idx - 1]
  }
  const lower = trimmed.toLowerCase()
  for (let i = 0; i < models.length; i++) {
    const m = models[i]!
    const display = boundModelDisplayName(m)
    const fullLine = formatBoundImageModelLine(m, i)
    const candidates = [
      `${m.connection} ${m.model}`,
      m.label?.trim(),
      m.modelKey?.trim(),
      m.model,
      display,
      fullLine,
      `${i + 1}. ${display}`
    ].filter((c): c is string => Boolean(c))
    if (candidates.some((c) => c.toLowerCase() === lower)) return m
  }
  return undefined
}

const generateImageDescriptionBase =
  "Generate a draft image (or pass variation_of=<mediaId> to inherit an existing image's settings and use it as a reference while modifying the prompt). Returns a mediaId (and displays the image if you have vision so you can inspect quality before committing). Does NOT attach the image to the message or change the background automatically — call attach_image, set_chat_background, or save_asset with the returned mediaId once satisfied."

const resolveImageTarget = (
  ctx: ToolContext,
  override?: string
): Effect.Effect<{ readonly connectionId: ConnectionId; readonly modelId: ModelId }, Error> =>
  Effect.gen(function* () {
    const bound = ctx.media?.availableImageModels
    if (bound !== undefined) {
      if (bound.length === 0) {
        return yield* Effect.fail(
          new Error("No image model is bound to this workflow stage. Bind one in the stage's tool slots.")
        )
      }
      const trimmed = override?.trim()
      if (!trimmed) {
        return { connectionId: bound[0]!.connection, modelId: bound[0]!.model }
      }
      const hit = matchBoundImageModel(bound, trimmed)
      if (hit) return { connectionId: hit.connection, modelId: hit.model }
      const allowed = bound.map((m, i) => formatBoundImageModelLine(m, i)).join("; ")
      return yield* Effect.fail(
        new Error(`Image model "${trimmed}" is not bound to this stage. Allowed models: ${allowed}.`)
      )
    }

    const trimmed = override?.trim()
    if (trimmed) {
      const space = trimmed.indexOf(" ")
      if (space > 0 && space < trimmed.length - 1) {
        return {
          connectionId: trimmed.slice(0, space) as ConnectionId,
          modelId: trimmed.slice(space + 1) as ModelId
        }
      }
      // Search user's enabled image-capable connections by model key.
      const connections = yield* ctx.reader
        .ListConnections({ userId: ctx.userId })
        .pipe(Effect.mapError((e) => new Error(String(e))))
      for (const conn of connections) {
        if (conn.disabled || conn.providerSettings.imageModelsDisabled) continue
        const models = yield* ctx.reader
          .ListModels({ userId: ctx.userId, connectionId: conn.id, includeHidden: false })
          .pipe(Effect.orElseSucceed(() => []))
        const hit = models.find(
          (m) =>
            m.key.toLowerCase() === trimmed.toLowerCase() ||
            (m.upstream.name?.toLowerCase() === trimmed.toLowerCase() && isImageGenModel(m))
        )
        if (hit) return { connectionId: conn.id, modelId: hit.id }
      }
      return yield* Effect.fail(new Error(`Image model "${trimmed}" was not found on any enabled connection.`))
    }
    const def = ctx.media?.defaultImageModel
    if (def) return { connectionId: def.connection, modelId: def.model }
    return yield* Effect.fail(
      new Error("No default image model is configured. Bind one in the Tools picker or Settings → Image models.")
    )
  })

const generateImageTool: RolloutTool<Static<typeof generateImageParams>> = {
  source: import.meta.url,
  id: "generate_image",
  label: "Generated an image",
  effect: "read",
  explanation: "Generate an image with the configured image model (supports character/scene references and vision QA).",
  description: generateImageDescriptionBase,
  parameters: generateImageParams,
  returns: "{images:[{mediaId, mimeType, width?, height?, file?, revisedPrompt?}]}",
  offerFor: (context) => {
    const bound = context.availableImageModels
    if (bound === undefined) return Effect.succeed(generateImageTool as RolloutTool<never>)
    if (bound.length === 0) return Effect.succeed(null)
    if (bound.length === 1) {
      const single = bound[0]!
      const label = boundModelDisplayName(single)
      const note = single.note?.trim() ? ` (${single.note.trim()})` : ""
      return Effect.succeed({
        ...generateImageTool,
        description: `${generateImageDescriptionBase}\n\nBound image model: ${label}${note}.`,
        parameters: generateImageSingleModelParams
      } as unknown as RolloutTool<never>)
    }
    const lines = bound.map((m, i) => formatBoundImageModelLine(m, i))
    const listText = lines.join("\n")
    const paramSummary = lines.join("; ")
    return Effect.succeed({
      ...generateImageTool,
      description: `${generateImageDescriptionBase}\n\nAvailable image models (select via \`model\` by number, label, or model key; defaults to 1 if omitted):\n${listText}`,
      parameters: Type.Object(
        {
          ...generateImageBaseFields,
          model: Type.Optional(
            Type.String({
              maxLength: 300,
              description: `Which bound image model to use: ${paramSummary}. Omit to default to 1 (${boundModelDisplayName(bound[0]!)}).`
            })
          )
        },
        strict
      )
    } as unknown as RolloutTool<never>)
  },
  summarize: ({ prompt, aspect_ratio }) =>
    `${aspect_ratio ? `[${aspect_ratio}] ` : ""}${prompt.replace(/\s+/g, " ").trim().slice(0, 80)}`,
  execute: (ctx, args) =>
    safely(
      Effect.gen(function* () {
        if (!ctx.media?.generateImage) {
          return { text: "Image generation is unavailable in this run.", isError: true }
        }
        // Replay receipt if this toolCallId already ran before a resume, preventing double-billing.
        const prior = yield* ctx.reader
          .RolloutToolReceipt({ userId: ctx.userId, rolloutId: ctx.rolloutId, toolCallId: ctx.toolCallId })
          .pipe(Effect.orElseSucceed(() => null))
        if (prior !== null) return prior

        const workshop = chatKinds.get(ctx.offer?.kind ?? "")?.purpose === "workshop"
        const maxGenerations = workshop ? MAX_GENERATE_PER_WORKSHOP_ROLLOUT : MAX_GENERATE_PER_ROLLOUT
        const used = (ctx.cache.get(GEN_COUNT_KEY) as number | undefined) ?? 0
        if (used >= maxGenerations) {
          return {
            text: `Reached the per-turn image generation limit (${maxGenerations}). Commit one of the generated mediaIds or skip.`,
            isError: true
          }
        }

        const variationId = args.variation_of?.trim()
        const baseGen = variationId
          ? yield* ctx.reader
              .GetMediaGeneration({ userId: ctx.userId, mediaId: variationId })
              .pipe(Effect.orElseSucceed(() => null))
          : null

        const inheritedModelOverride =
          args.model ??
          (baseGen?.connectionId && baseGen.modelId ? `${baseGen.connectionId} ${baseGen.modelId}` : baseGen?.modelKey)
        const target = yield* resolveImageTarget(ctx, inheritedModelOverride).pipe(
          Effect.catch((err) =>
            !args.model && inheritedModelOverride ? resolveImageTarget(ctx, undefined) : Effect.fail(err)
          )
        )

        const effectiveNegative = args.negative_prompt ?? baseGen?.negativePrompt
        const inheritedAspect =
          baseGen?.aspectRatio && VALID_BUILTIN_ASPECT_RATIOS.has(baseGen.aspectRatio as ImageAspectRatio)
            ? (baseGen.aspectRatio as ImageAspectRatio)
            : undefined
        const effectiveAspect = args.aspect_ratio ?? inheritedAspect
        const effectiveTransparent = args.transparent ?? baseGen?.transparent
        const effectiveSteps = args.steps ?? baseGen?.steps
        const effectiveScale = args.scale ?? baseGen?.scale

        const explicitRefs: Array<{
          readonly mediaId: string
          readonly role?: ImageReferenceRole
          readonly caption?: string
          readonly strength?: number
        }> = [
          ...(args.references ?? []).map((r) => ({
            mediaId: r.media_id.trim(),
            ...(r.role ? { role: r.role } : {}),
            ...(r.caption ? { caption: r.caption } : {}),
            ...(r.strength !== undefined ? { strength: r.strength } : {})
          })),
          ...(args.reference_media_ids ?? []).map((id) => ({ mediaId: id.trim() }))
        ]
        const refSpecs = [
          ...(variationId && !explicitRefs.some((r) => r.mediaId === variationId)
            ? [{ mediaId: variationId, role: "scene" as const }]
            : []),
          ...explicitRefs
        ].slice(0, 4)

        const references: Array<ImageGenReference> = []
        for (const spec of refSpecs) {
          const loaded = yield* ctx.media.readOwnedMedia(spec.mediaId, { maxBytes: MAX_REFERENCE_BYTES })
          references.push({
            bytes: loaded.bytes,
            mime: loaded.mime,
            ...(spec.role ? { role: spec.role } : {}),
            ...(spec.caption ? { caption: spec.caption } : {}),
            ...(spec.strength !== undefined ? { strength: spec.strength } : {})
          })
        }

        ctx.cache.set(GEN_COUNT_KEY, used + 1)
        ctx.progress?.("Generating image…")
        const generated = yield* ctx.media
          .generateImage({
            connectionId: target.connectionId,
            modelId: target.modelId,
            request: {
              prompt: args.prompt,
              ...(effectiveNegative ? { negativePrompt: effectiveNegative } : {}),
              ...(effectiveAspect ? { aspectRatio: effectiveAspect } : {}),
              ...(references.length > 0 ? { references } : {}),
              ...(effectiveTransparent !== undefined ? { transparent: effectiveTransparent } : {}),
              ...(args.seed !== undefined ? { seed: args.seed } : {}),
              ...(effectiveSteps !== undefined ? { steps: effectiveSteps } : {}),
              ...(effectiveScale !== undefined ? { scale: effectiveScale } : {})
            }
          })
          .pipe(
            Effect.ensuring(Effect.sync(() => ctx.progress?.(null))),
            Effect.mapError((e) => new Error(e.message))
          )

        const refIds = refSpecs.map((r) => r.mediaId)
        const savedLines: Array<string> = []
        const visionImages: Array<{ readonly data: string; readonly mimeType: string }> = []
        const imageInfo: Array<ToolImageInfo> = []
        const savedImages: Array<ToolImageInfo & { mimeType: string; file?: string; revisedPrompt?: string }> = []
        const fileEffects: Array<RolloutEffectRecord> = []
        let unshown = false
        for (let i = 0; i < generated.images.length; i++) {
          const img = generated.images[i]!
          const genMeta: ImageGenerationMeta = {
            prompt: args.prompt,
            ...(effectiveNegative ? { negativePrompt: effectiveNegative } : {}),
            ...(img.revisedPrompt ? { revisedPrompt: img.revisedPrompt } : {}),
            connectionId: target.connectionId,
            modelId: target.modelId,
            ...(generated.responseModel ? { modelKey: generated.responseModel } : {}),
            ...(effectiveAspect ? { aspectRatio: effectiveAspect } : {}),
            ...(args.seed !== undefined ? { seed: args.seed } : {}),
            ...(effectiveTransparent !== undefined ? { transparent: effectiveTransparent } : {}),
            ...(effectiveSteps !== undefined ? { steps: effectiveSteps } : {}),
            ...(effectiveScale !== undefined ? { scale: effectiveScale } : {}),
            ...(refIds.length > 0 ? { referenceMediaIds: refIds } : {})
          }
          const saved = yield* ctx.media.saveRolloutImage(img.bytes, img.mime, genMeta, {
            hint: args.prompt,
            toolCallId: ctx.toolCallId,
            ...(ctx.workspace?.root ? { workspaceRoot: ctx.workspace.root } : {})
          })
          const dims = saved.width && saved.height ? `${saved.width}x${saved.height}` : "unknown size"
          const filePart = saved.filePath ? `, file="${saved.filePath}"` : ""
          savedLines.push(
            `Generated image ${i + 1}: mediaId="${saved.mediaId}"${filePart} (${saved.mime}, ${dims})${img.revisedPrompt ? `\nRevised prompt: ${img.revisedPrompt}` : ""}`
          )
          const info = {
            mediaId: saved.mediaId,
            ...(saved.width && saved.height ? { width: saved.width, height: saved.height } : {})
          }
          savedImages.push({
            ...info,
            mimeType: saved.mime,
            ...(saved.filePath ? { file: saved.filePath } : {}),
            ...(img.revisedPrompt ? { revisedPrompt: img.revisedPrompt } : {})
          })
          if (saved.fileEffects?.length) fileEffects.push(...saved.fileEffects)
          if (ctx.vision && img.bytes.byteLength > MAX_INSPECT_BYTES) unshown = true
          else if (ctx.vision) {
            visionImages.push({ data: Buffer.from(img.bytes).toString("base64"), mimeType: saved.mime })
            imageInfo.push(info)
          }
        }
        const nextHint = workshop
          ? `Next: pass portrait="media:<mediaId>" (or the /files/generated/... path, after any sandbox edits) to create_card/edit_card, file=... to set_background, or attach_image to show it in chat (attempt ${used + 1}/${maxGenerations}).`
          : `Next: call attach_image, set_chat_background, or save_asset with the mediaId if this looks good (attempt ${used + 1}/${maxGenerations}).`
        const text = `${savedLines.join("\n")}\n\n${nextHint}`
        const resultToStore = workshop ? savedToolResult(ctx, text) : text
        const recordedText = yield* ctx.writer
          .RecordRolloutEffects({
            userId: ctx.userId,
            rolloutId: ctx.rolloutId,
            toolCallId: ctx.toolCallId,
            result: resultToStore,
            isError: false,
            effects: workshop ? fileEffects : []
          })
          .pipe(Effect.orElseSucceed(() => resultToStore))
        return {
          text: recordedText,
          data: { images: savedImages },
          ...(workshop ? { dataOnly: true as const } : {}),
          ...(visionImages.length > 0 ? { images: visionImages, imageInfo } : {}),
          ...(unshown ? { truncated: true as const } : {})
        }
      })
    )
}

// --- attach_image --------------------------------------------------------------------

const attachImageParams = Type.Object(
  {
    media_id: Type.String({ minLength: 1, maxLength: 100 }),
    alt_text: Type.Optional(
      Type.String({
        maxLength: 1000,
        description: "Short caption / description of the illustration (kept for accessibility and future asset lookup)."
      })
    ),
    include_in_context: Type.Optional(
      Type.Boolean({
        description:
          "Whether future Writer/Prep LLM turns should receive this image as vision input. Defaults to false to avoid token bloat and cache churn."
      })
    )
  },
  strict
)

const attachImageTool: RolloutTool<Static<typeof attachImageParams>> = {
  source: import.meta.url,
  id: "attach_image",
  label: "Attached an image",
  effect: "chat_state",
  explanation: "Attach a generated or saved image to the current reply message (excluded from LLM context by default).",
  description:
    "Attach an image (by mediaId) to the current reply message so the user sees it inline. By default the image is excluded from future LLM context (preserving prompt caches and supporting text-only writers); set include_in_context=true only if future writer turns must see it.",
  parameters: attachImageParams,
  returns: "{mediaId, inContext:boolean}",
  summarize: ({ alt_text, media_id }) => alt_text?.trim().slice(0, 80) || media_id,
  execute: (ctx, { media_id, alt_text, include_in_context }) =>
    safely(
      Effect.gen(function* () {
        const saved = yield* ctx.writer.AttachRolloutImage({
          userId: ctx.userId,
          rolloutId: ctx.rolloutId,
          toolCallId: ctx.toolCallId,
          mediaId: media_id.trim(),
          ...(alt_text?.trim() ? { altText: alt_text.trim() } : {}),
          excludeFromContext: include_in_context !== true,
          result: savedToolResult(
            ctx,
            `Attached image ${media_id.trim()}${alt_text?.trim() ? ` (${alt_text.trim()})` : ""}.`
          )
        })
        if (!saved.replayed) ctx.onChanged?.(ctx.chatId)
        return { text: saved.result, data: { mediaId: media_id.trim(), inContext: include_in_context === true } }
      })
    )
}

// --- save_asset ----------------------------------------------------------------------

const saveAssetParams = Type.Object(
  {
    media_id: Type.String({ minLength: 1, maxLength: 100 }),
    name: Type.String({
      minLength: 1,
      maxLength: 255,
      description: "Short slug or memorable name (e.g. 'aria_winter_coat', 'guildhall_interior')."
    }),
    kind: Type.Union([
      Type.Literal("background"),
      Type.Literal("character_ref"),
      Type.Literal("location"),
      Type.Literal("other")
    ]),
    description: Type.String({
      minLength: 1,
      maxLength: 1000,
      description:
        "Concise 1-2 sentence visual description so future turns know what this asset shows and when to reuse it."
    }),
    id: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description: "Optional stable slug id; pass an existing asset id to update it in place."
      })
    ),
    prompt: Type.Optional(
      Type.String({
        maxLength: 2000,
        description:
          "Optional generation prompt to store with this asset (auto-populated from the image's generation metadata if omitted)."
      })
    ),
    character_ids: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 16 }))
  },
  strict
)

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "asset"

const saveAssetTool: RolloutTool<Static<typeof saveAssetParams>> = {
  source: import.meta.url,
  id: "save_asset",
  label: "Saved a reusable asset",
  effect: "chat_state",
  explanation:
    "Save a generated or chat image as a named, described branch asset (character ref, location, background).",
  description:
    "Save a mediaId into this branch's reusable visual asset catalog with a memorable name and description (e.g. a character reference sheet, outfit variant, or recurring location) so future turns can find and reuse it without regenerating.",
  parameters: saveAssetParams,
  returns: "{asset:{id, mediaId, name, kind, description}}",
  summarize: ({ name, kind }) => `${name} (${kind})`,
  execute: (ctx, { media_id, name, kind, description, id, prompt, character_ids }) =>
    safely(
      Effect.gen(function* () {
        const mediaId = media_id.trim()
        const storedGen =
          prompt === undefined
            ? yield* ctx.reader
                .GetMediaGeneration({ userId: ctx.userId, mediaId })
                .pipe(Effect.orElseSucceed(() => null))
            : null
        const effectivePrompt = (prompt?.trim() || storedGen?.prompt)?.slice(0, 2000)
        const assetId = id?.trim() || `${kind}_${slugify(name)}`
        const saved = yield* ctx.writer.ApplyRolloutEffect({
          userId: ctx.userId,
          rolloutId: ctx.rolloutId,
          toolCallId: ctx.toolCallId,
          events: [
            {
              key: "chat.asset",
              value: {
                id: assetId,
                mediaId,
                name: name.trim(),
                kind,
                description: description.trim(),
                ...(character_ids?.length ? { characterIds: character_ids } : {}),
                ...(effectivePrompt ? { prompt: effectivePrompt } : {})
              }
            }
          ],
          result: savedToolResult(ctx, `Saved ${kind} asset "${name.trim()}" (id="${assetId}", mediaId="${mediaId}").`)
        })
        return {
          text: saved.result,
          data: { asset: { id: assetId, mediaId, name: name.trim(), kind, description: description.trim() } }
        }
      })
    )
}

export const visualMediaTools: ReadonlyArray<RolloutTool<never>> = [
  listAssetsTool as RolloutTool<never>,
  inspectImageTool as RolloutTool<never>,
  generateImageTool as RolloutTool<never>,
  attachImageTool as RolloutTool<never>,
  saveAssetTool as RolloutTool<never>
]

export const VISUAL_MEDIA_TOOL_IDS: ReadonlySet<string> = new Set([
  "list_assets",
  "inspect_image",
  "generate_image",
  "attach_image",
  "save_asset",
  "set_chat_background"
])

const PLACES_IMAGES: ReadonlySet<string> = new Set(["attach_image", "save_asset", "set_chat_background"])

/**
 * Whether each request of a run with these tools lists the story's images (`<story_assets>`). Not
 * where they only serve its maps: it then looks them up with `list_assets` when a map needs art.
 */
export const wantsAssetsManifest = (tools: ReadonlyArray<{ readonly id: string }>): boolean =>
  tools.some(({ id }) => VISUAL_MEDIA_TOOL_IDS.has(id)) &&
  (tools.some(({ id }) => PLACES_IMAGES.has(id)) || !tools.some(({ id }) => BOARD_TOOL_IDS.has(id)))
