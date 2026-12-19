// A panel anchored to its trigger. Base UI moves focus into it, closes it on Escape or an
// outside click and returns focus to the trigger.
import { Button as BaseButton } from "@base-ui/react/button"
import { Popover as BasePopover } from "@base-ui/react/popover"
import { useRef, type ReactNode, type RefObject } from "react"
import { buttonClass } from "./Button.tsx"
import { TitledContainer } from "./titledContainer.tsx"
import { Tooltip } from "./Tooltip.tsx"
import { WindowClose } from "./WindowClose.tsx"
import { useAway } from "./away.ts"

export function Popover({
  open,
  onOpenChange,
  trigger,
  triggerLabel,
  alternateTrigger,
  triggerDisabled = false,
  title,
  children,
  triggerClassName = `${buttonClass("secondary")} max-w-full`,
  hint,
  hintSide = "top",
  side = "top",
  align = "start",
  initialFocus,
  wide = false,
  tall = false,
  fit = false,
  closeButton = true,
  titleAside,
  keepMounted = false
}: {
  open: boolean
  onOpenChange: (open: boolean, trigger?: "primary" | "alternate") => void
  /** What the trigger button shows. */
  trigger: ReactNode
  triggerLabel: string
  /** A second button that opens the same panel at the primary button. */
  alternateTrigger?: { content: ReactNode; label: string; hint: ReactNode } | undefined
  /** Unavailable triggers stay in place and keep their explanation on hover and focus. */
  triggerDisabled?: boolean
  title: string
  children: ReactNode
  /** The trigger's look; a secondary button by default. */
  triggerClassName?: string
  /** A tooltip on the trigger, for one that shows only an icon or a name. */
  hint?: ReactNode
  hintSide?: "top" | "bottom"
  side?: "top" | "bottom"
  align?: "start" | "end"
  /** What gets focus as it opens (a search field, say); otherwise the panel's first control. */
  initialFocus?: RefObject<HTMLElement | null>
  /** Wider and taller, for a long list with previews. */
  wide?: boolean
  /** As tall as the room on its side of the trigger allows, less a small margin: a long list. */
  tall?: boolean
  /** As wide as its content (up to the window), for a small panel of controls. */
  fit?: boolean
  /**
   * A close button beside the title. A filter's panel goes without: its trigger names it, and
   * Escape or a click outside closes it.
   */
  closeButton?: boolean
  /** Beside the title: an (i) that explains the panel, say. */
  titleAside?: ReactNode
  /** Stays mounted, hidden, while closed: what its controls opened (a dialog, say) stays open. */
  keepMounted?: boolean
}) {
  const primaryTrigger = useRef<HTMLButtonElement>(null)
  const alternateButton = useRef<HTMLButtonElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const focusOnOpen = () =>
    [
      ...(content.current?.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [tabindex]") ?? [])
    ].find(
      (element) =>
        element.tabIndex >= 0 &&
        !element.matches(":disabled, [data-window-close], [data-about-hint]") &&
        !element.closest("[hidden], [inert]") &&
        element.getClientRects().length > 0
    ) ?? true
  const away = useAway()
  const triggerButton = (content: ReactNode, label: string, tooltip: ReactNode, alternate = false) => {
    const button = (
      <BasePopover.Trigger
        ref={alternate ? alternateButton : primaryTrigger}
        aria-label={label}
        disabled={triggerDisabled}
        render={<BaseButton focusableWhenDisabled />}
        className={`${triggerClassName} data-disabled:pointer-events-auto! data-disabled:opacity-40`}
      >
        {content}
      </BasePopover.Trigger>
    )
    return tooltip === undefined ? (
      button
    ) : (
      <Tooltip label={tooltip} side={hintSide}>
        {button}
      </Tooltip>
    )
  }
  return (
    <BasePopover.Root
      open={open && !away}
      onOpenChange={(next, { trigger }) => {
        if (next && alternateTrigger) onOpenChange(next, trigger === alternateButton.current ? "alternate" : "primary")
        else onOpenChange(next)
      }}
    >
      {triggerButton(trigger, triggerLabel, hint)}
      {alternateTrigger && triggerButton(alternateTrigger.content, alternateTrigger.label, alternateTrigger.hint, true)}
      <BasePopover.Portal keepMounted={keepMounted}>
        <BasePopover.Positioner
          anchor={alternateTrigger ? primaryTrigger : undefined}
          data-layout-overlay="Popover floats above the page"
          className="z-50 outline-none"
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={8}
          // A tall list always opens on its own side, using the room there, never beside the trigger.
          {...(tall ? { collisionAvoidance: { side: "none", align: "shift", fallbackAxisSide: "none" } as const } : {})}
        >
          <BasePopover.Popup
            ref={content}
            initialFocus={initialFocus ?? focusOnOpen}
            className={`flex ${tall ? "max-h-[calc(var(--available-height)-0.5rem)]" : wide ? "max-h-[min(52rem,max(36rem,70dvh),var(--available-height))]" : "max-h-[min(28rem,var(--available-height))]"} ${fit ? "w-max max-w-[calc(100vw-2rem)]" : wide ? "w-[min(30rem,calc(100vw-2rem))]" : "w-[min(22rem,calc(100vw-2rem))]"} origin-[var(--transform-origin)] flex-col gap-2 overflow-hidden rounded-lg border border-border bg-surface p-3 text-text shadow-lg outline-none transition-[scale,opacity] duration-100 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0 motion-reduce:transition-none`}
          >
            <div className={`flex shrink-0 gap-1.5 ${closeButton ? "items-start" : "items-center"}`}>
              <BasePopover.Title
                className={`min-w-0 text-sm font-semibold [overflow-wrap:anywhere] ${closeButton ? "flex-1" : ""}`}
              >
                {title}
              </BasePopover.Title>
              {titleAside}
              {closeButton && <WindowClose hint="Closes this popover." onClick={() => onOpenChange(false)} />}
            </div>
            <TitledContainer title={title}>{children}</TitledContainer>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
