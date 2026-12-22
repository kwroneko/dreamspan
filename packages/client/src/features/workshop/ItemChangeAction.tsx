import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
// A change row's action (spec/WORKSHOP-CARDS.md §7.2, §8.1): Revert for an edit, taking the
// turn's change back field by field on the item as it is now, as a new revision (later edits
// stay); Undo for an item the turn made, to the bin, asking first when it changed since or a chat
// uses it. Done, it says "Reverted" (with Redo) or "Undone", muted. A revert that conflicts writes
// nothing and opens the change view to choose. The change view's header shows the same.
import type { ReversalOutcome } from "@dreamspan/shared/workshopApi.ts"
import { useEffect, useRef, useState } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { ConfirmDialog } from "../../ui/Dialog.tsx"
import { linkMenuProps } from "../../ui/linkMenuState.ts"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { openNearProps } from "../workbench/kinds.ts"
import {
  type ChangeReply,
  changeViewHref,
  type ItemChange,
  itemReverted,
  itemUndone,
  liveKeys,
  standingReverts
} from "./changeRows.ts"
import { EFFECTS_KEY, effectKey, undoable } from "./effects.ts"

/** What a library change touches: the lists to read again after it. */
export const CHANGE_KEYS = [EFFECTS_KEY, "library", "chats", "chat-lists", "bin"]

/** "Reverted the assistant's change of 14:02": the new revision's message. */
export const revertMessage = (item: ItemChange) => {
  const at = item.effects.at(0)?.createdAt
  const time = at ? new Date(at).toLocaleTimeString([], { timeStyle: "short" }) : null
  return time ? `Reverted the assistant's change of ${time}` : "Reverted the assistant's change"
}

const actionHint = (item: ItemChange) =>
  item.created
    ? `Moves ${item.label} to the bin, with what this reply wrote in it.`
    : item.file
      ? "Takes this reply's change out of the card file, keeping later edits. The file as it is now is kept as an earlier version."
      : `Takes this reply's change out of ${item.label}, keeping later edits, as a new revision.`

const muted = "shrink-0 rounded-sm px-2 text-xs text-muted outline-none focus-visible:ring-2 focus-visible:ring-focus"

/** "Ove Brekke was changed since and is still in use: your default persona, “Ledger”." */
export const askText = (name: string, changed: boolean, uses: ReadonlyArray<string>) => {
  const inUse = `is still in use: ${uses.join(", ")}`
  if (changed && uses.length > 0) return `${name} was changed since and ${inUse}.`
  return changed ? `${name} was changed since.` : `${name} ${inUse}.`
}

function RestoreChange({ item }: { item: ItemChange }) {
  const action = useAction()
  const [confirm, setConfirm] = useState(false)
  const state = item.effects.find((effect) => effect.undo?.head === item.to)?.swipe
  const bin = item.created && itemUndone(item) ? state?.binItemId : undefined
  const rowVersion = state?.rowVersion
  if (item.file || (!bin && (item.created || !state?.head || state.head === item.to || rowVersion === undefined)))
    return null
  const restore = async () => {
    const result = bin
      ? await action.run((client) => client("RestoreBinItem", { itemId: bin }), CHANGE_KEYS)
      : await action.run(
          (client) =>
            client("RestoreRevision", {
              refId: item.refId as RefId,
              revisionId: item.to as RevisionId,
              expectedRowVersion: rowVersion!,
              message: "Restored this workshop reply’s version"
            }),
          CHANGE_KEYS
        )
    if (result.ok) setConfirm(false)
  }
  return (
    <>
      <Button
        variant="ghost"
        className="h-7 px-2 text-xs"
        data-change-restore
        pending={action.pending}
        onClick={() => {
          if (!bin && state?.manualSince) setConfirm(true)
          else void restore()
        }}
      >
        {bin ? "Restore" : "Restore this version"}
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Restore this version of ${item.label}?`}
        description="You edited this item since the reply. Those edits will remain in Versions."
        confirmLabel="Restore this version"
        pending={action.pending}
        onConfirm={() => void restore()}
      />
      {action.error && (
        <span role="alert" className="text-xs text-danger">
          {action.error.message}
        </span>
      )}
    </>
  )
}

export function ItemChangeAction({
  item,
  reply,
  onConflicts
}: {
  item: ItemChange
  /** The reply, to open the change view when a revert conflicts. */
  reply?: ChangeReply
  /** In the change view: show the conflicts there instead of opening it. */
  onConflicts?: (outcome: ReversalOutcome, reversalId?: string) => void
}) {
  const action = useAction()
  const [conflicted, setConflicted] = useState(false)
  const [redoConflict, setRedoConflict] = useState<string | null>(null)
  const [ask, setAsk] = useState<string | null>(null)
  const resolve = useRef<HTMLAnchorElement>(null)
  // A revert that conflicts opens the change view where the row's count would.
  useEffect(() => {
    if (conflicted) resolve.current?.click()
  }, [conflicted])
  const reverted = itemReverted(item)
  if (itemUndone(item) || reverted) {
    const reverts = standingReverts(item)
    const redo = async () => {
      setRedoConflict(null)
      for (const reversalId of reverts) {
        const result = await action.run((client) => client("RedoChange", { reversalId }), CHANGE_KEYS)
        if (!result.ok) return
        if (result.value.conflicts.length > 0) {
          if (onConflicts) onConflicts(result.value, reversalId)
          else setRedoConflict(reversalId)
          return
        }
      }
    }
    return (
      <span className="flex shrink-0 items-center gap-1">
        <Tooltip
          label={
            item.created
              ? `${item.label} is in the bin.`
              : item.file
                ? "This reply's change was taken out of the card file."
                : `This reply's change was taken out of ${item.label}.`
          }
        >
          <span tabIndex={0} data-change-state className={muted}>
            {item.created ? "Undone" : "Reverted"}
          </span>
        </Tooltip>
        <RestoreChange item={item} />
        {reverted && reverts.length > 0 && (
          <Button
            variant="ghost"
            className="h-7 px-2 text-xs"
            pending={action.pending}
            hint="Puts this reply's change back, keeping edits made since, as a new revision."
            onClick={() => void redo()}
            data-change-redo
          >
            Redo
          </Button>
        )}
        {(action.error || (redoConflict !== null && reverts.includes(redoConflict))) && (
          <span role="alert" className="text-xs text-danger [overflow-wrap:anywhere]">
            Not redone:{" "}
            {action.error?.message ?? "Changed since. Open its change view and choose Redo to resolve the conflict."}
          </span>
        )}
      </span>
    )
  }
  const pending = item.effects.filter(undoable)
  if (pending.length === 0) return null
  const undo = async (binAnyway = false) => {
    // The writer bins the created item with the edits the reply made to it.
    for (const effect of pending.filter((e) => e.kind === "library.create")) {
      const result = await action.run(
        (client) => client("UndoRolloutEffect", { ...effectKey(effect), ...(binAnyway ? { binAnyway } : {}) }),
        CHANGE_KEYS
      )
      if (!result.ok) {
        const confirmation = binAnyway ? undefined : result.error.binConfirmation
        if (confirmation) action.clearError()
        setAsk(confirmation ? askText(item.label, confirmation.changed, confirmation.uses ?? []) : null)
        return
      }
    }
    setAsk(null)
  }
  const revert = async () => {
    setConflicted(false)
    const result = await action.run(
      (client) => client("RevertChange", { effects: liveKeys(item), message: revertMessage(item) }),
      CHANGE_KEYS
    )
    if (!result.ok || result.value.conflicts.length === 0) return
    if (onConflicts) onConflicts(result.value)
    else setConflicted(true)
  }
  return (
    // A refusal wraps beside the item's name, never over it.
    <span className="flex max-w-3/5 shrink-0 flex-col items-end gap-1">
      <RestoreChange item={item} />
      <Button
        variant="ghost"
        className="h-7 px-2 text-xs"
        pending={action.pending}
        hint={actionHint(item)}
        onClick={() => void (item.created ? undo() : revert())}
        data-change-action
      >
        {item.created ? "Undo" : "Revert"}
      </Button>
      {conflicted && reply && (
        <Tooltip label="Opens what changed, to choose for each field whether to keep it as it is now.">
          <a
            ref={resolve}
            href={`${changeViewHref(item, reply)}&resolve=1`}
            data-change-resolve
            className="rounded-sm text-xs text-accent underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
            {...openNearProps(
              item.file ? "files.card-change" : "library.change",
              `/library/${encodeURIComponent(item.refId)}`
            )}
            {...linkMenuProps}
          >
            Changed since: choose what to keep
          </a>
        </Tooltip>
      )}
      {action.error && (
        <span role="alert" className="text-right text-xs text-danger [overflow-wrap:anywhere]">
          Not {item.created ? "undone" : "reverted"}: {action.error.message}
        </span>
      )}
      <ConfirmDialog
        open={ask !== null}
        onOpenChange={(open) => !open && setAsk(null)}
        title={`Move ${item.label} to the bin?`}
        description={`${ask ?? ""} Move it to the bin anyway? You can restore it from the bin.`}
        confirmLabel="Move to the bin"
        confirmHint={`Moves ${item.label} to the bin as it is now.`}
        pending={action.pending}
        onConfirm={() => void undo(true)}
      />
    </span>
  )
}
