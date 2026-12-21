// Under an MCP call's step: requested addresses or links reported in the result (sources.ts). A link opens
// only when the user follows it, in a new tab that isn't told where it was opened from.
import { useMemo } from "react"
import { Tooltip } from "../../ui/Tooltip.tsx"
import type { StepActionProps } from "../chat/agent/stepActions.ts"
import { stepSources } from "./sources.ts"

export function StepSources({ step }: StepActionProps) {
  const sources = useMemo(() => stepSources(step), [step])
  if (sources.length === 0) return null
  const label = sources[0]!.origin === "argument" ? "Requested addresses" : "Unverified links in the result"
  return (
    <div className="ml-5 min-w-0 text-xs text-muted" data-step-sources>
      <span>{label}</span>
      <ul className="flex min-w-0 flex-col gap-0.5" aria-label={label}>
        {sources.map((source) => (
          <li key={source.url} className="min-w-0 text-muted [overflow-wrap:anywhere]">
            <Tooltip label={`Opens ${source.url.length > 200 ? `${source.url.slice(0, 199)}…` : source.url}`}>
              <a
                href={source.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent underline-offset-2 hover:underline"
              >
                <bdi>{source.title}</bdi>
              </a>
            </Tooltip>
            {source.origin === "result" && <span> · <bdi>{source.host}</bdi></span>}
          </li>
        ))}
      </ul>
    </div>
  )
}
