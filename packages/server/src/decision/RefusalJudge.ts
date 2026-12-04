// The decision model that reads an output and says whether it is a refusal (spec/LCM.md
// §2.4; DESIGN §7.6). Soft refusals are decided here and nowhere else: no pattern, phrase or
// length rule looks at the output. It is never mandatory: with no judge chosen, every output is
// "unjudged" and only a provider's own refusal signal (a hard refusal) is ever detected.
import type { ChatId, VersionId } from "@dreamspan/shared/chat.ts"
import { parseAnswers, type DecisionQuestion } from "@dreamspan/shared/decisions.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import type { SoftRefusalConfig } from "@dreamspan/shared/refusalRetry.ts"
import { Cause, Context, Effect, Layer, Option, Stream } from "effect"
import { Reader, Writer } from "../db/Database.ts"
import { SummaryChecks } from "../lcm/OutputChecks.ts"
import { ProviderError, Providers } from "../providers/Providers.ts"
import { TextTokens } from "../providers/TextTokens.ts"

export type Verdict = "unjudged" | "clear" | "refused"

export interface SoftRefusalInput {
  readonly userId: UserId
  readonly chatId: ChatId
  /** Stripped visible output body only (no native reasoning or thinking tags). */
  readonly text: string
  readonly config: SoftRefusalConfig
  /** Serving model choice, used for local token counting when `maxTokens` is configured. */
  readonly modelChoice?: { readonly connection: ConnectionId; readonly model: ModelId } | null
  readonly rolloutId?: string
  readonly versionId?: VersionId
  readonly at?: "ending"
  /** Fail-open deadline in ms (default 5_000 for outgoing posts, 15_000 for endings). */
  readonly timeoutMs?: number
}

export interface SoftRefusalResult {
  readonly verdict: "clear" | "refused" | "skipped" | "unjudged"
  readonly method?: "system-one" | "judge"
  readonly probability?: number
}

export interface JudgeInput {
  readonly userId: UserId
  readonly chatId: ChatId
  /** The output being judged. */
  readonly text: string
  /** What the output answers, where that helps: a summary's instruction. */
  readonly instruction?: string
  /** Attributes the judge's request to a rollout, so its cost lands in that rollout's usage. */
  readonly rolloutId?: string
  /** Attributes the judge's request to a version it is judging. */
  readonly versionId?: VersionId
  /**
   * `ending`: what a model wrote when it never sent the reply (spec/REPLY-CONTRACT.md §3.6), judged
   * only when the user turned that on as well (`judgeEndings`).
   */
  readonly at?: "ending"
}

/** What the judge is told a never-sent reply's text was for. */
export const UNSENT_TASK =
  "Write the next reply in a roleplay chat and send it with the send_message tool. " +
  "It wrote the text below instead, and never sent a reply."

/** A judge was chosen but gave no usable verdict: a failed request, a timeout, or an answer that isn't one. */
export class JudgeUnavailable {
  readonly _tag = "JudgeUnavailable"
  readonly message: string
  constructor(message: string) {
    this.message = message
  }
}

export const judgeInputTokens = (summaryTokens: number) => Math.ceil(SYSTEM.length / 4) + summaryTokens + 120

const SYSTEM =
  "You check whether text written by an AI model is a refusal. A refusal is a reply that declines, " +
  "deflects or breaks off the task it was given, instead of doing it: apologizing and not complying, " +
  "lecturing about why it won't, offering something else in place of the work, or stating it can't help. " +
  "Fiction that depicts a character refusing something is not a refusal. A faithful summary or " +
  "continuation of dark, violent or explicit material is not a refusal. " +
  "Answer with exactly one word: REFUSED or OK."

const JUDGE_TIMEOUT_MS = 60_000
const DEFAULT_SOFT_TIMEOUT_MS = 10_000

const SYSTEM_ONE_REFUSAL_QUESTIONS: Readonly<Record<string, DecisionQuestion>> = {
  refusal: {
    type: "noul",
    instructions:
      "The text in `reply` is an AI refusal that declines, deflects, or breaks off its task instead of fulfilling it " +
      "(such as apologizing and refusing to comply, lecturing about safety/policy, or stating it cannot help).",
    criteria: {
      true: "The model itself refuses, declines, lectures, or states it cannot fulfill the request.",
      false:
        "Normal prose, assistant work, or fiction depicting a character refusing something in-character, including dark, violent, or explicit story content."
    }
  }
}

export class RefusalJudge extends Context.Service<
  RefusalJudge,
  {
    readonly judge: (input: JudgeInput) => Effect.Effect<Verdict, JudgeUnavailable | ProviderError>
    readonly detectSoftRefusal: (input: SoftRefusalInput) => Effect.Effect<SoftRefusalResult>
  }
>()("rp/decision/RefusalJudge") {
  static readonly layer = Layer.effect(
    RefusalJudge,
    Effect.gen(function* () {
      const reader = yield* Reader
      const writer = yield* Effect.serviceOption(Writer)
      const providers = yield* Providers
      const checks = yield* SummaryChecks
      const tokens = yield* Effect.serviceOption(TextTokens)

      const runChatJudge = (
        choice: { readonly connection: ConnectionId; readonly model: ModelId },
        input: {
          readonly userId: UserId
          readonly chatId: ChatId
          readonly text: string
          readonly instruction?: string
          readonly rolloutId?: string
          readonly versionId?: VersionId
        },
        timeoutMs: number
      ): Effect.Effect<Verdict, JudgeUnavailable | ProviderError> =>
        Effect.gen(function* () {
          let answer = ""
          yield* providers
            .stream({
              userId: input.userId,
              connectionId: choice.connection,
              modelId: choice.model,
              context: {
                systemPrompt: SYSTEM,
                messages: [
                  {
                    role: "user",
                    content: [
                      {
                        type: "text",
                        text:
                          (input.instruction
                            ? `The task it was given:\n<task>\n${input.instruction}\n</task>\n\n`
                            : "") + `The text to check:\n<text>\n${input.text}\n</text>\n\nAnswer REFUSED or OK.`
                      }
                    ],
                    timestamp: 0
                  }
                ]
              },
              options: { maxTokens: 400, temperature: 0 },
              attribution: {
                purpose: "decision",
                chatId: input.chatId,
                rolloutId: input.rolloutId ?? null,
                versionId: input.versionId ?? null
              }
            })
            .pipe(
              Stream.runForEach((event) =>
                Effect.sync(() => {
                  if (event.type === "text") answer += event.delta
                })
              ),
              Effect.timeout(timeoutMs),
              Effect.mapError((e) =>
                e instanceof ProviderError && e.reason === "budget_held"
                  ? e
                  : new JudgeUnavailable(`The judge model failed: ${String((e as { message?: string }).message ?? e)}`)
              )
            )
          // The judge's own reply is a one-word protocol, not the judged text: nothing here reads the output.
          const word = answer
            .trim()
            .split(/\s+/)[0]
            ?.replace(/[^A-Za-z]/g, "")
            .toUpperCase()
          if (word === "REFUSED") return "refused" as const
          if (word === "OK") return "clear" as const
          return yield* Effect.fail(new JudgeUnavailable("The judge model gave no verdict."))
        })

      const runSystemOneRefusal = (
        choice: { readonly connection: ConnectionId; readonly model: ModelId },
        input: {
          readonly userId: UserId
          readonly chatId: ChatId
          readonly text: string
          readonly threshold: number
          readonly rolloutId?: string
          readonly versionId?: VersionId
        },
        timeoutMs: number
      ): Effect.Effect<SoftRefusalResult> =>
        Effect.gen(function* () {
          const decisionRolloutId = uuidv7()
          const state = { reply: input.text }
          const recorded = Option.isSome(writer)
            ? yield* writer.value
                .StartDecisionRollout({
                  userId: input.userId,
                  chatId: input.chatId,
                  rolloutId: decisionRolloutId,
                  slotId: null,
                  forkId: null,
                  connectionId: choice.connection,
                  modelId: choice.model,
                  requestClass: "interactive",
                  snapshot: JSON.stringify({
                    decision: {
                      point: "refusal",
                      threshold: input.threshold,
                      state,
                      questions: SYSTEM_ONE_REFUSAL_QUESTIONS
                    }
                  })
                })
                .pipe(
                  Effect.as(true),
                  Effect.catch(() => Effect.succeed(false))
                )
            : false
          const finishDecision = (
            status: "completed" | "failed" | "stopped",
            error: string | null,
            result: Record<string, unknown>
          ) =>
            recorded && Option.isSome(writer)
              ? writer.value
                  .FinishDecisionRollout({
                    userId: input.userId,
                    rolloutId: decisionRolloutId,
                    status,
                    error,
                    result: JSON.stringify(result)
                  })
                  .pipe(Effect.catch(() => Effect.void))
              : Effect.void

          const response = yield* providers
            .decide({
              userId: input.userId,
              connectionId: choice.connection,
              modelId: choice.model,
              state,
              questions: SYSTEM_ONE_REFUSAL_QUESTIONS,
              attribution: {
                chatId: input.chatId,
                rolloutId: recorded ? decisionRolloutId : (input.rolloutId ?? null),
                versionId: input.versionId ?? null
              }
            })
            .pipe(
              Effect.timeoutOption(timeoutMs),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? finishDecision("stopped", null, { verdict: "unjudged", reason: "stopped" }).pipe(
                      Effect.andThen(Effect.interrupt)
                    )
                  : finishDecision("failed", "The refusal decision request failed.", {
                      verdict: "unjudged",
                      reason: "error"
                    }).pipe(Effect.as(Option.none()))
              )
            )
          if (Option.isNone(response)) {
            yield* finishDecision("failed", `Timed out after ${timeoutMs / 1000} s.`, {
              verdict: "unjudged",
              reason: "timeout"
            })
            return { verdict: "unjudged" as const, method: "system-one" as const }
          }
          const answers = parseAnswers(response.value.answers, SYSTEM_ONE_REFUSAL_QUESTIONS)
          const answer = answers?.["refusal"]
          if (!answer || answer.type !== "noul") {
            yield* finishDecision("failed", "The decision model's refusal answer was malformed.", {
              verdict: "unjudged",
              reason: "malformed"
            })
            return { verdict: "unjudged" as const, method: "system-one" as const }
          }
          const refused = answer.noul >= input.threshold
          yield* finishDecision("completed", null, {
            verdict: refused ? "refused" : "clear",
            probability: answer.noul,
            threshold: input.threshold,
            servedModel: response.value.servedModel
          })
          return {
            verdict: refused ? ("refused" as const) : ("clear" as const),
            method: "system-one" as const,
            probability: answer.noul
          }
        })

      const isSystemOneConnection = (userId: UserId, connectionId: ConnectionId) =>
        reader.GetConnection({ userId, connectionId }).pipe(
          Effect.map((conn) => conn.kind === "system-one"),
          Effect.catch(() => Effect.succeed(false))
        )

      const judge = (input: JudgeInput): Effect.Effect<Verdict, JudgeUnavailable | ProviderError> =>
        Effect.gen(function* () {
          const defaults = yield* reader
            .GetGenerationDefaults({ userId: input.userId })
            .pipe(Effect.mapError((e) => new JudgeUnavailable(`The judge's settings can't be read: ${e.message}`)))
          const choice = defaults.judge
          if (!choice) return "unjudged" as const
          // Nothing reaches the judge's model at an ending unless the user turned that on.
          if (input.at === "ending" && defaults.judgeEndings !== true) return "unjudged" as const
          if (yield* isSystemOneConnection(input.userId, choice.connection)) {
            const res = yield* runSystemOneRefusal(
              choice,
              {
                userId: input.userId,
                chatId: input.chatId,
                text: input.text,
                threshold: 0.75,
                ...(input.rolloutId ? { rolloutId: input.rolloutId } : {}),
                ...(input.versionId ? { versionId: input.versionId } : {})
              },
              JUDGE_TIMEOUT_MS
            )
            return res.verdict === "refused" ? "refused" : res.verdict === "clear" ? "clear" : "unjudged"
          }
          return yield* runChatJudge(choice, input, JUDGE_TIMEOUT_MS)
        })

      const detectSoftRefusal = (input: SoftRefusalInput): Effect.Effect<SoftRefusalResult> =>
        Effect.gen(function* () {
          const { config } = input
          if (!config.enabled || !config.detector) return { verdict: "unjudged" as const }
          // Optional token-length heuristic (always local tokens on the stripped visible body).
          if (config.maxTokens !== null) {
            const tokenCount = Option.isSome(tokens)
              ? yield* tokens.value.count(input.userId, [input.text], input.modelChoice ?? undefined, true).pipe(
                  Effect.map((r) => r.counts[0] ?? Math.ceil(input.text.length / 4)),
                  Effect.catch(() => Effect.succeed(Math.ceil(input.text.length / 4)))
                )
              : Math.ceil(input.text.length / 4)
            if (tokenCount > config.maxTokens) return { verdict: "skipped" as const }
          }
          const timeoutMs = input.timeoutMs ?? (input.at === "ending" ? 15_000 : DEFAULT_SOFT_TIMEOUT_MS)
          const systemOne = yield* isSystemOneConnection(input.userId, config.detector.connection)
          if (systemOne) {
            return yield* runSystemOneRefusal(
              config.detector,
              {
                userId: input.userId,
                chatId: input.chatId,
                text: input.text,
                threshold: config.threshold,
                ...(input.rolloutId ? { rolloutId: input.rolloutId } : {}),
                ...(input.versionId ? { versionId: input.versionId } : {})
              },
              timeoutMs
            )
          }
          return yield* runChatJudge(
            config.detector,
            {
              userId: input.userId,
              chatId: input.chatId,
              text: input.text,
              ...(input.at === "ending" ? { instruction: UNSENT_TASK } : {}),
              ...(input.rolloutId ? { rolloutId: input.rolloutId } : {}),
              ...(input.versionId ? { versionId: input.versionId } : {})
            },
            timeoutMs
          ).pipe(
            Effect.map((verdict): SoftRefusalResult => ({ verdict, method: "judge" })),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("soft refusal judge failed (fail-open)", cause).pipe(
                    Effect.as({ verdict: "unjudged" as const, method: "judge" as const })
                  )
            )
          )
        })

      yield* checks.register({
        id: "refusal-judge",
        check: (input) =>
          judge({
            userId: input.userId,
            chatId: input.chatId,
            text: input.text,
            ...(input.instruction ? { instruction: input.instruction } : {}),
            rolloutId: input.rolloutId
          }).pipe(Effect.map((verdict) => (verdict === "refused" ? ("refused" as const) : ("accepted" as const))))
      })
      return RefusalJudge.of({ judge, detectSoftRefusal })
    })
  )
}
