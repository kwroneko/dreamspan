import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { useState } from "react"
import {
  BUILTIN_MODEL_SLOTS,
  BUILTIN_PRESET_SLOTS,
  BUILTIN_TOOL_SLOTS,
  builtinModelSlot,
  builtinPresetSlot,
  builtinToolSlot,
  isBuiltinSlotId,
  isValidWorkflowSlug
} from "@dreamspan/shared/builtins/slots.ts"
import type {
  WorkflowDoc,
  WorkflowModelSlot,
  WorkflowPresetSlot,
  WorkflowToolSlot,
  ToolSlotSuggestedKind
} from "@dreamspan/shared/docs/workflow.ts"
import { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { Checkbox, Switch } from "../../ui/Choice.tsx"
import { Field, Input } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import { useImageModelChoiceList } from "../chat/modelChoices.ts"
import { useModelSlots, usePresetCatalog } from "../pickers/workflowSelection.ts"
import { TextField } from "./controls.tsx"
import { useDurableText } from "./durable.tsx"
import type { EditorStore } from "./store.ts"
import type { WorkflowView } from "./WorkflowEditor.tsx"
import { toggled } from "./workflowGraph.ts"

type Group = keyof WorkflowDoc["slots"]
type Slot = WorkflowModelSlot | WorkflowPresetSlot | WorkflowToolSlot
const groups = [
  { key: "models", label: "Model", shared: BUILTIN_MODEL_SLOTS.map((s) => builtinModelSlot(s.id)) },
  { key: "presets", label: "Preset", shared: BUILTIN_PRESET_SLOTS.map((s) => builtinPresetSlot(s.id)) },
  { key: "tools", label: "Tool", shared: BUILTIN_TOOL_SLOTS.map((s) => builtinToolSlot(s.id)) }
] as const
const kinds: readonly { value: ToolSlotSuggestedKind; label: string }[] = [
  { value: "mcp", label: "MCP servers" },
  { value: "image_model", label: "Image models" },
  { value: "builtin", label: "Built-in tools" }
]
const servers = AppClient.query("ListStoryMcpServers", undefined, { reactivityKeys: ["mcp"] })
const replyTools = AppClient.query("ListReplyTools", {})
type Bindings = Record<Group, Map<string, string>>

function BoundSlots(props: WorkflowView) {
  const { session, refId } = props
  const { workflow, slots: models, main, presets, tools, ready } = useModelSlots(session ?? null)
  const { labelFor } = usePresetCatalog(session ?? null)
  const imagePicks = tools.flatMap(({ items }) =>
    items.filter((t) => t.kind === "image_model").map(formatModelSlotPick)
  )
  const images = useImageModelChoiceList(imagePicks.length > 0, imagePicks)
  const catalog = useAtomValue(replyTools)
  const mcp = useAtomValue(servers)
  const bindings: Bindings = { models: new Map(), presets: new Map(), tools: new Map() }
  for (const slot of models)
    bindings.models.set(
      slot.slot.id,
      (slot.isFollowingMain ? "Same as Main · " : "") +
        (slot.models
          .map(
            (m) =>
              main.models.find((c) => c.value === formatModelSlotPick(m))?.label ??
              (main.loaded ? "Model unavailable" : "Loading model…")
          )
          .join(", ") || "No model")
    )
  for (const slot of presets)
    bindings.presets.set(slot.slot.id, (slot.isFollowingMain ? "Same as Main · " : "") + labelFor(slot.preset.ref))
  for (const slot of tools)
    bindings.tools.set(
      slot.slot.id,
      slot.items
        .map((item) => {
          if (item.kind === "builtin") {
            const tool = AsyncResult.isSuccess(catalog) ? catalog.value.tools.find((t) => t.id === item.toolId) : null
            return tool?.explanation || tool?.label || "Built-in tool unavailable"
          }
          if (item.kind === "image_model")
            return (
              images.choices.find((c) => c.value === formatModelSlotPick(item))?.label ||
              item.label ||
              (images.loaded ? "Image model unavailable" : "Loading image model…")
            )
          const server = AsyncResult.isSuccess(mcp) ? mcp.value.find((s) => s.connectionId === item.connectionId) : null
          return (server?.name ?? "MCP server") + (item.tools ? " · " + item.tools.join(", ") : "")
        })
        .join(", ") || "No tools"
    )
  return <SlotGroups {...props} bindings={ready && workflow.value === refId ? bindings : undefined} />
}

export function WorkflowSlots(props: WorkflowView) {
  return props.session ? <BoundSlots {...props} /> : <SlotGroups {...props} />
}

function SlotGroups({ doc, store, bindings, layout }: WorkflowView & { bindings?: Bindings | undefined }) {
  return (
    <div className="flex flex-col gap-5">
      <p className="text-muted">
        Shared slots keep their selections across workflows. Custom slots belong to this workflow.
      </p>
      {groups.map(({ key, label, shared }) => {
        const declared = doc.slots[key]
        const custom = declared.filter((s) => s.scope === "custom")
        if (!store && !declared.length) return null
        return (
          <section key={key} className="flex min-w-0 flex-col gap-2">
            <h3 className="text-base font-semibold">{label} slots</h3>
            <div
              className={
                layout === "document"
                  ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,19rem),1fr))] items-start gap-2"
                  : "flex flex-col gap-2"
              }
            >
              {[...shared, ...custom].map((def) => {
                const slot = declared.find((s) => s.id === def.id)
                if (!slot && !store) return null
                const locked = key !== "tools" && def.id === "main"
                const used = doc.stages.filter((s) =>
                  key === "tools"
                    ? s.toolSlots.includes(def.id)
                    : key === "presets"
                      ? s.presetSlot === def.id
                      : s.modelSlot === def.id || s.subagentModelSlot === def.id
                )
                const reason = locked
                  ? "Reply always uses Main."
                  : used.length
                    ? `In use by ${used.map((s) => s.name).join(", ")}. Choose another slot there first.`
                    : undefined
                const path = ["slots", key, `id=${def.id}`]
                const tool = slot as WorkflowToolSlot
                const bound = bindings?.[key].get(def.id)
                return (
                  <div
                    key={def.id}
                    className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {def.scope === "builtin" ? (
                        <Switch
                          checked={!!slot}
                          disabled={!store || !!reason || (!slot && declared.length >= 32)}
                          hint={reason}
                          onCheckedChange={(on) => (on ? store?.setValue(path, def) : void store?.removeItem(path))}
                        >
                          {def.label}
                        </Switch>
                      ) : (
                        <strong>{def.label || def.id}</strong>
                      )}
                      <Badge>
                        {def.scope === "custom" ? "Custom" : "Shared"}
                        {"cardinality" in def && def.cardinality === "multi" ? " · Multi" : ""}
                      </Badge>
                    </div>
                    {slot && (
                      <>
                        {bound && <p className="text-xs text-accent">This chat · {bound}</p>}
                        {store && slot.scope === "custom" && (
                          <>
                            <TextField store={store} path={[...path, "label"]} label="Label" />
                            {"cardinality" in slot && (
                              <Field label="Models" description={reason}>
                                <Select
                                  disabled={!!reason}
                                  value={slot.cardinality}
                                  items={[
                                    { value: "single", label: "Single" },
                                    { value: "multi", label: "Multi" }
                                  ]}
                                  onValueChange={(v) => store.setValue([...path, "cardinality"], v)}
                                />
                              </Field>
                            )}
                          </>
                        )}
                        {store ? (
                          <TextField store={store} path={[...path, "description"]} label="Description" rows={2} />
                        ) : (
                          <p className="text-muted">{slot.description}</p>
                        )}
                        {key === "tools" && (
                          <>
                            <Checkbox
                              checked={!!tool.required}
                              disabled={!store}
                              onCheckedChange={(v) => store?.setValue([...path, "required"], v)}
                            >
                              Required
                            </Checkbox>
                            <fieldset className="flex min-w-0 flex-col gap-1">
                              <legend className="mb-1 text-xs text-muted">Suggest first</legend>
                              {kinds.map(({ value, label }) => (
                                <Checkbox
                                  key={value}
                                  checked={!!tool.suggestedKinds?.includes(value)}
                                  disabled={!store}
                                  onCheckedChange={(on) =>
                                    store?.setValue(
                                      [...path, "suggestedKinds"],
                                      toggled(tool.suggestedKinds ?? [], value, on)
                                    )
                                  }
                                >
                                  {label}
                                </Checkbox>
                              ))}
                            </fieldset>
                          </>
                        )}
                        {store && slot.scope === "custom" && (
                          <SlotId store={store} group={key} slot={slot} doc={doc} reason={reason} />
                        )}
                      </>
                    )}
                  </div>
                )
              })}
            </div>
            {store && (
              <Button
                className="self-start"
                disabled={declared.length >= 32}
                onClick={() => {
                  let n = 1
                  while (declared.some((s) => s.id === `custom-${n}`)) n++
                  const id = `custom-${n}`
                  store.setValue(["slots", key, `id=${id}`], {
                    id,
                    label: `Custom ${label.toLowerCase()} ${n}`,
                    scope: "custom",
                    ...(key === "models" ? { cardinality: "single" } : {})
                  })
                }}
              >
                + Add custom {label.toLowerCase()} slot
              </Button>
            )}
          </section>
        )
      })}
    </div>
  )
}

// IDs are draft path components and binding keys. Rename explicitly, carrying stage references with them.
function SlotId({
  store,
  group,
  slot,
  doc,
  reason
}: {
  store: EditorStore
  group: Group
  slot: Slot
  doc: WorkflowDoc
  reason: string | undefined
}) {
  const { id } = slot
  const draft = useDurableText(`workflow-slot:${store.refId}:${group}:${id}`, "Slot ID", id)
  const [pending, setPending] = useState(false)
  const next = draft.text
  const changed = next !== id
  const kind = group === "models" ? "model" : group === "presets" ? "preset" : "tool"
  const duplicate = doc.slots[group].some((s) => s.id === next) || isBuiltinSlotId(kind, next)
  const problem = !isValidWorkflowSlug(next)
    ? "Use 1–64 lowercase letters, digits, hyphens or underscores (not a reserved name). Start with a letter or digit."
    : duplicate
      ? "This ID is in use or reserved."
      : null
  async function remove() {
    if (pending || reason || !draft.ready) return
    setPending(true)
    try {
      if (await draft.discard()) await store.removeItem(["slots", group, `id=${id}`])
    } finally {
      setPending(false)
    }
  }
  async function rename() {
    setPending(true)
    try {
      await draft.commit(async (next) => {
        if (!isValidWorkflowSlug(next) || isBuiltinSlotId(kind, next)) return false
        const current = store.working().doc as WorkflowDoc
        const live = current.slots[group].find((s) => s.id === id)
        if (live?.scope !== "custom" || current.slots[group].some((s) => s.id === next)) return false
        store.setValue(["slots", group, `id=${next}`], { ...live, id: next })
        for (const stage of current.stages) {
          const path = ["stages", `id=${stage.id}`]
          if (group === "models" && stage.modelSlot === id) store.setValue([...path, "modelSlot"], next)
          if (group === "models" && stage.subagentModelSlot === id) store.setValue([...path, "subagentModelSlot"], next)
          if (group === "presets" && stage.presetSlot === id) store.setValue([...path, "presetSlot"], next)
          if (group === "tools" && stage.toolSlots.includes(id))
            store.setValue(
              [...path, "toolSlots"],
              stage.toolSlots.map((s) => (s === id ? next : s))
            )
        }
        await store.removeItem(["slots", group, `id=${id}`], { migrated: true })
        return true
      })
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <Field
        label="Slot ID"
        description={changed ? (problem ?? "Changing the ID resets this slot’s bindings.") : undefined}
      >
        <Input
          value={next}
          readOnly={!draft.ready || pending}
          onChange={(event) => draft.setText(event.currentTarget.value)}
        />
      </Field>
      {changed && (
        <div className="flex flex-wrap gap-1">
          <Button pending={pending} disabled={!!problem} onClick={() => void rename()}>
            Change ID
          </Button>
          <Button variant="ghost" disabled={pending} onClick={() => void draft.discard()}>
            Cancel
          </Button>
        </div>
      )}
      <Button
        variant="ghost"
        disabled={!!reason || pending || !draft.ready}
        focusableWhenDisabled
        hint={reason ?? (!draft.ready ? "Loading slot ID…" : undefined)}
        onClick={() => void remove()}
      >
        Remove slot
      </Button>
    </>
  )
}
