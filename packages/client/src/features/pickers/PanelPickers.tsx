// The side panel's Model and Prompt preset tabs open with the composer's pickers: a dropdown
// at the very top, the current choice selected, choosing there exactly what choosing in the
// composer does (the account's selection, every chat's next reply). Mounted above each tab's
// own content, which stays the tab's.
import { Icon } from "../../ui/Icon.tsx"
import { Button } from "../../ui/Button.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { NEW_PRESET_HINT } from "../editor/NewPreset.tsx"
import { ConnectionsLink, ModelPickerPopover } from "./ModelPicker.tsx"
import { PresetPickerPopover, useNewPreset } from "./PresetPicker.tsx"
import type { ModelSelection } from "./modelSelection.ts"
import type { PresetSelection } from "./presetSelection.ts"

/** A dropdown's trigger: the field look, the whole width up to a row of controls' (`max-w-controls`). */
export const dropdown =
  "flex h-9 w-full max-w-controls min-w-0 flex-1 items-center justify-between gap-2 rounded-md border border-border bg-surface px-3 text-left text-base text-text shadow-xs outline-none select-none hover:bg-surface-raised focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/40 disabled:opacity-60 sm:text-sm"

export function Trigger({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <>
      <span data-layout-name className={`min-w-0 truncate ${muted ? "text-muted" : ""}`}>
        {text}
      </span>
      <Icon name="down" size={14} className="text-muted" />
    </>
  )
}

function Loading({ label }: { label: string }) {
  return (
    <Tooltip label="Waits for the available choices to load.">
      <button type="button" disabled aria-label={`${label}: loading`} className={dropdown}>
        <Trigger text="…" muted />
      </button>
    </Tooltip>
  )
}

const linkClass =
  "rounded-sm text-accent underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"

export function PresetTabPicker({ selection }: { selection: PresetSelection }) {
  const created = useNewPreset(selection, "panel")
  const label = selection.label
  return (
    <section aria-label="Choose the prompt preset" className="mb-3 flex flex-col gap-1.5 border-b border-border pb-3">
      <div className="flex min-w-0 items-center gap-2">
        {label === null ? (
          <Loading label="Prompt preset for the next reply" />
        ) : (
          <PresetPickerPopover
            place="panel"
            selection={selection}
            side="bottom"
            triggerClassName={dropdown}
            triggerLabel={`Prompt preset for the next reply: ${label}. Change it`}
            hint={
              selection.overrideNotice ??
              (selection.lock?.locked
                ? "Change the preset for this chat only"
                : "Change the preset for every chat without a lock")
            }
            trigger={<Trigger text={selection.current?.archivedAt != null ? `${label} (archived)` : label} />}
          />
        )}
        <Tooltip label={`${NEW_PRESET_HINT}, chosen for the next reply and opened for editing`}>
          <Button onClick={created.start} aria-label="New preset">
            <Icon name="plus" size={14} />
            New
          </Button>
        </Tooltip>
      </div>
      {selection.overrideNotice && <p className="text-xs text-muted">{selection.overrideNotice}</p>}
      {created.dialog}
    </section>
  )
}

export function ModelTabPicker({ selection }: { selection: ModelSelection }) {
  const { current, value, loaded, models, selectedValues } = selection
  const multi = selectedValues !== undefined
  const emptyMulti = multi && selectedValues.size === 0
  const text =
    multi && selectedValues.size > 1
      ? `${selectedValues.size} models`
      : emptyMulti
        ? "None"
        : current
          ? current.label
          : value !== null
            ? "Model not found"
            : "Choose a model"
  return (
    <section aria-label="Choose the model" className="mb-3 flex flex-col gap-1.5 border-b border-border pb-3">
      {!loaded ? (
        <Loading label="Model for the next reply" />
      ) : (
        <ModelPickerPopover
          selection={selection}
          side="bottom"
          triggerClassName={dropdown}
          triggerLabel={
            multi
              ? `Subagent models: ${emptyMulti ? "none" : text}. Change them`
              : current
                ? `Model for the next reply: ${text}. Change it`
                : "Choose a model"
          }
          hint={
            selection.lock?.locked
              ? multi
                ? "Change the subagent models for this chat only"
                : "Change the model for this chat only"
              : multi
                ? "Change the subagent models for every chat without a lock"
                : "Change the model for every chat without a lock"
          }
          trigger={<Trigger text={text} muted={emptyMulti || current === undefined} />}
        />
      )}
      {loaded && models.length === 0 ? (
        <p className="text-sm text-muted">
          No connection lists a model yet. <ConnectionsLink className={linkClass}>Add a connection…</ConnectionsLink>
        </p>
      ) : loaded && emptyMulti ? (
        <p className="text-sm text-warning">No model is picked for subagents, so the assistant can't start any.</p>
      ) : loaded && value === null ? (
        <p className="text-sm text-muted">
          No model is chosen: choose the one that writes replies. Its settings show below.
        </p>
      ) : null}
    </section>
  )
}
