// Persona-folder membership: an icon at rest, an expanding labelled button when pressed.
import { Button } from "./Button.tsx"
import { Icon } from "./Icon.tsx"
import { pressedButtonClass } from "./InlinePanel.tsx"

const OFF_HINT = "Mark this card as a persona: a card you play as, listed under Personas."
const ON_HINT = "Remove the persona mark: this becomes a regular card again."

export function PersonaToggle({
  pressed,
  onPressedChange,
  pending = false,
  compact = false
}: {
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
  pending?: boolean
  /**
   * Among a row of icon buttons (the side panel's save cluster): one of them, the same 32 px
   * height, hover, focus ring and disabled look; off a 32 px square, on pressed and wider with
   * "Persona" after the icon. It's last in its row, so growing moves nothing before it.
   */
  compact?: boolean
}) {
  if (compact)
    return (
      // The save cluster's own recipe (ui/SaveControls.tsx: a ghost Button, 32 px high), pressed
      // as the app's toggles are (`pressedButtonClass`), in the accent colour. The icon keeps its
      // place (8 px in) in both states.
      <Button
        variant="ghost"
        aria-label="Persona"
        aria-pressed={pressed}
        aria-busy={pending || undefined}
        disabled={pending}
        hint={pressed ? ON_HINT : OFF_HINT}
        className={`h-8! justify-start gap-0! overflow-hidden px-2! text-xs transition-[width,background-color,color]! duration-150 motion-reduce:transition-none! ${pressed ? "w-22" : "w-8"} ${pressedButtonClass} aria-pressed:text-accent! focus-visible:ring-2! focus-visible:ring-focus!`}
        onClick={() => onPressedChange(!pressed)}
      >
        <Icon name="person" className="shrink-0" />
        <span aria-hidden={!pressed} className={`ml-1.5 ${pressed ? "opacity-100" : "invisible opacity-0"}`}>
          Persona
        </span>
      </Button>
    )
  // The aligned bare icon is centred 6px from the button edge; its 28px focus
  // box starts 8px before that edge. Keep the 32px hit area and text alignment.
  return (
    <Button
      variant="ghost"
      aria-label="Persona"
      aria-pressed={pressed}
      aria-busy={pending || undefined}
      disabled={pending}
      hint={pressed ? ON_HINT : OFF_HINT}
      className={`h-7! justify-start gap-0! overflow-hidden px-2! [[data-persona-align-start]_&]:focus-visible:ring-inset [[data-persona-align-start]_&]:focus-visible:ring-offset-0! [[data-persona-align-start]_&]:cursor-pointer text-xs transition-[width,background-color,color]! duration-150 motion-reduce:transition-none! ${pressed ? "w-22 bg-accent/10 text-accent!" : "relative w-8 text-muted [[data-persona-align-start]_&]:overflow-visible! [[data-persona-align-start]_&]:focus-visible:ring-0! [[data-persona-align-start]_&]:before:pointer-events-none [[data-persona-align-start]_&]:before:absolute [[data-persona-align-start]_&]:before:inset-y-0 [[data-persona-align-start]_&]:before:-left-2 [[data-persona-align-start]_&]:before:w-7 [[data-persona-align-start]_&]:before:rounded-md [[data-persona-align-start]_&]:focus-visible:before:ring-2 [[data-persona-align-start]_&]:focus-visible:before:ring-inset [[data-persona-align-start]_&]:focus-visible:before:ring-focus [[data-persona-align-start]_&]:px-0! [[data-persona-align-start]_&]:bg-transparent! [[data-persona-align-start]_&]:hover:text-accent!"}`}
      onClick={() => onPressedChange(!pressed)}
    >
      <Icon name="person" className={pressed ? "" : "[[data-persona-align-start]_&]:-translate-x-0.5"} />
      <span aria-hidden={!pressed} className={`ml-1.5 ${pressed ? "opacity-100" : "invisible opacity-0"}`}>
        Persona
      </span>
    </Button>
  )
}
