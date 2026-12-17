// Pure router blocklist inspection and mutation helpers for UnoRouter, OpenRouter, and InferHub.
import type { RouterBlockState } from "@dreamspan/shared/discountRouterApi.ts"
import { inferHubUpstreamPrefix, isInferHubTarget } from "@dreamspan/shared/inferhubRouting.ts"
import {
  baseProviderSlug,
  evaluateEndpoints,
  isOpenRouterTarget,
  mergeOpenRouterRouting,
  normalizeStOpenRouterProvider
} from "@dreamspan/shared/openrouterRouting.ts"
import type { Connection, Model, ModelEndpoint } from "@dreamspan/shared/providers.ts"
import {
  isUnoRouterTarget,
  mergeUnoRouterRouting,
  shortUnoRouterGroup,
  unoRouterSupplierKey
} from "@dreamspan/shared/unorouterRouting.ts"

export type MultiProviderRouter = "unorouter" | "openrouter" | "inferhub"

export const routerOfConnection = (
  connection: Pick<Connection, "provider" | "kind" | "baseUrl">
): MultiProviderRouter | null =>
  isUnoRouterTarget(connection)
    ? "unorouter"
    : isInferHubTarget(connection)
      ? "inferhub"
      : isOpenRouterTarget(connection)
        ? "openrouter"
        : null

const normalizeKey = (value: string) => value.trim().toLowerCase()

const hasIgnoreEntry = (list: ReadonlyArray<string>, entry: string): boolean => {
  const needle = normalizeKey(entry)
  return needle !== "" && list.some((item) => normalizeKey(item) === needle)
}

export const applyIgnoreMutation = (
  current: ReadonlyArray<string> | undefined,
  entry: string,
  action: "block" | "unblock"
): { readonly next: Array<string>; readonly changed: boolean } => {
  const trimmed = entry.trim()
  const needle = trimmed.toLowerCase()
  const list = (current ?? []).filter((item) => item.trim() !== "")
  if (action === "block") {
    if (!trimmed || list.some((item) => item.trim().toLowerCase() === needle)) {
      return { next: [...list], changed: false }
    }
    return { next: [...list, trimmed], changed: true }
  }
  const filtered = list.filter((item) => item.trim().toLowerCase() !== needle)
  return { next: filtered, changed: filtered.length !== list.length }
}

export const resolveOpenRouterRoute = (
  route: string,
  endpoints: ReadonlyArray<ModelEndpoint> | undefined
): { readonly slug: string; readonly displayName: string } => {
  const trimmed = route.trim()
  const lower = trimmed.toLowerCase()
  const match = endpoints?.find((ep) => ep.tag.toLowerCase() === lower || ep.name.toLowerCase() === lower)
  if (match) {
    const slug = trimmed.includes("/") ? match.tag.toLowerCase() : baseProviderSlug(match.tag)
    return { slug, displayName: match.name || trimmed }
  }
  const slug = normalizeStOpenRouterProvider(trimmed)
  return { slug: slug || trimmed, displayName: trimmed }
}

const dedupeMessages = (messages: ReadonlyArray<string>): Array<string> => [...new Set(messages)]

export const inspectRouterBlockState = (input: {
  readonly router: MultiProviderRouter
  readonly connection: Connection
  readonly model: Model | null
  readonly modelKey: string
  readonly route: string
}): RouterBlockState => {
  const { router, connection, model, modelKey, route } = input
  const rawRoute = route.trim()
  if (router === "unorouter") {
    const modelEntry = rawRoute
    const supplier = unoRouterSupplierKey(modelEntry, modelKey)
    const connectionEntry = supplier ?? modelEntry
    const displayName = shortUnoRouterGroup(modelEntry, modelKey) || modelEntry
    const connUno = connection.providerSettings.unorouter
    const modUno = model?.overrides.settings?.unorouter
    const connIgnore = connUno?.ignore ?? []
    const modIgnore = modUno?.ignore ?? []
    const modelReplacesIgnore = (modUno?.ignoreMode ?? "extend") === "replace"
    const blockedOnModel = hasIgnoreEntry(modIgnore, modelEntry)
    const blockedOnConnection = hasIgnoreEntry(connIgnore, connectionEntry)

    const modelWarnings: Array<string> = []
    const connectionWarnings: Array<string> = []

    if (!model) {
      modelWarnings.push(
        `${modelKey} is no longer in ${connection.name}’s model list, so you can only block across the whole connection.`
      )
    } else {
      const simModel = mergeUnoRouterRouting(connUno, {
        ...modUno,
        ignore: applyIgnoreMutation(modIgnore, modelEntry, "block").next
      })
      for (const c of simModel.conflicts) {
        modelWarnings.push(
          c.list === "only"
            ? `Conflicts with your allowlist: "${c.entry}" is pinned for this model.`
            : `Conflicts with your preferred order: "${c.entry}".`
        )
      }
    }

    if (modelReplacesIgnore) {
      connectionWarnings.push(
        `${modelKey} uses Replace blocklist mode, so blocking on ${connection.name} won’t exclude it for this model.`
      )
    }
    const simConn = mergeUnoRouterRouting(
      { ...connUno, ignore: applyIgnoreMutation(connIgnore, connectionEntry, "block").next },
      modUno
    )
    for (const c of simConn.conflicts) {
      connectionWarnings.push(
        c.list === "only"
          ? `Conflicts with your allowlist: "${c.entry}" is pinned.`
          : `Conflicts with your preferred order: "${c.entry}".`
      )
    }

    return {
      router,
      connectionId: connection.id,
      connectionName: connection.name,
      modelId: model?.id ?? null,
      modelKey,
      route: rawRoute,
      displayName,
      modelEntry,
      connectionEntry,
      hasModel: model !== null,
      blockedOnModel,
      blockedOnConnection,
      modelReplacesIgnore,
      modelWarnings: dedupeMessages(modelWarnings),
      connectionWarnings: dedupeMessages(connectionWarnings)
    }
  }

  if (router === "inferhub") {
    const prefix = inferHubUpstreamPrefix(rawRoute) ?? rawRoute.toLowerCase()
    const modelEntry = prefix
    const connectionEntry = prefix
    const displayName = prefix
    const connIh = connection.providerSettings.inferhub
    const modIh = model?.overrides.settings?.inferhub
    const connIgnore = connIh?.ignore ?? []
    const modIgnore = modIh?.ignore ?? []
    const modelReplacesIgnore = (modIh?.ignoreMode ?? "extend") === "replace"
    const blockedOnModel = hasIgnoreEntry(modIgnore, modelEntry)
    const blockedOnConnection = hasIgnoreEntry(connIgnore, connectionEntry)

    const modelWarnings: Array<string> = []
    const connectionWarnings: Array<string> = []

    if (!model) {
      modelWarnings.push(
        `${modelKey} is no longer in ${connection.name}’s model list, so you can only exclude across the whole connection.`
      )
    } else if (inferHubUpstreamPrefix(modelKey) === prefix) {
      modelWarnings.push(
        `${modelKey} is pinned directly to upstream "${prefix}"; excluding it will cause requests to return 404 model_not_found.`
      )
    }
    if (modelReplacesIgnore) {
      connectionWarnings.push(
        `${modelKey} uses Replace blocklist mode, so excluding on ${connection.name} won’t exclude it for this model.`
      )
    }

    return {
      router,
      connectionId: connection.id,
      connectionName: connection.name,
      modelId: model?.id ?? null,
      modelKey,
      route: rawRoute,
      displayName,
      modelEntry,
      connectionEntry,
      hasModel: model !== null,
      blockedOnModel,
      blockedOnConnection,
      modelReplacesIgnore,
      modelWarnings: dedupeMessages(modelWarnings),
      connectionWarnings: dedupeMessages(connectionWarnings)
    }
  }

  // OpenRouter
  const endpoints = model?.upstream.endpoints?.list
  const { slug, displayName } = resolveOpenRouterRoute(rawRoute, endpoints)
  const modelEntry = slug
  const connectionEntry = baseProviderSlug(slug)
  const connRouting = connection.providerSettings.routing
  const modRouting = (model?.overrides.settings?.routing ?? {}) as Readonly<Record<string, unknown>>
  const connIgnore = connRouting?.ignore ?? []
  const modIgnore = Array.isArray(modRouting.ignore)
    ? modRouting.ignore.filter((v): v is string => typeof v === "string")
    : []
  const modelReplacesIgnore = modRouting.ignoreMode === "replace"
  const blockedOnModel = hasIgnoreEntry(modIgnore, modelEntry)
  const blockedOnConnection = hasIgnoreEntry(connIgnore, connectionEntry)

  const modelWarnings: Array<string> = []
  const connectionWarnings: Array<string> = []

  if (!model) {
    modelWarnings.push(
      `${modelKey} is no longer in ${connection.name}’s model list, so you can only block across the whole connection.`
    )
  } else {
    const simModel = mergeOpenRouterRouting(connRouting, {
      ...modRouting,
      ignore: applyIgnoreMutation(modIgnore, modelEntry, "block").next
    })
    for (const c of simModel.conflicts) {
      modelWarnings.push(
        c.list === "only"
          ? `Conflicts with your allowlist: "${c.slug}" is pinned for this model.`
          : `Conflicts with your preferred order: "${c.slug}".`
      )
    }
    if (endpoints && endpoints.length > 0) {
      const evaluation = evaluateEndpoints(endpoints, simModel)
      if (evaluation.eligibleCount === 0) {
        modelWarnings.push(
          `Blocking ${displayName} leaves no eligible providers for ${modelKey} under your current routing rules.`
        )
      }
    }
  }

  if (modelReplacesIgnore) {
    connectionWarnings.push(
      `${modelKey} uses Replace blocklist mode, so blocking on ${connection.name} won’t exclude it for this model.`
    )
  }
  const simConn = mergeOpenRouterRouting(
    { ...connRouting, ignore: applyIgnoreMutation(connIgnore, connectionEntry, "block").next },
    modRouting
  )
  for (const c of simConn.conflicts) {
    connectionWarnings.push(
      c.list === "only"
        ? `Conflicts with your allowlist: "${c.slug}" is pinned.`
        : `Conflicts with your preferred order: "${c.slug}".`
    )
  }
  if (endpoints && endpoints.length > 0 && !modelReplacesIgnore) {
    const evaluation = evaluateEndpoints(endpoints, simConn)
    if (evaluation.eligibleCount === 0) {
      connectionWarnings.push(
        `Blocking ${displayName} leaves no eligible providers for ${modelKey} under your current routing rules.`
      )
    }
  }

  return {
    router,
    connectionId: connection.id,
    connectionName: connection.name,
    modelId: model?.id ?? null,
    modelKey,
    route: rawRoute,
    displayName,
    modelEntry,
    connectionEntry,
    hasModel: model !== null,
    blockedOnModel,
    blockedOnConnection,
    modelReplacesIgnore,
    modelWarnings: dedupeMessages(modelWarnings),
    connectionWarnings: dedupeMessages(connectionWarnings)
  }
}
