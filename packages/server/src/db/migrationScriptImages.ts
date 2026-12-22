// Migration 0064_script_images (spec/JAVASCRIPT.md §§4, 7): the images a script chose for its result,
// so a recorded result can be given again with them.
//
// A row says which image was chosen, and which of the script's calls gave it. It holds nothing: the
// bytes stay in media_assets under whatever held them already (rollout_media for a tool's own images,
// the account's reference for one of its library), and go when that does. `media_id` is null for an
// image that couldn't be saved or whose file is gone, and is never set again.
//
// `rollout_media.replay_only` marks a hold made for that alone, of a picture its tool gave without
// saving it. It keeps the file like any other hold, and nothing else may list, read or use the file
// through it (`rolloutMediaHeldBy`, media.ts). Existing holds are ordinary ones.
export const scriptImagesMigration: ReadonlyArray<string> = [
  `ALTER TABLE rollout_media ADD COLUMN replay_only INTEGER NOT NULL DEFAULT 0 CHECK (replay_only IN (0, 1))`,
  `CREATE TABLE script_images (
    script_id TEXT NOT NULL REFERENCES script_runs(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 15),
    call_ordinal INTEGER NOT NULL,
    media_id TEXT REFERENCES media_assets(id) ON DELETE SET NULL,
    PRIMARY KEY (script_id, position),
    FOREIGN KEY (script_id, call_ordinal) REFERENCES script_calls(script_id, ordinal) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX script_images_media ON script_images(media_id) WHERE media_id IS NOT NULL`,
  `CREATE INDEX script_images_call ON script_images(script_id, call_ordinal)`,
  `CREATE TRIGGER script_images_fixed BEFORE UPDATE ON script_images
    WHEN NEW.media_id IS NOT NULL OR NEW.script_id IS NOT OLD.script_id
      OR NEW.position IS NOT OLD.position OR NEW.call_ordinal IS NOT OLD.call_ordinal
    BEGIN SELECT RAISE(ABORT, 'an image a script chose is a record'); END`
]
