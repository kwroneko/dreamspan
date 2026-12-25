import type { PresetPrompt, PromptOrderEntry } from "@dreamspan/shared/docs/preset.ts"
import {
  WORKSHOP_TURN,
  hasWorkshopSections,
  isWorkshopSection,
  workshopOverride,
  workshopSectionsFor
} from "@dreamspan/shared/workshopPreset.ts"
import { useState } from "react"
import { Block } from "../../ui/Block.tsx"
import { Button } from "../../ui/Button.tsx"
import { ConfirmDialog } from "../../ui/Dialog.tsx"
import { addPresetPrompt } from "./presetDraft.ts"
import { type EditorStore, useText } from "./store.ts"

/** The preview uses the same prompts we would copy, including unsaved edits to Main and Workshop turn. */
export function WorkshopInstructions({
  store,
  prompts,
  order,
  reveal
}: {
  store: EditorStore
  prompts: ReadonlyArray<PresetPrompt>
  order: ReadonlyArray<PromptOrderEntry>
  reveal: (id: string) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const main = useText(store, ["prompts", "identifier=main", "content"])
  const turn = useText(store, ["prompts", `identifier=${WORKSHOP_TURN}`, "content"])
  const current = prompts.map((p) =>
    p.identifier === "main" ? { ...p, content: main } : p.identifier === WORKSHOP_TURN ? { ...p, content: turn } : p
  )
  const override = workshopOverride(current)
  const custom = hasWorkshopSections(prompts)
  // Deleted prompts still exist until Save. Reusing an id would resurrect its old text.
  const sections = custom ? [] : workshopSectionsFor(current, order, store.held()?.deleted)
  const previewable = sections.filter(({ prompt }) => !prompt.marker)
  const customize = () => {
    const next = [...order]
    const history = next.findIndex((e) => e.identifier === "chatHistory")
    let at = history < 0 ? next.length : history
    for (const { prompt, enabled } of sections) {
      next.splice(at++, 0, { identifier: prompt.identifier, enabled })
      addPresetPrompt(store, prompt, [...next])
    }
    const first = sections[0]?.prompt.identifier
    if (first) reveal(first)
  }

  return (
    <Block data-workshop-sections className="my-1 flex flex-col gap-2 px-3 py-2 text-sm">
      <div>
        <h3 className="font-medium">Workshop instructions</h3>
        <p className="text-xs leading-5 text-muted">
          {custom
            ? "This preset uses its own Workshop sections. Disabled or deleted sections stay out."
            : override
              ? "The Workshop turn prompt replaces the default instructions."
              : "This preset inherits the default Workshop instructions. They have no effect in story chats."}
        </p>
      </div>
      {!custom && !override && previewable.length > 0 && (
        <div className="divide-y divide-border">
          {previewable.map(({ prompt }) => (
            <details key={prompt.identifier} className="py-1">
              <summary className="cursor-pointer py-1">{prompt.name}</summary>
              <p className="pb-2 text-sm leading-6 whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                {prompt.content}
              </p>
            </details>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {!custom && (
          <Button
            className="h-8! px-2!"
            hint={
              override
                ? "Adds the sections switched off and keeps your Workshop turn prompt."
                : "Copy these instructions into the prompt order. Your copy will keep its text when the defaults change."
            }
            onClick={customize}
          >
            Customize instructions
          </Button>
        )}
        {(custom || override) && (
          <Button
            className="h-8! px-2!"
            hint="Review what will be removed before restoring automatic updates."
            onClick={() => setConfirming(true)}
          >
            Restore inherited defaults
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Restore inherited defaults?"
        description={`Saving will remove ${custom ? "your Workshop sections and their placement" : ""}${custom && override ? " and " : ""}${override ? "your Workshop turn override" : ""}. Main and Workspace instructions stay. This preset will follow future changes to the Workshop defaults.`}
        confirmLabel="Restore defaults"
        onConfirm={() => {
          setConfirming(false)
          for (const prompt of prompts) {
            if (isWorkshopSection(prompt) || prompt.identifier === override?.identifier)
              store.deletePrompt(prompt.identifier)
          }
        }}
      />
    </Block>
  )
}
