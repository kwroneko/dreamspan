// Migration 0044: optional encrypted connection access token + generic discount-router
// RouteGuard vetting/passive telemetry & daily probe spend tables (spec/UNOROUTER.md §2.2).
export const discountRouterMigration: ReadonlyArray<string> = [
  `ALTER TABLE connections ADD COLUMN access_token_enc BLOB`,
  `ALTER TABLE connections ADD COLUMN access_token_hint TEXT`,
  `CREATE TABLE route_guard_entries (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    model_key TEXT NOT NULL,
    route_id TEXT NOT NULL,
    supplier_key TEXT,
    verdict TEXT NOT NULL CHECK (verdict IN ('good','extra_tokens','no_cache','fake_cache','ignores_system','billing','error','unknown')),
    reason TEXT,
    obedience_json TEXT CHECK (obedience_json IS NULL OR json_valid(obedience_json)),
    cache_probe_json TEXT CHECK (cache_probe_json IS NULL OR json_valid(cache_probe_json)),
    passive_json TEXT NOT NULL CHECK (json_valid(passive_json)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, connection_id, model_key, route_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX route_guard_entries_conn_model ON route_guard_entries(user_id, connection_id, model_key)`,
  `CREATE INDEX route_guard_entries_supplier ON route_guard_entries(user_id, connection_id, supplier_key) WHERE supplier_key IS NOT NULL`,
  `CREATE TABLE route_guard_spend (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    day_utc TEXT NOT NULL,
    small_probes INTEGER NOT NULL DEFAULT 0,
    full_probes INTEGER NOT NULL DEFAULT 0,
    spend_usd_micros INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, connection_id, day_utc)
  ) STRICT, WITHOUT ROWID`
]
