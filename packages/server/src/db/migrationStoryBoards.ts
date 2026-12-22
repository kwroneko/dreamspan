// Story map documents (spec/BOARDS.md, ARCHITECTURE.md "Story maps"). Which of them a branch has, and
// at which message, are `board.*` state events; a document is kept once per chat under the SHA-256 of
// its canonical JSON, so moving back to an earlier drawing stores nothing.

export const storyBoardsMigration = [
  `CREATE TABLE story_boards (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    id TEXT NOT NULL CHECK (length(id) = 64),
    byte_size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    doc_json TEXT NOT NULL CHECK (json_valid(doc_json)),
    PRIMARY KEY (chat_id, id)
  ) STRICT`,
  `CREATE TRIGGER story_boards_fixed BEFORE UPDATE ON story_boards
    BEGIN SELECT RAISE(ABORT, 'a story map document never changes'); END`
]
