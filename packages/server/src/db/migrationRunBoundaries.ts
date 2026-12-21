// A combined transcript uses the preceding rpStage marker. A standalone transcript
// belongs to its one recorded stage. Never index provider payloads or tool results.
const project = (source: string) => `INSERT INTO run_boundaries
  SELECT r.chat_id, r.id, m.ordinal,
    CASE WHEN m.marker IS NULL THEN NULL
      WHEN json_extract(p.transcript_json, '$[' || m.marker || '].kind') = 'reply' THEN ''
      ELSE json_extract(p.transcript_json, '$[' || m.marker || '].stageId') END,
    m.id, m.notes, m.excerpt
  FROM (
    SELECT p.rollout_id, j.key AS ordinal, j.value->>'role' AS role, j.value->>'id' AS id,
      j.value->'noteInputs' AS notes,
      CASE WHEN j.value->>'prefixBound' IS NOT 1 AND j.value->'nativeCompaction' IS NULL
        THEN substr(trim(j.value->>'content'), 1, 241) END AS excerpt,
      max(CASE WHEN j.value->>'role'='rpStage' THEN j.key END)
        OVER (PARTITION BY p.rollout_id ORDER BY j.key) AS marker
    FROM (${source}) wanted
    CROSS JOIN rollout_payloads p ON p.rollout_id=wanted.rollout_id
    CROSS JOIN json_each(p.transcript_json) j
    WHERE instr(p.transcript_json, '"rpCompaction"') > 0
      AND j.type='object' AND j.value->>'role' IN ('rpStage','rpCompaction')
  ) m
  CROSS JOIN rollouts r ON r.id=m.rollout_id
  CROSS JOIN rollout_payloads p ON p.rollout_id=r.id
  WHERE m.role='rpCompaction' AND m.id IS NOT NULL`

const current = project(`SELECT r.id AS rollout_id FROM rollouts r
  JOIN chats c ON c.id=r.chat_id WHERE r.id=NEW.rollout_id AND c.kind='rp'`)

export const runBoundariesMigration = [
  `CREATE TABLE run_boundaries (
    chat_id TEXT NOT NULL,
    rollout_id TEXT NOT NULL REFERENCES rollout_payloads(rollout_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    stage_id TEXT,
    event_id TEXT NOT NULL,
    note_ids_json TEXT,
    excerpt TEXT,
    PRIMARY KEY (rollout_id, ordinal)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX run_boundaries_chat ON run_boundaries(chat_id, stage_id, rollout_id)`,
  // Only existing persistent story attempts can have relevant markers.
  project("SELECT DISTINCT rollout_id FROM stage_rollouts WHERE continuity='persistent'"),
  `CREATE TRIGGER run_boundaries_insert AFTER INSERT ON rollout_payloads
    WHEN instr(NEW.transcript_json, '"rpCompaction"') > 0
    BEGIN ${current}; END`,
  `CREATE TRIGGER run_boundaries_update AFTER UPDATE OF transcript_json ON rollout_payloads
    WHEN instr(NEW.transcript_json, '"rpCompaction"') > 0
      OR EXISTS (SELECT 1 FROM run_boundaries WHERE rollout_id=NEW.rollout_id)
    BEGIN
      DELETE FROM run_boundaries WHERE rollout_id=NEW.rollout_id;
      ${current};
    END`
]
