const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { hashSecret, verifySecret, hashApiKey, findSourceSystemByKey, newApiKey, KEY_SCHEME } = require('./db');
const { createService, ActionError } = require('./service');
const { createAuthority } = require('./authority');
const { listPacks } = require('./countries');
const { COMMON_RULES } = require('./validation');

const SESSION_HOURS = 10;
const ROLE_RANK = { viewer: 1, operator: 2, admin: 3 };

// config: the frozen object from loadConfig().
function createApp({ db, config }) {
  const { sessionSecret, apiKeyPepper } = config;
  const svc = createService(db, { authority: createAuthority(config), retryBaseMs: config.worker.retryBaseMs });
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '25mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain', 'application/xml', 'text/xml'], limit: '25mb' }));  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    next();
  });

  // ---- sessions (HMAC-signed cookie) --------------------------------------
  const sign = (v) => crypto.createHmac('sha256', sessionSecret).update(v).digest('base64url');
  const makeToken = (u) => {
    const body = Buffer.from(JSON.stringify({ u: u.username, r: u.role, e: Date.now() + SESSION_HOURS * 3600000 })).toString('base64url');
    return `${body}.${sign(body)}`;
  };
  function readToken(req) {
    const m = /(?:^|;\s*)edoc_session=([^;]+)/.exec(req.headers.cookie || '');
    if (!m) return null;
    const [body, sig] = m[1].split('.');
    if (!body || !sig) return null;
    const expected = sign(body);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const s = JSON.parse(Buffer.from(body, 'base64url').toString());
    return s.e > Date.now() ? { username: s.u, role: s.r } : null;
  }
  const requireRole = (role) => (req, res, next) => {
    const user = readToken(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    if (ROLE_RANK[user.role] < ROLE_RANK[role]) return res.status(403).json({ error: `Requires role ${role}` });
    req.user = user;
    next();
  };
  const viewer = requireRole('viewer');
  const operator = requireRole('operator');
  const admin = requireRole('admin');

  // CSRF: state-changing UI calls must carry a custom header, which a
  // cross-site form post cannot set.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.path.startsWith('/v1/')) return next();
    if (req.get('x-requested-with') !== 'edoc-ui') return res.status(403).json({ error: 'Missing X-Requested-With header' });
    next();
  });

  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      const status = e instanceof ActionError ? e.status : 500;
      if (status === 500) console.error(e);
      res.status(status).json({ error: status === 500 ? 'Internal error' : e.message });
    }
  };

  // ---- auth ----------------------------------------------------------------
  app.post('/api/login', wrap((req, res) => {
    const { username, password } = req.body || {};
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
    if (!u || !verifySecret(String(password || ''), u.password_hash)) throw new ActionError('Invalid username or password', 401);
    res.set('Set-Cookie', `edoc_session=${makeToken(u)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${config.server.cookieSecure ? '; Secure' : ''}`);
    svc.audit(null, u.username, 'LOGIN', null, null, null);
    return { username: u.username, role: u.role };
  }));
  app.post('/api/logout', (req, res) => {
    res.set('Set-Cookie', 'edoc_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    res.json({ ok: true });
  });
  app.get('/api/me', viewer, (req, res) => res.json(req.user));
  app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

  // ---- machine ingestion (real-time API for source ERPs) -------------------
  // POST /api/v1/documents with header X-API-Key. Body: one document, an array
  // of documents, CSV (Content-Type: text/csv), or UBL 2.1 XML
  // (Content-Type: application/xml).
  const sourceForRequest = (req) => {
    const src = findSourceSystemByKey(db, req.get('x-api-key'), apiKeyPepper);
    if (!src) throw new ActionError('Invalid, revoked or missing API key', 401);
    return src;
  };
  app.post('/api/v1/documents', wrap((req, res) => {
    const src = sourceForRequest(req);
    const opts = { sourceSystem: src.id, channel: 'API', actor: `api:${src.id}` };
    const out = typeof req.body === 'string' && req.is(['application/xml', 'text/xml'])
      ? svc.ingestXml(req.body, opts)
      : typeof req.body === 'string'
      ? svc.ingestCsv(req.body, opts)
      : svc.ingest(Array.isArray(req.body?.documents) ? req.body.documents : req.body, opts);
    res.status(out.results.every((r) => r.ok) ? 202 : 207);
    return out;
  }));
  app.get('/api/v1/documents/:id', wrap((req) => {
    const src = sourceForRequest(req);
    const d = svc.get(req.params.id);
    if (d.source_system !== src.id) throw new ActionError('Document not found', 404);
    return { id: d.id, docNumber: d.doc_number, status: d.status, authorityRef: d.authority_ref, validation: d.validation, authorityResponse: d.authority_response };
  }));

  // ---- UI batch upload -----------------------------------------------------
  app.post('/api/batches', operator, wrap((req) => {
    const { sourceSystem, fileName, format, content } = req.body || {};
    if (typeof content !== 'string' || !content.trim()) throw new ActionError('File content is empty');
    const opts = { sourceSystem, channel: 'BATCH_UPLOAD', actor: req.user.username, fileName };
    if (format === 'csv') return svc.ingestCsv(content, opts);
    if (format === 'xml') return svc.ingestXml(content, opts);
    let parsed;
    try { parsed = JSON.parse(content); } catch { throw new ActionError('File is not valid JSON'); }
    return svc.ingest(Array.isArray(parsed?.documents) ? parsed.documents : parsed, { ...opts, format: 'json' });
  }));

  // ---- cockpit -------------------------------------------------------------
  app.get('/api/documents', viewer, wrap((req) => svc.list(req.query)));
  app.get('/api/documents/export.csv', viewer, wrap((req, res) => {
    const { rows } = svc.list({ ...req.query, limit: 1000 });
    const cols = ['id', 'source_system', 'country', 'company_code', 'doc_type', 'doc_number', 'issue_date', 'currency', 'seller_tax_id', 'seller_name', 'buyer_tax_id', 'buyer_name', 'net_amount', 'tax_amount', 'gross_amount', 'status', 'authority_ref', 'errorCount', 'updated_at'];
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@]/.test(s)) s = `'${s}`; // spreadsheet formula injection
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="edocuments.csv"' });
    res.send([cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n'));
  }));
  app.get('/api/documents/:id', viewer, wrap((req) => svc.get(req.params.id)));
  app.get('/api/documents/:id/payload', viewer, wrap((req, res) => {
    const d = svc.get(req.params.id);
    if (!d.payload) throw new ActionError('No payload: the document has not passed validation', 404);
    const ext = d.payload_format === 'xml' ? 'xml' : 'json';
    res.set({ 'Content-Type': ext === 'xml' ? 'application/xml' : 'application/json', 'Content-Disposition': `attachment; filename="${d.id}.${ext}"` });
    res.send(d.payload);
  }));
  app.put('/api/documents/:id', operator, wrap((req) => svc.update(req.params.id, req.body, req.user.username) && svc.get(req.params.id)));

  const ACTIONS = {
    submit: (id, u) => svc.submit(id, u),
    revalidate: (id, u) => svc.revalidate(id, u),
    'apply-fixes': (id, u) => svc.applyFixes(id, u),
    discard: (id, u, b) => svc.discard(id, u, b.reason),
    cancel: (id, u, b) => svc.cancel(id, u, b.reason),
    refresh: (id, u) => svc.refresh(id, u),
  };
  app.post('/api/documents/:id/:action', operator, wrap(async (req) => {
    const fn = ACTIONS[req.params.action];
    if (!fn) throw new ActionError('Unknown action', 404);
    await fn(req.params.id, req.user.username, req.body || {});
    return svc.get(req.params.id);
  }));
  app.post('/api/documents-bulk', operator, wrap(async (req) => {
    const { action, ids, reason } = req.body || {};
    const fn = ACTIONS[action];
    if (!fn) throw new ActionError('Unknown action');
    if (!Array.isArray(ids) || !ids.length) throw new ActionError('No documents selected');
    const results = [];
    for (const id of ids.slice(0, 500)) {
      try { await fn(id, req.user.username, { reason }); results.push({ id, ok: true }); } catch (e) { results.push({ id, ok: false, error: e.message }); }
    }
    return { results };
  }));

  app.get('/api/dashboard', viewer, wrap(() => svc.dashboard()));
  app.get('/api/audit', viewer, wrap((req) => svc.auditLog(req.query)));
  app.get('/api/countries', viewer, (req, res) => res.json({ common: COMMON_RULES, packs: listPacks() }));

  // ---- administration ------------------------------------------------------
  // The plain key is returned only in the response that creates it; only its
  // hash is stored. Keys of systems managed by .env cannot be changed here.
  app.get('/api/source-systems', viewer, (req, res) => res.json(
    db.prepare(`SELECT id, name, erp_type, auto_submit, active, created_at, key_status, key_updated_at,
      managed_by_env, key_hash_scheme <> '${KEY_SCHEME}' AS legacy_hash FROM source_systems ORDER BY id`).all(),
  ));
  app.post('/api/source-systems', admin, wrap((req) => {
    const { id, name, erpType, autoSubmit = true } = req.body || {};
    if (!/^[A-Z0-9_-]{2,40}$/.test(id || '')) throw new ActionError('ID must be 2-40 characters: A-Z, 0-9, "-" or "_"');
    if (!name || !erpType) throw new ActionError('Name and ERP type are required');
    if (db.prepare('SELECT 1 FROM source_systems WHERE id = ?').get(id)) throw new ActionError('Source system already exists', 409);
    const key = newApiKey();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO source_systems (id, name, erp_type, api_key_hash, auto_submit, active, created_at, key_hash_scheme, key_status, key_updated_at, managed_by_env) VALUES (?,?,?,?,?,1,?,?,'active',?,0)")
      .run(id, name, erpType, hashApiKey(key, apiKeyPepper), autoSubmit ? 1 : 0, now, KEY_SCHEME, now);
    svc.audit(null, req.user.username, 'SOURCE_SYSTEM_CREATED', null, null, { id });
    return { id, apiKey: key };
  }));
  const uiManagedSource = (id) => {
    const s = db.prepare('SELECT * FROM source_systems WHERE id = ?').get(id);
    if (!s) throw new ActionError('Not found', 404);
    if (s.managed_by_env) throw new ActionError(`The API key of ${id} is managed by .env; change it there and restart`, 409);
    return s;
  };
  app.post('/api/source-systems/:id/rotate-key', admin, wrap((req) => {
    const s = uiManagedSource(req.params.id);
    const key = newApiKey();
    db.prepare("UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_status = 'active', key_updated_at = ? WHERE id = ?")
      .run(hashApiKey(key, apiKeyPepper), KEY_SCHEME, new Date().toISOString(), s.id);
    svc.audit(null, req.user.username, 'API_KEY_ROTATED', null, null, { id: s.id });
    return { id: s.id, apiKey: key };
  }));
  app.post('/api/source-systems/:id/revoke-key', admin, wrap((req) => {
    const s = uiManagedSource(req.params.id);
    db.prepare("UPDATE source_systems SET key_status = 'revoked', key_updated_at = ? WHERE id = ?").run(new Date().toISOString(), s.id);
    svc.audit(null, req.user.username, 'API_KEY_REVOKED', null, null, { id: s.id });
    return { ok: true };
  }));
  app.patch('/api/source-systems/:id', admin, wrap((req) => {
    const s = db.prepare('SELECT * FROM source_systems WHERE id = ?').get(req.params.id);
    if (!s) throw new ActionError('Not found', 404);
    const { autoSubmit, active } = req.body || {};
    db.prepare('UPDATE source_systems SET auto_submit = ?, active = ? WHERE id = ?')
      .run(autoSubmit === undefined ? s.auto_submit : autoSubmit ? 1 : 0, active === undefined ? s.active : active ? 1 : 0, s.id);
    svc.audit(null, req.user.username, 'SOURCE_SYSTEM_UPDATED', null, null, { id: s.id, autoSubmit, active });
    return { ok: true };
  }));
  app.get('/api/users', admin, (req, res) => res.json(db.prepare('SELECT username, role, created_at FROM users ORDER BY username').all()));
  app.post('/api/users', admin, wrap((req) => {
    const { username, password, role } = req.body || {};
    if (!/^[a-z0-9._-]{3,40}$/i.test(username || '')) throw new ActionError('Username must be 3-40 characters');
    if (!password || password.length < 8) throw new ActionError('Password must be at least 8 characters');
    if (!ROLE_RANK[role]) throw new ActionError('Role must be viewer, operator or admin');
    db.prepare('INSERT INTO users VALUES (?,?,?,?) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role')
      .run(username, hashSecret(password), role, new Date().toISOString());
    svc.audit(null, req.user.username, 'USER_SAVED', null, null, { username, role });
    return { ok: true };
  }));

  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use('/samples', express.static(path.join(__dirname, '..', 'samples')));

  return { app, svc };
}

module.exports = { createApp };
