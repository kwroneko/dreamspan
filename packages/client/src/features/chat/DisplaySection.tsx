import { createContext, useContext, useId, useState, type ReactNode } from "react"
import { AboutHint } from "../../ui/AboutHint.tsx"
import { Icon, type IconName } from "../../ui/Icon.tsx"

export const DisplaySidebar = createContext(false)

/** The sidebar gives each group a summary. The full Interface page shows all groups at once. */
export function DisplaySection({
  title,
  icon,
  summary,
  about,
  defaultOpen = false,
  children
}: {
  title: string
  icon: IconName
  summary: ReactNode
  about?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}) {
  const sidebar = useContext(DisplaySidebar)
  const id = useId()
  // Keep the editor and uploads alive after their section is first opened.
  const [state, setState] = useState<"unvisited" | "open" | "closed">(defaultOpen ? "open" : "unvisited")
  const open = !sidebar || state === "open"
  return (
    <section className="min-w-0">
      <div className={sidebar ? "flex items-center gap-2" : "flex w-fit items-center gap-2"}>
        <h2 className="min-w-0 flex-1">
          {sidebar ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={id}
              aria-describedby={open ? undefined : id + "-summary"}
              onClick={(event) => {
                const section = event.currentTarget.closest("section")
                setState(open ? "closed" : "open")
                if (!open) requestAnimationFrame(() => section?.scrollIntoView({ block: "nearest" }))
              }}
              className="group flex w-full cursor-pointer items-center gap-3 rounded-md py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <Icon name={icon} size={18} className={open ? "text-accent" : "text-muted group-hover:text-accent"} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-sm font-semibold text-text group-hover:text-accent">{title}</span>
                {!open && (
                  <span id={id + "-summary"} aria-hidden="true" className="text-xs text-muted [overflow-wrap:anywhere]">
                    {summary}
                  </span>
                )}
              </span>
              <Icon name={open ? "down" : "right"} className="text-muted group-hover:text-accent" />
            </button>
          ) : (
            <span className="text-base font-semibold text-text">{title}</span>
          )}
        </h2>
        {open && about && <AboutHint heading={title}>{about}</AboutHint>}
      </div>
      <div id={id} role="group" aria-label={title} hidden={!open}>
        {(!sidebar || state !== "unvisited") && (
          <div className={`@container flex min-w-0 flex-col gap-4 ${sidebar ? "pt-2 pb-5" : "pt-4"}`}>{children}</div>
        )}
      </div>
    </section>
  )
}
