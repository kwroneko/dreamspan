// Custom transcript messages are shared by the live loop and the pure resume/step helpers.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message } from "@earendil-works/pi-ai"
import {
  activeNativeRunCompaction,
  compactedTranscript,
  type ProjectionOptions,
  type RunSummary
} from "./compaction.ts"

/** Only a successful app-owned result establishes that an independent job exists. */
export const detachedLaunch = (m: AgentMessage) => {
  if (m.role !== "toolResult" || m.toolName !== "agent" || m.isError) return undefined
  const child = (m.details as { subagent?: { detached?: boolean; rolloutId?: string } } | null)?.subagent
  return child?.detached === true && typeof child.rolloutId === "string" ? child.rolloutId : undefined
}

declare module "@earendil-works/pi-agent-core" {
  interface CustomAgentMessages {
    rpCompaction: RunSummary
    /** Stands for the frozen assembled request: everything the model is sent before its own turns. */
    rpRequest: {
      readonly role: "rpRequest"
      readonly timestamp: number
      /**
       * The run gives its reply with the send tool alone (spec/REPLY-CONTRACT.md §3.2): no plain
       * turn is the message, so the steps show them all. Never sent.
       */
      readonly contract?: "send_message" | "prep" | "post" | "sidecar"
    }
    rpUser: {
      readonly role: "rpUser"
      readonly message: import("../assembler/types.ts").RequestMessage
      readonly timestamp: number
    }
    /**
     * A message the app adds (the turn cap's "write now", a nudge to send the reply), sent as the
     * user's and labelled as the app's. `nudge`: the run's nth ask to send (spec/REPLY-CONTRACT.md
     * §3.3), counted from the transcript so a resumed run goes on with the count.
     */
    rpApp: {
      readonly role: "rpApp"
      readonly content: string
      readonly timestamp: number
      readonly humanInput?: { readonly id: string; readonly kind: "steer" | "answer" }
      readonly nudge?: number
      /**
       * Answers to this nudge Resume cut and wrote again (each a plain turn the model wrote), so
       * the failure counts every time it wrote text (§3.4).
       */
      readonly answersCut?: number
      /**
       * A background subagent's report (spec/SUBAGENTS.md §3.2): the call that started it, so a
       * resumed run knows which reports it still waits for.
       */
      readonly detachedReport?: string
      /** UTF-16 offsets into the original report. Only a contiguous prefix counts. */
      readonly detachedOffset?: number
      readonly detachedNext?: number
      readonly report?: { readonly callId: string; readonly handle: string }
      /** A background subagent's progress note (§4), by its handle. */
      readonly progress?: string
      /** The workshop's task list, back in view after a compaction or before a resumed run (taskNote.ts). */
      readonly tasks?: true
      /** A message the parent sent this subagent (`message_agent`, §4). */
      readonly fromParent?: true
      readonly parentCall?: { readonly id: string; readonly turn: number }
      /**
       * A fork subagent's task (spec/SUBAGENTS.md §2.3): what comes before it is its parent's
       * conversation, as the parent had it at the call; its own run starts here.
       */
      readonly fork?: true
    }
    /**
     * The text before it became a message of its own (contract `several`): the run's model ended
     * its turn while background subagents still ran, and the run waited for their reports
     * (spec/SUBAGENTS.md §3.2). Never sent; it marks the message's end for the steps and Resume.
     */
    rpPosted: {
      readonly role: "rpPosted"
      readonly versionId: string
      readonly timestamp: number
    }
    /**
     * A discarded rollout branch from a mid-rollout refusal redo (spec/REFUSAL-RETRY.md §3.3).
     * Never sent to the LLM (`liveSuffix` omits it); projected into Steps for inspection.
     */
    rpRefusalBranch: {
      readonly role: "rpRefusalBranch"
      readonly timestamp: number
      readonly branch: import("@dreamspan/shared/agent.ts").RefusalBranchStep
    }
  }
}

/** The messages the model sees after the frozen request: its turns, tool results and the app's notes. */
export const liveSuffix = (
  messages: ReadonlyArray<AgentMessage | Message>,
  options?: ProjectionOptions
): Array<Message> => {
  const start = messages.findIndex((m) => m.role === "rpRequest")
  return compactedTranscript(messages as ReadonlyArray<AgentMessage>, options)
    .slice(start < 0 ? 0 : 1)
    .flatMap((m): Array<Message> => {
      if (m.role === "rpUser")
        return [
          {
            role: "user",
            content: m.message.content + (m.message.images?.length ? " [image]" : ""),
            timestamp: m.timestamp
          }
        ]
      if (m.role === "rpApp") return [{ role: "user", content: m.content, timestamp: m.timestamp }]
      if (m.role === "assistant" && "workshopQuestions" in m) {
        const { workshopQuestions: _questions, ...assistant } = m
        return [assistant]
      }
      if (m.role === "assistant" || m.role === "toolResult" || m.role === "user") return [m]
      return []
    })
}

/** Pi calls convertToLlm once before streamFn. Keep the unprojected, hydrated
 * transcript for native retries because Pi's Message[] cannot carry rpCompaction.
 * Each session has just one in-flight model turn. `deferred`: see `ProjectionOptions`. */
export const runProjection = (
  validate: (messages: readonly AgentMessage[]) => readonly AgentMessage[] = (messages) => messages,
  deferred?: ReadonlySet<string>
) => {
  const options = (nativeScopeKey: string) => ({ nativeScopeKey, ...(deferred ? { deferred } : {}) })
  let original: ReadonlyArray<AgentMessage> | undefined
  return {
    convert(messages: ReadonlyArray<AgentMessage>, scopeKey: string) {
      original = messages.some((m) => m.role === "rpCompaction" && m.nativeCompaction) ? messages : undefined
      return liveSuffix(validate(messages), options(scopeKey))
    },
    resolve(projected: ReadonlyArray<Message>, scopeKey: string) {
      const current = original && validate(original)
      const native = current ? activeNativeRunCompaction(current, scopeKey) : null
      return {
        native,
        suffix: current ? liveSuffix(current, options(scopeKey)) : projected
      }
    }
  }
}

/**
 * Where a fork subagent's own run starts in its transcript (spec/SUBAGENTS.md §2.3): its task,
 * after its parent's conversation. 0 for every other run.
 */
export const forkStart = (messages: ReadonlyArray<AgentMessage>) => {
  const at = messages.findIndex((m) => m.role === "rpApp" && (m as { fork?: unknown }).fork === true)
  return at < 0 ? 0 : at
}

/** How many times this run has been asked to send its reply: the nudges in its transcript. */
export const nudgesIn = (messages: ReadonlyArray<AgentMessage>) =>
  messages.filter((m) => m.role === "rpApp" && typeof (m as { nudge?: unknown }).nudge === "number").length

/** The plain turns that answered a nudge and were cut by a Resume (`answersCut`). */
export const cutAnswersIn = (messages: ReadonlyArray<AgentMessage>) =>
  messages.reduce((n, m) => n + (isNudge(m) ? ((m as { answersCut?: number }).answersCut ?? 0) : 0), 0)

/** The transcript with its frozen request marked as the send tool's alone (`rpRequest.contract`). */
export const sendOnlyTranscript = (messages: ReadonlyArray<AgentMessage>): Array<AgentMessage> => {
  const at = messages.findIndex((m) => m.role === "rpRequest")
  return messages.map((m, i) =>
    i === at ? { ...(m as AgentMessage & { role: "rpRequest" }), contract: "send_message" } : m
  )
}

/** Whether `message` is the app asking for the reply in plain text: not a nudge, nor the task list. */
export const asksForText = (message: AgentMessage | undefined) =>
  message?.role === "rpApp" && !isNudge(message) && !message.humanInput && !message.tasks && !message.report

/** Whether `message` is one of the app's asks to send the reply. */
export const isNudge = (message: AgentMessage | undefined) =>
  message?.role === "rpApp" && typeof (message as { nudge?: unknown }).nudge === "number"
