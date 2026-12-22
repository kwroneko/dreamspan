// Migration 0063_script_details (spec/JAVASCRIPT.md §§4, 7–9): what Steps shows of a script beside
// its journal (0061). New tables only; no existing row is read or changed.
//
// A function use names its function and exact revision without a foreign key: purging a function
// takes its source, and what a script ran stays on record.
export const scriptDetailsMigration: ReadonlyArray<string> = [
  `CREATE TABLE script_details (
    script_id TEXT PRIMARY KEY REFERENCES script_runs(id) ON DELETE CASCADE,
    logs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(logs_json) = 'array'),
    logs_truncated INTEGER NOT NULL DEFAULT 0 CHECK (logs_truncated IN (0, 1)),
    -- As of the script's end. Changes published later are script_scratch_outcomes.
    scratch_json TEXT CHECK (scratch_json IS NULL OR json_type(scratch_json) = 'object'),
    functions_truncated INTEGER NOT NULL DEFAULT 0 CHECK (functions_truncated IN (0, 1))
  ) STRICT`,
  `CREATE TABLE script_scratch_outcomes (
    script_id TEXT PRIMARY KEY REFERENCES script_runs(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK (outcome IN ('committed', 'discarded')),
    discarded TEXT CHECK (discarded IS NULL OR outcome = 'discarded'),
    created_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE script_scratch_resets (
    script_id TEXT NOT NULL REFERENCES script_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    reason TEXT NOT NULL,
    keys INTEGER CHECK (keys IS NULL OR keys >= 0),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (script_id, seq)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE script_function_uses (
    script_id TEXT NOT NULL REFERENCES script_runs(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    parent_ordinal INTEGER CHECK (parent_ordinal IS NULL OR parent_ordinal < ordinal),
    depth INTEGER NOT NULL CHECK (depth BETWEEN 1 AND 8),
    name TEXT NOT NULL,
    function_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
    error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
    calls_before INTEGER NOT NULL CHECK (calls_before >= 0),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    PRIMARY KEY (script_id, ordinal),
    FOREIGN KEY (script_id, parent_ordinal) REFERENCES script_function_uses(script_id, ordinal) ON DELETE CASCADE,
    CHECK ((parent_ordinal IS NULL) = (depth = 1)),
    CHECK ((status = 'running') = (ended_at IS NULL))
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX script_function_uses_parent ON script_function_uses(script_id, parent_ordinal)`,
  // Which function's code made a tool call. A call without a row was made by the script's own code.
  `CREATE TABLE script_call_functions (
    script_id TEXT NOT NULL,
    call_ordinal INTEGER NOT NULL,
    use_ordinal INTEGER NOT NULL,
    PRIMARY KEY (script_id, call_ordinal),
    FOREIGN KEY (script_id, call_ordinal) REFERENCES script_calls(script_id, ordinal) ON DELETE CASCADE,
    FOREIGN KEY (script_id, use_ordinal) REFERENCES script_function_uses(script_id, ordinal) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX script_call_functions_use ON script_call_functions(script_id, use_ordinal)`,
  // Like the journal, a record of what happened: fixed once its script or frame has ended.
  `CREATE TRIGGER script_details_final BEFORE UPDATE ON script_details
    WHEN NEW.script_id IS NOT OLD.script_id
      OR (SELECT status FROM script_runs WHERE id = OLD.script_id) IS NOT 'running'
    BEGIN SELECT RAISE(ABORT, 'an ended script''s details are a record'); END`,
  `CREATE TRIGGER script_scratch_outcomes_final BEFORE UPDATE ON script_scratch_outcomes
    BEGIN SELECT RAISE(ABORT, 'a scratch outcome is a record'); END`,
  `CREATE TRIGGER script_scratch_resets_final BEFORE UPDATE ON script_scratch_resets
    BEGIN SELECT RAISE(ABORT, 'a scratch reset is a record'); END`,
  `CREATE TRIGGER script_function_uses_final BEFORE UPDATE ON script_function_uses WHEN OLD.ended_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'an ended function call is a record'); END`,
  `CREATE TRIGGER script_function_uses_identity BEFORE UPDATE OF script_id, ordinal, parent_ordinal, depth, name, function_id, revision_id, calls_before, started_at ON script_function_uses
    BEGIN SELECT RAISE(ABORT, 'a function call keeps its identity and revision'); END`,
  `CREATE TRIGGER script_call_functions_final BEFORE UPDATE ON script_call_functions
    BEGIN SELECT RAISE(ABORT, 'a call keeps the function that made it'); END`
]
