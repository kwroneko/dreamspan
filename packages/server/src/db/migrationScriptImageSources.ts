// Migration 0065_script_image_sources (spec/JAVASCRIPT.md §§4, 7): the file a tool read a chosen image
// from (db/imageSource.ts), so that access to that file is asked again before the image is shown again.
//
// Null for an image that came from no file, and on every row there was. A file tool's image without
// one isn't shown (agent/javascript/recordedResult.ts). The trigger is 0064's, and keeps it too.
export const scriptImageSourcesMigration: ReadonlyArray<string> = [
  `ALTER TABLE script_images ADD COLUMN source_json TEXT
    CHECK (source_json IS NULL OR json_type(source_json) = 'object')`,
  `DROP TRIGGER script_images_fixed`,
  `CREATE TRIGGER script_images_fixed BEFORE UPDATE ON script_images
    WHEN NEW.media_id IS NOT NULL OR NEW.script_id IS NOT OLD.script_id
      OR NEW.position IS NOT OLD.position OR NEW.call_ordinal IS NOT OLD.call_ordinal
      OR NEW.source_json IS NOT OLD.source_json
    BEGIN SELECT RAISE(ABORT, 'an image a script chose is a record'); END`
]
