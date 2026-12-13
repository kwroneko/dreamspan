// Cardex Blind Roulette (/sources/$sourceId/roulette): rolls random characters from a card
// source (respecting active filters, tags and rating), shows only the opening greeting with
// identity and definitions veiled by default, lets the user roll Next / Previous or Reveal,
// and keeps blind mode active into the saved chat until explicit confirmation.
import type { BlindStartInput } from "@dreamspan/shared/blind.ts"
import type { CastCard, EntityId } from "@dreamspan/shared/chat.ts"
import type { CardForChat } from "@dreamspan/shared/chatSetupApi.ts"
import type { RemoteSummary, SourceQuery } from "@dreamspan/shared/cardSources.ts"
import { useNavigate, useParams, useSearch } from "@tanstack/react-router"
import { Effect } from "effect"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { useAction } from "../../actions.tsx"
import { useSession } from "../../session.ts"
import { Button } from "../../ui/Button.tsx"
import { Checkbox } from "../../ui/Choice.tsx"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { pressedButtonClass } from "../../ui/InlinePanel.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { Alert, Badge, EmptyState } from "../../ui/Surface.tsx"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { readHomeSearch, type RemoteBrowse } from "../characters/homeSearch.ts"
import { sidebarCleared } from "../characters/shellData.tsx"
import { PendingFor } from "../chat/StartChatPage.tsx"
import type { BlindViewState } from "../chat/blindChats.tsx"
import { useTitle } from "../shell.tsx"
import {
  clearFilters,
  filterCount,
  queryOf,
  requirementMet,
  type SourceBrowse,
  useCapabilities,
  useSourceList
} from "./browse.tsx"
import { SourceChips, SourceFiltersPanel } from "./filters.tsx"
import { problemText, SOURCES_KEY, type SourceProblem, useSourceCall } from "./remote.ts"

interface RoulettePrefs {
  readonly hideIdentity: boolean
  readonly skipHeld: boolean
  readonly skipNoGreeting: boolean
}

const DEFAULT_PREFS: RoulettePrefs = {
  hideIdentity: true,
  skipHeld: true,
  skipNoGreeting: true
}

const prefsKey = (userId: string) => `dreamspan.roulettePrefs:${userId}`
const passedKey = (userId: string, sourceId: string) => `dreamspan.roulettePassed:${userId}:${sourceId}`
const MAX_PASSED = 200
const BATCH_SIZE = 12
const MAX_SKIP_PER_ROLL = 16

function readPrefs(userId: string): RoulettePrefs {
  try {
    const raw = localStorage.getItem(prefsKey(userId))
    if (!raw) return DEFAULT_PREFS
    const parsed = JSON.parse(raw) as Partial<RoulettePrefs>
    return {
      hideIdentity: typeof parsed.hideIdentity === "boolean" ? parsed.hideIdentity : DEFAULT_PREFS.hideIdentity,
      skipHeld: typeof parsed.skipHeld === "boolean" ? parsed.skipHeld : DEFAULT_PREFS.skipHeld,
      skipNoGreeting: typeof parsed.skipNoGreeting === "boolean" ? parsed.skipNoGreeting : DEFAULT_PREFS.skipNoGreeting
    }
  } catch {
    return DEFAULT_PREFS
  }
}

function writePrefs(userId: string, prefs: RoulettePrefs) {
  try {
    localStorage.setItem(prefsKey(userId), JSON.stringify(prefs))
  } catch {
    // Ignore storage failures in restricted browsers.
  }
}

function readPassed(userId: string, sourceId: string): Array<string> {
  try {
    const raw = sessionStorage.getItem(passedKey(userId, sourceId))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string").slice(-MAX_PASSED) : []
  } catch {
    return []
  }
}

function writePassed(userId: string, sourceId: string, ids: ReadonlyArray<string>) {
  try {
    sessionStorage.setItem(passedKey(userId, sourceId), JSON.stringify(ids.slice(-MAX_PASSED)))
  } catch {
    // Ignore storage failures in restricted browsers.
  }
}

// The open roulette session (rolled cards, position, reveals), kept per tab so a reload or a
// deploy shows the same character instead of rolling a new one. Never in the URL: it would spoil.
const sessionKey = (userId: string, sourceId: string) => `dreamspan.rouletteSession:${userId}:${sourceId}`
const MAX_SAVED_ROLLS = 20

interface SavedSession {
  readonly queryKey: string
  readonly history: ReadonlyArray<RollEntry>
  readonly index: number
}

function readSession(userId: string, sourceId: string, queryKey: string): SavedSession | null {
  try {
    const raw = sessionStorage.getItem(sessionKey(userId, sourceId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SavedSession>
    if (parsed.queryKey !== queryKey || !Array.isArray(parsed.history) || typeof parsed.index !== "number") return null
    if (parsed.index < 0 || parsed.index >= parsed.history.length) return null
    return parsed as SavedSession
  } catch {
    return null
  }
}

function writeSession(userId: string, sourceId: string, saved: SavedSession) {
  const drop = Math.max(0, saved.history.length - MAX_SAVED_ROLLS)
  const trimmed = { ...saved, history: saved.history.slice(drop), index: Math.max(0, saved.index - drop) }
  try {
    sessionStorage.setItem(sessionKey(userId, sourceId), JSON.stringify(trimmed))
  } catch {
    // Too large or blocked: a reload then rolls afresh.
  }
}

const hasAnyGreeting = (card: CardForChat) => card.greetings.some((g) => g.trim() !== "")

const RATING_LABELS: Record<string, string> = {
  sfw: "SFW",
  nsfw: "NSFW",
  nsfl: "NSFL",
  all: "All ratings",
  sfw_only: "SFW only",
  nsfw_only: "NSFW only",
  include_nsfw: "SFW + NSFW"
}

interface RollEntry {
  readonly remoteId: string
  readonly card: CardForChat
  readonly revealed: boolean
}

type RollStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "rolling" }
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly problem: SourceProblem }

export function RoulettePage() {
  const { sourceId } = useParams({ strict: false }) as { sourceId: string }
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>
  const navigate = useNavigate()
  const { user } = useSession()
  const call = useSourceCall()
  const action = useAction()
  const filtersId = useId()

  const sources = useSourceList()
  const info = sources?.find((s) => s.id === sourceId && s.enabled) ?? null
  const { caps, problem: capsProblem, retry: retryCaps } = useCapabilities(info?.id ?? null)

  const remote = useMemo(() => readHomeSearch(rawSearch).remote, [rawSearch])
  const query: SourceQuery | null = useMemo(
    () => (caps && info ? queryOf(caps, info, remote) : null),
    [caps, info, remote]
  )

  const [prefs, setPrefs] = useState<RoulettePrefs>(() => readPrefs(user.id))
  const updatePrefs = (patch: Partial<RoulettePrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      writePrefs(user.id, next)
      return next
    })
  }

  const [passed, setPassed] = useState<Array<string>>(() => readPassed(user.id, sourceId))
  const passedRef = useRef(passed)
  const rememberPassed = useCallback(
    (id: string) => {
      setPassed((prev) => {
        if (prev.includes(id)) return prev
        const next = [...prev, id].slice(-MAX_PASSED)
        passedRef.current = next
        writePassed(user.id, sourceId, next)
        return next
      })
    },
    [user.id, sourceId]
  )
  const clearPassed = useCallback(() => {
    passedRef.current = []
    setPassed([])
    writePassed(user.id, sourceId, [])
  }, [user.id, sourceId])

  // User library cards & default persona (loaded once for PendingFor).
  const [setup, setSetup] = useState<{
    readonly cards: ReadonlyArray<CastCard>
    readonly defaultPersona: EntityId | null
  } | null>(null)
  const [setupError, setSetupError] = useState<SourceProblem | null>(null)
  const [setupAttempt, setSetupAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void call(
      (client) =>
        Effect.all({
          cards: client("ListCards", undefined),
          defaults: client("GetGenerationDefaults", undefined)
        }),
      controller.signal
    ).then((out) => {
      if (!out || controller.signal.aborted) return
      if (out.ok) {
        setSetupError(null)
        setSetup({ cards: out.value.cards, defaultPersona: out.value.defaults.persona ?? null })
      } else {
        setSetupError(out.problem)
      }
    })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loaded once per attempt
  }, [setupAttempt])

  // Filter controls state: wide shows inline collapsible drawer, narrow uses FiltersSheet.
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const [filtersSheetOpen, setFiltersSheetOpen] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)

  const changeRemote = useCallback(
    (next: Partial<RemoteBrowse>, options?: { replace?: boolean }) => {
      let cleanedFilters = next.filters
      if (next.filters) {
        const filters = { ...next.filters }
        for (const filter of caps?.filters ?? []) if (!requirementMet(filter, filters)) delete filters[filter.id]
        cleanedFilters = filters
      }
      const merged: RemoteBrowse = {
        ...remote,
        ...next,
        ...(cleanedFilters !== undefined ? { filters: cleanedFilters } : {})
      }
      void navigate({
        to: "/sources/$sourceId/roulette",
        params: { sourceId },
        search: {
          ...sidebarCleared,
          sq: merged.text || undefined,
          stags: merged.tags.length ? merged.tags : undefined,
          sxtags: merged.excludeTags.length ? merged.excludeTags : undefined,
          sf: Object.keys(merged.filters).length ? merged.filters : undefined
        },
        replace: options?.replace ?? true
      })
      const ratingId = caps?.ratings?.filterId
      if (info && ratingId && next.filters && next.filters[ratingId] !== remote.filters[ratingId]) {
        const value = next.filters[ratingId]
        void action.run(
          (client) =>
            client("SetCardSourceRating", { sourceId: info.id, rating: typeof value === "string" ? value : null }),
          [SOURCES_KEY]
        )
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- action is a stable hook object
    [remote, caps, info, navigate, sourceId]
  )

  const activeFilterCount = filterCount(query, caps)
  const browse: SourceBrowse = useMemo(
    () => ({
      options: (sources ?? []).filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name, count: null })),
      info,
      caps,
      query,
      remote,
      applied: remote,
      dirty: false,
      submit: () => {},
      change: changeRemote,
      results: null,
      problem: capsProblem,
      more: () => {},
      retry: retryCaps,
      waitMs: null,
      filtersOpen: filtersSheetOpen,
      setFiltersOpen: setFiltersSheetOpen,
      filterCount: activeFilterCount
    }),
    [sources, info, caps, query, remote, changeRemote, capsProblem, retryCaps, filtersSheetOpen, activeFilterCount]
  )

  // Roll history, candidate queue, and 1-card background prefetch cache.
  const [history, setHistory] = useState<ReadonlyArray<RollEntry>>([])
  const [index, setIndex] = useState(-1)
  const [status, setStatus] = useState<RollStatus>({ kind: "rolling" })
  const queueRef = useRef<Array<RemoteSummary>>([])
  const prefetchedRef = useRef<Map<string, CardForChat>>(new Map())
  const rollControllerRef = useRef<AbortController | null>(null)
  const prefetchControllerRef = useRef<AbortController | null>(null)
  const generationRef = useRef(0)

  const current = index >= 0 ? (history[index] ?? null) : null

  useTitle(current && current.revealed ? current.card.card.name : "Blind roulette")

  const queryKey = useMemo(
    () =>
      query === null
        ? null
        : JSON.stringify({
            sourceId,
            query,
            skipHeld: prefs.skipHeld,
            skipNoGreeting: prefs.skipNoGreeting
          }),
    [sourceId, query, prefs.skipHeld, prefs.skipNoGreeting]
  )

  const loadCandidate = useCallback(
    async (
      summary: RemoteSummary,
      signal: AbortSignal
    ): Promise<{ ok: true; card: CardForChat | null } | { ok: false; problem: SourceProblem } | null> => {
      const cached = prefetchedRef.current.get(summary.remoteId)
      if (cached) {
        prefetchedRef.current.delete(summary.remoteId)
        return { ok: true, card: cached }
      }
      const out = await call(
        (client) => client("SourceCardForChat", { sourceId, remoteId: summary.remoteId, recordRecent: false }),
        signal
      )
      if (!out || signal.aborted) return null
      if (!out.ok) {
        // Card vanished, refused download, or region-locked: skip silently and try the next candidate.
        if (
          out.problem.reason === "not_found" ||
          out.problem.reason === "refused" ||
          out.problem.reason === "region_unavailable"
        )
          return { ok: true, card: null }
        return { ok: false, problem: out.problem }
      }
      if (prefs.skipHeld && out.value.summary.held !== undefined) return { ok: true, card: null }
      if (prefs.skipNoGreeting && !hasAnyGreeting(out.value.card)) return { ok: true, card: null }
      return { ok: true, card: out.value.card }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- call is a fresh closure per render
    [sourceId, prefs.skipHeld, prefs.skipNoGreeting]
  )

  const startPrefetch = useCallback(
    (gen: number) => {
      prefetchControllerRef.current?.abort()
      const next = queueRef.current[0]
      if (!next || prefetchedRef.current.has(next.remoteId)) return
      const controller = new AbortController()
      prefetchControllerRef.current = controller
      void call(
        (client) => client("SourceCardForChat", { sourceId, remoteId: next.remoteId, recordRecent: false }),
        controller.signal
      ).then((out) => {
        if (!out || controller.signal.aborted || gen !== generationRef.current) return
        if (!out.ok) return
        if (prefs.skipHeld && out.value.summary.held !== undefined) {
          queueRef.current = queueRef.current.filter((item) => item.remoteId !== next.remoteId)
          return
        }
        if (prefs.skipNoGreeting && !hasAnyGreeting(out.value.card)) {
          queueRef.current = queueRef.current.filter((item) => item.remoteId !== next.remoteId)
          return
        }
        prefetchedRef.current.set(next.remoteId, out.value.card)
      })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- call is a fresh closure per render
    [sourceId, prefs.skipHeld, prefs.skipNoGreeting]
  )

  const rollNext = useCallback(
    async (opts?: { resetHistory?: boolean }) => {
      if (!query || !info) return
      rollControllerRef.current?.abort()
      prefetchControllerRef.current?.abort()
      const controller = new AbortController()
      rollControllerRef.current = controller
      const gen = generationRef.current
      setStatus({ kind: "rolling" })

      const tried = new Set<string>(passedRef.current)
      let skipped = 0
      let refetches = 0

      while (skipped < MAX_SKIP_PER_ROLL) {
        if (controller.signal.aborted || gen !== generationRef.current) return
        if (queueRef.current.length === 0) {
          if (refetches >= 3) {
            setStatus({ kind: "empty" })
            return
          }
          refetches++
          const batch = await call(
            (client) =>
              client("SourceRandom", {
                sourceId,
                query,
                count: BATCH_SIZE,
                hasGreeting: prefs.skipNoGreeting,
                skipHeld: prefs.skipHeld,
                exclude: [...tried].slice(-MAX_PASSED)
              }),
            controller.signal
          )
          if (!batch || controller.signal.aborted || gen !== generationRef.current) return
          if (!batch.ok) {
            setStatus({ kind: "failed", problem: batch.problem })
            return
          }
          const fresh = batch.value.items.filter((item) => !tried.has(item.remoteId))
          if (fresh.length === 0) {
            setStatus({ kind: "empty" })
            return
          }
          queueRef.current.push(...fresh)
        }

        const candidate = queueRef.current.shift()!
        tried.add(candidate.remoteId)
        rememberPassed(candidate.remoteId)

        const loaded = await loadCandidate(candidate, controller.signal)
        if (!loaded || controller.signal.aborted || gen !== generationRef.current) return
        if (!loaded.ok) {
          setStatus({ kind: "failed", problem: loaded.problem })
          return
        }
        if (loaded.card === null) {
          skipped++
          continue
        }

        const entry: RollEntry = { remoteId: candidate.remoteId, card: loaded.card, revealed: false }
        setHistory((prev) => {
          const base = opts?.resetHistory ? [] : prev
          const nextHistory = [...base, entry]
          setIndex(nextHistory.length - 1)
          return nextHistory
        })
        setStatus({ kind: "idle" })
        startPrefetch(gen)
        return
      }

      setStatus({ kind: "empty" })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- call is a fresh closure per render
    [query, info, sourceId, prefs.skipHeld, prefs.skipNoGreeting, rememberPassed, loadCandidate, startPrefetch]
  )

  // Roll immediately whenever the source, query, or filtering preferences change.
  const [rollKey, setRollKey] = useState<string | null>(null)
  useEffect(() => {
    if (queryKey === null) return
    generationRef.current += 1
    queueRef.current = []
    prefetchedRef.current.clear()
    const timer = setTimeout(() => {
      setRollKey(queryKey)
      const saved = readSession(user.id, sourceId, queryKey)
      if (saved) {
        setHistory(saved.history)
        setIndex(saved.index)
        setStatus({ kind: "idle" })
        return
      }
      setHistory([])
      setIndex(-1)
      void rollNext({ resetHistory: true })
    }, 0)
    return () => {
      clearTimeout(timer)
      rollControllerRef.current?.abort()
      prefetchControllerRef.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey captures sourceId, query, and filter prefs
  }, [queryKey])
  const staleQuery = queryKey !== null && rollKey !== queryKey
  useEffect(() => {
    if (rollKey === null || rollKey !== queryKey || index < 0 || index >= history.length) return
    writeSession(user.id, sourceId, { queryKey: rollKey, history, index })
  }, [user.id, sourceId, rollKey, queryKey, history, index])

  const goPrevious = () => {
    if (index > 0) setIndex((i) => i - 1)
  }

  const goNext = () => {
    if (index < history.length - 1) {
      setIndex((i) => i + 1)
      return
    }
    void rollNext()
  }

  const revealCurrent = () => {
    if (index < 0) return
    setHistory((prev) => prev.map((entry, i) => (i === index ? { ...entry, revealed: true } : entry)))
  }

  const exitRoulette = () => {
    void navigate({
      to: "/",
      search: {
        ...sidebarCleared,
        show: `src.${sourceId}`,
        sq: remote.text || undefined,
        stags: remote.tags.length ? remote.tags : undefined,
        sxtags: remote.excludeTags.length ? remote.excludeTags : undefined,
        sf: Object.keys(remote.filters).length ? remote.filters : undefined
      }
    })
  }

  const ratingValue = caps?.ratings ? query?.filters[caps.ratings.filterId] : undefined
  const ratingFilter = caps?.ratings ? caps.filters.find((f) => f.id === caps.ratings?.filterId) : undefined
  const ratingLabel =
    typeof ratingValue === "string"
      ? (RATING_LABELS[ratingValue] ??
        (ratingFilter?.kind === "choice"
          ? ratingFilter.options.find((o) => o.value === ratingValue)?.label
          : undefined) ??
        ratingValue)
      : null

  const rolling = status.kind === "rolling"

  const topBar = (
    <div data-roulette-bar className="@container flex shrink-0 flex-col border-b border-border bg-surface/80">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm sm:px-4">
        <span className="flex items-center gap-1.5 font-medium text-text">
          <Icon name="dice" className="text-accent" />
          <span>Blind roulette</span>
          {info && <span className="hidden text-xs font-normal text-muted sm:inline">· {info.name}</span>}
        </span>

        {ratingLabel && <Badge tone="neutral">{ratingLabel}</Badge>}

        <div className="flex items-center gap-1">
          <IconButton
            label="Previous character"
            hint={
              index > 0 ? "Return to the previous rolled character." : "No earlier character in this roulette session."
            }
            icon="back"
            disabled={index <= 0 || rolling}
            onClick={goPrevious}
          />
          <Button
            variant="primary"
            className="h-8 gap-1.5 px-3"
            disabled={rolling || !query}
            hint="Roll another random character matching your filters."
            onClick={goNext}
          >
            <Icon name="dice" />
            {rolling ? "Rolling…" : "Next"}
          </Button>
        </div>

        {current &&
          (current.revealed ? (
            <Badge tone="accent">Revealed</Badge>
          ) : (
            <Button
              variant="secondary"
              className="h-8 px-2.5"
              hint="Show this character’s name, portrait, and definitions right now."
              onClick={revealCurrent}
            >
              Reveal
            </Button>
          ))}

        <div className="ms-auto flex items-center gap-1">
          {caps && (
            <>
              <Button
                variant="ghost"
                aria-expanded={filtersExpanded}
                aria-controls={filtersId}
                hint="Narrow which characters roulette rolls from."
                className={`hidden h-8 gap-1.5 px-2.5 @xl:inline-flex ${filtersExpanded ? pressedButtonClass : ""}`}
                onClick={() => setFiltersExpanded((open) => !open)}
              >
                <Icon name="sliders" />
                Filters
                {activeFilterCount > 0 && <Badge tone="accent">{activeFilterCount}</Badge>}
              </Button>
              <Button
                variant="ghost"
                aria-expanded={filtersSheetOpen}
                aria-controls={filtersId}
                hint="Narrow which characters roulette rolls from."
                className={`inline-flex h-8 gap-1.5 px-2.5 @xl:hidden ${filtersSheetOpen ? pressedButtonClass : ""}`}
                onClick={() => setFiltersSheetOpen(true)}
              >
                <Icon name="sliders" />
                Filters
                {activeFilterCount > 0 && <Badge tone="accent">{activeFilterCount}</Badge>}
              </Button>
            </>
          )}

          <Popover
            open={optionsOpen}
            onOpenChange={setOptionsOpen}
            side="bottom"
            align="end"
            fit
            title="Roulette options"
            triggerLabel="Roulette options"
            trigger={<Icon name="more" />}
            triggerClassName="inline-flex size-8 items-center justify-center rounded-md text-muted hover:bg-surface-raised hover:text-text outline-none focus-visible:ring-2 focus-visible:ring-focus"
            hint="Configure blind mode and filtering defaults."
          >
            <div className="flex w-72 flex-col gap-3">
              <Checkbox
                checked={prefs.hideIdentity}
                onCheckedChange={(hideIdentity) => updatePrefs({ hideIdentity })}
                description="Blurs the portrait with a “?” and hides the character’s name until you click Reveal."
              >
                Hide name &amp; portrait
              </Checkbox>
              <Checkbox
                checked={prefs.skipHeld}
                onCheckedChange={(skipHeld) => updatePrefs({ skipHeld })}
                description="Skip characters already in your library."
              >
                Skip cards I already have
              </Checkbox>
              <Checkbox
                checked={prefs.skipNoGreeting}
                onCheckedChange={(skipNoGreeting) => updatePrefs({ skipNoGreeting })}
                description="Skip characters without an opening greeting."
              >
                Skip cards with no greeting
              </Checkbox>
              {passed.length > 0 && (
                <div className="border-t border-border pt-2">
                  <Button
                    variant="ghost"
                    className="w-full justify-start"
                    hint="Allow previously rolled characters from this session to appear again."
                    onClick={() => {
                      clearPassed()
                      setOptionsOpen(false)
                    }}
                  >
                    Reset seen list ({passed.length})
                  </Button>
                </div>
              )}
            </div>
          </Popover>

          <IconButton
            label="Exit roulette"
            hint={info ? `Return to browsing ${info.name}.` : "Return to Characters."}
            icon="close"
            onClick={exitRoulette}
          />
        </div>
      </div>

      {/* Keep SourceFiltersPanel mounted so FiltersSheet works on narrow viewports, while only
          showing the inline filter bar on wide viewports when expanded. */}
      {caps && (
        <div
          className={
            filtersExpanded ? "flex flex-col gap-2 border-t border-border bg-canvas/50 px-3 py-2.5 sm:px-4" : "hidden"
          }
        >
          {caps.text && (
            <Input
              type="search"
              aria-label={`Search ${info?.name ?? "source"}`}
              placeholder={`Optional search words on ${info?.name ?? "source"}…`}
              value={remote.text}
              onChange={(event) => changeRemote({ text: event.currentTarget.value })}
              className="max-w-sm"
            />
          )}
          <SourceFiltersPanel browse={browse} id={filtersId} searchOptions={false} />
          <SourceChips browse={browse} />
        </div>
      )}
    </div>
  )

  if (sources === null || (info !== null && caps === undefined && !capsProblem) || (setup === null && !setupError)) {
    return (
      <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
        {topBar}
        <div className="chat-column pt-8">
          <Loading label="Preparing blind roulette…" />
        </div>
      </div>
    )
  }

  if (info === null) {
    return (
      <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
        {topBar}
        <div className="chat-column pt-8">
          <EmptyState title="Card source unavailable">
            <p className="text-sm text-muted">This card source is turned off or not configured in Settings.</p>
            <div className="mt-3">
              <Button variant="primary" onClick={() => void navigate({ to: "/" })}>
                Back to Characters
              </Button>
            </div>
          </EmptyState>
        </div>
      </div>
    )
  }

  const pageProblem = capsProblem ?? setupError ?? (status.kind === "failed" ? status.problem : null)
  if (pageProblem) {
    return (
      <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
        {topBar}
        <div className="chat-column pt-6">
          <Alert tone="danger" title="Couldn’t roll a character">
            <p>{problemText(info.name, pageProblem)}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={() => {
                  if (capsProblem) retryCaps()
                  else if (setupError) setSetupAttempt((n) => n + 1)
                  else void rollNext()
                }}
              >
                Try again
              </Button>
              <Button onClick={exitRoulette}>Back to {info.name}</Button>
            </div>
          </Alert>
        </div>
      </div>
    )
  }

  if (status.kind === "empty" && !current) {
    return (
      <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
        {topBar}
        <div className="chat-column pt-8">
          <EmptyState title="No matching characters">
            <p className="text-sm text-muted">
              {passed.length > 0
                ? "You’ve seen every matching character in this session, or your filters are too narrow."
                : "No downloadable characters with greetings matched your current filters."}
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {passed.length > 0 && (
                <Button
                  variant="primary"
                  onClick={() => {
                    clearPassed()
                    void rollNext({ resetHistory: true })
                  }}
                >
                  Reset seen list ({passed.length})
                </Button>
              )}
              {activeFilterCount > 0 && <Button onClick={() => clearFilters(browse)}>Clear filters</Button>}
              <Button variant="ghost" onClick={exitRoulette}>
                Back to {info.name}
              </Button>
            </div>
          </EmptyState>
        </div>
      </div>
    )
  }

  if (staleQuery || !current || !setup) {
    return (
      <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
        {topBar}
        <div className="chat-column pt-8">
          <Loading label="Rolling a mystery character…" />
        </div>
      </div>
    )
  }

  const blind: BlindViewState | null = current.revealed
    ? null
    : {
        entityId: current.card.card.entityId,
        hideIdentity: prefs.hideIdentity,
        saved: false,
        requestReveal: revealCurrent
      }
  const startBlind: BlindStartInput | undefined = current.revealed ? undefined : { hideIdentity: prefs.hideIdentity }

  return (
    <div data-fill className="flex min-h-0 min-w-0 flex-1 flex-col">
      {status.kind === "empty" && (
        <div className="border-b border-border bg-warning/5 px-4 py-2 text-xs text-warning">
          No more unseen characters matched these filters.{" "}
          {passed.length > 0 && (
            <Tooltip label="Allow characters you already rolled in this session to appear again.">
              <button
                type="button"
                className="font-medium underline"
                onClick={() => {
                  clearPassed()
                  void rollNext()
                }}
              >
                Reset seen list ({passed.length})
              </button>
            </Tooltip>
          )}
        </div>
      )}
      <PendingFor
        key={current.remoteId}
        card={current.card}
        cards={setup.cards}
        defaultPersona={setup.defaultPersona}
        topBar={topBar}
        blind={blind}
        startBlind={startBlind}
        pageTitle={current.revealed ? undefined : "Blind roulette"}
      />
    </div>
  )
}
