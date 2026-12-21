import { readSetting, writeSetting } from "./settings.ts"
import { admitRequest } from "./lcmBackfill.ts"
// Connection, model and ledger write handlers (spec/PROVIDERS.md §2, §3, §9). They run
// in the writer worker, each as one transaction. Secrets arrive already encrypted.
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { applyModelPatch } from "@dreamspan/shared/modelPatch.ts"
import type { ConnectionSettings, ModelId, ModelOverrides } from "@dreamspan/shared/providers.ts"
import { findProvider, providerChanges } from "@dreamspan/shared/providerDefinitions.ts"
import { CurrentProviderDefinitions } from "../providers/definitions.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { ModelKeyTaken, NotFound, StaleWrite, WriteOps } from "./ops.ts"
import {
  connectionColumns,
  connectionFrom,
  type ConnectionRow,
  credentialColumns,
  type CredentialRow,
  makeProviderQueries,
  type ModelRow,
  toConnection,
  toCredential,
  toModel
} from "./providers.ts"
import { transaction } from "./tx.ts"

const settingsColumns = (settings: ConnectionSettings) => ({
  name: settings.name,
  base_url: settings.baseUrl,
  compat_json: JSON.stringify(settings.compat),
  cache_ttl_s: settings.cacheTtlS,
  max_concurrent: settings.maxConcurrent,
  preset_override_ref_id: settings.presetOverrideRefId,
  ...(settings.providerSettings !== undefined
    ? { provider_settings_json: JSON.stringify(settings.providerSettings) }
    : {})
})

export const makeProviderWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { ownedConnection, ownedModel, ownedCredential } = makeProviderQueries(sql)

  const reloadConnection = (id: string) =>
    sql<ConnectionRow>`SELECT ${sql.literal(connectionColumns)} FROM ${sql.literal(connectionFrom)} WHERE c.id = ${id}`.pipe(
      Effect.map(([row]) => toConnection(row!))
    )
  const reloadCredential = (id: string) =>
    sql<CredentialRow>`SELECT ${sql.literal(credentialColumns)} FROM credentials cr WHERE cr.id = ${id}`.pipe(
      Effect.map(([row]) => toCredential(row!))
    )
  /** A credential that exists and is the user's, or NotFound. */
  const checkCredential = (userId: UserId, credentialId: string | null) =>
    credentialId === null ? Effect.void : Effect.asVoid(ownedCredential(userId, credentialId))
  const reloadModel = (id: string) =>
    sql<ModelRow>`SELECT * FROM models WHERE id = ${id}`.pipe(Effect.map(([row]) => toModel(row!)))

  /** Changes a connection's secret columns; bumps the row version so other tabs see it. */
  const setSecrets = (userId: UserId, connectionId: string, columns: Record<string, unknown>) =>
    Effect.gen(function* () {
      yield* ownedConnection(userId, connectionId)
      yield* sql`UPDATE connections SET ${sql.update({ ...columns, updated_at: Date.now() })},
                   row_version = row_version + 1
                 WHERE id = ${connectionId}`
      return yield* reloadConnection(connectionId)
    })

  /**
   * A preset override must be one of the user's own live refs. Without this check a
   * connection could point at another user's preset (and probe whether a ref id exists).
   */
  const checkPresetRef = (userId: UserId, refId: string | null) =>
    refId === null
      ? Effect.void
      : sql`SELECT 1 FROM entity_refs r JOIN entities e ON e.id = r.entity_id
            WHERE r.id = ${refId} AND e.owner_user_id = ${userId} AND e.deleted_at IS NULL AND e.purged_at IS NULL`.pipe(
          Effect.flatMap(([row]) => (row ? Effect.void : Effect.fail(new NotFound({ entity: "ref", id: refId }))))
        )

  const insertCredential = (
    userId: UserId,
    credential: {
      readonly credentialId: string
      readonly name: string
      readonly key: { readonly enc: Uint8Array; readonly hint: string }
    },
    connectionOwned: boolean
  ) => {
    const now = Date.now()
    return sql`INSERT INTO credentials ${sql.insert({
      id: credential.credentialId,
      owner_user_id: userId,
      name: credential.name,
      key_enc: credential.key.enc,
      key_hint: credential.key.hint,
      connection_owned: connectionOwned ? 1 : 0,
      last_selected_at: connectionOwned ? now : null,
      created_at: now,
      updated_at: now
    })}`
  }

  /** Optimistic concurrency on a model's edits. */
  const modelAt = (userId: UserId, modelId: string, expected: number) =>
    Effect.gen(function* () {
      const row = yield* ownedModel(userId, modelId)
      if (row.row_version !== expected) {
        return yield* new StaleWrite({ entity: "model", id: modelId, expected, actual: row.row_version })
      }
      return row
    })

  const handlers = {
    SetCostSettings: ({ userId, expectedRevision, rules }) =>
      Effect.gen(function* () {
        for (const rule of rules) if (rule.connectionId !== null) yield* ownedConnection(userId, rule.connectionId)
        const revision = yield* writeSetting(sql, "user", userId, "cost", rules, expectedRevision)
        return { revision, rules }
      }).pipe(transaction(sql, "SetCostSettings")),
    CreateConnection: ({ userId, connectionId, provider, kind, api, settings, credential }) =>
      Effect.gen(function* () {
        const definitions = yield* CurrentProviderDefinitions
        const definition = findProvider(definitions, provider ?? null, kind, settings.baseUrl)
        yield* checkPresetRef(userId, settings.presetOverrideRefId)
        const credentialId = "typed" in credential ? credential.typed.credentialId : credential.existing
        const now = Date.now()
        if ("typed" in credential) yield* insertCredential(userId, credential.typed, true)
        else {
          yield* checkCredential(userId, credentialId)
          if (credentialId !== null)
            yield* sql`UPDATE credentials SET last_selected_at = ${now} WHERE id = ${credentialId}`
        }
        yield* sql`INSERT INTO connections ${sql.insert({
          id: connectionId,
          owner_user_id: userId,
          provider: provider ?? definition?.id ?? kind,
          kind,
          api,
          ...settingsColumns({
            ...settings,
            ...(settings.providerSettings !== undefined
              ? { providerSettings: providerChanges(definition, settings.providerSettings) }
              : {})
          }),
          credential_id: credentialId,
          created_at: now,
          updated_at: now
        })}`
        return yield* reloadConnection(connectionId)
      }).pipe(transaction(sql, "CreateConnection")),

    UpdateConnection: ({ userId, connectionId, settings, expectedRowVersion }) =>
      Effect.gen(function* () {
        const row = yield* ownedConnection(userId, connectionId)
        const definitions = yield* CurrentProviderDefinitions
        const definition = findProvider(definitions, row.provider, row.kind, row.base_url)
        yield* checkPresetRef(userId, settings.presetOverrideRefId)
        if (row.row_version !== expectedRowVersion) {
          return yield* new StaleWrite({
            entity: "connection",
            id: connectionId,
            expected: expectedRowVersion,
            actual: row.row_version
          })
        }
        const normalized = {
          ...settings,
          ...(settings.providerSettings !== undefined
            ? { providerSettings: providerChanges(definition, settings.providerSettings) }
            : {})
        }
        yield* sql`UPDATE connections SET ${sql.update({ ...settingsColumns(normalized), updated_at: Date.now() })},
                     row_version = row_version + 1
                   WHERE id = ${connectionId}`
        if (row.base_url !== normalized.baseUrl)
          yield* sql`UPDATE models SET upstream_json = json_remove(upstream_json, '$.priceFeed')
            WHERE connection_id = ${connectionId} AND json_type(upstream_json, '$.priceFeed') IS NOT NULL`
        return yield* reloadConnection(connectionId)
      }).pipe(transaction(sql, "UpdateConnection")),

    SetConnectionKey: ({ userId, connectionId, expectedRowVersion, credential }) =>
      Effect.gen(function* () {
        const row = yield* ownedConnection(userId, connectionId)
        if (row.row_version !== expectedRowVersion) {
          return yield* new StaleWrite({
            entity: "connection",
            id: connectionId,
            expected: expectedRowVersion,
            actual: row.row_version
          })
        }
        if (credential) yield* insertCredential(userId, credential, true)
        const updated = yield* setSecrets(userId, connectionId, { credential_id: credential?.credentialId ?? null })
        if (row.credential_id !== null) {
          yield* sql`DELETE FROM credentials WHERE id = ${row.credential_id} AND connection_owned = 1
            AND NOT EXISTS (SELECT 1 FROM connections WHERE credential_id = ${row.credential_id})
            AND NOT EXISTS (SELECT 1 FROM mcp_connections WHERE credential_id = ${row.credential_id})`
        }
        return updated
      }).pipe(transaction(sql, "SetConnectionKey")),

    SetConnectionCredential: ({ userId, connectionId, credentialId }) =>
      Effect.gen(function* () {
        yield* checkCredential(userId, credentialId)
        if (credentialId !== null)
          yield* sql`UPDATE credentials SET last_selected_at = ${Date.now()} WHERE id = ${credentialId}`
        return yield* setSecrets(userId, connectionId, { credential_id: credentialId })
      }).pipe(transaction(sql, "SetConnectionCredential")),

    CreateCredential: ({ userId, credentialId, name, key }) =>
      insertCredential(userId, { credentialId, name, key }, false).pipe(
        Effect.andThen(reloadCredential(credentialId)),
        transaction(sql, "CreateCredential")
      ),

    RenameCredential: ({ userId, credentialId, name }) =>
      Effect.gen(function* () {
        yield* ownedCredential(userId, credentialId)
        yield* sql`UPDATE credentials SET name = ${name}, updated_at = ${Date.now()}, row_version = row_version + 1
                   WHERE id = ${credentialId}`
        return yield* reloadCredential(credentialId)
      }).pipe(transaction(sql, "RenameCredential")),

    ReplaceCredentialKey: ({ userId, credentialId, key }) =>
      Effect.gen(function* () {
        yield* ownedCredential(userId, credentialId)
        yield* sql`UPDATE credentials SET key_enc = ${key.enc}, key_hint = ${key.hint},
                     updated_at = ${Date.now()}, row_version = row_version + 1
                   WHERE id = ${credentialId}`
        return yield* reloadCredential(credentialId)
      }).pipe(transaction(sql, "ReplaceCredentialKey")),

    DeleteCredential: ({ userId, credentialId }) =>
      Effect.gen(function* () {
        yield* ownedCredential(userId, credentialId)
        // Connections using it are left without a key (ON DELETE SET NULL).
        yield* sql`DELETE FROM credentials WHERE id = ${credentialId}`
      }).pipe(transaction(sql, "DeleteCredential")),

    SetConnectionHeaders: ({ userId, connectionId, expectedRowVersion, headers }) =>
      Effect.gen(function* () {
        const row = yield* ownedConnection(userId, connectionId)
        if (row.row_version !== expectedRowVersion) {
          return yield* new StaleWrite({
            entity: "connection",
            id: connectionId,
            expected: expectedRowVersion,
            actual: row.row_version
          })
        }
        return yield* setSecrets(userId, connectionId, {
          headers_enc: headers?.enc ?? null,
          headers_origin: null,
          header_names_json: JSON.stringify(headers?.names ?? [])
        })
      }).pipe(transaction(sql, "SetConnectionHeaders")),

    SetConnectionAccessToken: ({ userId, connectionId, expectedRowVersion, token }) =>
      Effect.gen(function* () {
        const row = yield* ownedConnection(userId, connectionId)
        if (row.row_version !== expectedRowVersion) {
          return yield* new StaleWrite({
            entity: "connection",
            id: connectionId,
            expected: expectedRowVersion,
            actual: row.row_version
          })
        }
        return yield* setSecrets(userId, connectionId, {
          access_token_enc: token?.enc ?? null,
          access_token_hint: token?.hint ?? null
        })
      }).pipe(transaction(sql, "SetConnectionAccessToken")),

    SetConnectionDisabled: ({ userId, connectionId, disabled, expectedRowVersion }) =>
      Effect.gen(function* () {
        const row = yield* ownedConnection(userId, connectionId)
        if (row.row_version !== expectedRowVersion) {
          return yield* new StaleWrite({
            entity: "connection",
            id: connectionId,
            expected: expectedRowVersion,
            actual: row.row_version
          })
        }
        yield* sql`UPDATE connections SET disabled = ${disabled ? 1 : 0}, updated_at = ${Date.now()},
                     row_version = row_version + 1
                   WHERE id = ${connectionId}`
        return yield* reloadConnection(connectionId)
      }).pipe(transaction(sql, "SetConnectionDisabled")),

    SetConnectionProxy: ({ userId, connectionId, mode, urlEnc }) =>
      setSecrets(userId, connectionId, { proxy_mode: mode, proxy_url_enc: mode === "custom" ? urlEnc : null }).pipe(
        transaction(sql, "SetConnectionProxy")
      ),

    SyncFetchedModels: ({ userId, connectionId, models, fetchedAt }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        const existing = yield* sql<{ id: string; model_key: string; fetched_at: number | null }>`
          SELECT id, model_key, fetched_at FROM models WHERE connection_id = ${connectionId}`
        const byKey = new Map(existing.map((row) => [row.model_key, row]))
        // An upstream may list a key twice; the last entry wins.
        const unique = [...new Map(models.map((model) => [model.key, model])).values()]
        let added = 0
        let updated = 0
        for (const model of unique) {
          const known = byKey.get(model.key)
          const upstream = JSON.stringify(model.upstream)
          if (known) {
            // A refresh rewrites the upstream but keeps the endpoint list fetched for a pinned route
            // and the price endpoint's feed: each is rewritten only by its own fetch. Each is copied
            // verbatim, or left absent when the row had none. Never json_patch: a merge patch drops
            // every key whose value is null, which strips a feed's `price: null` (an unpriced model).
            const withEndpoints = sql`CASE WHEN json_type(upstream_json, '$.endpoints') IS NULL
                THEN json_remove(${upstream}, '$.endpoints')
                ELSE json_set(${upstream}, '$.endpoints', json(upstream_json -> '$.endpoints')) END`
            yield* sql`UPDATE models SET
                         upstream_json = CASE WHEN json_type(upstream_json, '$.priceFeed') IS NULL
                           THEN json_remove(${withEndpoints}, '$.priceFeed')
                           ELSE json_set(${withEndpoints}, '$.priceFeed', json(upstream_json -> '$.priceFeed')) END,
                         fetched_at = ${fetchedAt}, missing_since = NULL
                       WHERE id = ${known.id}`
            updated++
          } else {
            yield* sql`INSERT INTO models ${sql.insert({
              id: uuidv7(),
              connection_id: connectionId,
              model_key: model.key,
              source: "fetched",
              upstream_json: upstream,
              fetched_at: fetchedAt,
              created_at: fetchedAt
            })}`
            added++
          }
        }
        // Models the list stopped reporting are marked, never deleted: versions and the
        // ledger refer to them. Models only ever added by hand were never listed.
        const listed = new Set(unique.map((model) => model.key))
        let missing = 0
        for (const row of existing) {
          if (listed.has(row.model_key) || row.fetched_at === null) continue
          yield* sql`UPDATE models SET missing_since = coalesce(missing_since, ${fetchedAt}) WHERE id = ${row.id}`
          missing++
        }
        return { added, updated, missing }
      }).pipe(transaction(sql, "SyncFetchedModels")),

    AddUserModel: ({ userId, connectionId, key, overrides, upstream }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        const [taken] = yield* sql`SELECT 1 FROM models WHERE connection_id = ${connectionId} AND model_key = ${key}`
        if (taken) return yield* new ModelKeyTaken({ connectionId, key })
        const id = uuidv7()
        yield* sql`INSERT INTO models ${sql.insert({
          id,
          connection_id: connectionId,
          model_key: key,
          source: "user",
          overrides_json: JSON.stringify(overrides),
          ...(upstream ? { upstream_json: JSON.stringify(upstream) } : {}),
          created_at: Date.now()
        })}`
        return yield* reloadModel(id)
      }).pipe(transaction(sql, "AddUserModel")),

    EditModel: ({ userId, modelId, overrides, expectedRowVersion }) =>
      Effect.gen(function* () {
        yield* modelAt(userId, modelId, expectedRowVersion)
        yield* sql`UPDATE models SET overrides_json = ${JSON.stringify(overrides)}, row_version = row_version + 1
                   WHERE id = ${modelId}`
        return yield* reloadModel(modelId)
      }).pipe(transaction(sql, "EditModel")),

    SetLearnedContext: ({ userId, modelId, context, at }) =>
      Effect.gen(function* () {
        const row = yield* ownedModel(userId, modelId)
        const { learned: _, ...overrides } = JSON.parse(row.overrides_json) as Record<string, unknown>
        void _
        const next = context === null ? overrides : { ...overrides, learned: { context, at } }
        yield* sql`UPDATE models SET overrides_json = ${JSON.stringify(next)}, row_version = row_version + 1
                   WHERE id = ${modelId}`
        return yield* reloadModel(modelId)
      }).pipe(transaction(sql, "SetLearnedContext")),

    SetLearnedOutput: ({ userId, modelId, maxOutput, at }) =>
      Effect.gen(function* () {
        const row = yield* ownedModel(userId, modelId)
        const { learnedOutput: _, ...overrides } = JSON.parse(row.overrides_json) as Record<string, unknown>
        void _
        let next: Record<string, unknown> =
          maxOutput === null ? overrides : { ...overrides, learnedOutput: { maxOutput, at } }
        if (maxOutput !== null) {
          const settings = next.settings as { samplers?: Record<string, unknown> } | undefined
          const reply = settings?.samplers?.openai_max_tokens
          if (typeof reply === "number" && reply > maxOutput) {
            next = {
              ...next,
              settings: { ...settings, samplers: { ...settings!.samplers, openai_max_tokens: maxOutput } }
            }
          }
        }
        yield* sql`UPDATE models SET overrides_json = ${JSON.stringify(next)}, row_version = row_version + 1
                   WHERE id = ${modelId}`
        return yield* reloadModel(modelId)
      }).pipe(transaction(sql, "SetLearnedOutput")),

    SetLearnedThinkingBinding: ({ userId, modelId, binding, at }) =>
      Effect.gen(function* () {
        const row = yield* ownedModel(userId, modelId)
        const { learnedThinkingBinding: _, ...overrides } = JSON.parse(row.overrides_json) as Record<string, unknown>
        void _
        const next = binding === null ? overrides : { ...overrides, learnedThinkingBinding: { binding, at } }
        yield* sql`UPDATE models SET overrides_json = ${JSON.stringify(next)}, row_version = row_version + 1
                   WHERE id = ${modelId}`
        return yield* reloadModel(modelId)
      }).pipe(transaction(sql, "SetLearnedThinkingBinding")),

    SetModelEndpoints: ({ userId, modelId, endpoints }) =>
      Effect.gen(function* () {
        yield* ownedModel(userId, modelId)
        yield* sql`UPDATE models SET upstream_json = json_set(upstream_json, '$.endpoints', json(${JSON.stringify(endpoints)}))
                   WHERE id = ${modelId}`
        return yield* reloadModel(modelId)
      }).pipe(transaction(sql, "SetModelEndpoints")),

    RecomputeCosts: ({ userId, rows }) =>
      Effect.gen(function* () {
        let changed = 0
        for (const row of rows) {
          const done = yield* sql<{ id: string }>`
            UPDATE llm_requests SET cost = ${row.cost}, cost_currency = ${row.currency},
              cost_formula = ${row.formula}, cost_rates_json = ${JSON.stringify(row.rates)}
            WHERE id = ${row.id} AND owner_user_id = ${userId} AND status <> 'running'
              AND cost_formula IS ${row.expectFormula} AND cost_rates_json IS NOT NULL RETURNING id`
          changed += done.length
        }
        return { changed }
      }).pipe(transaction(sql, "RecomputeCosts")),

    SetModelPriceFeeds: ({ userId, connectionId, expectedRowVersion, feeds }) =>
      Effect.gen(function* () {
        const row = yield* ownedConnection(userId, connectionId)
        if (row.row_version !== expectedRowVersion) return { updated: 0, stale: true }
        let updated = 0
        for (const { key, feed } of feeds) {
          const rows =
            feed === null
              ? yield* sql<{ id: string }>`
                  UPDATE models SET upstream_json = json_remove(upstream_json, '$.priceFeed')
                  WHERE connection_id = ${connectionId} AND model_key = ${key}
                    AND json_extract(upstream_json, '$.priceFeed') IS NOT NULL RETURNING id`
              : yield* sql<{ id: string }>`
                  UPDATE models SET upstream_json = json_set(upstream_json, '$.priceFeed', json(${JSON.stringify(feed)}))
                  WHERE connection_id = ${connectionId} AND model_key = ${key} RETURNING id`
          updated += rows.length
        }
        return { updated, stale: false }
      }).pipe(transaction(sql, "SetModelPriceFeeds")),

    SetModelHidden: ({ userId, modelId, hidden }) =>
      Effect.gen(function* () {
        yield* ownedModel(userId, modelId)
        yield* sql`UPDATE models SET hidden = ${hidden ? 1 : 0}, row_version = row_version + 1 WHERE id = ${modelId}`
        return yield* reloadModel(modelId)
      }).pipe(transaction(sql, "SetModelHidden")),

    SetModelsHidden: ({ userId, modelIds, hidden }) =>
      Effect.gen(function* () {
        const ids = JSON.stringify([...new Set(modelIds)])
        // Every id must be one of the user's live models, or nothing changes.
        const owned = yield* sql<{ id: string }>`
          SELECT m.id FROM models m JOIN connections c ON c.id = m.connection_id
          WHERE m.id IN (SELECT value FROM json_each(${ids}))
            AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND c.purged_at IS NULL`
        const found = new Set(owned.map((row) => row.id))
        const missing = modelIds.find((id) => !found.has(id))
        if (missing !== undefined) return yield* Effect.fail(new NotFound({ entity: "model", id: missing }))
        const changed = yield* sql<{ id: ModelId }>`
          UPDATE models SET hidden = ${hidden ? 1 : 0}, row_version = row_version + 1
          WHERE id IN (SELECT value FROM json_each(${ids})) AND hidden <> ${hidden ? 1 : 0}
          RETURNING id`
        return { changed: changed.map((row) => row.id) }
      }).pipe(transaction(sql, "SetModelsHidden")),

    EditModels: ({ userId, patches }) =>
      Effect.gen(function* () {
        const ids = [...new Set(patches.flatMap((patch) => patch.modelIds))]
        // Every id must be one of the user's live models, or nothing changes.
        const rows = yield* sql<{ id: ModelId; overrides_json: string }>`
          SELECT m.id, m.overrides_json FROM models m JOIN connections c ON c.id = m.connection_id
          WHERE m.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
            AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND c.purged_at IS NULL`
        const stored = new Map(rows.map((row) => [row.id, JSON.parse(row.overrides_json) as Record<string, unknown>]))
        const missing = ids.find((id) => !stored.has(id))
        if (missing !== undefined) return yield* Effect.fail(new NotFound({ entity: "model", id: missing }))
        // Each model's overrides as they were, and as the patches leave them.
        const current = new Map(stored)
        for (const patch of patches)
          for (const id of patch.modelIds)
            current.set(
              id,
              applyModelPatch(current.get(id)!, patch.paths, patch.values).next as Record<string, unknown>
            )
        const changed: Array<{ modelId: ModelId; paths: Array<ReadonlyArray<string>>; values: ModelOverrides }> = []
        const paths = patches.flatMap((patch) => patch.paths)
        for (const id of ids) {
          const before = stored.get(id)!
          const after = current.get(id)!
          const { previous } = applyModelPatch(before, paths, after)
          if (previous === null) continue
          yield* sql`UPDATE models SET overrides_json = ${JSON.stringify(after)}, row_version = row_version + 1
                     WHERE id = ${id}`
          changed.push({ modelId: id, paths: previous.paths, values: previous.values as ModelOverrides })
        }
        return { changed }
      }).pipe(transaction(sql, "EditModels")),

    SetAppSetting: ({ key, value }) =>
      writeSetting(sql, "app", "", key, value)
        .pipe(Effect.catchTag("StaleWrite", Effect.die))
        .pipe(Effect.asVoid, transaction(sql, "SetAppSetting")),

    SetAccountFilesQuota: ({ userId, bytes }) =>
      Effect.gen(function* () {
        const key = "files.quotas"
        const { value } = yield* readSetting(sql, "app", "", key)
        const decoded = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Int))(value ?? {})
        const quotas = { ...(decoded._tag === "Some" ? decoded.value : {}) }
        if (bytes === null) delete quotas[userId]
        else quotas[userId] = bytes
        yield* writeSetting(sql, "app", "", key, quotas).pipe(Effect.catchTag("StaleWrite", Effect.die))
      }).pipe(transaction(sql, "SetAccountFilesQuota")),

    RecordImageTokenCount: ({ userId, sha256, kind, modelKey, detail, tokens }) =>
      sql`INSERT INTO image_token_counts ${sql.insert({
        owner_user_id: userId,
        sha256,
        kind,
        model_key: modelKey,
        detail,
        tokens,
        counted_at: Date.now()
      })} ON CONFLICT DO UPDATE SET tokens = excluded.tokens, counted_at = excluded.counted_at`.pipe(
        Effect.asVoid,
        transaction(sql, "RecordImageTokenCount")
      ),

    RecordImageTokenSample: ({ userId, connectionId, modelKey, images, pixels, tokens, source }) =>
      Effect.gen(function* () {
        const [owned] = yield* sql<{ id: string }>`
          SELECT id FROM connections WHERE id = ${connectionId} AND owner_user_id = ${userId}`
        if (!owned) return
        yield* sql`INSERT INTO image_token_samples ${sql.insert({
          owner_user_id: userId,
          connection_id: connectionId,
          model_key: modelKey,
          images,
          pixels,
          tokens,
          source,
          created_at: Date.now()
        })}`
        yield* sql`DELETE FROM image_token_samples WHERE owner_user_id = ${userId}
          AND connection_id = ${connectionId} AND model_key = ${modelKey}
          AND id NOT IN (SELECT id FROM image_token_samples WHERE owner_user_id = ${userId}
            AND connection_id = ${connectionId} AND model_key = ${modelKey} ORDER BY id DESC LIMIT 20)`
      }).pipe(transaction(sql, "RecordImageTokenSample")),

    OpenLlmRequest: ({ userId, request }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, request.connectionId)
        const admission = yield* admitRequest(sql, userId, request)
        if (!admission.allowed) return false
        // The database also checks that the chat is this user's and the model is this
        // connection's (schema/providers.ts).
        yield* sql`INSERT INTO llm_requests ${sql.insert({
          id: request.id,
          owner_user_id: userId,
          connection_id: request.connectionId,
          model_id: request.modelId,
          chat_id: request.chatId,
          rollout_id: request.rolloutId,
          version_id: request.versionId,
          purpose: request.purpose,
          api: request.api,
          provider: request.provider,
          model_key: request.modelKey,
          status: "running",
          summary_stage_token: request.summaryStageToken ?? null,
          backfill_id: admission.backfillId,
          reserved_tokens: admission.backfillId ? request.reservation!.tokens : null,
          reserved_cost: admission.backfillId ? request.reservation!.cost : null,
          reserved_currency: admission.backfillId ? request.reservation!.currency : null,
          started_at: request.startedAt
        })}`
        return true
      }).pipe(transaction(sql, "OpenLlmRequest")),

    CloseLlmRequest: ({ userId, request }) =>
      Effect.gen(function* () {
        const { counts, cost } = request
        const rows = yield* sql`UPDATE llm_requests SET ${sql.update({
          cache_identity_json: request.cacheIdentity == null ? null : JSON.stringify(request.cacheIdentity),
          cache_stagger_json: request.cacheStagger == null ? null : JSON.stringify(request.cacheStagger),
          status: request.status,
          ended_at: request.endedAt,
          first_token_at: request.firstTokenAt,
          first_reasoning_at: request.firstReasoningAt ?? null,
          first_reply_at: request.firstReplyAt ?? null,
          response_model: request.responseModel,
          upstream: request.upstream,
          finish_reason: request.finishReason ?? null,
          native_finish_reason: request.nativeFinishReason ?? null,
          estimated_input: request.textEstimate?.tokens ?? null,
          input_tokenizer: request.textEstimate?.tokenizer ?? null,
          input_uncached: counts.inputUncached,
          cache_read: counts.cacheRead,
          cache_write: counts.cacheWrite,
          cache_write_long: counts.cacheWriteLong,
          output: counts.output,
          reasoning: counts.reasoning,
          reasoning_estimated: request.reasoningEstimated === true && counts.reasoning !== null ? 1 : 0,
          usage_source: request.usageSource,
          raw_usage_json: request.rawUsage === null ? null : JSON.stringify(request.rawUsage),
          reported_cost: request.reportedCost,
          cost: cost?.amount ?? null,
          cost_currency: cost?.currency ?? null,
          cost_formula: cost?.formula ?? null,
          // A provider-reported charge is the provider's, never priced from rates here.
          cost_rates_json: cost?.rates === undefined || cost.formula === "reported" ? null : JSON.stringify(cost.rates),
          route_json: request.route == null ? null : JSON.stringify(request.route),
          error_json: request.error === null ? null : JSON.stringify(request.error)
        })}
        WHERE id = ${request.id} AND owner_user_id = ${userId} AND status = 'running' RETURNING id`
        if (rows.length === 0) return yield* new NotFound({ entity: "running request", id: request.id })
        if (request.summaryResponse !== undefined)
          yield* sql`INSERT INTO summary_responses(request_id,rollout_id,response)
            SELECT id,rollout_id,${request.summaryResponse} FROM llm_requests
            WHERE id=${request.id} AND owner_user_id=${userId} AND rollout_id IS NOT NULL
              AND purpose IN ('summarize','condense')`
      }).pipe(transaction(sql, "CloseLlmRequest")),

    InterruptRunningLlmRequests: () =>
      sql`UPDATE llm_requests SET status = 'interrupted', ended_at = ${Date.now()}
          WHERE status = 'running' RETURNING id`.pipe(
        Effect.map((rows) => ({ interrupted: rows.length })),
        transaction(sql, "InterruptRunningLlmRequests")
      )
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
  return handlers
})
