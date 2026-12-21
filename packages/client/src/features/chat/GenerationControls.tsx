import { SUMMARY } from "@dreamspan/shared/subagents.ts"
import { formatModelSlotPick, SLOT_SAME } from "@dreamspan/shared/workflowResolution.ts"
import { Link, useNavigate } from "@tanstack/react-router"
import { useActiveSlot, useModelSlots, usePresetSlots, useWorkflowSelection } from "../pickers/workflowSelection.ts"
import { SlotTabs } from "../pickers/SlotTabs.tsx"
import { WorkflowPickerPopover } from "../pickers/WorkflowPicker.tsx"
import { ModelTabPicker } from "../pickers/PanelPickers.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { ErrorAlert, useAction } from "../../actions.tsx"
// Account selections: the strip's model and preset chips, and their side panel tabs.
import type { Model } from "@dreamspan/shared/providers.ts"
import { Icon } from "../../ui/Icon.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { useEffect, useState } from "react"

import { ModelSettingsEditor } from "../connections/models.tsx"
import type { ChatSession, ChatView } from "./session.ts"
import { useIsPanelTab } from "./panels.tsx"
import { ChipText, chipClass, LoadingChip, PopoverRow } from "./nextReplyStrip.tsx"
import { ModelPickerPopover } from "../pickers/ModelPicker.tsx"
import { PresetPickerPopover } from "../pickers/PresetPicker.tsx"

/**
 * The next-reply strip's model chip: the chat lock, or the account's model
 * (DESIGN §2.2: switched here, its settings in the side panel). "…" until both it and the
 * model list are read, so "Choose a model" never flashes before the real one. Its popover is
 * the shared model picker (`features/pickers`), as the Model tab's.
 */
export function ModelChip({
  session,
  view,
  onSettings
}: {
  /** Null in a chat not made yet: the model follows the account. */
  session: ChatSession | null
  view: ChatView
  onSettings: (tab: "model") => void
}) {
  const navigate = useNavigate()
  const modelPanel = useIsPanelTab("model", view)
  const { slots, selection: forSlot, main, workflow, loading: slotsLoading } = useModelSlots(session)
  const tabs = useActiveSlot(slots, workflow.scope)
  const selection = forSlot(tabs.active)
  const isSubagentsTab = tabs.active.slot.id === "subagents"
  const warning = slots.some((s) => s.needsSetup === true)
  const count = slots.filter((s) => s.slot.id !== "main" && !s.isFollowingMain && !s.needsSetup).length
  const formatPick = (pick: string) =>
    pick === SLOT_SAME
      ? workflow.workshop
        ? "Same as this chat's model"
        : "Same as Main"
      : pick === SUMMARY
        ? "This chat's summary model"
        : (main.models.find((m) => m.value === pick)?.label ?? "Unavailable")
  const breakdown = slots.map((s) => (
    <div key={s.scopeKey}>
      {s.slot.label} ·{" "}
      {s.rawPicks.length > 0
        ? s.rawPicks.map(formatPick).join(", ")
        : s.needsSetup
          ? "None (assistant can't start any)"
          : "No model"}
    </div>
  ))
  const { current: chosen, value: current, loaded } = main
  if (view.loading || !loaded || slotsLoading) return <LoadingChip label="Model" />
  // A model no list has (its connection gone, say) says so, and the chip still opens to choose one.
  const short = chosen
    ? chosen.label.slice(chosen.label.indexOf(" · ") + 3)
    : current !== null
      ? "Model not found"
      : "Choose a model"
  return (
    <ModelPickerPopover
      tabs={<SlotTabs {...tabs} label={workflow.workshop ? "Model slots" : "Workflow slots"} />}
      scopeKey={tabs.active.scopeKey}
      selection={selection}
      triggerLabel={chosen ? `Model: ${chosen.label}. Change the model` : "Choose a model"}
      hint={
        slots.length > 1
          ? breakdown
          : chosen
            ? `Model for the next reply: ${chosen.label}`
            : current !== null
              ? "Your model isn't in any connection's list now: choose another"
              : "No model chosen yet"
      }
      triggerClassName={chipClass(warning ? "warning" : "neutral")}
      trigger={
        <>
          {main.lock?.locked && (
            <span role="img" aria-label="Model locked for this chat">
              <Icon name="lock" size={12} />
            </span>
          )}
          {warning && (
            <span
              role="img"
              aria-label="No subagent models picked"
              className="size-1.5 shrink-0 rounded-full bg-warning"
            />
          )}
          <ChipText>
            {short}
            {count > 0 && <span className="text-muted"> · +{count}</span>}
          </ChipText>
        </>
      }
      {...(modelPanel || isSubagentsTab
        ? {
            footer: (close: () => void) => (
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                {modelPanel && (
                  <PopoverRow
                    className={isSubagentsTab ? "w-auto" : "w-full"}
                    onClick={() => {
                      close()
                      onSettings("model")
                    }}
                  >
                    Model settings…
                  </PopoverRow>
                )}
                {isSubagentsTab && (
                  <PopoverRow
                    className={modelPanel ? "w-auto" : "w-full"}
                    hint="Open Settings → Assistant tools to edit subagent aliases, notes, limits and types; Back returns to this chat"
                    onClick={() => {
                      close()
                      void navigate({ to: "/settings/assistant-tools" })
                    }}
                  >
                    Subagent settings…
                  </PopoverRow>
                )}
              </div>
            )
          }
        : {})}
    />
  )
}

/**
 * The next-reply strip's prompt preset chip, with "Edit preset…" opening it in the side panel.
 * Its popover is the shared preset picker (`features/pickers`), as the Prompt preset tab's.
 */
export function PresetChip({
  session,
  view,
  onSettings
}: {
  session: ChatSession | null
  view: ChatView
  onSettings: (tab: "preset") => void
}) {
  const presetPanel = useIsPanelTab("preset", view)
  const { slots, selection: forSlot, labelFor, workflow } = usePresetSlots(session)
  const tabs = useActiveSlot(slots, workflow.scope)
  const selection = forSlot(tabs.active)
  const main = forSlot(slots.find((s) => s.slot.id === "main")!)
  const count = slots.filter((s) => s.slot.id !== "main" && !s.isFollowingMain).length
  const label = main.label
  if (view.loading || label === null || workflow.loading) return <LoadingChip label="Prompt preset" />
  return (
    <PresetPickerPopover
      tabs={<SlotTabs {...tabs} />}
      scopeKey={tabs.active.scopeKey}
      place="composer"
      selection={selection}
      triggerLabel={`Prompt preset: ${label}. Change the preset`}
      hint={
        slots.length > 1
          ? slots.map((s) => (
              <div key={s.scopeKey}>
                {s.slot.label} · {s.isFollowingMain ? "Same as Main" : labelFor(s.preset.ref)}
              </div>
            ))
          : `Prompt preset for the next reply: ${label}`
      }
      triggerClassName={chipClass()}
      trigger={
        <>
          {main.lock?.locked && (
            <span role="img" aria-label="Preset locked for this chat">
              <Icon name="lock" size={12} />
            </span>
          )}
          <ChipText>
            {label}
            {count > 0 && <span className="text-muted"> · +{count}</span>}
          </ChipText>
        </>
      }
      {...(presetPanel
        ? {
            footer: (close: () => void) => (
              <PopoverRow
                onClick={() => {
                  close()
                  onSettings("preset")
                }}
              >
                Edit preset…
              </PopoverRow>
            )
          }
        : {})}
    />
  )
}

export function WorkflowChip({
  session,
  view,
  onSettings
}: {
  session: ChatSession | null
  view: ChatView
  onSettings: (tab: "workflow") => void
}) {
  const workflowPanel = useIsPanelTab("workflow", view)
  const selection = useWorkflowSelection(session)
  if (selection.workshop) return null
  if (!selection.label) return <LoadingChip label="Workflow" />
  return (
    <WorkflowPickerPopover
      selection={selection}
      triggerClassName={chipClass()}
      triggerLabel={`Workflow: ${selection.label}. Change the workflow for this chat`}
      hint={selection.doc?.description ?? selection.label}
      trigger={<ChipText>{selection.label}</ChipText>}
      {...(workflowPanel ? { onEdit: () => onSettings("workflow") } : {})}
    />
  )
}

export function GenerationSettingsPanel({ session }: { session: ChatSession | null }) {
  const { slots, selection: forSlot, main, workflow, loading: slotsLoading } = useModelSlots(session)
  const tabs = useActiveSlot(slots, workflow.scope)
  const { active } = tabs
  const selection = forSlot(active)
  const scope = `${workflow.scope}:${active.scopeKey}`
  const [picked, setPicked] = useState<{ scope: string; value: string } | null>(null)
  if (picked && picked.scope !== scope) setPicked(null)
  const choices = active.models.map((m) => formatModelSlotPick(m))
  const value = choices.find((v) => v === picked?.value && scope === picked.scope) ?? choices[0]
  const model = main.models.find((m) => m.value === value)
  if (slotsLoading) return <p role="status">Loading model…</p>
  return (
    <>
      <div className="flex flex-col gap-3">
        <SlotTabs {...tabs} label={workflow.workshop ? "Model slots" : "Workflow slots"} />
        <ModelTabPicker key={scope} selection={selection} />
      </div>
      {active.slot.id === "subagents" && (
        <p className="mb-3 text-xs text-muted">
          Aliases, notes, limits and subagent types live in{" "}
          <Tooltip label="Open Settings → Assistant tools to edit subagent aliases, notes, limits and types; Back returns to this chat">
            <Link
              to="/settings/assistant-tools"
              className="rounded-sm text-accent underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
            >
              Subagent settings
            </Link>
          </Tooltip>
          .
        </p>
      )}
      {active.isFollowingMain && (
        <p className="mb-2 text-sm text-muted">Following Main ({main.current?.label ?? "no model chosen"})</p>
      )}
      {!active.isFollowingMain && active.rawPicks.includes(SUMMARY) && choices.length === 0 && (
        <p className="mb-2 text-sm text-muted">Follows this chat's summary model when summaries are on.</p>
      )}
      {choices.length > 1 && (
        <div className="mb-2 overflow-x-auto">
          <Segmented
            label="Model settings"
            size="compact"
            value={value ?? null}
            onValueChange={(value) => setPicked({ scope, value })}
            options={choices.map((v) => ({
              value: v,
              label: main.models.find((m) => m.value === v)?.modelKey ?? "Unavailable",
              description: main.models.find((m) => m.value === v)?.label ?? "Model unavailable"
            }))}
          />
        </div>
      )}
      {value && (
        <BoundSettings
          key={value}
          target={active.models[choices.indexOf(value)]!}
          connectionName={model?.connectionName ?? null}
          locked={active.locked}
        />
      )}
    </>
  )
}

function BoundSettings({
  target,
  connectionName,
  locked
}: {
  target: { connection: Model["connectionId"]; model: Model["id"] }
  connectionName: string | null
  locked: boolean
}) {
  const action = useAction()
  // Undefined while it's read; null when its connection doesn't list it.
  const [model, setModel] = useState<Model | null | undefined>(undefined)
  // Bumped after a save, so the name above the form shows what was saved.
  const [saves, setSaves] = useState(0)
  useEffect(() => {
    let live = true

    void action
      .run((client) => client("ListModels", { connectionId: target.connection, includeHidden: true }))
      .then((result) => {
        if (live && result.ok) setModel(result.value.find((entry) => entry.id === target.model) ?? null)
      })
    return () => {
      live = false
    }
  }, [target.connection, target.model, saves]) // eslint-disable-line react-hooks/exhaustive-deps
  if (action.error) return <ErrorAlert error={action.error} />
  if (model === null)
    return <p className="text-sm text-muted">This model isn't in its connection's list now: choose another above.</p>
  if (!model || model.id !== target.model)
    return (
      <p role="status" className="text-sm text-muted">
        Loading the model's settings…
      </p>
    )

  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="font-medium [overflow-wrap:anywhere]" data-testid="model-panel-name">
          {model.overrides.name ?? model.upstream.name ?? model.key}
          {connectionName && <span className="font-normal text-muted"> on {connectionName}</span>}
        </p>
        <p className="text-xs text-muted">
          {locked
            ? "This chat keeps this model when you change it elsewhere."
            : "Your current model for chats without a lock."}
        </p>
      </div>
      <ModelSettingsEditor key={model.id} model={model} onSaved={() => setSaves((n) => n + 1)} />
    </div>
  )
}
