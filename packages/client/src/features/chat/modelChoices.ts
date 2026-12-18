// The user's models as picker items, "connection · model", for the places that choose one.
import {
  isImageGenModel,
  isImageOnlyModel,
  resolveModel,
  type Connection,
  type Model,
  type Price,
  type ProviderKindInfo
} from "@dreamspan/shared/providers.ts"
import { supportedEfforts, type ReasoningEffort } from "@dreamspan/shared/modelSettings.ts"
import { Cause, Effect, Exit } from "effect"
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { type ActionResult, useAction } from "../../actions.tsx"
import { useSession } from "../../session.ts"
import { describeCause } from "../../errors.ts"
import type { AppClient } from "../../rpc.ts"

export interface ModelChoice {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly connectionId?: string
  readonly connectionName?: string
  readonly modelKey?: string
  readonly name?: string
  readonly hidden?: boolean
  /** Its context window in tokens; `assumed` when nothing reports it (ASSUMED_CONTEXT). */
  readonly window?: { readonly tokens: number; readonly assumed: boolean }
  /** The reasoning levels it takes (`supportedEfforts`); empty where it doesn't reason. */
  readonly efforts?: ReadonlyArray<ReasoningEffort>
  /** Known price per 1M tokens for this model on this connection, when available. */
  readonly price?: Price | null
  /** Vendor list price per 1M tokens when discounted (e.g. UnoRouter), for showing % off. */
  readonly originalPrice?: Price | null
}

export const modelValue = (connection: string, model: string) => `${connection} ${model}`
export const parseModelValue = (value: string) => {
  const [connection, model] = value.split(" ") as [Connection["id"], Model["id"]]
  return { connection, model }
}

/** A connection whose models couldn't be read: the others' are still listed. */
interface ModelListFailure {
  readonly connection: string
  readonly message: string
}

interface ModelChoiceList {
  readonly choices: ReadonlyArray<ModelChoice>
  /** Read, whether or not every connection answered. */
  readonly loaded: boolean
  /** The connections that were read, so an empty list can say whether there are any. */
  readonly connections: number
  /** Connections whose models couldn't be read. */
  readonly failed: ReadonlyArray<ModelListFailure>
  /** Why the connections themselves couldn't be listed: nothing is, then. */
  readonly error: string | null
  /** Reads them all again. */
  readonly retry: () => void
}

/** One connection's read waits this long at most: a busy server mustn't keep a picker loading for good. */
const READ_TIMEOUT = "20 seconds"

const failureMessage = (cause: Cause.Cause<unknown>) =>
  Cause.isTimeoutError(Cause.squash(cause)) ? `It didn't answer within ${READ_TIMEOUT}.` : describeCause(cause).message

/**
 * Loaded once `enabled` turns true. Hidden models are left out, except `current` (a `modelValue`),
 * which is still in use and named as hidden.
 */
export function useModelChoices(
  enabled: boolean,
  current: string | ReadonlyArray<string> | null = null
): ReadonlyArray<ModelChoice> {
  return useModelChoiceList(enabled, current).choices
}

type StoredChoice = ModelChoice & { readonly hidden: boolean; readonly missing: boolean }

interface Read {
  readonly models: ReadonlyArray<StoredChoice>
  readonly connections: number
  readonly failed: ReadonlyArray<ModelListFailure>
  readonly error: string | null
}

const toStoredChoice = (connection: Connection, model: Model, includeChatMeta: boolean): StoredChoice => {
  const resolved = resolveModel(
    model.key,
    model.upstream,
    model.overrides,
    connection.compat,
    connection.providerSettings,
    connection
  )
  const feedPrice =
    connection.providerSettings?.priceEndpoint === true && model.upstream.priceFeed?.available !== false
      ? (model.upstream.priceFeed?.price ?? null)
      : null
  return {
    value: modelValue(connection.id, model.id),
    label: `${connection.name} · ${model.key}`,
    connectionId: connection.id,
    connectionName: connection.name,
    modelKey: model.key,
    name: resolved.name.value,
    ...(includeChatMeta
      ? {
          window: { tokens: resolved.context.value, assumed: resolved.context.source === "unknown" },
          efforts: supportedEfforts(resolved)
        }
      : {}),
    price: feedPrice ?? resolved.price ?? null,
    originalPrice: model.upstream.originalPrice ?? null,
    hidden: model.hidden,
    missing: typeof model.missingSince === "number"
  }
}

const fetchChoiceList = (
  client: AppClient["Service"],
  spec: {
    readonly filterConnection: (connection: Connection, kinds: ReadonlyArray<ProviderKindInfo>) => boolean
    readonly filterModel: (model: Model, connection: Connection, kinds: ReadonlyArray<ProviderKindInfo>) => boolean
    readonly includeChatMeta: boolean
  }
) =>
  Effect.gen(function* () {
    const kinds = yield* client("ListProviderKinds", undefined)
    const connections: ReadonlyArray<Connection> = (yield* client("ListConnections", undefined)).filter(
      (connection) => !connection.disabled && spec.filterConnection(connection, kinds)
    )
    const lists = yield* Effect.forEach(
      connections,
      (connection) =>
        Effect.exit(
          client("ListModels", { connectionId: connection.id, includeHidden: true }).pipe(Effect.timeout(READ_TIMEOUT))
        ).pipe(Effect.map((exit) => ({ connection, exit }))),
      { concurrency: 4 }
    )
    return {
      connections: connections.length,
      models: lists.flatMap(({ connection, exit }) =>
        Exit.isSuccess(exit)
          ? exit.value
              .filter((model: Model) => spec.filterModel(model, connection, kinds))
              .map((model: Model) => toStoredChoice(connection, model, spec.includeChatMeta))
          : []
      ),
      failed: lists.flatMap(({ connection, exit }) =>
        Exit.isFailure(exit) ? [{ connection: connection.name, message: failureMessage(exit.cause) }] : []
      ),
      error: null
    } satisfies Read
  })

/**
 * Every connection's models, each connection read on its own (four at a time, each for
 * `READ_TIMEOUT` at most): one that fails leaves the others' listed and is named in `failed`.
 */
export const readModelChoices = (client: AppClient["Service"]) =>
  fetchChoiceList(client, {
    // Connections that answer decision questions or only generate images write no text replies: not offered.
    filterConnection: (connection, kinds) => !kinds.some((k) => k.id === connection.kind && (k.decisions || k.imageOnly)),
    filterModel: (model) => !isImageOnlyModel(model),
    includeChatMeta: true
  })

/**
 * Every image-capable model across active connections (dedicated image providers like NovelAI / fal.ai,
 * plus image-capable models exposed by connected LLM providers unless `imageModelsDisabled` is set).
 */
const readImageModelChoices = (client: AppClient["Service"]) =>
  fetchChoiceList(client, {
    filterConnection: (connection, kinds) =>
      kinds.some((k) => k.id === connection.kind && (k.imageOnly || k.imageCapable)) &&
      connection.providerSettings?.imageModelsDisabled !== true,
    filterModel: (model, connection, kinds) =>
      kinds.some((k) => k.id === connection.kind && k.imageOnly) || isImageGenModel(model),
    includeChatMeta: false
  })

/** Counts the times lists were fetched from providers again (Refresh): every mounted list reads once more, in place. */
let listVersion = 0
const listWatchers = new Set<() => void>()
const subscribeToLists = (watch: () => void) => {
  listWatchers.add(watch)
  return () => void listWatchers.delete(watch)
}
const readVersion = () => listVersion

/**
 * Shared single-flight cache and React hook factory for model choice lists.
 * Keeps the last read per user so mounted pickers show it immediately while refreshing once in flight.
 */
function createChoiceStore(readFn: (client: AppClient["Service"]) => Effect.Effect<Read, unknown>) {
  const lastReads = new Map<string, Read>()
  let reading: { readonly userId: string; readonly version: number; readonly done: Promise<ActionResult<Read>> } | null =
    null

  function useChoiceList(enabled: boolean, current: string | ReadonlyArray<string> | null = null): ModelChoiceList {
    const action = useAction()
    const userId = useSession().user.id
    const [ownRead, setRead] = useState<Read | null>(null)
    // Until this one's read lands, the last read, if there is one.
    const read = ownRead ?? (enabled ? (lastReads.get(userId) ?? null) : null)
    const currentKey = typeof current === "string" ? current : (current ?? []).join("\n")
    const currentValues = useMemo(() => (currentKey ? currentKey.split("\n") : []), [currentKey])
    const missing =
      read === null
        ? null
        : (currentValues.find((value) => !read.models.some((model) => model.value === value)) ?? null)
    // A model missing from the list is looked for once more, not on every render.
    const [lookedFor, setLookedFor] = useState<string | null>(null)
    if (missing && lookedFor !== missing) setLookedFor(missing)
    const [attempt, setAttempt] = useState(0)
    const version = useSyncExternalStore(subscribeToLists, readVersion)
    useEffect(() => {
      if (!enabled) return
      let live = true
      const readLatest = async () => {
        if (reading?.userId === userId && reading.version < version) await reading.done
        if (!live || version !== listVersion) return
        if (reading === null || reading.userId !== userId) {
          const done = action.run((client) => readFn(client))
          reading = { userId, version, done }
          void done.then((result) => {
            if (reading?.done === done) reading = null
            if (result.ok && version === listVersion) lastReads.set(userId, result.value)
          })
        }
        const result = await reading.done
        if (live && version === listVersion)
          setRead(result.ok ? result.value : { models: [], connections: 0, failed: [], error: result.error.message })
      }
      void readLatest()
      return () => {
        live = false
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps -- once when enabled, once per missing model, and per retry
    }, [enabled, lookedFor, attempt, version])
    const choices = useMemo(
      () =>
        (read?.models ?? []).flatMap(({ hidden, missing, ...choice }) =>
          !hidden && !missing
            ? [choice]
            : currentValues.includes(choice.value)
              ? [
                  {
                    ...choice,
                    hidden: true,
                    label: `${choice.label} (${hidden ? "hidden" : "no longer listed"})`,
                    name: `${choice.name} (${hidden ? "hidden" : "no longer listed"})`
                  }
                ]
              : []
        ),
      [read, currentValues]
    )
    return {
      loaded: read !== null,
      connections: read?.connections ?? 0,
      failed: read?.failed ?? [],
      error: read?.error ?? null,
      retry: () => {
        setRead(null)
        setAttempt((n) => n + 1)
      },
      choices
    }
  }

  return {
    clear: () => lastReads.clear(),
    useChoiceList
  }
}

const chatChoiceStore = createChoiceStore(readModelChoices)
const imageChoiceStore = createChoiceStore(readImageModelChoices)

export const modelListsChanged = () => {
  chatChoiceStore.clear()
  imageChoiceStore.clear()
  listVersion++
  for (const watcher of [...listWatchers]) watcher()
}

export const useModelChoiceList = chatChoiceStore.useChoiceList
export const useImageModelChoiceList = imageChoiceStore.useChoiceList
