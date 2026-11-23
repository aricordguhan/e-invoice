const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { requireInitialAdminPassword } = require('./config');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS source_systems (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  erp_type TEXT NOT NULL,
  api_key_hash TEXT NOT NULL,
  auto_submit INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  source_system TEXT NOT NULL,
  source_doc_id TEXT,
  country TEXT NOT NULL,
  company_code TEXT,
  doc_type TEXT NOT NULL,
  doc_number TEXT NOT NULL,
  issue_date TEXT NOT NULL,
  currency TEXT NOT NULL,
  seller_tax_id TEXT NOT NULL,
  seller_name TEXT,
  buyer_tax_id TEXT,
  buyer_name TEXT,
  net_amount REAL NOT NULL DEFAULT 0,
  tax_amount REAL NOT NULL DEFAULT 0,
  gross_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  validation TEXT NOT NULL DEFAULT '[]',
  payload TEXT,
  payload_format TEXT,
  authority_ref TEXT,
  authority_response TEXT,
  submitted_at TEXT,
  accepted_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_poll_at TEXT,
  ingest_channel TEXT NOT NULL,
  batch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (country, seller_tax_id, doc_type, doc_number)
);
CREATE INDEX IF NOT EXISTS idx_doc_status ON documents(status);
CREATE INDEX IF NOT EXISTS idx_doc_country ON documents(country);
CREATE INDEX IF NOT EXISTS idx_doc_source ON documents(source_system);
CREATE INDEX IF NOT EXISTS idx_doc_issue ON documents(issue_date);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  details TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_doc ON audit_log(document_id);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  source_system TEXT NOT NULL,
  file_name TEXT,
  format TEXT NOT NULL,
  total INTEGER NOT NULL,
  accepted INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- The audit trail is append-only.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

// Columns added after the first release. Existing databases get them via
// ALTER TABLE; rows that predate them are marked with the legacy hash scheme.
const SOURCE_SYSTEM_COLUMNS = [
  ['key_hash_scheme', "TEXT NOT NULL DEFAULT 'sha256'"],
  ['key_status', "TEXT NOT NULL DEFAULT 'active'"],
  ['key_updated_at', 'TEXT'],
  ['managed_by_env', 'INTEGER NOT NULL DEFAULT 0'],
];

// API keys: HMAC-SHA256 keyed with the server-side pepper. Keys are looked up
// by hash, so the hash must be deterministic (no per-key salt).
const KEY_SCHEME = 'hmac-sha256';
const hashApiKey = (key, pepper) => crypto.createHmac('sha256', pepper).update(key).digest('hex');
// Hash used by version 1.0 (unpeppered). Only read, never written.
const legacyHashApiKey = (key) => crypto.createHash('sha256').update(key).digest('hex');
const newApiKey = () => `edoc_${crypto.randomBytes(24).toString('hex')}`;

function hashSecret(secret, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(secret, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifySecret(secret, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(secret, salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}

function openDb(file) {
  if (!file) throw new Error('openDb needs a database path');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const have = new Set(db.prepare('PRAGMA table_info(source_systems)').all().map((c) => c.name));
  for (const [name, def] of SOURCE_SYSTEM_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE source_systems ADD COLUMN ${name} ${def}`);
  }
  return db;
}

// Prepares the database from config on every start:
//  1. creates the first admin user if there are no users (needs ADMIN_INITIAL_PASSWORD)
//  2. migrates stored API keys: plain-text values are hashed; unpeppered
//     SHA-256 hashes cannot be converted without the key, so they are reported
//     and upgraded the next time the key is used
//  3. creates or updates the source systems whose keys come from .env
// Returns a report; nothing in it is secret.
function bootstrap(db, config, { log = console.log } = {}) {
  const now = new Date().toISOString();
  const report = { adminCreated: null, managed: [], revoked: [], migratedPlaintext: [], legacyHashes: [] };

  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    const password = requireInitialAdminPassword(config);
    db.prepare('INSERT INTO users VALUES (?,?,?,?)').run(config.admin.username, hashSecret(password), 'admin', now);
    report.adminCreated = config.admin.username;
    log(`[setup] created the initial admin user "${config.admin.username}" (password from ADMIN_INITIAL_PASSWORD)`);
  }

  for (const s of db.prepare("SELECT id, api_key_hash FROM source_systems WHERE key_hash_scheme <> ?").all(KEY_SCHEME)) {
    if (/^[0-9a-f]{64}$/.test(s.api_key_hash)) continue;
    // Anything that is not a 64-hex digest is a plain-text key.
    db.prepare('UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_updated_at = ? WHERE id = ?')
      .run(hashApiKey(s.api_key_hash, config.apiKeyPepper), KEY_SCHEME, now, s.id);
    report.migratedPlaintext.push(s.id);
  }

  for (const m of config.managedSourceSystems) {
    const row = db.prepare('SELECT * FROM source_systems WHERE id = ?').get(m.id);
    if (m.apiKey) {
      const hash = hashApiKey(m.apiKey, config.apiKeyPepper);
      if (row) {
        db.prepare("UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_status = 'active', managed_by_env = 1, key_updated_at = ? WHERE id = ?")
          .run(hash, KEY_SCHEME, row.api_key_hash === hash ? row.key_updated_at : now, m.id);
      } else {
        db.prepare("INSERT INTO source_systems (id, name, erp_type, api_key_hash, auto_submit, active, created_at, key_hash_scheme, key_status, key_updated_at, managed_by_env) VALUES (?,?,?,?,1,1,?,?,'active',?,1)")
          .run(m.id, m.name, m.erpType, hash, now, KEY_SCHEME, now);
      }
      report.managed.push(m.id);
    } else if (row && (row.managed_by_env || row.key_hash_scheme !== KEY_SCHEME) && row.key_status === 'active') {
      // The variable was removed, or this row still holds a key issued before
      // keys moved to .env: revoke it so an old key cannot be used.
      db.prepare("UPDATE source_systems SET key_status = 'revoked', managed_by_env = 0, key_updated_at = ? WHERE id = ?").run(now, m.id);
      report.revoked.push(m.id);
      log(`[setup] ${m.id}: ${m.envVar} is not set; its previous API key has been revoked`);
    }
  }

  report.legacyHashes = db.prepare("SELECT id FROM source_systems WHERE key_hash_scheme = 'sha256' AND key_status = 'active'").all().map((r) => r.id);
  if (report.migratedPlaintext.length) log(`[setup] hashed plain-text API keys for: ${report.migratedPlaintext.join(', ')}`);
  if (report.legacyHashes.length) {
    log(`[setup] ${report.legacyHashes.length} API key(s) use the old unpeppered hash and could not be migrated offline: ${report.legacyHashes.join(', ')}. `
      + 'They keep working and are re-hashed on their next use; rotating them is safer.');
  }
  return report;
}

// Resolves an API key to its active source system, upgrading a legacy hash on use.
function findSourceSystemByKey(db, key, pepper) {
  if (!key) return null;
  const hash = hashApiKey(key, pepper);
  const row = db.prepare("SELECT * FROM source_systems WHERE api_key_hash = ? AND key_hash_scheme = ? AND key_status = 'active'").get(hash, KEY_SCHEME);
  if (row) return row;
  const legacy = db.prepare("SELECT * FROM source_systems WHERE api_key_hash = ? AND key_hash_scheme = 'sha256' AND key_status = 'active'").get(legacyHashApiKey(key));
  if (!legacy) return null;
  db.prepare('UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_updated_at = ? WHERE id = ?')
    .run(hash, KEY_SCHEME, new Date().toISOString(), legacy.id);
  return { ...legacy, api_key_hash: hash, key_hash_scheme: KEY_SCHEME };
}

module.exports = {
  openDb, bootstrap, findSourceSystemByKey, hashSecret, verifySecret,
  hashApiKey, legacyHashApiKey, newApiKey, KEY_SCHEME,
};
