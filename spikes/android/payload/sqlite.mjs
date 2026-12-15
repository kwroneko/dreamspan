import { DatabaseSync } from "node:sqlite"

const db = new DatabaseSync(":memory:")
db.exec("CREATE VIRTUAL TABLE probe USING fts5(body); INSERT INTO probe VALUES ('beacon')")
if (!db.prepare("SELECT 1 FROM probe WHERE probe MATCH 'beacon'").get()) throw Error("FTS5 mismatch")
db.close()
