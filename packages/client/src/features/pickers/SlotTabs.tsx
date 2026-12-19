import type { ResolvedModelSlot, ResolvedPresetSlot, ResolvedToolSlot } from "@dreamspan/shared/workflowResolution.ts"
import { Icon } from "../../ui/Icon.tsx"
import { Segmented } from "../../ui/Segmented.tsx"

type Slot = ResolvedModelSlot | ResolvedPresetSlot | ResolvedToolSlot
export function SlotTabs({
  slots,
  active,
  onChange
}: {
  slots: readonly Slot[]
  active: Slot
  onChange: (key: string) => void
}) {
  if (slots.length < 2) return null
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-1.5">
      <div className="overflow-x-auto">
        <Segmented
          label="Workflow slots"
          size="compact"
          value={active.scopeKey}
          onValueChange={onChange}
          inlineDescription={false}
          options={slots.map((s) => {
            const warning = "needsSetup" in s && s.needsSetup
            const changed = "isFollowingMain" in s && s.slot.id !== "main" && !s.isFollowingMain
            return {
              value: s.scopeKey,
              description: s.slot.description ?? s.slot.label,
              label: (
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  {s.slot.label}
                  {s.locked && (
                    <span role="img" aria-label="Locked for this chat">
                      <Icon name="lock" size={11} />
                    </span>
                  )}
                  {(warning || changed) && (
                    <span
                      role="img"
                      aria-label={warning ? "Setup needed" : "Customized"}
                      className={`size-1.5 rounded-full ${warning ? "bg-warning" : "bg-accent"}`}
                    />
                  )}
                </span>
              )
            }
          })}
        />
      </div>
      {active.slot.description && (
        <p className="max-h-16 overflow-y-auto text-xs text-muted [overflow-wrap:anywhere]">
          {active.slot.description}
        </p>
      )}
    </div>
  )
}
