// Card sources in the client (spec/CARD-SOURCES.md §3): the list of sources (local: it never
// contacts a source), and the calls that do, each cancellable, so a superseded search is
// dropped on the server too (the server drops its upstream request when nobody waits on it).
import { RegistryContext } from "@effect/atom-react"
import { remoteEntityId, type SourceFailure } from "@dreamspan/shared/cardSources.ts"
import { Cause, Context, Effect, Exit } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import { useNavigate } from "@tanstack/react-router"
import { useContext } from "react"
import { invalidateKeys } from "../../actions.tsx"
import { describeCause } from "../../errors.ts"
import { progressToast, showToast } from "../../ui/Toast.tsx"
import { makeRegistry } from "../../registry.ts"
import { AppClient } from "../../rpc.ts"
import type { ReactNode } from "react"
import type { RemoteSummary } from "@dreamspan/shared/cardSources.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { askMediaApproval } from "../savedMedia/approval.ts"

/**
 * A card on a source, not added, in the full editor (owner, 2026-11-23): for reading its every
 * field there (editor/ReadOnlyCard.tsx), under the id it has until it's added.
 */
export const remoteEditorHref = (sourceId: string, remoteId: string) =>
  `/library/${encodeURIComponent(remoteEntityId(sourceId, remoteId))}`

/** What the full editor's opener says it does for a card not added yet. */
export const REMOTE_EDITOR_HINT = "Shows every field in the editor, for reading. Add it to your cards to edit it."

/** The reactivity key of everything card sources show from the server. */
export const SOURCES_KEY = "cardSources"

export const sourcesAtom = AppClient.query("ListCardSources", undefined, { reactivityKeys: [SOURCES_KEY] })

export const recentAtom = Atom.family((sourceId: string) =>
  AppClient.query("ListRecentRemote", { sourceId }, { reactivityKeys: [SOURCES_KEY] })
)

/** A failed call to a source, as the UI words it (§5.4); `other` for anything that isn't the source's. */
export type SourceProblem =
  | { readonly reason: SourceFailure; readonly localQueue?: boolean; readonly retryAfterMs?: number }
  | { readonly reason: "other"; readonly message: string }

export type SourceOutcome<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly problem: SourceProblem }

const problemOf = (cause: Cause.Cause<unknown>): SourceProblem => {
  const error = Cause.squash(cause) as { _tag?: string; reason?: SourceFailure; code?: string; retryAfterMs?: number }
  if (error?._tag === "SourceFailed" && error.reason)
    return {
      reason: error.reason,
      ...(error.code === "local_queue_full" ? { localQueue: true } : {}),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs })
    }
  if (error?._tag === "NotFound") return { reason: "disabled" }
  return { reason: "other", message: describeCause(cause).message }
}

/** Runs a source call; aborting the signal interrupts it, on the server too. */
export function useSourceCall() {
  const registry = useContext(RegistryContext)
  return async <A, E>(
    call: (client: AppClient["Service"]) => Effect.Effect<A, E>,
    signal?: AbortSignal
  ): Promise<SourceOutcome<A> | null> => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const services = yield* AtomRegistry.getResult(registry, AppClient.runtime)
        return yield* call(Context.get(services, AppClient))
      }),
      signal ? { signal } : undefined
    )
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
    if (Cause.hasInterruptsOnly(exit.cause)) return null
    return { ok: false, problem: problemOf(exit.cause) }
  }
}

/** A remote card's picture through this server, by the key it issued (§3.4). */
export const remoteImageUrl = (sourceId: string, key: string) => (width: number) =>
  `/sources/${encodeURIComponent(sourceId)}/image?k=${encodeURIComponent(key)}&w=${width}`

/** A remote card's whole picture through this server, at its own size. */
export const remoteImageFullUrl = (sourceId: string, key: string) =>
  `/sources/${encodeURIComponent(sourceId)}/image?k=${encodeURIComponent(key)}`

/**
 * A source's optional presentation (§2.1): what a tile's muted line says, say. A source with no
 * entry still works, from what its capabilities describe; a plugin adds or replaces one by id.
 */
export interface CardSourceView {
  readonly id: string
  /** The tile's muted line; the default is the main stat and token count, else the first tags. */
  readonly tileLine?: (card: RemoteSummary) => ReactNode
}

export const cardSourceViews = makeRegistry<CardSourceView>()

const limitMessage = (name: string, problem: Exclude<SourceProblem, { reason: "other" }>) => {
  const seconds = Math.ceil((problem.retryAfterMs ?? 5000) / 1000)
  return problem.localQueue ? `Dreamspan is busy. Retry in ${seconds}s.` : `${name} rate limit. Retry in ${seconds}s.`
}

/** A failed call to a source, as a sentence the user can act on (§5.4). */
export const problemText = (name: string, problem: SourceProblem) =>
  problem.reason === "no_newer_file"
    ? `No newer file is available on ${name}.`
    : problem.reason === "region_unavailable"
      ? "This card is not available in your region."
      : problem.reason === "not_found"
        ? `This card is no longer on ${name}.`
        : problem.reason === "unreachable"
          ? `Can't reach ${name} right now.`
          : problem.reason === "rate_limited"
            ? limitMessage(name, problem)
            : problem.reason === "unauthorized"
              ? `${name} refused the API key.`
              : problem.reason === "disabled"
                ? `${name} is turned off in Settings.`
                : problem.reason === "refused"
                  ? `${name} doesn't allow downloading this card.`
                  : problem.reason === "bad_response"
                    ? `${name} sent something this app can't read.`
                    : "message" in problem
                      ? problem.message
                      : `${name} couldn't answer.`

export interface Adopted {
  readonly entityId: string
  readonly refId: string
  readonly name: string
  readonly existing: boolean
}

/**
 * Add to my cards (§4.5, trigger 3): the card joins the user's cards, and a notice says so with
 * a link to it; a card they already have from there is answered as theirs, never added twice.
 */
export function useAdoptRemote() {
  const call = useSourceCall()
  const registry = useContext(RegistryContext)
  const navigate = useNavigate()
  return async (sourceId: string, sourceName: string, remoteId: string): Promise<Adopted | null> => {
    const request = () => call((client) => client("AdoptRemoteCard", { sourceId, remoteId }))
    const run = async (progress: ReturnType<typeof progressToast>) => {
      const first = await request()
      if (!first || first.ok || first.problem.reason !== "rate_limited") return first
      // Only a definite refusal before the write is safe to retry. Leave long waits to the user.
      const wait = first.problem.retryAfterMs ?? 5000
      if (wait > 30_000) return first
      const reason = first.problem.localQueue ? "Dreamspan is busy" : `${sourceName} rate limit`
      const until = Date.now() + wait + 1
      for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
        progress.update(`${reason}. Retrying Add in ${Math.ceil(left / 1000)}s…`)
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, left)))
      }
      progress.update("Adding card…")
      return request()
    }
    const progress = sourceId === "cardex" ? progressToast("Adding card…") : null
    const out = progress ? await run(progress).finally(progress.close) : await request()
    if (out === null) {
      if (progress) showToast({ title: "Adding the card was interrupted", description: "Try adding it again." })
      return null
    }
    if (!out.ok) {
      showToast({ title: "The card wasn't added", description: problemText(sourceName, out.problem) })
      return null
    }
    const added = out.value
    invalidateKeys(registry, ["library", "chats"])
    showAdopted(navigate, added)
    // Its media on sites the user hasn't approved (spec/SAVED-MEDIA.md §3.2).
    if (!added.existing) askMediaApproval([added.refId as RefId])
    return added
  }
}

/** The page that adds a source's standalone lorebook and opens it in the lorebook editor (§3.9). */
export const lorebookPath = (sourceId: string, remoteId: string) =>
  `/sources/${encodeURIComponent(sourceId)}/lorebooks/${encodeURIComponent(remoteId)}`

/**
 * Add to my lorebooks (§3.9): a standalone lorebook joins the user's lorebooks, and a notice
 * says so with a link to it; one they have from there already is answered as theirs. `quiet`
 * leaves the notice out, for opening one, which shows it at once.
 */
export function useAdoptRemoteLorebook() {
  const call = useSourceCall()
  const registry = useContext(RegistryContext)
  const navigate = useNavigate()
  return async (
    sourceId: string,
    sourceName: string,
    remoteId: string,
    quiet = false
  ): Promise<SourceOutcome<Adopted> | null> => {
    const out = await call((client) => client("AdoptRemoteCard", { sourceId, remoteId }))
    if (out === null) return null
    if (!out.ok) {
      if (!quiet)
        showToast({ title: "The lorebook wasn't added", description: lorebookProblem(sourceName, out.problem) })
      return out
    }
    const added = out.value
    invalidateKeys(registry, ["library", SOURCES_KEY])
    if (!quiet)
      showToast({
        title: added.existing ? `You have ${added.name} already.` : `Added ${added.name} to your lorebooks.`,
        actions: [
          {
            label: "Show it",
            hint: `Opens ${added.name} in the lorebook editor.`,
            onClick: () => void navigate({ to: "/library/$refId", params: { refId: added.refId } })
          }
        ]
      })
    return out
  }
}

/** A failed call for a lorebook, worded for a lorebook. */
export const lorebookProblem = (name: string, problem: SourceProblem) =>
  problem.reason === "not_found"
    ? `This lorebook is no longer on ${name}.`
    : problem.reason === "refused"
      ? `${name} doesn't allow downloading this lorebook.`
      : problem.reason === "region_unavailable"
        ? "This lorebook is not available in your region."
        : problemText(name, problem)

/** The notice for a card that joined the user's cards (§4.4), or that they had already, with a link to it. */
export const showAdopted = (
  navigate: ReturnType<typeof useNavigate>,
  added: { readonly entityId: string; readonly name: string; readonly existing: boolean }
) =>
  showToast({
    title: added.existing ? `You have ${added.name} already.` : `Added ${added.name} to your cards.`,
    actions: [
      {
        label: "Show it",
        hint: `Opens ${added.name}'s page in your cards.`,
        onClick: () => void navigate({ to: "/cards/$entityId", params: { entityId: added.entityId } })
      }
    ]
  })
