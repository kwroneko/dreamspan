// What a request offered scripts and the model (spec/JAVASCRIPT.md §3): the mode and who chose it,
// what scripts can call, the controls called natively, and the definitions each attempt was sent.
// Only from its props, so the Request Inspector gives it a run's frozen record and a preview can
// give it a plan. Names stay folded away until opened, as Steps does in a spoiler-safe story.
import type { InspectorUsage, NextRunOffer, RequestTool, RequestTools } from "@dreamspan/shared/inspectorApi.ts"
import { JAVASCRIPT_MODE_LABELS } from "@dreamspan/shared/javaScriptMode.ts"
import type { JavaScriptOffer } from "@dreamspan/shared/javaScriptOffer.ts"
import { RUN_JS } from "@dreamspan/shared/scriptJournal.ts"
import type { ReactNode } from "react"
import { Card, CardHeader, Disclosure } from "../../../ui/Surface.tsx"
import { useJavaScriptSettings } from "../../pickers/javaScript.ts"
import { toolsForRequest, toolTokens } from "./RequestTools.tsx"

const SOURCES: Readonly<Record<NonNullable<JavaScriptOffer["source"]>, string>> = {
  stage: "Set on the stage",
  workshop: "Set on the workshop",
  chat: "This chat's own setting",
  account: "Your account default",
  release: "The standard default",
  no_tools: "No tools to call",
  unread: "Your account default couldn't be read"
}

/** What a preview knows of a run that a frozen record doesn't: nothing has been sent yet. */
export type PlannedOffer = Pick<NextRunOffer, "withheldReason" | "guidanceTokens">

/** Where the mode came from, and what was inherited but can't be used: a record doesn't say why, a plan does. */
export const javaScriptSourceText = ({ source, withheld, actor }: JavaScriptOffer, planned?: PlannedOffer): string =>
  [
    source && `${SOURCES[source]}${actor ? ", from the run that started it" : ""}.`,
    withheld &&
      (planned
        ? `${JAVASCRIPT_MODE_LABELS[withheld]} is inherited but can't be used${planned.withheldReason ? `: ${planned.withheldReason}` : ""}.`
        : `${JAVASCRIPT_MODE_LABELS[withheld]} was inherited but couldn't be used for this run.`)
  ]
    .filter(Boolean)
    .join(" ")

/** A request to list definitions for: a provider attempt, or a preview's only one. */
export interface OfferAttempt {
  /** Its key in `RequestTools.attempts`. */
  readonly id: string
  readonly label: string
}

/**
 * A run's requests, after those that only its definitions were captured with: a stage kept from an
 * earlier message, or carried on, still has what it was sent then, and those requests aren't this run's.
 */
export const attemptsOf = (
  requests: ReadonlyArray<Pick<InspectorUsage, "id">>,
  declarations: Pick<RequestTools, "attempts"> | undefined
): ReadonlyArray<OfferAttempt> => {
  const own = new Set<string>(requests.map(({ id }) => id))
  const earlier = Object.keys(declarations?.attempts ?? {}).filter((id) => !own.has(id))
  return [...earlier, ...own].map((id, i) => ({ id, label: `Attempt ${i + 1}` }))
}

/** What a definition is to the model in this run. */
export const definitionRole = (tool: Pick<RequestTool, "name" | "loadedBy">, offer: JavaScriptOffer): string =>
  tool.name === RUN_JS
    ? "runs scripts"
    : tool.name === "call_tool"
      ? "calls loaded tools"
      : offer.refused?.includes(tool.name)
        ? "can't be called here"
        : offer.controls?.includes(tool.name)
          ? "control"
          : tool.loadedBy
            ? `loaded by ${tool.loadedBy}`
            : "direct"

const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`

/** The mode as a row of a request's facts. An Off nobody could have changed yet isn't worth a row. */
export function JavaScriptModeRow({ offer, planned }: { offer: JavaScriptOffer; planned?: PlannedOffer }) {
  const { enabled } = useJavaScriptSettings()
  if (offer.mode === "off" && offer.withheld === undefined && !enabled) return null
  return (
    <>
      <dt className="text-muted">Tool calls</dt>
      <dd data-javascript-mode={offer.mode ?? "unreadable"}>
        {offer.mode === null ? "Couldn't be read from this run." : `${JAVASCRIPT_MODE_LABELS[offer.mode]}.`}{" "}
        <span className="text-muted">{javaScriptSourceText(offer, planned)}</span>
      </dd>
    </>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="py-1 text-muted">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  )
}

const Plain = ({ children }: { children: ReactNode }) => <p className="py-1 [overflow-wrap:anywhere]">{children}</p>

function Names({ title, hint, names }: { title: string; hint: string; names: ReadonlyArray<ReactNode> }) {
  return (
    <Disclosure title={title} hint={hint} lazy>
      <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 pb-1 font-mono text-xs">
        {names.map((name, i) => (
          <li key={i} className="min-w-0 [overflow-wrap:anywhere]">
            {name}
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

function Callable({ callable }: { callable: JavaScriptOffer["callable"] }) {
  if (callable === null) return <Plain>Not recorded</Plain>
  const { tools, functions } = callable
  return (
    <>
      {tools.length === 0 ? (
        <Plain>No tools</Plain>
      ) : (
        <Names
          title={count(tools.length, "tool")}
          hint="Show or hide the tools scripts could call."
          names={tools.map((tool) => (
            <>
              {tool.name}
              {tool.server && <span className="font-sans text-muted"> · {tool.server}</span>}
            </>
          ))}
        />
      )}
      {functions !== null && functions.length > 0 && (
        <Names
          title={count(functions.length, "saved function")}
          hint="Show or hide the saved functions scripts could call."
          names={functions}
        />
      )}
    </>
  )
}

function AttemptDefinitions({
  attempt,
  offer,
  declarations,
  planned
}: {
  attempt: OfferAttempt
  offer: JavaScriptOffer
  declarations: RequestTools | undefined
  planned: boolean
}) {
  const tools = toolsForRequest(declarations, attempt.id)
  if (tools === undefined) return <Plain>{attempt.label}: not recorded</Plain>
  if (tools.length === 0) return <Plain>{attempt.label}: no definitions</Plain>
  return (
    <Disclosure
      title={
        <span className="tabular-nums">
          {attempt.label}: {count(tools.length, "definition")}, about {count(toolTokens(tools), "token")}
        </span>
      }
      hint={`Show or hide the definitions this request ${planned ? "has" : "was sent"}. Token counts are estimates.`}
      lazy
    >
      <ul className="flex min-w-0 flex-col gap-1 pb-1 text-xs">
        {tools.map((tool, i) => (
          <li key={`${tool.name}:${i}`} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono">{tool.name}</span>
              <span className="text-muted"> · {definitionRole(tool, offer)}</span>
            </span>
            <span className="text-muted tabular-nums">{count(tool.tokens, "token")}</span>
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

/** The offer of a run that can use scripts; nothing for one that's off. `planned`: it's a preview's. */
export function JavaScriptOfferCard({
  offer,
  declarations,
  attempts,
  planned
}: {
  offer: JavaScriptOffer
  declarations: RequestTools | undefined
  attempts: ReadonlyArray<OfferAttempt>
  planned?: PlannedOffer
}) {
  if (offer.mode === "off" || offer.mode === null) return null
  const { controls, loading, refused } = offer
  return (
    <Card>
      <CardHeader
        title="JavaScript"
        about={
          planned
            ? "What scripts can call, what the model calls directly, and the definitions the first request has."
            : "What scripts could call, what the model called directly, and the definitions each request was sent."
        }
      />
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <Row label="From scripts">
          <Callable callable={offer.callable} />
        </Row>
        <Row label="Controls">
          <Plain>
            {controls === null ? (
              "Not recorded"
            ) : controls.length === 0 ? (
              "None"
            ) : (
              <span className="font-mono text-xs">{controls.join(", ")}</span>
            )}
          </Plain>
        </Row>
        {loading && (
          <Row label="Loaded on demand">
            <Names
              title={`${count(loading.names.length, "tool")}${loading.how === "dispatcher" ? ", through call_tool" : ""}`}
              hint={`Show or hide the tools the model ${planned ? "has to load before it can" : "had to load before it could"} call them directly. Scripts can call them without loading.`}
              names={loading.names}
            />
          </Row>
        )}
        {refused && (
          <Row label="Not callable">
            <Names
              title={count(refused.length, "definition")}
              hint={
                offer.actor === "fork"
                  ? "This subagent's requests repeat its parent's definitions so the provider can reuse its cache. It can't call these."
                  : "Definitions in the requests that this run can't call directly."
              }
              names={refused}
            />
          </Row>
        )}
        {planned?.guidanceTokens !== undefined && (
          <Row label="Instructions">
            <Plain>About {count(planned.guidanceTokens, "token")}, not in the messages below</Plain>
          </Row>
        )}
        <Row label={planned ? "Definitions" : "Sent to the model"}>
          {attempts.length === 0 ? (
            <Plain>Nothing was sent</Plain>
          ) : (
            attempts.map((attempt) => (
              <AttemptDefinitions
                key={attempt.id}
                attempt={attempt}
                offer={offer}
                declarations={declarations}
                planned={planned !== undefined}
              />
            ))
          )}
        </Row>
      </dl>
    </Card>
  )
}
