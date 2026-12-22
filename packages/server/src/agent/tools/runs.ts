import { createHash } from "node:crypto"
import { toolDataBody, toolDataPage, TOOL_RESULT_CHARS } from "../toolData.ts"
// Read a message's tool results from the run that wrote it (spec/WORKSHOP-CONTEXT.md §3.2).
// Causal: only messages on the path before the one being generated, each cut at its own post.
import { Type } from "@earendil-works/pi-ai"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { isDeepStrictEqual } from "node:util"
import type { StoryAt, VersionId } from "@dreamspan/shared/chat.ts"
import { STRETCH_VIEW } from "@dreamspan/shared/knowledge.ts"
import { Effect } from "effect"
import { activeRunSummaries } from "../compaction.ts"
import { storyReadStamp } from "../continuity.ts"
import { recoveryTarget, resultCursor, resultRefOf } from "../resultRecovery.ts"
import { placedSteps } from "../steps.ts"
import { attachedStory } from "../storyReadScope.ts"
import {
  type FrozenTool,
  type NextArguments,
  parallelRead,
  type RolloutTool,
  type ToolContext,
  type ToolOutput
} from "../tools.ts"
import { historyTools, safely } from "./history.ts"

const tokensOf = (text: string) => Math.ceil(text.length / 4)

const toolSteps = (
  transcript: ReadonlyArray<AgentMessage>,
  tools: ReadonlyArray<FrozenTool>,
  final: boolean,
  versionId?: VersionId
) =>
  placedSteps(transcript, tools, final, versionId)
    .flatMap(({ step, resultIndex }) => {
      if (step.kind !== "tool") return []
      const result = resultIndex === undefined ? undefined : transcript[resultIndex]
      const ref = result?.role === "toolResult" ? resultRefOf(result.details) : undefined
      return [{ ...step, ref }]
    })
    .map((step, at) => ({ ...step, n: at + 1 }))

/** One message's tool steps, numbered from 1, with their results, from its stored run. */
const messageSteps = (context: ToolContext, versionId: VersionId) =>
  Effect.gen(function* () {
    const material = yield* context.reader.RolloutMaterial({ userId: context.userId, versionId }).pipe(Effect.option)
    if (material._tag === "None" || !material.value.transcript) return null
    const frozen = JSON.parse(material.value.snapshot) as {
      agent?: { tools: ReadonlyArray<FrozenTool> }
      storyAt?: StoryAt
      storyStamp?: string | null
    }
    const transcript = JSON.parse(material.value.transcript) as Array<AgentMessage>
    return {
      storyAt: frozen.storyAt,
      storyStamp: frozen.storyStamp,
      steps: toolSteps(transcript, frozen.agent?.tools ?? [], material.value.status !== "running", versionId)
    }
  })

const STORY_WITHHELD =
  "(Story text from another position or an older version of the story: read it again with read_story or search_story, which read it where the user's tab shows it now.)"

/**
 * A side chat reads its story only at the request's position (spec/WORKSHOP.md §4). An earlier
 * run's story reads come back only when it read at this same position of the unchanged story, as
 * a carried request keeps them (continuity's check); otherwise they're withheld.
 */
const storyReadsStand = (
  context: ToolContext,
  run: { readonly storyAt: StoryAt | undefined; readonly storyStamp: string | null | undefined }
) =>
  Effect.gen(function* () {
    if ((yield* attachedStory(context)) === undefined) return true
    if (context.storyAt === undefined || !isDeepStrictEqual(run.storyAt, context.storyAt)) return false
    const now = yield* storyReadStamp(context.reader, context.userId, context.storyAt)
    return typeof now === "string" && run.storyStamp === now
  })

type RunStep = ReturnType<typeof toolSteps>[number]

/** A step's original text: its call, arguments and result, one after the other. */
const stepContent = (s: RunStep, legacy = false) => {
  const result = s.result ?? "(no result)"
  const body = legacy ? result : toolDataBody(result)
  const args = `${JSON.stringify({ call: s.id, tool: s.tool })}\n`
  const before = `${args}${JSON.stringify(s.args)}\n`
  return { content: before + body, argsAt: args.length, resultAt: before.length }
}

/** The part of one step a page shows, as offsets into its content. */
interface ShownStep extends ReturnType<typeof stepContent> {
  readonly step: RunStep
  readonly start: number
  readonly end: number
}

/** What a script gets of `read_run` (spec/JAVASCRIPT.md §4): the shown steps apart, unquoted. */
interface RunData {
  readonly message: number
  readonly steps: ReadonlyArray<{
    readonly step: number
    readonly call: string
    readonly tool: string
    readonly failed?: true
    /** Where this page's part starts and ends in the step's text, and that text's length. */
    readonly offset: number
    readonly end: number
    readonly characters: number
    /** The parts of the arguments (JSON text) and of the result on this page. */
    readonly arguments?: string
    readonly result?: string
  }>
  /** Chosen steps after the last one here. */
  readonly leftOut: number
}

/**
 * The page a direct call shows, for scripts. The steps chosen are one text with a blank line
 * between them, and `plain.text` is the next piece of it, so the pages joined give it back.
 */
const forScripts = (
  message: number,
  shown: ReadonlyArray<ShownStep>,
  leftOut: number,
  next: NextArguments | undefined
): Pick<ToolOutput, "plain" | "data" | "truncated"> => {
  const last = shown.at(-1)
  const text = shown.map(({ content, start, end }) => content.slice(start, end)).join("\n\n")
  const data: RunData = {
    message,
    steps: shown.map(({ step, content, argsAt, resultAt, start, end }) => ({
      step: step.n,
      call: step.id,
      tool: step.tool,
      ...(step.status === "error" ? { failed: true as const } : {}),
      offset: start,
      end,
      characters: content.length,
      ...(start < resultAt - 1 && end > argsAt
        ? { arguments: content.slice(Math.max(start, argsAt), Math.min(end, resultAt - 1)) }
        : {}),
      ...(end > resultAt || end === content.length ? { result: content.slice(Math.max(start, resultAt), end) } : {})
    })),
    leftOut
  }
  return {
    plain: {
      text: leftOut > 0 && last?.end === last?.content.length ? `${text}\n\n` : text,
      ...(next ? { next } : {})
    },
    data,
    ...(next ? { truncated: true as const } : {})
  }
}

const RUN_DATA =
  "{message, steps:[{step, call, tool, failed?, offset, end, characters, arguments?:string, result?:string}], leftOut:number}"

/**
 * A page cursor's parts: v1 and v2 read on in their step, v4 through the step numbered `through`.
 * Its `stamp` is the digest of the step and, for v4, of the selection.
 */
const pageCursor = (call: string | undefined) => {
  const match = call?.match(/^page:(?:(v[12]):(\d+):(\d+)|(v4(?:-call)?):(\d+):(\d+):(\d+)):([a-f0-9]{24})$/)
  if (!match) return undefined
  const [, single, step, offset, onward, first, at, through, stamp] = match
  return {
    version: single ?? onward!,
    step: Number(step ?? first),
    offset: Number(offset ?? at),
    through: through === undefined ? undefined : Number(through),
    stamp: stamp!
  }
}

const readRun: RolloutTool<{
  readonly message: number
  readonly call?: string
  readonly query?: string
  readonly from_step?: number
  readonly max_tokens?: number
}> = {
  source: import.meta.url,
  id: "read_run",
  storyRead: "conversation",
  label: "Read earlier steps",
  explanation: "Read the tool calls and results behind an earlier message",
  effect: "read",
  description:
    "Reads the tool calls an earlier message of yours made, with their arguments and results, from the run that wrote it. Use it when a result was left out to save room, or to check what an earlier lookup returned, instead of looking it up again. Give the message's number and optionally a call id or search words. Copy result references and page cursors exactly, with message 0 even in later replies. For older notices without a call reference, open the original message by number.",
  parameters: Type.Object({
    message: Type.Integer({
      minimum: 0,
      description: "The earlier message number, or 0 for steps of this run (including summarized results)."
    }),
    call: Type.Optional(Type.String({ description: "A result reference, page cursor or tool call id." })),
    query: Type.Optional(Type.String({ description: "Only steps whose arguments or result contain all these words." })),
    from_step: Type.Optional(Type.Integer({ minimum: 1, description: "Start at this step number." })),
    max_tokens: Type.Optional(Type.Integer({ minimum: 200, maximum: 8000, description: "At most this much (2000)." }))
  }),
  returns: `${RUN_DATA}; arguments (JSON text) and result hold this page's part`,
  summarize: ({ message }) => `Message ${message}`,
  execute: (context, { message, call, query, from_step = 1, max_tokens = 2000 }) =>
    safely(
      "read_run",
      Effect.gen(function* () {
        const target = context.formatResult && message === 0 && call ? recoveryTarget(call) : null
        const version =
          message > 0 && Number.isSafeInteger(message) && context.leafSlotId !== null
            ? yield* context.reader.ReadPathVersionAt({
                userId: context.userId,
                chatId: context.chatId,
                forkId: context.forkId,
                leafSlotId: context.leafSlotId,
                position: message - 1
              })
            : null
        if (message !== 0 && version === null)
          return { text: `Message ${message} isn't one of the earlier messages.`, isError: true }
        // A separate context's character reads only its own runs (spec/CHARACTER-CONTEXT.md §9.2). A
        // stretch view (spec/THREADS.md §7.3: the whole path with a character speaking) isn't one:
        // it filters only a separate join's stretch, and the workshops this tool is offered in have
        // no joins, as the history tools read a stretch view whole where no separate join is on it.
        const readable = (v: NonNullable<typeof version>) =>
          context.viewers === null ||
          context.viewers.includes(STRETCH_VIEW) ||
          context.viewers.includes(v.speakerEntityId ?? "")
        if (version && !readable(version))
          return { text: `Message ${message}'s steps aren't yours to read.`, isError: true }
        let run =
          message === 0 && context.transcript
            ? {
                storyAt: context.storyAt,
                storyStamp: context.storyAt
                  ? yield* storyReadStamp(context.reader, context.userId, context.storyAt)
                  : undefined,
                steps: toolSteps(context.transcript(), context.offer?.tools ?? [], false)
              }
            : version
              ? yield* messageSteps(context, version.id)
              : null
        if (target && !run?.steps.some((step) => step.ref === target.ref)) {
          // A run can post several messages. Each selected version exposes only its own slice.
          // A Resume may retain that exact result in a new version of the same slot.
          run = null
          if (context.leafSlotId !== null) {
            const versions = yield* context.reader.ReadPathRunVersions({
              userId: context.userId,
              chatId: context.chatId,
              forkId: context.forkId,
              leafSlotId: context.leafSlotId,
              rolloutId: target.rolloutId
            })
            for (const candidate of versions) {
              if (!readable(candidate)) continue
              const prior = yield* messageSteps(context, candidate.id)
              if (prior?.steps.some((step) => step.ref === target.ref)) {
                run = prior
                break
              }
            }
          }
          if (!run) return { text: "That result isn't available on this path.", isError: true }
        }
        if (run === null || run.steps.length === 0)
          return {
            text: `Message ${message} was written without tool calls.`,
            data: { message, steps: [], leftOut: 0 } satisfies RunData
          }
        // All positioned results count, including casts, setup results and plugin readers.
        // Without a declaration, withhold rather than replaying an unpositioned story fact.
        const readsStory = (id: string) => {
          // Saved history reads can contain verbatim copies of positioned results.
          if (id === "read_run" || id === "expand_summary" || id === "search_summaries") return true
          const mode = context.storyReadOf?.(id)
          return mode === undefined || mode === "positioned"
        }
        const stands = run.steps.some((s) => readsStory(s.tool)) ? yield* storyReadsStand(context, run) : true
        const steps = stands
          ? run.steps
          : run.steps.map((s) => (readsStory(s.tool) ? { ...s, args: {}, result: STORY_WITHHELD } : s))
        const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean)
        // Ordinary story tools retain their existing result bytes. Only the workshop
        // executor opts new calls into the data boundary and within-result paging.
        if (!context.formatResult) {
          const chosen = steps.filter(
            (s) =>
              s.n >= from_step &&
              (call === undefined || s.id === call) &&
              words.every((w) => `${JSON.stringify(s.args)}\n${s.result ?? ""}`.toLowerCase().includes(w))
          )
          if (chosen.length === 0)
            return { text: `No step of message ${message} matches (it has ${steps.length}).`, isError: true }
          const shown: Array<string> = []
          let used = 0
          for (const s of chosen) {
            const part = `<step n="${s.n}" call="${s.id}" tool="${s.tool}"${s.status === "error" ? ' failed="true"' : ""}>\n${JSON.stringify(s.args)}\n<result>\n${s.result ?? "(no result)"}\n</result>\n</step>`
            if (shown.length > 0 && used + tokensOf(part) > max_tokens) break
            shown.push(part)
            used += tokensOf(part)
          }
          const left = chosen.length - shown.length
          const next = chosen[shown.length]?.n
          return {
            text: `${shown.join("\n")}${left > 0 ? `\n[${left} more steps: read_run with from_step=${next}.]` : ""}`,
            ...forScripts(
              message,
              chosen.slice(0, shown.length).map((step) => {
                const original = stepContent(step)
                return { ...original, step, start: 0, end: original.content.length }
              }),
              left,
              next === undefined ? undefined : { from_step: next }
            )
          }
        }
        // `call` is already a string in the frozen definition. Continuation cursors use it
        // without changing any tool declaration in an existing chat's provider prefix. The others
        // read on in one step. A v4 cursor, which only scripts are given, then carries on with the
        // steps chosen after it (v4-call: those of the same call id), up to the last one the first
        // call chose. Following `next` alone reads everything that call asked for and nothing else,
        // whatever the run has done since.
        const cursor = steps.some((s) => s.id === call) ? undefined : pageCursor(call)
        const onward = cursor?.through !== undefined
        const offset = target?.offset ?? cursor?.offset ?? 0
        // Provider call ids and plugin tool names are source text too, not app metadata. A stored
        // quoted result is paged from its original, so the page quotes it once, by its offsets.
        const payload = (s: RunStep, legacy: boolean) => stepContent(s, legacy).content
        const fingerprint = (s: RunStep, content: string, stable = false, selection: ReadonlyArray<unknown> = []) =>
          createHash("sha256")
            .update(
              JSON.stringify(
                stable
                  ? [context.userId, context.chatId, s.ref, content]
                  : [
                      context.userId,
                      context.chatId,
                      context.forkId,
                      version?.id ?? context.rolloutId,
                      s.n,
                      s.id,
                      s.tool,
                      content,
                      ...selection
                    ]
              )
            )
            .digest("hex")
            .slice(0, 24)
        const cursorStep = cursor && steps.find((s) => s.n === cursor.step)
        // For a time v1 was also emitted for decoded bodies. The digest identifies which was paged.
        const legacy =
          cursor?.version === "v1" &&
          !!cursorStep &&
          fingerprint(cursorStep, payload(cursorStep, true)) === cursor.stamp
        const pageVersion = legacy ? "v1" : "v2"
        const sameCall = cursor?.version === "v4-call" ? cursorStep?.id : onward ? undefined : call
        const chosen = steps.filter(
          (s) =>
            (target
              ? s.ref === target.ref
              : s.n >= from_step &&
                (cursor && !onward
                  ? s.n === cursor.step
                  : s.n >= (cursor?.step ?? 0) &&
                    s.n <= (cursor?.through ?? Infinity) &&
                    (sameCall === undefined || s.id === sameCall))) &&
            words.every((w) => payload(s, legacy).toLowerCase().includes(w))
        )
        if (chosen.length === 0)
          return { text: `No step of message ${message} matches (it has ${steps.length}).`, isError: true }
        // For scripts, a selection ends before a call still running: the script's own is one.
        const running = target || cursor ? -1 : chosen.findIndex((s) => s.status === "running")
        const settled = running < 0 ? chosen : chosen.slice(0, running)
        const through = cursor?.through ?? settled.at(-1)?.n ?? 0
        /** What a v4 cursor's digest binds besides its step: which steps follow, and the last of them. */
        const selection = [sameCall === undefined ? "v4" : "v4-call", through, steps.find((s) => s.n === through)?.id]
        if (cursor || target?.stamp) {
          const first = chosen[0]!
          const content = payload(first, legacy)
          if (
            fingerprint(first, content, !!target, onward ? selection : []) !== (target?.stamp ?? cursor?.stamp) ||
            !Number.isSafeInteger(offset) ||
            offset >= content.length
          )
            return {
              text: "That result page is unavailable. Read the step again without its page cursor.",
              isError: true
            }
        }
        // Identities, counts, offsets and recovery directions are app-owned framing. A
        // response can hold several complete steps, then a page within one large step.
        const limit = Math.min(TOOL_RESULT_CHARS, max_tokens * 4)
        const prepared = new Map<number, ReturnType<typeof stepContent> & { stamp: string }>()
        const onwardStamps = new Map<number, string>()
        const onwardCursor = (step: RunStep, content: string, at: number) => {
          const stamp = onwardStamps.get(step.n) ?? fingerprint(step, content, false, selection)
          onwardStamps.set(step.n, stamp)
          return `page:${selection[0]}:${step.n}:${at}:${through}:${stamp}`
        }
        const render = (budget: number) => {
          const shown: Array<string> = []
          const parts: Array<ShownStep> = []
          let rest: { readonly step: RunStep; readonly at: number } | undefined
          let used = 0
          for (const [i, step] of chosen.entries()) {
            let original = prepared.get(step.n)
            if (original === undefined) {
              const made = stepContent(step, legacy)
              original = { ...made, stamp: fingerprint(step, made.content, !!step.ref && !legacy) }
              prepared.set(step.n, original)
            }
            const { content, stamp } = original
            const start = i === 0 ? offset : 0
            const frame = `<step n="${step.n}"${step.status === "error" ? ' failed="true"' : ""} offset="${start}" total_characters="${content.length}" />`
            // A result reference addresses exactly one step. Continue the original
            // selection by number instead, without echoing provider IDs or query text.
            const next = chosen[i + 1]
            const readOnward = (at: number) =>
              `[Result continues: read_run with message ${message} and call "${onwardCursor(step, content, at)}"; keep query and from_step unchanged.]`
            const moreSteps = (s: typeof step) =>
              `[More steps: read_run with message ${message} and from_step=${s.n}${call ? "; keep call unchanged" : ""}${words.length ? "; keep query unchanged" : ""}.]`
            const following = next && !onward ? `\n${moreSteps(next)}` : ""
            const page = toolDataPage(content, {
              offset: start,
              limit: Math.min(limit, budget) - used - following.length,
              frame,
              notice: i === 0,
              minimumProgress: i === 0,
              more: (end) =>
                onward
                  ? readOnward(end)
                  : step.ref && !legacy
                    ? `[Result continues: read_run with message 0 and call "${resultCursor(step.ref, end, stamp)}".]`
                    : `[Result continues: read_run with message ${message} and call "page:${pageVersion}:${step.n}:${end}:${stamp}"; keep query and from_step unchanged.]`
            })
            if (!page.text || page.end === start) {
              shown.push(onward ? readOnward(0) : moreSteps(step))
              rest = { step, at: 0 }
              break
            }
            shown.push(page.text)
            parts.push({ ...original, step, start, end: page.end })
            used += page.text.length + 1
            if (page.end < content.length) {
              if (following) shown.push(following.trimStart())
              rest = { step, at: page.end }
              break
            }
          }
          return { text: shown.join("\n"), parts, rest }
        }
        const { text, parts, rest } = render(limit)
        /** The arguments that read on: a call that named one step or page stays within that step. */
        const readOn = ({ step, at }: NonNullable<typeof rest>): NextArguments => {
          const { content, stamp } = prepared.get(step.n)!
          if (!target && (!cursor || onward)) return { message, call: onwardCursor(step, content, at) }
          return step.ref && !legacy
            ? { message: 0, call: resultCursor(step.ref, at, stamp) }
            : { message, call: `page:${pageVersion}:${step.n}:${at}:${stamp}` }
        }
        const own = parts.slice(0, settled.length)
        return {
          text,
          ...forScripts(
            message,
            own,
            settled.length - own.length,
            rest && settled.includes(rest.step) ? readOn(rest) : undefined
          ),
          dataOnly: true as const,
          renderPage: (budget: number) => render(budget).text
        }
      })
    )
}

export const runTools: ReadonlyArray<RolloutTool<never>> = [readRun] as unknown as ReadonlyArray<RolloutTool<never>>

/** The history tools a workshop offers, in order (WORKSHOP-CONTEXT §3.3). */
export const WORKSHOP_HISTORY_TOOLS: ReadonlyArray<string> = [
  "search_chat",
  "read_messages",
  "expand_summary",
  "search_summaries",
  "read_run"
]

/** Workshop wording for the story history tools: the same reads over this conversation. */
const WORKSHOP_WORDING: Readonly<Record<string, { readonly description: string; readonly explanation: string }>> = {
  search_chat: {
    explanation: "Search this conversation's earlier messages",
    description:
      "Searches this conversation's earlier messages for words, newest first, and returns short excerpts with their message numbers. Use it to find when something was said or done, then read_messages or read_run. Don't use it for what's already in front of you."
  },
  read_messages: {
    explanation: "Read earlier messages in full",
    description:
      "Reads earlier messages of this conversation verbatim, from a message number on. Use it after search_chat or expand_summary to read a passage in full."
  },
  expand_summary: {
    explanation: "Open a summary for more detail",
    description:
      "Opens a summary of earlier parts of this conversation, named by the messages it covers (its from and to): a first-level summary gives its messages, a higher one the summaries it condenses. Use it when a summary leaves out a detail you need."
  },
  search_summaries: {
    explanation: "Search the summaries",
    description:
      "Searches the summaries of earlier parts of this conversation for words, and returns which messages each match covers. Use it to find roughly when something was done, then expand_summary, read_messages or read_run."
  }
}

/**
 * A `read_run` page inside another tool's result: the arguments that read on are `read_run`'s, not
 * the other tool's own, so for scripts they stand in the data.
 */
const nestedRun = (steps: ToolOutput) => {
  const { next, text = steps.text } = steps.plain ?? {}
  return { text, data: { ...(steps.data as RunData), ...(next ? { readOn: { tool: "read_run", args: next } } : {}) } }
}

/** `workshop:<id>` variants (`kindTools`): same execution, workshop wording. */
export const workshopHistoryVariants = historyTools.flatMap((tool) => {
  const wording = WORKSHOP_WORDING[tool.id]
  return wording
    ? [
        {
          id: `workshop:${tool.id}`,
          tool: {
            ...tool,
            ...wording,
            storyRead: "conversation" as const,
            ...(tool.id === "expand_summary"
              ? {
                  [parallelRead]: false, // run: expansion reads the live transcript.
                  returns: `${tool.returns}, with reads?:[<read_run's data>] for its messages' steps; for a run: summary, read_run's data. readOn there is the read_run call for the rest`,
                  execute: (context: ToolContext, args: never): Effect.Effect<ToolOutput> =>
                    Effect.gen(function* () {
                      const asked = args as { messages: string; max_tokens?: number }
                      if (asked.messages.startsWith("run:")) {
                        const transcript = context.transcript?.() ?? []
                        const summary = activeRunSummaries(transcript).find((s) => `run:${s.id}` === asked.messages)
                        if (!summary) return { text: "That summary isn't in this run.", isError: true }
                        const before = placedSteps(
                          transcript.slice(0, summary.from),
                          context.offer?.tools ?? [],
                          false
                        ).filter(({ step }) => step.kind === "tool").length
                        const steps = yield* readRun.execute(
                          { ...context, transcript: () => transcript.slice(0, summary.through) },
                          {
                            message: 0,
                            from_step: before + 1,
                            ...(asked.max_tokens === undefined ? {} : { max_tokens: asked.max_tokens })
                          }
                        )
                        if (steps.isError || steps.data === undefined) return steps
                        const { text, data } = nestedRun(steps)
                        return { ...steps, plain: { text }, data }
                      }
                      const result = yield* tool.execute(context, args)
                      const numbers = asked.messages.match(/^\s*(\d+)\s*[–-]\s*(\d+)\s*$/)
                      if (!numbers || result.isError || result.text.includes("<summary")) return result
                      const parts: Array<string> = [result.text]
                      const plain: Array<string> = [result.text]
                      const reads: Array<ReturnType<typeof nestedRun>["data"]> = []
                      let truncated = false
                      let used = tokensOf(result.text)
                      const cap = asked.max_tokens ?? 2000
                      let n = Number(numbers[1])
                      for (; n <= Number(numbers[2]) && used < cap; n++) {
                        const steps = yield* readRun.execute(context, {
                          message: n,
                          max_tokens: Math.max(200, cap - used)
                        })
                        if (!steps.isError && steps.text.includes("<step")) {
                          parts.push(steps.text)
                          used += tokensOf(steps.text)
                          const read = nestedRun(steps)
                          plain.push(read.text.trimEnd())
                          reads.push(read.data)
                          truncated ||= steps.truncated === true
                        }
                      }
                      return {
                        text: parts.join("\n\n"),
                        plain: { text: plain.join("\n\n") },
                        data: { ...(result.data as object | undefined), ...(reads.length ? { reads } : {}) },
                        // Steps of the messages from `n` on weren't looked at.
                        ...(truncated || n <= Number(numbers[2]) ? { truncated: true as const } : {})
                      }
                    })
                }
              : {}),
            ...(tool.id === "search_summaries"
              ? {
                  [parallelRead]: false, // run: expansion reads the live transcript.
                  returns: `${tool.returns}, with runs?:[{messages:"run:<id>", content}] for this run's own summaries; messages is what expand_summary takes`,
                  execute: (context: ToolContext, args: never): Effect.Effect<ToolOutput> =>
                    Effect.gen(function* () {
                      const result = yield* tool.execute(context, args)
                      const words = (args as { query: string }).query.toLowerCase().split(/\s+/).filter(Boolean)
                      const found = activeRunSummaries(context.transcript?.() ?? []).filter((s) =>
                        words.every((w) => s.content.toLowerCase().includes(w))
                      )
                      return {
                        ...result,
                        text: [
                          result.text,
                          ...found.map((s) => `<summary messages="run:${s.id}">\n${s.content}\n</summary>`)
                        ].join("\n"),
                        // Apart from `matches`: a run's summary covers steps, so it has no messages from and to.
                        ...(found.length && result.data !== undefined && !result.isError
                          ? {
                              data: {
                                ...(result.data as object),
                                runs: found.map((s) => ({ messages: `run:${s.id}`, content: s.content }))
                              }
                            }
                          : {})
                      }
                    })
                }
              : {})
          }
        }
      ]
    : []
})
