// Under an MCP call's step: links to the pages its result came from (sources.ts). A link opens
// only when the user follows it, in a new tab that isn't told where it was opened from.
import { useMemo } from "react"
import { Tooltip } from "../../ui/Tooltip.tsx"
import type { StepActionProps } from "../chat/agent/stepActions.ts"
import { stepSources } from "./sources.ts"

export function StepSources({ step }: StepActionProps) {
  const sources = useMemo(() => stepSources(step), [step])
  if (sources.length === 0) return null
  return (
    <ul className="ml-5 flex min-w-0 flex-col gap-0.5 text-xs" aria-label="Sources of this step" data-step-sources>
      {sources.map((source) => (
        <li key={source.url} className="min-w-0 text-muted [overflow-wrap:anywhere]">
          <Tooltip label={`Opens ${source.url.length > 200 ? `${source.url.slice(0, 199)}…` : source.url}`}>
            <a
              href={source.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent underline-offset-2 hover:underline"
            >
              {source.title}
            </a>
          </Tooltip>
          {!source.title.startsWith(source.host) && <span> {source.host}</span>}
        </li>
      ))}
    </ul>
  )
}
