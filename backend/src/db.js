const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { AsyncLocalStorage } = require('node:async_hooks');
const { requireInitialAdminPassword, ConfigError } = require('./config');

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
  -- Delivery of SAP DRC's response (separate from the authority's verdict):
  -- NONE (not sent), PENDING (waiting), RECEIVED, FAILED.
  response_status TEXT NOT NULL DEFAULT 'NONE',
  response_received_at TEXT,
  response_error TEXT,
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

-- Messages pushed by SAP DRC (validation errors, status, MLS), stored as received.
CREATE TABLE IF NOT EXISTS drc_pushes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  content_type TEXT,
  body TEXT NOT NULL,
  document_id TEXT
);

-- Documents SAP DRC pushed to us (CREATE / Invoice): incoming, never submitted by us.
-- One row per push; linked_document_id is set when our own outgoing document has the same number.
CREATE TABLE IF NOT EXISTS incoming_documents (
  id TEXT PRIMARY KEY,
  push_id INTEGER NOT NULL UNIQUE,
  direction TEXT NOT NULL DEFAULT 'IN',
  status TEXT NOT NULL DEFAULT 'RECEIVED',
  received_at TEXT NOT NULL,
  doc_number TEXT,
  issue_date TEXT,
  currency TEXT,
  seller_tax_id TEXT,
  seller_name TEXT,
  buyer_tax_id TEXT,
  buyer_name TEXT,
  net_amount REAL,
  tax_amount REAL,
  gross_amount REAL,
  linked_document_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_incoming_number ON incoming_documents(doc_number);

-- Requests caught by the diagnostic catch-all (DRC_CATCH_ALL=1), kept for download.
CREATE TABLE IF NOT EXISTS drc_catch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  body TEXT NOT NULL
);

-- One row per attempt to deliver / fetch SAP DRC's response for a document.
-- status: PENDING (still waiting), RECEIVED, FAILED. Never a submission attempt.
CREATE TABLE IF NOT EXISTS drc_response_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  at TEXT NOT NULL,
  status TEXT NOT NULL,
  action TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_response_doc ON drc_response_attempts(document_id);

-- One row per request to the SAP DRC push endpoint, accepted or not (written after the reply).
-- Never holds the body, headers, credentials or the URL token.
-- path_kind: token (the /:token path), basic (an Authorization header was sent), none (neither).
-- reply_status: SUCCESS / FAILURE for a POST that passed authentication, else NULL.
CREATE TABLE IF NOT EXISTS drc_push_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  method TEXT NOT NULL,
  path_kind TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  reply_status TEXT,
  reason TEXT,
  kind TEXT,
  action TEXT,
  document_id TEXT,
  push_id INTEGER,
  system_id TEXT,
  bytes INTEGER,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_push_log_at ON drc_push_log(at);

-- The audit trail is append-only.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

// The same tables for MySQL / MariaDB (DB_CLIENT=mysql). Short text columns
// become VARCHAR so they can be keys; long JSON/XML columns become LONGTEXT.
// Dates stay ISO-8601 strings, exactly as in SQLite.
const MYSQL_TABLES = [
  `CREATE TABLE IF NOT EXISTS source_systems (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    erp_type VARCHAR(255) NOT NULL,
    api_key_hash VARCHAR(255) NOT NULL,
    auto_submit TINYINT NOT NULL DEFAULT 1,
    active TINYINT NOT NULL DEFAULT 1,
    created_at VARCHAR(40) NOT NULL,
    key_hash_scheme VARCHAR(32) NOT NULL DEFAULT 'sha256',
    key_status VARCHAR(16) NOT NULL DEFAULT 'active',
    key_updated_at VARCHAR(40),
    managed_by_env TINYINT NOT NULL DEFAULT 0,
    KEY idx_src_key (api_key_hash)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS users (
    username VARCHAR(64) NOT NULL PRIMARY KEY,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(16) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    CONSTRAINT chk_role CHECK (role IN ('admin','operator','viewer'))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS documents (
    id VARCHAR(40) NOT NULL PRIMARY KEY,
    source_system VARCHAR(64) NOT NULL,
    source_doc_id VARCHAR(255),
    country VARCHAR(8) NOT NULL,
    company_code VARCHAR(64),
    doc_type VARCHAR(8) NOT NULL,
    doc_number VARCHAR(128) NOT NULL,
    issue_date VARCHAR(32) NOT NULL,
    currency VARCHAR(8) NOT NULL,
    seller_tax_id VARCHAR(64) NOT NULL,
    seller_name VARCHAR(512),
    buyer_tax_id VARCHAR(64),
    buyer_name VARCHAR(512),
    net_amount DOUBLE NOT NULL DEFAULT 0,
    tax_amount DOUBLE NOT NULL DEFAULT 0,
    gross_amount DOUBLE NOT NULL DEFAULT 0,
    status VARCHAR(32) NOT NULL,
    data LONGTEXT NOT NULL,
    validation LONGTEXT NOT NULL,
    payload LONGTEXT,
    payload_format VARCHAR(16),
    authority_ref VARCHAR(255),
    authority_response LONGTEXT,
    submitted_at VARCHAR(40),
    accepted_at VARCHAR(40),
    attempts INT NOT NULL DEFAULT 0,
    next_poll_at VARCHAR(40),
    response_status VARCHAR(16) NOT NULL DEFAULT 'NONE',
    response_received_at VARCHAR(40),
    response_error LONGTEXT,
    ingest_channel VARCHAR(32) NOT NULL,
    batch_id VARCHAR(40),
    created_at VARCHAR(40) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    UNIQUE KEY uq_doc (country, seller_tax_id, doc_type, doc_number),
    KEY idx_doc_status (status),
    KEY idx_doc_country (country),
    KEY idx_doc_source (source_system),
    KEY idx_doc_issue (issue_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    document_id VARCHAR(40),
    at VARCHAR(40) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    event VARCHAR(64) NOT NULL,
    from_status VARCHAR(32),
    to_status VARCHAR(32),
    details LONGTEXT,
    KEY idx_audit_doc (document_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS batches (
    id VARCHAR(40) NOT NULL PRIMARY KEY,
    source_system VARCHAR(64) NOT NULL,
    file_name VARCHAR(512),
    format VARCHAR(16) NOT NULL,
    total INT NOT NULL,
    accepted INT NOT NULL,
    failed INT NOT NULL,
    actor VARCHAR(128) NOT NULL,
    created_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS incoming_documents (
    id VARCHAR(40) NOT NULL PRIMARY KEY,
    push_id BIGINT NOT NULL,
    direction VARCHAR(4) NOT NULL DEFAULT 'IN',
    status VARCHAR(16) NOT NULL DEFAULT 'RECEIVED',
    received_at VARCHAR(40) NOT NULL,
    doc_number VARCHAR(120),
    issue_date VARCHAR(20),
    currency VARCHAR(8),
    seller_tax_id VARCHAR(64),
    seller_name VARCHAR(255),
    buyer_tax_id VARCHAR(64),
    buyer_name VARCHAR(255),
    net_amount DOUBLE,
    tax_amount DOUBLE,
    gross_amount DOUBLE,
    linked_document_id VARCHAR(40),
    UNIQUE KEY uq_incoming_push (push_id),
    KEY idx_incoming_number (doc_number)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS drc_catch (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    at VARCHAR(40) NOT NULL,
    method VARCHAR(16) NOT NULL,
    path VARCHAR(2048) NOT NULL,
    headers_json LONGTEXT NOT NULL,
    body LONGTEXT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS drc_pushes (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    received_at VARCHAR(40) NOT NULL,
    content_type VARCHAR(255),
    body LONGTEXT NOT NULL,
    document_id VARCHAR(40),
    KEY idx_push_doc (document_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS drc_response_attempts (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    document_id VARCHAR(40) NOT NULL,
    at VARCHAR(40) NOT NULL,
    status VARCHAR(16) NOT NULL,
    action VARCHAR(80),
    error LONGTEXT,
    KEY idx_response_doc (document_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS drc_push_log (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    at VARCHAR(40) NOT NULL,
    method VARCHAR(16) NOT NULL,
    path_kind VARCHAR(8) NOT NULL,
    http_status INT NOT NULL,
    reply_status VARCHAR(16),
    reason VARCHAR(80),
    kind VARCHAR(40),
    action VARCHAR(80),
    document_id VARCHAR(255),
    push_id BIGINT NULL,
    system_id VARCHAR(255),
    bytes BIGINT,
    duration_ms INT,
    KEY idx_push_log_at (at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];
const MYSQL_TRIGGERS = {
  audit_no_update: "CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log is append-only'",
  audit_no_delete: "CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log is append-only'",
};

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
  // Several app processes (e.g. domain and www on Hostinger) may open the same
  // file: wait for a lock instead of failing at once, and use WAL so readers
  // do not block the writer.
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const have = new Set(db.prepare('PRAGMA table_info(source_systems)').all().map((c) => c.name));
  for (const [name, def] of SOURCE_SYSTEM_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE source_systems ADD COLUMN ${name} ${def}`);
  }
  const haveDoc = new Set(db.prepare('PRAGMA table_info(documents)').all().map((c) => c.name));
  for (const [name, def] of DOCUMENT_COLUMNS) {
    if (!haveDoc.has(name)) db.exec(`ALTER TABLE documents ADD COLUMN ${name} ${def}`);
  }
  const havePush = new Set(db.prepare('PRAGMA table_info(drc_pushes)').all().map((c) => c.name));
  for (const [name, def] of DRC_PUSH_COLUMNS) {
    if (!havePush.has(name)) db.exec(`ALTER TABLE drc_pushes ADD COLUMN ${name} ${def}`);
  }
  for (const sql of DRC_PUSH_INDEXES) {
    try { db.exec(sql); } catch (e) {
      // An old database may already hold re-sent copies with the same key. Keep the
      // app working (the insert-time check still dedupes) and say how to fix it.
      console.warn(`[db] could not create a unique push dedupe index: ${e.message}. Re-sent copies already stored may share a key; they can be removed once the pushes are no longer needed.`);
    }
  }
  const haveUser = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  for (const [name, def] of USER_COLUMNS) {
    if (!haveUser.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
  }
  db.client = 'sqlite';
  return db;
}

// Columns added to drc_pushes for token-authenticated pushes (systemid and partnerid
// from the request headers, and the body length in bytes). "at" is received_at.
const DRC_PUSH_COLUMNS = [
  ['systemid', 'TEXT'],
  ['partnerid', 'TEXT'],
  ['length', 'INTEGER'],
  // Idempotency: the SAP message ID when the push has one, else sha256 of the body.
  ['dedupe_key', 'TEXT'],
  // The first push with the same dedupe_key (set on re-sent copies; they change nothing).
  ['duplicate_of', 'INTEGER'],
  // What the push carries: DELIVERY_RECEIPT, TDD_RECEIPT, BUYER_MLS, FTA_MLS, INCOMING_INVOICE, ERROR, UNKNOWN.
  ['kind', 'TEXT'],
  ['decoded_content', 'TEXT'],
  ['document_name', 'TEXT'],
  ['action', 'TEXT'],
  // How the push was matched: INVOICE_UUID, INSTANCE_ID, AUTHORITY_REF, DOC_NUMBER, DOC_NUMBER_TIN.
  ['match_key', 'TEXT'],
  // SAP message ID, when the push envelope carries one.
  ['sap_message_id', 'TEXT'],
  // BUYER when SAP pushed it for the buyer's participant (AltPartnerId); NULL for our own (seller) side.
  ['side', 'TEXT'],
  // The incoming document a buyer-side push belongs to (never an outgoing document).
  ['incoming_document_id', 'TEXT'],
];
const MYSQL_DRC_PUSH_COLUMNS = [
  ['systemid', 'VARCHAR(255) NULL'],
  ['partnerid', 'VARCHAR(255) NULL'],
  ['length', 'BIGINT NULL'],
  ['dedupe_key', 'VARCHAR(64) NULL'],
  ['duplicate_of', 'BIGINT NULL'],
  ['kind', 'VARCHAR(40) NULL'],
  ['decoded_content', 'LONGTEXT NULL'],
  ['document_name', 'VARCHAR(255) NULL'],
  ['action', 'VARCHAR(80) NULL'],
  ['match_key', 'VARCHAR(40) NULL'],
  ['sap_message_id', 'VARCHAR(255) NULL'],
  ['side', 'VARCHAR(8) NULL'],
  ['incoming_document_id', 'VARCHAR(40) NULL'],
];
// Indexes created after their columns exist (SQLite: idempotent; MySQL: ignored when present).
// dedupe_key is UNIQUE: a concurrent re-send cannot create two originals. Re-sent copies get
// their own key (see storeDrcPush), so the constraint never blocks a legitimate copy.
const DRC_PUSH_INDEXES = [
  'CREATE UNIQUE INDEX IF NOT EXISTS uq_push_dedupe ON drc_pushes(dedupe_key)',
  'CREATE INDEX IF NOT EXISTS idx_push_name ON drc_pushes(document_name)',
];
const MYSQL_DRC_PUSH_INDEXES = [
  'CREATE UNIQUE INDEX uq_push_dedupe ON drc_pushes (dedupe_key)',
  'CREATE INDEX idx_push_name ON drc_pushes (document_name)',
];

// Columns added to documents after the first release (response delivery tracking).
const DOCUMENT_COLUMNS = [
  ['response_status', "TEXT NOT NULL DEFAULT 'NONE'"],
  ['response_received_at', 'TEXT'],
  ['response_error', 'TEXT'],
];
const MYSQL_DOCUMENT_COLUMNS = [
  ['response_status', "VARCHAR(16) NOT NULL DEFAULT 'NONE'"],
  ['response_received_at', 'VARCHAR(40) NULL'],
  ['response_error', 'LONGTEXT NULL'],
];


// Columns added to users after the first release. Existing databases get them
// by migration; new ones get them the same way, right after the table exists.
const USER_COLUMNS = [
  ['active', 'INTEGER NOT NULL DEFAULT 1'],
  ['token_version', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_login_at', 'TEXT'],
  ['updated_at', 'TEXT'],
];
const MYSQL_USER_COLUMNS = [
  ['active', 'TINYINT NOT NULL DEFAULT 1'],
  ['token_version', 'INT NOT NULL DEFAULT 0'],
  ['last_login_at', 'VARCHAR(40) NULL'],
  ['updated_at', 'VARCHAR(40) NULL'],
];

// MySQL / MariaDB. Exposes the same prepare(sql).get/all/run and exec calls as
// node:sqlite, but they return promises, so every caller awaits them (awaiting
// a SQLite result works too). Statements inside withTransaction() run on the
// transaction's own connection.
async function openMysql(settings, { log = console.log } = {}) {
  let mysql;
  try {
    mysql = require('mysql2/promise');
  } catch {
    throw new ConfigError('DB_CLIENT=mysql needs the mysql2 package. Run: npm install');
  }
  const pool = mysql.createPool({
    host: settings.host,
    port: settings.port,
    user: settings.user,
    password: settings.password,
    database: settings.database,
    charset: 'utf8mb4',
    connectionLimit: 5,
    decimalNumbers: true,
    supportBigNumbers: true,
    ...(settings.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  const txConn = new AsyncLocalStorage();
  const query = async (sql, params = []) => {
    const [rows] = await (txConn.getStore() || pool).query(sql, params);
    return rows;
  };
  const db = {
    client: 'mysql',
    prepare: (sql) => ({
      get: async (...p) => (await query(sql, p))[0],
      all: async (...p) => query(sql, p),
      run: async (...p) => {
        const r = await query(sql, p);
        return { changes: r.affectedRows, lastInsertRowid: r.insertId };
      },
    }),
    exec: (sql) => query(sql),
    async transaction(fn) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const out = await txConn.run(conn, fn);
        await conn.commit();
        return out;
      } catch (e) {
        await conn.rollback().catch(() => {});
        throw e;
      } finally {
        conn.release();
      }
    },
    close: () => pool.end(),
  };

  for (const t of MYSQL_TABLES) await query(t);
  const haveUser = new Set((await query("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'")).map((r) => r.n));
  for (const [name, def] of MYSQL_USER_COLUMNS) {
    if (!haveUser.has(name)) await query(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
  }
  const haveDoc = new Set((await query("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'documents'")).map((r) => r.n));
  for (const [name, def] of MYSQL_DOCUMENT_COLUMNS) {
    if (!haveDoc.has(name)) await query(`ALTER TABLE documents ADD COLUMN ${name} ${def}`);
  }
  const havePush = new Set((await query("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drc_pushes'")).map((r) => r.n));
  for (const [name, def] of MYSQL_DRC_PUSH_COLUMNS) {
    if (!havePush.has(name)) await query(`ALTER TABLE drc_pushes ADD COLUMN ${name} ${def}`);
  }
  for (const sql of MYSQL_DRC_PUSH_INDEXES) {
    try { await query(sql); } catch (e) {
      if (e.code === 'ER_DUP_KEYNAME') continue;
      log(`[setup] could not create the push dedupe index (${e.code || e.message}); pushes are still deduplicated in the app`);
    }
  }
  const have = new Set((await query('SELECT TRIGGER_NAME AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()')).map((r) => r.n));
  for (const [name, sql] of Object.entries(MYSQL_TRIGGERS)) {
    if (have.has(name)) continue;
    try {
      await query(sql);
    } catch (e) {
      // Shared hosting often lacks the TRIGGER/SUPER privilege. The app never
      // updates or deletes audit rows itself, so it can run without them.
      log(`[setup] could not create MySQL trigger ${name} (${e.code || e.message}); the audit trail is append-only in the app but not enforced by the database`);
    }
  }
  return db;
}

// Opens the database chosen in config (DB_CLIENT): SQLite file (default) or MySQL.
async function openDatabase(config, opts) {
  return config.database?.client === 'mysql' ? openMysql(config.database.mysql, opts) : openDb(config.databasePath);
}

// Runs fn as one transaction on either database.
async function withTransaction(db, fn) {
  if (db.transaction && db.client === 'mysql') return db.transaction(fn);
  db.exec('BEGIN');
  try {
    const out = await fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Prepares the database from config on every start:
//  1. creates the first admin user if there are no users (needs ADMIN_INITIAL_PASSWORD)
//  2. migrates stored API keys: plain-text values are hashed; unpeppered
//     SHA-256 hashes cannot be converted without the key, so they are reported
//     and upgraded the next time the key is used
//  3. creates or updates the source systems whose keys come from .env
// Returns a report; nothing in it is secret.
async function bootstrap(db, config, { log = console.log } = {}) {
  const now = new Date().toISOString();
  const report = { adminCreated: null, managed: [], revoked: [], migratedPlaintext: [], legacyHashes: [] };

  if (!(await db.prepare('SELECT 1 FROM users LIMIT 1').get())) {
    const password = requireInitialAdminPassword(config);
    await db.prepare('INSERT INTO users (username, password_hash, role, created_at, active, token_version, updated_at) VALUES (?,?,?,?,1,0,?)')
      .run(config.admin.username, hashSecret(password), 'admin', now, now);
    report.adminCreated = config.admin.username;
    log(`[setup] created the initial admin user "${config.admin.username}" (password from ADMIN_INITIAL_PASSWORD)`);
  }

  for (const s of await db.prepare("SELECT id, api_key_hash FROM source_systems WHERE key_hash_scheme <> ?").all(KEY_SCHEME)) {
    if (/^[0-9a-f]{64}$/.test(s.api_key_hash)) continue;
    // Anything that is not a 64-hex digest is a plain-text key.
    await db.prepare('UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_updated_at = ? WHERE id = ?')
      .run(hashApiKey(s.api_key_hash, config.apiKeyPepper), KEY_SCHEME, now, s.id);
    report.migratedPlaintext.push(s.id);
  }

  for (const m of config.managedSourceSystems) {
    const row = await db.prepare('SELECT * FROM source_systems WHERE id = ?').get(m.id);
    if (m.apiKey) {
      const hash = hashApiKey(m.apiKey, config.apiKeyPepper);
      if (row) {
        await db.prepare("UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_status = 'active', managed_by_env = 1, key_updated_at = ? WHERE id = ?")
          .run(hash, KEY_SCHEME, row.api_key_hash === hash ? row.key_updated_at : now, m.id);
      } else {
        await db.prepare("INSERT INTO source_systems (id, name, erp_type, api_key_hash, auto_submit, active, created_at, key_hash_scheme, key_status, key_updated_at, managed_by_env) VALUES (?,?,?,?,1,1,?,?,'active',?,1)")
          .run(m.id, m.name, m.erpType, hash, now, KEY_SCHEME, now);
      }
      report.managed.push(m.id);
    } else if (row && (row.managed_by_env || row.key_hash_scheme !== KEY_SCHEME) && row.key_status === 'active') {
      // The variable was removed, or this row still holds a key issued before
      // keys moved to .env: revoke it so an old key cannot be used.
      await db.prepare("UPDATE source_systems SET key_status = 'revoked', managed_by_env = 0, key_updated_at = ? WHERE id = ?").run(now, m.id);
      report.revoked.push(m.id);
      log(`[setup] ${m.id}: ${m.envVar} is not set; its previous API key has been revoked`);
    }
  }

  report.legacyHashes = (await db.prepare("SELECT id FROM source_systems WHERE key_hash_scheme = 'sha256' AND key_status = 'active'").all()).map((r) => r.id);
  if (report.migratedPlaintext.length) log(`[setup] hashed plain-text API keys for: ${report.migratedPlaintext.join(', ')}`);
  if (report.legacyHashes.length) {
    log(`[setup] ${report.legacyHashes.length} API key(s) use the old unpeppered hash and could not be migrated offline: ${report.legacyHashes.join(', ')}. `
      + 'They keep working and are re-hashed on their next use; rotating them is safer.');
  }
  return report;
}

// Resolves an API key to its active source system, upgrading a legacy hash on use.
async function findSourceSystemByKey(db, key, pepper) {
  if (!key) return null;
  const hash = hashApiKey(key, pepper);
  const row = await db.prepare("SELECT * FROM source_systems WHERE api_key_hash = ? AND key_hash_scheme = ? AND key_status = 'active'").get(hash, KEY_SCHEME);
  if (row) return row;
  const legacy = await db.prepare("SELECT * FROM source_systems WHERE api_key_hash = ? AND key_hash_scheme = 'sha256' AND key_status = 'active'").get(legacyHashApiKey(key));
  if (!legacy) return null;
  await db.prepare('UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_updated_at = ? WHERE id = ?')
    .run(hash, KEY_SCHEME, new Date().toISOString(), legacy.id);
  return { ...legacy, api_key_hash: hash, key_hash_scheme: KEY_SCHEME };
}

module.exports = {
  openDb, openDatabase, withTransaction, bootstrap, findSourceSystemByKey, hashSecret, verifySecret,
  hashApiKey, legacyHashApiKey, newApiKey, KEY_SCHEME,
  // The append-only guard on audit_log, per database (used only by the reparse repair, see service.js).
  AUDIT_UPDATE_TRIGGER: { sqlite: "CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END", mysql: MYSQL_TRIGGERS.audit_no_update },
};
