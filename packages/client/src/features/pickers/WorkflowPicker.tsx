import type { ComponentProps } from "react"
import type { StageTrigger } from "@dreamspan/shared/docs/workflow.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { PickerPopover, PickerFooterButton } from "./PickerParts.tsx"
import { LibraryPicker } from "./PresetPicker.tsx"
import type { EditedWorkflowSelection, WorkflowSelection } from "./workflowSelection.ts"
import { dropdown, Trigger } from "./PanelPickers.tsx"

/**
 * Conditional per-chat trigger strip for enabled background stages (`Auto` vs `On demand`).
 * Renders nothing when the active workflow has no enabled background stages or when editing
 * standalone workflow documents outside a chat.
 */
export function BackgroundTriggersStrip({
  selection,
  surface = "panel"
}: {
  selection: WorkflowSelection | EditedWorkflowSelection
  surface?: "popover" | "panel"
}) {
  if (
    !("canOverrideStageTriggers" in selection) ||
    !selection.canOverrideStageTriggers ||
    selection.backgroundStages.length === 0
  ) {
    return null
  }
  const rows = (
    <div className="flex flex-col gap-1.5">
      {selection.backgroundStages.map((stage) => (
        <div key={stage.id} className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-xs font-medium text-text">{stage.name}</span>
            {stage.waitsOnManualNames.length > 0 && (
              <span className="truncate text-[11px] text-muted">Runs after {stage.waitsOnManualNames.join(", ")}</span>
            )}
          </div>
          <Segmented<StageTrigger>
            label={`${stage.name} trigger for this chat`}
            size="compact"
            inlineDescription={false}
            value={stage.effectiveTrigger}
            onValueChange={(next) => {
              if (next !== stage.effectiveTrigger) void selection.setStageTrigger(stage.id, next)
            }}
            options={[
              {
                value: "auto",
                label: "Auto",
                description: `Run ${stage.name} automatically on every turn in this chat${stage.defaultTrigger === "auto" ? " (workflow default)" : ""}.`
              },
              {
                value: "manual",
                label: "On demand",
                description: `Skip auto-run in this chat; run ${stage.name} manually from any message${stage.defaultTrigger === "manual" ? " (workflow default)" : ""}.`
              }
            ]}
          />
        </div>
      ))}
    </div>
  )
  if (surface === "popover") {
    return (
      <div className="flex min-w-0 flex-col gap-1.5 px-2 pb-2" data-background-triggers="popover">
        <span className="text-[11px] font-medium text-muted">Background stages · this chat</span>
        {rows}
      </div>
    )
  }
  return (
    <section
      aria-label="Background stages for this chat"
      data-background-triggers="panel"
      className="mb-3 flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface-raised/50 p-2.5"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-text">Background stages</span>
        <span className="text-[11px] text-muted">This chat</span>
      </div>
      {rows}
    </section>
  )
}

export function WorkflowPickerPopover({
  selection,
  onEdit,
  onNew,
  showBackgroundTriggers = true,
  ...props
}: Omit<ComponentProps<typeof PickerPopover>, "title" | "children" | "footer"> & {
  selection: WorkflowSelection | EditedWorkflowSelection
  onEdit?: () => void
  onNew?: () => void
  showBackgroundTriggers?: boolean
}) {
  const hasBackgroundStrip =
    showBackgroundTriggers &&
    "canOverrideStageTriggers" in selection &&
    selection.canOverrideStageTriggers &&
    selection.backgroundStages.length > 0
  return (
    <PickerPopover
      {...props}
      title="Workflow"
      onOpen={selection.refresh}
      {...(onEdit || hasBackgroundStrip
        ? {
            footer: (close: () => void) => (
              <>
                {hasBackgroundStrip && <BackgroundTriggersStrip selection={selection} surface="popover" />}
                {onEdit && (
                  <div className={hasBackgroundStrip ? "border-t border-border pt-2" : undefined}>
                    <PickerFooterButton
                      hint="Open the Workflow tab."
                      onClick={() => {
                        close()
                        onEdit()
                      }}
                    >
                      {selection.builtin ? "Inspect workflow…" : "Edit workflow…"}
                    </PickerFooterButton>
                  </div>
                )}
              </>
            )
          }
        : {})}
    >
      {(body) => (
        <LibraryPicker
          {...body}
          workflow
          selection={selection}
          onNew={() => {
            if (onNew) {
              body.onChosen()
              onNew()
              return
            }
            if (!("createNew" in selection)) return
            void selection.createNew().then((ref) => {
              if (ref) {
                body.onChosen()
                onEdit?.()
              }
            })
          }}
        />
      )}
    </PickerPopover>
  )
}

export function WorkflowTabPicker({ selection }: { selection: WorkflowSelection }) {
  return (
    <div className="mb-3 flex min-w-0 items-center gap-2 border-b border-border pb-3">
      <WorkflowPickerPopover
        selection={selection}
        showBackgroundTriggers={false}
        side="bottom"
        triggerClassName={dropdown}
        trigger={<Trigger text={selection.label ?? "…"} />}
        triggerLabel={`Workflow: ${selection.label ?? "loading"}. Change it`}
      />
      <Button
        hint="Create a workflow and open its settings."
        pending={selection.pending}
        aria-label="New workflow"
        onClick={() => void selection.createNew()}
      >
        <Icon name="plus" size={14} />
        New
      </Button>
    </div>
  )
}
