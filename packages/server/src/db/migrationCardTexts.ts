// 0042_card_texts (DESIGN §2.1 [D], owner 2026-11-30; ARCHITECTURE §5 "Characters"): the text
// of each card's head revision that the library's search can look in besides the names, one row
// per card, with a trigram full-text index over it, so a search finds words anywhere in a part
// (not only at a word's start) in thousands of cards without reading their documents. The rows
// follow the card's head: written when its library entry is made or moves to another revision,
// removed with the entry. Existing cards are filled in here. Only the parts "In:" offers are
// kept: not example messages, greetings beyond the first, prompts or the lorebook.
// A recorded migration never changes: these texts are frozen here.

/** A part's text: a string field as it is, anything else (absent, a number, an object) empty. */
const field = (doc: string, path: string) =>
  `CASE WHEN json_type(${doc}, '$.${path}') = 'text' THEN json_extract(${doc}, '$.${path}') ELSE '' END`

/** The card's tags, its string ones joined by ", ". */
const tags = (doc: string) =>
  `coalesce((SELECT group_concat(value, ', ') FROM json_each(${doc}, '$.tags') WHERE type = 'text'), '')`

const COLUMNS = "entity_id, owner_user_id, description, personality, scenario, first_mes, creator_notes, tags"

const VALUES = `e.id, e.owner_user_id, ${field("r.doc_json", "description")}, ${field("r.doc_json", "personality")},
    ${field("r.doc_json", "scenario")}, ${field("r.doc_json", "first_mes")}, ${field("r.doc_json", "creator_notes")},
    ${tags("r.doc_json")}`

/** The row of the card entry NEW names; none when its entity isn't a card. */
const rowOfNew = `SELECT ${VALUES}
  FROM entities e JOIN entity_revisions r ON r.id = NEW.head_revision_id
  WHERE e.id = NEW.entity_id AND e.kind = 'card'`

export const cardTextsMigration: ReadonlyArray<string> = [
  `CREATE TABLE card_texts (
    seq INTEGER PRIMARY KEY,
    entity_id TEXT NOT NULL UNIQUE REFERENCES entities(id) ON DELETE CASCADE,
    owner_user_id TEXT NOT NULL REFERENCES users(id),
    description TEXT NOT NULL,
    personality TEXT NOT NULL,
    scenario TEXT NOT NULL,
    first_mes TEXT NOT NULL,
    creator_notes TEXT NOT NULL,
    tags TEXT NOT NULL
  ) STRICT`,
  `CREATE INDEX card_texts_owner ON card_texts(owner_user_id)`,
  // Trigram: any three characters in a row are a token, so a query is found anywhere in a
  // part, ignoring case; shorter queries are matched without the index (db/cardTextSearch.ts).
  `CREATE VIRTUAL TABLE card_texts_fts USING fts5(
    description, personality, scenario, first_mes, creator_notes, tags,
    content='card_texts', content_rowid='seq', tokenize='trigram'
  )`,
  `CREATE TRIGGER card_texts_fts_insert AFTER INSERT ON card_texts BEGIN
    INSERT INTO card_texts_fts (rowid, description, personality, scenario, first_mes, creator_notes, tags)
      VALUES (NEW.seq, NEW.description, NEW.personality, NEW.scenario, NEW.first_mes, NEW.creator_notes, NEW.tags);
  END`,
  `CREATE TRIGGER card_texts_fts_delete AFTER DELETE ON card_texts BEGIN
    INSERT INTO card_texts_fts (card_texts_fts, rowid, description, personality, scenario, first_mes, creator_notes, tags)
      VALUES ('delete', OLD.seq, OLD.description, OLD.personality, OLD.scenario, OLD.first_mes, OLD.creator_notes, OLD.tags);
  END`,
  `CREATE TRIGGER card_texts_fts_update AFTER UPDATE ON card_texts BEGIN
    INSERT INTO card_texts_fts (card_texts_fts, rowid, description, personality, scenario, first_mes, creator_notes, tags)
      VALUES ('delete', OLD.seq, OLD.description, OLD.personality, OLD.scenario, OLD.first_mes, OLD.creator_notes, OLD.tags);
    INSERT INTO card_texts_fts (rowid, description, personality, scenario, first_mes, creator_notes, tags)
      VALUES (NEW.seq, NEW.description, NEW.personality, NEW.scenario, NEW.first_mes, NEW.creator_notes, NEW.tags);
  END`,
  `CREATE TRIGGER card_texts_ref_insert AFTER INSERT ON entity_refs BEGIN
    DELETE FROM card_texts WHERE entity_id = NEW.entity_id;
    INSERT INTO card_texts (${COLUMNS}) ${rowOfNew};
  END`,
  `CREATE TRIGGER card_texts_ref_head AFTER UPDATE OF head_revision_id ON entity_refs
    WHEN NEW.head_revision_id IS NOT OLD.head_revision_id BEGIN
    DELETE FROM card_texts WHERE entity_id = OLD.entity_id;
    INSERT INTO card_texts (${COLUMNS}) ${rowOfNew};
  END`,
  `CREATE TRIGGER card_texts_ref_delete AFTER DELETE ON entity_refs BEGIN
    DELETE FROM card_texts WHERE entity_id = OLD.entity_id;
  END`,
  `INSERT INTO card_texts (${COLUMNS}) SELECT ${VALUES}
    FROM entity_refs x JOIN entities e ON e.id = x.entity_id JOIN entity_revisions r ON r.id = x.head_revision_id
    WHERE e.kind = 'card'`
]
