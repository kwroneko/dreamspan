// A connection's models as a table (owner, 2026-11-23: lists run to hundreds): a filter by id or
// name, tabs for current and unlisted models, and ticks to hide or show many at once. The
// filter and the tab live in the URL; the selection lives in memory, and survives filter and tab
// changes, but Hide and Show only ever apply to selected rows that are shown.
import type { ModelRefresh } from "@dreamspan/shared/api.ts"
import { hasModelRoutingOverride } from "@dreamspan/shared/openrouterRouting.ts"
import {
  type Model,
  type ModelId,
  MODELS_HIDDEN_LIMIT,
  pinnedRoute,
  resolveModel
} from "@dreamspan/shared/providers.ts"
import { useAtomValue } from "@effect/atom-react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { AsyncResult } from "effect/reactivity"
import { memo, type ReactNode, useCallback, useDeferredValue, useMemo, useRef, useState } from "react"
import { AsyncView, ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { RowTick } from "../../ui/Choice.tsx"
import { Input } from "../../ui/Field.tsx"
import { Alert, Badge, Card, CardHeader, EmptyState } from "../../ui/Surface.tsx"
import { TabRow } from "../../ui/Tabs.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { usePlaceNotice, usePlaceParam } from "../../usePlaceParam.ts"
import { modelListsChanged } from "../chat/modelChoices.ts"
import { formatRate } from "../chat/versionMetrics.tsx"
import { useOpenChoice, useOpenPlace } from "../editor/durable.tsx"
import { modelsAtom } from "./data.ts"
import { ModelMassEditDialog, selectionDigest } from "./ModelMassEdit.tsx"
import type { ConnectionSectionProps } from "./connectionSections.ts"
import {
  AddModelDialog,
  capabilityBadges,
  EditModelDialog,
  FeedRoutes,
  shownPrice,
  tokens,
  useEndpointsFetch,
  Value
} from "./models.tsx"

type Tab = "all" | "visible" | "hidden" | "unlisted"
const TABS: ReadonlyArray<{ readonly value: Tab; readonly label: string; readonly description: string }> = [
  { value: "all", label: "Current", description: "Visible and hidden models, including ones you added manually." },
  { value: "visible", label: "Visible", description: "The models offered where you choose a model." },
  { value: "hidden", label: "Hidden", description: "Current models you’ve hidden from the picker." },
  { value: "unlisted", label: "Unlisted", description: "Previously fetched models missing from the latest refresh." }
]

interface Row {
  readonly model: Model
  readonly resolved: ReturnType<typeof resolveModel>
  /** The display name and id, lower-cased, for the filter. */
  readonly haystack: string
}

/**
 * One grid for the header and every row. Narrow: the tick, the name with its limits and price
 * wrapping on a line under it (`LIMITS`), the actions. From 36rem of table: a column each, the
 * line's own box gone (`display: contents`), right-aligned numbers.
 */
const GRID =
  "grid grid-cols-[2rem_minmax(0,1fr)_4rem] gap-x-3 @xl:grid-cols-[2rem_minmax(0,1fr)_5.5rem_5.5rem_7.5rem_4rem]"
const TICK = "[grid-area:1/1/3/2] @xl:[grid-area:1/1/2/2]"
const NAME = "min-w-0 [grid-area:1/2/2/3]"
const LIMITS = "flex min-w-0 flex-wrap gap-x-3 [grid-area:2/2/3/3] @xl:contents"
const CONTEXT = "@xl:[grid-area:1/3/2/4] @xl:text-right"
const OUTPUT = "@xl:[grid-area:1/4/2/5] @xl:text-right"
const PRICE = "min-w-0 @xl:[grid-area:1/5/2/6] @xl:text-right"
const ACTIONS = "flex justify-end [grid-area:1/3/3/4] @xl:[grid-area:1/6/2/7]"
/** The header row's height, which the rows scroll under. */
const HEADER_PX = 48

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

const refreshSummary = (refresh: ModelRefresh) =>
  [
    `${refresh.added} added`,
    `${refresh.updated} updated`,
    ...(refresh.missing > 0 ? [`${refresh.missing} no longer listed`] : [])
  ].join(", ")

export function ModelsSection({ connection }: ConnectionSectionProps) {
  const refresh = useAction()
  const [selectedModel, setSelectedModel] = usePlaceParam("model", "")
  // Include hidden and unlisted models so their settings remain accessible.
  const modelAtom = modelsAtom(connection.id, true)
  const modelList = useAtomValue(modelAtom)
  const editing = AsyncResult.isSuccess(modelList)
    ? modelList.value.find((model) => model.id === selectedModel)
    : undefined
  usePlaceNotice(
    selectedModel && AsyncResult.isSuccess(modelList) && editing === undefined
      ? "This model is no longer available on this connection."
      : null
  )
  // A URL place (editor/durable.tsx): a reload opens Add a model again, with the id as typed.
  const [adding, setAdding] = useOpenPlace(`add-model:${connection.id}`)
  const [refreshed, setRefreshed] = useState<ModelRefresh | null>(null)
  return (
    <Card>
      <CardHeader
        title="Models"
        about="* marks your own values; a context size or output limit nobody reports is assumed."
        actions={
          <>
            <Button
              pending={refresh.pending}
              hint="Reads the provider’s model list again. Your own settings for each model stay."
              onClick={async () => {
                setRefreshed(null)
                const result = await refresh.run(
                  (client) => client("RefreshModels", { connectionId: connection.id }),
                  ["models"]
                )
                if (result.ok) {
                  setRefreshed(result.value)
                  modelListsChanged()
                }
              }}
            >
              Refresh from provider
            </Button>
            <Button
              variant="ghost"
              hint="Adds one the provider doesn’t list, by its id."
              onClick={() => setAdding(true)}
            >
              Add a model
            </Button>
          </>
        }
      />
      <div className="flex flex-col gap-4">
        {refreshed && (
          <Alert tone="success" title="Model list refreshed">
            <p>{refreshSummary(refreshed)}.</p>
            {refreshed.route && <p className="text-muted">Route: {refreshed.route}</p>}
          </Alert>
        )}
        <ErrorAlert error={refresh.error} title="The model list couldn't be fetched" />
        <AsyncView atom={modelAtom} loading="Loading models…">
          {(models) =>
            models.length === 0 ? (
              <EmptyState title="No models">
                <p>Refresh from the provider, or add one by its id.</p>
              </EmptyState>
            ) : (
              <ModelTable
                key={connection.id}
                connection={connection}
                models={models}
                compat={connection.compat}
                priceEndpoint={connection.providerSettings?.priceEndpoint === true}
                onEdit={(id) => setSelectedModel(id)}
              />
            )
          }
        </AsyncView>
      </div>
      {editing && (
        <EditModelDialog
          key={editing.id}
          model={editing}
          onOpenChange={(open) => setSelectedModel(open ? editing.id : "")}
        />
      )}
      {adding && <AddModelDialog connectionId={connection.id} onOpenChange={setAdding} />}
    </Card>
  )
}

function ModelTable({
  connection,
  models,
  compat,
  priceEndpoint,
  onEdit
}: {
  connection: ConnectionSectionProps["connection"]
  models: ReadonlyArray<Model>
  compat: ConnectionSectionProps["connection"]["compat"]
  priceEndpoint: boolean
  onEdit: (id: ModelId) => void
}) {
  const connectionId = connection.id
  const [tab, setTab] = usePlaceParam<Tab>(
    "models",
    "all",
    TABS.map((entry) => entry.value)
  )
  const [query, changeQuery] = usePlaceParam("q", "")
  const setQuery = (next: string) => changeQuery(next, true)
  // Typing stays quick; the rows follow a moment later on a slow device.
  const needle = useDeferredValue(query).trim().toLowerCase()
  const rows = useMemo(
    () =>
      models.map((model): Row => {
        const resolved = resolveModel(
          model.key,
          model.upstream,
          model.overrides,
          compat,
          connection.providerSettings,
          connection
        )
        return { model, resolved, haystack: `${resolved.name.value}\n${model.key}`.toLowerCase() }
      }),
    [models, compat, connection]
  )
  // Missing models retain their visibility preference for when they return.
  const groups = useMemo(() => {
    const byTab: Record<Tab, Row[]> = { all: [], visible: [], hidden: [], unlisted: [] }
    for (const row of rows) {
      if (needle && !row.haystack.includes(needle)) continue
      if (row.model.missingSince !== null) byTab.unlisted.push(row)
      else {
        byTab.all.push(row)
        byTab[row.model.hidden ? "hidden" : "visible"].push(row)
      }
    }
    return byTab
  }, [rows, needle])
  const shown = groups[tab]
  const hasUnlisted = models.some((model) => model.missingSince !== null)
  const category = tab === "all" ? "current" : tab

  // The selection: model ids, kept in memory across filter and tab changes.
  const [picked, setPicked] = useState<ReadonlySet<ModelId>>(new Set())
  const existing = useMemo(() => new Set(models.map((model) => model.id)), [models])
  const selected = useMemo(() => [...picked].filter((id) => existing.has(id)), [picked, existing])
  const selectedShown = shown.filter((row) => picked.has(row.model.id))
  const notShown = selected.length - selectedShown.length
  const toHide = selectedShown.filter((row) => !row.model.hidden).map((row) => row.model.id)
  const toShow = selectedShown.filter((row) => row.model.hidden).map((row) => row.model.id)
  const allShownPicked = shown.length > 0 && selectedShown.length === shown.length
  const someShownPicked = selectedShown.length > 0 && !allShownPicked

  const setMany = (ids: ReadonlyArray<ModelId>, on: boolean) =>
    setPicked((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  // Shift-click ticks the range from the last row ticked, as file lists do.
  const anchor = useRef<ModelId | null>(null)
  const toggle = useCallback(
    (id: ModelId, on: boolean, shift: boolean) => {
      const list = shown
      const from = anchor.current === null ? -1 : list.findIndex((row) => row.model.id === anchor.current)
      const to = list.findIndex((row) => row.model.id === id)
      anchor.current = id
      const ids =
        shift && from >= 0 && to >= 0
          ? list.slice(Math.min(from, to), Math.max(from, to) + 1).map((row) => row.model.id)
          : [id]
      setPicked((previous) => {
        const next = new Set(previous)
        for (const each of ids) {
          if (on) next.add(each)
          else next.delete(each)
        }
        return next
      })
    },
    [shown, setPicked]
  )

  // Edit N…: the dialog's place names the selection; the ids it edits stay in memory, and in its draft.
  const [massEdit, setMassEdit] = useOpenChoice(`model-mass-edit:${connectionId}:`)
  const [massIds, setMassIds] = useState<ReadonlyArray<ModelId> | null>(null)
  const closeMassEdit = useCallback(() => {
    setMassEdit(null)
    setMassIds(null)
  }, [setMassEdit, setMassIds])

  const bulk = useAction()
  const apply = async (ids: ReadonlyArray<ModelId>, hidden: boolean) => {
    if (ids.length === 0 || ids.length > MODELS_HIDDEN_LIMIT) return
    const result = await bulk.run((client) => client("SetModelsHidden", { modelIds: ids, hidden }), ["models"])
    if (!result.ok) {
      showToast({
        title: hidden ? "Couldn’t hide the models" : "Couldn’t show the models",
        description: result.error.message
      })
      return
    }
    // What was acted on leaves the selection; selected rows not shown stay selected.
    setMany(ids, false)
    const changed = result.value.changed
    if (changed.length === 0) return
    showToast({
      title: `${plural(changed.length, "model")} ${hidden ? "hidden" : "shown"}`,
      actions: [
        {
          label: "Undo",
          hint: hidden ? "Show these models again" : "Hide these models again",
          onClick: () =>
            void bulk
              .run((client) => client("SetModelsHidden", { modelIds: changed, hidden: !hidden }), ["models"])
              .then((undo) => {
                if (!undo.ok) showToast({ title: "Couldn’t undo", description: undo.error.message })
              })
        }
      ]
    })
  }

  const table = (
    <ModelRows
      shown={shown}
      picked={picked}
      toggle={toggle}
      priceEndpoint={priceEndpoint}
      onEdit={onEdit}
      header={
        <RowTick
          label="Select all shown"
          hint={
            allShownPicked
              ? "Deselects every model shown here."
              : "Selects every model shown here, by this tab and filter."
          }
          checked={allShownPicked}
          indeterminate={someShownPicked}
          disabled={shown.length === 0}
          onToggle={() =>
            setMany(
              shown.map((row) => row.model.id),
              !allShownPicked
            )
          }
        />
      }
      empty={
        needle !== "" ? (
          <div className="flex flex-col items-start gap-2 p-3 text-sm">
            <p>
              No {category} models match “{query.trim()}”.
            </p>
            <Button variant="ghost" hint="Shows every model in this tab." onClick={() => setQuery("")}>
              Clear the filter
            </Button>
          </div>
        ) : (
          <p className="p-3 text-sm text-muted">No {category} models.</p>
        )
      }
    />
  )

  return (
    <div className="@container flex flex-col gap-3">
      <Input
        type="search"
        aria-label="Filter models"
        placeholder="Filter by name or id"
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        autoCapitalize="none"
        spellCheck={false}
        fullWidth
      />
      <TabRow
        label="Which models"
        value={tab}
        onValueChange={(next) => setTab(next, true)}
        className="@max-lg:[&_[role=tab]]:px-1! @max-lg:[&_[role=tab]]:text-xs"
        tabs={TABS.filter((entry) => entry.value !== "unlisted" || hasUnlisted || tab === "unlisted").map((entry) => ({
          value: entry.value,
          label: `${entry.label} ${groups[entry.value].length.toLocaleString()}`,
          description: entry.description
        }))}
      />
      {tab === "unlisted" && hasUnlisted && (
        <p className="text-sm text-muted">
          These models were missing from the last refresh. Dreamspan keeps their settings and restores them to Current
          if they return.
        </p>
      )}
      <SelectionBar
        unlisted={tab === "unlisted"}
        selected={selected.length}
        toEdit={selectedShown.length}
        notShown={notShown}
        toHide={toHide.length}
        toShow={toShow.length}
        anyShown={shown.length > 0}
        pending={bulk.pending}
        onHide={() => void apply(toHide, true)}
        onShow={() => void apply(toShow, false)}
        onInvert={() =>
          setPicked((previous) => {
            const next = new Set(previous)
            for (const row of shown) {
              if (next.has(row.model.id)) next.delete(row.model.id)
              else next.add(row.model.id)
            }
            return next
          })
        }
        onClear={() => setPicked(new Set())}
        onEdit={() => {
          const ids = selectedShown.map((row) => row.model.id)
          setMassIds(ids)
          setMassEdit(selectionDigest(ids))
        }}
      />
      {table}
      {massEdit !== null && (
        <ModelMassEditDialog
          key={massEdit}
          place={`${connectionId}:${massEdit}`}
          ids={massIds}
          models={models}
          onClose={closeMassEdit}
        />
      )}
    </div>
  )
}

/**
 * Bulk Edit, Hide and Show over the selected rows shown, the selection's count, Invert and Clear. Always
 * there at the same height (narrow, room for its buttons on two lines), so ticking the first row moves nothing.
 */
function SelectionBar({
  unlisted,
  selected,
  toEdit,
  notShown,
  toHide,
  toShow,
  anyShown,
  pending,
  onHide,
  onShow,
  onInvert,
  onClear,
  onEdit
}: {
  unlisted: boolean
  selected: number
  /** The selected rows shown, which Edit N… edits. */
  toEdit: number
  notShown: number
  toHide: number
  toShow: number
  anyShown: boolean
  pending: boolean
  onHide: () => void
  onShow: () => void
  onInvert: () => void
  onClear: () => void
  onEdit: () => void
}) {
  const tooManyToHide = toHide > MODELS_HIDDEN_LIMIT
  const tooManyToShow = toShow > MODELS_HIDDEN_LIMIT
  const limitHint = `Select at most ${MODELS_HIDDEN_LIMIT.toLocaleString()} models shown here.`
  return (
    <div
      role="toolbar"
      aria-label="Selected models"
      data-selection-bar=""
      className="grid h-[7.25rem] grid-cols-[minmax(0,1fr)_auto] content-center items-center gap-x-2 gap-y-1 @xl:h-10 @xl:grid-cols-[auto_auto_minmax(0,1fr)_auto]"
    >
      <p
        aria-live="polite"
        className="truncate text-sm [grid-area:1/1/2/2] @xl:[grid-area:1/3/2/4] @xl:text-right"
        data-selection-count=""
      >
        {selected === 0 ? (
          <span className="text-muted">None selected</span>
        ) : (
          <>
            {selected.toLocaleString()} selected
            {notShown > 0 && <span className="text-muted"> ({notShown.toLocaleString()} not shown)</span>}
          </>
        )}
      </p>
      <Button
        variant="ghost"
        className="[grid-area:1/2/2/3] @xl:[grid-area:1/4/2/5]"
        disabled={selected === 0}
        hint="Unticks every model, shown or not."
        onClick={onClear}
      >
        Clear selection
      </Button>
      <div className="flex flex-wrap gap-2 [grid-area:2/1/3/3] @xl:flex-nowrap @xl:[grid-area:1/1/2/3]">
        <Button
          disabled={toEdit === 0}
          hint={
            toEdit === 0
              ? "Tick models shown here to change their settings together."
              : "Changes settings of the selected models shown here, all at once."
          }
          onClick={onEdit}
        >
          Edit {toEdit.toLocaleString()}…
        </Button>
        {!unlisted && (
          <>
            <Button
              disabled={toHide === 0 || tooManyToHide}
              focusableWhenDisabled={tooManyToHide}
              pending={pending && toHide > 0}
              hint={
                tooManyToHide
                  ? limitHint
                  : toHide === 0
                    ? "Tick visible models shown here to hide them."
                    : "Leaves the selected models shown here out of the lists where you choose a model."
              }
              onClick={onHide}
            >
              Hide {toHide.toLocaleString()}
            </Button>
            <Button
              disabled={toShow === 0 || tooManyToShow}
              focusableWhenDisabled={tooManyToShow}
              pending={pending && toShow > 0}
              hint={
                tooManyToShow
                  ? limitHint
                  : toShow === 0
                    ? "Tick hidden models shown here to show them."
                    : "Lists the selected models shown here again where you choose a model."
              }
              onClick={onShow}
            >
              Show {toShow.toLocaleString()}
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          disabled={!anyShown}
          hint="Ticks the models shown here that aren’t ticked, and unticks those that are."
          onClick={onInvert}
        >
          Invert selection
        </Button>
      </div>
    </div>
  )
}

/** The table: a header that stays in sight, and only the rows in view mounted. */
function ModelRows({
  shown,
  picked,
  toggle,
  priceEndpoint,
  onEdit,
  header,
  empty
}: {
  shown: ReadonlyArray<Row>
  picked: ReadonlySet<ModelId>
  toggle: (id: ModelId, on: boolean, shift: boolean) => void
  priceEndpoint: boolean
  onEdit: (id: ModelId) => void
  header: ReactNode
  empty: ReactNode
}) {
  "use no memo"
  const scroller = useRef<HTMLDivElement>(null)
  // eslint-disable-next-line react-hooks/incompatible-library -- mutable virtualizer; compiler opted out above
  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scroller.current,
    getItemKey: (index) => shown[index]!.model.id,
    estimateSize: () => 52,
    overscan: 8,
    scrollMargin: HEADER_PX,
    initialRect: { width: 0, height: 640 }
  })
  const items = virtualizer.getVirtualItems()
  return (
    <div
      ref={scroller}
      role="table"
      aria-label="Models"
      aria-rowcount={shown.length + 1}
      className="max-h-[min(70vh,44rem)] overflow-y-auto rounded-md border border-border [scrollbar-gutter:stable]"
    >
      <div
        role="rowgroup"
        className="sticky top-0 z-10"
        data-layout-overlay="The table's header row stays over the rows scrolling under it"
      >
        <div
          role="row"
          aria-rowindex={1}
          data-layout-audit-ignore="gap: table columns line up across rows, not evenly apart"
          className={`${GRID} min-h-12 items-center border-b border-border bg-surface-raised px-2 py-2 text-xs font-medium text-muted`}
        >
          <div role="columnheader" className="flex [grid-area:1/1/2/2]">
            {header}
          </div>
          <div role="columnheader" className={NAME}>
            Model
          </div>
          <div role="columnheader" className="hidden @xl:block @xl:[grid-area:1/3/2/4] @xl:text-right">
            Context
          </div>
          <div role="columnheader" className="hidden @xl:block @xl:[grid-area:1/4/2/5] @xl:text-right">
            Output
          </div>
          <div role="columnheader" className="hidden @xl:block @xl:[grid-area:1/5/2/6] @xl:text-right">
            <Tooltip label="Input and output prices, in dollars per million tokens.">
              <span>Price</span>
            </Tooltip>
          </div>
          <div role="columnheader" className="[grid-area:1/3/2/4] @xl:[grid-area:1/6/2/7]">
            <span className="sr-only">Actions</span>
          </div>
        </div>
      </div>
      {shown.length === 0 ? (
        <div role="rowgroup">
          <div role="row">
            <div role="cell">{empty}</div>
          </div>
        </div>
      ) : (
        <div role="rowgroup" className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {items.map((item) => {
            const row = shown[item.index]!
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                className="absolute left-0 w-full"
                style={{ top: item.start - HEADER_PX }}
              >
                <ModelRow
                  row={row}
                  index={item.index}
                  checked={picked.has(row.model.id)}
                  toggle={toggle}
                  priceEndpoint={priceEndpoint}
                  onEdit={onEdit}
                />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

const ModelRow = memo(function ModelRow({
  row: { model, resolved },
  index,
  checked,
  toggle,
  priceEndpoint,
  onEdit
}: {
  row: Row
  index: number
  checked: boolean
  toggle: (id: ModelId, on: boolean, shift: boolean) => void
  priceEndpoint: boolean
  onEdit: (id: ModelId) => void
}) {
  const hide = useAction()
  const shown = shownPrice(model, resolved, priceEndpoint)
  useEndpointsFetch(model, model.missingSince === null && pinnedRoute(resolved.settings.routing) !== null)
  const name = resolved.name.value
  return (
    <div
      role="row"
      aria-rowindex={index + 2}
      data-layout-audit-ignore="gap: table columns line up across rows, not evenly apart"
      data-model-row={model.key}
      className={`${GRID} items-center gap-y-0.5 border-b border-border px-2 py-2 text-sm ${checked ? "bg-hover" : ""}`}
    >
      <div role="cell" className={`${TICK} flex self-start @xl:self-center`}>
        <RowTick
          label={`Select ${model.key}`}
          hint={checked ? `Unticks ${name}.` : `Selects ${name}. Shift selects a range.`}
          checked={checked}
          onToggle={(on, shift) => toggle(model.id, on, shift)}
        />
      </div>
      <div role="cell" className={`${NAME} flex flex-col`}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className={`font-medium [overflow-wrap:anywhere] ${model.hidden ? "text-muted" : ""}`}>{name}</span>
          {model.hidden && <Badge size="sm">hidden</Badge>}
          {model.source === "user" && <Badge size="sm">added by you</Badge>}
          {priceEndpoint && model.upstream.priceFeed?.available === false && (
            <Badge size="sm" tone="warning">
              unavailable on this server
            </Badge>
          )}
          {capabilityBadges(resolved).map(([label]) => (
            <Badge key={label} size="sm" tone="accent">
              {label}
            </Badge>
          ))}
          {resolved.prefill.value === "assistant" && (
            <Badge size="sm" tone="accent">
              prefill
            </Badge>
          )}
          {hasModelRoutingOverride(model.overrides.settings?.routing) && (
            <Tooltip label="This model has custom OpenRouter provider routing overrides.">
              <span>
                <Badge size="sm">routing</Badge>
              </span>
            </Tooltip>
          )}
          {model.overrides.settings?.unorouter && Object.keys(model.overrides.settings.unorouter).length > 0 && (
            <Tooltip label="This model has custom UnoRouter supplier routing overrides.">
              <span>
                <Badge size="sm">routing</Badge>
              </span>
            </Tooltip>
          )}
          {model.overrides.settings?.inferhub && Object.keys(model.overrides.settings.inferhub).length > 0 && (
            <Tooltip label="This model has custom InferHub bidding/upstream routing overrides.">
              <span>
                <Badge size="sm">routing</Badge>
              </span>
            </Tooltip>
          )}
          {model.overrides.settings?.naga && Object.keys(model.overrides.settings.naga).length > 0 && (
            <Tooltip label="This model has custom NagaAI strategy/price/precision routing overrides.">
              <span>
                <Badge size="sm">routing</Badge>
              </span>
            </Tooltip>
          )}
        </div>
        {name !== model.key && (
          <span className="font-mono text-xs text-muted [overflow-wrap:anywhere]">{model.key}</span>
        )}
        {priceEndpoint && (
          <span className="text-xs">
            <FeedRoutes feed={model.upstream.priceFeed} />
          </span>
        )}
      </div>
      <div className={LIMITS}>
        {/* In its column, an assumed limit's "(assumed)" goes under the figure: both don't fit. */}
        <div role="cell" className={`${CONTEXT} tabular-nums whitespace-nowrap @xl:whitespace-normal`}>
          <span className="text-muted @xl:hidden">Context </span>
          <Value resolved={resolved.context} model={resolved} show={tokens} assumed="window" />
        </div>
        <div role="cell" className={`${OUTPUT} tabular-nums whitespace-nowrap @xl:whitespace-normal`}>
          <span className="text-muted @xl:hidden">Output </span>
          <Value resolved={resolved.maxOutput} model={resolved} show={tokens} assumed="output limit" />
        </div>
        <div role="cell" className={`${PRICE} tabular-nums whitespace-nowrap @xl:whitespace-normal`}>
          {shown && (
            <Tooltip label={`Per million tokens, in and out, ${shown.text}. ${shown.hint}`}>
              <span data-price-source={shown.source} className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                {model.upstream.originalPrice && model.upstream.originalPrice.input > shown.price.input + 1e-6 && (
                  <span className="text-xs text-muted line-through">
                    {formatRate({
                      amount: model.upstream.originalPrice.input,
                      currency: "USD"
                    })}{" "}
                    /{" "}
                    {formatRate({
                      amount: model.upstream.originalPrice.output,
                      currency: "USD"
                    })}
                  </span>
                )}
                {/* In its column, a price too wide for one line breaks after the slash, never over the actions. */}
                <span>
                  <span className="whitespace-nowrap">
                    {formatRate({ amount: shown.price.input, currency: shown.price.currency ?? "USD" })} /
                  </span>{" "}
                  <span className="whitespace-nowrap">
                    {formatRate({ amount: shown.price.output, currency: shown.price.currency ?? "USD" })}
                  </span>
                </span>
                {model.upstream.originalPrice &&
                  model.upstream.originalPrice.input > 0 &&
                  shown.price.input < model.upstream.originalPrice.input - 1e-6 && (
                    <Badge tone="success" size="sm">
                      -
                      {Math.round(
                        ((model.upstream.originalPrice.input - shown.price.input) /
                          model.upstream.originalPrice.input) *
                          100
                      )}
                      %
                    </Badge>
                  )}
              </span>
            </Tooltip>
          )}
        </div>
      </div>
      <div role="cell" className={ACTIONS}>
        <IconButton
          icon="edit"
          label={`Edit ${model.key}`}
          hint="Opens this model’s settings."
          onClick={() => onEdit(model.id)}
        />
        {model.missingSince === null && (
          <IconButton
            icon={model.hidden ? "eye" : "eyeOff"}
            label={`${model.hidden ? "Show" : "Hide"} ${model.key}`}
            hint={
              model.hidden
                ? "Lists it again where you choose a model."
                : "Leaves it out of the lists where you choose a model."
            }
            disabled={hide.pending}
            onClick={() =>
              void hide
                .run((client) => client("SetModelHidden", { modelId: model.id, hidden: !model.hidden }), ["models"])
                .then((result) => {
                  if (!result.ok)
                    showToast({
                      title: model.hidden ? `Couldn’t show ${name}` : `Couldn’t hide ${name}`,
                      description: result.error.message
                    })
                })
            }
          />
        )}
      </div>
    </div>
  )
})
