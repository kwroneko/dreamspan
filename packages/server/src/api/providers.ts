// Client RPC handlers for connections, models, network settings and usage
// (spec/PROVIDERS.md). Every handler acts as the authenticated user; storage enforces
// ownership, so another user's ids are NotFound.
import {
  type AppApi,
  ConnectionTest,
  ConnectionTestReply,
  CurrentUser,
  ModelRefresh,
  NetworkSettings
} from "@dreamspan/shared/api.ts"
import type { RecomputeTarget } from "@dreamspan/shared/costFormulas.ts"
import { Forbidden, NotFound, ServerError } from "@dreamspan/shared/errors.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { unoRouterSupplierKey } from "@dreamspan/shared/unorouterRouting.ts"
import { Effect } from "effect"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
import { Reader, Writer } from "../db/Database.ts"
import { Network } from "../net/Network.ts"
import { Providers, type ProvidersShape, type TestResult } from "../providers/Providers.ts"
import { recomputeCosts } from "../providers/recompute.ts"
import { ProviderRegistry } from "../providers/registry.ts"
import { applyIgnoreMutation, inspectRouterBlockState, routerOfConnection } from "./routerBlocks.ts"

/** Failures the client can't act on are logged here and reported without internals. */
const toServerError = (operation: string) => (error: unknown) =>
  Effect.logError(`${operation} failed`, error).pipe(
    Effect.andThen(Effect.fail(new ServerError({ message: `${operation} failed` })))
  )

type TestDraftPayload = Omit<Parameters<ProvidersShape["testDraft"]>[0], "userId" | "role">

const toConnectionTest = (result: TestResult) =>
  new ConnectionTest({ ...result, reply: result.reply && new ConnectionTestReply(result.reply) })

const admin = Effect.gen(function* () {
  const user = yield* CurrentUser
  if (user.role !== "admin") return yield* new Forbidden({ message: "only an admin can change instance settings" })
  return user
})

/** The providers a new connection starts from (providerApi.ts), the same for every user. */
export const makeProviderListHandlers = Effect.gen(function* () {
  const providers = yield* Providers
  const reader = yield* Reader
  const writer = yield* Writer
  const registry = yield* ProviderRegistry
  const recompute = (target: RecomputeTarget, apply: boolean, operation: string) =>
    Effect.flatMap(CurrentUser, (user) => recomputeCosts({ reader, writer, registry }, user.id, target, apply)).pipe(
      Effect.catch(toServerError(operation))
    )
  return {
    PreviewCostRecompute: ({ target }: { target: RecomputeTarget }) =>
      recompute(target, false, "PreviewCostRecompute").pipe(Effect.map(({ count, from, to }) => ({ count, from, to }))),
    ApplyCostRecompute: ({ target }: { target: RecomputeTarget }) =>
      recompute(target, true, "ApplyCostRecompute").pipe(Effect.map(({ changed }) => ({ changed }))),
    ListProviders: () => Effect.sync(() => providers.providers()),
    // The typed key goes only to the provider: never stored, logged or returned.
    TestConnectionDraft: ({ provider, kind, settings, apiKey, credentialId, model }: TestDraftPayload) =>
      Effect.flatMap(CurrentUser, (user) =>
        providers.testDraft({
          userId: user.id,
          role: user.role,
          provider,
          kind,
          settings,
          apiKey: apiKey ?? null,
          credentialId: credentialId ?? null,
          model: model ?? null
        })
      ).pipe(Effect.map(toConnectionTest)),
    RefreshModelEndpoints: ({ modelId }: { modelId: ModelId }) =>
      Effect.flatMap(CurrentUser, (user) => providers.refreshEndpoints(user.id, modelId)),
    ListOpenRouterProviders: ({ connectionId }: { connectionId: ConnectionId }) =>
      Effect.flatMap(CurrentUser, (user) => providers.listOpenRouterProviders(user.id, connectionId)),
    GetPriceFeedState: ({ connectionId }: { connectionId: ConnectionId }) =>
      Effect.flatMap(CurrentUser, (user) => providers.priceFeedState(user.id, connectionId))
  }
})

/** Several models' settings at once (`AuthenticatedModelEditApi`): one writer transaction. */
export const makeModelEditHandlers = Effect.gen(function* () {
  const writer = yield* Writer
  const warmth = yield* CacheWarmth
  return {
    EditModels: ({ patches }: { readonly patches: Parameters<typeof writer.EditModels>[0]["patches"] }) =>
      Effect.flatMap(CurrentUser, (user) =>
        writer.EditModels({ userId: user.id, patches }).pipe(Effect.tap(() => warmth.refreshUser(user.id, true)))
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("EditModels")))
  }
})

/** Discount-router health, vetting, balances, and access token handlers (`AuthenticatedDiscountRouterApi`). */
export const makeDiscountRouterHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const providers = yield* Providers
  const warmth = yield* CacheWarmth

  const requireConnection = (
    userId: Parameters<typeof reader.GetConnection>[0]["userId"],
    connectionId: ConnectionId
  ) =>
    reader
      .GetConnection({ userId, connectionId })
      .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("GetConnection")))

  return {
    SetConnectionAccessToken: ({
      connectionId,
      accessToken,
      useApiKey,
      expectedRowVersion
    }: {
      readonly connectionId: ConnectionId
      readonly accessToken: string | null
      readonly useApiKey?: boolean | undefined
      readonly expectedRowVersion: number
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers
          .setAccessToken(user.id, connectionId, accessToken, expectedRowVersion, useApiKey === true)
          .pipe(Effect.catchTag("ProviderError", (err) => Effect.fail(new ServerError({ message: err.message }))))
      }),
    GetUnoRouterBalance: ({
      connectionId,
      refresh
    }: {
      readonly connectionId: ConnectionId
      readonly refresh?: boolean | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getUnoRouterBalance(user.id, connectionId, refresh === true)
      }),
    GetUnoRouterModelHealth: ({
      connectionId,
      modelKey,
      refresh
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly refresh?: boolean | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getUnoRouterModelHealth(user.id, connectionId, modelKey, refresh === true)
      }),
    GetUnoRouterOverview: ({
      connectionId,
      refresh,
      extraModels
    }: {
      readonly connectionId: ConnectionId
      readonly refresh?: boolean | undefined
      readonly extraModels?: ReadonlyArray<string> | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getUnoRouterOverview(user.id, connectionId, extraModels ?? [], refresh === true)
      }),
    VerifyUnoRouterGroup: ({
      connectionId,
      modelKey,
      group,
      mode
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly group: string
      readonly mode: "obedience" | "full"
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        yield* providers.verifyUnoRouterGroup({ userId: user.id, connectionId, modelKey, group, mode })
        return yield* providers.getUnoRouterModelHealth(user.id, connectionId, modelKey, false)
      }),
    ResetRouteGuard: ({
      connectionId,
      modelKey,
      routeId
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly routeId?: string | null | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        yield* providers
          .resetRouteGuard(user.id, connectionId, modelKey, routeId ?? null)
          .pipe(Effect.catchTag("ProviderError", (err) => Effect.fail(new ServerError({ message: err.message }))))
      }),
    BlockUnoRouterRoute: ({
      connectionId,
      modelId,
      modelKey,
      group,
      scope
    }: {
      readonly connectionId: ConnectionId
      readonly modelId?: ModelId | null | undefined
      readonly modelKey: string
      readonly group: string
      readonly scope: "group" | "supplier"
      readonly reason?: string | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const connection = yield* requireConnection(user.id, connectionId)
        if (scope === "supplier") {
          const entry = unoRouterSupplierKey(group, modelKey) ?? group
          const current = connection.providerSettings.unorouter ?? {}
          const ignore = [...new Set([...(current.ignore ?? []), entry])]
          yield* writer
            .UpdateConnection({
              userId: user.id,
              connectionId,
              expectedRowVersion: connection.rowVersion,
              settings: {
                name: connection.name,
                baseUrl: connection.baseUrl,
                compat: connection.compat,
                cacheTtlS: connection.cacheTtlS,
                maxConcurrent: connection.maxConcurrent,
                presetOverrideRefId: connection.presetOverrideRefId,
                providerSettings: {
                  ...connection.providerSettings,
                  unorouter: { ...current, ignore }
                }
              }
            })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("BlockUnoRouterRoute")))
          yield* warmth.refreshUser(user.id, true)
          return { blockedEntry: entry }
        }
        const models = yield* reader
          .ListModels({ userId: user.id, connectionId, includeHidden: true })
          .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("BlockUnoRouterRoute")))
        const target =
          (modelId ? models.find((m) => m.id === modelId) : undefined) ?? models.find((m) => m.key === modelKey)
        if (!target) return yield* new NotFound({ entity: "model", id: modelKey })
        const currentSettings = target.overrides.settings ?? {}
        const currentUno = currentSettings.unorouter ?? {}
        const ignore = [...new Set([...(currentUno.ignore ?? []), group])]
        yield* writer
          .EditModel({
            userId: user.id,
            modelId: target.id,
            expectedRowVersion: target.rowVersion,
            overrides: {
              ...target.overrides,
              settings: {
                ...currentSettings,
                unorouter: { ...currentUno, ignore }
              }
            }
          })
          .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("BlockUnoRouterRoute")))
        yield* warmth.refreshUser(user.id, true)
        return { blockedEntry: group }
      }),
    GetProviderRouteBlockState: ({
      connectionId,
      modelId,
      modelKey,
      route
    }: {
      readonly connectionId: ConnectionId
      readonly modelId?: ModelId | null | undefined
      readonly modelKey: string
      readonly route: string
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const connection = yield* requireConnection(user.id, connectionId)
        const router = routerOfConnection(connection)
        if (router === null) return yield* new NotFound({ entity: "router", id: connectionId })
        const models = yield* reader
          .ListModels({ userId: user.id, connectionId, includeHidden: true })
          .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("GetProviderRouteBlockState")))
        const model =
          (modelId ? models.find((m) => m.id === modelId) : undefined) ?? models.find((m) => m.key === modelKey) ?? null
        return inspectRouterBlockState({ router, connection, model, modelKey, route })
      }),
    SetProviderRouteBlock: ({
      connectionId,
      modelId,
      modelKey,
      route,
      scope,
      action,
      entry: explicitEntry
    }: {
      readonly connectionId: ConnectionId
      readonly modelId?: ModelId | null | undefined
      readonly modelKey: string
      readonly route: string
      readonly scope: "model" | "connection"
      readonly action: "block" | "unblock"
      readonly entry?: string | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const connection = yield* requireConnection(user.id, connectionId)
        const router = routerOfConnection(connection)
        if (router === null) return yield* new NotFound({ entity: "router", id: connectionId })
        const models = yield* reader
          .ListModels({ userId: user.id, connectionId, includeHidden: true })
          .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
        const model =
          (modelId ? models.find((m) => m.id === modelId) : undefined) ?? models.find((m) => m.key === modelKey) ?? null
        const state = inspectRouterBlockState({ router, connection, model, modelKey, route })
        const targetEntry = explicitEntry?.trim() || (scope === "connection" ? state.connectionEntry : state.modelEntry)

        if (scope === "connection") {
          if (router === "unorouter") {
            const current = connection.providerSettings.unorouter ?? {}
            const { next, changed } = applyIgnoreMutation(current.ignore, targetEntry, action)
            if (!changed) return { router, entry: targetEntry, changed: false }
            const { ignore: _dropped, ...restUno } = current
            const nextUno = next.length > 0 ? { ...restUno, ignore: next } : restUno
            yield* writer
              .UpdateConnection({
                userId: user.id,
                connectionId,
                expectedRowVersion: connection.rowVersion,
                settings: {
                  name: connection.name,
                  baseUrl: connection.baseUrl,
                  compat: connection.compat,
                  cacheTtlS: connection.cacheTtlS,
                  maxConcurrent: connection.maxConcurrent,
                  presetOverrideRefId: connection.presetOverrideRefId,
                  providerSettings: {
                    ...connection.providerSettings,
                    unorouter: nextUno
                  }
                }
              })
              .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
          } else if (router === "inferhub") {
            const current = connection.providerSettings.inferhub ?? {}
            const { next, changed } = applyIgnoreMutation(current.ignore, targetEntry, action)
            if (!changed) return { router, entry: targetEntry, changed: false }
            const { ignore: _dropped, ...restIh } = current
            const nextIh = next.length > 0 ? { ...restIh, ignore: next } : restIh
            yield* writer
              .UpdateConnection({
                userId: user.id,
                connectionId,
                expectedRowVersion: connection.rowVersion,
                settings: {
                  name: connection.name,
                  baseUrl: connection.baseUrl,
                  compat: connection.compat,
                  cacheTtlS: connection.cacheTtlS,
                  maxConcurrent: connection.maxConcurrent,
                  presetOverrideRefId: connection.presetOverrideRefId,
                  providerSettings: {
                    ...connection.providerSettings,
                    inferhub: nextIh
                  }
                }
              })
              .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
          } else {
            const current = connection.providerSettings.routing ?? {}
            const { next, changed } = applyIgnoreMutation(current.ignore, targetEntry, action)
            if (!changed) return { router, entry: targetEntry, changed: false }
            const { ignore: _dropped, ...restRouting } = current
            const nextRouting = next.length > 0 ? { ...restRouting, ignore: next } : restRouting
            yield* writer
              .UpdateConnection({
                userId: user.id,
                connectionId,
                expectedRowVersion: connection.rowVersion,
                settings: {
                  name: connection.name,
                  baseUrl: connection.baseUrl,
                  compat: connection.compat,
                  cacheTtlS: connection.cacheTtlS,
                  maxConcurrent: connection.maxConcurrent,
                  presetOverrideRefId: connection.presetOverrideRefId,
                  providerSettings: {
                    ...connection.providerSettings,
                    routing: nextRouting
                  }
                }
              })
              .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
          }
          yield* warmth.refreshUser(user.id, true)
          return { router, entry: targetEntry, changed: true }
        }

        if (!model) return yield* new NotFound({ entity: "model", id: modelKey })
        const currentSettings = model.overrides.settings ?? {}
        if (router === "unorouter") {
          const currentUno = currentSettings.unorouter ?? {}
          const { next, changed } = applyIgnoreMutation(currentUno.ignore, targetEntry, action)
          if (!changed) return { router, entry: targetEntry, changed: false }
          const { ignore: _dropped, ...restUno } = currentUno
          const nextUno =
            next.length > 0 || currentUno.ignoreMode === "replace" ? { ...restUno, ignore: next } : restUno
          yield* writer
            .EditModel({
              userId: user.id,
              modelId: model.id,
              expectedRowVersion: model.rowVersion,
              overrides: {
                ...model.overrides,
                settings: {
                  ...currentSettings,
                  unorouter: nextUno
                }
              }
            })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
        } else if (router === "inferhub") {
          const currentIh = currentSettings.inferhub ?? {}
          const { next, changed } = applyIgnoreMutation(currentIh.ignore, targetEntry, action)
          if (!changed) return { router, entry: targetEntry, changed: false }
          const { ignore: _dropped, ...restIh } = currentIh
          const nextIh = next.length > 0 || currentIh.ignoreMode === "replace" ? { ...restIh, ignore: next } : restIh
          yield* writer
            .EditModel({
              userId: user.id,
              modelId: model.id,
              expectedRowVersion: model.rowVersion,
              overrides: {
                ...model.overrides,
                settings: {
                  ...currentSettings,
                  inferhub: nextIh
                }
              }
            })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
        } else {
          const currentRouting = (currentSettings.routing ?? {}) as Readonly<Record<string, unknown>>
          const currentIgnore = Array.isArray(currentRouting.ignore)
            ? currentRouting.ignore.filter((v): v is string => typeof v === "string")
            : undefined
          const { next, changed } = applyIgnoreMutation(currentIgnore, targetEntry, action)
          if (!changed) return { router, entry: targetEntry, changed: false }
          const { ignore: _dropped, ...restRouting } = currentRouting
          const nextRouting =
            next.length > 0 || currentRouting.ignoreMode === "replace" ? { ...restRouting, ignore: next } : restRouting
          yield* writer
            .EditModel({
              userId: user.id,
              modelId: model.id,
              expectedRowVersion: model.rowVersion,
              overrides: {
                ...model.overrides,
                settings: {
                  ...currentSettings,
                  routing: nextRouting
                }
              }
            })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetProviderRouteBlock")))
        }
        yield* warmth.refreshUser(user.id, true)
        return { router, entry: targetEntry, changed: true }
      }),
    GetInferHubBalance: ({
      connectionId,
      refresh
    }: {
      readonly connectionId: ConnectionId
      readonly refresh?: boolean | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getInferHubBalance(user.id, connectionId, refresh === true)
      }),
    GetInferHubModelHealth: ({
      connectionId,
      modelKey,
      refresh
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly refresh?: boolean | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getInferHubModelHealth(user.id, connectionId, modelKey, refresh === true)
      }),
    VerifyInferHubRoute: ({
      connectionId,
      modelKey,
      routeModelKey,
      mode
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly routeModelKey: string
      readonly mode: "obedience" | "full"
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        yield* providers.verifyInferHubRoute({ userId: user.id, connectionId, modelKey, routeModelKey, mode })
        return yield* providers.getInferHubModelHealth(user.id, connectionId, modelKey, false)
      }),
    GetNagaBalance: ({
      connectionId,
      refresh
    }: {
      readonly connectionId: ConnectionId
      readonly refresh?: boolean | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getNagaBalance(user.id, connectionId, refresh === true)
      }),
    GetNagaModelHealth: ({
      connectionId,
      modelKey,
      refresh
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly refresh?: boolean | undefined
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        return yield* providers.getNagaModelHealth(user.id, connectionId, modelKey, refresh === true)
      }),
    VerifyNagaModel: ({
      connectionId,
      modelKey,
      mode
    }: {
      readonly connectionId: ConnectionId
      readonly modelKey: string
      readonly mode: "obedience" | "full"
    }) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        yield* requireConnection(user.id, connectionId)
        yield* providers.verifyNagaModel({ userId: user.id, connectionId, modelKey, mode })
        return yield* providers.getNagaModelHealth(user.id, connectionId, modelKey, false)
      })
  }
})

export const makeProviderHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const providers = yield* Providers
  const network = yield* Network
  const warmth = yield* CacheWarmth

  const userId = Effect.map(CurrentUser, (user) => user.id)

  const handlers = {
    GetCostSettings: () =>
      Effect.flatMap(userId, (id) => reader.GetCostSettings({ userId: id })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("GetCostSettings"))
      ),
    SetCostSettings: (input) =>
      Effect.flatMap(userId, (id) => writer.SetCostSettings({ userId: id, ...input })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetCostSettings"))
      ),
    ListProviderKinds: () => Effect.sync(() => providers.kinds()),
    ListConnections: () =>
      Effect.flatMap(userId, (id) => reader.ListConnections({ userId: id })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("ListConnections"))
      ),
    CreateConnection: ({ provider, kind, settings, apiKey, credentialId }) =>
      Effect.flatMap(userId, (id) =>
        providers.createConnection({
          userId: id,
          provider,
          kind,
          settings,
          apiKey: apiKey ?? null,
          credentialId: credentialId ?? null
        })
      ),
    SetConnectionCredential: ({ connectionId, credentialId }) =>
      Effect.flatMap(userId, (id) =>
        writer
          .SetConnectionCredential({ userId: id, connectionId, credentialId })
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetConnectionCredential"))),
    ListCredentials: () =>
      Effect.flatMap(userId, (id) => reader.ListCredentials({ userId: id })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("ListCredentials"))
      ),
    CreateCredential: ({ name, apiKey }) =>
      Effect.flatMap(userId, (id) => providers.createCredential({ userId: id, name, apiKey })),
    RenameCredential: ({ credentialId, name }) =>
      Effect.flatMap(userId, (id) => writer.RenameCredential({ userId: id, credentialId, name })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("RenameCredential"))
      ),
    ReplaceCredentialKey: ({ credentialId, apiKey }) =>
      Effect.flatMap(userId, (id) =>
        providers.replaceCredentialKey(id, credentialId, apiKey).pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ),
    DeleteCredential: ({ credentialId }) =>
      Effect.flatMap(userId, (id) =>
        writer.DeleteCredential({ userId: id, credentialId }).pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("DeleteCredential"))),
    UpdateConnection: ({ connectionId, settings, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        writer.UpdateConnection({ userId: id, connectionId, settings, expectedRowVersion }).pipe(
          Effect.tap((connection) => providers.syncLimits(connection)),
          Effect.tap(() => warmth.refreshUser(id, true))
        )
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("UpdateConnection"))),
    SetConnectionDisabled: ({ connectionId, disabled, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        writer
          .SetConnectionDisabled({ userId: id, connectionId, disabled, expectedRowVersion })
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetConnectionDisabled"))),
    SetConnectionKey: ({ connectionId, apiKey, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        providers
          .setKey(id, connectionId, apiKey, expectedRowVersion)
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ),
    SetConnectionHeaders: ({ connectionId, headers, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        providers
          .setHeaders(id, connectionId, headers, expectedRowVersion)
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ),
    SetConnectionProxy: ({ connectionId, mode, url }) =>
      Effect.flatMap(userId, (id) =>
        providers.setProxy(id, connectionId, mode, url).pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ),
    DeleteConnection: ({ connectionId }) =>
      Effect.flatMap(userId, (id) =>
        writer.DeleteConnection({ userId: id, connectionId }).pipe(
          Effect.tap(() => providers.clearLimits(connectionId)),
          Effect.tap(() => warmth.refreshUser(id, true))
        )
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("DeleteConnection"))),
    TestConnection: ({ connectionId, modelId }) =>
      Effect.flatMap(userId, (id) => providers.testConnection(id, connectionId, modelId ?? null)).pipe(
        Effect.map(toConnectionTest)
      ),
    RefreshModels: ({ connectionId }) =>
      Effect.flatMap(userId, (id) =>
        providers.refreshModels(id, connectionId).pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(Effect.map((result) => new ModelRefresh(result))),
    ListModels: ({ connectionId, includeHidden }) =>
      Effect.flatMap(userId, (id) => reader.ListModels({ userId: id, connectionId, includeHidden })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("ListModels"))
      ),
    ListModelUse: () =>
      Effect.flatMap(userId, (id) => reader.ListModelUse({ userId: id })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("ListModelUse"))
      ),
    AddUserModel: ({ connectionId, key, overrides }) =>
      Effect.flatMap(userId, (id) =>
        providers.catalogUpstream(id, connectionId, key).pipe(
          Effect.flatMap((upstream) => writer.AddUserModel({ userId: id, connectionId, key, overrides, upstream })),
          Effect.tap(() => warmth.refreshUser(id, true))
        )
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("AddUserModel"))),
    SaveLearnedContext: ({ modelId, context }) =>
      Effect.flatMap(userId, (id) =>
        writer
          .SetLearnedContext({ userId: id, modelId, context, at: Date.now() })
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SaveLearnedContext"))),
    SaveLearnedOutput: ({ modelId, maxOutput }) =>
      Effect.flatMap(userId, (id) =>
        writer
          .SetLearnedOutput({ userId: id, modelId, maxOutput, at: Date.now() })
          .pipe(Effect.tap(() => warmth.refreshUser(id, true)))
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SaveLearnedOutput"))),
    EditModel: ({ modelId, overrides, expectedRowVersion }) =>
      Effect.flatMap(userId, (id) =>
        writer.EditModel({ userId: id, modelId, overrides, expectedRowVersion }).pipe(
          Effect.tap(() => warmth.refreshUser(id, true)),
          // A pin saved: its provider's prices are fetched now, off the save's path.
          Effect.tap((model) => Effect.forkDetach(providers.ensureEndpoints(id, model)))
        )
      ).pipe(Effect.catchTag(["StorageError", "RpcClientError"], toServerError("EditModel"))),
    SetModelHidden: ({ modelId, hidden }) =>
      Effect.flatMap(userId, (id) => writer.SetModelHidden({ userId: id, modelId, hidden })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetModelHidden"))
      ),
    SetModelsHidden: ({ modelIds, hidden }) =>
      Effect.flatMap(userId, (id) => writer.SetModelsHidden({ userId: id, modelIds, hidden })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("SetModelsHidden"))
      ),
    GetNetworkSettings: () =>
      admin.pipe(
        Effect.andThen(network.view),
        Effect.map((view) => new NetworkSettings(view))
      ),
    SetNetworkSettings: ({ proxyUrl, bypass, forceProxy }) =>
      admin.pipe(
        Effect.andThen(network.setInstance({ proxyUrl, bypass, forceProxy })),
        Effect.tap(() => warmth.refreshAll),
        Effect.map((view) => new NetworkSettings(view))
      ),
    ListLlmRequests: ({ limit, before }) =>
      Effect.flatMap(userId, (id) => reader.ListLlmRequests({ userId: id, limit, before })).pipe(
        Effect.catchTag(["StorageError", "RpcClientError"], toServerError("ListLlmRequests"))
      )
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
  return handlers
})
