import type { DatabaseSync } from "node:sqlite";

const schema = `
CREATE TABLE taxonomies (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
) STRICT;
CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  family TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk', 'tour', 'inbox')),
  batch TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK (latest > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  FOREIGN KEY (id, latest) REFERENCES revisions(item, number) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE revisions (
  item TEXT NOT NULL REFERENCES questions(id),
  number INTEGER NOT NULL CHECK (number > 0),
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  actor TEXT NOT NULL,
  text TEXT NOT NULL,
  note TEXT NOT NULL,
  parent INTEGER,
  carry INTEGER NOT NULL CHECK (carry IN (0, 1)),
  PRIMARY KEY (item, number),
  FOREIGN KEY (item, parent) REFERENCES revisions(item, number)
) STRICT;
CREATE INDEX revisions_by_taxonomy ON revisions(taxonomy, item, number);
CREATE TABLE votes (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
  actor TEXT NOT NULL,
  annotation TEXT NOT NULL,
  PRIMARY KEY (item, revision, seat),
  UNIQUE (item, revision, actor),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE decisions (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  document TEXT NOT NULL,
  PRIMARY KEY (item, revision),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  fingerprint TEXT NOT NULL,
  manifest TEXT NOT NULL,
  actor TEXT NOT NULL,
  issued_at TEXT NOT NULL
) STRICT;
CREATE INDEX releases_by_taxonomy ON releases(taxonomy, id);
CREATE TABLE release_rows (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  partition TEXT NOT NULL CHECK (partition IN ('train','holdout')),
  document TEXT NOT NULL,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_rows_by_item ON release_rows(item, release);
CREATE TABLE release_members (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  partition TEXT CHECK (partition IN ('train','holdout')),
  status TEXT NOT NULL CHECK (status IN ('exported','represented','excluded')),
  represented_by TEXT,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_members_by_item ON release_members(item, release);
CREATE TABLE withdrawals (
  item TEXT PRIMARY KEY REFERENCES questions(id),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE requests (
  actor TEXT NOT NULL,
  request_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, request_key)
) STRICT;
`;

export function initialize(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const initial = version();
  if (initial === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = version();
      if (current === 0) {
        db.exec(schema);
        db.exec("PRAGMA user_version = 1");
      } else if (current !== 1) {
        throw new Error(`不支持的语料数据库版本 ${current}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial !== 1) {
    throw new Error(`不支持的语料数据库版本 ${initial}`);
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
}
