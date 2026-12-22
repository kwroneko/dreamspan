import { uuid } from "../../uuid.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { DEFAULT_REQUEST_CAP, MAX_REQUEST_CAP } from "@dreamspan/shared/agentLimits.ts"
import {
  bridgeDisabledDependencies,
  type StageTrigger,
  type WorkflowStage,
  type StageHandoffMode,
  type WorkflowOutputContract
} from "@dreamspan/shared/docs/workflow.ts"
import type { ContinuityMode, StageThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import { STORY_HELPER } from "@dreamspan/shared/subagents.ts"
import { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { Checkbox, Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Select } from "../../ui/Select.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { NumberField, TextField } from "./controls.tsx"
import { StageFunctions } from "../functions/StageFunctions.tsx"
import { StageJavaScript } from "./StageJavaScript.tsx"
import type { WorkflowView } from "./WorkflowEditor.tsx"
import { addStage, bypass, descendants, toggled, workflowRows } from "./workflowGraph.ts"

const pathOf = (id: string) => ["stages", `id=${id}`]
const grid = "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-3"
type Props = WorkflowView & { expanded: readonly string[]; setExpanded: (ids: readonly string[]) => void }
export function WorkflowStages(props: Props) {
  const { doc, layout, store, expanded, setExpanded } = props
  const { stages } = doc
  const name = (id: string) => stages.find((s) => s.id === id)?.name || id
  const anchor = stages.find((s) => s.kind === "reply")
  const { effectiveAfter, skippedStageIds } = bridgeDisabledDependencies(stages)
  const upstream = new Set(anchor ? effectiveAfter.get(anchor.id) : [])
  for (const id of upstream) for (const dep of effectiveAfter.get(id) ?? []) upstream.add(dep)
  const downstream = anchor ? descendants(stages, anchor.id) : new Set<string>()
  const delayed = (stage: WorkflowStage) =>
    anchor &&
    stage.enabled &&
    stage.blocking &&
    stage.kind !== "reply" &&
    !upstream.has(stage.id) &&
    !downstream.has(stage.id)
  function dependencies(stage: WorkflowStage) {
    const authored = stage.after.map((id) => name(id) + (skippedStageIds.includes(id) ? " (off)" : "")).join(", ")
    if (!stage.enabled || !stage.after.some((id) => skippedStageIds.includes(id))) return authored || "Start"
    return authored + " → " + (effectiveAfter.get(stage.id)?.map(name).join(", ") || "Start")
  }
  function add(source: WorkflowStage, action: Parameters<typeof addStage>[1]) {
    if (!store) return
    // A deleted stage can still own notes, summaries and saved attempts.
    const stage = addStage(source, action, `stage-${uuid()}`, anchor)
    const label = stage.name
    let name = label
    for (let i = 2; stages.some((s) => s.name === name); i++) name = label.slice(0, 97) + " " + i
    store.setValue(pathOf(stage.id), { ...stage, name })
    // Copied handoffs still need an execution edge to their recipients.
    for (const target of stages)
      if (stage.handoffs.some((h) => h.to === target.id))
        store.setValue([...pathOf(target.id), "after"], [...target.after, stage.id])
    setExpanded([...expanded, stage.id])
  }
  function remove(source: WorkflowStage) {
    if (!store || source.kind === "reply") return
    for (const stage of stages) {
      if (stage === source) continue
      const next = bypass(stage, source)
      if (stage.after.includes(source.id)) store.setValue([...pathOf(stage.id), "after"], next.after)
      if (stage.handoffs.length !== next.handoffs.length)
        store.setValue([...pathOf(stage.id), "handoffs"], next.handoffs)
    }
    void store.removeItem(pathOf(source.id))
    setExpanded(expanded.filter((id) => id !== source.id))
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {workflowRows(stages).map((row, i) => (
        <section key={i} className="min-w-0">
          <h3 className="mb-2 flex items-center gap-2 text-xs font-medium text-muted">
            {i > 0 && <Icon name="down" size={14} />}Step {i + 1}
            {row.length > 1 && !row.some(delayed) && <> · Parallel stages</>}
            <span className="h-px flex-1 bg-border" />
          </h3>
          <div
            className={
              layout === "document"
                ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] items-start gap-3"
                : "flex flex-col gap-2"
            }
          >
            {row.map((stage) => {
              const { id, enabled, blocking } = stage
              const reply = stage.kind === "reply"
              const open = expanded.includes(id)
              const full = stages.length >= 64
              return (
                <article
                  key={id}
                  aria-label={name(id)}
                  className={`min-w-0 rounded-lg border bg-surface ${open ? "border-accent/50" : "border-border"}`}
                >
                  <div className="flex items-start gap-2 p-3">
                    <button
                      type="button"
                      className={`flex min-w-0 flex-1 flex-col items-start gap-1.5 rounded text-left outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-focus ${enabled ? "" : "opacity-60"}`}
                      aria-expanded={open}
                      onClick={() => setExpanded(toggled(expanded, id, !open))}
                    >
                      <span className="flex flex-wrap items-center gap-1.5 font-semibold">
                        <Icon name={open ? "down" : "right"} size={14} />
                        {name(id)}
                        {reply && <Badge tone="accent">Reply</Badge>}
                        {!blocking && <Badge>Background</Badge>}
                        {!blocking && stage.trigger === "manual" && <Badge>On demand</Badge>}
                        {delayed(stage) && <Badge>Runs after Reply</Badge>}
                        {!enabled && <Badge>Off</Badge>}
                      </span>
                      <Badge wrap>After: {dependencies(stage)}</Badge>
                      <span className="text-xs text-muted">
                        {doc.slots.models.find((s) => s.id === stage.modelSlot)?.label ?? stage.modelSlot} model ·{" "}
                        {doc.slots.presets.find((s) => s.id === stage.presetSlot)?.label ?? stage.presetSlot} preset
                      </span>
                    </button>
                    <Switch
                      checked={enabled}
                      disabled={!store || reply}
                      labelHidden
                      hint={reply ? "Reply always runs." : enabled ? "Disable this stage" : "Enable this stage"}
                      onCheckedChange={(v) => store?.setValue([...pathOf(id), "enabled"], v)}
                    >
                      Enable {name(id)}
                    </Switch>
                  </div>
                  {open && <StageFields {...props} stage={stage} />}
                  {store && (
                    <div className="flex flex-wrap gap-1 border-t border-border p-2">
                      <Button size="chip" variant="ghost" disabled={full} onClick={() => add(stage, "after")}>
                        <Icon name="plus" size={12} />
                        Stage after
                      </Button>
                      <Button size="chip" variant="ghost" disabled={full} onClick={() => add(stage, "parallel")}>
                        <Icon name="plus" size={12} />
                        Parallel stage
                      </Button>
                      {open && (
                        <>
                          <Button size="chip" disabled={full} onClick={() => add(stage, "duplicate")}>
                            Duplicate stage
                          </Button>
                          <Button
                            size="chip"
                            variant="ghost"
                            disabled={reply}
                            focusableWhenDisabled
                            className="text-danger"
                            hint={
                              reply
                                ? "Every workflow needs a Reply stage."
                                : "Reconnects dependent stages to this stage’s predecessors. Revert restores the saved workflow."
                            }
                            onClick={() => remove(stage)}
                          >
                            Delete stage
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

type StageProps = WorkflowView & { stage: WorkflowStage }
function StageFields({ doc, stage, store, session, refId }: StageProps) {
  const { id, kind, after, toolSlots, builtinTools } = stage
  const reply = kind === "reply"
  const path = pathOf(id)
  const write = <K extends keyof WorkflowStage>(key: K, value: WorkflowStage[K]) =>
    store?.setValue([...path, key], value)
  const others = doc.stages.filter((s) => s.id !== id)
  const multi = doc.slots.models.filter((s) => s.cardinality === "multi")
  // What the stage is written to use, for which fields show; `StageJavaScript` reads what it would really have.
  const hasTools = builtinTools.length + toolSlots.length > 0
  const option = ({ id, label }: { id: string; label: string }) => ({ value: id, label })
  const below = descendants(doc.stages, id)
  const anchor = doc.stages.find((s) => s.kind === "reply")?.id
  const targets = others.filter((s) => below.has(s.id) || stage.handoffs.some((h) => h.to === s.id))
  const text = (key: "instructions" | "sendNudge", label: string, rows: number, about?: string) =>
    store ? (
      <TextField store={store} path={[...path, key]} label={label} rows={rows} about={about} />
    ) : (
      <div>
        <h4 className="font-medium">{label}</h4>
        <p className="mt-1 whitespace-pre-wrap text-muted">{stage[key] || "Use the default"}</p>
      </div>
    )
  return (
    <div className="flex min-w-0 flex-col gap-4 border-t border-border p-3">
      {store && <TextField store={store} path={[...path, "name"]} label="Name" />}
      <p className="text-xs text-muted">
        Stage ID · <code>{id}</code>
      </p>
      <Switch
        disabled={reply || !store}
        checked={stage.blocking}
        onCheckedChange={(v) => {
          write("blocking", v)
          if (v && stage.trigger === "manual") write("trigger", undefined)
        }}
        about="Blocking stages finish before the turn ends. Background stages continue independently."
      >
        {stage.blocking ? "Blocking" : "Background"}
      </Switch>
      {!reply && !stage.blocking && (
        <Field
          label="Trigger"
          description={
            stage.trigger === "manual"
              ? "Runs only when you click Run on a message."
              : "Runs automatically on every turn."
          }
        >
          <Select<StageTrigger>
            disabled={!store}
            value={stage.trigger ?? "auto"}
            items={[
              { value: "auto", label: "Auto (every turn)" },
              { value: "manual", label: "On demand (manual)" }
            ]}
            onValueChange={(v) => write("trigger", v === "auto" ? undefined : "manual")}
          />
        </Field>
      )}
      <fieldset className="flex min-w-0 flex-col gap-1">
        <legend className="mb-1 font-medium">Runs after</legend>
        {!after.length && <p className="text-xs text-muted">No stage dependencies.</p>}
        {others.map((s) => (
          <Checkbox
            key={s.id}
            disabled={!store}
            checked={after.includes(s.id)}
            onCheckedChange={(on) => write("after", toggled(after, s.id, on))}
          >
            {s.name || s.id}
            {!s.enabled && " · Off"}
          </Checkbox>
        ))}
      </fieldset>
      <div className={grid}>
        <Field label="Model slot">
          <Select
            disabled={!store || reply}
            value={stage.modelSlot}
            items={doc.slots.models.filter((s) => s.cardinality === "single").map(option)}
            onValueChange={(v) => write("modelSlot", v)}
          />
        </Field>
        <Field label="Preset slot">
          <Select
            disabled={!store || reply}
            value={stage.presetSlot}
            items={doc.slots.presets.map(option)}
            onValueChange={(v) => write("presetSlot", v)}
          />
        </Field>
      </div>
      <fieldset className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3">
        <legend className="px-1 text-xs font-medium text-muted">Continuity &amp; thinking</legend>
        <div className={grid}>
          <Field
            label="Persistent Agent"
            description={
              (stage.continuity ?? "per_turn") === "persistent"
                ? "Keeps this stage's own tool traces across turns without leaking into other stages."
                : "Resets this stage's tool trace after each turn."
            }
          >
            <Select<ContinuityMode>
              disabled={!store}
              value={stage.continuity ?? "per_turn"}
              items={[
                { value: "per_turn", label: "Off (per-turn reset)" },
                { value: "persistent", label: "On (persistent across turns)" }
              ]}
              onValueChange={(v) => write("continuity", v)}
            />
          </Field>
          <Field label="Thinking preservation">
            <Select<StageThinkingPreservation>
              disabled={!store}
              value={stage.thinkingPreservation ?? "inherit"}
              items={[
                { value: "inherit", label: "Inherit from chat" },
                { value: "off", label: "Off" },
                { value: "last_n", label: "Last N turns" },
                { value: "all", label: "All turns" }
              ]}
              onValueChange={(v) => write("thinkingPreservation", v === "inherit" ? undefined : v)}
            />
          </Field>
        </div>
        {stage.thinkingPreservation === "last_n" &&
          (store ? (
            <NumberField
              store={store}
              path={[...path, "thinkingLastN"]}
              label="Turns to keep (Last N)"
              min={0}
              max={100}
              integer
              optional
              about="Number of recent turns whose thinking is replayed for this stage."
            />
          ) : (
            <p className="text-xs text-muted">Turns to keep · {stage.thinkingLastN ?? 0}</p>
          ))}
      </fieldset>
      <StageTools stage={stage} disabled={!store} change={(tools) => write("builtinTools", tools)} />
      {doc.slots.tools.length > 0 && (
        <fieldset className="flex min-w-0 flex-col gap-1">
          <legend className="mb-1 font-medium">Tool slots</legend>
          {doc.slots.tools.map((s) => (
            <Checkbox
              key={s.id}
              checked={toolSlots.includes(s.id)}
              disabled={!store}
              onCheckedChange={(on) => write("toolSlots", toggled(toolSlots, s.id, on))}
            >
              {s.label}
            </Checkbox>
          ))}
        </fieldset>
      )}
      <div className="flex min-w-0 flex-col gap-2 empty:hidden">
        <StageJavaScript
          stage={stage}
          doc={doc}
          workflowKey={store?.snapshot?.ref.entityId ?? refId}
          disabled={!store}
          session={session}
          change={(mode, accepted) => {
            if (mode !== stage.javaScript) write("javaScript", mode)
            if (accepted) write("importedJavaScript", undefined)
          }}
        />
        <StageFunctions stage={stage} refId={refId} session={session} />
      </div>
      {(builtinTools.includes(STORY_HELPER) || stage.subagentModelSlot || toolSlots.length > 0) && (
        <Field
          label="Subagent model slot"
          description={!multi.length ? "Add a multi-model slot under Slots to choose a helper pool." : undefined}
        >
          <Select
            disabled={!store}
            value={stage.subagentModelSlot ?? ""}
            items={[{ value: "", label: "Default" }, ...multi.map(option)]}
            onValueChange={(v) => write("subagentModelSlot", v || undefined)}
          />
        </Field>
      )}
      {text(
        "instructions",
        "Instructions",
        6,
        reply && hasTools
          ? "Replaces the default instructions for this stage. Leave it empty to send the preset's tool guidance (Replies → Tool guidance) and how to give the reply."
          : undefined
      )}
      {!reply && (
        <fieldset className="flex min-w-0 flex-col gap-3">
          <legend className="mb-2 font-medium">Handoffs</legend>
          {!targets.length && (
            <p className="text-xs text-muted">
              No downstream stages. Set another stage to run after this one to send it a handoff.
            </p>
          )}
          {targets.map((s) => {
            const target = stage.handoffs.find((h) => h.to === s.id)
            const update = (next: WorkflowStage["handoffs"][number]) =>
              write(
                "handoffs",
                stage.handoffs.map((h) => (h === target ? next : h))
              )
            return (
              <div key={s.id} className="flex flex-wrap items-center gap-2">
                <Checkbox
                  disabled={!store || (!target && stage.handoffs.length >= 32)}
                  checked={!!target}
                  onCheckedChange={(on) =>
                    write(
                      "handoffs",
                      on
                        ? [...stage.handoffs, { to: s.id, mode: "required" }]
                        : stage.handoffs.filter((h) => h.to !== s.id)
                    )
                  }
                >
                  {s.name || s.id}
                  {!s.enabled && " · Off, skipped"}
                </Checkbox>
                {target && (
                  <>
                    <Select<StageHandoffMode>
                      ariaLabel={`Handoff to ${s.name}`}
                      disabled={!store}
                      value={target.mode}
                      items={[
                        { value: "required", label: "Required" },
                        { value: "optional", label: "Optional" }
                      ]}
                      onValueChange={(mode) => update({ to: s.id, mode })}
                    />
                    {target.mode === "required" && (
                      <Checkbox
                        disabled={!store}
                        checked={!!target.allowEmpty}
                        onCheckedChange={(allowEmpty) => update({ ...target, allowEmpty })}
                      >
                        Allow empty
                      </Checkbox>
                    )}
                  </>
                )}
              </div>
            )
          })}
          {stage.handoffs.length > 0 && (
            <Switch
              disabled={!store}
              checked={stage.includeAutoSummary !== false}
              onCheckedChange={(v) => write("includeAutoSummary", v)}
            >
              Forward dice &amp; state summary
            </Switch>
          )}
          {(stage.allowPass || (anchor && below.has(anchor))) && (
            <Switch disabled={!store} checked={!!stage.allowPass} onCheckedChange={(v) => write("allowPass", v)}>
              Allow pass (skip reply)
            </Switch>
          )}
          {(stage.receiveReplyReasoning || (anchor && descendants(doc.stages, anchor).has(id))) && (
            <Switch
              disabled={!store}
              checked={!!stage.receiveReplyReasoning}
              onCheckedChange={(v) => write("receiveReplyReasoning", v)}
            >
              Include writer reasoning
            </Switch>
          )}
        </fieldset>
      )}
      {reply && hasTools && (
        <>
          <Field label="Output contract">
            <Select<WorkflowOutputContract>
              value={stage.outputContract ?? "send_message"}
              disabled={!store}
              items={[
                { value: "send_message", label: "send_message" },
                { value: "final_text", label: "final_text" },
                { value: "both", label: "both" }
              ]}
              onValueChange={(v) => write("outputContract", v)}
            />
          </Field>
          {text("sendNudge", "Send nudge", 3)}
        </>
      )}
      {(!reply || hasTools) &&
        (store ? (
          <NumberField
            store={store}
            path={[...path, "requestCap"]}
            label="Request cap"
            min={1}
            max={MAX_REQUEST_CAP}
            integer
            optional
            about={`Allow 1 to ${MAX_REQUEST_CAP} requests. Leave blank for ${DEFAULT_REQUEST_CAP}.`}
          />
        ) : (
          <p>Request cap · {stage.requestCap ?? DEFAULT_REQUEST_CAP}</p>
        ))}
    </div>
  )
}

const catalog = AppClient.query("ListReplyTools", {})
const categories: Record<string, readonly string[]> = {
  History: ["expand_summary", "search_summaries", "search_chat", "read_messages"],
  Lore: ["lookup_lore"],
  "Notes & HUD": ["list_notes", "write_note", "edit_note", "switch_note"],
  "Working context": ["pin_context", "unpin_context"],
  "Reference files": ["ref_list_files", "ref_search_files", "ref_read_file"],
  Dice: ["roll_dice"],
  Maps: ["read_board", "preview_board", "query_board", "edit_board"],
  "Cast & cards": ["set_presence", "edit_card"],
  "Visual assets": [
    "list_assets",
    "inspect_image",
    "attach_image",
    "set_chat_background",
    "save_asset",
    "generate_image"
  ],
  Subagents: [STORY_HELPER]
}
function StageTools({
  stage,
  disabled,
  change
}: {
  stage: WorkflowStage
  disabled: boolean
  change: (ids: string[]) => void
}) {
  const result = useAtomValue(catalog)
  const tools = AsyncResult.isSuccess(result) ? result.value.tools : []
  const { builtinTools } = stage
  const known = new Set(Object.values(categories).flat())
  const extra = [...new Set([...tools.map((t) => t.id), ...builtinTools])].filter((id) => !known.has(id))
  return (
    <div>
      <h4 className="mb-1 font-medium">Built-in tools · {builtinTools.length}</h4>
      {AsyncResult.isFailure(result) && (
        <p role="alert" className="text-warning">
          The tool catalog couldn’t load.
        </p>
      )}
      <div className="divide-y divide-border">
        {Object.entries({ ...categories, Other: extra }).map(([label, ids]) => {
          const listed = ids.filter((id) => tools.some((t) => t.id === id) || builtinTools.includes(id))
          if (!listed.length) return null
          return (
            <details key={label} className="py-1.5">
              <summary className="cursor-pointer rounded-sm text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus">
                {label} · {listed.filter((id) => builtinTools.includes(id)).length}/{listed.length}
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                {listed.map((id) => {
                  const tool = tools.find((t) => t.id === id)
                  return (
                    <Checkbox
                      key={id}
                      disabled={disabled}
                      checked={builtinTools.includes(id)}
                      onCheckedChange={(on) => change(toggled(builtinTools, id, on))}
                    >
                      {tool?.explanation || tool?.label || id}
                    </Checkbox>
                  )
                })}
              </div>
            </details>
          )
        })}
      </div>
    </div>
  )
}
