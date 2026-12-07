CREATE TABLE IF NOT EXISTS review_revision (
  id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL CONSTRAINT current_revision CHECK (version >= 0)
);
CREATE TABLE IF NOT EXISTS review_paper (
  id INTEGER PRIMARY KEY, document TEXT NOT NULL, hash TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_comments (
  id TEXT PRIMARY KEY, payload TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS review_replies (
  comment_id TEXT NOT NULL REFERENCES review_comments(id) ON DELETE CASCADE,
  id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (comment_id, id)
);
CREATE TABLE IF NOT EXISTS review_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_presence_actors (
  actor_id TEXT PRIMARY KEY, username TEXT NOT NULL, seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_config (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS review_pdf (
  id INTEGER PRIMARY KEY CHECK (id=1), hash TEXT NOT NULL, sync_map TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_pdf_chunks (part INTEGER PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS review_users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE, username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'reviewer' CHECK (role IN ('owner', 'author', 'reviewer')),
  token_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS review_users_email_ci ON review_users(email COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS review_users_username_ci ON review_users(username COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS review_users_single_owner ON review_users(role) WHERE role = 'owner';
CREATE TABLE IF NOT EXISTS review_flushes (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  claimed_by TEXT,
  claimed_at TEXT,
  finished_at TEXT,
  note TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  base_version INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS review_flushes_active ON review_flushes((1)) WHERE status IN ('queued', 'running');
