// The user's models as picker items, "connection · model", for the places that choose one.
import {
  isImageGenModel,
  isImageOnlyModel,
  resolveModel,
  type Connection,
  type Model,
  type Price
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

export interface ModelChoiceList {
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

interface Read {
  readonly models: ReadonlyArray<ModelChoice & { readonly hidden: boolean; readonly missing: boolean }>
  readonly connections: number
  readonly failed: ReadonlyArray<ModelListFailure>
  readonly error: string | null
}

/**
 * Every connection's models, each connection read on its own (four at a time, each for
 * `READ_TIMEOUT` at most): one that fails leaves the others' listed and is named in `failed`.
 */
export const readModelChoices = (client: AppClient["Service"]) =>
  Effect.gen(function* () {
    // Connections that answer decision questions or only generate images write no text replies: not offered.
    const excludedKinds = new Set(
      (yield* client("ListProviderKinds", undefined)).flatMap((kind) =>
        kind.decisions || kind.imageOnly ? [kind.id as string] : []
      )
    )
    const connections: ReadonlyArray<Connection> = (yield* client("ListConnections", undefined)).filter(
      (connection) => !connection.disabled && !excludedKinds.has(connection.kind)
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
              .filter((model: Model) => !isImageOnlyModel(model))
              .map((model: Model) => {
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
                const price = feedPrice ?? resolved.price ?? null
                return {
                  value: modelValue(connection.id, model.id),
                  label: `${connection.name} · ${model.key}`,
                  connectionId: connection.id,
                  connectionName: connection.name,
                  modelKey: model.key,
                  name: resolved.name.value,
                  window: { tokens: resolved.context.value, assumed: resolved.context.source === "unknown" },
                  efforts: supportedEfforts(resolved),
                  price,
                  originalPrice: model.upstream.originalPrice ?? null,
                  hidden: model.hidden,
                  missing: typeof model.missingSince === "number"
                }
              })
          : []
      ),
      failed: lists.flatMap(({ connection, exit }) =>
        Exit.isFailure(exit) ? [{ connection: connection.name, message: failureMessage(exit.cause) }] : []
      ),
      error: null
    } satisfies Read
  })

/**
 * Every image-capable model across active connections (dedicated image providers like NovelAI / fal.ai,
 * plus image-capable models exposed by connected LLM providers unless `imageModelsDisabled` is set).
 */
export const readImageModelChoices = (client: AppClient["Service"]) =>
  Effect.gen(function* () {
    const kinds = yield* client("ListProviderKinds", undefined)
    const imageOnlyKinds = new Set(kinds.flatMap((kind) => (kind.imageOnly ? [kind.id as string] : [])))
    const imageCapableKinds = new Set(
      kinds.flatMap((kind) => (kind.imageOnly || kind.imageCapable ? [kind.id as string] : []))
    )
    const connections: ReadonlyArray<Connection> = (yield* client("ListConnections", undefined)).filter(
      (connection) =>
        !connection.disabled &&
        imageCapableKinds.has(connection.kind) &&
        connection.providerSettings?.imageModelsDisabled !== true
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
      models: lists.flatMap(({ connection, exit }) => {
        if (!Exit.isSuccess(exit)) return []
        const isImageOnlyConn = imageOnlyKinds.has(connection.kind)
        return exit.value
          .filter((model: Model) => isImageOnlyConn || isImageGenModel(model))
          .map((model: Model) => {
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
            const price = feedPrice ?? resolved.price ?? null
            return {
              value: modelValue(connection.id, model.id),
              label: `${connection.name} · ${model.key}`,
              connectionId: connection.id,
              connectionName: connection.name,
              modelKey: model.key,
              name: resolved.name.value,
              price,
              originalPrice: model.upstream.originalPrice ?? null,
              hidden: model.hidden,
              missing: typeof model.missingSince === "number"
            }
          })
      }),
      failed: lists.flatMap(({ connection, exit }) =>
        Exit.isFailure(exit) ? [{ connection: connection.name, message: failureMessage(exit.cause) }] : []
      ),
      error: null
    } satisfies Read
  })

/**
 * The choices, and how reading them went: read once `enabled` turns true, again when
 * `current` turns out not to be among them (a model added since, in another tab, say), and
 * on `retry`. Each connection is read on its own, so one that fails (or times out) leaves
 * the others' models listed and is named in `failed`.
 */
/**
 * The last read, each user's, and the one under way: the composer's chip and the Model tab
 * mount together, and every chat opened mounts them again. Each shows the last read at once
 * and has it read again behind it, one read for all of them (night/tabperf: each mount read
 * every connection's models anew, the provider's list for each).
 */
const lastReads = new Map<string, Read>()
const lastImageReads = new Map<string, Read>()

/** Counts the times lists were fetched from providers again (Refresh): every mounted list reads once more, in place. */
let listVersion = 0
const listWatchers = new Set<() => void>()
export const modelListsChanged = () => {
  lastReads.clear()
  lastImageReads.clear()
  listVersion++
  for (const watcher of [...listWatchers]) watcher()
}
const subscribeToLists = (watch: () => void) => {
  listWatchers.add(watch)
  return () => void listWatchers.delete(watch)
}
const readVersion = () => listVersion
let reading: { readonly userId: string; readonly version: number; readonly done: Promise<ActionResult<Read>> } | null =
  null

export function useModelChoiceList(
  enabled: boolean,
  current: string | ReadonlyArray<string> | null = null
): ModelChoiceList {
  const action = useAction()
  const userId = useSession().user.id
  const [ownRead, setRead] = useState<Read | null>(null)
  // Until this one's read lands, the last read, if there is one.
  const read = ownRead ?? (enabled ? (lastReads.get(userId) ?? null) : null)
  const currentKey = typeof current === "string" ? current : (current ?? []).join("\n")
  const currentValues = useMemo(() => (currentKey ? currentKey.split("\n") : []), [currentKey])
  const missing =
    read === null ? null : (currentValues.find((value) => !read.models.some((model) => model.value === value)) ?? null)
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
        const done = action.run((client) => readModelChoices(client))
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

let readingImages: {
  readonly userId: string
  readonly version: number
  readonly done: Promise<ActionResult<Read>>
} | null = null

export function useImageModelChoiceList(
  enabled: boolean,
  current: string | ReadonlyArray<string> | null = null
): ModelChoiceList {
  const action = useAction()
  const userId = useSession().user.id
  const [ownRead, setRead] = useState<Read | null>(null)
  const read = ownRead ?? (enabled ? (lastImageReads.get(userId) ?? null) : null)
  const currentKey = typeof current === "string" ? current : (current ?? []).join("\n")
  const currentValues = useMemo(() => (currentKey ? currentKey.split("\n") : []), [currentKey])
  const missing =
    read === null ? null : (currentValues.find((value) => !read.models.some((model) => model.value === value)) ?? null)
  const [lookedFor, setLookedFor] = useState<string | null>(null)
  if (missing && lookedFor !== missing) setLookedFor(missing)
  const [attempt, setAttempt] = useState(0)
  const version = useSyncExternalStore(subscribeToLists, readVersion)
  useEffect(() => {
    if (!enabled) return
    let live = true
    const readLatest = async () => {
      if (readingImages?.userId === userId && readingImages.version < version) await readingImages.done
      if (!live || version !== listVersion) return
      if (readingImages === null || readingImages.userId !== userId) {
        const done = action.run((client) => readImageModelChoices(client))
        readingImages = { userId, version, done }
        void done.then((result) => {
          if (readingImages?.done === done) readingImages = null
          if (result.ok && version === listVersion) lastImageReads.set(userId, result.value)
        })
      }
      const result = await readingImages.done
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
