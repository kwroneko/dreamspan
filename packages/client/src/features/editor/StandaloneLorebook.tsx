import { Tooltip } from "../../ui/Tooltip.tsx"
import type { LorebookPreset } from "@dreamspan/shared/chatSetupApi.ts"
import type { LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import { Link, useNavigate } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Card } from "../../ui/Surface.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { useDeletedToast } from "../bin/deleted.ts"
import type { Caller } from "./caller.ts"
import { LorebookForm } from "./LorebookForm.tsx"
import { type EditorStore, useEditorState, useValue } from "./store.ts"

const BOOK: ReadonlyArray<string> = []

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`

/**
 * A lorebook's line: the chats it was added to. The presets that send it are listed just below
 * it (`LorebookUse`).
 */
export const addedTo = (chats: number) =>
  chats === 0 ? "Not added to any chat yet." : chats === 1 ? "Added to 1 chat." : `Added to ${chats} chats.`

/**
 * Registered standalone lorebook section: how many entries it has, and the prompt presets that
 * send it (as saved), each a link to its editor. The chats it was added to are the editor's
 * header line.
 */
export function LorebookUse({ store, call }: { store: EditorStore; call: Caller }) {
  const entries = useValue<LorebookDoc | undefined>(store, BOOK)?.entries.length ?? 0
  const revision = useEditorState(store).snapshot?.ref.headRevisionId
  const [presets, setPresets] = useState<ReadonlyArray<LorebookPreset> | null>(null)
  useEffect(() => {
    let live = true
    void call((client) => client("LorebookPresets", { ref: store.refId })).then(
      (result) => live && result.ok && setPresets(result.value)
    )
    return () => {
      live = false
    }
  }, [call, store.refId, revision])
  return (
    <section aria-label="Where it's used" className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
      <p className="shrink-0 text-sm font-semibold">{count(entries, "entry", "entries")}</p>
      {presets !== null && presets.length > 0 && (
        <p className="text-sm text-muted">
          Sent with the prompt {presets.length === 1 ? "preset" : "presets"}{" "}
          {presets.map((preset, index) => (
            <span key={preset.refId}>
              {index > 0 && ", "}
              <Tooltip label={`Opens the prompt preset ${preset.label}.`}>
                <Link
                  to="/library/$refId"
                  params={{ refId: preset.refId }}
                  className="text-accent underline-offset-4 hover:underline"
                >
                  {preset.label}
                </Link>
              </Tooltip>
              {!preset.enabled && " (switched off there)"}
            </span>
          ))}
          , in every chat using {presets.length === 1 ? "it" : "them"}.
        </p>
      )}
    </section>
  )
}

/** Registered standalone lorebook section: the book's settings and its entries, as field drafts. */
export function StandaloneLorebook({ store }: { store: EditorStore }) {
  return (
    <Card>
      <LorebookForm store={store} root={BOOK} absent="This lorebook is empty." />
    </Card>
  )
}

/** Moves a standalone library lorebook to the recycle bin, flushing typed drafts first. */
export function DeleteLorebookButton({ store, onClose }: { store: EditorStore; onClose?: (() => void) | undefined }) {
  const action = useAction()
  const deleted = useDeletedToast()
  const navigate = useNavigate()
  const label = useEditorState(store).snapshot?.ref.label ?? "this lorebook"
  const remove = async () => {
    if (action.pending) return
    await store.flush()
    const result = await action.run((client) => client("DeleteLorebook", { refId: store.refId }), ["library", "bin"])
    if (result.ok) {
      deleted(result.value)
      if (onClose) onClose()
      else void navigate({ to: "/library", search: { kind: "lorebook" } })
    } else {
      showToast({ title: `Couldn’t delete ${label}`, description: result.error.message })
    }
  }
  return (
    <Button
      variant="ghost"
      className="text-danger hover:text-danger"
      aria-label="Delete"
      hint="Moves this lorebook to the bin. Undo or restore it from the bin."
      pending={action.pending}
      onClick={() => void remove()}
    >
      <Icon name="trash" />
      <span data-narrow-label>Delete</span>
    </Button>
  )
}
