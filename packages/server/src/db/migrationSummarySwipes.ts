// 0040_summary_swipes (lcm-swipes, owner 2026-11-30; spec/LCM-SWIPES.md): a summary's revisions
// become swipes, as a message's versions are. The summary the user sees is a swipe group: the
// original row and every row written again from it over the same level, range and view. A
// branch picks one row of the group with a `summary_swipe` override; a row added to a group
// from now on is used only where a branch picked it (`swipe_pinned`), so a swipe landing in one
// branch never changes another's layer. An edit of a swipe the user wrote is an amendment: a
// revision naming that swipe (`amends_revision_id`), placed in the branch by `summary_replace`.
//
// Existing data maps without loss: every revision stays a swipe of its own, rows already
// written again join their source's group unpinned (so every branch's layer selects exactly
// what it selected before), and no override, request or draft moves. The texts are frozen
// here: a recorded migration never changes.

const sameRange = (a: string, b: string) =>
  `${a}.level = ${b}.level AND ${a}.first_slot_id = ${b}.first_slot_id AND ${a}.last_slot_id = ${b}.last_slot_id
    AND ${a}.audience_json IS ${b}.audience_json`

const SWIPE_ROW = `('complete', 'truncated', 'superseded')`

const immutable = `CREATE TRIGGER summaries_immutable BEFORE UPDATE ON summaries WHEN
    (OLD.sealed = 1 AND NEW.sealed <> 1) OR NEW.id IS NOT OLD.id OR NEW.chat_id IS NOT OLD.chat_id OR NEW.level IS NOT OLD.level OR
    NEW.first_slot_id IS NOT OLD.first_slot_id OR NEW.last_slot_id IS NOT OLD.last_slot_id OR
    NEW.slot_count IS NOT OLD.slot_count OR NEW.audience_json IS NOT OLD.audience_json OR
    NEW.rollout_id IS NOT OLD.rollout_id OR NEW.error_json IS NOT OLD.error_json OR
    NEW.batch_id IS NOT OLD.batch_id OR NEW.created_at IS NOT OLD.created_at OR NEW.images_json IS NOT OLD.images_json OR
    NEW.swipe_of IS NOT OLD.swipe_of OR NEW.swipe_pinned IS NOT OLD.swipe_pinned OR
    (NEW.status IS NOT OLD.status AND NEW.status <> 'superseded')
    BEGIN SELECT RAISE(ABORT, 'only summary selection, supersession and row version can change'); END`

const swipeTarget = (row: string) => `${row}.kind = 'summary_swipe' AND (NOT EXISTS (
      SELECT 1 FROM summaries s WHERE s.id = ${row}.target_id AND s.chat_id = ${row}.chat_id
        AND s.first_slot_id = ${row}.slot_id AND s.swipe_of IS NULL)
    OR NOT EXISTS (SELECT 1 FROM summaries v WHERE v.id = ${row}.value_id AND v.chat_id = ${row}.chat_id
        AND coalesce(v.swipe_of, v.id) = ${row}.target_id))`

const replaceTarget = (row: string) => `${row}.kind = 'summary_replace' AND (NOT EXISTS (
      SELECT 1 FROM summary_revisions r JOIN summaries s ON s.id = r.summary_id
      WHERE r.id = ${row}.target_id AND r.amends_revision_id IS NULL AND s.chat_id = ${row}.chat_id
        AND s.first_slot_id = ${row}.slot_id)
    OR NOT EXISTS (SELECT 1 FROM summary_revisions a WHERE a.id = ${row}.value_id AND a.amends_revision_id = ${row}.target_id))`

export const summarySwipesMigration: ReadonlyArray<string> = [
  `ALTER TABLE summaries ADD COLUMN swipe_of TEXT REFERENCES summaries(id)`,
  `ALTER TABLE summaries ADD COLUMN swipe_pinned INTEGER NOT NULL DEFAULT 0 CHECK (swipe_pinned IN (0, 1))`,
  `ALTER TABLE summary_revisions ADD COLUMN amends_revision_id TEXT REFERENCES summary_revisions(id)`,
  `CREATE INDEX summaries_swipe_of ON summaries(swipe_of) WHERE swipe_of IS NOT NULL`,
  `CREATE INDEX summary_revisions_amends ON summary_revisions(amends_revision_id) WHERE amends_revision_id IS NOT NULL`,
  // Rows written again over the same range join the group of the first row of their line.
  "DROP TRIGGER summaries_immutable",
  `WITH RECURSIVE link(result, source) AS (
      SELECT j.result_summary_id, j.source_summary_id FROM summarization_jobs j
        JOIN summaries r ON r.id = j.result_summary_id JOIN summaries s ON s.id = j.source_summary_id
      WHERE j.status = 'complete' AND r.id <> s.id AND r.chat_id = s.chat_id AND ${sameRange("r", "s")}
        AND r.status IN ${SWIPE_ROW} AND s.status IN ${SWIPE_ROW}
    ), up(id, root, depth) AS (
      SELECT result, source, 1 FROM link
      UNION SELECT up.id, link.source, up.depth + 1 FROM up JOIN link ON link.result = up.root WHERE up.depth < 4096
    )
    UPDATE summaries SET swipe_of = (SELECT root FROM up WHERE up.id = summaries.id ORDER BY depth DESC LIMIT 1)
    WHERE id IN (SELECT result FROM link)`,
  immutable,
  // A row joins only the group of a root over its own range, in its chat.
  `CREATE TRIGGER summaries_swipe_group BEFORE INSERT ON summaries WHEN NEW.swipe_of IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM summaries g WHERE g.id = NEW.swipe_of AND g.chat_id = NEW.chat_id AND g.swipe_of IS NULL
        AND ${sameRange("g", "NEW")})
    BEGIN SELECT RAISE(ABORT, 'a summary swipe belongs to a summary over its own range'); END`,
  `CREATE TRIGGER summary_revisions_amends BEFORE INSERT ON summary_revisions WHEN NEW.amends_revision_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM summary_revisions r WHERE r.id = NEW.amends_revision_id AND r.summary_id = NEW.summary_id
        AND r.amends_revision_id IS NULL)
    BEGIN SELECT RAISE(ABORT, 'an amendment names a swipe of its own summary'); END`,
  `CREATE TRIGGER fork_overrides_summary_swipe BEFORE INSERT ON fork_overrides WHEN ${swipeTarget("NEW")}
    BEGIN SELECT RAISE(ABORT, 'a summary swipe pick names a row of its own group'); END`,
  `CREATE TRIGGER fork_overrides_summary_swipe_update BEFORE UPDATE OF value_id, target_id ON fork_overrides WHEN ${swipeTarget("NEW")}
    BEGIN SELECT RAISE(ABORT, 'a summary swipe pick names a row of its own group'); END`,
  `CREATE TRIGGER fork_overrides_summary_replace BEFORE INSERT ON fork_overrides WHEN ${replaceTarget("NEW")}
    BEGIN SELECT RAISE(ABORT, 'a summary amendment stands in for its own swipe'); END`,
  `CREATE TRIGGER fork_overrides_summary_replace_update BEFORE UPDATE OF value_id, target_id ON fork_overrides WHEN ${replaceTarget("NEW")}
    BEGIN SELECT RAISE(ABORT, 'a summary amendment stands in for its own swipe'); END`
]

// 0041_summary_replace_cleared: a branch's `summary_replace` may name no amendment (NULL), so
// the swipe shows its own text there again. An Undo of a Search and replace writes it when the
// swipe's text before the change was the swipe itself; readers already take NULL as the swipe.
// Frozen like 0040's texts.
const replaceTargetOrCleared = (row: string) => `${row}.kind = 'summary_replace' AND (NOT EXISTS (
      SELECT 1 FROM summary_revisions r JOIN summaries s ON s.id = r.summary_id
      WHERE r.id = ${row}.target_id AND r.amends_revision_id IS NULL AND s.chat_id = ${row}.chat_id
        AND s.first_slot_id = ${row}.slot_id)
    OR (${row}.value_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM summary_revisions a WHERE a.id = ${row}.value_id AND a.amends_revision_id = ${row}.target_id)))`

export const summaryReplaceClearedMigration: ReadonlyArray<string> = [
  "DROP TRIGGER fork_overrides_summary_replace",
  "DROP TRIGGER fork_overrides_summary_replace_update",
  `CREATE TRIGGER fork_overrides_summary_replace BEFORE INSERT ON fork_overrides WHEN ${replaceTargetOrCleared("NEW")}
    BEGIN SELECT RAISE(ABORT, 'a summary amendment stands in for its own swipe'); END`,
  `CREATE TRIGGER fork_overrides_summary_replace_update BEFORE UPDATE OF value_id, target_id ON fork_overrides WHEN ${replaceTargetOrCleared("NEW")}
    BEGIN SELECT RAISE(ABORT, 'a summary amendment stands in for its own swipe'); END`
]
