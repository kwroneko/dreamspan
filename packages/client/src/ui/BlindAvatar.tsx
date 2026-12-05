// A blurred portrait with a centered "?" overlay for blind roulette chats: hides the
// character's appearance without hiding the slot, never leaks the character's name in alt/title,
// and explains how blind mode & reveal work on hover, focus, or click.
import type { AvatarCrop } from "@dreamspan/shared/media.ts"
import { useState } from "react"
import { AVATAR_SIZES, type AvatarSize } from "./Avatar.tsx"
import { Button } from "./Button.tsx"
import { useMediaWidth } from "./mediaImage.ts"
import { Popover } from "./Popover.tsx"
import { portraitUrl } from "./portraitParts.ts"
import { Tooltip } from "./Tooltip.tsx"

const QUESTION_SIZE: Record<AvatarSize, string> = {
  xs: "text-xs",
  sm: "text-sm",
  chip: "text-xs",
  md: "text-lg",
  lg: "text-xl",
  chat: "text-2xl",
  xl: "text-3xl",
  "2xl": "text-4xl",
  fill: "text-5xl"
}

export const BLIND_PORTRAIT_EXPLANATION =
  "Blind mode: this character’s portrait, name, and definitions are hidden so you can chat without spoilers. Click Reveal whenever you want to see who they are."

export function BlindAvatar({
  mediaId = null,
  crop = null,
  size = "md",
  className = "",
  src,
  interactive = true,
  onReveal,
  revealLabel = "Reveal character",
  hint = BLIND_PORTRAIT_EXPLANATION
}: {
  mediaId?: string | null
  crop?: AvatarCrop | null | undefined
  size?: AvatarSize
  className?: string
  src?: ((width: number) => string) | undefined
  /**
   * When true, hovering shows the explanation tooltip and clicking/tapping opens a popover with
   * the explanation and (if supplied) a Reveal button. Set false when nested inside a link/button.
   */
  interactive?: boolean
  onReveal?: (() => void) | undefined
  revealLabel?: string
  hint?: string
}) {
  const { ref, width } = useMediaWidth()
  const [failed, setFailed] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const url = src && width !== undefined ? src(width) : null
  const shown = mediaId !== null || (src !== undefined && failed !== url)

  const face = (
    <span
      ref={ref}
      data-blind-avatar
      className={`relative ${size === "fill" ? "flex" : "inline-flex"} shrink-0 overflow-hidden rounded-sm bg-surface-raised ${AVATAR_SIZES[size]} ${className}`}
    >
      {shown && width !== undefined && (
        <img
          src={url ?? portraitUrl(mediaId!, width, crop)}
          {...(url === null ? {} : { onError: () => setFailed(url) })}
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
          className="pointer-events-none absolute inset-0 size-full scale-125 object-cover blur-md select-none"
        />
      )}
      <span
        aria-hidden="true"
        data-layout-overlay="Question mark sits over the blurred portrait in blind mode"
        className={`pointer-events-none absolute inset-0 flex items-center justify-center bg-surface/45 font-bold text-text select-none ${QUESTION_SIZE[size]}`}
      >
        ?
      </span>
    </span>
  )

  if (!interactive) return face

  if (!onReveal) {
    return (
      <Tooltip label={hint}>
        <span
          tabIndex={0}
          role="img"
          aria-label="Hidden character portrait. Blind mode is active."
          className="inline-flex shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {face}
        </span>
      </Tooltip>
    )
  }

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title="Blind mode"
      trigger={face}
      triggerLabel="Hidden character portrait. Click to learn how to reveal."
      triggerClassName="inline-flex shrink-0 rounded-sm border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-focus"
      hint={hint}
      hintSide="bottom"
      side="bottom"
      align="start"
      fit
    >
      <div className="flex max-w-xs flex-col gap-3 text-sm">
        <p className="text-muted">
          This character’s portrait, name, and definitions are hidden so you can chat without spoilers.
        </p>
        <div className="flex justify-end">
          <Button
            variant="primary"
            hint="Shows this character’s name, portrait, and definitions."
            onClick={() => {
              setOpen(false)
              onReveal()
            }}
          >
            {revealLabel}
          </Button>
        </div>
      </div>
    </Popover>
  )
}
