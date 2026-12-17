import { useEffect } from "react"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Fieldset } from "../../ui/Field.tsx"
import { messageColors, useMessageColorDefault } from "../../ui/messageColors.ts"
import { useViewPrefs } from "../../ui/viewPrefs.ts"

/** Mounted through app.tools: colors follow the account in chats, previews and portals. */
export function MessageColorPreferences() {
  const { prefs } = useViewPrefs()
  const { mainTextColor, italicsTextColor, underlineTextColor, quoteTextColor } = prefs
  useEffect(() => {
    const values = { mainTextColor, italicsTextColor, underlineTextColor, quoteTextColor }
    const style = document.documentElement.style
    for (const { key, token } of messageColors) {
      if (values[key]) style.setProperty(token, values[key])
      else style.removeProperty(token)
    }
    return () => {
      for (const { token } of messageColors) style.removeProperty(token)
    }
  }, [mainTextColor, italicsTextColor, underlineTextColor, quoteTextColor])
  return null
}

function ColorControl({
  color,
  viewer
}: {
  color: (typeof messageColors)[number]
  viewer: ReturnType<typeof useViewPrefs>
}) {
  const defaultColor = useMessageColorDefault(color.token)
  const value = viewer.prefs[color.key]
  const reset = `Reset ${color.label.toLowerCase()} colour`
  return (
    <div className="flex min-w-0 items-center rounded-md border border-border bg-canvas pr-2 hover:border-muted focus-within:ring-2 focus-within:ring-focus">
      <label className="relative flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 text-sm text-text">
        <span
          aria-hidden="true"
          className="size-5 shrink-0 rounded border border-border"
          style={{ backgroundColor: value ?? defaultColor }}
        />
        <span
          className={
            color.key === "italicsTextColor" ? "italic" : color.key === "underlineTextColor" ? "underline" : ""
          }
        >
          {color.label}
        </span>
        <input
          type="color"
          aria-label={`${color.label} colour`}
          className="absolute inset-y-0 left-0 h-full w-9 cursor-pointer opacity-0"
          value={value ?? defaultColor}
          disabled={!viewer.ready || viewer.pending}
          onChange={(event) => void viewer.change({ [color.key]: event.currentTarget.value })}
        />
      </label>
      {value !== null && (
        <Button
          hint={reset}
          variant="ghost"
          className="size-7! p-0!"
          aria-label={reset}
          disabled={!viewer.ready || viewer.pending}
          onClick={() => void viewer.change({ [color.key]: null })}
        >
          <Icon name="undo" size={14} />
        </Button>
      )}
    </div>
  )
}

export function MessageColorSettings() {
  const viewer = useViewPrefs()
  return (
    <Fieldset
      legend="Message colours"
      about="Choose a swatch to change the colour. Reset restores the current theme’s colour."
    >
      <div className="grid gap-2 @min-[18rem]:grid-cols-2 @min-[38rem]:grid-cols-4">
        {messageColors.map((color) => (
          <ColorControl key={color.key} color={color} viewer={viewer} />
        ))}
      </div>
    </Fieldset>
  )
}
