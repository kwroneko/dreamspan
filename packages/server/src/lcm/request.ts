import type { Registry } from "../registry.ts"
import type { SummaryInstruction } from "./instructionPolicies.ts"
import { AssemblyFailed } from "../assembler/types.ts"
import { Effect } from "effect"
import { summaryWords } from "@dreamspan/shared/lcmSettings.ts"
import { isReasoningEffort, type ReasoningEffort } from "@dreamspan/shared/modelSettings.ts"
import { claudeThinkingForm } from "../providers/claudeThinking.ts"
import { googleBudget } from "../providers/googleThinking.ts"
import type { AssemblyTransform } from "../assembler/pipeline.ts"
import type { ContextSnapshot, Piece, RequestMessage } from "../assembler/types.ts"
import { DIRECT_INSTRUCTION, TOOL_INSTRUCTION } from "./instructions.ts"
import { applySummaryPrefix } from "./prefix.ts"

const summaryTail = (snapshot: ContextSnapshot): ContextSnapshot => {
  const job = snapshot.summaryJob!
  const request = snapshot.request
  return {
    ...snapshot,
    pieces: [
      ...snapshot.pieces,
      {
        id: "lcm:instruction",
        source: { kind: "assembler", what: "summary instruction" },
        text: job.tail,
        messages: [request.messages.length]
      }
    ],
    request: {
      ...request,
      prefill: null,
      messages: [
        ...request.messages,
        {
          role: "user",
          content: job.tail
        }
      ],
      breakpoints: request.breakpoints.filter((b) => b.reason !== "history")
    }
  }
}

const element = (p: Piece) =>
  p.source.kind === "summary"
    ? `<summary level="${p.source.level}" from="${p.source.from}" to="${p.source.to}">\n${p.text}\n</summary>`
    : p.text

/** Summaries as one block, as our layouts send the layer. */
const block = (pieces: ReadonlyArray<Piece>) => `<summaries>\n${pieces.map(element).join("\n")}\n</summaries>`

/**
 * A summary request without the preset (DESIGN §8; ST's "Raw"): the earlier coverage as
 * continuity, one message per summary, then the material, then the instruction as the final
 * user message (DESIGN §2.2). The material is a level-1 job's messages in their roles, or a
 * condensation's parts as one block. Built from the
 * assembled context, so the chunk is exactly the one the full-preset path would render and clip;
 * nothing of the preset, cards or notes is sent. It shares no prefix with the chat: its own
 * breakpoint after the continuity lets the next chunk read it back, since that chunk's request
 * repeats these messages and adds the new summary after them (one message for all of them would
 * change with every summary, and a provider cache matches whole messages).
 */
const rawSummary = (snapshot: ContextSnapshot): ContextSnapshot => {
  const job = snapshot.summaryJob!
  const request = snapshot.request
  const summaries = snapshot.pieces.flatMap((p, at) => (p.source.kind === "summary" && p.text !== "" ? [at] : []))
  const parts = job.children?.length ?? 0
  const continuity = summaries.slice(0, summaries.length - parts)
  const material = parts ? summaries.slice(-parts) : []
  const messages: Array<RequestMessage> = []
  const placed = new Map<number, Array<number>>()
  const place = (pieces: ReadonlyArray<number>) => {
    messages.push({ role: "user", content: block(pieces.map((at) => snapshot.pieces[at]!)) })
    for (const at of pieces) placed.set(at, [messages.length - 1])
  }
  for (const at of continuity) {
    messages.push({ role: "user", content: element(snapshot.pieces[at]!) })
    placed.set(at, [messages.length - 1])
  }
  const cached = messages.length - 1
  // A message is history when it holds a message piece; its index in the new request.
  const moved = new Map<number, number>()
  if (parts) place(material)
  else
    request.messages.forEach((message, at) => {
      if (snapshot.pieces.some((p) => p.source.kind === "message" && p.messages.includes(at))) {
        moved.set(at, messages.length)
        messages.push(message)
      }
    })
  const instructionAt = messages.length
  messages.push({ role: "user", content: job.tail })
  // Every piece keeps its index (a piece's `parts` name others by it); unsent ones hold no message.
  const pieces: Array<Piece> = [
    ...snapshot.pieces.map((p, at) => ({
      ...p,
      messages: placed.get(at) ?? p.messages.flatMap((i) => (moved.has(i) ? [moved.get(i)!] : []))
    })),
    {
      id: "lcm:instruction",
      source: { kind: "assembler", what: "summary instruction" },
      text: job.tail,
      messages: [instructionAt]
    }
  ]
  const { summaryStart: _start, pinnedStart: _pinnedStart, ...rest } = request
  return {
    ...snapshot,
    pieces,
    request: {
      ...rest,
      prefill: null,
      messages,
      ...(continuity.length ? { summaryStart: 0 } : {}),
      breakpoints: continuity.length ? [{ message: cached, reason: "summary" }] : []
    }
  }
}

/** The request a summary job sends: with the chat's preset and its pinned prefix, or without the preset. */
const summaryRequest = (snapshot: ContextSnapshot): ContextSnapshot => {
  const material = snapshot.summaryJob?.workshopTranscript
  if (material)
    return {
      ...snapshot,
      pieces: [
        {
          id: "workshop-summary:instruction",
          source: { kind: "assembler", what: "Workshop summary instruction" },
          text: snapshot.summaryJob!.tail,
          messages: [0]
        },
        ...material.map((m, n) => ({
          id: `workshop-transcript:${n}`,
          source: { kind: "assembler" as const, what: `Workshop transcript ${n + 1}` },
          text: m.content,
          messages: [n + 1]
        }))
      ],
      request: {
        ...snapshot.request,
        prefill: null,
        breakpoints: [],
        messages: [{ role: "system", content: snapshot.summaryJob!.tail }, ...material]
      }
    }
  return snapshot.summaryJob?.withPreset === false
    ? rawSummary(snapshot)
    : summaryTail(applySummaryPrefix(snapshot, snapshot.summaryJob?.prefix))
}

/** A message's opening words, on one line, to name it in the instruction. */
const opening = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim()
  const words = flat.split(" ").slice(0, 8).join(" ")
  const short = words.length > 60 ? words.slice(0, 60).trimEnd() : words
  return `"${short.replace(/"/g, "'")}${short.length < flat.length ? "…" : ""}"`
}

/**
 * Which messages a level-1 summary covers, said after the instruction (DESIGN §8 [P]): the full
 * preset puts the cards, the setting and earlier summaries before the chunk, and an instruction
 * to summarize "the story so far" otherwise reads them as material. The chunk's messages are sent
 * as the chat sends them (they share its cache), so they are named by their opening words.
 */
const chunkScope = (snapshot: ContextSnapshot) => {
  // As sent: with the speaker's name where the preset puts names in the content, and after scripts.
  const sentText = (piece: Piece, at: number) => {
    const content = snapshot.request.messages[at]?.content ?? ""
    const found = piece.text === "" ? -1 : content.indexOf(piece.text)
    if (found >= 0) return content.slice(content.lastIndexOf("\n", found - 1) + 1)
    const shared = snapshot.pieces.some((q) => q !== piece && q.text !== "" && q.messages.includes(at))
    return !shared && content.trim() !== "" ? content : piece.text
  }
  const sent = snapshot.pieces
    .filter((p) => p.source.kind === "message" && p.messages.length > 0 && p.text.trim() !== "")
    .map((p) => {
      const at = Math.min(...p.messages)
      return { version: (p.source as { version: string }).version, at, text: sentText(p, at) }
    })
    .sort((a, b) => a.at - b.at)
  const versions = [...new Set(sent.map((p) => p.version))]
  if (!versions.length) return ""
  const first = sent.find((p) => p.version === versions[0])!,
    last = sent.findLast((p) => p.version === versions.at(-1))!
  const earlier = snapshot.pieces.some((p) => p.source.kind === "summary" && p.text !== "")
  const one = versions.length === 1
  const after = earlier ? " after the last summary" : ""
  const span = one
    ? `only the one chat message${after}, the one beginning ${opening(first.text)}`
    : `only the ${versions.length} chat messages${after}, from the one beginning ${opening(first.text)} to the one beginning ${opening(last.text)}`
  // Without the preset only earlier summaries come before the chunk.
  const before =
    snapshot.summaryJob?.withPreset !== false
      ? `instructions, character descriptions, background${earlier ? ", earlier summaries" : ""}`
      : earlier
        ? "earlier summaries"
        : ""
  return (
    `\nSummarize ${span}.` +
    (before ? ` Everything before ${one ? "it" : "them"} (${before}) is reference: don't summarize or restate it.` : "")
  )
}

/**
 * The thinking tokens each reasoning level is given room for: pi-ai's thinking budgets for the
 * levels it has budgets for (`DEFAULT_THINKING_BUDGETS`, what the provider layer sends a
 * budget-based model for them), doubling for each level above. Effort-based models have no
 * budget to read, so they get the budget of the same level.
 */
export const THINKING_TOKENS: Readonly<Record<ReasoningEffort, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 65536
}

/**
 * How many tokens a summary request's thinking may take inside its output limit, from the
 * reasoning the provider layer sends (assembler/wire.ts `providerRequest`; providers/*):
 * - none for a model known not to reason (or, on a snapshot without the mapping, with no level);
 * - none for a budget-based model on Anthropic Messages (`claudeThinkingForm` null: older Claude
 *   models and other models on that API) or a budget-based Claude model on Bedrock: pi-ai adds
 *   the thinking budget to max_tokens itself (`adjustMaxTokensForThinking`), and with no level
 *   set sends no thinking;
 * - a Gemini 2.5 model: its level's budget as google.ts sends it (`googleBudget`), and with no
 *   level set thinking is off; Gemini 4 gets at least medium room and defaults to high; other Gemini
 *   level models with no level get their lowest level (minimal's tokens);
 * - every other reasoning model counts its thinking inside the output limit (Anthropic adaptive
 *   thinking: effort, max_tokens untouched; OpenAI Chat and Responses: reasoning tokens count in
 *   `max_completion_tokens`/`max_output_tokens`; Gemini level models: `maxOutputTokens` includes
 *   thought tokens): the level's tokens, and with no level set the provider's default level
 *   (Anthropic and Gemini high, OpenAI and others medium).
 */
export const thinkingAllowance = (model: ContextSnapshot["inputs"]["model"]): number => {
  if (!model) return 0
  const level = model.settings?.samplers?.reasoning_effort
  const set = isReasoningEffort(level) ? level : null
  if (model.mapping ? !model.mapping.reasoning : set === null) return 0
  const key = model.catalogKey ?? model.key
  // A Gemini 4 summary hit the 2,524-token limit with only ~96 visible tokens.
  // Reserve room for that on native and routed requests without changing the effort sent.
  if ([model.key, key].some((id) => /(?:^|[-./:_])gemini-4-/i.test(id)))
    return Math.max(THINKING_TOKENS.medium, THINKING_TOKENS[set ?? "high"])
  // pi-ai sends Anthropic Messages adaptive thinking only where the model takes it (the forms
  // claudeThinking.ts knows), otherwise a budget it adds itself; on Bedrock, budgets are Claude's.
  const adaptive = claudeThinkingForm(key) !== null
  if (model.api === "anthropic-messages") return adaptive ? THINKING_TOKENS[set ?? "high"] : 0
  if (model.api === "bedrock-converse-stream")
    return /claude/i.test(key) && !adaptive ? 0 : THINKING_TOKENS[set ?? "high"]
  if (model.api === "google-generative-ai") {
    // Gemini 2.5 takes budgets for minimal to high (higher levels clamp to high).
    const budgeted = googleBudget(key, "high") > 0
    if (set === null) return budgeted ? 0 : THINKING_TOKENS.minimal
    const budget = googleBudget(key, set === "xhigh" || set === "max" ? "high" : set)
    return budget > 0 ? budget : THINKING_TOKENS[set]
  }
  return THINKING_TOKENS[set ?? "medium"]
}

/**
 * The thinking a summary request is expected to use when nothing has been measured yet, as a
 * share of its room: an eighth of each level's tokens (256 at low, 2,048 at high, 8,192 at max).
 * A summary takes far less thinking than its room allows; the room is the worst case.
 */
const EXPECTED_THINKING_SHARE = 1 / 8

/**
 * The thinking tokens a summary request with this model is expected to return, for the backfill
 * estimate: the average the ledger measured for the model's recent summaries (`measured`) when
 * there is one, else `EXPECTED_THINKING_SHARE` of its room (`thinkingAllowance`); for a
 * budget-based Claude model, whose budget pi-ai adds, the share of its level's tokens. None when
 * the model doesn't think at this setting.
 */
export const expectedThinking = (model: ContextSnapshot["inputs"]["model"], measured: number | null) => {
  if (!model) return { tokens: 0, measured: false }
  const level = model.settings?.samplers?.reasoning_effort
  const set = isReasoningEffort(level) ? level : null
  const room =
    thinkingAllowance(model) || (set !== null && model.mapping?.reasoning !== false ? THINKING_TOKENS[set] : 0)
  if (room === 0) return { tokens: 0, measured: false }
  if (measured !== null && Number.isFinite(measured) && measured >= 0)
    return { tokens: Math.min(room, Math.round(measured)), measured: true }
  return { tokens: Math.round(room * EXPECTED_THINKING_SHARE), measured: false }
}

/** The output a summary of `target` tokens is given for itself, thinking aside: 2.5 times the target. */
export const summaryAllowance = (target: number) => Math.ceil(target * 2.5)

/**
 * The output a summary may use: its own allowance (`summaryAllowance`), and room for the
 * model's thinking on top (`thinkingAllowance`), since providers count reasoning in the same
 * limit (with the allowance alone, thinking used it up and every summary stopped at the limit,
 * cut short); within the model's output limit. Fitted to the context afterwards
 * (`fitSummaryOutput`), as planning fits it (`plannedSummaryOutput`). A reply text longer than
 * the allowance is still clipped and kept as cut short by the summarizer.
 */
export const summaryOutput = (snapshot: ContextSnapshot, target: number) => {
  const allowance = summaryAllowance(target)
  const model = snapshot.inputs.model
  const thinking = thinkingAllowance(model)
  if (!model || thinking === 0) return allowance
  return Math.max(allowance, Math.min(allowance + thinking, model.maxOutput ?? Infinity))
}

/** The registered default owns instruction rendering, prefix reuse and raw/full shaping. */
export const makeSummaryRequestTransform = (instructions: Registry<SummaryInstruction>): AssemblyTransform => ({
  id: "summary-request",
  run: (snapshot, request) =>
    Effect.gen(function* () {
      if (!snapshot.summaryJob) return snapshot
      const job = snapshot.summaryJob
      const instruction = request.summaryInstruction
      if (instruction) {
        const id = job.workshop || job.workshopTranscript ? "workshop" : job.children?.length ? "condensation" : "leaf"
        const policy = instructions.get(id)
        if (!policy && instruction.base === undefined)
          return yield* new AssemblyFailed({
            reason: "invalid_document",
            message: `Summary instruction ${id} is unavailable.`
          })
        const text = instruction.base ?? policy!.render({ job, ...instruction })
        snapshot = {
          ...snapshot,
          ...(snapshot.summaryAssembly
            ? { summaryAssembly: { ...snapshot.summaryAssembly, instruction: { ...instruction, base: text } } }
            : {}),
          summaryJob: {
            ...job,
            tail:
              text.replace(/\{\{words\}\}/gi, String(summaryWords(instruction.target))) +
              (id === "leaf" ? chunkScope(snapshot) : "") +
              (instruction.output ?? (job.style === "tool" ? TOOL_INSTRUCTION : DIRECT_INSTRUCTION))
          },
          request: {
            ...snapshot.request,
            samplers: { ...snapshot.request.samplers, max_tokens: summaryOutput(snapshot, instruction.target) }
          }
        }
      }
      return summaryRequest(snapshot)
    })
})
