// 100% lossless content-addressed chunk deduplication + zstd compression for `rollout_payloads`.
//
// Binary envelope v1 (`context_snapshot_blob`, `sent_context_blob`):
//   [0..1]   magic "DR" (0x44, 0x52)
//   [2]      version (1)
//   [3]      flags (0)
//   [4..7]   chunkCount (uint32le)
//   [8..8+chunkCount*32-1]   raw 32-byte SHA-256 chunk hashes in index order
//   [8+chunkCount*32..]      zstd-compressed UTF-8 JSON skeleton referencing chunks via `{"$dc": index}`
//
// Any input JSON object that already has its own `"$dc"` key is losslessly escaped as
// `{"$dc": null, "$v": <recursively-encoded object>}`, making the transform a bijection on all JSON.
import { createHash } from "node:crypto"
import { accessSync, constants as fsConstants, statSync, statfsSync } from "node:fs"
import { freemem, tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib"
import type { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

const MAGIC_0 = 0x44 // 'D'
const MAGIC_1 = 0x52 // 'R'
const FORMAT_VERSION = 1
const HEADER_FIXED_BYTES = 8
const HASH_BYTES = 32
const CHUNK_MIN_BYTES = 128
const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } } as const
const SQL_IN_BATCH = 400
const MIN_FULL_VACUUM_FREELIST_BYTES = 32 * 1024 * 1024
const MIN_FULL_VACUUM_FREELIST_RATIO = 0.15
const MAX_MEM_VACUUM_LIVE_BYTES = 512 * 1024 * 1024
const VACUUM_DISK_BUFFER_BYTES = 64 * 1024 * 1024
const INCREMENTAL_VACUUM_PAGES = 4096

export interface RawChunkEntry {
  readonly hash: Uint8Array
  readonly hex: string
  readonly text: string
}

export interface EncodedPayload {
  readonly blob: Uint8Array
  readonly chunks: ReadonlyArray<RawChunkEntry>
  readonly parsed: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const toHex = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")

const setOwn = (target: Record<string, unknown>, key: string, value: unknown) => {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  } else {
    target[key] = value
  }
}

const copyBytes = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out
}

const compressUtf8 = (text: string): Uint8Array => copyBytes(zstdCompressSync(Buffer.from(text, "utf8"), ZSTD_OPTIONS))

const decompressUtf8 = (data: Uint8Array): string =>
  zstdDecompressSync(Buffer.from(data.buffer, data.byteOffset, data.byteLength)).toString("utf8")

/** Encodes a parsed JSON value into a v1 binary envelope + referenced raw chunks. */
export const encodePayloadValue = (parsed: unknown): EncodedPayload => {
  const chunkEntries: Array<RawChunkEntry> = []
  const chunkIndexByHex = new Map<string, number>()

  const walk = (raw: unknown): unknown => {
    const value =
      raw !== null && typeof raw === "object" && typeof (raw as { toJSON?: unknown }).toJSON === "function"
        ? (raw as { toJSON: () => unknown }).toJSON()
        : raw
    if (typeof value === "string") {
      // Only chunk well-formed UTF-16 strings: lone surrogates would collapse to U+FFFD under UTF-8,
      // causing silent corruption and hash collisions; keeping ill-formed strings inline preserves them via JSON escapes.
      if (value.length >= 32 && value.isWellFormed() && Buffer.byteLength(value, "utf8") >= CHUNK_MIN_BYTES) {
        const digest = createHash("sha256").update(value, "utf8").digest()
        const hex = digest.toString("hex")
        let idx = chunkIndexByHex.get(hex)
        if (idx === undefined) {
          idx = chunkEntries.length
          chunkIndexByHex.set(hex, idx)
          chunkEntries.push({ hash: copyBytes(digest), hex, text: value })
        }
        return { $dc: idx }
      }
      return value
    }
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length)
      for (let i = 0; i < value.length; i++) out[i] = walk(value[i])
      return out
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {}
      let hasSentinelKey = false
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (item === undefined) continue
        if (key === "$dc") hasSentinelKey = true
        setOwn(out, key, walk(item))
      }
      return hasSentinelKey ? { $dc: null, $v: out } : out
    }
    return value
  }

  const skeleton = walk(parsed)
  const compressedSkeleton = zstdCompressSync(Buffer.from(JSON.stringify(skeleton), "utf8"), ZSTD_OPTIONS)
  const headerSize = HEADER_FIXED_BYTES + chunkEntries.length * HASH_BYTES
  const blob = new Uint8Array(headerSize + compressedSkeleton.byteLength)
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  blob[0] = MAGIC_0
  blob[1] = MAGIC_1
  blob[2] = FORMAT_VERSION
  blob[3] = 0
  view.setUint32(4, chunkEntries.length, true)
  for (let i = 0; i < chunkEntries.length; i++) {
    blob.set(chunkEntries[i]!.hash, HEADER_FIXED_BYTES + i * HASH_BYTES)
  }
  blob.set(compressedSkeleton, headerSize)
  return { blob, chunks: chunkEntries, parsed }
}

/** Encodes a JSON string into a v1 binary envelope + referenced raw chunks. */
export const encodePayloadJson = (jsonText: string): EncodedPayload => encodePayloadValue(JSON.parse(jsonText))

const parseHeader = (blob: Uint8Array) => {
  if (blob.byteLength < HEADER_FIXED_BYTES || blob[0] !== MAGIC_0 || blob[1] !== MAGIC_1) {
    throw new Error("Invalid rollout payload envelope magic")
  }
  const version = blob[2]!
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported rollout payload envelope version ${version}`)
  }
  if (blob[3] !== 0) {
    throw new Error(`Unsupported rollout payload envelope flags ${blob[3]}`)
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const chunkCount = view.getUint32(4, true)
  const payloadOffset = HEADER_FIXED_BYTES + chunkCount * HASH_BYTES
  if (payloadOffset >= blob.byteLength) {
    throw new Error(`Truncated rollout payload envelope (${chunkCount} chunks)`)
  }
  return { chunkCount, payloadOffset }
}

/** Extracts raw 32-byte SHA-256 chunk hashes from an envelope header without decompressing. */
export const extractBlobChunkHashes = (blob: Uint8Array): ReadonlyArray<Uint8Array> => {
  const { chunkCount } = parseHeader(blob)
  const hashes = new Array<Uint8Array>(chunkCount)
  for (let i = 0; i < chunkCount; i++) {
    const start = HEADER_FIXED_BYTES + i * HASH_BYTES
    hashes[i] = copyBytes(blob.subarray(start, start + HASH_BYTES))
  }
  return hashes
}

/** Decodes an envelope back to the exact original parsed JSON value given decompressed chunks by hex hash. */
export const decodePayloadBlobValue = (blob: Uint8Array, chunksByHex: ReadonlyMap<string, string>): unknown => {
  const { chunkCount, payloadOffset } = parseHeader(blob)
  const chunksByIndex = new Array<string>(chunkCount)
  for (let i = 0; i < chunkCount; i++) {
    const start = HEADER_FIXED_BYTES + i * HASH_BYTES
    const hex = toHex(blob.subarray(start, start + HASH_BYTES))
    const text = chunksByHex.get(hex)
    if (text === undefined) throw new Error(`Missing rollout payload chunk ${hex}`)
    chunksByIndex[i] = text
  }
  const skeletonJson = decompressUtf8(blob.subarray(payloadOffset))
  const skeleton: unknown = JSON.parse(skeletonJson)

  const restore = (node: unknown): unknown => {
    if (node === null || typeof node !== "object") return node
    if (Array.isArray(node)) {
      const out = new Array<unknown>(node.length)
      for (let i = 0; i < node.length; i++) out[i] = restore(node[i])
      return out
    }
    const obj = node as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(obj, "$dc")) {
      if (typeof obj.$dc === "number") {
        const text = chunksByIndex[obj.$dc]
        if (text === undefined) throw new Error(`Missing rollout payload chunk index ${obj.$dc}`)
        return text
      }
      if (obj.$dc === null && isRecord(obj.$v)) {
        const restored: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(obj.$v)) setOwn(restored, k, restore(v))
        return restored
      }
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) setOwn(out, k, restore(v))
    return out
  }

  return restore(skeleton)
}

/** Decodes an envelope back to the exact original JSON string. */
const decodePayloadBlobJson = (blob: Uint8Array, chunksByHex: ReadonlyMap<string, string>): string =>
  JSON.stringify(decodePayloadBlobValue(blob, chunksByHex))

/**
 * Extracts only the tiny metadata fields queried directly in SQL from `context_snapshot_json`,
 * preserving exact JSON paths so SQL queries can read `coalesce(snapshot_meta_json, context_snapshot_json)`.
 */
export const extractSnapshotMeta = (parsed: unknown): string => {
  if (!isRecord(parsed)) return "{}"
  const meta: Record<string, unknown> = {}

  if (isRecord(parsed.agent)) {
    const agent: Record<string, unknown> = {}
    if (parsed.agent.tools !== undefined) agent.tools = parsed.agent.tools
    if (parsed.agent.contract !== undefined) agent.contract = parsed.agent.contract
    if (parsed.agent.turnCap !== undefined) agent.turnCap = parsed.agent.turnCap
    if (isRecord(parsed.agent.javaScript)) {
      // Its settings alone. What it froze of its offer and catalog is read from the snapshot.
      const { mode, source, apiVersion, withheld } = parsed.agent.javaScript
      agent.javaScript = { mode, source, apiVersion, withheld }
    }
    if (Object.keys(agent).length > 0) meta.agent = agent
  }

  if (isRecord(parsed.continuity) && parsed.continuity.historical !== undefined) {
    meta.continuity = { historical: parsed.continuity.historical }
  }

  if (isRecord(parsed.subagent)) {
    const subagent: Record<string, unknown> = {}
    if (parsed.subagent.detached === true) subagent.detached = true
    if (parsed.subagent.versionId !== undefined) subagent.versionId = parsed.subagent.versionId
    if (isRecord(parsed.subagent.workspace) && parsed.subagent.workspace.copy !== undefined) {
      subagent.workspace = { copy: parsed.subagent.workspace.copy }
    }
    if (Object.keys(subagent).length > 0) meta.subagent = subagent
  }

  if (parsed.sidecar !== undefined) meta.sidecar = parsed.sidecar
  if (parsed.workshop !== undefined) meta.workshop = parsed.workshop
  if (parsed.storyAt !== undefined) meta.storyAt = parsed.storyAt

  if (isRecord(parsed.historyStart) && parsed.historyStart.state !== undefined) {
    meta.historyStart = { state: parsed.historyStart.state }
  }

  if (parsed.turnEvents !== undefined) meta.turnEvents = parsed.turnEvents
  if (parsed.agentLore !== undefined) meta.agentLore = parsed.agentLore

  if (
    isRecord(parsed.agentAssembly) &&
    (parsed.agentAssembly.workshop !== undefined || parsed.agentAssembly.stageContinuity !== undefined)
  ) {
    const { workshop, stageContinuity, stageKind, stageId } = parsed.agentAssembly
    meta.agentAssembly = { workshop, stageContinuity, stageKind, stageId }
  }

  if (isRecord(parsed.summaryJob)) {
    const { stageInputs, stagePrior, noteInputs } = parsed.summaryJob
    if (stageInputs !== undefined || noteInputs !== undefined) meta.summaryJob = { stageInputs, stagePrior, noteInputs }
  }
  if (isRecord(parsed.inputs)) {
    const inputs: Record<string, unknown> = {}
    if (parsed.inputs.model !== undefined) inputs.model = parsed.inputs.model
    if (parsed.inputs.viewer !== undefined) inputs.viewer = parsed.inputs.viewer
    if (Object.keys(inputs).length > 0) meta.inputs = inputs
  }

  if (isRecord(parsed.request) && parsed.request.names !== undefined) {
    meta.request = { names: parsed.request.names }
  }

  return JSON.stringify(meta)
}

/**
 * Extracts only the tiny metadata fields queried directly in SQL from `sent_context_json`,
 * preserving exact JSON paths (`$.phases` keys, `$.historyCheckpointSent`, each stage's own checkpoint).
 */
export const extractSentMeta = (parsed: unknown): string => {
  if (!isRecord(parsed)) return "{}"
  const meta: Record<string, unknown> = {}
  if (isRecord(parsed.phases)) {
    const phases: Record<string, number> = {}
    for (const key of Object.keys(parsed.phases)) setOwn(phases, key, 1)
    meta.phases = phases
  }
  if (isRecord(parsed.stages)) {
    const stages: Record<string, Record<string, unknown>> = {}
    for (const [id, raw] of Object.entries(parsed.stages)) {
      if (!isRecord(raw)) continue
      const entry: Record<string, unknown> = {}
      if (typeof raw.stageId === "string") entry.stageId = raw.stageId
      if (typeof raw.stageName === "string") entry.stageName = raw.stageName
      if (typeof raw.stageKind === "string") entry.stageKind = raw.stageKind
      if (typeof raw.phase === "string") entry.phase = raw.phase
      if (Array.isArray(raw.after)) entry.after = raw.after
      if (raw.historyCheckpointSent !== undefined) entry.historyCheckpointSent = raw.historyCheckpointSent
      setOwn(stages, id, entry)
    }
    if (Object.keys(stages).length > 0) meta.stages = stages
  }
  if (Array.isArray(parsed.stageOrder)) {
    meta.stageOrder = parsed.stageOrder
  }
  if (isRecord(parsed.stageStepCounts)) {
    meta.stageStepCounts = parsed.stageStepCounts
  }
  if (parsed.historyCheckpointSent !== undefined) {
    meta.historyCheckpointSent = parsed.historyCheckpointSent
  }
  if (Object.keys(parsed).length > 0 && !wasSent(parsed)) meta.unsent = true
  return JSON.stringify(meta)
}

/** Whether a sent context holds a request, rather than only what was saved for a turn before its first one. */
const wasSent = (sent: object) => "messages" in sent || "stages" in sent || "phases" in sent

/** A sent context as its readers take it: null until a request was recorded in it. */
export const sentWire = <T extends object>(sent: T | null | undefined): T | null =>
  sent && wasSent(sent) ? sent : null

/**
 * Counts counted rollout steps (tool calls + refusal branches) per stage ID from a persisted
 * transcript JSON string containing `rpStage` or `rpSplitPhase` markers. Returns null when the
 * transcript has no stage markers.
 */
export const countTranscriptStageSteps = (transcriptJson: string | null | undefined): Record<string, number> | null => {
  if (!transcriptJson || (!transcriptJson.includes('"rpStage"') && !transcriptJson.includes('"rpSplitPhase"'))) {
    return null
  }
  try {
    const entries = JSON.parse(transcriptJson) as ReadonlyArray<Record<string, unknown>>
    if (!Array.isArray(entries)) return null
    const counts: Record<string, number> = {}
    let currentStageId: string | null = null
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue
      if (entry.role === "rpStage" && typeof entry.stageId === "string") {
        const stageId = entry.stageId
        currentStageId = stageId
        if (counts[stageId] === undefined) counts[stageId] = 0
        continue
      }
      if (entry.role === "rpSplitPhase" && typeof entry.phase === "string") {
        const phase = entry.phase
        currentStageId = phase
        if (counts[phase] === undefined) counts[phase] = 0
        continue
      }
      if (currentStageId === null) continue
      if (entry.role === "assistant" && Array.isArray(entry.content)) {
        let n = 0
        for (const part of entry.content) {
          if (
            isRecord(part) &&
            part.type === "toolCall" &&
            part.name !== "send_message" &&
            part.name !== "no_reply" &&
            part.name !== "finish_post"
          ) {
            n++
          }
        }
        counts[currentStageId] = (counts[currentStageId] ?? 0) + n
      } else if (entry.role === "rpRefusalBranch") {
        counts[currentStageId] = (counts[currentStageId] ?? 0) + 1
      }
    }
    return Object.keys(counts).length > 0 ? counts : null
  } catch {
    return null
  }
}

/** SQL snippet checking whether a rollout payload has a stored context snapshot (compressed or legacy). */
export const sqlHasSnapshot = (alias = "p") =>
  `(${alias}.context_snapshot_blob IS NOT NULL OR ${alias}.context_snapshot_json IS NOT NULL)`

/** SQL snippet checking whether a rollout payload has a stored sent context (compressed or legacy). */
export const sqlHasSent = (alias = "p") =>
  `(${alias}.sent_context_blob IS NOT NULL OR ${alias}.sent_context_json IS NOT NULL)`

/** SQL snippet selecting snapshot metadata (compact `snapshot_meta_json`, falling back to legacy JSON). */
export const sqlSnapshotMeta = (alias = "p") => `coalesce(${alias}.snapshot_meta_json, ${alias}.context_snapshot_json)`

/** SQL snippet selecting sent-context metadata (compact `sent_meta_json`, falling back to legacy JSON). */
export const sqlSentMeta = (alias = "p") => `coalesce(${alias}.sent_meta_json, ${alias}.sent_context_json)`

/**
 * Synchronous helper for bare `node:sqlite` callers (tests and offline inspection) to decode
 * a compressed blob or fall back to legacy JSON.
 */
export const decodePayloadFromDbSync = (
  db: DatabaseSync,
  jsonCol: string | null | undefined,
  blobCol: Uint8Array | null | undefined
): string | null => {
  if (blobCol === null || blobCol === undefined) return jsonCol ?? null
  const hashes = extractBlobChunkHashes(blobCol)
  const chunksByHex = new Map<string, string>()
  for (let offset = 0; offset < hashes.length; offset += SQL_IN_BATCH) {
    const batch = hashes.slice(offset, offset + SQL_IN_BATCH)
    const placeholders = batch.map(() => "?").join(",")
    const rows = db
      .prepare(`SELECT hash, data FROM rollout_chunks WHERE hash IN (${placeholders})`)
      .all(...batch) as Array<{ hash: Uint8Array; data: Uint8Array }>
    for (const row of rows) {
      chunksByHex.set(toHex(row.hash), decompressUtf8(row.data))
    }
  }
  return decodePayloadBlobJson(blobCol, chunksByHex)
}

/** Inserts any missing chunks into `rollout_chunks`, compressing only newly seen strings. */
const persistNewChunks = (
  sql: SqlClient.SqlClient,
  entries: ReadonlyArray<RawChunkEntry>,
  knownHexCache?: Set<string>
) =>
  Effect.gen(function* () {
    if (entries.length === 0) return 0
    const candidates: Array<RawChunkEntry> = []
    const seenInCall = new Set<string>()
    for (const entry of entries) {
      if (knownHexCache?.has(entry.hex) || seenInCall.has(entry.hex)) continue
      seenInCall.add(entry.hex)
      candidates.push(entry)
    }
    if (candidates.length === 0) return 0

    const existing = new Set<string>()
    for (let offset = 0; offset < candidates.length; offset += SQL_IN_BATCH) {
      const batch = candidates.slice(offset, offset + SQL_IN_BATCH)
      const rows = yield* sql<{ readonly hash: Uint8Array }>`
        SELECT hash FROM rollout_chunks WHERE hash IN ${sql.in(batch.map((c) => c.hash))}`
      for (const row of rows) {
        const hex = toHex(row.hash)
        existing.add(hex)
        knownHexCache?.add(hex)
      }
    }

    let added = 0
    for (const entry of candidates) {
      if (existing.has(entry.hex)) continue
      const compressed = compressUtf8(entry.text)
      yield* sql`INSERT OR IGNORE INTO rollout_chunks (hash, data) VALUES (${entry.hash}, ${compressed})`
      knownHexCache?.add(entry.hex)
      added++
    }
    return added
  })

/** Loads decompressed chunks for a set of compressed blobs in batched SQL queries. */
const loadChunksForBlobs = (sql: SqlClient.SqlClient, blobs: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function* () {
    const uniqueByHex = new Map<string, Uint8Array>()
    for (const blob of blobs) {
      for (const hash of extractBlobChunkHashes(blob)) {
        const hex = toHex(hash)
        if (!uniqueByHex.has(hex)) uniqueByHex.set(hex, hash)
      }
    }
    const chunksByHex = new Map<string, string>()
    if (uniqueByHex.size === 0) return chunksByHex
    const allHashes = [...uniqueByHex.values()]
    for (let offset = 0; offset < allHashes.length; offset += SQL_IN_BATCH) {
      const batch = allHashes.slice(offset, offset + SQL_IN_BATCH)
      const rows = yield* sql<{ readonly hash: Uint8Array; readonly data: Uint8Array }>`
        SELECT hash, data FROM rollout_chunks WHERE hash IN ${sql.in(batch)}`
      for (const row of rows) {
        chunksByHex.set(toHex(row.hash), decompressUtf8(row.data))
      }
    }
    return chunksByHex
  })

/** Hydrates a single rollout payload field (compressed blob or legacy JSON) back to its parsed value. */
export const hydratePayloadValue = <T = unknown>(
  sql: SqlClient.SqlClient,
  jsonCol: string | null | undefined,
  blobCol: Uint8Array | null | undefined
): Effect.Effect<T | null, import("effect/sql").SqlError.SqlError> =>
  Effect.gen(function* () {
    if (blobCol !== null && blobCol !== undefined) {
      const chunks = yield* loadChunksForBlobs(sql, [blobCol])
      return decodePayloadBlobValue(blobCol, chunks) as T
    }
    return jsonCol ? (JSON.parse(jsonCol) as T) : null
  })

/** Hydrates a single rollout payload field (compressed blob or legacy JSON) back to its JSON string. */
export const hydratePayloadJson = (
  sql: SqlClient.SqlClient,
  jsonCol: string | null | undefined,
  blobCol: Uint8Array | null | undefined
): Effect.Effect<string | null, import("effect/sql").SqlError.SqlError> =>
  Effect.gen(function* () {
    if (blobCol !== null && blobCol !== undefined) {
      const chunks = yield* loadChunksForBlobs(sql, [blobCol])
      return decodePayloadBlobJson(blobCol, chunks)
    }
    return jsonCol ?? null
  })

/** Hydrates multiple payload fields in one batched chunk query. */
export const hydratePayloadPairs = (
  sql: SqlClient.SqlClient,
  items: ReadonlyArray<{ readonly json: string | null | undefined; readonly blob: Uint8Array | null | undefined }>
) =>
  Effect.gen(function* () {
    const blobs: Array<Uint8Array> = []
    for (const item of items) {
      if (item.blob !== null && item.blob !== undefined) blobs.push(item.blob)
    }
    const chunks = blobs.length > 0 ? yield* loadChunksForBlobs(sql, blobs) : new Map<string, string>()
    return items.map((item) =>
      item.blob !== null && item.blob !== undefined ? decodePayloadBlobJson(item.blob, chunks) : (item.json ?? null)
    )
  })

/** Inserts a new `rollout_payloads` row using deduplicated compressed blobs + compact SQL metadata. */
export const insertRolloutPayload = (
  sql: SqlClient.SqlClient,
  input: {
    readonly rolloutId: string
    readonly snapshot?: string | null
    readonly sentContext?: string | null
    readonly transcript?: string | null
  }
) =>
  Effect.gen(function* () {
    const encodedSnapshot =
      input.snapshot !== undefined && input.snapshot !== null ? encodePayloadJson(input.snapshot) : null
    const encodedSent =
      input.sentContext !== undefined && input.sentContext !== null ? encodePayloadJson(input.sentContext) : null
    const chunks: Array<RawChunkEntry> = []
    if (encodedSnapshot) chunks.push(...encodedSnapshot.chunks)
    if (encodedSent) chunks.push(...encodedSent.chunks)
    if (chunks.length > 0) yield* persistNewChunks(sql, chunks)

    yield* sql`INSERT INTO rollout_payloads (
        rollout_id, context_snapshot_json, context_snapshot_blob, snapshot_meta_json,
        transcript_json, sent_context_json, sent_context_blob, sent_meta_json
      ) VALUES (
        ${input.rolloutId},
        NULL,
        ${encodedSnapshot?.blob ?? null},
        ${encodedSnapshot ? extractSnapshotMeta(encodedSnapshot.parsed) : null},
        ${input.transcript ?? null},
        NULL,
        ${encodedSent?.blob ?? null},
        ${encodedSent ? extractSentMeta(encodedSent.parsed) : null}
      )`
  })

/** Update a resumed child's current request without overwriting its durable transcript. */
export const updateRolloutSnapshot = (sql: SqlClient.SqlClient, rolloutId: string, snapshot: string) =>
  Effect.gen(function* () {
    const encoded = encodePayloadJson(snapshot)
    if (encoded.chunks.length > 0) yield* persistNewChunks(sql, encoded.chunks)
    yield* sql`UPDATE rollout_payloads SET context_snapshot_json = NULL, context_snapshot_blob = ${encoded.blob},
      snapshot_meta_json = ${extractSnapshotMeta(encoded.parsed)} WHERE rollout_id = ${rolloutId}`
  })

/** Encodes and writes `sent_context_blob` + `sent_meta_json`, clearing any legacy `sent_context_json`. */
export const updateSentContextValue = (sql: SqlClient.SqlClient, rolloutId: string, value: unknown) =>
  Effect.gen(function* () {
    const encoded = encodePayloadValue(value)
    if (encoded.chunks.length > 0) yield* persistNewChunks(sql, encoded.chunks)
    const meta = extractSentMeta(encoded.parsed)
    yield* sql`UPDATE rollout_payloads
      SET sent_context_json = NULL,
          sent_context_blob = ${encoded.blob},
          sent_meta_json = CASE
            WHEN sent_meta_json IS NOT NULL AND json_type(sent_meta_json, '$.stageStepCounts') = 'object'
              THEN json_set(${meta}, '$.stageStepCounts', json_extract(sent_meta_json, '$.stageStepCounts'))
            ELSE ${meta}
          END
      WHERE rollout_id = ${rolloutId}`
  })

/**
 * Clones a `rollout_payloads` row onto `targetRolloutId`.
 * Preserves compressed blobs without decompressing unless an override or snapshot transform is supplied.
 */
export const cloneRolloutPayload = (
  sql: SqlClient.SqlClient,
  input: {
    readonly sourceRolloutId: string
    readonly targetRolloutId: string
    readonly snapshotOverride?: string | null
    /** A resumed child freezes its new snapshot at StartSidecarRollout. */
    readonly deferSnapshot?: boolean
    readonly transcriptOverride?: string | null
    readonly keepTranscript?: boolean
    readonly sentContextOverride?: string | null
    readonly keepSentContext?: boolean
    readonly mutateSnapshot?: (snapshot: Record<string, unknown>) => Record<string, unknown>
  }
) =>
  Effect.gen(function* () {
    const keepTranscript = input.keepTranscript ?? input.transcriptOverride === undefined
    const keepSent = input.keepSentContext ?? input.sentContextOverride === undefined

    if (
      !input.deferSnapshot &&
      input.snapshotOverride === undefined &&
      input.mutateSnapshot === undefined &&
      (keepSent || input.sentContextOverride == null)
    ) {
      yield* sql`INSERT INTO rollout_payloads (
          rollout_id, context_snapshot_json, context_snapshot_blob, snapshot_meta_json,
          transcript_json, sent_context_json, sent_context_blob, sent_meta_json
        )
        SELECT ${input.targetRolloutId},
          context_snapshot_json, context_snapshot_blob, snapshot_meta_json,
          ${keepTranscript ? sql`transcript_json` : (input.transcriptOverride ?? null)},
          ${keepSent ? sql`sent_context_json` : null},
          ${keepSent ? sql`sent_context_blob` : null},
          ${keepSent ? sql`sent_meta_json` : null}
        FROM rollout_payloads WHERE rollout_id = ${input.sourceRolloutId}`
      return
    }

    const [source] = yield* sql<{
      readonly context_snapshot_json: string | null
      readonly context_snapshot_blob: Uint8Array | null
      readonly snapshot_meta_json: string | null
      readonly transcript_json: string | null
      readonly sent_context_json: string | null
      readonly sent_context_blob: Uint8Array | null
      readonly sent_meta_json: string | null
    }>`SELECT context_snapshot_json, context_snapshot_blob, snapshot_meta_json,
        transcript_json, sent_context_json, sent_context_blob, sent_meta_json
      FROM rollout_payloads WHERE rollout_id = ${input.sourceRolloutId}`
    if (!source) return

    let snapJson: string | null = source.context_snapshot_json
    let snapBlob: Uint8Array | null = source.context_snapshot_blob
    let snapMeta: string | null = source.snapshot_meta_json
    const newChunks: Array<RawChunkEntry> = []

    if (input.deferSnapshot) {
      snapJson = null
      snapBlob = null
      snapMeta = null
    } else if (input.snapshotOverride !== undefined && input.snapshotOverride !== null) {
      const encoded = encodePayloadJson(input.snapshotOverride)
      newChunks.push(...encoded.chunks)
      snapJson = null
      snapBlob = encoded.blob
      snapMeta = extractSnapshotMeta(encoded.parsed)
    } else if (input.mutateSnapshot !== undefined) {
      const current = yield* hydratePayloadValue<unknown>(
        sql,
        source.context_snapshot_json,
        source.context_snapshot_blob
      )
      if (isRecord(current)) {
        const mutated = input.mutateSnapshot(current)
        const encoded = encodePayloadValue(mutated)
        newChunks.push(...encoded.chunks)
        snapJson = null
        snapBlob = encoded.blob
        snapMeta = extractSnapshotMeta(encoded.parsed)
      }
    }

    let sentJson: string | null = keepSent ? source.sent_context_json : null
    let sentBlob: Uint8Array | null = keepSent ? source.sent_context_blob : null
    let sentMeta: string | null = keepSent ? source.sent_meta_json : null
    if (!keepSent && input.sentContextOverride !== undefined && input.sentContextOverride !== null) {
      const encoded = encodePayloadJson(input.sentContextOverride)
      newChunks.push(...encoded.chunks)
      sentJson = null
      sentBlob = encoded.blob
      sentMeta = extractSentMeta(encoded.parsed)
    }
    const nextTranscript = keepTranscript ? source.transcript_json : (input.transcriptOverride ?? null)
    const stageCounts = countTranscriptStageSteps(nextTranscript)
    if (sentMeta !== null && stageCounts !== null) {
      try {
        const parsedMeta = JSON.parse(sentMeta) as Record<string, unknown>
        if (isRecord(parsedMeta)) {
          parsedMeta.stageStepCounts = stageCounts
          sentMeta = JSON.stringify(parsedMeta)
        }
      } catch {
        // Ignore malformed sentMeta.
      }
    }

    if (newChunks.length > 0) yield* persistNewChunks(sql, newChunks)

    yield* sql`INSERT INTO rollout_payloads (
        rollout_id, context_snapshot_json, context_snapshot_blob, snapshot_meta_json,
        transcript_json, sent_context_json, sent_context_blob, sent_meta_json
      ) VALUES (
        ${input.targetRolloutId},
        ${snapJson}, ${snapBlob}, ${snapMeta},
        ${nextTranscript},
        ${sentJson}, ${sentBlob}, ${sentMeta}
      )`
  })

/**
 * Compacts up to `limit` legacy uncompressed `rollout_payloads` rows into deduplicated chunks + zstd
 * envelopes inside the caller's single synchronous write transaction.
 */
export const compactRolloutPayloadBatch = (sql: SqlClient.SqlClient, limit: number) =>
  Effect.gen(function* () {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = yield* sql<{
      readonly rollout_id: string
      readonly context_snapshot_json: string | null
      readonly context_snapshot_blob: Uint8Array | null
      readonly sent_context_json: string | null
      readonly sent_context_blob: Uint8Array | null
    }>`
      SELECT rollout_id, context_snapshot_json, context_snapshot_blob, sent_context_json, sent_context_blob
      FROM rollout_payloads
      WHERE (context_snapshot_json IS NOT NULL AND context_snapshot_blob IS NULL)
         OR (sent_context_json IS NOT NULL AND sent_context_blob IS NULL)
      ORDER BY rollout_id ASC
      LIMIT ${safeLimit}`

    if (rows.length === 0) {
      return { compacted: 0, remaining: 0, chunksAdded: 0, rawBytes: 0, blobBytes: 0 }
    }

    const knownHexCache = new Set<string>()
    let compacted = 0
    let chunksAdded = 0
    let rawBytes = 0
    let blobBytes = 0

    for (const row of rows) {
      const encodedSnap =
        row.context_snapshot_json !== null && row.context_snapshot_blob === null
          ? encodePayloadJson(row.context_snapshot_json)
          : null
      const encodedSent =
        row.sent_context_json !== null && row.sent_context_blob === null
          ? encodePayloadJson(row.sent_context_json)
          : null

      const chunks: Array<RawChunkEntry> = []
      if (encodedSnap) {
        chunks.push(...encodedSnap.chunks)
        rawBytes += Buffer.byteLength(row.context_snapshot_json!, "utf8")
        blobBytes += encodedSnap.blob.byteLength
      }
      if (encodedSent) {
        chunks.push(...encodedSent.chunks)
        rawBytes += Buffer.byteLength(row.sent_context_json!, "utf8")
        blobBytes += encodedSent.blob.byteLength
      }

      if (chunks.length > 0) {
        chunksAdded += yield* persistNewChunks(sql, chunks, knownHexCache)
      }

      if (encodedSnap !== null && encodedSent !== null) {
        const snapMeta = extractSnapshotMeta(encodedSnap.parsed)
        const sentMeta = extractSentMeta(encodedSent.parsed)
        blobBytes += Buffer.byteLength(snapMeta, "utf8") + Buffer.byteLength(sentMeta, "utf8")
        yield* sql`UPDATE rollout_payloads
          SET context_snapshot_json = NULL,
              context_snapshot_blob = ${encodedSnap.blob},
              snapshot_meta_json = ${snapMeta},
              sent_context_json = NULL,
              sent_context_blob = ${encodedSent.blob},
              sent_meta_json = ${sentMeta}
          WHERE rollout_id = ${row.rollout_id}`
      } else if (encodedSnap !== null) {
        const snapMeta = extractSnapshotMeta(encodedSnap.parsed)
        blobBytes += Buffer.byteLength(snapMeta, "utf8")
        yield* sql`UPDATE rollout_payloads
          SET context_snapshot_json = NULL,
              context_snapshot_blob = ${encodedSnap.blob},
              snapshot_meta_json = ${snapMeta}
          WHERE rollout_id = ${row.rollout_id}`
      } else if (encodedSent !== null) {
        const sentMeta = extractSentMeta(encodedSent.parsed)
        blobBytes += Buffer.byteLength(sentMeta, "utf8")
        yield* sql`UPDATE rollout_payloads
          SET sent_context_json = NULL,
              sent_context_blob = ${encodedSent.blob},
              sent_meta_json = ${sentMeta}
          WHERE rollout_id = ${row.rollout_id}`
      }
      compacted++
    }

    const [rem] = yield* sql<{ readonly n: number }>`
      SELECT count(*) AS n FROM rollout_payloads
      WHERE (context_snapshot_json IS NOT NULL AND context_snapshot_blob IS NULL)
         OR (sent_context_json IS NOT NULL AND sent_context_blob IS NULL)`
    return { compacted, remaining: rem?.n ?? 0, chunksAdded, rawBytes, blobBytes }
  })

const collectBlobChunkHexes = (blob: Uint8Array, out: Set<string>) => {
  const { chunkCount } = parseHeader(blob)
  for (let i = 0; i < chunkCount; i++) {
    const start = HEADER_FIXED_BYTES + i * HASH_BYTES
    out.add(toHex(blob.subarray(start, start + HASH_BYTES)))
  }
}

const collectBlobChunkEntries = (blob: Uint8Array, out: Map<string, Uint8Array>) => {
  const { chunkCount } = parseHeader(blob)
  for (let i = 0; i < chunkCount; i++) {
    const start = HEADER_FIXED_BYTES + i * HASH_BYTES
    const slice = blob.subarray(start, start + HASH_BYTES)
    const hex = toHex(slice)
    if (!out.has(hex)) out.set(hex, copyBytes(slice))
  }
}

/** Collects unique chunk hashes referenced by compressed rollout payloads of `chatIds` (header-only). */
export const collectChatChunkHashes = (sql: SqlClient.SqlClient, chatIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const out = new Map<string, Uint8Array>()
    if (chatIds.length === 0) return out
    for (let offset = 0; offset < chatIds.length; offset += SQL_IN_BATCH) {
      const batch = chatIds.slice(offset, offset + SQL_IN_BATCH)
      const rows = yield* sql<{
        readonly context_snapshot_blob: Uint8Array | null
        readonly sent_context_blob: Uint8Array | null
      }>`
        SELECT p.context_snapshot_blob, p.sent_context_blob
        FROM rollouts r JOIN rollout_payloads p ON p.rollout_id = r.id
        WHERE r.chat_id IN ${sql.in(batch)}
          AND (p.context_snapshot_blob IS NOT NULL OR p.sent_context_blob IS NOT NULL)`
      for (const row of rows) {
        if (row.context_snapshot_blob) collectBlobChunkEntries(row.context_snapshot_blob, out)
        if (row.sent_context_blob) collectBlobChunkEntries(row.sent_context_blob, out)
      }
    }
    return out
  })

type BlobCursorRow = {
  readonly rollout_id: string
  readonly context_snapshot_blob: Uint8Array | null
  readonly sent_context_blob: Uint8Array | null
}

/**
 * Deletes any chunk in `candidates` that is no longer referenced by any surviving rollout payload.
 * Used immediately inside permanent chat-purge transactions so erased chat prose never lingers.
 */
export const pruneCandidateRolloutChunks = (sql: SqlClient.SqlClient, candidates: Map<string, Uint8Array>) =>
  Effect.gen(function* () {
    if (candidates.size === 0) return 0
    const remaining = new Map(candidates)
    let cursor: string | null = null
    while (remaining.size > 0) {
      const rows: ReadonlyArray<BlobCursorRow> =
        cursor === null
          ? yield* sql<BlobCursorRow>`
              SELECT rollout_id, context_snapshot_blob, sent_context_blob FROM rollout_payloads
              WHERE context_snapshot_blob IS NOT NULL OR sent_context_blob IS NOT NULL
              ORDER BY rollout_id ASC
              LIMIT 500`
          : yield* sql<BlobCursorRow>`
              SELECT rollout_id, context_snapshot_blob, sent_context_blob FROM rollout_payloads
              WHERE rollout_id > ${cursor}
                AND (context_snapshot_blob IS NOT NULL OR sent_context_blob IS NOT NULL)
              ORDER BY rollout_id ASC
              LIMIT 500`
      if (rows.length === 0) break
      for (const row of rows) {
        const dropLive = (blob: Uint8Array) => {
          const { chunkCount } = parseHeader(blob)
          for (let i = 0; i < chunkCount; i++) {
            const start = HEADER_FIXED_BYTES + i * HASH_BYTES
            remaining.delete(toHex(blob.subarray(start, start + HASH_BYTES)))
            if (remaining.size === 0) return
          }
        }
        if (row.context_snapshot_blob) dropLive(row.context_snapshot_blob)
        if (remaining.size === 0) break
        if (row.sent_context_blob) dropLive(row.sent_context_blob)
        if (remaining.size === 0) break
      }
      cursor = rows.at(-1)!.rollout_id
      if (rows.length < 500) break
    }
    const dead = [...remaining.values()]
    for (let offset = 0; offset < dead.length; offset += SQL_IN_BATCH) {
      const batch = dead.slice(offset, offset + SQL_IN_BATCH)
      yield* sql`DELETE FROM rollout_chunks WHERE hash IN ${sql.in(batch)}`
    }
    return dead.length
  })

/**
 * Mark-and-sweep garbage collection for `rollout_chunks`.
 * Keyset-paginates over `rollout_payloads` and reads only the uncompressed binary envelope headers
 * (zero decompression, bounded heap) inside one transaction.
 */
export const pruneOrphanedRolloutChunks = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const liveHex = new Set<string>()
    let cursor: string | null = null
    while (true) {
      const rows: ReadonlyArray<BlobCursorRow> =
        cursor === null
          ? yield* sql<BlobCursorRow>`
              SELECT rollout_id, context_snapshot_blob, sent_context_blob FROM rollout_payloads
              WHERE context_snapshot_blob IS NOT NULL OR sent_context_blob IS NOT NULL
              ORDER BY rollout_id ASC
              LIMIT 500`
          : yield* sql<BlobCursorRow>`
              SELECT rollout_id, context_snapshot_blob, sent_context_blob FROM rollout_payloads
              WHERE rollout_id > ${cursor}
                AND (context_snapshot_blob IS NOT NULL OR sent_context_blob IS NOT NULL)
              ORDER BY rollout_id ASC
              LIMIT 500`
      if (rows.length === 0) break
      for (const row of rows) {
        if (row.context_snapshot_blob) collectBlobChunkHexes(row.context_snapshot_blob, liveHex)
        if (row.sent_context_blob) collectBlobChunkHexes(row.sent_context_blob, liveHex)
      }
      cursor = rows.at(-1)!.rollout_id
      if (rows.length < 500) break
    }

    const stored = yield* sql<{ readonly hash: Uint8Array }>`SELECT hash FROM rollout_chunks`
    const dead: Array<Uint8Array> = []
    for (const row of stored) {
      if (!liveHex.has(toHex(row.hash))) dead.push(copyBytes(row.hash))
    }

    for (let offset = 0; offset < dead.length; offset += SQL_IN_BATCH) {
      const batch = dead.slice(offset, offset + SQL_IN_BATCH)
      yield* sql`DELETE FROM rollout_chunks WHERE hash IN ${sql.in(batch)}`
    }

    return { deleted: dead.length, kept: stored.length - dead.length }
  })

const availableBytesAt = (dir: string): number | undefined => {
  try {
    const stats = statfsSync(dir)
    if (stats.bsize <= 0 || stats.blocks <= 0) return undefined
    const free = Number(stats.bavail) * Number(stats.bsize)
    return Number.isFinite(free) && free >= 0 ? free : undefined
  } catch {
    return undefined
  }
}

const isWritableDir = (path: string | undefined): path is string => {
  if (!path) return false
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, fsConstants.W_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Resolves the directory SQLite uses for `temp_store = FILE` temporary files. */
const sqliteTempDir = (): string => {
  if (isWritableDir(process.env.SQLITE_TMPDIR)) return process.env.SQLITE_TMPDIR
  if (process.platform !== "win32") {
    if (isWritableDir(process.env.TMPDIR)) return process.env.TMPDIR
    if (isWritableDir("/var/tmp")) return "/var/tmp"
    if (isWritableDir("/usr/tmp")) return "/usr/tmp"
  }
  return tmpdir()
}

const availableMemoryBytes = (): number =>
  typeof process.availableMemory === "function" ? process.availableMemory() : freemem()

const sameFilesystem = (a: string, b: string): boolean => {
  try {
    return statSync(a).dev === statSync(b).dev
  } catch {
    return false
  }
}

/**
 * Reclaims freelist pages on the writer connection (outside any transaction).
 * - When `auto_vacuum = INCREMENTAL` (2): runs `PRAGMA incremental_vacuum` in bounded chunks.
 * - When `auto_vacuum = NONE` (0) and `allowFullVacuum` is true with substantial reclaimable space:
 *   switches to `INCREMENTAL` and runs a one-time `VACUUM` + `wal_checkpoint(TRUNCATE)` if disk/RAM
 *   headroom guards pass. File-backed `VACUUM` uses a short-lived dedicated connection so `PRAGMA temp_store`
 *   is never toggled on the long-lived writer connection (which would drop connection-scoped TEMP triggers).
 */
export const reclaimDatabaseSpace = (
  sqlite: SqliteClient.SqliteClient,
  options: { readonly allowFullVacuum: boolean; readonly minVacuumFreelistBytes?: number }
) =>
  Effect.gen(function* () {
    const readStats = Effect.all([
      sqlite<{ page_size: number }>`PRAGMA page_size`,
      sqlite<{ page_count: number }>`PRAGMA page_count`,
      sqlite<{ freelist_count: number }>`PRAGMA freelist_count`,
      sqlite<{ auto_vacuum: number }>`PRAGMA auto_vacuum`
    ]).pipe(
      Effect.map(([ps, pc, fl, av]) => ({
        pageSize: ps[0]?.page_size ?? 4096,
        pageCount: pc[0]?.page_count ?? 0,
        freelistCount: fl[0]?.freelist_count ?? 0,
        autoVacuum: av[0]?.auto_vacuum ?? 0
      }))
    )

    const before = yield* readStats
    if (before.freelistCount === 0) {
      return {
        action: "none" as const,
        freedPages: 0,
        remainingFreelist: 0,
        autoVacuum: before.autoVacuum,
        pageCount: before.pageCount,
        pageSize: before.pageSize,
        reason: null as string | null
      }
    }

    if (before.autoVacuum === 2) {
      yield* sqlite.unsafe(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`)
      const after = yield* readStats
      if (after.freelistCount === 0) {
        yield* sqlite.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.ignore)
      }
      return {
        action: "incremental_vacuum" as const,
        freedPages: Math.max(0, before.freelistCount - after.freelistCount),
        remainingFreelist: after.freelistCount,
        autoVacuum: after.autoVacuum,
        pageCount: after.pageCount,
        pageSize: after.pageSize,
        reason: null as string | null
      }
    }

    const freelistBytes = before.freelistCount * before.pageSize
    const totalBytes = before.pageCount * before.pageSize
    const liveBytes = Math.max(0, totalBytes - freelistBytes)
    const minBytes = options.minVacuumFreelistBytes ?? MIN_FULL_VACUUM_FREELIST_BYTES
    const ratio = before.pageCount > 0 ? before.freelistCount / before.pageCount : 0

    if (!options.allowFullVacuum || freelistBytes < minBytes || ratio < MIN_FULL_VACUUM_FREELIST_RATIO) {
      return {
        action: "none" as const,
        freedPages: 0,
        remainingFreelist: before.freelistCount,
        autoVacuum: before.autoVacuum,
        pageCount: before.pageCount,
        pageSize: before.pageSize,
        reason: null as string | null
      }
    }

    const filename = sqlite.config.filename
    const isMemory = filename === ":memory:"
    const dataDir = isMemory ? null : dirname(resolve(filename))
    const requiredSingleDisk = Math.ceil(liveBytes * 1.25) + VACUUM_DISK_BUFFER_BYTES
    const dataFree = dataDir ? availableBytesAt(dataDir) : Number.POSITIVE_INFINITY

    const useMemoryTemp =
      isMemory || liveBytes <= Math.min(MAX_MEM_VACUUM_LIVE_BYTES, Math.floor(availableMemoryBytes() * 0.4))
    if (useMemoryTemp) {
      if (dataFree !== undefined && dataFree < requiredSingleDisk) {
        return {
          action: "skipped" as const,
          freedPages: 0,
          remainingFreelist: before.freelistCount,
          autoVacuum: before.autoVacuum,
          pageCount: before.pageCount,
          pageSize: before.pageSize,
          reason: "insufficient_data_disk_space"
        }
      }
    } else {
      const tempDir = sqliteTempDir()
      const sharedFs = dataDir !== null && sameFilesystem(dataDir, tempDir)
      const requiredDataDisk = sharedFs ? Math.ceil(liveBytes * 2.25) + VACUUM_DISK_BUFFER_BYTES : requiredSingleDisk
      if (dataFree !== undefined && dataFree < requiredDataDisk) {
        return {
          action: "skipped" as const,
          freedPages: 0,
          remainingFreelist: before.freelistCount,
          autoVacuum: before.autoVacuum,
          pageCount: before.pageCount,
          pageSize: before.pageSize,
          reason: "insufficient_data_disk_space"
        }
      }
      if (!sharedFs) {
        const tmpFree = availableBytesAt(tempDir)
        if (tmpFree !== undefined && tmpFree < requiredSingleDisk) {
          return {
            action: "skipped" as const,
            freedPages: 0,
            remainingFreelist: before.freelistCount,
            autoVacuum: before.autoVacuum,
            pageCount: before.pageCount,
            pageSize: before.pageSize,
            reason: "insufficient_temp_disk_space"
          }
        }
      }
    }

    const runVacuum = useMemoryTemp
      ? Effect.gen(function* () {
          yield* sqlite.unsafe("PRAGMA auto_vacuum = INCREMENTAL")
          yield* sqlite.unsafe("VACUUM")
          yield* sqlite.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.ignore)
        })
      : Effect.try({
          // Run file-backed VACUUM on a dedicated short-lived connection so we never change
          // `PRAGMA temp_store` on the main writer connection (which drops its TEMP tables/triggers).
          try: () => {
            const helper = new DatabaseSync(resolve(filename))
            try {
              helper.exec("PRAGMA busy_timeout = 5000")
              helper.exec(
                process.env.RP_TEST_FAST_SQLITE === "1" ? "PRAGMA synchronous = OFF" : "PRAGMA synchronous = FULL"
              )
              helper.exec("PRAGMA journal_size_limit = 67108864")
              helper.exec("PRAGMA temp_store = FILE")
              helper.exec("PRAGMA auto_vacuum = INCREMENTAL")
              helper.exec("VACUUM")
              try {
                helper.exec("PRAGMA wal_checkpoint(TRUNCATE)")
              } catch {
                // VACUUM already succeeded; a busy checkpoint finishes on the next passive checkpoint.
              }
            } finally {
              helper.close()
            }
          },
          catch: (cause) => cause
        })

    const ran = yield* runVacuum.pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning(
          "Could not vacuum database to reclaim freed pages; pages remain reusable in-place",
          error
        ).pipe(Effect.as(false))
      )
    )

    const after = yield* readStats
    return {
      action: ran ? ("vacuum" as const) : ("skipped" as const),
      freedPages: ran ? Math.max(0, before.pageCount - after.pageCount) : 0,
      remainingFreelist: after.freelistCount,
      autoVacuum: after.autoVacuum,
      pageCount: after.pageCount,
      pageSize: after.pageSize,
      reason: ran ? null : "vacuum_failed"
    }
  })
