// Tab-wide timing for the small set of requests that can delay a chat action.
// Never accept the message body, headers, plugin names or error text.
const tracked = new Set([
  "OpenComposer",
  "SaveComposer",
  "GetComposerChoice",
  "SetComposerChoice",
  "GetComposerImages",
  "SetComposerImage",
  "ReadPath",
  "GetCast",
  "SaveEditorDraft",
  "SaveUserDraft",
  "EndUserDraft",
  "EditModel",
  "ListVersions",
  "GetMessageDraft",
  "SaveMessageDraft",
  "AmendVersion",
  "EditVersion",
  "WriteVersion",
  "SendMessage",
  "Generate",
  "Regenerate",
  "ContinueVersion"
])

type Timing = { tag: string; start: number }
const pending = new Map<string | number, Timing>()
const slow: Array<Timing & { end: number }> = []

export const requestStarted = (id: string | number, tag: string) => {
  if (!tracked.has(tag)) return
  if (pending.size >= 128) pending.delete(pending.keys().next().value!)
  pending.set(id, { tag, start: performance.now() })
}

export const requestEnded = (id: string | number) => {
  const request = pending.get(id)
  if (!request) return
  pending.delete(id)
  const end = performance.now()
  if (end - request.start < 1000) return
  slow.push({ ...request, end })
  if (slow.length > 8) slow.shift()
}

export const clearPendingRequests = () => pending.clear()

export const requestTimings = () => {
  const now = performance.now()
  const outstanding = new Map<string, { count: number; oldest: number }>()
  for (const { tag, start } of pending.values()) {
    const group = outstanding.get(tag)
    if (group) group.count++
    else outstanding.set(tag, { count: 1, oldest: start })
  }
  const waits = [...outstanding].map(
    ([tag, { count, oldest }]) => `${tag}${count > 1 ? ` x${count}` : ""} ${Math.round(now - oldest)}ms`
  )
  const recent = slow
    .filter(({ end }) => now - end < 120_000)
    .map(({ tag, start, end }) => `${tag} ${Math.round(end - start)}ms (${Math.round(now - end)}ms ago)`)
  return [
    `Tab chat RPCs pending: ${waits.join(", ") || "none"}`,
    ...(recent.length ? [`Recent slow RPCs: ${recent.join(", ")}`] : [])
  ].join("\n")
}
