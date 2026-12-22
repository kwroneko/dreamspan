// Migration 0061_script_journal (spec/JAVASCRIPT.md §7): one row per `run_js` call and one per tool
// call its code made. New tables only; no existing row is read or changed.
//
// `call_id` keeps its value when a version is resumed, edited or partly swiped, as a receipt's
// call id does, so it is unique within a script and not across them. Bodies are stored once per
// chat by content hash, and go with the chat; rollouts are only ever deleted with their chat.
export const scriptJournalMigration: ReadonlyArray<string> = [
  `CREATE TABLE script_payloads (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    hash TEXT NOT NULL CHECK (length(hash) = 64),
    json TEXT NOT NULL CHECK (json_valid(json)),
    PRIMARY KEY (chat_id, hash)
  ) STRICT`,
  `CREATE TABLE script_runs (
    id TEXT PRIMARY KEY,
    rollout_id TEXT NOT NULL REFERENCES rollouts(id) ON DELETE CASCADE,
    source_script_id TEXT REFERENCES script_runs(id) ON DELETE SET NULL,
    outer_call_id TEXT NOT NULL CHECK (outer_call_id <> ''),
    scope TEXT CHECK (scope IS NULL OR scope <> ''),
    receipt_id TEXT NOT NULL,
    api_version TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    source_bytes INTEGER NOT NULL CHECK (source_bytes >= 0),
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'stopped', 'interrupted')),
    starts INTEGER NOT NULL DEFAULT 1 CHECK (starts >= 1),
    result_hash TEXT,
    is_error INTEGER NOT NULL DEFAULT 0 CHECK (is_error IN (0, 1)),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    media_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(media_json) = 'array'),
    counters_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(counters_json) = 'object'),
    retained_bytes INTEGER NOT NULL DEFAULT 0 CHECK (retained_bytes >= 0),
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    UNIQUE (rollout_id, receipt_id),
    CHECK ((status = 'running') = (ended_at IS NULL)),
    CHECK ((status = 'running') = (result_hash IS NULL))
  ) STRICT`,
  `CREATE INDEX script_runs_source ON script_runs(source_script_id) WHERE source_script_id IS NOT NULL`,
  `CREATE INDEX script_runs_open ON script_runs(rollout_id) WHERE status = 'running'`,
  `CREATE TABLE script_calls (
    script_id TEXT NOT NULL REFERENCES script_runs(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    call_id TEXT NOT NULL CHECK (substr(call_id, 1, 5) = 'dsjs_'),
    receipt_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    recovery TEXT NOT NULL CHECK (recovery IN ('read', 'receipted', 'mcp', 'external')),
    status TEXT NOT NULL
      CHECK (status IN ('issued', 'dispatched', 'completed', 'failed', 'refused', 'cancelled', 'unknown')),
    digest TEXT NOT NULL,
    args_hash TEXT,
    args_bytes INTEGER NOT NULL CHECK (args_bytes >= 0),
    output_hash TEXT,
    truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    media_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(media_json) = 'array'),
    loads_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(loads_json) = 'array'),
    issued_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    ended_at INTEGER,
    PRIMARY KEY (script_id, ordinal),
    UNIQUE (script_id, call_id),
    CHECK ((status IN ('issued', 'dispatched')) = (ended_at IS NULL)),
    CHECK (status <> 'issued' OR dispatched_at IS NULL),
    CHECK (status NOT IN ('dispatched', 'completed', 'unknown') OR dispatched_at IS NOT NULL)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX script_calls_call ON script_calls(call_id)`,
  // A record is what happened: identity never changes, and an ended row is never reopened.
  `CREATE TRIGGER script_runs_final BEFORE UPDATE ON script_runs
    WHEN OLD.status <> 'running' AND NEW.source_script_id IS OLD.source_script_id
    BEGIN SELECT RAISE(ABORT, 'an ended script is a record'); END`,
  `CREATE TRIGGER script_runs_identity BEFORE UPDATE OF id, rollout_id, outer_call_id, scope, receipt_id, source_hash, api_version ON script_runs
    BEGIN SELECT RAISE(ABORT, 'a script keeps its identity and source'); END`,
  `CREATE TRIGGER script_calls_final BEFORE UPDATE ON script_calls WHEN OLD.ended_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'an ended script call is a record'); END`,
  `CREATE TRIGGER script_calls_identity BEFORE UPDATE OF script_id, ordinal, call_id, receipt_id, tool, recovery, digest, args_hash, issued_at ON script_calls
    BEGIN SELECT RAISE(ABORT, 'a script call keeps its identity and arguments'); END`
]
