// Who receives a note, in the Notes panel and the large editor (spec/NOTE-AUDIENCES.md §2): the
// agents' tabs, the audience in a note's header, and "Who receives this note?".
import type { NoteRecipient } from "@dreamspan/shared/chatSetupApi.ts"
import type { NoteAgent, NoteAudience } from "@dreamspan/shared/noteAudience.ts"
import { useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { Checkbox, RadioGroup } from "../../ui/Choice.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { ALL_NOTES, audienceView, everyAgent, receives, withAgent } from "./noteAudience.ts"

/** All, then one tab per agent, as the Model and Prompt preset tabs look. */
export function NoteAgentTabs({
  agents,
  value,
  onChange
}: {
  agents: ReadonlyArray<NoteAgent>
  value: string
  onChange: (tab: string) => void
}) {
  return (
    <div data-note-tabs className="min-w-0 shrink-0 overflow-x-auto">
      <Segmented
        label="Notes by agent"
        size="compact"
        value={value}
        onValueChange={onChange}
        inlineDescription={false}
        options={[
          { value: ALL_NOTES, label: "All", description: "Every note, whoever receives it." },
          ...agents.map(({ id, name }) => ({
            value: id,
            label: name,
            description: `The notes ${name} receives. A note added here is for ${name} only.`
          }))
        ]}
      />
    </div>
  )
}

interface ChoiceProps {
  /** The note's name, for the controls' accessible names. */
  title: string
  audience: NoteAudience
  agents: ReadonlyArray<NoteAgent>
  recipients: ReadonlyArray<NoteRecipient> | undefined
  onChange: (audience: NoteAudience) => void
}

/** All agents, or a tick for each, with Only beside it to pick just that one. */
function AudienceChoice({ title, audience, agents, recipients, onChange }: ChoiceProps) {
  const { gone } = audienceView(audience, agents, recipients)
  const last = audience?.length === 1 ? audience[0] : undefined
  const tick = (id: string, on: boolean) => {
    const next = withAgent(audience, agents, id, on)
    if (next !== null) onChange(next)
  }
  const lastHint = "A note needs at least one agent. To stop sending it, switch the note off."
  return (
    <div data-note-audience-choice className="flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto p-0.5">
      <RadioGroup
        aria-label={`Who receives ${title}`}
        value={audience === null ? "all" : "chosen"}
        onValueChange={(value) => onChange(value === "all" ? null : everyAgent(agents))}
        options={[
          { value: "all", label: "All agents", description: "Agents added to the workflow later too." },
          { value: "chosen", label: "Only the agents ticked" }
        ]}
      />
      <ul aria-label={`Agents that receive ${title}`} className="flex flex-col gap-0.5">
        {agents.map(({ id, name }) => (
          <li key={id} className="flex min-h-8 min-w-0 items-center justify-between gap-2">
            <Checkbox
              checked={receives(audience, id)}
              disabled={last === id}
              hint={last === id ? lastHint : undefined}
              hintInline={false}
              onCheckedChange={(on) => tick(id, on)}
            >
              <span className="[overflow-wrap:anywhere]">{name}</span>
            </Checkbox>
            <Button
              variant="ghost"
              className="h-7! px-2! text-xs"
              aria-label={`Only ${name}`}
              hint={`Sends this note to ${name} and to no other agent.`}
              disabled={last === id}
              focusableWhenDisabled
              onClick={() => onChange([id])}
            >
              Only
            </Button>
          </li>
        ))}
        {gone.map(({ id, name }) => (
          <li key={id} className="flex min-h-8 min-w-0 items-center">
            <Checkbox
              checked
              disabled={last === id}
              hint={last === id ? "Pick who receives this note instead." : undefined}
              hintInline={false}
              description="Not in this chat's workflow"
              onCheckedChange={(on) => tick(id, on)}
            >
              <span className="[overflow-wrap:anywhere]">{name}</span>
            </Checkbox>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">To send it to no one, switch the note off.</p>
    </div>
  )
}

const headerButton =
  "inline-flex h-6 max-w-full min-w-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"

/** The audience in a note's header: it opens "Who receives this note?", and the note with it. */
export function AudienceButton({ onOpen, ...choice }: ChoiceProps & { onOpen: () => void }) {
  const [open, setOpen] = useState(false)
  const view = audienceView(choice.audience, choice.agents, choice.recipients)
  return (
    <span data-note-audience className="inline-flex max-w-1/2 min-w-0 shrink-0">
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) onOpen()
          setOpen(next)
        }}
        title="Who receives this note?"
        side="bottom"
        align="end"
        triggerClassName={`${headerButton} ${view.nobody ? "text-warning!" : ""}`}
        triggerLabel={`Who receives ${choice.title}: ${view.nobody ? `no agent here (${view.full})` : view.full}`}
        hint={
          view.nobody
            ? `For ${view.full}, not in this chat's workflow, so no agent receives it. Click to choose.`
            : `Received by ${choice.audience === null ? "every agent" : view.full}. Click to choose.`
        }
        trigger={
          <>
            <Icon name={view.nobody ? "alert" : "people"} size={12} className="shrink-0" />
            <span data-layout-name className="min-w-0 truncate">
              {view.label}
            </span>
          </>
        }
      >
        <AudienceChoice {...choice} />
      </Popover>
    </span>
  )
}

const REPLACEMENT =
  "This is what's left of a card field after a passage was moved out of it. Every agent receives it, so the passage never shows up again. Choose who gets the passage on the moved note."

/** In the header of a moved passage's replacement, whose audience can't be chosen. */
export function EveryAgentLabel() {
  return (
    <Tooltip label={REPLACEMENT}>
      <span
        data-note-audience
        tabIndex={0}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        <Icon name="people" size={12} className="shrink-0" />
        All agents
      </span>
    </Tooltip>
  )
}

/** The same choice among the note's settings. */
export function AudienceSettings(choice: ChoiceProps) {
  return (
    <section aria-label={`Who receives ${choice.title}`} className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Who receives this note?</h3>
      <AudienceChoice {...choice} />
    </section>
  )
}

export function EveryAgentSettings() {
  return <p className="text-sm text-muted">{REPLACEMENT}</p>
}

/** On a note the tab's agent no longer receives, until it's collapsed. */
export function RemovedNotice({ agent, onUndo }: { agent: string; onUndo: (() => void) | null }) {
  return (
    <div
      role="status"
      data-note-removed
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border bg-surface-raised/50 px-3 py-1.5 text-xs text-muted"
    >
      <span>Removed from {agent}. Stays here until collapsed.</span>
      {onUndo && (
        <Button
          variant="ghost"
          className="h-7! px-2! text-xs"
          hint={`Sends this note to ${agent} again, as before. Its text stays as it is.`}
          onClick={(event) => {
            // Undo goes with its notice: the audience it changed takes the focus.
            event.currentTarget
              .closest("[data-note-row]")
              ?.querySelector<HTMLElement>("[data-note-audience] button")
              ?.focus()
            onUndo()
          }}
        >
          Undo
        </Button>
      )}
    </div>
  )
}
