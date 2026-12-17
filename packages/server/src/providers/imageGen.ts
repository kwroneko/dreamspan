// Image generation providers, catalogs, and normalized wire adapters
// (spec/IMAGE-MODELS-AND-SIDECAR.md §2): supports multi-modal LLM connections
// (OpenRouter, UnoRouter, Naga, InferHub, OpenAI/compat, Google Gemini/Imagen)
// alongside dedicated image-only providers (NovelAI V5/V4.5 and fal.ai).
import type { ImageWireKind } from "@dreamspan/shared/providers.ts"
import type { ProviderStreams } from "@earendil-works/pi-ai"
import { Effect, Schema } from "effect"
import { defaultLimits } from "../formats/safety.ts"
import { extract, isZip, readZip } from "../formats/zip.ts"
import { describeImage } from "../importer/images.ts"
import { AddressRefused, RedirectRefused } from "../net/Network.ts"
import { ExternalMediaRefused } from "../net/externalMedia.ts"
import type { ListedModel } from "./modelLists.ts"
import type { ProviderKindEntry } from "./registry.ts"

export type ImageAspectRatio = "1:1" | "16:9" | "9:16" | "4:3" | "3:4" | "3:2" | "2:3"
export type ImageReferenceRole = "character" | "style" | "outfit" | "scene"

export interface ImageGenReference {
  readonly bytes: Uint8Array
  readonly mime: string
  readonly role?: ImageReferenceRole
  readonly caption?: string
  readonly strength?: number
}

export interface ImageGenRequest {
  readonly modelKey: string
  readonly prompt: string
  readonly negativePrompt?: string
  readonly references?: ReadonlyArray<ImageGenReference>
  readonly aspectRatio?: ImageAspectRatio
  readonly width?: number
  readonly height?: number
  readonly seed?: number
  readonly transparent?: boolean
  readonly steps?: number
  readonly scale?: number
}

export interface ImageGenOutputImage {
  readonly bytes: Uint8Array
  readonly mime: string
  readonly width: number | null
  readonly height: number | null
  readonly revisedPrompt?: string
}

export interface ImageGenResult {
  readonly images: ReadonlyArray<ImageGenOutputImage>
  readonly costUsd?: number | null
  readonly costCurrency?: string
  readonly responseModel?: string
  readonly upstream?: string | null
}

export class ImageGenError extends Schema.TaggedError<ImageGenError>()("ImageGenError", {
  reason: Schema.Literals([
    "auth",
    "bad_request",
    "rate_limit",
    "network",
    "provider",
    "parse",
    "unsupported",
    "unusable"
  ]),
  status: Schema.NullOr(Schema.Int),
  message: Schema.String
}) {}

export interface ImageWireCall {
  readonly baseUrl: string
  readonly apiKey: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly fetch: typeof globalThis.fetch
  /**
   * Public-only external image downloader (e.g. backed by `makeExternalFetcher`) for
   * upstream-returned image URLs so they never bypass SSRF protections even for admins.
   */
  readonly fetchRemoteImage?: (url: string, signal: AbortSignal) => Promise<Uint8Array>
  readonly scrub: (text: string) => string
  readonly request: ImageGenRequest
  readonly signal: AbortSignal
}

export interface ImageGeneratorAdapter {
  readonly id: ImageWireKind | string
  readonly generate: (call: ImageWireCall) => Effect.Effect<ImageGenResult, ImageGenError>
}

export const MAX_IMAGE_RESPONSE_BYTES = 32 * 1024 * 1024
export const MAX_IMAGES_PER_RESPONSE = 4
export const SUPPORTED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
])

const readBoundedBytes = async (response: Response): Promise<Uint8Array> => {
  const body = response.body
  if (!body) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_IMAGE_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {})
        throw new Error("Image response exceeded the 32 MiB limit.")
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks, total)
  } finally {
    reader.releaseLock()
  }
}

const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`

const httpErrorReason = (status: number): ImageGenError["reason"] =>
  status === 401 || status === 403
    ? "auth"
    : status === 429
      ? "rate_limit"
      : status === 400 || status === 422
        ? "bad_request"
        : "provider"

const failHttp = (response: Response, scrub: (text: string) => string) =>
  Effect.gen(function* () {
    const text = yield* Effect.promise(() => response.text().catch(() => ""))
    return yield* new ImageGenError({
      reason: httpErrorReason(response.status),
      status: response.status,
      message: `${response.status} ${response.statusText}${text ? `: ${scrub(text).slice(0, 400)}` : ""}`
    })
  })

const classifyNetworkError = (error: unknown, scrub: (text: string) => string): ImageGenError => {
  if (error instanceof RedirectRefused || error instanceof AddressRefused || error instanceof ExternalMediaRefused) {
    return new ImageGenError({
      reason: "unusable",
      status: error instanceof ExternalMediaRefused ? (error.status ?? null) : null,
      message: scrub(error.message)
    })
  }
  return new ImageGenError({ reason: "network", status: null, message: scrub(String(error)) })
}

const readBoundedJson = (response: Response, label: string): Effect.Effect<Record<string, unknown>, ImageGenError> =>
  Effect.gen(function* () {
    const raw = yield* Effect.tryPromise({
      try: () => readBoundedBytes(response),
      catch: (error) => new ImageGenError({ reason: "parse", status: response.status, message: String(error) })
    })
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(raw).toString("utf8"))
    } catch {
      return yield* new ImageGenError({
        reason: "parse",
        status: response.status,
        message: `${label} response was not JSON.`
      })
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return yield* new ImageGenError({
        reason: "parse",
        status: response.status,
        message: `${label} response was not a JSON object.`
      })
    }
    return parsed as Record<string, unknown>
  })

const inspectBytes = (bytes: Uint8Array, revisedPrompt?: string): Effect.Effect<ImageGenOutputImage, ImageGenError> => {
  const info = describeImage(bytes)
  if (!SUPPORTED_IMAGE_MIMES.has(info.mime)) {
    return Effect.fail(
      new ImageGenError({
        reason: "parse",
        status: null,
        message: `Image provider returned an unsupported or invalid image payload (${info.mime}).`
      })
    )
  }
  return Effect.succeed({
    bytes,
    mime: info.mime,
    width: info.width,
    height: info.height,
    ...(revisedPrompt ? { revisedPrompt } : {})
  })
}

const MAX_BASE64_CHARS = Math.ceil((MAX_IMAGE_RESPONSE_BYTES * 4) / 3) + 16

const parseDataUrl = (url: string): Effect.Effect<Uint8Array, ImageGenError> | null => {
  const trimmed = url.trim()
  if (!trimmed.toLowerCase().startsWith("data:")) return null
  const comma = trimmed.indexOf(",")
  if (comma === -1) {
    return Effect.fail(new ImageGenError({ reason: "parse", status: null, message: "Malformed image data URL." }))
  }
  const header = trimmed.slice(5, comma).toLowerCase()
  if (!/^image\/[a-z0-9.+-]+;base64$/i.test(header)) {
    return Effect.fail(new ImageGenError({ reason: "parse", status: null, message: "Unsupported image data URL." }))
  }
  const b64 = trimmed.slice(comma + 1).replace(/\s+/g, "")
  if (b64.length === 0 || b64.length > MAX_BASE64_CHARS) {
    return Effect.fail(
      new ImageGenError({ reason: "parse", status: null, message: "Inline image data exceeded the 32 MiB limit." })
    )
  }
  const bytes = Buffer.from(b64, "base64")
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_RESPONSE_BYTES) {
    return Effect.fail(
      new ImageGenError({ reason: "parse", status: null, message: "Inline image data exceeded the 32 MiB limit." })
    )
  }
  return Effect.succeed(bytes)
}

const validateRemoteImageUrl = (rawUrl: string): Effect.Effect<string, ImageGenError> => {
  if (rawUrl.length > 8192 || !URL.canParse(rawUrl)) {
    return Effect.fail(new ImageGenError({ reason: "unusable", status: null, message: "Invalid image URL returned." }))
  }
  const parsed = new URL(rawUrl)
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.port !== "" && parsed.port !== "80" && parsed.port !== "443")
  ) {
    return Effect.fail(
      new ImageGenError({
        reason: "unusable",
        status: null,
        message: "Only public HTTP and HTTPS image URLs on standard ports without credentials are allowed."
      })
    )
  }
  return Effect.succeed(parsed.href)
}

const fetchRemoteImage = (
  url: string,
  fetchFn: typeof globalThis.fetch,
  safeDownloader: ((url: string, signal: AbortSignal) => Promise<Uint8Array>) | undefined,
  signal: AbortSignal,
  scrub: (text: string) => string,
  revisedPrompt?: string
): Effect.Effect<ImageGenOutputImage, ImageGenError> =>
  Effect.gen(function* () {
    const inline = parseDataUrl(url)
    if (inline) {
      const bytes = yield* inline
      return yield* inspectBytes(bytes, revisedPrompt)
    }
    const safeUrl = yield* validateRemoteImageUrl(url)
    if (safeDownloader) {
      const bytes = yield* Effect.tryPromise({
        try: () => safeDownloader(safeUrl, signal),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      return yield* inspectBytes(bytes, revisedPrompt)
    }
    const response = yield* Effect.tryPromise({
      try: () => fetchFn(safeUrl, { method: "GET", redirect: "error", signal }),
      catch: (error) => classifyNetworkError(error, scrub)
    })
    if (!response.ok) {
      // Never echo remote image CDN error bodies into tool output / LLM context.
      yield* Effect.promise(() => response.body?.cancel().catch(() => {}) ?? Promise.resolve())
      return yield* new ImageGenError({
        reason: httpErrorReason(response.status),
        status: response.status,
        message: `Image download failed with HTTP ${response.status}.`
      })
    }
    const bytes = yield* Effect.tryPromise({
      try: () => readBoundedBytes(response),
      catch: (error) => new ImageGenError({ reason: "parse", status: response.status, message: String(error) })
    })
    return yield* inspectBytes(bytes, revisedPrompt)
  })

/** Maps a normalized aspect ratio to NovelAI 1-MP bucket dimensions (multiples of 64). */
export const novelAiDimensions = (
  aspectRatio?: ImageAspectRatio,
  width?: number,
  height?: number
): { readonly width: number; readonly height: number } => {
  if (width && height && width >= 64 && height >= 64) {
    return {
      width: Math.max(64, Math.min(2048, Math.round(width / 64) * 64)),
      height: Math.max(64, Math.min(2048, Math.round(height / 64) * 64))
    }
  }
  switch (aspectRatio) {
    case "16:9":
      return { width: 1216, height: 832 }
    case "9:16":
      return { width: 832, height: 1216 }
    case "4:3":
      return { width: 1152, height: 896 }
    case "3:4":
      return { width: 896, height: 1152 }
    case "3:2":
      return { width: 1216, height: 832 }
    case "2:3":
      return { width: 832, height: 1216 }
    case "1:1":
    default:
      return { width: 1024, height: 1024 }
  }
}

/** Maps a normalized aspect ratio to OpenAI-compatible image sizes (`WxH`). */
export const openAiImageSize = (
  aspectRatio?: ImageAspectRatio,
  width?: number,
  height?: number,
  modelKey?: string
): string => {
  if (width && height && width >= 256 && height >= 256) return `${Math.round(width)}x${Math.round(height)}`
  const isDalle3 = modelKey !== undefined && /dall-e-3/i.test(modelKey)
  switch (aspectRatio) {
    case "16:9":
    case "3:2":
    case "4:3":
      return isDalle3 ? "1792x1024" : "1536x1024"
    case "9:16":
    case "2:3":
    case "3:4":
      return isDalle3 ? "1024x1792" : "1024x1536"
    case "1:1":
    default:
      return "1024x1024"
  }
}

/** Maps a normalized aspect ratio to fal.ai `image_size` presets. */
const falImageSize = (aspectRatio?: ImageAspectRatio): string => {
  switch (aspectRatio) {
    case "16:9":
    case "3:2":
      return "landscape_16_9"
    case "9:16":
    case "2:3":
      return "portrait_16_9"
    case "4:3":
      return "landscape_4_3"
    case "3:4":
      return "portrait_4_3"
    case "1:1":
    default:
      return "square_hd"
  }
}

const randomSeed = () => Math.floor(Math.random() * 4_294_967_295)

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

// --- Built-in Wire Adapters ----------------------------------------------------------

/**
 * NovelAI Diffusion V5 (`params_version: 4`, multipart refs + native transparency)
 * and V4.5 (`params_version: 3`, JSON base64 refs). Decodes ZIP or raw PNG outputs.
 */
export const novelAiAdapter: ImageGeneratorAdapter = {
  id: "novelai",
  generate: ({ baseUrl, apiKey, headers, fetch: fetchFn, scrub, request, signal }) =>
    Effect.gen(function* () {
      const isV5 = /^nai-diffusion-5/i.test(request.modelKey)
      const { width, height } = novelAiDimensions(request.aspectRatio, request.width, request.height)
      const seed = request.seed ?? randomSeed()
      const refs = (request.references ?? []).slice(0, 4)
      const uc =
        request.negativePrompt?.trim() ||
        "lowres, bad anatomy, bad hands, text, error, missing fingers, worst quality, low quality"
      const url = joinUrl(baseUrl, "ai/generate-image")

      const v4Prompt = {
        caption: { base_caption: request.prompt, char_captions: [] },
        use_coords: false,
        use_order: true
      }
      const v4NegativePrompt = {
        caption: { base_caption: uc, char_captions: [] },
        legacy_uc: false
      }

      const baseParams: Record<string, unknown> = isV5
        ? {
            params_version: 4,
            width,
            height,
            steps: request.steps ?? 32,
            scale: request.scale ?? 5.5,
            sampler: "k_euler_ancestral",
            seed,
            extra_noise_seed: seed,
            n_samples: 1,
            negative_prompt: uc,
            ucPresetId: 0,
            qualityPresetId: 0,
            add_quality_tags: true,
            v4_prompt: v4Prompt,
            v4_negative_prompt: v4NegativePrompt,
            ...(request.transparent === true ? { transparent: true } : {})
          }
        : {
            params_version: 3,
            width,
            height,
            steps: request.steps ?? 28,
            scale: request.scale ?? 5.5,
            sampler: "k_euler_ancestral",
            seed,
            extra_noise_seed: seed,
            n_samples: 1,
            negative_prompt: uc,
            ucPreset: 0,
            qualityToggle: true,
            v4_prompt: v4Prompt,
            v4_negative_prompt: v4NegativePrompt
          }

      const reqHeaders: Record<string, string> = {
        accept: "application/zip, image/png, */*",
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...headers
      }

      if (refs.length > 0) {
        // NovelAI V5 & V4.5 Precise Reference via JSON base64 arrays (up to 4)
        baseParams.director_reference_images = refs.map((ref) => Buffer.from(ref.bytes).toString("base64"))
        baseParams.director_reference_information_extracted = refs.map(() => 1)
        baseParams.director_reference_strength_values = refs.map((ref) => ref.strength ?? (isV5 ? 1.0 : 0.6))
        baseParams.director_reference_secondary_strength_values = refs.map(() => 0.0)
        baseParams.director_reference_descriptions = refs.map((ref) => {
          if (isV5) {
            const refType = ref.role === "style" ? "style" : ref.role === "outfit" ? "outfit" : "character"
            return {
              caption: { base_caption: ref.caption?.trim() || refType, char_captions: [] },
              legacy_uc: false,
              ...(ref.role === "character" ? { prefer_same_outfit: false } : {})
            }
          }
          return {
            caption: { base_caption: ref.caption?.trim() || "character&style", char_captions: [] },
            legacy_uc: false
          }
        })
      }

      const body = JSON.stringify({
        input: request.prompt,
        model: request.modelKey,
        action: "generate",
        parameters: baseParams
      })

      const response = yield* Effect.tryPromise({
        try: () => fetchFn(url, { method: "POST", headers: reqHeaders, body, signal }),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      if (!response.ok) return yield* failHttp(response, scrub)

      const raw = yield* Effect.tryPromise({
        try: () => readBoundedBytes(response),
        catch: (error) => new ImageGenError({ reason: "parse", status: response.status, message: String(error) })
      })

      if (isZip(raw)) {
        const images: Array<ImageGenOutputImage> = []
        try {
          const archive = readZip(raw, defaultLimits)
          const budget = { used: 0 }
          for (const entry of archive.values()) {
            if (images.length >= MAX_IMAGES_PER_RESPONSE) break
            const bytes = extract(raw, entry, defaultLimits, budget)
            const info = describeImage(bytes)
            if (!SUPPORTED_IMAGE_MIMES.has(info.mime)) continue
            images.push({ bytes, mime: info.mime, width: info.width, height: info.height })
          }
        } catch (err) {
          return yield* new ImageGenError({
            reason: "parse",
            status: response.status,
            message: `NovelAI returned an invalid archive: ${err instanceof Error ? err.message : String(err)}`
          })
        }
        if (images.length === 0) {
          return yield* new ImageGenError({
            reason: "parse",
            status: response.status,
            message: "NovelAI returned an archive with no valid images."
          })
        }
        return { images, responseModel: request.modelKey }
      }

      const img = yield* inspectBytes(raw).pipe(
        Effect.mapError(
          () =>
            new ImageGenError({
              reason: "parse",
              status: response.status,
              message: "NovelAI returned an unrecognized response payload."
            })
        )
      )
      return { images: [img], responseModel: request.modelKey }
    })
}

/**
 * fal.ai synchronous run adapter (`POST https://fal.run/<modelKey>` with `Authorization: Key <token>`).
 */
export const falAdapter: ImageGeneratorAdapter = {
  id: "fal",
  generate: ({ baseUrl, apiKey, headers, fetch: fetchFn, fetchRemoteImage: safeDownloader, scrub, request, signal }) =>
    Effect.gen(function* () {
      const url = joinUrl(baseUrl, request.modelKey)
      const payload: Record<string, unknown> = {
        prompt: request.prompt,
        ...(request.negativePrompt?.trim() ? { negative_prompt: request.negativePrompt.trim() } : {}),
        ...(request.aspectRatio
          ? { aspect_ratio: request.aspectRatio, image_size: falImageSize(request.aspectRatio) }
          : {}),
        ...(request.seed !== undefined ? { seed: request.seed } : {}),
        ...(request.steps !== undefined ? { num_inference_steps: request.steps } : {}),
        ...(request.scale !== undefined ? { guidance_scale: request.scale } : {}),
        num_images: 1
      }
      const refs = request.references ?? []
      if (refs.length > 0) {
        const dataUris = refs.map((ref) => `data:${ref.mime};base64,${Buffer.from(ref.bytes).toString("base64")}`)
        payload.image_url = dataUris[0]!
        if (dataUris.length > 1) payload.image_urls = dataUris
      }

      const response = yield* Effect.tryPromise({
        try: () =>
          fetchFn(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(apiKey ? { authorization: `Key ${apiKey}` } : {}),
              ...headers
            },
            body: JSON.stringify(payload),
            signal
          }),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      if (!response.ok) return yield* failHttp(response, scrub)

      const json = yield* readBoundedJson(response, "fal.ai")

      const rawImages: Array<{ url?: string; content_type?: string }> = []
      if (Array.isArray(json.images)) {
        for (const item of json.images) {
          if (rawImages.length >= MAX_IMAGES_PER_RESPONSE) break
          if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
            rawImages.push(item as { url: string; content_type?: string })
          }
        }
      } else if (
        json.image &&
        typeof json.image === "object" &&
        typeof (json.image as { url?: unknown }).url === "string"
      ) {
        rawImages.push(json.image as { url: string; content_type?: string })
      }
      if (rawImages.length === 0) {
        return yield* new ImageGenError({
          reason: "parse",
          status: response.status,
          message: "fal.ai returned no image URLs."
        })
      }
      const images: Array<ImageGenOutputImage> = []
      for (const item of rawImages) {
        if (!item.url) continue
        images.push(yield* fetchRemoteImage(item.url, fetchFn, safeDownloader, signal, scrub))
      }
      return { images, responseModel: request.modelKey }
    })
}

/**
 * OpenAI Images API (`/images/generations` and `/images/edits` with references) —
 * covers OpenAI first-party, UnoRouter, Naga, InferHub, and OpenAI-compatible servers.
 */
export const openAiImagesAdapter: ImageGeneratorAdapter = {
  id: "openai-images",
  generate: ({ baseUrl, apiKey, headers, fetch: fetchFn, fetchRemoteImage: safeDownloader, scrub, request, signal }) =>
    Effect.gen(function* () {
      const normalizedBase = baseUrl.replace(/\/+$/, "")
      const apiBase = /\/v\d+$/.test(normalizedBase)
        ? normalizedBase
        : /\/v\d+(?:alpha|beta\d*)$/i.test(normalizedBase)
          ? normalizedBase.replace(/\/v\d+(?:alpha|beta\d*)$/i, "/v1")
          : `${normalizedBase}/v1`
      const size = openAiImageSize(request.aspectRatio, request.width, request.height, request.modelKey)
      const refs = request.references ?? []
      const prompt = request.negativePrompt?.trim()
        ? `${request.prompt}\n\nAvoid: ${request.negativePrompt.trim()}`
        : request.prompt

      const sendRequest = (withResponseFormat: boolean) => {
        if (refs.length > 0) {
          const form = new FormData()
          form.append("model", request.modelKey)
          form.append("prompt", prompt)
          form.append("size", size)
          form.append("n", "1")
          if (request.transparent === true) form.append("background", "transparent")
          if (withResponseFormat) form.append("response_format", "b64_json")
          refs.forEach((ref, i) => {
            const ext = ref.mime.includes("jpeg") ? "jpg" : ref.mime.includes("webp") ? "webp" : "png"
            const field = refs.length > 1 ? "image[]" : "image"
            form.append(field, new Blob([toArrayBuffer(ref.bytes)], { type: ref.mime }), `ref_${i}.${ext}`)
          })
          return fetchFn(`${apiBase}/images/edits`, {
            method: "POST",
            headers: {
              accept: "application/json",
              ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
              ...headers
            },
            body: form,
            signal
          })
        }
        return fetchFn(`${apiBase}/images/generations`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            ...headers
          },
          body: JSON.stringify({
            model: request.modelKey,
            prompt,
            size,
            n: 1,
            ...(request.transparent === true ? { background: "transparent" } : {}),
            ...(withResponseFormat ? { response_format: "b64_json" } : {})
          }),
          signal
        })
      }

      // Some newer models (e.g. gpt-image-1) always return b64_json and reject `response_format`.
      let response = yield* Effect.tryPromise({
        try: () => sendRequest(true),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      if (response.status === 400) {
        const errText = yield* Effect.promise(() => response.text().catch(() => ""))
        if (/response_format/i.test(errText)) {
          response = yield* Effect.tryPromise({
            try: () => sendRequest(false),
            catch: (error) => classifyNetworkError(error, scrub)
          })
        } else {
          return yield* new ImageGenError({
            reason: "bad_request",
            status: 400,
            message: `400 ${response.statusText}${errText ? `: ${scrub(errText).slice(0, 400)}` : ""}`
          })
        }
      }
      if (!response.ok) return yield* failHttp(response, scrub)

      const json = yield* readBoundedJson(response, "Image")

      const data = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : []
      const images: Array<ImageGenOutputImage> = []
      for (const item of data) {
        if (images.length >= MAX_IMAGES_PER_RESPONSE) break
        const revised = typeof item.revised_prompt === "string" ? item.revised_prompt : undefined
        if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
          const bytes = Buffer.from(item.b64_json, "base64")
          images.push(yield* inspectBytes(bytes, revised))
        } else if (typeof item.url === "string" && item.url.length > 0) {
          images.push(yield* fetchRemoteImage(item.url, fetchFn, safeDownloader, signal, scrub, revised))
        }
      }
      if (images.length === 0) {
        return yield* new ImageGenError({
          reason: "parse",
          status: response.status,
          message: "Image endpoint returned no image data."
        })
      }
      const usage = json.usage && typeof json.usage === "object" ? (json.usage as Record<string, unknown>) : null
      const charge =
        usage?.charge && typeof usage.charge === "object" ? (usage.charge as Record<string, unknown>) : null
      const costUsd =
        typeof charge?.cost === "number" ? charge.cost : typeof usage?.cost === "number" ? usage.cost : null
      return { images, ...(costUsd !== null ? { costUsd } : {}), responseModel: request.modelKey }
    })
}

/**
 * OpenRouter unified Image Generation API:
 *   1) Primary: `POST /images` (`{ model, prompt, n, response_format, aspect_ratio, seed, background, output_format, input_references }`)
 *      returning `{ data: [{ b64_json?, url?, media_type? }], usage: { cost? } }`.
 *   2) Automatic fallback on 404/405/501: `POST /chat/completions` with `modalities: ["image", "text"]`
 *      and `image_config: { aspect_ratio }` for multimodal chat-only models or older proxies.
 */
export const openRouterImageAdapter: ImageGeneratorAdapter = {
  id: "openrouter",
  generate: ({ baseUrl, apiKey, headers, fetch: fetchFn, fetchRemoteImage: safeDownloader, scrub, request, signal }) =>
    Effect.gen(function* () {
      const refs = request.references ?? []
      const refParts: Array<Record<string, unknown>> = refs.map((ref) => ({
        type: "image_url",
        image_url: { url: `data:${ref.mime};base64,${Buffer.from(ref.bytes).toString("base64")}` }
      }))
      const prompt = request.negativePrompt?.trim()
        ? `${request.prompt}\n\nAvoid: ${request.negativePrompt.trim()}`
        : request.prompt
      const reqHeaders: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...headers
      }

      // 1) Primary: OpenRouter dedicated Image API (`POST /images`)
      const imagesUrl = joinUrl(baseUrl, "images")
      const buildImagesBody = (includeOptional: boolean): Record<string, unknown> => ({
        model: request.modelKey,
        prompt,
        n: 1,
        response_format: "b64_json",
        ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
        ...(includeOptional && request.seed !== undefined ? { seed: request.seed } : {}),
        ...(includeOptional && request.transparent === true ? { background: "transparent", output_format: "png" } : {}),
        ...(refParts.length > 0 ? { input_references: refParts } : {})
      })

      const sendImages = (includeOptional: boolean) =>
        Effect.tryPromise({
          try: () =>
            fetchFn(imagesUrl, {
              method: "POST",
              headers: reqHeaders,
              body: JSON.stringify(buildImagesBody(includeOptional)),
              signal
            }),
          catch: (error) => classifyNetworkError(error, scrub)
        })

      let imagesResponse = yield* sendImages(true)
      const hasOptionalParams = request.seed !== undefined || request.transparent === true
      if (imagesResponse.status === 400 && hasOptionalParams) {
        const errText = yield* Effect.promise(() => imagesResponse.text().catch(() => ""))
        if (/seed|background|output_format|unsupported|unknown/i.test(errText)) {
          imagesResponse = yield* sendImages(false)
        } else {
          return yield* new ImageGenError({
            reason: "bad_request",
            status: 400,
            message: `400 ${imagesResponse.statusText}${errText ? `: ${scrub(errText).slice(0, 400)}` : ""}`
          })
        }
      }

      if (imagesResponse.ok) {
        const json = yield* readBoundedJson(imagesResponse, "OpenRouter")
        const data = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : []
        const images: Array<ImageGenOutputImage> = []
        for (const item of data) {
          if (images.length >= MAX_IMAGES_PER_RESPONSE) break
          const revised = typeof item.revised_prompt === "string" ? item.revised_prompt : undefined
          if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
            const bytes = Buffer.from(item.b64_json, "base64")
            images.push(yield* inspectBytes(bytes, revised))
          } else if (typeof item.url === "string" && item.url.length > 0) {
            images.push(yield* fetchRemoteImage(item.url, fetchFn, safeDownloader, signal, scrub, revised))
          }
        }
        if (images.length === 0) {
          return yield* new ImageGenError({
            reason: "parse",
            status: imagesResponse.status,
            message: "OpenRouter returned no images in its response."
          })
        }
        const usage = json.usage && typeof json.usage === "object" ? (json.usage as Record<string, unknown>) : null
        const costUsd = typeof usage?.cost === "number" ? usage.cost : null
        const responseModel = typeof json.model === "string" ? json.model : request.modelKey
        const upstream = typeof json.provider === "string" ? json.provider : null
        return { images, ...(costUsd !== null ? { costUsd } : {}), responseModel, upstream }
      }

      // Only fall back to `/chat/completions` if `/images` is not supported (404/405/501).
      if (imagesResponse.status !== 404 && imagesResponse.status !== 405 && imagesResponse.status !== 501) {
        return yield* failHttp(imagesResponse, scrub)
      }
      yield* Effect.promise(() => imagesResponse.body?.cancel().catch(() => {}) ?? Promise.resolve())

      // 2) Fallback: OpenRouter multimodal `/chat/completions` (`modalities: ["image", "text"]`)
      const chatUrl = joinUrl(baseUrl, "chat/completions")
      const contentParts: Array<Record<string, unknown>> = [...refParts, { type: "text", text: prompt }]
      const chatBody: Record<string, unknown> = {
        model: request.modelKey,
        modalities: ["image", "text"],
        messages: [{ role: "user", content: refs.length > 0 ? contentParts : prompt }],
        ...(request.aspectRatio ? { image_config: { aspect_ratio: request.aspectRatio } } : {})
      }

      const response = yield* Effect.tryPromise({
        try: () =>
          fetchFn(chatUrl, {
            method: "POST",
            headers: reqHeaders,
            body: JSON.stringify(chatBody),
            signal
          }),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      if (!response.ok) return yield* failHttp(response, scrub)

      const json = yield* readBoundedJson(response, "OpenRouter")

      const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : []
      const message = choices[0]?.message as Record<string, unknown> | undefined
      const urls: Array<string> = []
      if (Array.isArray(message?.images)) {
        for (const img of message.images as Array<Record<string, unknown>>) {
          if (urls.length >= MAX_IMAGES_PER_RESPONSE) break
          const imgUrl = (img?.image_url as { url?: unknown } | undefined)?.url ?? img?.url
          if (typeof imgUrl === "string" && imgUrl.length > 0) urls.push(imgUrl)
        }
      }
      if (Array.isArray(message?.content)) {
        for (const part of message.content as Array<Record<string, unknown>>) {
          if (urls.length >= MAX_IMAGES_PER_RESPONSE) break
          if (part?.type === "image_url") {
            const imgUrl = (part.image_url as { url?: unknown } | undefined)?.url
            if (typeof imgUrl === "string" && imgUrl.length > 0) urls.push(imgUrl)
          }
        }
      }
      const images: Array<ImageGenOutputImage> = []
      for (const u of urls) {
        images.push(yield* fetchRemoteImage(u, fetchFn, safeDownloader, signal, scrub))
      }
      if (images.length === 0) {
        return yield* new ImageGenError({
          reason: "parse",
          status: response.status,
          message: "OpenRouter returned no images in its response."
        })
      }
      const usage = json.usage && typeof json.usage === "object" ? (json.usage as Record<string, unknown>) : null
      const costUsd = typeof usage?.cost === "number" ? usage.cost : null
      const responseModel = typeof json.model === "string" ? json.model : request.modelKey
      const upstream = typeof json.provider === "string" ? json.provider : null
      return { images, ...(costUsd !== null ? { costUsd } : {}), responseModel, upstream }
    })
}

const googleModelSlug = (modelKey: string) => modelKey.replace(/^(?:models\/|google\/)/i, "")

/**
 * Google Gemini multimodal image generation (`POST /models/<key>:generateContent` with `responseModalities: ["IMAGE", "TEXT"]`).
 */
export const googleGeminiImageAdapter: ImageGeneratorAdapter = {
  id: "google-gemini",
  generate: ({ baseUrl, apiKey, headers, fetch: fetchFn, scrub, request, signal }) =>
    Effect.gen(function* () {
      const modelPath = `models/${encodeURIComponent(googleModelSlug(request.modelKey))}:generateContent`
      const url = joinUrl(baseUrl, modelPath)
      const parts: Array<Record<string, unknown>> = (request.references ?? []).map((ref) => ({
        inlineData: { mimeType: ref.mime, data: Buffer.from(ref.bytes).toString("base64") }
      }))
      const prompt = request.negativePrompt?.trim()
        ? `${request.prompt}\n\nAvoid: ${request.negativePrompt.trim()}`
        : request.prompt
      parts.push({ text: prompt })

      const body: Record<string, unknown> = {
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["IMAGE", "TEXT"],
          ...(request.aspectRatio ? { imageConfig: { aspectRatio: request.aspectRatio } } : {})
        }
      }

      const response = yield* Effect.tryPromise({
        try: () =>
          fetchFn(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
              ...headers
            },
            body: JSON.stringify(body),
            signal
          }),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      if (!response.ok) return yield* failHttp(response, scrub)

      const json = yield* readBoundedJson(response, "Gemini image")

      const candidates = Array.isArray(json.candidates) ? (json.candidates as Array<Record<string, unknown>>) : []
      const images: Array<ImageGenOutputImage> = []
      for (const candidate of candidates) {
        if (images.length >= MAX_IMAGES_PER_RESPONSE) break
        const content = candidate.content as { parts?: ReadonlyArray<Record<string, unknown>> } | undefined
        for (const part of content?.parts ?? []) {
          if (images.length >= MAX_IMAGES_PER_RESPONSE) break
          const inline = (part.inlineData ?? part.inline_data) as
            { data?: unknown; mimeType?: unknown; mime_type?: unknown } | undefined
          if (inline && typeof inline.data === "string" && inline.data.length > 0) {
            images.push(yield* inspectBytes(Buffer.from(inline.data, "base64")))
          }
        }
      }
      if (images.length === 0) {
        return yield* new ImageGenError({
          reason: "parse",
          status: response.status,
          message: "Gemini returned no image parts."
        })
      }
      return { images, responseModel: request.modelKey }
    })
}

/**
 * Google Imagen `:predict` endpoint (`POST /models/<key>:predict`).
 */
export const googleImagenAdapter: ImageGeneratorAdapter = {
  id: "google-imagen",
  generate: ({ baseUrl, apiKey, headers, fetch: fetchFn, scrub, request, signal }) =>
    Effect.gen(function* () {
      const modelPath = `models/${encodeURIComponent(googleModelSlug(request.modelKey))}:predict`
      const url = joinUrl(baseUrl, modelPath)
      const body = {
        instances: [{ prompt: request.prompt }],
        parameters: {
          sampleCount: 1,
          ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {})
        }
      }

      const response = yield* Effect.tryPromise({
        try: () =>
          fetchFn(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
              ...headers
            },
            body: JSON.stringify(body),
            signal
          }),
        catch: (error) => classifyNetworkError(error, scrub)
      })
      if (!response.ok) return yield* failHttp(response, scrub)

      const json = yield* readBoundedJson(response, "Imagen")

      const predictions = Array.isArray(json.predictions) ? (json.predictions as Array<Record<string, unknown>>) : []
      const images: Array<ImageGenOutputImage> = []
      for (const pred of predictions) {
        if (images.length >= MAX_IMAGES_PER_RESPONSE) break
        if (typeof pred.bytesBase64Encoded === "string" && pred.bytesBase64Encoded.length > 0) {
          images.push(yield* inspectBytes(Buffer.from(pred.bytesBase64Encoded, "base64")))
        }
      }
      if (images.length === 0) {
        return yield* new ImageGenError({
          reason: "parse",
          status: response.status,
          message: "Imagen returned no predictions."
        })
      }
      return { images, responseModel: request.modelKey }
    })
}

export const builtinImageAdapters: ReadonlyArray<ImageGeneratorAdapter> = [
  novelAiAdapter,
  falAdapter,
  openAiImagesAdapter,
  openRouterImageAdapter,
  googleGeminiImageAdapter,
  googleImagenAdapter
]

// --- Dedicated Image-Only Provider Kinds ---------------------------------------------

const notChat = (): never => {
  throw new Error("This connection generates images only; choose another connection for replies.")
}

const refusedImageOnlyStreams: ProviderStreams = { stream: notChat, streamSimple: notChat }

export const NOVELAI_CATALOG: ReadonlyArray<ListedModel> = [
  {
    key: "nai-diffusion-5-full",
    upstream: { name: "NovelAI Diffusion V5 Full", imageGen: true, imageOnly: true, imageWire: "novelai" }
  },
  {
    key: "nai-diffusion-5-full-medium",
    upstream: { name: "NovelAI Diffusion V5 Full (Medium)", imageGen: true, imageOnly: true, imageWire: "novelai" }
  },
  {
    key: "nai-diffusion-5-curated",
    upstream: { name: "NovelAI Diffusion V5 Curated", imageGen: true, imageOnly: true, imageWire: "novelai" }
  },
  {
    key: "nai-diffusion-4-5-full",
    upstream: { name: "NovelAI Diffusion V4.5 Full", imageGen: true, imageOnly: true, imageWire: "novelai" }
  },
  {
    key: "nai-diffusion-4-5-curated",
    upstream: { name: "NovelAI Diffusion V4.5 Curated", imageGen: true, imageOnly: true, imageWire: "novelai" }
  }
]

export const FAL_CATALOG: ReadonlyArray<ListedModel> = [
  {
    key: "fal-ai/flux-pro/kontext",
    upstream: { name: "FLUX.1 Kontext [pro]", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/flux-pro/kontext/max",
    upstream: { name: "FLUX.1 Kontext [max]", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/flux-pro/v1.1",
    upstream: { name: "FLUX 1.1 [pro]", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/flux/dev",
    upstream: { name: "FLUX.1 [dev]", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/bytedance/seedream/v3/text-to-image",
    upstream: { name: "Seedream v3", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/recraft/v3/text-to-image",
    upstream: { name: "Recraft V3", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/nano-banana",
    upstream: { name: "Nano Banana", imageGen: true, imageOnly: true, imageWire: "fal" }
  },
  {
    key: "fal-ai/nano-banana/edit",
    upstream: { name: "Nano Banana Edit", imageGen: true, imageOnly: true, imageWire: "fal" }
  }
]

export const novelaiKind: ProviderKindEntry = {
  id: "novelai",
  label: "NovelAI (Images)",
  piProvider: "novelai",
  api: "novelai-image",
  streams: refusedImageOnlyStreams,
  acceptsFetch: true,
  defaultBaseUrl: "https://image.novelai.net",
  keyOptional: false,
  imageOnly: true,
  imageCapable: true,
  listsCatalog: true,
  listModels: () => Effect.succeed([...NOVELAI_CATALOG])
}

export const falKind: ProviderKindEntry = {
  id: "fal",
  label: "fal.ai (Images)",
  piProvider: "fal",
  api: "fal-image",
  streams: refusedImageOnlyStreams,
  acceptsFetch: true,
  defaultBaseUrl: "https://fal.run",
  keyOptional: false,
  imageOnly: true,
  imageCapable: true,
  listsCatalog: true,
  listModels: () => Effect.succeed([...FAL_CATALOG])
}
