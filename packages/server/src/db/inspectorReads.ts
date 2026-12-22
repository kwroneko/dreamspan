import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import { type ReplySections, sectionsDisplay } from "@dreamspan/shared/replySections.ts"
import { countTokens, type LocalEncoding } from "../importer/tokenizer.ts"
import { localTextEncoding } from "../providers/localTextModels.ts"
import type { ContinuousSnapshot } from "../agent/continuity.ts"
import { WorkerAssembler } from "../assembler/assembler.ts"
import { textDisplay } from "./textDisplay.ts"
import { stageContexts, stageStateAt } from "./stageAudience.ts"
import { inFork } from "./forkState.ts"
import { selectSummaryLayer } from "./lcmLayer.ts"
import { tokensOf } from "../assembler/st.ts"
import { contextImage, wireImages } from "../assembler/imageTokens.ts"
import { hydratePayloadValue, sentWire, sqlHasSnapshot } from "./rolloutPayloadCodec.ts"
// The request inspector's reads (DESIGN §7.4; ARCHITECTURE §15): a version's context as it
// was sent, from its rollout's stored snapshot, with each piece's source named for the user.
import { createHash } from "node:crypto"
import type { ChatId, ForkId, SlotId, SpeakerPick, VersionId } from "@dreamspan/shared/chat.ts"
import { SummaryRunContext } from "@dreamspan/shared/lcm.ts"
import type { RequestPurpose } from "@dreamspan/shared/usage.ts"
import { readSummary } from "./lcmReads.ts"
import { inSummaryFork } from "./lcmFork.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import {
  type ContextMessage,
  type ContextSource,
  type CostAmount,
  type InspectedRequest,
  type RefusalRetryCostAttempt,
  type RefusalRetryCostSummary,
  type RequestFigures,
  type RequestTools,
  RunContext,
  type RunStageSummary,
  type SplitPhase,
  type SplitPhaseSummary,
  versionMetricsOf
} from "@dreamspan/shared/inspectorApi.ts"
import { isInferHubTarget } from "@dreamspan/shared/inferhubRouting.ts"
import { isOpenRouterTarget } from "@dreamspan/shared/openrouterRouting.ts"
import { isUnoRouterTarget } from "@dreamspan/shared/unorouterRouting.ts"
import { separateContextOf } from "./inspectorContexts.ts"
import type { Assembler } from "../assembler/assembler.ts"
import { withAssemblyModules } from "../assembler/modules.ts"
import { fallbackDescription } from "../assembler/sourceDescriptors.ts"
import { Effect } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import type {
  ContextSnapshot,
  ModelInput,
  Source,
  WireContext,
  InspectionInputs,
  InspectionNode,
  RequestImage
} from "../assembler/types.ts"
import { builtinPreset } from "./assemblySources.ts"
import type { ReadOps } from "./ops.ts"
import type { LlmRequestRow } from "./providers.ts"
import type { InspectorUsage } from "@dreamspan/shared/inspectorApi.ts"
import { query } from "./tx.ts"
import { recordedPromptTotal } from "./requestInput.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { pairedLoads } from "../agent/toolLoading.ts"
import { prepareTextTokens } from "../assembler/textTokens.ts"
import { type CapturedRequestTools, type CapturedTool, toolText } from "../providers/requestTools.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { savedStageJavaScript, type StageJavaScript } from "../agent/javaScript.ts"
import { capturedNames, recordedDefinitions, recordedJavaScript } from "../agent/javascript/recordedOffer.ts"
import { usesScripts } from "@dreamspan/shared/javaScriptOffer.ts"

const unique = <A>(list: ReadonlyArray<A>) => [...new Set(list)]

// Source metadata is a bounded batch of ids, not a walk of the chat. Keep the
// ids outside the joins: SQLite otherwise chose the chat's slot index for IN.
export const sourceOrdinalsQuery = `SELECT v.id, v.ordinal FROM json_each(?) j
  CROSS JOIN versions v ON v.id = j.value CROSS JOIN slots s ON s.id = v.slot_id
  CROSS JOIN chats c ON c.id = s.chat_id WHERE c.id = ? AND c.owner_user_id = ?`
export const sourceDepthsQuery = `SELECT s.id, s.depth FROM json_each(?) j
  CROSS JOIN slots s ON s.id = j.value CROSS JOIN chats c ON c.id = s.chat_id
  WHERE c.id = ? AND c.owner_user_id = ?`

/** A source's `ContextSource.id`: its identity from references and revisions, not its display text. */
export const sourceId = (source: Source) => {
  const identity =
    source.kind === "lorebook"
      ? [source.kind, source.book, source.revision, source.uid]
      : source.kind === "note"
        ? [source.kind, source.entity, source.revision]
        : source
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex")
}

/**
 * Names for the sources of these snapshots' pieces: cards and notes by the revision they
 * were read at, preset prompts by the preset revision's names, messages by their place.
 */
export const describer = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: ChatId,
  snapshots: ReadonlyArray<ContextSnapshot>,
  assembler: Assembler
): Effect.Effect<(source: Source) => ContextSource, SqlError.SqlError> =>
  Effect.gen(function* () {
    // Copy active entries while the trusted request's module scope is open.
    const descriptors = yield* withAssemblyModules(
      assembler,
      Effect.sync(() => new Map(assembler.sourceDescriptors.list().map((entry) => [entry.id, entry])))
    )
    const sources = snapshots.flatMap((s) => [...s.pieces.map((p) => p.source), ...(s.skippedPrompts ?? [])])
    const revisions = unique(
      sources.flatMap((s) => (s.kind === "card" || s.kind === "note" || s.kind === "lorebook" ? [s.revision] : []))
    )
    const entities =
      revisions.length === 0
        ? []
        : yield* sql<{ id: string; name: string | null; label: string | null; ref: string | null }>`
            SELECT v.id, COALESCE(json_extract(v.doc_json, '$.name'), json_extract(v.doc_json, '$.title')) AS name,
              (SELECT r.label FROM entity_refs r WHERE r.entity_id = e.id) AS label,
              (SELECT r.id FROM entity_refs r WHERE r.entity_id = e.id) AS ref
            FROM entity_revisions v JOIN entities e ON e.id = v.entity_id
            WHERE v.id IN ${sql.in(revisions)} AND e.owner_user_id = ${userId}`
    const names = new Map(entities.map((row) => [row.id, row.name || row.label || "unnamed"]))
    const refs = new Map(entities.flatMap((row) => (row.ref === null ? [] : [[row.id, row.ref] as const])))
    // A lorebook entry by its title (ST's comment), as the book's revision has it.
    const books = unique(sources.flatMap((s) => (s.kind === "lorebook" ? [s.revision] : [])))
    const entries =
      books.length === 0
        ? []
        : yield* sql<{ revision: string; uid: number; comment: string | null }>`
            SELECT v.id AS revision, json_extract(x.value, '$.uid') AS uid, json_extract(x.value, '$.comment') AS comment
            FROM entity_revisions v JOIN entities e ON e.id = v.entity_id, json_each(v.doc_json, '$.entries') x
            WHERE v.id IN ${sql.in(books)} AND e.owner_user_id = ${userId}`
    const titles = new Map(entries.map((row) => [`${row.revision}:${row.uid}`, row.comment?.trim() ?? ""]))
    // A history message's version by its place among its slot's versions.
    const versions = unique(sources.flatMap((s) => (s.kind === "message" ? [s.version] : [])))
    const ordinals =
      versions.length === 0
        ? []
        : yield* sql.unsafe<{ id: string; ordinal: number }>(sourceOrdinalsQuery, [
            JSON.stringify(versions),
            chatId,
            userId
          ])
    const ordinalOf = new Map(ordinals.map((row) => [row.id, row.ordinal]))
    const presets = unique(sources.flatMap((s) => (s.kind === "preset" && s.revision !== null ? [s.revision] : [])))
    const prompts =
      presets.length === 0
        ? []
        : yield* sql<{ revision: string; identifier: string; name: string }>`
            SELECT v.id AS revision, json_extract(p.value, '$.identifier') AS identifier,
              json_extract(p.value, '$.name') AS name
            FROM entity_revisions v JOIN entities e ON e.id = v.entity_id, json_each(v.doc_json, '$.prompts') p
            WHERE v.id IN ${sql.in(presets)} AND e.owner_user_id = ${userId}`
    const promptNames = new Map(prompts.map((row) => [`${row.revision}:${row.identifier}`, row.name]))
    for (const prompt of builtinPreset.prompts) promptNames.set(`null:${prompt.identifier}`, prompt.name)
    const slots = unique(sources.flatMap((s) => (s.kind === "message" ? [s.slot] : [])))
    const depths =
      slots.length === 0
        ? []
        : yield* sql.unsafe<{ id: string; depth: number }>(sourceDepthsQuery, [JSON.stringify(slots), chatId, userId])
    const depthOf = new Map(depths.map((row) => [row.id, row.depth]))
    // A message is numbered by its position as the request read it (in a fork with
    // insertions, its display position, spec/MESSAGE-INSERT.md §3.2), which its pinned history
    // records; by its depth when that isn't pinned. Without insertions the two are the same.
    for (const snapshot of snapshots)
      for (const window of snapshot.sources?.history ?? [])
        for (const entry of window.entries) depthOf.set(entry.slotId, entry.depth)

    const linkOf = (revision: string) => {
      const ref = refs.get(revision)
      return ref === undefined ? {} : { ref }
    }

    const byRef = new WeakMap<Source, ContextSource>()
    const byKey = new Map<string, ContextSource>()
    return (source: Source): ContextSource => {
      const refHit = byRef.get(source)
      if (refHit !== undefined) return refHit
      const key =
        source.kind === "lorebook"
          ? `l:${source.book}:${source.revision}:${source.uid}:${JSON.stringify(source.activation)}`
          : source.kind === "note"
            ? `n:${source.entity}:${source.revision}:${source.ownTurn === true ? 1 : 0}:${JSON.stringify(source.activation ?? null)}`
            : JSON.stringify(source)
      const keyHit = byKey.get(key)
      if (keyHit !== undefined) {
        byRef.set(source, keyHit)
        return keyHit
      }
      const common = {
        id: sourceId(source),
        activation:
          source.kind === "lorebook"
            ? { kind: "lorebook" as const, ...source.activation }
            : source.kind === "note"
              ? (source.activation ?? null)
              : null
      }
      const described: ContextSource = {
        ...common,
        kind: source.kind,
        ...(descriptors
          .get(source.kind)
          ?.describe(source, { names, titles, promptNames, depthOf, ordinalOf, linkOf }) ?? fallbackDescription(source))
      }
      byRef.set(source, described)
      byKey.set(key, described)
      return described
    }
  })

/** Explicit projection also excludes metadata from old ledger records. */
export const rolloutUsage = (sql: SqlClient.SqlClient, userId: UserId, rolloutId: string) =>
  sql<
    Pick<
      LlmRequestRow,
      | "id"
      | "status"
      | "started_at"
      | "first_token_at"
      | "ended_at"
      | "estimated_input"
      | "input_total"
      | "input_uncached"
      | "cache_read"
      | "cache_write"
      | "output"
      | "usage_source"
      | "cost"
      | "cost_currency"
    > & {
      readonly finish_reason: string | null
      readonly native_finish_reason: string | null
      readonly model_key: string
      readonly connection_name: string | null
    }
  >`
    SELECT q.id, q.status, q.started_at, q.first_token_at, q.ended_at, q.estimated_input, q.input_uncached, q.cache_read, q.cache_write, q.output,
      ${recordedPromptTotal(sql, "q.")} AS input_total, q.usage_source, q.cost, q.cost_currency, q.finish_reason, q.native_finish_reason,
      q.model_key, (SELECT c.name FROM connections c WHERE c.id = q.connection_id) AS connection_name
    FROM llm_requests q INDEXED BY llm_requests_rollout WHERE q.rollout_id = ${rolloutId} AND q.owner_user_id = ${userId}
    ORDER BY q.started_at, q.id`

/** A ledger row of `rolloutUsage` as the inspector shows it. */
export const inspectorUsageOf = (r: Effect.Success<ReturnType<typeof rolloutUsage>>[number]): InspectorUsage => ({
  id: r.id as InspectorUsage["id"],
  estimatedInput: r.estimated_input,
  status: r.status,
  startedAt: r.started_at,
  firstTokenAt: r.first_token_at,
  endedAt: r.ended_at,
  usageSource: r.usage_source,
  counts: {
    ...(r.input_total == null ? {} : { inputTotal: r.input_total }),
    inputUncached: r.input_uncached,
    cacheRead: r.cache_read,
    cacheWrite: r.cache_write,
    output: r.output
  },
  cost: r.cost === null ? null : { amount: r.cost, currency: r.cost_currency! },
  finishReason: r.finish_reason,
  nativeFinishReason: r.native_finish_reason,
  modelKey: r.model_key,
  ...(r.connection_name ? { connectionName: r.connection_name } : {})
})

/** Raw display metadata leaves the reader only with generation, never through the public inspector. */
export const inspectionInputs = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  snapshot: ContextSnapshot,
  assembler: Assembler
) =>
  Effect.gen(function* () {
    const describe = yield* describer(sql, userId, snapshot.inputs.chatId as ChatId, [snapshot], assembler)
    const { model, preset } = snapshot.inputs
    const [connection] = model
      ? yield* sql<{ name: string }>`
      SELECT name FROM connections WHERE id = ${model.connectionId} AND owner_user_id = ${userId}`
      : []
    const [presetRef] = preset.ref
      ? yield* sql<{ label: string }>`
      SELECT r.label FROM entity_refs r JOIN entities e ON e.id = r.entity_id
      WHERE r.id = ${preset.ref} AND e.owner_user_id = ${userId}`
      : []
    const sources = snapshot.request.messages.map((): Array<ContextSource> => [])
    const sourceIds = snapshot.request.messages.map(() => new Set<string>())
    const texts = snapshot.request.messages.map((): Array<InspectionNode> => [])
    // What `{{description}}`, `{{personality}}` and `{{scenario}}` read: the joined, wrapped fields,
    // recorded though not sent as pieces of their own. A prompt holding one holds its parts.
    const macros = snapshot.pieces.flatMap((piece, index) =>
      piece.id.startsWith("cards:macro:") && piece.text.trim() !== "" ? [index] : []
    )
    const childrenOf = (index: number, inBlock: boolean): ReadonlyArray<number> => {
      const piece = snapshot.pieces[index]!
      if (piece.parts?.length) return piece.parts
      return piece.source.kind === "preset" && !inBlock
        ? macros.filter((m) => piece.text.includes(snapshot.pieces[m]!.text))
        : []
    }
    // A source with the prompt regex scripts that changed its piece's text, as the inspector names them.
    const describePiece = (piece: (typeof snapshot.pieces)[number]): ContextSource => {
      const source = describe(piece.source)
      return piece.scripts?.length ? { ...source, scripts: piece.scripts } : source
    }
    // A labelled block's text is found by its parts: the card fields, the entries, the wrappers.
    const nodeOf = (index: number, i: number, inBlock: boolean): InspectionNode => {
      const piece = snapshot.pieces[index]!
      const source = describePiece(piece)
      if (!sourceIds[i]!.has(source.id)) {
        sourceIds[i]!.add(source.id)
        sources[i]!.push(source)
      }
      const parts = childrenOf(index, inBlock).map((part) => nodeOf(part, i, true))
      const frame =
        inBlock &&
        piece.source.kind === "preset" &&
        /^utility\.card_join_(prefix|suffix)$/.test(piece.source.identifier)
      return { source: source.id, text: piece.text, ...(frame ? { frame } : {}), ...(parts.length ? { parts } : {}) }
    }
    // Each message's outermost pieces, in recording order: those not held by another piece in it.
    const placed = snapshot.request.messages.map((): Array<number> => [])
    for (const [index, piece] of snapshot.pieces.entries()) {
      if (piece.messages.length === 0) continue
      const source = describePiece(piece)
      for (const i of piece.messages) {
        placed[i]?.push(index)
        const ids = sourceIds[i]
        if (ids && !ids.has(source.id)) {
          ids.add(source.id)
          sources[i]!.push(source)
        }
      }
    }
    for (const [i, indices] of placed.entries()) {
      const inner = new Set(indices.flatMap((index) => snapshot.pieces[index]!.parts ?? []))
      for (const index of indices) if (!inner.has(index)) texts[i]!.push(nodeOf(index, i, false))
    }
    // What this turn left out: notes and prompts by their condition, lorebook entries skipped.
    const notSent: Array<ContextSource> = []
    const notSentIds = new Set<string>()
    for (const source of [
      ...snapshot.pieces
        .map((piece) => piece.source)
        .filter(
          (source) =>
            (source.kind === "note" && source.activation?.due === false) ||
            (source.kind === "lorebook" && source.activation.status === "skipped")
        ),
      ...(snapshot.skippedPrompts ?? [])
    ]) {
      const described = describe(source)
      if (!notSentIds.has(described.id)) {
        notSentIds.add(described.id)
        notSent.push(described)
      }
    }
    // The path's images it left out, each with its rule: "taken out by you", the last-N limit…
    for (const image of snapshot.imagesLeftOut?.images ?? [])
      notSent.push({
        id: createHash("sha256")
          .update(JSON.stringify(["image", image.versionId, image.mediaId, image.index]))
          .digest("hex"),
        kind: "message",
        label: `Image ${image.index + 1} of message ${image.depth + 1}: ${image.message}`,
        slotId: image.slotId,
        activation: null
      })
    // Continue's prefill, the message after the assembled ones, is the text it continues.
    const target = snapshot.sources?.target
    if (target?.continues && snapshot.request.prefill !== null) {
      sources.push([
        {
          id: createHash("sha256")
            .update(JSON.stringify(["continue", target.continues.version]))
            .digest("hex"),
          kind: "message",
          label: `Message ${target.depth + 1} as it was, continued from its end`,
          slotId: target.slotId as SlotId,
          activation: null
        }
      ])
    } else if (snapshot.request.prefill !== null && preset.ref && snapshot.inputs.type !== "continue") {
      const source = describe({
        kind: "preset",
        ref: preset.ref,
        revision: preset.revision,
        identifier: snapshot.inputs.type === "impersonate" ? "prefill.impersonation" : "prefill.assistant"
      })
      sources.push([{ ...source, label: "Prefill" }])
    }
    return {
      model: model && {
        connection: connection?.name ?? "a deleted connection",
        model: model.key,
        kind: model.kind,
        breakpoints: model.cacheBreakpoints
      },
      preset: { label: presetRef?.label ?? null, scope: preset.scope },
      sources,
      texts,
      notSent,
      issues: snapshot.issues
    } satisfies InspectionInputs
  })

/** A captured or mapped request's messages as the inspector lists them, with their tokens. */
export const contextMessages = (
  wire: WireContext,
  images: ReadonlyArray<ReadonlyArray<RequestImage> | undefined>,
  counts: ReadonlyArray<number>,
  sourceOf: (source: ContextSource) => ContextSource = (source) => source,
  thinkingCounts?: ReadonlyMap<number, number>
): Array<ContextMessage> =>
  wire.messages.map((message, at) => ({
    role: message.role,
    ...(message.prefill ? { prefill: message.prefill } : {}),
    name: message.name ?? null,
    content: message.content,
    ...(message.thinking
      ? {
          thinking: {
            text: message.thinking.text,
            ...(message.thinking.signed ? { signed: true } : {}),
            ...(message.thinking.redacted ? { redacted: true } : {}),
            tokens: message.thinking.text.trim() ? (thinkingCounts?.get(at) ?? null) : null
          }
        }
      : {}),
    tokens: (counts[at] ?? 0) + tokensOf({ content: "", images: images[at] }) + (message.content ? 3 : 0),
    ...(images[at]?.length ? { images: images[at].map(contextImage) } : {}),
    sources: (message.sources ?? []).map(sourceOf),
    ...(message.parts ? { parts: message.parts } : {}),
    ...(message.groups ? { groups: message.groups } : {}),
    breakpoint: message.breakpoint ?? null
  }))

/** The decision model's pick of the reply's speaker, as the inspector shows it. */
const speakerPickOf = (json: string | null) => {
  const pick = json === null ? null : (JSON.parse(json) as SpeakerPick)
  return pick?.by === "decision" ? { speakerPick: { name: pick.name, confidence: pick.confidence } } : {}
}

/** Decision points the chat had turned off when the reply was written, as its snapshot froze them. */
const decisionsOffOf = (snapshot: unknown) => {
  const off = (snapshot as { readonly decisionsOff?: unknown }).decisionsOff
  if (!Array.isArray(off)) return {}
  const points = off.flatMap(
    (point: { readonly id?: unknown; readonly label?: unknown; readonly instead?: unknown }) =>
      typeof point?.id === "string" && typeof point.label === "string" && typeof point.instead === "string"
        ? [{ id: point.id, label: point.label, instead: point.instead }]
        : []
  )
  return points.length ? { decisionsOff: points } : {}
}

/** Count each distinct definition once with the local tokenizer, and add frozen labels. */
export const requestToolDisplay = Effect.fnUntraced(function* (
  capture: CapturedRequestTools,
  frozenTools: ReadonlyArray<FrozenTool>,
  assembler: Assembler,
  model: ModelInput | null,
  /** The model's counter, where the caller has several offers to count with it. */
  counter?: (text: string) => number
): Effect.fn.Return<RequestTools> {
  const { definitions, ...requests } = capture
  const entries = Object.entries(definitions)
  if (entries.length === 0) return { ...requests, definitions: {} }
  const count = counter ?? (yield* prepareTextTokens(assembler.textCounters.list(), model))
  const frozenByName = new Map(frozenTools.map((tool) => [tool.name, tool]))
  return {
    ...requests,
    definitions: Object.fromEntries(
      entries.map(([id, json]) => {
        const tool = JSON.parse(json) as CapturedTool
        const frozen = frozenByName.get(tool.name)
        const mcp = frozen?.mcp
        return [
          id,
          {
            ...tool,
            label: frozen?.label ?? tool.name,
            tokens: count(toolText(tool)),
            ...(mcp
              ? {
                  mcp: {
                    connection: mcp.connection,
                    connectionName: mcp.connectionName,
                    host: mcp.host,
                    listedAt: mcp.listedAt ?? null
                  }
                }
              : {})
          }
        ]
      })
    )
  }
})

/** For a pre-capture rollout, estimate the latest offer from its frozen tools and load points. */
export function legacyRequestToolCapture(
  latest: string,
  frozenTools: ReadonlyArray<FrozenTool>,
  transcript: ReadonlyArray<AgentMessage>,
  turnCap: number | undefined,
  model: ModelInput | null
): CapturedRequestTools | undefined {
  const at = transcript.findLastIndex((entry) => entry.role === "assistant")
  const beforeAnswer = transcript.slice(0, Math.max(0, at))
  const lastUser = beforeAnswer.findLastIndex((entry) => entry.role === "rpUser")
  const turns = beforeAnswer.slice(lastUser + 1).filter((entry) => entry.role === "assistant").length + 1
  // Anthropic keeps declarations on a capped turn and forbids calls through tool_choice.
  if (turnCap !== undefined && turns >= turnCap && model?.api !== "anthropic-messages") return undefined
  const loaded = new Map(
    pairedLoads(beforeAnswer, new Set(frozenTools.filter((tool) => tool.deferred).map((tool) => tool.name))).flatMap(
      (point) => point.names.map((name) => [name, point.loader] as const)
    )
  )
  const active = frozenTools.filter((tool) => !tool.deferred || loaded.has(tool.name))
  if (active.length === 0) return undefined
  return {
    latest,
    attempts: { [latest]: active.map((tool) => tool.name) },
    definitions: Object.fromEntries(
      active.map(({ name, description, parameters }) => [
        name,
        JSON.stringify({ name, description, parameters, loadedBy: loaded.get(name) })
      ])
    )
  }
}

/**
 * The JavaScript record a run froze for what's shown. A turn of several stages has one per stage,
 * and what a rerun resolved again is saved with its sent context (`savedStageJavaScript`), so give
 * that as stored, sent or not. Any other run has its own beside its tools, a background stage's
 * too: `snapshot` is then that stage's, never its turn's. Null or undefined: none was recorded.
 */
const frozenJavaScript = (
  snapshot: ContinuousSnapshot | null,
  saved: WireContext | null,
  view: { readonly background: boolean; readonly stageId: string | undefined; readonly reply: boolean }
): unknown => {
  const { agent, workflow } = (snapshot ?? {}) as {
    readonly agent?: { readonly javaScript?: unknown; readonly stageId?: string }
    readonly workflow?: { readonly javaScript?: StageJavaScript }
  }
  const stages = view.background
    ? undefined
    : savedStageJavaScript(workflow?.javaScript, saved as { javaScript?: unknown })
  if (stages === undefined) return agent?.javaScript
  if (view.stageId !== undefined && Object.hasOwn(stages, view.stageId)) return stages[view.stageId]
  // A turn that stopped before it sent anything shows its Reply, by no stage id.
  return view.reply && agent?.stageId !== undefined ? stages[agent.stageId] : undefined
}

type ResponsePart = SummaryRunContext["summary"]["responses"][number]["parts"][number]

/**
 * A stored summary response (`providers/summaryResponse.ts`: its content parts, stop reason and
 * error) in the inspector's parts; text that isn't that envelope is one text part.
 */
const parsedEnvelope = (
  stored: string
): { readonly content: Array<Record<string, unknown>>; readonly error?: unknown } | null => {
  try {
    const parsed = JSON.parse(stored) as unknown
    return parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { content?: unknown }).content)
      ? (parsed as { content: Array<Record<string, unknown>>; error?: unknown })
      : null
  } catch {
    return null
  }
}

export const summaryResponseParts = (
  stored: string
): { readonly parts: Array<ResponsePart>; readonly error: string | null } => {
  const envelope = parsedEnvelope(stored)
  if (envelope === null) return { parts: [{ kind: "text", text: stored }], error: null }
  const parts = envelope.content.flatMap((part): Array<ResponsePart> => {
    if (part?.type === "text" && typeof part.text === "string") return [{ kind: "text", text: part.text }]
    if (part?.type === "thinking" && typeof part.thinking === "string")
      return [{ kind: "reasoning", text: part.thinking }]
    if (part?.type === "toolCall" || typeof part?.name === "string")
      return [
        {
          kind: "tool",
          text: JSON.stringify(part.arguments ?? {}, null, 2),
          ...(typeof part.name === "string" ? { name: part.name } : {})
        }
      ]
    return []
  })
  return { parts, error: typeof envelope.error === "string" ? envelope.error : null }
}

export const makeInspectorReadHandlers = Effect.gen(function* () {
  const assembler = yield* WorkerAssembler
  const sql = yield* SqlClient.SqlClient
  /**
   * One rollout's captured request as the inspector shows it, whoever sent it: a reply's
   * (`readRun`) or a summary's (`readSummaryRun`). Without a snapshot (a capture written
   * without one) the messages are counted without a model and carry no images.
   */
  const inspect = (
    userId: import("@dreamspan/shared/domain.ts").UserId,
    row: {
      readonly chat_id: string
      readonly fork_id: string | null
      readonly rollout_id: string
      readonly status: string
      readonly started_at: number | null
      readonly sent_context_json: string | null
      readonly sent_context_blob: Uint8Array | null
    },
    snapshot: ContinuousSnapshot | null,
    requestedPhase?: SplitPhase,
    requestedStageId?: string
  ) =>
    Effect.gen(function* () {
      const chatId = row.chat_id as ChatId
      const allRequests = yield* rolloutUsage(sql, userId, row.rollout_id)
      // A rerun saves how its stages call their tools here before it sends anything: `frozenJavaScript`
      // alone reads that, and everything else only what was sent.
      const saved = yield* hydratePayloadValue<WireContext>(sql, row.sent_context_json, row.sent_context_blob)
      const rootWire = sentWire(saved)

      // Multi-stage workflow runs and legacy split-model runs have separate contexts per stage/phase.
      let activePhase: SplitPhase | undefined
      let phases: Array<SplitPhaseSummary> | undefined
      let activeStageId: string | undefined
      let activeStageName: string | undefined
      let activeStageKind: "reply" | "stage" | undefined
      let stages: Array<RunStageSummary> | undefined
      let wire: WireContext | null = rootWire
      let requests = allRequests
      let fallbackModelDisplay: NonNullable<WireContext["display"]>["model"] | null = null

      const allSidecarRows = yield* sql<{
        readonly id: string
        readonly agent_handle: string | null
        readonly status: string
        readonly started_at: number | null
        readonly sent_context_json: string | null
        readonly sent_context_blob: Uint8Array | null
        readonly context_snapshot_json: string | null
        readonly context_snapshot_blob: Uint8Array | null
      }>`
        SELECT r.id, r.agent_handle, r.status, r.started_at,
          p.sent_context_json, p.sent_context_blob,
          p.context_snapshot_json, p.context_snapshot_blob
        FROM rollouts r LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
        WHERE r.spawned_by_rollout_id = ${row.rollout_id} AND r.role = 'sidecar'
        ORDER BY r.created_at ASC, r.id ASC`

      // Keep the newest child rollout per distinct background stageId, preserving first-seen stage order.
      const sidecarOrder: Array<string> = []
      const latestSidecarByStage = new Map<
        string,
        {
          readonly row: (typeof allSidecarRows)[number]
          readonly snapshot: typeof snapshot
          readonly stageId: string
          readonly stageName: string
        }
      >()
      for (const sr of allSidecarRows) {
        let sid = sr.agent_handle || "sidecar"
        let sname = sr.agent_handle || "Sidecar"
        const parsedSnap = yield* hydratePayloadValue<ContinuousSnapshot>(
          sql,
          sr.context_snapshot_json,
          sr.context_snapshot_blob
        ).pipe(Effect.catchDefect(() => Effect.succeed(null)))
        const scMeta = (
          parsedSnap as { readonly sidecar?: { readonly stageId?: string; readonly stageName?: string } } | null
        )?.sidecar
        if (scMeta?.stageId) sid = scMeta.stageId
        if (scMeta?.stageName) sname = scMeta.stageName
        if (!latestSidecarByStage.has(sid)) sidecarOrder.push(sid)
        latestSidecarByStage.set(sid, { row: sr, snapshot: parsedSnap, stageId: sid, stageName: sname })
      }
      type SidecarInfo = {
        readonly row: (typeof allSidecarRows)[number]
        readonly snapshot: typeof snapshot
        readonly stageId: string
        readonly stageName: string
        readonly reqs: Effect.Success<ReturnType<typeof rolloutUsage>>
        readonly wire: WireContext | null
      }
      const sidecarInfos: Array<SidecarInfo> = []
      for (const sid of sidecarOrder) {
        const item = latestSidecarByStage.get(sid)!
        const reqs = yield* rolloutUsage(sql, userId, item.row.id)
        const raw = sentWire(
          yield* hydratePayloadValue<WireContext & { readonly phases?: Partial<Record<SplitPhase, WireContext>> }>(
            sql,
            item.row.sent_context_json,
            item.row.sent_context_blob
          ).pipe(Effect.catchDefect(() => Effect.succeed(null)))
        )
        const scWire: WireContext | null = raw ? (raw.stages?.[sid] ?? raw.phases?.sidecar ?? raw) : null
        sidecarInfos.push({
          row: item.row,
          snapshot: item.snapshot,
          stageId: item.stageId,
          stageName: item.stageName,
          reqs,
          wire: scWire
        })
      }
      let activeSidecar: SidecarInfo | null = null

      const recordedStages = rootWire?.stages
      const recordedStageOrder = recordedStages
        ? (rootWire.stageOrder ?? Object.keys(recordedStages)).filter((id) => recordedStages[id] !== undefined)
        : []

      if (recordedStageOrder.length > 0 && recordedStages) {
        const assigned = new Set<string>()
        const reqsByStage = new Map<string, Array<(typeof allRequests)[number]>>()
        for (const sid of recordedStageOrder) {
          const sw = recordedStages[sid]!
          const ids = new Set(sw.requestIds ?? [])
          const matched = ids.size > 0 ? allRequests.filter((r) => ids.has(r.id)) : []
          for (const r of matched) assigned.add(r.id)
          reqsByStage.set(sid, matched)
        }
        for (const r of allRequests) {
          if (assigned.has(r.id)) continue
          const target = recordedStageOrder.find((sid) => recordedStages[sid]?.display?.model?.model === r.model_key)
          if (target) reqsByStage.get(target)!.push(r)
        }

        const stageSummaries: Array<RunStageSummary> = recordedStageOrder.map((sid) => {
          const sw = recordedStages[sid]!
          const sReqs = reqsByStage.get(sid) ?? []
          return {
            stageId: sw.stageId || sid,
            stageName: sw.stageName || sid,
            stageKind: sw.stageKind,
            ...(sw.phase ? { phase: sw.phase } : {}),
            model: sw.display?.model?.model ?? sReqs[0]?.model_key ?? null,
            connection: sw.display?.model?.connection ?? sReqs[0]?.connection_name ?? null,
            requests: sReqs.length,
            capture: sw.display ? "captured" : "unavailable"
          }
        })
        const sidecarByStageId = new Map<string, SidecarInfo>()
        for (const sc of sidecarInfos) {
          sidecarByStageId.set(sc.stageId, sc)
          if (recordedStages[sc.stageId]) continue
          stageSummaries.push({
            stageId: sc.stageId,
            stageName: sc.stageName,
            stageKind: "stage",
            phase: "sidecar",
            model: sc.wire?.display?.model?.model ?? sc.reqs[0]?.model_key ?? null,
            connection: sc.wire?.display?.model?.connection ?? sc.reqs[0]?.connection_name ?? null,
            requests: sc.reqs.length,
            capture: sc.wire?.display ? "captured" : "unavailable"
          })
        }
        stages = stageSummaries

        // Build legacy-compatible phase switcher entries when multiple stages ran.
        if (stageSummaries.length > 1) {
          const seenPhase = new Set<SplitPhase>()
          const phaseList: Array<SplitPhaseSummary> = []
          for (const st of stageSummaries) {
            const p: SplitPhase | undefined = st.phase ?? (st.stageKind === "reply" ? "write" : undefined)
            if (!p || seenPhase.has(p)) continue
            seenPhase.add(p)
            phaseList.push({
              phase: p,
              stageId: st.stageId,
              stageName: st.stageName,
              stageKind: st.stageKind,
              model: st.model,
              connection: st.connection,
              requests: st.requests,
              capture: st.capture
            })
          }
          if (phaseList.length > 1) phases = phaseList
        }

        const chosenStage =
          (requestedStageId ? stageSummaries.find((s) => s.stageId === requestedStageId) : undefined) ??
          (requestedPhase
            ? stageSummaries.find(
                (s) => s.phase === requestedPhase || (requestedPhase === "write" && s.stageKind === "reply")
              )
            : undefined) ??
          stageSummaries.find((s) => s.stageKind === "reply") ??
          stageSummaries[0]!

        activeStageId = chosenStage.stageId
        activeStageName = chosenStage.stageName
        activeStageKind = chosenStage.stageKind
        activePhase = chosenStage.phase ?? (chosenStage.stageKind === "reply" ? "write" : undefined)

        const matchedSc = sidecarByStageId.get(chosenStage.stageId)
        if (matchedSc && !recordedStages[chosenStage.stageId]) {
          activeSidecar = matchedSc
          wire = matchedSc.wire
          requests = matchedSc.reqs
        } else {
          wire = recordedStages[chosenStage.stageId] ?? null
          requests = reqsByStage.get(chosenStage.stageId) ?? []
        }
      } else {
        const latestSidecar = sidecarInfos.at(-1) ?? null
        const recordedPhases = rootWire?.phases
        const phaseOrder: ReadonlyArray<"prep" | "write" | "post"> = ["prep", "write", "post"]
        const presentRecorded = recordedPhases ? phaseOrder.filter((p) => recordedPhases[p] !== undefined) : []
        const phaseLabel = (p: SplitPhase): string =>
          p === "prep" ? "Prep" : p === "write" ? "Reply" : p === "post" ? "Post-sync" : "Sidecar"

        if (presentRecorded.length > 0 && recordedPhases) {
          const assigned = new Set<string>()
          const reqsByPhase = new Map<SplitPhase, Array<(typeof allRequests)[number]>>()
          for (const p of presentRecorded) {
            const pw = recordedPhases[p]!
            const ids = new Set(pw.requestIds ?? [])
            const matched = ids.size > 0 ? allRequests.filter((r) => ids.has(r.id)) : []
            for (const r of matched) assigned.add(r.id)
            reqsByPhase.set(p, matched)
          }
          // Any attempt not explicitly listed in requestIds (e.g. a failed retry) matches by model_key.
          for (const r of allRequests) {
            if (assigned.has(r.id)) continue
            const target = presentRecorded.find((p) => recordedPhases[p]?.display?.model?.model === r.model_key)
            if (target) reqsByPhase.get(target)!.push(r)
          }
          phases = presentRecorded.map((p) => {
            const pw = recordedPhases[p]!
            const pReqs = reqsByPhase.get(p) ?? []
            return {
              phase: p,
              stageId: p === "write" ? "reply" : p,
              stageName: phaseLabel(p),
              stageKind: p === "write" ? ("reply" as const) : ("stage" as const),
              model: pw.display?.model?.model ?? pReqs[0]?.model_key ?? null,
              connection: pw.display?.model?.connection ?? pReqs[0]?.connection_name ?? null,
              requests: pReqs.length,
              capture: pw.display ? "captured" : "unavailable"
            }
          })
          stages = presentRecorded.map((p) => {
            const pw = recordedPhases[p]!
            const pReqs = reqsByPhase.get(p) ?? []
            return {
              stageId: p === "write" ? "reply" : p,
              stageName: phaseLabel(p),
              stageKind: p === "write" ? ("reply" as const) : ("stage" as const),
              phase: p,
              model: pw.display?.model?.model ?? pReqs[0]?.model_key ?? null,
              connection: pw.display?.model?.connection ?? pReqs[0]?.connection_name ?? null,
              requests: pReqs.length,
              capture: pw.display ? "captured" : "unavailable"
            }
          })
          for (const sc of sidecarInfos) {
            stages.push({
              stageId: sc.stageId,
              stageName: sc.stageName,
              stageKind: "stage",
              phase: "sidecar",
              model: sc.wire?.display?.model?.model ?? sc.reqs[0]?.model_key ?? null,
              connection: sc.wire?.display?.model?.connection ?? sc.reqs[0]?.connection_name ?? null,
              requests: sc.reqs.length,
              capture: sc.wire?.display ? "captured" : "unavailable"
            })
          }
          if (latestSidecar) {
            reqsByPhase.set("sidecar", [...latestSidecar.reqs])
            phases.push({
              phase: "sidecar",
              stageId: latestSidecar.stageId,
              stageName: latestSidecar.stageName,
              stageKind: "stage",
              model: latestSidecar.wire?.display?.model?.model ?? latestSidecar.reqs[0]?.model_key ?? null,
              connection:
                latestSidecar.wire?.display?.model?.connection ?? latestSidecar.reqs[0]?.connection_name ?? null,
              requests: latestSidecar.reqs.length,
              capture: latestSidecar.wire?.display ? "captured" : "unavailable"
            })
          }
          const matchedRequestedSc = requestedStageId
            ? sidecarInfos.find((sc) => sc.stageId === requestedStageId)
            : undefined
          if (matchedRequestedSc) {
            activeSidecar = matchedRequestedSc
            activePhase = "sidecar"
            activeStageId = matchedRequestedSc.stageId
            activeStageName = matchedRequestedSc.stageName
            activeStageKind = "stage"
            wire = matchedRequestedSc.wire
            requests = matchedRequestedSc.reqs
          } else {
            const allPhaseKeys: ReadonlyArray<SplitPhase> = [
              ...presentRecorded,
              ...(latestSidecar ? (["sidecar"] as const) : [])
            ]
            const phaseFromStageId: SplitPhase | undefined =
              requestedStageId === "reply" || requestedStageId === "write"
                ? "write"
                : requestedStageId === "prep" || requestedStageId === "post" || requestedStageId === "sidecar"
                  ? requestedStageId
                  : undefined
            const wantedPhase = phaseFromStageId ?? requestedPhase
            activePhase =
              wantedPhase && allPhaseKeys.includes(wantedPhase)
                ? wantedPhase
                : presentRecorded.includes("write")
                  ? "write"
                  : presentRecorded[0]!
            if (activePhase === "sidecar" && latestSidecar) {
              activeSidecar = latestSidecar
              activeStageId = latestSidecar.stageId
              activeStageName = latestSidecar.stageName
              activeStageKind = "stage"
              wire = latestSidecar.wire
              requests = latestSidecar.reqs
            } else {
              activeStageId = activePhase === "write" ? "reply" : activePhase
              activeStageName = phaseLabel(activePhase)
              activeStageKind = activePhase === "write" ? "reply" : "stage"
              wire = recordedPhases[activePhase as "prep" | "write" | "post"] ?? null
              requests = reqsByPhase.get(activePhase) ?? []
            }
          }
        } else if (sidecarInfos.length > 0) {
          stages = [
            {
              stageId: "reply",
              stageName: "Reply",
              stageKind: "reply",
              phase: "write",
              model: rootWire?.display?.model?.model ?? allRequests[0]?.model_key ?? null,
              connection: rootWire?.display?.model?.connection ?? allRequests[0]?.connection_name ?? null,
              requests: allRequests.length,
              capture: rootWire?.display ? "captured" : "unavailable"
            },
            ...sidecarInfos.map((sc) => ({
              stageId: sc.stageId,
              stageName: sc.stageName,
              stageKind: "stage" as const,
              phase: "sidecar" as const,
              model: sc.wire?.display?.model?.model ?? sc.reqs[0]?.model_key ?? null,
              connection: sc.wire?.display?.model?.connection ?? sc.reqs[0]?.connection_name ?? null,
              requests: sc.reqs.length,
              capture: sc.wire?.display ? ("captured" as const) : ("unavailable" as const)
            }))
          ]
          phases = [
            {
              phase: "write",
              stageId: "reply",
              stageName: "Reply",
              stageKind: "reply",
              model: rootWire?.display?.model?.model ?? allRequests[0]?.model_key ?? null,
              connection: rootWire?.display?.model?.connection ?? allRequests[0]?.connection_name ?? null,
              requests: allRequests.length,
              capture: rootWire?.display ? "captured" : "unavailable"
            },
            {
              phase: "sidecar",
              stageId: latestSidecar!.stageId,
              stageName: latestSidecar!.stageName,
              stageKind: "stage",
              model: latestSidecar!.wire?.display?.model?.model ?? latestSidecar!.reqs[0]?.model_key ?? null,
              connection:
                latestSidecar!.wire?.display?.model?.connection ?? latestSidecar!.reqs[0]?.connection_name ?? null,
              requests: latestSidecar!.reqs.length,
              capture: latestSidecar!.wire?.display ? "captured" : "unavailable"
            }
          ]
          const chosenSc =
            (requestedStageId ? sidecarInfos.find((sc) => sc.stageId === requestedStageId) : undefined) ??
            (requestedPhase === "sidecar" ? latestSidecar : undefined)
          if (chosenSc) {
            activeSidecar = chosenSc
            activePhase = "sidecar"
            activeStageId = chosenSc.stageId
            activeStageName = chosenSc.stageName
            activeStageKind = "stage"
            wire = chosenSc.wire
            requests = chosenSc.reqs
          } else {
            activePhase = "write"
            activeStageId = "reply"
            activeStageName = "Reply"
            activeStageKind = "reply"
            wire = rootWire
            requests = allRequests
          }
        } else if (snapshot?.agent && allRequests.length > 1) {
          // Retroactive phase separation for split-model runs recorded before `$.phases` existed:
          // top-level sent_context_json is Write's exact wire; Prep's requests have a different model_key.
          const writeModelKey = rootWire?.display?.model?.model ?? allRequests.at(-1)?.model_key
          const writeReqs = writeModelKey ? allRequests.filter((r) => r.model_key === writeModelKey) : []
          const prepReqs = writeModelKey ? allRequests.filter((r) => r.model_key !== writeModelKey) : []
          if (writeReqs.length > 0 && prepReqs.length > 0) {
            phases = [
              {
                phase: "prep",
                stageId: "prep",
                stageName: "Prep",
                stageKind: "stage",
                model: prepReqs[0]!.model_key,
                connection: prepReqs[0]!.connection_name,
                requests: prepReqs.length,
                capture: "unavailable"
              },
              {
                phase: "write",
                stageId: "reply",
                stageName: "Reply",
                stageKind: "reply",
                model: writeModelKey ?? null,
                connection: rootWire?.display?.model?.connection ?? writeReqs[0]!.connection_name,
                requests: writeReqs.length,
                capture: rootWire?.display ? "captured" : "unavailable"
              }
            ]
            stages = phases.map((p) => ({
              stageId: p.stageId!,
              stageName: p.stageName!,
              stageKind: p.stageKind!,
              phase: p.phase,
              model: p.model,
              connection: p.connection,
              requests: p.requests,
              capture: p.capture
            }))
            activePhase = requestedStageId === "prep" || requestedPhase === "prep" ? "prep" : "write"
            activeStageId = activePhase === "prep" ? "prep" : "reply"
            activeStageName = activePhase === "prep" ? "Prep" : "Reply"
            activeStageKind = activePhase === "prep" ? "stage" : "reply"
            if (activePhase === "write") {
              wire = rootWire
              requests = writeReqs
            } else {
              wire = null
              requests = prepReqs
              fallbackModelDisplay = {
                model: prepReqs[0]!.model_key,
                connection: prepReqs[0]!.connection_name ?? "unknown",
                kind: "",
                breakpoints: "none"
              }
            }
          }
        }
      }

      const display = wire?.display
      const activeSnapshot = activeSidecar?.snapshot ?? snapshot
      const activeRolloutId = activeSidecar ? activeSidecar.row.id : row.rollout_id
      const activeStatus = activeSidecar ? activeSidecar.row.status : row.status
      const activeStartedAt = activeSidecar ? activeSidecar.row.started_at : row.started_at
      const isReplyView = activeStageKind === "reply" || activePhase === "write"
      const scriptRecord = frozenJavaScript(activeSidecar ? activeSidecar.snapshot : snapshot, saved, {
        background: activeSidecar !== null,
        // Before anything is sent there are no stages to choose from: the one asked for.
        stageId: activeStageId ?? requestedStageId,
        reply: isReplyView || activeStageKind === undefined
      })
      const javaScript = recordedJavaScript(scriptRecord, capturedNames(wire?.toolDeclarations))
      const writeHasTools =
        isReplyView && wire?.toolDeclarations !== undefined && Object.keys(wire.toolDeclarations.definitions).length > 0
      const frozenTools =
        isReplyView && !writeHasTools
          ? []
          : [...(activeSnapshot?.agent?.tools ?? []), ...recordedDefinitions(scriptRecord)]
      let capturedTools = isReplyView && !writeHasTools ? undefined : wire?.toolDeclarations
      // With scripts, the frozen tools aren't what was sent, so nothing is worked out from them. Nor
      // is it for a background stage without a snapshot, whose tools aren't its turn's.
      if (
        !isReplyView &&
        activeSnapshot &&
        activeSidecar?.snapshot !== null &&
        capturedTools === undefined &&
        frozenTools.length > 0 &&
        !usesScripts(javaScript)
      ) {
        const [legacy] = yield* sql<{ transcript_json: string | null }>`
          SELECT transcript_json FROM rollout_payloads WHERE rollout_id = ${activeRolloutId}`
        capturedTools = legacyRequestToolCapture(
          requests.at(-1)?.id ?? "",
          frozenTools,
          legacy?.transcript_json ? (JSON.parse(legacy.transcript_json) as ReadonlyArray<AgentMessage>) : [],
          activeSnapshot.agent?.turnCap,
          activeSnapshot.inputs.model
        )
      }
      const model = activeSnapshot?.inputs.model ?? null
      const toolDeclarations =
        (display || activeStageKind === "stage" || activePhase === "prep" || activePhase === "sidecar") && capturedTools
          ? yield* requestToolDisplay(capturedTools, frozenTools, assembler, model)
          : undefined
      // Captured wire messages are text; their images are the snapshot's, with its estimates.
      const images = wire && activeSnapshot ? wireImages(wire.messages, activeSnapshot.request) : []
      const texts = (wire?.messages ?? []).map((m) => m.content + (m.name ?? ""))
      const extraTexts = wire?.extraMessageText ?? []
      const thinkingEntries = (wire?.messages ?? []).flatMap((m, idx) =>
        m.thinking?.text.trim() ? [{ idx, text: m.thinking.text }] : []
      )
      const builtAt = activeSnapshot?.inputs.now ?? activeStartedAt ?? 0
      const textCounts = yield* textDisplay(
        sql,
        userId,
        model,
        assembler,
        [...texts, ...extraTexts, ...thinkingEntries.map((t) => t.text)],
        builtAt
      )
      const thinkingOffset = texts.length + extraTexts.length
      const thinkingCounts = new Map<number, number>(
        thinkingEntries.map((t, i) => [t.idx, textCounts.counts[thinkingOffset + i] ?? 0])
      )
      const current = new Map<string, { readonly revisionId: string; readonly fresh: boolean }>()
      if (activeSnapshot?.lcm?.selected.length)
        yield* Effect.gen(function* () {
          const { leafSlotId, viewer, viewerAliases } = activeSnapshot.inputs
          const state = yield* stageStateAt(sql, chatId, leafSlotId)
          const assembly = activeSnapshot.agentAssembly
          const stageId = assembly?.stageKind === "stage" ? assembly.stageId : ""
          const context = (yield* stageContexts(sql, userId, state)).find((c) => c.stageId === stageId)
          const persistent = context?.stage.continuity === "persistent" ? context : undefined
          const identities = [...(viewer ? (viewerAliases ?? [viewer]) : []), ...(persistent ? [persistent.token] : [])]
          if ((persistent?.state ?? state).lcm?.enabled)
            for (const summary of (yield* selectSummaryLayer(
              sql,
              userId,
              chatId,
              leafSlotId,
              true,
              identities.length ? { identities } : undefined
            )).summaries)
              current.set(summary.id, summary)
        }).pipe(inFork(sql, chatId, row.fork_id, activeSnapshot.inputs.leafSlotId))
      const separateContext = activeSnapshot ? yield* separateContextOf(sql, activeSnapshot) : undefined
      const messages = display
        ? contextMessages(
            wire!,
            images,
            textCounts.counts,
            (source) => {
              if (!source.summary) return source
              const now = current.get(source.summary.id)
              return {
                ...source,
                summary: {
                  ...source.summary,
                  changed: !now || now.revisionId !== source.summary.revision || (!source.summary.stale && !now.fresh)
                }
              }
            },
            thinkingCounts
          )
        : []
      const messageTokens =
        messages.reduce(
          (n, message) =>
            n + (wire?.toolDeclarations && message.prefill?.protocol === "tool_schema" ? 0 : message.tokens),
          0
        ) + textCounts.counts.slice(texts.length, thinkingOffset).reduce((n, count) => n + count, 0)
      return {
        request: {
          chatId,
          builtAt,
          status: activeStatus,
          type: activeSnapshot?.inputs.type ?? "quiet",
          mode: activeSnapshot?.inputs.mode ?? "layouts",
          capture: display ? "captured" : "unavailable",
          tokenizer: textCounts.tokenizer,
          ...(separateContext ? { separateContext } : {}),
          messages,
          ...(display ? { messageTokens } : {}),
          ...(toolDeclarations ? { toolDeclarations } : {}),
          samplers: display ? { ...wire!.samplers } : {},
          ...(display ?? {
            model: fallbackModelDisplay,
            preset: rootWire?.display?.preset ?? { label: null, scope: "unavailable" },
            issues: []
          }),
          requests: requests.map(inspectorUsageOf)
        } satisfies InspectedRequest,
        ...(javaScript ? { javaScript } : {}),
        ...(activePhase ? { phase: activePhase } : {}),
        ...(phases && phases.length > 1 ? { phases } : {}),
        ...(activeStageId ? { stageId: activeStageId } : {}),
        ...(activeStageName ? { stageName: activeStageName } : {}),
        ...(activeStageKind ? { stageKind: activeStageKind } : {}),
        ...(stages && stages.length > 0 ? { stages } : {})
      }
    })
  const readRun = (
    userId: import("@dreamspan/shared/domain.ts").UserId,
    versionId: VersionId,
    requestedPhase?: SplitPhase,
    requestedStageId?: string
  ) => {
    return Effect.gen(function* () {
      const [row] = yield* sql<{
        chat_id: string
        fork_id: string | null
        slot_id: string
        rollout_id: string
        status: string
        started_at: number | null
        snapshot: string | null
        snapshot_blob: Uint8Array | null
        sent_context_json: string | null
        sent_context_blob: Uint8Array | null
        speaker_pick_json: string | null
      }>`
        SELECT s.chat_id, r.fork_id, v.slot_id, r.id AS rollout_id, r.status, r.started_at,
          p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob,
          p.sent_context_json, p.sent_context_blob, v.speaker_pick_json
        FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
        JOIN rollouts r ON r.id = v.rollout_id JOIN rollout_payloads p ON p.rollout_id = r.id
        WHERE v.id = ${versionId} AND c.owner_user_id = ${userId} AND ${sql.literal(sqlHasSnapshot("p"))}
          AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
      if (!row) return yield* new NotFound({ entity: "context", id: versionId })
      const snapshot = yield* hydratePayloadValue<ContinuousSnapshot>(sql, row.snapshot, row.snapshot_blob)
      if (!snapshot) return yield* new NotFound({ entity: "context", id: versionId })
      const { request, javaScript, phase, phases, stageId, stageName, stageKind, stages } = yield* inspect(
        userId,
        row,
        snapshot,
        requestedPhase,
        requestedStageId
      )
      return new RunContext({
        ...(snapshot.continuity
          ? {
              continuity: {
                ...(snapshot.continuity.parent
                  ? { parentVersionId: snapshot.continuity.parent.versionId as VersionId }
                  : {}),
                ...(snapshot.continuity.reason ? { reason: snapshot.continuity.reason } : {}),
                ...(snapshot.continuity.elided ? { elided: snapshot.continuity.elided } : {})
              }
            }
          : {}),
        slotId: row.slot_id as SlotId,
        versionId,
        ...speakerPickOf(row.speaker_pick_json),
        ...decisionsOffOf(snapshot),
        ...(javaScript ? { javaScript } : {}),
        ...(phase ? { phase } : {}),
        ...(phases ? { phases } : {}),
        ...(stageId ? { stageId } : {}),
        ...(stageName ? { stageName } : {}),
        ...(stageKind ? { stageKind } : {}),
        ...(stages ? { stages } : {}),
        ...request
      })
    }).pipe(query("RunContext"))
  }
  /**
   * A summary's request in the same shape: the rollout that wrote its selected revision (or
   * `revisionId`'s), with what only a summary has. NotFound when nothing was sent for it.
   */
  const readSummaryRun = (
    userId: import("@dreamspan/shared/domain.ts").UserId,
    summaryId: SummaryRunContext["summary"]["summaryId"],
    revisionId: NonNullable<SummaryRunContext["summary"]["revisionId"]> | undefined
  ) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{
        chat_id: string
        fork_id: string | null
        rollout_id: string | null
        status: string
        started_at: number | null
        snapshot: string | null
        snapshot_blob: Uint8Array | null
        sent_context_json: string | null
        sent_context_blob: Uint8Array | null
        attempts: number | null
        target: number | null
        clip_tokens: number | null
        parts: number
      }>`SELECT s.chat_id, r.fork_id, r.id AS rollout_id, r.status, r.started_at,
          p.context_snapshot_json AS snapshot, p.context_snapshot_blob AS snapshot_blob,
          p.sent_context_json, p.sent_context_blob, j.attempts, j.target_token_count AS target, j.clip_tokens,
          (SELECT count(*) FROM summary_parents sp WHERE sp.summary_id = s.id) AS parts
        FROM summaries s JOIN chats c ON c.id = s.chat_id
        LEFT JOIN summary_revisions revision ON revision.id = ${revisionId ?? null} AND revision.summary_id = s.id
        LEFT JOIN rollouts r ON r.id = CASE WHEN ${revisionId ?? null} IS NULL THEN s.rollout_id ELSE revision.rollout_id END
        LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
        LEFT JOIN summarization_jobs j ON j.id = coalesce((SELECT job_id FROM summary_attempts WHERE rollout_id = r.id),
          (SELECT id FROM summarization_jobs WHERE result_summary_id = s.id ORDER BY created_at DESC, id DESC LIMIT 1))
        WHERE s.id = ${summaryId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL
          AND (${revisionId ?? null} IS NULL OR revision.id IS NOT NULL)`
      if (!row || row.rollout_id === null)
        return yield* new NotFound({ entity: "summary request", id: revisionId ?? summaryId })
      const snapshot = yield* hydratePayloadValue<ContinuousSnapshot>(sql, row.snapshot, row.snapshot_blob)
      const { request } = yield* inspect(userId, { ...row, rollout_id: row.rollout_id }, snapshot)
      const summary = yield* readSummary(sql, userId, summaryId).pipe(
        inSummaryFork(sql, userId, summaryId, row.fork_id)
      )
      const ledger = yield* sql<{
        id: string
        purpose: RequestPurpose
        model_key: string
        response_model: string | null
        response: string | null
      }>`SELECT q.id, q.purpose, q.model_key, q.response_model, a.response FROM llm_requests q
        LEFT JOIN summary_responses a ON a.request_id = q.id
        WHERE q.owner_user_id = ${userId} AND q.rollout_id = ${row.rollout_id} ORDER BY q.started_at, q.id`
      const last = ledger.findLast((q) => q.purpose === "summarize" || q.purpose === "condense") ?? ledger.at(-1)
      const attempts = yield* sql<{ n: number }>`SELECT count(*) AS n FROM summary_attempts
        WHERE job_id = (SELECT job_id FROM summary_attempts WHERE rollout_id = ${row.rollout_id})
          AND epoch <= (SELECT epoch FROM summary_attempts WHERE rollout_id = ${row.rollout_id})`
      return new SummaryRunContext({
        ...request,
        summary: {
          summaryId,
          revisionId: revisionId ?? null,
          forkId: row.fork_id as ForkId | null,
          level: summary.level,
          from: summary.from,
          to: summary.to,
          parts: row.parts,
          model: last ? (last.response_model ?? last.model_key) : (request.model?.model ?? null),
          target: snapshot?.summaryAssembly?.instruction?.target ?? row.target,
          clipTokens: snapshot?.summaryJob?.clipTokens ?? row.clip_tokens,
          attempts: attempts[0]?.n || row.attempts,
          responses: ledger.flatMap((q) =>
            q.response === null ? [] : [{ requestId: q.id, ...summaryResponseParts(q.response) }]
          )
        }
      })
    }).pipe(query("SummaryRunContext"))
  const handlers = {
    RunContext: ({ userId, versionId, phase, stageId }) => readRun(userId, versionId, phase, stageId),
    SummaryRunContext: ({ userId, summaryId, revisionId }) => readSummaryRun(userId, summaryId, revisionId),

    // A version's generation requests and those of the versions it continued, followed through
    // `source_version_id`. UNION deduplicates identities, including any cycle. Only roots with requests count:
    // an edit isn't timed by the reply it was made from.
    VersionMetrics: ({ userId, versionIds }) =>
      Effect.gen(function* () {
        const ids = unique(versionIds).slice(0, 200)
        if (ids.length === 0) return []
        const rows = yield* sql<{
          root: string
          status: RequestFigures["status"]
          started_at: number
          first_token_at: number | null
          ended_at: number | null
          output: number | null
          reasoning: number | null
          reasoning_estimated: number
          first_reasoning_at: number | null
          first_reply_at: number | null
          usage_source: RequestFigures["usageSource"]
          input_total: number | null
          input_uncached: number | null
          cache_read: number | null
          cache_write: number | null
          cache_write_long: number | null
          cost: number | null
          cost_currency: string | null
          cost_formula: string | null
          reasoning_rate: number | null
          reported_cost: number | null
          upstream: string | null
          connection_id: string
          connection_name: string | null
          connection_provider: string | null
          connection_kind: string | null
          connection_base_url: string | null
          model_id: string | null
          model_key: string
        }>`
          WITH RECURSIVE chain(root, id) AS (
            SELECT v.id, v.id FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
            WHERE v.id IN ${sql.in(ids)} AND c.owner_user_id = ${userId}
              AND EXISTS (SELECT 1 FROM llm_requests q INDEXED BY llm_requests_version
                WHERE q.version_id = v.id AND q.purpose IN ('generation', 'workshop') AND q.owner_user_id = ${userId})
            UNION
            SELECT chain.root, v.source_version_id FROM chain JOIN versions v ON v.id = chain.id
            WHERE v.source_version_id IS NOT NULL
          )
          SELECT chain.root, q.status, q.started_at, q.first_token_at, q.ended_at, q.output, q.reasoning, q.reasoning_estimated,
            q.first_reasoning_at, q.first_reply_at, q.usage_source, q.input_uncached, q.cache_read, q.cache_write, q.cache_write_long, q.cost, q.cost_currency, q.cost_formula,
            ${recordedPromptTotal(sql, "q.")} AS input_total, json_extract(q.cost_rates_json, '$.reasoning') AS reasoning_rate, q.reported_cost,
            q.upstream, q.connection_id, conn.name AS connection_name, conn.provider AS connection_provider,
            conn.kind AS connection_kind, conn.base_url AS connection_base_url, q.model_id, q.model_key
          FROM chain JOIN llm_requests q INDEXED BY llm_requests_version ON q.version_id = chain.id
            LEFT JOIN connections conn ON conn.id = q.connection_id AND conn.deleted_at IS NULL
          WHERE q.purpose IN ('generation', 'workshop') AND q.owner_user_id = ${userId}
          ORDER BY chain.root, q.started_at, q.id`
        const byVersion = new Map<string, Array<RequestFigures>>()
        for (const row of rows) {
          const target = {
            provider: row.connection_provider,
            kind: row.connection_kind,
            baseUrl: row.connection_base_url
          }
          const router: "unorouter" | "openrouter" | "inferhub" | null =
            row.connection_kind === null
              ? null
              : isUnoRouterTarget(target)
                ? "unorouter"
                : isInferHubTarget(target)
                  ? "inferhub"
                  : isOpenRouterTarget(target)
                    ? "openrouter"
                    : null
          const list = byVersion.get(row.root) ?? []
          list.push({
            status: row.status,
            startedAt: row.started_at,
            firstTokenAt: row.first_token_at,
            endedAt: row.ended_at,
            output: row.output,
            reasoning: row.reasoning,
            reasoningEstimated: row.reasoning_estimated === 1,
            // A row from before these were kept streamed a token but has neither time.
            ...(row.first_token_at !== null && row.first_reasoning_at === null && row.first_reply_at === null
              ? {}
              : { firstReasoningAt: row.first_reasoning_at, firstReplyAt: row.first_reply_at }),
            usageSource: row.usage_source,
            ...(row.input_total === null ? {} : { inputTotal: row.input_total }),
            inputUncached: row.input_uncached,
            cacheRead: row.cache_read,
            cacheWrite: row.cache_write,
            cacheWriteLong: row.cache_write_long,
            // The schema keeps cost, currency and formula set together.
            cost:
              row.cost === null
                ? null
                : {
                    amount: row.cost,
                    currency: row.cost_currency ?? "",
                    formula: row.cost_formula ?? "",
                    ...(row.reasoning_rate === null ? {} : { reasoningRate: row.reasoning_rate })
                  },
            reportedCost: row.reported_cost,
            upstream: row.upstream,
            connectionId: row.connection_id,
            ...(row.connection_name ? { connectionName: row.connection_name } : {}),
            ...(row.connection_kind ? { connectionKind: row.connection_kind } : {}),
            ...(router ? { router } : {}),
            modelId: row.model_id,
            modelKey: row.model_key
          })
          byVersion.set(row.root, list)
        }
        const retryMetaRows = yield* sql<{ id: string; retries_json: string | null }>`
          SELECT v.id, json_extract(t.usage_json, '$.refusalRetries') AS retries_json
          FROM versions v JOIN version_texts t ON t.version_seq = v.seq
            JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
          WHERE v.id IN ${sql.in(ids)} AND c.owner_user_id = ${userId}
            AND json_extract(t.usage_json, '$.refusalRetries') IS NOT NULL`
        type StoredRetry = { versionId: string; swipeNumber: number; model: string; reason: string }
        const retryEntriesByRoot = new Map<string, ReadonlyArray<StoredRetry>>()
        const allRetryVersionIds = new Set<string>()
        for (const row of retryMetaRows) {
          if (!row.retries_json) continue
          try {
            const parsed = JSON.parse(row.retries_json) as unknown
            if (!Array.isArray(parsed) || parsed.length === 0) continue
            const entries = parsed.filter(
              (item): item is StoredRetry =>
                item !== null &&
                typeof item === "object" &&
                typeof (item as StoredRetry).versionId === "string" &&
                typeof (item as StoredRetry).swipeNumber === "number" &&
                typeof (item as StoredRetry).model === "string" &&
                typeof (item as StoredRetry).reason === "string"
            )
            if (entries.length === 0) continue
            retryEntriesByRoot.set(row.id, entries)
            for (const entry of entries) allRetryVersionIds.add(entry.versionId)
          } catch {
            // ignore malformed metadata
          }
        }
        const retryRequestsByVersion = new Map<
          string,
          Array<{ purpose: string; cost: number | null; currency: string | null; usageSource: string; status: string }>
        >()
        if (allRetryVersionIds.size > 0) {
          const retryReqRows = yield* sql<{
            version_id: string
            purpose: string
            cost: number | null
            cost_currency: string | null
            usage_source: string
            status: string
          }>`
            SELECT q.version_id, q.purpose, q.cost, q.cost_currency, q.usage_source, q.status
            FROM llm_requests q
            WHERE q.version_id IN ${sql.in([...allRetryVersionIds])}
              AND q.owner_user_id = ${userId}
              AND q.purpose IN ('generation', 'workshop', 'decision', 'image_gen')
              AND q.ended_at IS NOT NULL`
          for (const row of retryReqRows) {
            const list = retryRequestsByVersion.get(row.version_id) ?? []
            list.push({
              purpose: row.purpose,
              cost: row.cost,
              currency: row.cost_currency,
              usageSource: row.usage_source,
              status: row.status
            })
            retryRequestsByVersion.set(row.version_id, list)
          }
        }
        const sumAmounts = (
          items: ReadonlyArray<{ cost: number | null; currency: string | null }>
        ): Array<CostAmount> => {
          const totals = new Map<string, number>()
          for (const item of items) {
            if (item.cost === null) continue
            const currency = item.currency || "USD"
            totals.set(currency, (totals.get(currency) ?? 0) + item.cost)
          }
          return [...totals].map(([currency, amount]) => ({ amount, currency }))
        }
        const retrySummaryOf = (rootId: string): RefusalRetryCostSummary | undefined => {
          const entries = retryEntriesByRoot.get(rootId)
          if (!entries || entries.length === 0) return undefined
          const allRequests: Array<{ cost: number | null; currency: string | null; usageSource: string }> = []
          const breakdown: Array<RefusalRetryCostAttempt> = []
          let costUnknown = 0
          let costEstimated = false
          for (const entry of entries) {
            const reqs = retryRequestsByVersion.get(entry.versionId) ?? []
            const genReqs = reqs.filter((r) => r.purpose !== "decision")
            const detReqs = reqs.filter((r) => r.purpose === "decision")
            let attemptUnknown = 0
            for (const r of reqs) {
              allRequests.push(r)
              if (r.cost === null) {
                costUnknown++
                attemptUnknown++
              }
              if (r.usageSource === "estimated") costEstimated = true
            }
            breakdown.push({
              versionId: entry.versionId as VersionId,
              swipeNumber: entry.swipeNumber,
              model: entry.model,
              reason: entry.reason,
              costs: sumAmounts(genReqs),
              costUnknown: attemptUnknown,
              detectorCosts: sumAmounts(detReqs)
            })
          }
          return {
            attempts: entries.length,
            costs: sumAmounts(allRequests),
            costUnknown,
            costEstimated,
            breakdown
          }
        }
        const sectionTokensByVersion = new Map<string, number>()
        if (byVersion.size > 0) {
          const sectionRows = yield* sql<{ id: string; reply_sections: string }>`
            SELECT v.id, t.reply_sections
            FROM versions v JOIN version_texts t ON t.version_seq = v.seq
            WHERE v.id IN ${sql.in([...byVersion.keys()])} AND t.reply_sections IS NOT NULL`
          const byEncoding = new Map<LocalEncoding, Array<{ id: string; text: string }>>()
          for (const row of sectionRows) {
            try {
              const parsed = JSON.parse(row.reply_sections) as ReplySections
              const text = sectionsDisplay(parsed)
              if (text.trim() === "") continue
              const modelKey = byVersion.get(row.id)?.at(-1)?.modelKey ?? ""
              const encoding: LocalEncoding = localTextEncoding(modelKey) ?? "o200k_base"
              const bucket = byEncoding.get(encoding) ?? []
              bucket.push({ id: row.id, text })
              byEncoding.set(encoding, bucket)
            } catch {
              // Ignore malformed stored reply_sections.
            }
          }
          for (const [encoding, entries] of byEncoding) {
            const counted = yield* Effect.tryPromise({
              try: () =>
                countTokens(
                  encoding,
                  entries.map((e) => e.text)
                ),
              catch: () => new Error("tokenizer failed")
            }).pipe(Effect.orElseSucceed(() => entries.map((e) => estimateTextTokens(e.text))))
            for (let i = 0; i < entries.length; i++) {
              const tokens = counted[i]
              if (tokens !== undefined && tokens > 0) sectionTokensByVersion.set(entries[i]!.id, tokens)
            }
          }
        }
        return [...byVersion].map(([id, requests]) => {
          const metrics = versionMetricsOf(id as VersionId, requests)
          const refusalRetries = retrySummaryOf(id)
          const replySectionsTokens = sectionTokensByVersion.get(id)
          return {
            ...metrics,
            ...(refusalRetries ? { refusalRetries } : {}),
            ...(replySectionsTokens !== undefined ? { replySectionsTokens } : {})
          }
        })
      }).pipe(query("VersionMetrics")),

    ChatCost: ({ userId, chatId }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql<{ readonly id: string }>`
          SELECT id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
        if (!owned) return yield* new NotFound({ entity: "chat", id: chatId })
        const now = Date.now()
        const hour = 60 * 60 * 1000
        const cut24h = now - 24 * hour
        const cut12h = now - 12 * hour
        const cut6h = now - 6 * hour
        const cut2h = now - 2 * hour
        const cut1h = now - 1 * hour
        const rows = yield* sql<{
          readonly purpose: string
          readonly currency: string
          readonly requests: number
          readonly amount: number
          readonly priced: number
          readonly unpriced: number
          readonly r24h: number
          readonly a24h: number
          readonly p24h: number
          readonly u24h: number
          readonly r12h: number
          readonly a12h: number
          readonly p12h: number
          readonly u12h: number
          readonly r6h: number
          readonly a6h: number
          readonly p6h: number
          readonly u6h: number
          readonly r2h: number
          readonly a2h: number
          readonly p2h: number
          readonly u2h: number
          readonly r1h: number
          readonly a1h: number
          readonly p1h: number
          readonly u1h: number
        }>`
          SELECT q.purpose, coalesce(nullif(q.cost_currency, ''), 'USD') AS currency,
            count(*) AS requests,
            coalesce(sum(CASE WHEN q.cost IS NOT NULL THEN q.cost ELSE 0 END), 0) AS amount,
            sum(CASE WHEN q.cost IS NOT NULL THEN 1 ELSE 0 END) AS priced,
            sum(CASE WHEN q.cost IS NULL THEN 1 ELSE 0 END) AS unpriced,
            sum(CASE WHEN q.ended_at >= ${cut24h} THEN 1 ELSE 0 END) AS r24h,
            coalesce(sum(CASE WHEN q.ended_at >= ${cut24h} AND q.cost IS NOT NULL THEN q.cost ELSE 0 END), 0) AS a24h,
            sum(CASE WHEN q.ended_at >= ${cut24h} AND q.cost IS NOT NULL THEN 1 ELSE 0 END) AS p24h,
            sum(CASE WHEN q.ended_at >= ${cut24h} AND q.cost IS NULL THEN 1 ELSE 0 END) AS u24h,
            sum(CASE WHEN q.ended_at >= ${cut12h} THEN 1 ELSE 0 END) AS r12h,
            coalesce(sum(CASE WHEN q.ended_at >= ${cut12h} AND q.cost IS NOT NULL THEN q.cost ELSE 0 END), 0) AS a12h,
            sum(CASE WHEN q.ended_at >= ${cut12h} AND q.cost IS NOT NULL THEN 1 ELSE 0 END) AS p12h,
            sum(CASE WHEN q.ended_at >= ${cut12h} AND q.cost IS NULL THEN 1 ELSE 0 END) AS u12h,
            sum(CASE WHEN q.ended_at >= ${cut6h} THEN 1 ELSE 0 END) AS r6h,
            coalesce(sum(CASE WHEN q.ended_at >= ${cut6h} AND q.cost IS NOT NULL THEN q.cost ELSE 0 END), 0) AS a6h,
            sum(CASE WHEN q.ended_at >= ${cut6h} AND q.cost IS NOT NULL THEN 1 ELSE 0 END) AS p6h,
            sum(CASE WHEN q.ended_at >= ${cut6h} AND q.cost IS NULL THEN 1 ELSE 0 END) AS u6h,
            sum(CASE WHEN q.ended_at >= ${cut2h} THEN 1 ELSE 0 END) AS r2h,
            coalesce(sum(CASE WHEN q.ended_at >= ${cut2h} AND q.cost IS NOT NULL THEN q.cost ELSE 0 END), 0) AS a2h,
            sum(CASE WHEN q.ended_at >= ${cut2h} AND q.cost IS NOT NULL THEN 1 ELSE 0 END) AS p2h,
            sum(CASE WHEN q.ended_at >= ${cut2h} AND q.cost IS NULL THEN 1 ELSE 0 END) AS u2h,
            sum(CASE WHEN q.ended_at >= ${cut1h} THEN 1 ELSE 0 END) AS r1h,
            coalesce(sum(CASE WHEN q.ended_at >= ${cut1h} AND q.cost IS NOT NULL THEN q.cost ELSE 0 END), 0) AS a1h,
            sum(CASE WHEN q.ended_at >= ${cut1h} AND q.cost IS NOT NULL THEN 1 ELSE 0 END) AS p1h,
            sum(CASE WHEN q.ended_at >= ${cut1h} AND q.cost IS NULL THEN 1 ELSE 0 END) AS u1h
          FROM llm_requests q INDEXED BY llm_requests_chat
          WHERE q.chat_id = ${chatId} AND q.owner_user_id = ${userId} AND q.ended_at IS NOT NULL
          GROUP BY q.purpose, coalesce(nullif(q.cost_currency, ''), 'USD')`
        const totalAmounts = new Map<string, number>()
        const byPurposeMap = new Map<string, { requests: number; unpriced: number; amounts: Map<string, number> }>()
        type WindowAccum = { requests: number; unpriced: number; amounts: Map<string, number> }
        const makeAccum = (): WindowAccum => ({ requests: 0, unpriced: 0, amounts: new Map() })
        const w24h = makeAccum()
        const w12h = makeAccum()
        const w6h = makeAccum()
        const w2h = makeAccum()
        const w1h = makeAccum()
        const addWindow = (
          acc: WindowAccum,
          currency: string,
          requests: number,
          amount: number,
          priced: number,
          unpriced: number
        ) => {
          acc.requests += requests
          acc.unpriced += unpriced
          if (priced > 0) acc.amounts.set(currency, (acc.amounts.get(currency) ?? 0) + amount)
        }
        let totalRequests = 0
        let totalUnpriced = 0
        for (const r of rows) {
          totalRequests += r.requests
          totalUnpriced += r.unpriced
          if (r.priced > 0) totalAmounts.set(r.currency, (totalAmounts.get(r.currency) ?? 0) + r.amount)
          let bucket = byPurposeMap.get(r.purpose)
          if (!bucket) {
            bucket = { requests: 0, unpriced: 0, amounts: new Map() }
            byPurposeMap.set(r.purpose, bucket)
          }
          bucket.requests += r.requests
          bucket.unpriced += r.unpriced
          if (r.priced > 0) bucket.amounts.set(r.currency, (bucket.amounts.get(r.currency) ?? 0) + r.amount)
          addWindow(w24h, r.currency, r.r24h, r.a24h, r.p24h, r.u24h)
          addWindow(w12h, r.currency, r.r12h, r.a12h, r.p12h, r.u12h)
          addWindow(w6h, r.currency, r.r6h, r.a6h, r.p6h, r.u6h)
          addWindow(w2h, r.currency, r.r2h, r.a2h, r.p2h, r.u2h)
          addWindow(w1h, r.currency, r.r1h, r.a1h, r.p1h, r.u1h)
        }
        const toAmounts = (m: Map<string, number>): Array<CostAmount> =>
          [...m].map(([currency, amount]) => ({ currency, amount }))
        return {
          chatId,
          totalRequests,
          amounts: toAmounts(totalAmounts),
          unpriced: totalUnpriced,
          byPurpose: [...byPurposeMap].map(([purpose, b]) => ({
            purpose,
            requests: b.requests,
            amounts: toAmounts(b.amounts),
            unpriced: b.unpriced
          })),
          windows: [
            {
              window: "24h" as const,
              requests: w24h.requests,
              amounts: toAmounts(w24h.amounts),
              unpriced: w24h.unpriced
            },
            {
              window: "12h" as const,
              requests: w12h.requests,
              amounts: toAmounts(w12h.amounts),
              unpriced: w12h.unpriced
            },
            { window: "6h" as const, requests: w6h.requests, amounts: toAmounts(w6h.amounts), unpriced: w6h.unpriced },
            { window: "2h" as const, requests: w2h.requests, amounts: toAmounts(w2h.amounts), unpriced: w2h.unpriced },
            { window: "1h" as const, requests: w1h.requests, amounts: toAmounts(w1h.amounts), unpriced: w1h.unpriced }
          ]
        }
      }).pipe(query("ChatCost"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
  return handlers
})
