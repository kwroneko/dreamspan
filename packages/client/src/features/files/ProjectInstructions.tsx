import { useEffect, useState } from "react"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { ProjectInstructions } from "@dreamspan/shared/workshopApi.ts"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { onFolderChanged } from "./live.ts"

interface Position {
  chatId: ChatId
  slotId: SlotId | null
  forkId: ForkId | null
}

export function InstructionReview({ position, folder }: { position: Position; folder: string | null }) {
  const read = useAction()
  const write = useAction()
  const [list, setList] = useState<ProjectInstructions | null>(null)
  const [version, setVersion] = useState(0)
  const refresh = () => setVersion((v) => v + 1)
  const { chatId, slotId, forkId } = position
  useEffect(() => {
    let live = true
    void read
      .run((client) => client("ListProjectInstructions", { chatId, slotId, forkId }))
      .then((result) => {
        if (live) setList(result.ok ? result.value : null)
      })
    return () => {
      live = false
    }
    // useAction creates a new run function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, slotId, forkId, folder, version])
  useEffect(() => {
    if (!folder?.startsWith("/files")) return
    const parts = folder.split("/")
    const off = parts.slice(1).map((_, index) => onFolderChanged(parts.slice(0, index + 2).join("/"), refresh))
    return () => off.forEach((stop) => stop())
  }, [folder])
  const change = async (path: string, digest: string | null) => {
    if (!list) return
    await write.run((client) =>
      client("SetProjectInstructionTrust", { ...position, path, digest, revision: list.revision })
    )
    refresh()
  }
  const busy = read.pending || write.pending
  return (
    <section className="flex min-w-0 flex-col gap-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status">
          {read.pending ? "Checking files…" : list ? list.sources.filter((s) => s.active).length + " active" : ""}
        </span>
        <Button disabled={busy} onClick={refresh} hint="Check file contents and permissions again.">
          Refresh
        </Button>
      </div>
      <ErrorAlert error={read.error ?? write.error} />
      {list?.reason ? (
        <p className="text-warning">{list.reason}</p>
      ) : list?.sources.length === 0 ? (
        <p>No AGENTS.md files found in scope.</p>
      ) : null}
      {list?.sources.map(({ path, current, active, trustedDigest, reason }) => (
        <article key={path} className="flex min-w-0 flex-col items-start gap-2 border-t border-border pt-3">
          <h3 className="font-medium">
            <bdi>{path}</bdi>
          </h3>
          {active ? <Badge>Active</Badge> : <p className={trustedDigest ? "text-warning" : "text-muted"}>{reason}</p>}
          {trustedDigest && trustedDigest !== current?.digest && (
            <p className="text-xs text-muted">Previously trusted SHA-256 {trustedDigest}</p>
          )}
          {current && (
            <details key={current.digest} className="w-full">
              <summary className="cursor-pointer">Review contents</summary>
              <pre className="my-2 max-h-72 overflow-auto rounded-md bg-canvas p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {current.text}
              </pre>
              <p className="mb-2 text-xs text-muted">SHA-256 {current.digest}</p>
              {trustedDigest !== current.digest && (
                <Button
                  variant="primary"
                  disabled={busy}
                  hint="Send only this exact version as instructions to this workshop’s model."
                  onClick={() => void change(path, current.digest)}
                >
                  Trust this version
                </Button>
              )}
            </details>
          )}
          {trustedDigest && (
            <Button
              disabled={busy}
              onClick={() => void change(path, null)}
              hint="Stop sending this file on all branches of this workshop."
            >
              Revoke trust
            </Button>
          )}
        </article>
      ))}
    </section>
  )
}
