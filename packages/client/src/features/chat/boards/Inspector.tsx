import { useRef, useState } from "react"
import {
  LINE_WEIGHT,
  PROP_RADIUS,
  TOKEN_RADIUS,
  BOARD_MARKS,
  BOARD_THEMES,
  type Board,
  type BoardImage,
  type BoardItem
} from "@dreamspan/shared/board.ts"
import { Button } from "../../../ui/Button.tsx"
import { Field, Input } from "../../../ui/Field.tsx"
import { Checkbox } from "../../../ui/Choice.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { Select } from "../../../ui/Select.tsx"
import { paints } from "./scene.ts"

export function choices<T extends string>(values: readonly T[]) {
  return values.map((value) => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }))
}
function NumberBox({
  label,
  value,
  update,
  step = 0.1
}: {
  label: string
  value: number
  update: (n: number) => void
  step?: number
}) {
  // Let an intermediate minus sign or decimal point survive while typing.
  const [raw, type] = useState<string | null>(null)
  return (
    <Field label={label}>
      <Input
        type="number"
        step={step}
        value={raw ?? value}
        onBlur={() => type(null)}
        onChange={(e) => {
          type(e.target.value)
          if (Number.isFinite(e.target.valueAsNumber)) update(e.target.valueAsNumber)
        }}
      />
    </Field>
  )
}

export function Upload({ label, upload }: { label: string; upload: (file: File) => void }) {
  const picker = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={picker}
        type="file"
        hidden
        accept="image/png,image/jpeg,image/webp,image/gif"
        aria-label={label}
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) upload(file)
          e.target.value = ""
        }}
      />
      <Button variant="secondary" hint="Use an image from this device" onClick={() => picker.current?.click()}>
        <Icon name="upload" size={16} />
        {label}
      </Button>
    </>
  )
}

export function Setup({ board, set, upload }: { board: Board; set: (b: Board) => void; upload: (file: File) => void }) {
  const bg = board.background
  const change = (patch: Partial<Board>) => set({ ...board, ...patch })
  const place = (patch: Partial<BoardImage>) => {
    if (bg) change({ background: { ...bg, ...patch } })
  }
  return (
    <>
      <Field label="Map name">
        <Input value={board.name} maxLength={100} onChange={(e) => change({ name: e.target.value })} />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <NumberBox label="Columns" step={1} value={board.width} update={(width) => change({ width })} />
        <NumberBox label="Rows" step={1} value={board.height} update={(height) => change({ height })} />
        <NumberBox label="Units per cell" value={board.scale} update={(scale) => change({ scale })} />
        <Field label="Unit">
          <Input value={board.unit} maxLength={20} onChange={(e) => change({ unit: e.target.value })} />
        </Field>
      </div>
      <Field label="Map style">
        <Select items={choices(BOARD_THEMES)} value={board.theme} onValueChange={(theme) => change({ theme })} />
      </Field>
      <Checkbox checked={board.grid} onCheckedChange={(grid) => change({ grid })}>
        Show grid during play
      </Checkbox>
      <div className="flex flex-col gap-3 border-t border-border pt-3">
        <Upload label={bg ? "Replace background" : "Import background"} upload={upload} />
        {bg && (
          <>
            <p className="text-sm text-muted">Align the image under the grid. Offsets and sizes are in cells.</p>
            <div className="grid grid-cols-2 gap-2">
              <NumberBox label="Left" value={bg.x ?? 0} update={(x) => place({ x })} />
              <NumberBox label="Top" value={bg.y ?? 0} update={(y) => place({ y })} />
              <NumberBox label="Width" value={bg.width ?? board.width} update={(width) => place({ width })} />
              <NumberBox label="Height" value={bg.height ?? board.height} update={(height) => place({ height })} />
              <NumberBox label="Rotation (°)" value={bg.rotation ?? 0} update={(rotation) => place({ rotation })} />
              <NumberBox
                label="Opacity (%)"
                step={1}
                value={(bg.opacity ?? 1) * 100}
                update={(v) => place({ opacity: v / 100 })}
              />
            </div>
            <Button
              variant="secondary"
              hint="Fit the image to the whole map"
              onClick={() => change({ background: { mediaId: bg.mediaId } })}
            >
              Reset alignment
            </Button>
            <Button
              variant="ghost"
              hint="Keep the drawing and clear its background"
              onClick={() => {
                const next = { ...board }
                delete next.background
                set(next)
              }}
            >
              Remove background
            </Button>
          </>
        )}
      </div>
    </>
  )
}

export function Properties({
  item,
  replace,
  upload,
  remove,
  move
}: {
  item: BoardItem
  replace: (t: BoardItem) => void
  upload: (f: File) => void
  remove: () => void
  move: () => void
}) {
  const change = (patch: Partial<BoardItem>) => replace({ ...item, ...patch })
  const { kind } = item
  const block = kind === "wall" || kind === "door" || item.mark === "pillar"
  const stroke = kind === "line" || kind === "wall"
  return (
    <>
      <Field label="Label">
        <Input maxLength={100} value={item.label ?? ""} onChange={(e) => change({ label: e.target.value })} />
      </Field>
      <Field label="Description">
        <Input maxLength={500} value={item.detail ?? ""} onChange={(e) => change({ detail: e.target.value })} />
      </Field>
      {kind === "prop" && (
        <Field label="Symbol">
          <Select items={choices(BOARD_MARKS)} value={item.mark ?? "rock"} onValueChange={(mark) => change({ mark })} />
        </Field>
      )}
      {kind === "door" && (
        <Checkbox checked={!!item.open} onCheckedChange={(open) => change({ open })}>
          Open door
        </Checkbox>
      )}
      <Checkbox checked={!!item.hidden} onCheckedChange={(hidden) => change({ hidden })}>
        Hidden from player
      </Checkbox>
      {kind !== "text" && (
        <>
          <Checkbox checked={item.blocksMove ?? block} onCheckedChange={(blocksMove) => change({ blocksMove })}>
            Blocks movement{kind === "door" ? " when closed" : ""}
          </Checkbox>
          <Checkbox checked={item.blocksSight ?? block} onCheckedChange={(blocksSight) => change({ blocksSight })}>
            Blocks sight{kind === "door" ? " when closed" : ""}
          </Checkbox>
        </>
      )}
      {kind !== "door" && (
        <div className="flex flex-wrap gap-1">
          {paints.map((color, i) => (
            <button
              type="button"
              key={color}
              aria-label={"Paint " + ["blue", "red", "green", "purple", "ochre", "slate", "sand", "charcoal"][i]}
              aria-pressed={(stroke ? item.stroke : item.fill) === color}
              className="size-7 rounded-full border border-border focus-visible:ring-2 focus-visible:ring-focus aria-pressed:ring-2 aria-pressed:ring-accent aria-pressed:ring-offset-1 aria-pressed:ring-offset-surface"
              style={{ backgroundColor: color }}
              onClick={() => change(stroke ? { stroke: color } : { fill: color })}
            />
          ))}
        </div>
      )}
      {stroke && (
        <NumberBox label="Thickness" value={item.weight ?? LINE_WEIGHT} update={(weight) => change({ weight })} />
      )}
      {(kind === "circle" || kind === "token" || kind === "prop") && (
        <NumberBox
          label="Radius"
          value={item.radius ?? (kind === "prop" ? PROP_RADIUS : TOKEN_RADIUS)}
          update={(radius) => change({ radius })}
        />
      )}
      {kind === "rect" && (
        <div className="grid grid-cols-2 gap-2">
          <NumberBox label="Width" value={item.width!} update={(width) => change({ width })} />
          <NumberBox label="Height" value={item.height!} update={(height) => change({ height })} />
        </div>
      )}
      {(kind === "token" || kind === "prop") && (
        <>
          <Upload label={item.mediaId ? "Change picture" : "Add picture"} upload={upload} />
          {item.mediaId && (
            <Button
              variant="ghost"
              hint="Use the symbol or initials instead"
              onClick={() => {
                const next = { ...item }
                delete next.mediaId
                replace(next)
              }}
            >
              Remove picture
            </Button>
          )}
        </>
      )}
      <div className="flex justify-between">
        <Button variant="secondary" hint="Choose a new cell on the map" onClick={move}>
          Move
        </Button>
        <Button variant="ghost" hint="Remove this piece from the map" onClick={remove}>
          Delete piece
        </Button>
      </div>
    </>
  )
}
