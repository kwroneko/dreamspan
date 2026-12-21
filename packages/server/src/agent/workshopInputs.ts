import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Type, type ToolCall } from "@earendil-works/pi-ai"
import type { Clarification } from "@dreamspan/shared/agent.ts"
import type { WorkshopInput } from "@dreamspan/shared/workshopApi.ts"
import { Deferred, Effect } from "effect"
import type { RolloutTool } from "./tools.ts"

type Question = Omit<Clarification, "id">
export const askUser: RolloutTool<Question> = {
  source: import.meta.url,
  id: "ask_user",
  label: "Asked you",
  explanation: "Pause the reply to ask a question",
  effect: "read",
  replyTool: false,
  titleField: "question",
  description:
    "Pause for a clarification from the user. Ask one question with optional suggested answers. The user can always write their own answer. Their answer follows the tool results as a user message. This never grants permissions. Call alone and wait before acting on the answer.",
  parameters: Type.Object(
    {
      question: Type.String({ minLength: 1, maxLength: 2000 }),
      choices: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 8 }))
    },
    { additionalProperties: false }
  ),
  execute: (context, { question, choices = [] }) =>
    context.clarify && question.trim() && choices.every((choice) => choice.trim())
      ? context.clarify({ question, choices })
      : Effect.succeed({ text: "Ask a non-empty question in the main workshop reply.", isError: true })
}

// Only the live, exact question can be answered. The transcript keeps its random id
// across Stop and Resume. A repeated provider call id alone cannot reuse an answer.
const questions = new Map<string, { userId: string; versionId: string; done: Deferred.Deferred<void> }>()
export const waitingQuestion = (id: string, userId: string, versionId: string) => {
  const entry = questions.get(id)
  return entry?.userId === userId && entry.versionId === versionId
    ? () => Deferred.doneUnsafe(entry.done, Effect.void)
    : undefined
}

export const waitForAnswer = (
  userId: string,
  versionId: string,
  prompt: Clarification,
  show: (prompt: Clarification | null) => void
) =>
  Effect.gen(function* () {
    const done = Deferred.makeUnsafe<void>()
    questions.set(prompt.id, { userId, versionId, done })
    show(prompt)
    yield* Deferred.await(done).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          questions.delete(prompt.id)
          show(null)
        })
      )
    )
  })

type Assistant = Extract<AgentMessage, { role: "assistant" }> & {
  workshopDuplicateCalls?: ReadonlyArray<string>
  workshopQuestions?: ReadonlyArray<{ call: string; id: string }>
}
// Only bindings with retained results survive a step rewind. Never mutate the archived turn.
export const keepQuestions = (turn: Assistant, kept: ReadonlySet<string>): Assistant =>
  turn.workshopQuestions ? { ...turn, workshopQuestions: turn.workshopQuestions.filter((q) => kept.has(q.call)) } : turn

export const questionBatchRefusal = (turn: Assistant, call: ToolCall) => {
  const calls = turn.content.filter((part) => part.type === "toolCall")
  if (!calls.some((part) => part.name === "ask_user")) return
  if (call.name === "send_message" || call.name === "no_reply")
    return "Wait for the user's answer before ending the reply."
  if (
    calls.some((part) => part.id === call.id && part.name === "ask_user") &&
    (turn.workshopDuplicateCalls?.includes(call.id) || calls.filter((part) => part.id === call.id).length > 1)
  )
    return "Each question needs a unique tool call ID. Ask again with a fresh ID."
}

export const questionOf = (turn: Assistant, call: string) => turn.workshopQuestions?.find((q) => q.call === call)?.id

export const rememberQuestion = (turn: Assistant, call: string, id: string) => {
  turn.workshopQuestions = [...(turn.workshopQuestions ?? []).filter((q) => q.call !== call), { call, id }]
}

// Resolve only successful calls on this transcript, never a sibling swipe or a cut step.
export const answersDue = (messages: ReadonlyArray<AgentMessage>) => {
  const ids = new Set<string>()
  let turn: Assistant | undefined
  for (const message of messages) {
    if (message.role === "assistant") turn = message
    if (message.role === "toolResult" && message.toolName === "ask_user" && !message.isError && turn) {
      const id = questionOf(turn, message.toolCallId)
      if (id) ids.add(id)
    }
    if (message.role === "rpApp" && message.humanInput) ids.delete(message.humanInput.id)
  }
  return [...ids]
}

export const humanMessage = (input: WorkshopInput): AgentMessage => ({
  role: "rpApp",
  content: `[${input.answer ? "User answer" : "User steering this reply"}]\n${input.text}`,
  timestamp: input.createdAt,
  humanInput: { id: input.id, kind: input.answer ? "answer" : "steer" }
})
