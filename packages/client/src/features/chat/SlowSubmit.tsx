import { useState, useSyncExternalStore } from "react"
import { copyText } from "../../copyText.ts"
import { Button } from "../../ui/Button.tsx"
import { showToast } from "../../ui/Toast.tsx"
import type { SubmitTrace } from "./submitTrace.ts"

export function SlowSubmit({ trace, dismiss }: { trace: SubmitTrace; dismiss: () => void }) {
  const cancel = useSyncExternalStore(trace.subscribe, trace.cancellation)
  const [manual, setManual] = useState(false)
  const copy = async () => {
    try {
      await copyText(trace.report())
      setManual(false)
      showToast({ title: "Debug info copied", description: "You can paste it into your bug report." })
    } catch {
      setManual(true)
    }
  }
  return (
    <div className="rounded-md border border-border bg-surface-raised px-2 py-1 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-1">
        <span role="status" className="mr-auto">
          {cancel
            ? "Waiting for editors to save."
            : trace.done
              ? "Your last slow request finished."
              : "This request is taking longer than usual."}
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
          <pre className="max-h-28 overflow-auto text-text select-all">{trace.report()}</pre>
        </>
      )}
    </div>
  )
}
