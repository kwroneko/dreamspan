// One change a workshop run made outside the chat (spec/WORKSHOP.md §3.6), with Undo and Open: in
// its step's row and in the Changes tab. Undo is refused once the item changed since (an edit by
// hand, say); the reason shows with Open beside it, to look at its history first.
import { syncClientPlugins } from "../../pluginLifecycle.ts"
import { type StoryScope as Scope } from "@dreamspan/shared/branchNaming.ts"
import type { StoryAt } from "@dreamspan/shared/chat.ts"
import { StoryScope } from "./StoryScope.tsx"
import { fullyReverted } from "./changeRows.ts"
import { Link } from "@tanstack/react-router"
import { useState } from "react"
import { useAction } from "../../actions.tsx"
import { Button, buttonClass } from "../../ui/Button.tsx"
import { ConfirmDialog } from "../../ui/Dialog.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import {
  EFFECTS_KEY,
  effectId,
  effectKey,
  effectState,
  openHint,
  opensNow,
  openTarget,
  revertable,
  undoable,
  undoHint,
  type RolloutEffect
} from "./effects.ts"

export function EffectRow({
  effect,
  when = false,
  inBin = false
}: {
  effect: RolloutEffect
  when?: boolean
  /** A later change of the assistant's put the item in the bin. */
  inBin?: boolean
}) {
  const action = useAction()
  const [shown, setShown] = useState(effect)
  // A newer read of the same change wins over what the last undo returned.
  const current = shown.undoneAt !== null && effect.undoneAt === null ? shown : effect
  const target = openTarget(current)
  // A made item that's undone is in the bin, as a deleted one is until its undo: there's nothing to open.
  const opens = target !== null && opensNow(current) && !(inBin && current.kind !== "library.delete")
  const state = effectState(current)
  const [note, setNote] = useState<string | null>(null)
  const [ask, setAsk] = useState(false)
  const keys = [EFFECTS_KEY, "library", "chats", "chat-lists", "bin"]
  const undo = async (binAnyway = false) => {
    setNote(null)
    const result = await action.run(
      (client) => client("UndoRolloutEffect", { ...effectKey(current), ...(binAnyway ? { binAnyway } : {}) }),
      keys
    )
    if (result.ok) {
      setShown(result.value)
      setAsk(false)
      if (current.kind.startsWith("plugin.")) await syncClientPlugins()
    } else if (current.kind === "library.create" && !binAnyway) setAsk(true)
  }
  // An edit is reverted, keeping later edits (spec/WORKSHOP-CARDS.md §8.1); one that conflicts
  // writes nothing and says where to choose.
  const revert = async () => {
    setNote(null)
    const result = await action.run((client) => client("RevertChange", { effects: [effectKey(current)] }), keys)
    if (result.ok && result.value.conflicts.length > 0)
      setNote(
        "Not reverted: It changed since in a field this change touched. Revert it from its change row to choose what to keep."
      )
  }
  const redo = async () => {
    setNote(null)
    for (const reversalId of current.reversion?.reversals ?? []) {
      const result = await action.run(
        (client) => client("RedoChange", { reversalId, effect: effectKey(current) }),
        keys
      )
      if (!result.ok) return
      if (result.value.conflicts.length > 0) {
        setNote("Not redone: Changed since. Open its change view and choose Redo to resolve the conflict.")
        return
      }
    }
  }
  return (
    <div data-effect={effectId(current)} data-effect-kind={current.kind} className="flex flex-col gap-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
          {current.subagent && <span className="font-normal text-muted">{current.subagent.handle}: </span>}
          {current.undo?.storyScope ? (
            <>
              {String(current.undo.scopeTitle)} ·{" "}
              <StoryScope
                scope={current.undo.storyScope as Scope}
                at={
                  (current.undo.storyAt as StoryAt | undefined) ??
                  (typeof current.undo.forkId === "string"
                    ? {
                        chatId: current.targetId as StoryAt["chatId"],
                        forkId: current.undo.forkId as StoryAt["forkId"]
                      }
                    : undefined)
                }
              />
            </>
          ) : (
            current.title
          )}
        </span>
        {state && <Badge>{state}</Badge>}
        {when && <span className="text-muted">{new Date(current.createdAt).toLocaleString()}</span>}
        <span className="ml-auto flex shrink-0 flex-wrap gap-1">
          {current.targetKind === "command.unsandboxed" && (
            <Tooltip label="This command ran directly on the server, without a sandbox.">
              <span tabIndex={0} data-effect-unsandboxed>
                <Badge tone="warning">No sandbox</Badge>
              </span>
            </Tooltip>
          )}
          {current.kind === "shell.run" && (
            <Tooltip label="A command can’t be undone. The files it changed keep their earlier versions.">
              <span className="text-muted" tabIndex={0} data-effect-permanent>
                Can’t be undone from the app
              </span>
            </Tooltip>
          )}
          {current.kind === "subagent.copy" && (
            <Tooltip label="The copy stays until you delete it in Files. Nothing in it is merged back on its own.">
              <span className="text-muted" tabIndex={0} data-effect-permanent>
                Kept
              </span>
            </Tooltip>
          )}
          {current.kind === "mcp.call" && (
            <Tooltip label="The server made this change; undo it there if you need to.">
              <span className="text-muted" tabIndex={0} data-effect-permanent>
                Can’t be undone from the app
              </span>
            </Tooltip>
          )}
          {undoable(current) && (
            <Button
              variant="ghost"
              className="h-7 px-2 text-xs"
              pending={action.pending}
              hint={undoHint(current)}
              onClick={() => void (revertable(current) ? revert() : undo())}
            >
              {revertable(current) ? "Revert" : "Undo"}
            </Button>
          )}
          {fullyReverted(current) && current.undoneAt === null && (current.reversion?.reversals.length ?? 0) > 0 && (
            <Button
              variant="ghost"
              className="h-7 px-2 text-xs"
              pending={action.pending}
              hint="Puts this change back, keeping edits made since, as a new revision."
              onClick={() => void redo()}
            >
              Redo
            </Button>
          )}
          {opens && (
            <Tooltip label={openHint(current)}>
              <Link
                to={target.to}
                params={target.params as never}
                {...("search" in target ? { search: target.search as never } : {})}
                className={`${buttonClass("ghost")} h-7 px-2 text-xs`}
              >
                Open
              </Link>
            </Tooltip>
          )}
        </span>
      </div>
      {current.commandReview && (
        <details className="min-w-0 [overflow-wrap:anywhere]">
          <summary
            className={current.commandReview.failed ? "cursor-pointer text-danger" : "cursor-pointer text-muted"}
          >
            {current.commandReview.status} · {current.commandReview.id}
          </summary>
          {current.commandReview.changes && <p className="mt-1 whitespace-pre-wrap">{current.commandReview.changes}</p>}
          {current.commandReview.output && (
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-surface p-2">
              {current.commandReview.output}
            </pre>
          )}
        </details>
      )}
      {action.error && !ask && (
        <p role="alert" className="text-danger [overflow-wrap:anywhere]">
          Not {revertable(current) ? "reverted" : "undone"}: {action.error.message}
        </p>
      )}
      {note && (
        <p role="alert" className="text-danger [overflow-wrap:anywhere]">
          {note}
        </p>
      )}
      <ConfirmDialog
        open={ask}
        onOpenChange={setAsk}
        title="Move it to the bin?"
        description="It was changed since, or a chat uses it. Move it to the bin anyway? You can restore it from the bin."
        confirmLabel="Move to the bin"
        confirmHint="Moves it to the bin as it is now."
        pending={action.pending}
        onConfirm={() => void undo(true)}
      />
    </div>
  )
}
