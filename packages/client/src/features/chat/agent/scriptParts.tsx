// The small parts every section of an opened script uses (ScriptSteps.tsx).
import { Icon } from "../../../ui/Icon.tsx"

/** A tick, or a cross with how it ended in words: a script or call ends in more ways than failing. */
export function Ended({ text, done, uncertain = false }: { text: string; done: boolean; uncertain?: boolean }) {
  if (done)
    return (
      <>
        <Icon name="check" size={14} className="text-success" />
        <span className="sr-only">{text}</span>
      </>
    )
  const tone = uncertain ? "text-warning" : "text-danger"
  return (
    <>
      <span className={tone}>{text}</span>
      <Icon name={uncertain ? "alert" : "close"} size={14} className={tone} />
    </>
  )
}

export function Code({ text }: { text: string }) {
  return (
    <pre className="max-h-64 overflow-auto rounded-md border border-border bg-canvas px-2.5 py-2 font-mono text-xs whitespace-pre-wrap text-text [overflow-wrap:anywhere]">
      {text}
    </pre>
  )
}

export const heading = "font-sans text-[11px] font-medium text-muted"
