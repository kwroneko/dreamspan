// Universal branch-causal working context (spec/AGENTIC-RP.md §4): pin retrieved excerpts from
// any read tool (by `call_id` with zero copy tokens) or explicit snippets into a budgeted,
// tail-injected `<working_context>` block that persists across turns and reverts on swipe.
import { Type } from "@earendil-works/pi-ai"
import { resolveAgentSettings } from "@dreamspan/shared/agentDefaults.ts"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { foldState, MAX_WORKING_PINS, type WorkingPin } from "@dreamspan/shared/state.ts"
import { approxPinTokens } from "@dreamspan/shared/workingContext.ts"
import { Effect } from "effect"
import { savedToolResult, toolDataBody } from "../toolData.ts"
import type { RolloutTool, ToolContext } from "../tools.ts"
import { safely } from "./history.ts"

const MAX_PIN_CHARS = 32_000

const countPinTokens = (context: ToolContext, text: string) =>
  context.countTokens
    ? context.countTokens(text).pipe(Effect.orElseSucceed(() => approxPinTokens(text)))
    : Effect.succeed(approxPinTokens(text))

const sanitizePinId = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48)

const nextPinId = (existing: ReadonlyArray<WorkingPin>): string => {
  const used = new Set(existing.map((p) => p.id))
  for (let i = 1; i <= 9999; i++) {
    const candidate = `p${i}`
    if (!used.has(candidate)) return candidate
  }
  return `p_${Date.now()}`
}

const extractFromTranscript = (
  context: ToolContext,
  callId: string,
  offset = 0,
  maxChars = MAX_PIN_CHARS
):
  | { readonly ok: true; readonly content: string; readonly source: string; readonly truncated: boolean }
  | { readonly ok: false; readonly error: string } => {
  const transcript = context.transcript?.() ?? []
  const found = transcript.find((m) => m.role === "toolResult" && m.toolCallId === callId) as
    | {
        readonly toolName: string
        readonly isError?: boolean
        readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>
      }
    | undefined
  if (!found)
    return {
      ok: false,
      error: `No tool result in this reply has call_id "${callId}". Pass a call_id from a tool you already ran in this reply, or provide content directly.`
    }
  if (found.isError)
    return { ok: false, error: `Tool call "${callId}" (${found.toolName}) returned an error and cannot be pinned.` }
  const parts = found.content.flatMap((p) => (p.type === "text" && p.text ? [p.text] : []))
  const [first = "", ...rest] = parts
  const raw = (toolDataBody(first) + rest.join("")).trim()
  if (!raw) return { ok: false, error: `Tool call "${callId}" (${found.toolName}) returned empty text.` }
  const start = Math.max(0, offset)
  if (start >= raw.length)
    return { ok: false, error: `Offset ${start} is past the end of that tool result (${raw.length} characters).` }
  const limit = Math.max(1, Math.min(MAX_PIN_CHARS, maxChars))
  const sliced = raw.slice(start, start + limit)
  return {
    ok: true,
    content: sliced,
    source: found.toolName,
    truncated: start + limit < raw.length
  }
}

export const pinContext: RolloutTool<{
  readonly title: string
  readonly call_id?: string
  readonly content?: string
  readonly id?: string
  readonly replace?: ReadonlyArray<string>
  readonly offset?: number
  readonly max_chars?: number
}> = {
  source: import.meta.url,
  id: "pin_context",
  label: "Pinned working reference",
  explanation: "Pin retrieved excerpts into working context across turns",
  effect: "chat_state",
  description:
    "Pins a retrieved reference excerpt into your branch-causal <working_context> tail block so it stays visible on future turns (reverted automatically on swipe). Prefer passing call_id from a read/MCP/file/helper tool you just called (zero copy tokens!), or provide content directly. Use replace=[...] to swap out stale pins atomically when moving to a new room, encounter, or topic.",
  parameters: Type.Object({
    title: Type.String({
      description: "Short descriptive label, e.g. 'CoS p.125-127: Old Bonegrinder' or 'Goblin Boss'."
    }),
    call_id: Type.Optional(
      Type.String({
        description: "Tool call ID from this reply whose result text should be pinned directly without copying."
      })
    ),
    content: Type.Optional(Type.String({ description: "Explicit text to pin (use when not pinning from a call_id)." })),
    id: Type.Optional(
      Type.String({ description: "Optional short stable pin ID (e.g. 'room_14'); auto-assigned if omitted." })
    ),
    replace: Type.Optional(
      Type.Array(Type.String(), {
        description: "Existing pin IDs to unpin atomically in this same call (great for swapping scenes)."
      })
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, description: "With call_id: character offset into the tool result to start pinning." })
    ),
    max_chars: Type.Optional(
      Type.Integer({ minimum: 100, maximum: MAX_PIN_CHARS, description: "With call_id: max characters to pin." })
    )
  }),
  summarize: ({ title }) => `“${title}”`,
  execute: (context, args) =>
    safely(
      "pin_context",
      Effect.gen(function* () {
        const title = args.title.trim().slice(0, 200)
        if (!title) return { text: "Give the pinned reference a title.", isError: true }

        let content: string
        let source: string | undefined
        let truncated = false
        if (args.call_id !== undefined && args.call_id.trim() !== "") {
          const extracted = extractFromTranscript(
            context,
            args.call_id.trim(),
            args.offset ?? 0,
            args.max_chars ?? MAX_PIN_CHARS
          )
          if (!extracted.ok) return { text: extracted.error, isError: true }
          content = extracted.content
          source = extracted.source
          truncated = extracted.truncated
        } else if (args.content !== undefined && args.content.trim() !== "") {
          if (args.content.length > MAX_PIN_CHARS)
            return { text: `Pinned content holds at most ${MAX_PIN_CHARS} characters.`, isError: true }
          content = args.content.trim()
        } else {
          return { text: "Provide either call_id (from a tool result in this reply) or content.", isError: true }
        }

        const events = yield* context.reader.StateEventsAt({
          userId: context.userId,
          chatId: context.chatId,
          forkId: context.forkId,
          slotId: context.slotId
        })
        const state = foldState(events)
        const currentPins = state.workingPins ?? []
        const presetBinding = state.presetBindings[""]
        const presetDefaults = yield* context.reader
          .GetPresetAgentDefaults({
            userId: context.userId,
            binding: presetBinding
              ? {
                  ...(presetBinding.ref === undefined ? {} : { ref: presetBinding.ref as RefId }),
                  ...(presetBinding.revision === undefined ? {} : { revision: presetBinding.revision as RevisionId })
                }
              : null
          })
          .pipe(Effect.orElseSucceed(() => null))
        const budget = resolveAgentSettings(state, presetDefaults).workingBudget
        const replaceSet = new Set((args.replace ?? []).map((id) => id.trim()).filter(Boolean))

        const pinId = args.id ? sanitizePinId(args.id) : nextPinId(currentPins)
        if (!pinId) return { text: "Pin id must contain letters or numbers.", isError: true }

        const keptPins = currentPins.filter((p) => !replaceSet.has(p.id) && p.id !== pinId)
        if (keptPins.length >= MAX_WORKING_PINS) {
          return {
            text: `Working context holds at most ${MAX_WORKING_PINS} pins. Unpin stale items or pass replace: [...] first.`,
            isError: true
          }
        }

        const newTokens = yield* countPinTokens(context, content)
        const keptSizes = yield* Effect.forEach(keptPins, (pin) =>
          countPinTokens(context, pin.content).pipe(Effect.map((tokens) => ({ pin, tokens })))
        )
        const keptTotal = keptSizes.reduce((sum, entry) => sum + entry.tokens, 0)
        if (keptTotal + newTokens > budget) {
          const listing = keptSizes
            .map(({ pin, tokens }) => `- ${pin.id}: “${pin.title}” (${tokens} tokens)`)
            .join("\n")
          return {
            text:
              `Working context budget exceeded: this pin needs ~${newTokens} tokens, plus ${keptTotal} already pinned (budget: ${budget} tokens).` +
              (listing
                ? `\nCurrent pins:\n${listing}\nPass replace: ["<id>"] to swap stale pins out, or trim with max_chars.`
                : "\nTrim the excerpt with max_chars to fit within the budget."),
            isError: true
          }
        }

        const slot = context.leafSlotId
          ? yield* context.reader
              .GetSlot({ userId: context.userId, slotId: context.leafSlotId, forkId: context.forkId })
              .pipe(Effect.orElseSucceed(() => null))
          : null
        const pinnedAtDepth = slot ? slot.entry.depth + 1 : 1

        const pin: WorkingPin = {
          id: pinId,
          title,
          content,
          ...(source ? { source } : {}),
          pinnedAtDepth
        }

        const stateEvents = [
          ...[...replaceSet]
            .filter((id) => id !== pinId && currentPins.some((p) => p.id === id))
            .map((id) => ({
              key: "agent.working_unpin" as const,
              value: { id }
            })),
          { key: "agent.working_pin" as const, value: pin }
        ]

        const summary = `Pinned “${title}” as ${pinId} (~${newTokens} tokens; ${keptTotal + newTokens}/${budget} used${
          replaceSet.size ? `; replaced ${[...replaceSet].join(", ")}` : ""
        }${truncated ? "; clipped to max_chars" : ""}).`

        const { result } = yield* context.writer.ApplyRolloutEffect({
          userId: context.userId,
          rolloutId: context.rolloutId,
          toolCallId: context.toolCallId,
          events: stateEvents,
          result: savedToolResult(context, summary)
        })
        return { text: result }
      })
    )
}

export const unpinContext: RolloutTool<{
  readonly ids?: ReadonlyArray<string>
  readonly all?: boolean
}> = {
  source: import.meta.url,
  id: "unpin_context",
  label: "Unpinned working reference",
  explanation: "Unpin stale excerpts from working context",
  effect: "chat_state",
  description:
    "Removes one or more pinned working references (by their ids from <working_context>) or clears all of them with all=true when moving to a new scene.",
  parameters: Type.Object({
    ids: Type.Optional(Type.Array(Type.String(), { description: "Pin IDs to remove, e.g. ['p1', 'p2']." })),
    all: Type.Optional(Type.Boolean({ description: "True to clear all pinned working references." }))
  }),
  summarize: ({ ids, all }) => (all ? "all pins" : (ids ?? []).join(", ") || "pins"),
  execute: (context, args) =>
    safely(
      "unpin_context",
      Effect.gen(function* () {
        if (args.all !== true && (!args.ids || args.ids.length === 0))
          return { text: "Give ids to unpin, or pass all: true.", isError: true }

        const events = yield* context.reader.StateEventsAt({
          userId: context.userId,
          chatId: context.chatId,
          forkId: context.forkId,
          slotId: context.slotId
        })
        const currentPins = foldState(events).workingPins ?? []
        if (currentPins.length === 0) return { text: "Working context is already empty." }

        if (args.all === true) {
          const { result } = yield* context.writer.ApplyRolloutEffect({
            userId: context.userId,
            rolloutId: context.rolloutId,
            toolCallId: context.toolCallId,
            events: [{ key: "agent.working_unpin", value: { all: true } }],
            result: savedToolResult(context, `Cleared all ${currentPins.length} pinned working reference(s).`)
          })
          return { text: result }
        }

        const wanted = [...new Set((args.ids ?? []).map((id) => id.trim()).filter(Boolean))]
        const existingIds = new Set(currentPins.map((p) => p.id))
        const matched = wanted.filter((id) => existingIds.has(id))
        if (matched.length === 0)
          return {
            text: `None of those pin IDs exist. Active pins: ${currentPins.map((p) => `${p.id} (“${p.title}”)`).join(", ")}.`,
            isError: true
          }

        const { result } = yield* context.writer.ApplyRolloutEffect({
          userId: context.userId,
          rolloutId: context.rolloutId,
          toolCallId: context.toolCallId,
          events: matched.map((id) => ({ key: "agent.working_unpin" as const, value: { id } })),
          result: savedToolResult(context, `Unpinned ${matched.join(", ")}.`)
        })
        return { text: result }
      })
    )
}
