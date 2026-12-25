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
  unoRouterBuiltInRule,
  unoRouterBuiltInStatus,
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

const pushConflictWarnings = (
  out: Array<string>,
  conflicts: ReadonlyArray<{ readonly list: "only" | "order"; readonly label: string }>,
  forModel: boolean
) => {
  for (const c of conflicts) {
    out.push(
      c.list === "only"
        ? forModel
          ? `Conflicts with your allowlist: "${c.label}" is pinned for this model.`
          : `Conflicts with your allowlist: "${c.label}" is pinned.`
        : `Conflicts with your preferred order: "${c.label}".`
    )
  }
}

export const inspectRouterBlockState = (input: {
  readonly router: MultiProviderRouter
  readonly connection: Connection
  readonly model: Model | null
  readonly modelKey: string
  readonly route: string
}): RouterBlockState => {
  const { router, connection, model, modelKey, route } = input
  const rawRoute = route.trim()
  const modelWarnings: Array<string> = []
  const connectionWarnings: Array<string> = []

  let modelEntry: string
  let connectionEntry: string
  let displayName: string
  let connIgnore: ReadonlyArray<string>
  let modIgnore: ReadonlyArray<string>
  let modelReplacesIgnore: boolean

  const verb = router === "inferhub" ? "exclude" : "block"
  const verbing = router === "inferhub" ? "excluding" : "blocking"

  if (router === "unorouter") {
    modelEntry = rawRoute
    connectionEntry = unoRouterSupplierKey(modelEntry, modelKey) ?? modelEntry
    displayName = shortUnoRouterGroup(modelEntry, modelKey) || modelEntry
    const connUno = connection.providerSettings.unorouter
    const modUno = model?.overrides.settings?.unorouter
    connIgnore = connUno?.ignore ?? []
    modIgnore = modUno?.ignore ?? []
    modelReplacesIgnore = (modUno?.ignoreMode ?? "extend") === "replace"

    if (model) {
      const simModel = mergeUnoRouterRouting(connUno, {
        ...modUno,
        ignore: applyIgnoreMutation(modIgnore, modelEntry, "block").next
      })
      pushConflictWarnings(
        modelWarnings,
        simModel.conflicts.map((c) => ({ list: c.list, label: c.entry })),
        true
      )
    }
    const simConn = mergeUnoRouterRouting(
      { ...connUno, ignore: applyIgnoreMutation(connIgnore, connectionEntry, "block").next },
      modUno
    )
    pushConflictWarnings(
      connectionWarnings,
      simConn.conflicts.map((c) => ({ list: c.list, label: c.entry })),
      false
    )
  } else if (router === "inferhub") {
    const prefix = inferHubUpstreamPrefix(rawRoute) ?? rawRoute.toLowerCase()
    modelEntry = prefix
    connectionEntry = prefix
    displayName = prefix
    const connIh = connection.providerSettings.inferhub
    const modIh = model?.overrides.settings?.inferhub
    connIgnore = connIh?.ignore ?? []
    modIgnore = modIh?.ignore ?? []
    modelReplacesIgnore = (modIh?.ignoreMode ?? "extend") === "replace"

    if (model && inferHubUpstreamPrefix(modelKey) === prefix) {
      modelWarnings.push(
        `${modelKey} is pinned directly to upstream "${prefix}"; excluding it will cause requests to return 404 model_not_found.`
      )
    }
  } else {
    const endpoints = model?.upstream.endpoints?.list
    const resolved = resolveOpenRouterRoute(rawRoute, endpoints)
    modelEntry = resolved.slug
    connectionEntry = baseProviderSlug(resolved.slug)
    displayName = resolved.displayName
    const connRouting = connection.providerSettings.routing
    const modRouting = (model?.overrides.settings?.routing ?? {}) as Readonly<Record<string, unknown>>
    connIgnore = connRouting?.ignore ?? []
    modIgnore = Array.isArray(modRouting.ignore)
      ? modRouting.ignore.filter((v): v is string => typeof v === "string")
      : []
    modelReplacesIgnore = modRouting.ignoreMode === "replace"

    if (model) {
      const simModel = mergeOpenRouterRouting(connRouting, {
        ...modRouting,
        ignore: applyIgnoreMutation(modIgnore, modelEntry, "block").next
      })
      pushConflictWarnings(
        modelWarnings,
        simModel.conflicts.map((c) => ({ list: c.list, label: c.slug })),
        true
      )
      if (endpoints && endpoints.length > 0 && evaluateEndpoints(endpoints, simModel).eligibleCount === 0) {
        modelWarnings.push(
          `Blocking ${displayName} leaves no eligible providers for ${modelKey} under your current routing rules.`
        )
      }
    }
    const simConn = mergeOpenRouterRouting(
      { ...connRouting, ignore: applyIgnoreMutation(connIgnore, connectionEntry, "block").next },
      modRouting
    )
    pushConflictWarnings(
      connectionWarnings,
      simConn.conflicts.map((c) => ({ list: c.list, label: c.slug })),
      false
    )
    if (
      endpoints &&
      endpoints.length > 0 &&
      !modelReplacesIgnore &&
      evaluateEndpoints(endpoints, simConn).eligibleCount === 0
    ) {
      connectionWarnings.push(
        `Blocking ${displayName} leaves no eligible providers for ${modelKey} under your current routing rules.`
      )
    }
  }

  if (!model) {
    modelWarnings.unshift(
      `${modelKey} is no longer in ${connection.name}’s model list, so you can only ${verb} across the whole connection.`
    )
  }
  if (modelReplacesIgnore) {
    connectionWarnings.unshift(
      `${modelKey} uses Replace blocklist mode, so ${verbing} on ${connection.name} won’t exclude it for this model.`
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
    builtInStatus:
      router === "unorouter"
        ? unoRouterBuiltInStatus(
            unoRouterBuiltInRule(modelKey, rawRoute),
            mergeUnoRouterRouting(connection.providerSettings.unorouter, model?.overrides.settings?.unorouter).effective
          )
        : null,
    blockedOnModel: hasIgnoreEntry(modIgnore, modelEntry),
    blockedOnConnection: hasIgnoreEntry(connIgnore, connectionEntry),
    modelReplacesIgnore,
    modelWarnings: dedupeMessages(modelWarnings),
    connectionWarnings: dedupeMessages(connectionWarnings)
  }
}
