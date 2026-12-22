// Stored JavaScript functions (spec/JAVASCRIPT.md §9, ARCHITECTURE.md "Stored JavaScript functions").
// `js_functions` is a function's identity: a chat's own, whose names and current revisions are
// branch state (`function.*` events, @dreamspan/shared/state.ts), or, with no chat, an entry of the
// user's library, whose name and current revision are here. `js_function_revisions` never change.

export const storedFunctionsMigration = [
  `CREATE TABLE js_functions (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id),
    -- The chat it belongs to; NULL: the owner's library.
    chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    -- The library's current revision. A chat's differ by branch, so theirs are state events.
    head_revision_id TEXT REFERENCES js_function_revisions(id) DEFERRABLE INITIALLY DEFERRED,
    archived_at INTEGER,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((chat_id IS NULL) = (head_revision_id IS NOT NULL)),
    CHECK (chat_id IS NULL OR (archived_at IS NULL AND deleted_at IS NULL))
  ) STRICT`,
  `CREATE UNIQUE INDEX js_functions_library_name ON js_functions(owner_user_id, name)
    WHERE chat_id IS NULL AND deleted_at IS NULL`,
  `CREATE INDEX js_functions_owner ON js_functions(owner_user_id, chat_id)`,
  `CREATE INDEX js_functions_chat ON js_functions(chat_id)`,
  `CREATE INDEX js_functions_head ON js_functions(head_revision_id)`,
  // Metadata before the source, so a list never reads a source's overflow pages.
  `CREATE TABLE js_function_revisions (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    function_id TEXT NOT NULL REFERENCES js_functions(id) ON DELETE CASCADE,
    parent_revision_id TEXT REFERENCES js_function_revisions(id) ON DELETE SET NULL,
    -- Copied from another function's revision: published from a chat, or duplicated.
    copied_from_revision_id TEXT REFERENCES js_function_revisions(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    group_name TEXT,
    parameters_json TEXT NOT NULL CHECK (json_valid(parameters_json)),
    result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
    requires_json TEXT CHECK (requires_json IS NULL OR json_valid(requires_json)),
    uses_json TEXT NOT NULL CHECK (json_valid(uses_json)),
    source_bytes INTEGER NOT NULL,
    origin TEXT NOT NULL,
    -- An agent's: \`<rollout>:<tool call>\`.
    origin_ref TEXT,
    message TEXT,
    created_at INTEGER NOT NULL,
    body TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX js_function_revisions_function ON js_function_revisions(function_id, seq)`,
  `CREATE INDEX js_function_revisions_parent ON js_function_revisions(parent_revision_id)`,
  `CREATE INDEX js_function_revisions_copied ON js_function_revisions(copied_from_revision_id)`,
  `CREATE TRIGGER js_function_chat_owner BEFORE INSERT ON js_functions
    WHEN NEW.chat_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chats WHERE id = NEW.chat_id AND owner_user_id = NEW.owner_user_id)
    BEGIN SELECT RAISE(ABORT, 'a function belongs to its chat''s owner'); END`,
  `CREATE TRIGGER js_functions_fixed BEFORE UPDATE OF id, owner_user_id, chat_id ON js_functions
    WHEN NEW.id IS NOT OLD.id OR NEW.owner_user_id IS NOT OLD.owner_user_id OR NEW.chat_id IS NOT OLD.chat_id
    BEGIN SELECT RAISE(ABORT, 'a function never moves'); END`,
  // The head is inserted after its function; from then on it can only be one of its own revisions.
  `CREATE TRIGGER js_functions_head_own BEFORE UPDATE OF head_revision_id ON js_functions
    WHEN NOT EXISTS (SELECT 1 FROM js_function_revisions WHERE id = NEW.head_revision_id AND function_id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'a function''s current revision is one of its own'); END`,
  `CREATE TRIGGER js_function_revision_parent BEFORE INSERT ON js_function_revisions
    WHEN (NEW.parent_revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM js_function_revisions
        WHERE id = NEW.parent_revision_id AND function_id = NEW.function_id))
      OR EXISTS (SELECT 1 FROM js_functions WHERE head_revision_id = NEW.id AND id <> NEW.function_id)
    BEGIN SELECT RAISE(ABORT, 'a function''s revisions are its own'); END`,
  // Deleting a revision's parent or original may clear those two links, and nothing else.
  `CREATE TRIGGER js_function_revisions_fixed BEFORE UPDATE ON js_function_revisions
    WHEN NEW.seq IS NOT OLD.seq OR NEW.id IS NOT OLD.id OR NEW.function_id IS NOT OLD.function_id
      OR (NEW.parent_revision_id IS NOT NULL AND NEW.parent_revision_id IS NOT OLD.parent_revision_id)
      OR (NEW.copied_from_revision_id IS NOT NULL AND NEW.copied_from_revision_id IS NOT OLD.copied_from_revision_id)
      OR NEW.name IS NOT OLD.name OR NEW.description IS NOT OLD.description OR NEW.group_name IS NOT OLD.group_name
      OR NEW.parameters_json IS NOT OLD.parameters_json OR NEW.result_json IS NOT OLD.result_json
      OR NEW.requires_json IS NOT OLD.requires_json OR NEW.uses_json IS NOT OLD.uses_json
      OR NEW.source_bytes IS NOT OLD.source_bytes OR NEW.origin IS NOT OLD.origin
      OR NEW.origin_ref IS NOT OLD.origin_ref OR NEW.message IS NOT OLD.message
      OR NEW.created_at IS NOT OLD.created_at OR NEW.body IS NOT OLD.body
    BEGIN SELECT RAISE(ABORT, 'a function revision never changes'); END`
]
