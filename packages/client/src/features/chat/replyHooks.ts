// What other features do around a reply (spec/PLUGINS.md §8): before one is asked for, and when
// a chat's state changed (a reply cut a revision of what it used, say). The editor registers
// its live-text flush and refresh here (owner, 2026-11-01: what you see is what's sent); a
// plugin can replace, disable or add to them.
import type { HookLabel, SubmitTrace } from "./submitTrace.ts"
import { makeRegistry } from "../../registry.ts"

export interface ReplyHook {
  readonly id: string
  /** Runs before a reply is asked for; the request waits for it, its failure doesn't stop it. */
  readonly beforeReply?: () => Promise<unknown>
  /** A chat's state changed on the server. */
  readonly stateChanged?: (chatId: string) => void
}

export const replyHooks = makeRegistry<ReplyHook>()

// Keep plugin identifiers and error messages out of reports.
const hookLabel = (id: string, index: number): HookLabel =>
  id === "editor.live-text"
    ? "text editors"
    : id === "connections.model-settings"
      ? "model settings"
      : `other hook ${index + 1}`

export const prepareReply = async (
  trace?: SubmitTrace,
  cancelLabel: "Cancel send" | "Cancel reply" = "Cancel reply"
) => {
  trace?.mark("Save editors")
  const saves = replyHooks
    .list()
    .flatMap((hook, index) => (hook.beforeReply ? [{ label: hookLabel(hook.id, index), task: runHook(hook) }] : []))
  if (trace) return trace.waitForEditors(saves, cancelLabel)
  await Promise.allSettled(saves.map(({ task }) => task))
  return true
}

// A synchronous throw from an extension is treated like a rejected save.
const runHook = async (hook: ReplyHook) => hook.beforeReply?.()

export const beforeReply = () => prepareReply().then(() => undefined)

export const chatStateChanged = (chatId: string) => {
  for (const hook of replyHooks.list()) hook.stateChanged?.(chatId)
}
