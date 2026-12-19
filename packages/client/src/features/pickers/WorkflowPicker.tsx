import type { ComponentProps } from "react"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { PickerPopover, PickerFooterButton } from "./PickerParts.tsx"
import { LibraryPicker } from "./PresetPicker.tsx"
import type { EditedWorkflowSelection, WorkflowSelection } from "./workflowSelection.ts"
import { dropdown, Trigger } from "./PanelPickers.tsx"

export function WorkflowPickerPopover({
  selection,
  onEdit,
  onNew,
  ...props
}: Omit<ComponentProps<typeof PickerPopover>, "title" | "children" | "footer"> & {
  selection: WorkflowSelection | EditedWorkflowSelection
  onEdit?: () => void
  onNew?: () => void
}) {
  return (
    <PickerPopover
      {...props}
      title="Workflow"
      onOpen={selection.refresh}
      {...(onEdit
        ? {
            footer: (close: () => void) => (
              <PickerFooterButton
                hint="Open the Workflow tab."
                onClick={() => {
                  close()
                  onEdit()
                }}
              >
                {selection.builtin ? "Inspect workflow…" : "Edit workflow…"}
              </PickerFooterButton>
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
