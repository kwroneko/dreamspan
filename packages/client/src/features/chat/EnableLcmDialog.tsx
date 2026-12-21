// Turning summaries on for a chat that has history already (DESIGN §8.1, spec/LCM.md §2.7,
// §2.11): an imported chat chooses between keeping ST's summary as the first level over the
// messages it covers and summarizing from scratch, and either way sees what it will cost before
// anything is spent. Enabling generates nothing; the next reply or "Summarize now" begins.
import { useEffect, useState, useSyncExternalStore } from "react"
import type { Cast } from "@dreamspan/shared/chatSetupApi.ts"
import type { AgentEnable, BackfillEstimate, EnableChoice, LcmEnableOffer } from "@dreamspan/shared/lcm.ts"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { RadioGroup } from "../../ui/Choice.tsx"
import { Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { Alert } from "../../ui/Surface.tsx"
import { MAIN_STAGE, stageParam } from "@dreamspan/shared/stageLcm.ts"
import { countText, durationText, moneyText, rangeText, tokensText } from "./lcm.ts"
import type { ChatSession } from "./session.ts"
import { audienceName } from "./SummaryViewer.tsx"

/** Where spending stops, as a share of the estimate (spec/LCM.md §2.11). */
const CAP_PERCENT = 150

/** "3 summaries, 1 condensing them": the requests a pass comes to. */
const requestsText = (l1Jobs: number, condensations: number) =>
  `${l1Jobs} ${l1Jobs === 1 ? "summary" : "summaries"}${condensations > 0 ? `, ${condensations} condensing them` : ""}`

/**
 * What the work comes to, in the terms of spec/LCM.md §2.11, with the limit that holds it. With
 * separate contexts the requests name each character's own pass (`BackfillCounts.views`), so what
 * separate summaries cost is seen before anything runs.
 */
export function EstimateList({
  estimate,
  title,
  cast = null
}: {
  estimate: BackfillEstimate
  title: string
  /** Names the characters with passes of their own. */
  cast?: Cast | null
}) {
  const views = (estimate.views ?? []).filter((v) => v.l1Jobs + v.condensations > 0)
  const jobs = estimate.l1Jobs + estimate.condensations
  if (estimate.blocked === "no_model")
    return (
      <Alert tone="warning">
        No model is chosen to summarize with, so nothing would be summarized. Choose the chat's model in the side
        panel's Model tab.
      </Alert>
    )
  if (estimate.blocked === "runway")
    return (
      <Alert tone="warning">
        Two summary chunks don't fit between the recent messages' target and maximum. Move them further apart, or make
        the chunk size smaller, in Summaries → Settings.
      </Alert>
    )
  if (jobs === 0)
    return (
      <p aria-label={title} className="text-sm text-muted">
        Nothing needs summarizing yet. Summaries start once the chat outgrows what the model is sent.
      </p>
    )
  return (
    <div aria-label={title} role="group" className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {estimate.model && (
          <>
            <dt className="text-muted">Summary model</dt>
            <dd className="min-w-0 break-words">{estimate.model.name}</dd>
          </>
        )}
        <dt className="text-muted">To summarize</dt>
        <dd>
          {estimate.messages} messages ({tokensText(estimate.tokens)})
        </dd>
        <dt className="text-muted">Requests</dt>
        <dd>
          {estimate.l1Jobs + estimate.condensations}: {requestsText(estimate.l1Jobs, estimate.condensations)}
          {views.length > 0 && (
            <ul aria-label="Each character's own summaries" className="text-muted">
              {views.map((v) => {
                const name = audienceName({ audience: [v.entity] }, cast) ?? "One character"
                return (
                  <li key={v.entity}>
                    Of these, for {name} alone: {requestsText(v.l1Jobs, v.condensations)}, over {v.messages}{" "}
                    {v.messages === 1 ? "message" : "messages"}
                  </li>
                )
              })}
            </ul>
          )}
        </dd>
        <dt className="text-muted">Tokens sent</dt>
        <dd>
          {countText(estimate.uncachedInput + (estimate.cached ? estimate.cachedInput : 0))}
          {estimate.cached ? `, ${countText(estimate.cachedInput)} of them from the cache` : ""}
          {estimate.cacheWrite > 0 ? `; ${countText(estimate.cacheWrite)} written to it` : ""}
        </dd>
        <dt className="text-muted">Tokens written</dt>
        <dd>
          {countText(estimate.output)}
          {estimate.thinking
            ? `, about ${countText(estimate.thinking)} of them thinking${estimate.thinkingMeasured ? "" : " (guessed from the reasoning effort)"}`
            : ""}
        </dd>
        <dt className="text-muted">Cost</dt>
        <dd data-testid="estimate-cost">
          {estimate.cost ? moneyText(estimate.cost.amount, estimate.cost.currency) : "Not priced for this model"}
        </dd>
        <dt className="text-muted">Time</dt>
        <dd>
          {estimate.seconds === null
            ? "Unknown until this model has answered a few requests"
            : durationText(estimate.seconds)}
        </dd>
      </dl>
      {(!estimate.cached || (estimate.model && !estimate.model.sharesCache)) && (
        <p className="text-muted">
          {estimate.cached ? "" : "This model has no cache lifetime, so every request is sent in full."}
          {estimate.model && !estimate.model.sharesCache
            ? ` ${estimate.model.name} is not the chat's model, so the first request starts without the chat's cache.`
            : ""}
        </p>
      )}
      <p>
        It pauses at {CAP_PERCENT}% of this
        {estimate.cost
          ? ` (${moneyText((estimate.cost.amount * CAP_PERCENT) / 100, estimate.cost.currency)})`
          : ""}{" "}
        until you continue.
      </p>
    </div>
  )
}

/**
 * Reset summaries (DESIGN §8): asks first, showing what writing this branch's summaries again
 * from its first message costs, with the same spending limit as enabling. Other branches keep theirs.
 */
export function ResetSummariesDialog({
  session,
  onOpenChange,
  stageId = MAIN_STAGE,
  agent
}: {
  session: ChatSession
  onOpenChange: (open: boolean) => void
  /** A persistent agent's summaries (spec/PERSISTENT-AGENTS.md §4) instead of the chat's, and its name. */
  stageId?: string
  agent?: string | undefined
}) {
  const [offer, setOffer] = useState<LcmEnableOffer | null>(null)
  const [error, setError] = useState<AppError | null>(null)
  const [pending, setPending] = useState(false)
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  // The branch shown when the dialog opened is the one reset.
  const [forkId] = useState(() => session.snapshot().forkId)
  const [leafSlotId] = useState(() => session.snapshot().leafSlotId)
  useEffect(() => {
    if (leafSlotId === null) return
    let live = true
    void session
      .call((client) =>
        client("GetLcmEnableOffer", { chatId: session.id, leafSlotId, forkId, ...stageParam(stageId), reset: true })
      )
      .then((result) => {
        if (!live) return
        if (result.ok) setOffer(result.value)
        else setError(result.error)
      })
    return () => {
      live = false
    }
  }, [session, leafSlotId, forkId, stageId])
  const reset = async () => {
    if (offer === null) return
    setPending(true)
    const result = await session.call((client) =>
      client("ResetSummaries", {
        chatId: session.id,
        leafSlotId: offer.leafSlotId,
        forkId,
        ...stageParam(stageId),
        approved: offer.fromScratch
      })
    )
    setPending(false)
    if (result.ok) onOpenChange(false)
    else {
      setError(result.error)
      if (result.error.tag === "LcmEstimateChanged") {
        const updated = await session.call((client) =>
          client("GetLcmEnableOffer", {
            chatId: session.id,
            leafSlotId: offer.leafSlotId,
            forkId,
            ...stageParam(stageId),
            reset: true
          })
        )
        if (updated.ok) setOffer(updated.value)
      }
    }
  }
  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title={agent ? `Reset ${agent}'s summaries` : "Reset summaries"}
      description={
        agent
          ? `${agent}'s summaries on this branch are deleted and written again from the first message, starting now. The Writer and other branches keep theirs.`
          : "This branch's summaries are deleted and written again from the first message, starting now. Other branches keep theirs."
      }
    >
      {offer === null ? (
        error ? (
          <Alert tone="danger">{error.message}</Alert>
        ) : leafSlotId === null ? (
          <Alert tone="warning">The chat has no messages to summarize yet.</Alert>
        ) : (
          <Loading label="Working out what it would take…" />
        )
      ) : (
        <>
          <EstimateList estimate={offer.fromScratch} title="Estimate" cast={cast} />
          {error && <Alert tone="danger">{error.message}</Alert>}
          <DialogActions>
            <Button hint="Closes this dialog and keeps the summaries." onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              hint="Deletes these summaries and starts writing them again now."
              variant="primary"
              pending={pending}
              onClick={() => void reset()}
            >
              Reset and summarize
            </Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  )
}

export function EnableLcmDialog({
  session,
  onOpenChange,
  stageId = MAIN_STAGE,
  agent,
  workflow,
  agentEnable
}: {
  session: ChatSession
  onOpenChange: (open: boolean) => void
  /** A persistent agent's summaries (spec/PERSISTENT-AGENTS.md §4) instead of the chat's, and its name. */
  stageId?: string
  agent?: string | undefined
  workflow?: string | undefined
  agentEnable?: AgentEnable
}) {
  const [offer, setOffer] = useState<LcmEnableOffer | null>(null)
  const [error, setError] = useState<AppError | null>(null)
  const [choice, setChoice] = useState<EnableChoice>("adopt")
  const [pending, setPending] = useState(false)
  // The branch shown when the dialog opened: what is asked and enabled is about its path.
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const [forkId] = useState(() => session.snapshot().forkId)
  const [leafSlotId] = useState(() => session.snapshot().leafSlotId)
  useEffect(() => {
    if (leafSlotId === null) return
    let live = true
    void session
      .call((client) =>
        client("GetLcmEnableOffer", {
          chatId: session.id,
          leafSlotId,
          forkId,
          ...stageParam(stageId),
          ...(agentEnable ? { agentEnable } : {})
        })
      )
      .then((result) => {
        if (!live) return
        if (result.ok) {
          setOffer(result.value)
          setChoice(result.value.imported ? "adopt" : "scratch")
        } else setError(result.error)
      })
    return () => {
      live = false
    }
  }, [session, leafSlotId, forkId, stageId, agentEnable])
  const enable = async () => {
    if (offer === null) return
    setPending(true)
    const result = await session.call((client) =>
      client("EnableLcm", {
        chatId: session.id,
        leafSlotId: offer.leafSlotId,
        forkId,
        ...stageParam(stageId),
        ...(stageId && workflow ? { workflow } : {}),
        ...(agentEnable ? { agentEnable } : {}),
        choice,
        approved: choice === "adopt" ? offer.adopted! : offer.fromScratch
      })
    )
    setPending(false)
    if (result.ok) onOpenChange(false)
    else {
      setError(result.error)
      if (result.error.tag === "LcmEstimateChanged") {
        const updated = await session.call((client) =>
          client("GetLcmEnableOffer", {
            chatId: session.id,
            leafSlotId: offer.leafSlotId,
            forkId,
            ...stageParam(stageId),
            ...(agentEnable ? { agentEnable } : {})
          })
        )
        if (updated.ok) {
          setOffer(updated.value)
          if (updated.value.adopted === null) setChoice("scratch")
        }
      }
    }
  }
  const estimate = offer === null ? null : choice === "adopt" && offer.adopted ? offer.adopted : offer.fromScratch
  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title={agent ? `Summarize ${agent}'s older messages` : "Summarize older messages"}
      description="Keep the story in what the model reads: summaries stand in for older messages. They're written with your next reply, or at once with Summarize now."
    >
      {offer === null ? (
        error ? (
          <Alert tone="danger">{error.message}</Alert>
        ) : leafSlotId === null ? (
          <Alert tone="warning">The chat has no messages to summarize yet.</Alert>
        ) : (
          <Loading label="Working out what it would take…" />
        )
      ) : (
        <>
          {offer.imported && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium">This chat came with a summary</legend>
              <blockquote className="line-clamp-3 border-l-2 border-border pl-3 text-sm text-muted">
                {offer.imported.preview}
              </blockquote>
              <RadioGroup<EnableChoice>
                aria-label="How to start"
                value={choice}
                onValueChange={setChoice}
                options={[
                  {
                    value: "adopt",
                    label: "Keep the imported summary",
                    description: `It stands in for ${rangeText(1, offer.imported.to).toLowerCase()} (${tokensText(offer.imported.tokens)}). They're shown again, and the rest is summarized from there.`
                  },
                  {
                    value: "scratch",
                    label: "Summarize from scratch",
                    description:
                      "Those messages are shown again and summarized with the rest. The imported summary stays in its note."
                  }
                ]}
              />
            </fieldset>
          )}
          {offer.summaryNoteOn && (
            <p role="note" className="text-sm text-muted">
              Its note is switched off, so it isn't sent twice. You can switch it back on in the Notes tab.
            </p>
          )}
          {agentEnable === "followAll" && (
            <p className="text-sm">This clears all of this agent’s overrides and uses the Writer’s summary settings.</p>
          )}
          {!!estimate?.followers?.length && <h3 className="text-sm font-medium">Writer</h3>}
          {estimate && <EstimateList estimate={estimate} title="Estimate" cast={cast} />}
          {!!estimate?.followers?.length && (
            <>
              <p className="text-sm">
                These histories also turn on with the Writer. Each has its own spending limit and can reuse eligible
                summaries.
              </p>
              {estimate.followers.map((history) => (
                <section key={history.stageToken ?? "story"} className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium">{history.name}</h3>
                  <EstimateList estimate={history} title={`${history.name} estimate`} cast={cast} />
                </section>
              ))}
            </>
          )}
          {error && <Alert tone="danger">{error.message}</Alert>}
          <DialogActions>
            <Button hint="Closes this dialog without applying changes." onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              hint="Enables summaries with the selected settings."
              variant="primary"
              pending={pending}
              onClick={() => void enable()}
            >
              Enable summaries
            </Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  )
}
