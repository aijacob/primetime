import { paths, ensureHome } from './config.js';

// node:sqlite prints an ExperimentalWarning on load; keep the console clean.
const origEmit = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  if (String(w?.message ?? w).includes('SQLite')) return;
  return origEmit.call(process, w, ...rest);
};
const { DatabaseSync } = await import('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, timezone TEXT NOT NULL,
  require_approval INTEGER NOT NULL DEFAULT 0, voice TEXT, notes TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, platform TEXT NOT NULL,
  handle TEXT, display_name TEXT, external_id TEXT,
  driver TEXT NOT NULL DEFAULT 'api',            -- api | browser
  credentials TEXT, token_expires_at TEXT,
  audience_tz TEXT, cadence_per_day REAL NOT NULL DEFAULT 1,
  min_gap_minutes INTEGER NOT NULL DEFAULT 180, active_hours TEXT NOT NULL DEFAULT '7-23',
  status TEXT NOT NULL DEFAULT 'active',          -- active | paused | reauth
  last_error TEXT, meta TEXT, created_at TEXT NOT NULL,
  UNIQUE(platform, external_id)
);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY, filename TEXT, path TEXT, mime TEXT, bytes INTEGER, kind TEXT,
  source_url TEXT, width INTEGER, height INTEGER, duration REAL, alt TEXT,
  public_token TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  media_ids TEXT NOT NULL DEFAULT '[]', format TEXT NOT NULL DEFAULT 'auto',
  campaign TEXT, source TEXT, priority INTEGER NOT NULL DEFAULT 0,
  evergreen INTEGER NOT NULL DEFAULT 0, recycle_after_days INTEGER,
  notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL, account_id TEXT NOT NULL,
  body_override TEXT, options TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,      -- pending_approval | queued | scheduled | publishing | published | failed | needs_attention | cancelled
  scheduled_at TEXT, slot_source TEXT, not_before TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  external_id TEXT, external_url TEXT, extra TEXT, published_at TEXT, locked_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(post_id, account_id)
);
CREATE INDEX IF NOT EXISTS targets_due ON targets(status, scheduled_at);
CREATE INDEX IF NOT EXISTS targets_account ON targets(account_id, status);

CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT, target_id TEXT NOT NULL, collected_at TEXT NOT NULL,
  age_hours REAL, views INTEGER, reach INTEGER, likes INTEGER, comments INTEGER,
  shares INTEGER, saves INTEGER, clicks INTEGER, watch_time REAL, raw TEXT, source TEXT NOT NULL DEFAULT 'api'
);
CREATE INDEX IF NOT EXISTS metrics_target ON metrics(target_id, collected_at);

CREATE TABLE IF NOT EXISTS metric_jobs (
  target_id TEXT NOT NULL, checkpoint_hours REAL NOT NULL, due_at TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(target_id, checkpoint_hours)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, level TEXT NOT NULL, kind TEXT NOT NULL,
  target_id TEXT, account_id TEXT, message TEXT, data TEXT
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY, platform TEXT NOT NULL, project_id TEXT, verifier TEXT, created_at TEXT NOT NULL, extra TEXT
);

CREATE TABLE IF NOT EXISTS mcp_clients (client_id TEXT PRIMARY KEY, name TEXT, redirect_uris TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_codes (code TEXT PRIMARY KEY, client_id TEXT, redirect_uri TEXT, challenge TEXT, expires_at TEXT);
CREATE TABLE IF NOT EXISTS mcp_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT, kind TEXT, expires_at TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT, password_hash TEXT NOT NULL,
  role TEXT NOT NULL,                              -- owner | admin | editor | viewer
  totp_secret TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, totp_last INTEGER NOT NULL DEFAULT -1, recovery_codes TEXT,
  failed_logins INTEGER NOT NULL DEFAULT 0, locked_until TEXT, disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_login_at TEXT, password_changed_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, mfa_ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT, ip TEXT, ua TEXT
);
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY, email TEXT, role TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, used_by TEXT
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, key_hash TEXT NOT NULL UNIQUE, prefix TEXT, scope TEXT NOT NULL DEFAULT 'write',
  created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT, action TEXT NOT NULL, detail TEXT, ip TEXT
);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, user_id TEXT, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_stats (
  account_id TEXT NOT NULL, day TEXT NOT NULL, followers INTEGER NOT NULL, PRIMARY KEY(account_id, day)
);

CREATE TABLE IF NOT EXISTS feeds (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, config TEXT NOT NULL,
  last_seen TEXT, created_at TEXT NOT NULL
);
`;

let db;
export function getDb() {
  if (db) return db;
  ensureHome();
  db = new DatabaseSync(process.env.PRIMETIME_DB || paths.db);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// Additive migrations for databases created by older versions.
function migrate(d) {
  const cols = (t) => d.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const add = (t, col, def) => { if (!cols(t).includes(col)) d.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${def}`); };
  add('targets', 'extra', 'TEXT');
  add('posts', 'created_by', 'TEXT');
  add('mcp_codes', 'user_id', 'TEXT');
  add('mcp_tokens', 'user_id', 'TEXT');
  add('mcp_tokens', 'scope', "TEXT DEFAULT 'write'");
  add('projects', 'quiet_dates', 'TEXT');
  add('projects', 'utm_domains', 'TEXT');
  add('projects', 'autopilot', 'TEXT');
  add('posts', 'pillar', 'TEXT');
  add('posts', 'variants', 'TEXT');
  d.exec('CREATE INDEX IF NOT EXISTS targets_post ON targets(post_id); CREATE INDEX IF NOT EXISTS metric_jobs_due ON metric_jobs(done, due_at); CREATE INDEX IF NOT EXISTS events_at ON events(at);');
}

const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
export const all = (sql, ...p) => getDb().prepare(sql).all(...norm(p));
export const get = (sql, ...p) => getDb().prepare(sql).get(...norm(p));
export const run = (sql, ...p) => getDb().prepare(sql).run(...norm(p));

export function tx(fn) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try { const r = fn(); d.exec('COMMIT'); return r; }
  catch (e) { d.exec('ROLLBACK'); throw e; }
}

export function getSetting(key, fallback = null) {
  const r = get('SELECT value FROM settings WHERE key = ?', key);
  return r ? JSON.parse(r.value) : fallback;
}
export function setSetting(key, value) {
  run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
}

export function event(level, kind, message, { target_id, account_id, data } = {}) {
  run('INSERT INTO events(at, level, kind, target_id, account_id, message, data) VALUES(?,?,?,?,?,?,?)',
    new Date().toISOString(), level, kind, target_id, account_id, message, data ? JSON.stringify(data) : null);
}

export function closeDb() { if (db) { db.close(); db = undefined; } }
