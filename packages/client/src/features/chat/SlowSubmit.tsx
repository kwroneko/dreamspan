import { useState, useSyncExternalStore } from "react"
import { copyText } from "../../copyText.ts"
import { Button } from "../../ui/Button.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { useSession } from "../../session.ts"
import { buildCheckSummary } from "../../staleBuild.tsx"
import { composerWorkspace } from "./composerWorkspace.ts"
import { chatDebug } from "./submitTrace.ts"
import type { ChatSession } from "./session.ts"

const noop = () => () => {}
const noCancel = () => null

// Both entry points must work locally, even after dismissing the banner.
export function useChatDiagnostics(session: ChatSession) {
  const workspace = composerWorkspace(session, useSession().user.id)
  const debug = chatDebug(session)
  const { slow } = useSyncExternalStore(workspace.subscribe, workspace.snapshot)
  const active = useSyncExternalStore(workspace.subscribe, workspace.current)
  const cancel = useSyncExternalStore(active?.subscribe ?? noop, active?.cancellation ?? noCancel)
  const notice = useSyncExternalStore(debug.subscribe, debug.snapshot)
  const capture = () =>
    [debug.report(session.snapshot(), workspace.snapshot().slow), `Last server check: ${buildCheckSummary()}`].join(
      "\n"
    )
  const dismiss = () => {
    workspace.dismissSlow()
    debug.dismiss()
  }
  return { slow, active, notice, cancel, capture, dismiss }
}

const waiting = {
  "Composer setup": "Still preparing the message box.",
  "Message edit": "Still saving your message edit.",
  Swipe: "Still requesting a new swipe.",
  Continue: "Still requesting a continuation."
}

// Mounted by the chat, independently of the composer and virtualized message rows.
export function SlowSubmit({ session }: { session: ChatSession }) {
  const { slow, active, notice, cancel, capture, dismiss } = useChatDiagnostics(session)
  if (!slow && !notice) return null
  const status = cancel
    ? "Waiting for editors to save."
    : slow && active === slow
      ? "This request is taking longer than usual."
      : notice && !notice.finished
        ? waiting[notice.kind]
        : "Your last slow request finished."
  return (
    <Banner
      key={`${slow?.started}-${notice?.started}`}
      status={status}
      cancel={cancel}
      capture={capture}
      dismiss={dismiss}
    />
  )
}

function Banner({
  status,
  cancel,
  capture,
  dismiss
}: Pick<ReturnType<typeof useChatDiagnostics>, "cancel" | "capture" | "dismiss"> & { status: string }) {
  const [manual, setManual] = useState<string | null>(null)
  const copy = async () => {
    const report = capture()
    try {
      await copyText(report)
      setManual(null)
      showToast({ title: "Debug info copied", description: "You can paste it into your bug report." })
    } catch {
      setManual(report)
    }
  }
  return (
    <div className="chat-column shrink-0 rounded-md border border-border bg-surface-raised px-2 py-1 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-1">
        <span role="status" className="mr-auto">
          {status}
        </span>
        {cancel && (
          <Button size="chip" onClick={cancel.cancel}>
            {cancel.label}
          </Button>
        )}
        <Button
          size="chip"
          className="px-2"
          hint="Copies timings and connection status. No chat text or account details."
          onClick={() => void copy()}
        >
          Copy debug info
        </Button>
        <Button size="chip" variant="ghost" className="px-2" aria-label="Dismiss debug info" onClick={dismiss}>
          Dismiss
        </Button>
      </div>
      {manual && (
        <>
          <p>Clipboard unavailable. Select and copy the report below.</p>
          <pre className="max-h-28 overflow-auto text-text select-all">{manual}</pre>
        </>
      )}
    </div>
  )
}
