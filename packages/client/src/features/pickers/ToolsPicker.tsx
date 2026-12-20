import { useDurableText } from "../editor/durable.tsx"
import { useAtomValue } from "@effect/atom-react"
import type { ToolSlotItem, ToolSlotSuggestedKind } from "@dreamspan/shared/docs/workflow.ts"
import { mcpToolAllowed, type McpConnectionId } from "@dreamspan/shared/mcp.ts"
import { formatModelSlotPick, parseModelSlotPick, type ResolvedToolSlot } from "@dreamspan/shared/workflowResolution.ts"
import { Link } from "@tanstack/react-router"
import { AsyncResult, Atom } from "effect/reactivity"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { Checkbox } from "../../ui/Choice.tsx"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { ReferenceFolder } from "../chat/agent/ReferenceFolder.tsx"
import { useImageModelChoiceList, type ModelChoice } from "../chat/modelChoices.ts"
import { chipClass, ChipText } from "../chat/nextReplyStrip.tsx"
import type { ChatSession } from "../chat/session.ts"
import { ModelPicker } from "./ModelPicker.tsx"
import { useModelUse, type ModelSelection } from "./modelSelection.ts"
import { ChatLock } from "./PickerParts.tsx"
import { SlotTabs } from "./SlotTabs.tsx"
import { useActiveSlot, useActiveWorkflowSlots } from "./workflowSelection.ts"

const servers = AppClient.query("ListStoryMcpServers", undefined, { reactivityKeys: ["mcp"] })
const catalog = Atom.family((connectionId: McpConnectionId) =>
  AppClient.query("GetMcpConnection", { connectionId }, { reactivityKeys: ["mcp"] })
)
const storyTools = AppClient.query("ListReplyTools", {})
const ALL_TOOL_KINDS: readonly ToolSlotSuggestedKind[] = ["mcp", "image_model", "builtin"]
type Server = Extract<ToolSlotItem, { kind: "mcp_server" }>
type ImagePick = Extract<ToolSlotItem, { kind: "image_model" }>
type Selection = ReturnType<ReturnType<typeof useActiveWorkflowSlots>["toolSelection"]>
type Items = readonly ToolSlotItem[]
type Replace = (old: ToolSlotItem | undefined, next?: ToolSlotItem) => Promise<boolean>

const kindOfItem = (item: ToolSlotItem): ToolSlotSuggestedKind => (item.kind === "mcp_server" ? "mcp" : item.kind)

/**
 * Tool kinds rendered for a slot tab: follows `suggestedKinds` when declared (otherwise all three
 * kinds), plus any kind that already has a bound item so existing selections stay inspectable and
 * removable.
 */
export function visibleToolKinds(
  suggestedKinds: readonly ToolSlotSuggestedKind[] | undefined,
  items: readonly ToolSlotItem[]
): readonly ToolSlotSuggestedKind[] {
  const base = suggestedKinds && suggestedKinds.length > 0 ? suggestedKinds : ALL_TOOL_KINDS
  return [...new Set([...base, ...items.map(kindOfItem)])]
}

function ServerTools({
  connectionId,
  selected,
  replace
}: {
  connectionId: McpConnectionId
  selected: Server | undefined
  replace: Replace
}) {
  const result = useAtomValue(catalog(connectionId))
  if (!AsyncResult.isSuccess(result))
    return (
      <p className="text-xs text-muted">
        {AsyncResult.isFailure(result) ? "Couldn’t load the catalog." : "Loading tools…"}
      </p>
    )
  const connection = result.value
  const allowed = connection.tools.filter((t) => mcpToolAllowed(t, connection.use))
  const names = selected?.tools ?? (selected ? allowed.map((t) => t.name) : [])
  return (
    <div className="flex flex-col gap-1">
      {allowed.map((tool) => (
        <Checkbox
          key={tool.name}
          checked={names.includes(tool.name)}
          onCheckedChange={(on) => {
            const tools = on ? [...names, tool.name] : names.filter((n) => n !== tool.name)
            replace(selected, tools.length ? { kind: "mcp_server", connectionId, tools } : undefined)
          }}
        >
          {tool.name}
        </Checkbox>
      ))}
    </div>
  )
}

function Servers({ items, replace }: { items: Items; replace: Replace }) {
  const result = useAtomValue(servers)
  const [expanded, setExpanded] = useState<string | null>(null)
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium">MCP servers</h3>
      {AsyncResult.isSuccess(result) ? (
        result.value.map((server) => {
          const { connectionId, name, allowedTools, host } = server
          const selected = items.find((t): t is Server => t.kind === "mcp_server" && t.connectionId === connectionId)
          const open = expanded === connectionId
          return (
            <div key={connectionId}>
              <Checkbox
                checked={!!selected}
                disabled={!allowedTools && !selected}
                description={
                  selected?.tools ? `${selected.tools.length} selected · ${host}` : `${allowedTools} allowed · ${host}`
                }
                hint={`Calls send data to ${host} without asking. A swipe cannot undo changes on that server.`}
                hintInline={false}
                onCheckedChange={(on) => replace(selected, on ? { kind: "mcp_server", connectionId } : undefined)}
              >
                {name}
              </Checkbox>
              {!!allowedTools && (
                <div className="ml-6">
                  <Button
                    variant="ghost"
                    className="h-7! px-1 text-xs"
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : connectionId)}
                  >
                    {open ? "Hide tools" : "Choose specific tools"}
                  </Button>
                  {selected?.tools && (
                    <Button
                      variant="ghost"
                      className="h-7! px-1 text-xs"
                      onClick={() => replace(selected, { kind: "mcp_server", connectionId })}
                    >
                      Use all allowed
                    </Button>
                  )}
                  {open && <ServerTools connectionId={connectionId} selected={selected} replace={replace} />}
                </div>
              )}
            </div>
          )
        })
      ) : (
        <p>{AsyncResult.isFailure(result) ? "Couldn’t read servers." : "Loading servers…"}</p>
      )}
      {AsyncResult.isSuccess(result) &&
        items.map((item) =>
          item.kind === "mcp_server" && !result.value.some((server) => server.connectionId === item.connectionId) ? (
            <Checkbox
              key={item.connectionId}
              checked
              description={item.connectionId}
              onCheckedChange={() => replace(item)}
            >
              MCP server not found
            </Checkbox>
          ) : null
        )}
      <Link className="text-xs text-accent hover:underline" to="/settings/mcp">
        Settings → MCP servers
      </Link>
    </section>
  )
}

function ImageNote({
  place,
  label,
  item,
  replace
}: {
  place: string
  label: string
  item: ImagePick
  replace: Replace
}) {
  const saved = item.note ?? ""
  const draft = useDurableText(place, "Image model note", saved)
  return (
    <Input
      aria-label={`Note for ${label}`}
      placeholder="Optional note, e.g. wide backgrounds"
      maxLength={300}
      value={draft.text}
      readOnly={!draft.ready}
      onChange={(e) => draft.setText(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault()
          e.currentTarget.blur()
        }
      }}
      onBlur={() => {
        if (!draft.ready || draft.text.trim() === saved.trim()) return
        const saving = replace(item, { ...item, note: draft.text.trim() })
        void draft.commit(() => saving)
      }}
    />
  )
}

function Images({
  items,
  replace,
  place,
  onPick
}: {
  items: Items
  replace: Replace
  place: string
  onPick: () => void
}) {
  const selected = items.filter((t): t is ImagePick => t.kind === "image_model")
  const { choices, loaded, error } = useImageModelChoiceList(true, selected.map(formatModelSlotPick))
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Image models</h3>
        <Button
          size="chip"
          variant={selected.length === 0 ? "primary" : "secondary"}
          hint="Search and select image generation models from your connections."
          onClick={onPick}
        >
          <Icon name="sliders" size={12} />
          {selected.length === 0 ? "Choose models…" : "Change models…"}
        </Button>
      </div>
      {selected.length > 0 ? (
        <div className="flex flex-col gap-2">
          {selected.map((item) => {
            const value = formatModelSlotPick(item)
            const choice = choices.find((c) => c.value === value)
            const label = choice?.label ?? item.label ?? item.model
            return (
              <div key={value} className="flex flex-col gap-1 rounded-md border border-border bg-surface-raised/40 p-2">
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium">
                    {loaded && !choice && "Image model not found · "}
                    {label}
                  </span>
                  <Button
                    variant="ghost"
                    className="h-6! px-1.5 text-xs"
                    aria-label={`Remove ${label}`}
                    onClick={() => void replace(item)}
                  >
                    Remove
                  </Button>
                </div>
                {(!loaded || choice) && (
                  <ImageNote place={`${place}:${value}`} label={label} item={item} replace={replace} />
                )}
              </div>
            )
          })}
        </div>
      ) : !loaded ? (
        <p className="text-xs text-muted">Loading image models…</p>
      ) : choices.length === 0 ? (
        <p className="text-xs text-muted">
          {error ?? "No image models available."}{" "}
          <Link className="text-accent hover:underline" to="/settings/connections">
            Connections
          </Link>
        </p>
      ) : (
        <p className="text-xs text-muted">No image models selected.</p>
      )}
      <Link className="w-fit text-xs text-accent hover:underline" to="/settings/image-models">
        Settings → Image models
      </Link>
    </section>
  )
}

function ImageModelPickerView({
  slotLabel,
  items,
  replace,
  onBack
}: {
  slotLabel: string
  items: Items
  replace: Replace
  onBack: () => void
}) {
  const focusRef = useRef<HTMLElement>(null)
  const { used, refresh: refreshUse } = useModelUse()
  const selected = useMemo(() => items.filter((t): t is ImagePick => t.kind === "image_model"), [items])
  const selectedKeys = useMemo(() => selected.map(formatModelSlotPick), [selected])
  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys])
  const { choices, loaded, error, retry } = useImageModelChoiceList(true, selectedKeys)

  useEffect(() => {
    focusRef.current?.focus()
  }, [])

  const models = useMemo<ReadonlyArray<ModelChoice>>(() => {
    const missing: Array<ModelChoice> = []
    for (const item of selected) {
      const value = formatModelSlotPick(item)
      if (!choices.some((c) => c.value === value)) {
        missing.push({
          value,
          label: item.label ?? item.model,
          description: "Unavailable — uncheck to remove."
        })
      }
    }
    return [...choices, ...missing]
  }, [choices, selected])

  const maxImages = Math.max(selected.length, 100 - (items.length - selected.length))

  const selection = useMemo<ModelSelection>(
    () => ({
      loaded,
      value: selectedKeys[0] ?? null,
      current: models.find((m) => selectedSet.has(m.value)),
      models,
      used,
      selectedValues: selectedSet,
      waitForChoice: true,
      error: error ? { tag: "ReadFailed", message: error, reason: null, problems: [] } : null,
      refresh: () => {
        refreshUse()
        retry()
      },
      choose: async (next) => {
        const existing = selected.find((item) => formatModelSlotPick(item) === next)
        if (existing) return replace(existing)
        const pick = parseModelSlotPick(next)
        if (pick?.kind !== "model") return false
        const choice = choices.find((c) => c.value === next)
        return replace(undefined, {
          kind: "image_model",
          connection: pick.connection,
          model: pick.model,
          label: (choice?.label ?? pick.model).slice(0, 120)
        })
      }
    }),
    [loaded, selectedKeys, models, selectedSet, used, error, refreshUse, retry, selected, replace, choices]
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 text-sm" data-image-model-picker="">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border pb-2">
        <Button size="chip" variant="ghost" onClick={onBack}>
          <Icon name="back" size={14} />
          Back to {slotLabel}
        </Button>
        <span className="text-xs text-muted">
          {selected.length > 0 ? `${selected.length} selected` : "Select one or more"}
        </span>
      </div>
      {!loaded && models.length === 0 ? (
        <p role="status" className="py-6 text-center text-sm text-muted">
          Loading image models…
        </p>
      ) : loaded && models.length === 0 ? (
        <div className="flex flex-col gap-2 p-2 text-sm text-muted">
          <p>{error ?? "No image models are currently available."}</p>
          <p className="text-xs">
            <Link className="text-accent hover:underline" to="/settings/image-models">
              Settings → Image models
            </Link>{" "}
            ·{" "}
            <Link className="text-accent hover:underline" to="/settings/connections">
              Manage connections
            </Link>
          </p>
        </div>
      ) : (
        <ModelPicker
          focusRef={focusRef}
          focus="search"
          onChosen={onBack}
          selection={selection}
          selectedValues={selectedSet}
          maxSelected={maxImages}
          rowTooltip={(choice, checked) =>
            checked ? `Remove ${choice.label} from ${slotLabel}` : `Add ${choice.label} to ${slotLabel}`
          }
        />
      )}
    </div>
  )
}

function Builtins({ items, replace, expanded }: { items: Items; replace: Replace; expanded: boolean }) {
  const result = useAtomValue(storyTools)
  const [query, setQuery] = useState("")
  return (
    <details open={expanded}>
      <summary className="cursor-pointer rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-focus">
        Built-in and plugin tools
      </summary>
      <div className="mt-2 flex flex-col gap-2">
        <Input
          type="search"
          aria-label="Find tools"
          placeholder="Find tools"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
        {AsyncResult.isSuccess(result) ? (
          result.value.tools
            .filter((t) => [t.id, t.label, t.explanation].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
            .map((t) => {
              const item = items.find((i) => i.kind === "builtin" && i.toolId === t.id)
              return (
                <Checkbox
                  key={t.id}
                  checked={!!item}
                  onCheckedChange={(on) => replace(item, on ? { kind: "builtin", toolId: t.id } : undefined)}
                >
                  {t.explanation || t.label}
                </Checkbox>
              )
            })
        ) : (
          <p>{AsyncResult.isFailure(result) ? "Couldn’t read tools." : "Loading tools…"}</p>
        )}
        {AsyncResult.isSuccess(result) &&
          items.map((item) =>
            item.kind === "builtin" && !result.value.tools.some((tool) => tool.id === item.toolId) ? (
              <Checkbox key={item.toolId} checked description={item.toolId} onCheckedChange={() => replace(item)}>
                Tool not found
              </Checkbox>
            ) : null
          )}
      </div>
    </details>
  )
}

const keyOf = (item: ToolSlotItem) =>
  item.kind === "builtin" ? item.toolId : item.kind === "image_model" ? formatModelSlotPick(item) : item.connectionId

function ToolChoices({
  active,
  selection,
  place,
  pickingImages,
  onPickImages,
  after
}: {
  active: ResolvedToolSlot
  selection: Selection
  place: string
  pickingImages: boolean
  onPickImages: (open: boolean) => void
  after?: ReactNode
}) {
  // Whole-slot writes must include preceding clicks, even when a note blur and a removal arrive together.
  const [draft, setDraft] = useState<Items | null>(null)
  const queue = useRef(Promise.resolve(true))
  const latestItemsRef = useRef(active.items)
  const pendingCountRef = useRef(0)
  const items = draft ?? active.items
  const order = visibleToolKinds(active.slot.suggestedKinds, items)
  const replace: Replace = (old, next) => {
    if (!pendingCountRef.current) latestItemsRef.current = active.items
    const currentItems = latestItemsRef.current
    const remaining = old ? currentItems.filter((t) => t.kind !== old.kind || keyOf(t) !== keyOf(old)) : currentItems
    const updated =
      old && next
        ? currentItems.map((item) => (item.kind === old.kind && keyOf(item) === keyOf(old) ? next : item))
        : next
          ? [...remaining, next]
          : remaining
    latestItemsRef.current = updated
    pendingCountRef.current++
    setDraft(updated)
    queue.current = queue.current
      .then(async () => {
        const outcome = await selection.choose(updated)
        if (!outcome.ok) showToast({ title: "Tools weren’t changed", description: outcome.error.message })
        return outcome.ok
      })
      .catch(() => {
        showToast({ title: "Tools weren’t changed" })
        return false
      })
      .finally(() => {
        if (--pendingCountRef.current === 0) setDraft(null)
      })
    return queue.current
  }
  if (pickingImages) {
    return (
      <ImageModelPickerView
        slotLabel={active.slot.label}
        items={items}
        replace={replace}
        onBack={() => onPickImages(false)}
      />
    )
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-1 text-sm [overflow-wrap:anywhere]">
      {active.needsSetup && <p className="text-xs text-warning">Choose at least one tool for {active.slot.label}.</p>}
      <ChatLock
        kind="tool selection"
        lock={selection.lock ? { ...selection.lock, disabled: selection.lock.disabled || draft !== null } : undefined}
      />
      {order.map((kind, index) => (
        <div className={index === 0 ? "" : "border-t border-border pt-3"} key={kind}>
          {kind === "mcp" ? (
            <Servers items={items} replace={replace} />
          ) : kind === "image_model" ? (
            <Images place={place} items={items} replace={replace} onPick={() => onPickImages(true)} />
          ) : (
            <Builtins expanded={index === 0} items={items} replace={replace} />
          )}
        </div>
      ))}
      {after}
    </div>
  )
}

export function ToolsChip({ session }: { session: ChatSession | null }) {
  const { tools, toolSelection, usesReferences, ready, error, workflow } = useActiveWorkflowSlots(session)
  const tabs = useActiveSlot(tools, workflow.scope)
  const [open, setOpen] = useState(false)
  const [pickingImages, setPickingImages] = useState(false)
  if (!tools.length) return null
  const { active } = tabs
  const scope = active.locked && session ? `${session.id}:${workflow.forkId ?? "main"}` : "account"
  const missing = tools.filter((t) => t.needsSetup)
  const count = tools.reduce((n, t) => n + t.items.length, 0)
  const warning = ready && missing.length > 0
  const label = warning ? "Tools: Setup needed" : count ? `Tools · ${count}` : "Tools"
  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) {
      setPickingImages(false)
      return
    }
    if (missing.length > 0 && !active.needsSetup) {
      tabs.onChange(missing[0]!.scopeKey)
    }
  }
  return (
    <Popover
      wide
      open={open}
      onOpenChange={handleOpenChange}
      trigger={<ChipText>{label}</ChipText>}
      triggerLabel={label}
      title={pickingImages ? "Image models" : "Tools"}
      triggerClassName={chipClass(warning ? "warning" : "neutral")}
      hint={warning ? `Required: ${missing.map((s) => s.slot.label).join(", ")}` : "Choose tools for this workflow"}
    >
      {!pickingImages &&
        (tools.length > 1 ? (
          <SlotTabs
            {...tabs}
            onChange={(key) => {
              setPickingImages(false)
              tabs.onChange(key)
            }}
          />
        ) : (
          <div className="shrink-0">
            <h3 className="text-sm font-medium">{active.slot.label}</h3>
            <p className="text-xs text-muted">{active.slot.description}</p>
          </div>
        ))}
      {ready ? (
        <ToolChoices
          key={workflow.scope + active.scopeKey + scope}
          place={`workflow-note:${scope}:${active.scopeKey}`}
          active={active}
          selection={toolSelection(active)}
          pickingImages={pickingImages}
          onPickImages={setPickingImages}
          after={session && usesReferences ? <ReferenceFolder session={session} /> : undefined}
        />
      ) : (
        <p role="status" className="p-1 text-sm">
          {error?.message ?? "Loading tools…"}
        </p>
      )}
    </Popover>
  )
}
