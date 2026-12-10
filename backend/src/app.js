const path = require('node:path');
const express = require('express');
const { verifySecret, hashApiKey, findSourceSystemByKey, newApiKey, KEY_SCHEME } = require('./db');
const { createService, ActionError } = require('./service');
const { createAuthority } = require('./authority');
const { listPacks } = require('./countries');
const { COMMON_RULES } = require('./validation');
const { checkExcel, XLSX_MIME } = require('./excel');
const { renderInvoiceHtml, prettyXml, xmlViewPage, safeFileBase, readPush } = require('./views');
const { xmlToDocuments } = require('./xml-import');
const { createDrcCatch } = require('./drc-catch');
const { checkPushAuth, checkPushToken, logPushIn, oneLine, pushSummary } = require('./drc-push-in');

// Headers for pages that show stored text: scripts are blocked, so only the page's own style runs.
// They are shown inside the app's own preview modal (an iframe), so framing by our own site
// is allowed here (SAMEORIGIN / frame-ancestors 'self'); every other page keeps X-Frame-Options: DENY.
const DISPLAY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
  'Cache-Control': 'no-store',
};

// The operation a SAP DRC push calls (the child of SOAP Body), or the root element of a plain XML body.
function operationName(body) {
  const xml = String(body).replace(/<\?xml[^>]*\?>/, '');
  const inBody = /<(?:\w+:)?Body\b[^>]*>\s*<((?:\w+:)?[\w.-]+)/.exec(xml);
  return inBody ? inBody[1] : /<((?:\w+:)?[\w.-]+)/.exec(xml)?.[1] || null;
}

// The DcpPushService reply for response mode. Status is SUCCESS when the push was stored (it is
// processed afterwards, or kept as unmatched, unknown or duplicate), FAILURE when it could not be
// stored. On success Code and Description are empty. On failure Code is ERROR and Description a short,
// fixed, safe sentence: never a stack trace, a database message or a secret. Child elements are not
// namespace-qualified, and there is no whitespace between elements.
const DRC_DESCRIPTION_MAX = 200;
const xmlEscape = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
function drcResponseXml({ status = 'SUCCESS', code = '', description = '' } = {}) {
  const text = String(description).slice(0, DRC_DESCRIPTION_MAX);
  return '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
    + '<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
    + '<ExternalResponse></ExternalResponse>'
    + `<Message><Code>${xmlEscape(code)}</Code><Description>${xmlEscape(text)}</Description></Message>`
    + `<Status>${xmlEscape(status)}</Status>`
    + '</n0:DcpPushServiceResponse></soap:Body></soap:Envelope>';
}

// Replies to a SAP DRC push, in the shape chosen by DRC_PUSH_REPLY:
//   response   (default) HTTP 200, "text/xml; charset=UTF-8", DcpPushServiceResponse with Status
//              (outcome = { status, code, description }, see drcResponseXml)
//   soap       the reply the app sent before the envelope modes (text/xml, soapenv prefix);
//              a non-SOAP body gets {"ok":true} as before
//   soap-full  the same empty DcpPushServiceResponse, with the "soap-env" prefix and the
//              full Content-Type; for when SAP's push target expects the complete envelope
//   envelope   HTTP 200, text/xml, an empty SOAP envelope: <soap:Body/>
//   empty      HTTP 200 with no body
function sendDrcReply(res, body, mode, outcome = { status: 'SUCCESS' }) {
  if (outcome.duplicate) res.setHeader('X-DRC-Duplicate', 'true');
  if (mode === 'empty') return res.status(200).end();
  // A raw (non-SOAP) caller gets JSON; a SOAP envelope keeps the configured
  // DcpPushServiceResponse shape, so SAP never sees an unexpected reply.
  if (outcome.duplicate && !/Envelope/.test(body)) return res.json({ ok: true, duplicate: true });
  if (mode === 'response') {
    // Set by hand so the header is exactly "text/xml; charset=UTF-8" (express would rewrite the charset).
    res.status(200);
    res.setHeader('Content-Type', 'text/xml; charset=UTF-8');
    return res.end(drcResponseXml(outcome));
  }
  if (mode === 'envelope') {
    return res.status(200).type('text/xml').send('<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body/></soap:Envelope>');
  }
  if (!/Envelope/.test(body)) return res.json({ ok: true, ...(outcome.duplicate ? { duplicate: true } : {}) });
  if (mode === 'soap-full') {
    return res.status(200).type('text/xml; charset=utf-8').send('<?xml version="1.0" encoding="utf-8"?>'
      + '<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Header/><soap-env:Body>'
      + '<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"/>'
      + '</soap-env:Body></soap-env:Envelope>');
  }
  // Same reply shape as the S/4HANA DcpPushService (RFC-style SOAP): an empty response element.
  return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header/><soapenv:Body><n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"/></soapenv:Body></soapenv:Envelope>');
}

// The first invoice in a received UBL document, read like an upload (for its HTML view). null if unreadable.
function incomingDocumentOf(xml) {
  try {
    return xmlToDocuments(xml)[0] ?? null;
  } catch {
    return null;
  }
}

const LEGACY_EXCEL_TYPES =['application/vnd.ms-excel', 'application/vnd.ms-excel.sheet.macroenabled.12', 'application/vnd.ms-excel.sheet.binary.macroenabled.12'];

const jwt = require('jsonwebtoken');
const { createUserRoutes } = require('./users');

const SESSION_HOURS = 8;
const ROLE_RANK = { viewer: 1, operator: 2, admin: 3 };

// config: the frozen object from loadConfig().
function createApp({ db, config }) {
  const { jwtSecret, apiKeyPepper } = config;
  const svc = createService(db, { authority: createAuthority(config), retryBaseMs: config.worker.retryBaseMs });
  const app = express();
  app.disable('x-powered-by');
  // Behind the Hostinger reverse proxy, trust its X-Forwarded-* headers so Express
  // sees the HTTPS connection when the session cookie is marked Secure.
  if (config.server.cookieSecure) app.set('trust proxy', 1);

  // Hostinger stops the process after 300 s without requests, and the worker timer
  // stops with it. After every request that can queue work (anything but GET) and
  // after health checks, run one worker pass once the response has gone out.
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path === '/api/health') res.on('finish', () => svc.kick());
    next();
  });

  // ---- SAP DRC push (validation errors / status from the BTP destination) ----
  // Two paths, one handler: /api/v1/drc/push (Basic auth, as before) and
  // /api/v1/drc/push/:token (for SAP pushes that send no Authorization header: the
  // token is in the URL, and DRC_PUSH_SYSTEM_ID can limit it to some systemid values).
  // Any method. Every request is logged ("[drc push-in]", see drc-push-in.js) before it is
  // answered. GET/HEAD with "X-CSRF-Token: fetch" is the S/4-style handshake: 200 without auth.
  // Registered before the JSON/XML parsers so the body is kept exactly as sent.
  const drcPushBody = express.text({ type: () => true, limit: config.drc.pushMaxBody || '5mb' });
  // Push log (drc_push_log): one row per request, accepted or not, written once the reply has
  // gone out (res 'finish'), so it never delays or changes what SAP gets. The handler and the
  // body-error handler fill res.locals.drcPushLog with fixed facts only: never the body, the
  // headers, the credentials or the URL token. A failed insert is a warning, nothing more.
  const drcPushLogStart = (req, res, next) => {
    const started = Date.now();
    const entry = {
      at: new Date(started).toISOString(),
      method: req.method,
      pathKind: req.params.token !== undefined ? 'token' : req.get('authorization') ? 'basic' : 'none',
      systemId: req.get('systemid') || null,
    };
    res.locals.drcPushLog = entry;
    res.on('finish', () => {
      try {
        entry.httpStatus = res.statusCode;
        entry.durationMs = Date.now() - started;
        if (!entry.reason && res.statusCode >= 500) entry.reason = 'internal error';
        const declared = Number(req.get('content-length'));
        entry.bytes = req.get('content-length') && Number.isFinite(declared) ? declared
          : typeof req.body === 'string' ? Buffer.byteLength(req.body, 'utf8') : null;
        svc.logPushAttempt(entry).catch((e) => console.warn(`[drc push-log] could not write the log row: ${e.message}`));
      } catch (e) {
        console.warn(`[drc push-log] could not write the log row: ${e.message}`);
      }
    });
    next();
  };
  let pushUnconfiguredWarned = false;
  const drcPush = async (req, res) => {
    const pushLog = res.locals.drcPushLog || {};
    const { pushUser, pushPassword, pushToken, pushSystemIds } = config.drc || {};
    const handshake = ['GET', 'HEAD'].includes(req.method) && String(req.get('x-csrf-token') || '').toLowerCase() === 'fetch';
    const basic = checkPushAuth(req.get('authorization'), pushUser, pushPassword);
    const onToken = req.params.token !== undefined;
    const token = onToken ? checkPushToken(req.params.token, req.get('systemid'), pushToken, pushSystemIds) : null;
    const configured = Boolean((pushUser && pushPassword) || pushToken);
    const accepted = basic.ok || Boolean(token?.ok);
    const result = handshake ? 200 : !configured ? 503 : accepted ? 200 : 401;
    // On the token path a failed token check is the reason to give; otherwise the Basic-auth reason.
    const reason = result === 503 ? 'DRC_PUSH_USER/DRC_PUSH_PASSWORD and DRC_PUSH_TOKEN are not set'
      : result === 401 ? (token && !token.ok ? token.reason : basic.reason) : null;
    // Best-effort classification for refused pushes. This only reads the parsed request body to
    // label the log row; it never stores or processes the push and must never affect SAP's reply.
    // A body-parser rejection (for example, an oversized body) never reaches this handler.
    if (!handshake && (result === 401 || result === 503) && typeof req.body === 'string' && req.body) {
      try {
        const refused = readPush(req.body);
        Object.assign(pushLog, { kind: refused.kind || null, action: refused.action || null, documentId: refused.documentId || null });
      } catch { /* Logging is best-effort; preserve the existing refusal response. */ }
    }
    logPushIn(console.log, req, { info: basic.info, result, reason, debug: config.drc.pushDebug });

    pushLog.reason = handshake ? 'handshake' : result === 503 ? 'push not configured' : result === 401 ? 'bad credentials' : null;
    if (handshake) return res.set('x-csrf-token', 'dummy').status(200).end();
    if (result === 503) {
      // One warning per process: a broken deployment should not flood the log.
      if (!pushUnconfiguredWarned) {
        pushUnconfiguredWarned = true;
        console.warn('[drc push] refusing pushes: set DRC_PUSH_USER and DRC_PUSH_PASSWORD, or DRC_PUSH_TOKEN');
      }
      return res.status(503).json({ error: 'DRC push is not configured: set DRC_PUSH_USER and DRC_PUSH_PASSWORD, or DRC_PUSH_TOKEN' });
    }
    if (result === 401) { res.set('WWW-Authenticate', 'Basic realm="drc-push"'); return res.status(401).json({ error: 'Unauthorized' }); }
    console.log(`[drc push-in]   accepted by: ${basic.ok ? 'basic auth' : 'token'}`);
    pushLog.pathKind = basic.ok ? 'basic' : 'token';
    const body = typeof req.body === 'string' ? req.body : '';
    if (req.method !== 'POST') { pushLog.reason = 'no content (not a POST)'; return res.status(200).end(); }
    // Read here for the log and the reply; the store and processing use the same body.
    const info = readPush(body);
    Object.assign(pushLog, { kind: info.kind || null, action: info.action || null, documentId: info.documentId || null });
    const systemId = req.get('systemid') || null;
    const partnerId = req.get('partnerid') || null;
    const reply = config.drc.pushReply;
    const summary = { systemId, action: info.action || '-', documentType: info.documentType || '-', documentId: info.documentId || '-', kind: info.kind, reply };
    if (config.drc.pushDebug) {
      console.log(`[drc push] Content-Type=${req.get('content-type') || '-'} SOAPAction=${req.get('soapaction') || '-'} bytes=${Buffer.byteLength(body, 'utf8')}`);
      console.log(`[drc push-in]   body (first 2000 characters of ${body.length}):\n${body.slice(0, 2000)}`);
    }
    // Only the INSERT happens before the reply (a cold start should answer SAP quickly).
    // Matching and status changes follow the reply.
    const started = Date.now();
    let stored = null;
    // SUCCESS means the push is stored, so SAP may treat it as received. FAILURE tells SAP that
    // it was not stored. Descriptions are fixed sentences: the error detail stays in the server log.
    let outcome = { status: 'SUCCESS' };
    if (!/<[A-Za-z_][^>]*>/.test(body)) {
      outcome = { status: 'FAILURE', code: 'ERROR', description: 'The request is not a readable SOAP message' };
      console.error('[drc push] the request body is not XML; not stored');
    } else {
      try {
        stored = await svc.storeDrcPush({ body, contentType: req.get('content-type') || null, systemId, partnerId });
      } catch (e) {
        console.error('[drc push] could not store the message:', e.message);
        outcome = { status: 'FAILURE', code: 'ERROR', description: 'The push could not be stored; please send it again' };
      }
    }
    summary.status = outcome.status;
    if (stored !== null && stored.duplicateOf !== null) outcome = { ...outcome, duplicate: true };
    pushLog.replyStatus = outcome.status;
    pushLog.pushId = stored?.id ?? null;
    pushLog.reason = stored === null
      ? (/<[A-Za-z_][^>]*>/.test(body) ? 'could not be stored' : 'not a readable SOAP message')
      : stored.duplicateOf !== null ? 'duplicate' : 'stored';
    sendDrcReply(res, body, reply, outcome);
    if (stored === null) {
      console.log(pushSummary({ ...summary, result: 'not-stored' }));
      console.log(`[access] POST /api/v1/drc/push 200 ${Date.now() - started}ms doc=- (not stored)`);
      return;
    }
    if (stored.duplicateOf !== null) {
      // SAP re-sent a push it already delivered: stored for the record, nothing else changes.
      console.log(`[drc push] duplicate of pushId=${stored.duplicateOf} (stored as pushId=${stored.id})`);
      console.log(pushSummary({ ...summary, result: 'duplicate', duplicate: true }));
      return;
    }
    try {
      const out = await svc.processDrcPush(stored.id, { body, contentType: req.get('content-type') || null });
      const docNumber = await svc.docNumberOf(out.documentId);
      if (out.result === 'buyer' || out.result === 'buyer-unmatched') {
        console.log(`[drc push] buyer-side push (AltPartnerId is a buyer participant): ${out.incomingId ? 'kept with the incoming document' : 'no incoming document; kept under "Unmatched pushes"'}; no outgoing document changed`);
      }
      if (out.result === 'unmatched') console.warn(`[drc push] no document matches DocumentId=${summary.documentId} DocumentName=${info.documentName || '-'}; kept under "Unmatched pushes"`);
      console.log(pushSummary({ ...summary, result: out.result }));
      console.log(`[access] POST /api/v1/drc/push 200 ${Date.now() - started}ms doc=${docNumber || '-'} push=${stored.id}`);
    } catch (e) {
      // The raw body is already stored, so nothing received is lost.
      console.error('[drc push] could not process the message (raw body kept):', e.message);
      console.log(pushSummary({ ...summary, result: 'error' }));
    }
  };
  // Express 4 does not catch a rejected async handler: errors go to next() so the request is answered.
  const drcPushRoute = (req, res, next) => drcPush(req, res).catch(next);
  app.all('/api/v1/drc/push', drcPushLogStart, drcPushBody, drcPushRoute);
  app.all('/api/v1/drc/push/:token', drcPushLogStart, drcPushBody, drcPushRoute);
  // A body the parser rejects (too large, broken encoding) is a 400, never a 500.
  app.use('/api/v1/drc/push', (err, req, res, next) => {
    if (!err) return next();
    const tooLarge = err.type === 'entity.too.large' || err.status === 413;
    if (res.locals.drcPushLog && !res.headersSent) res.locals.drcPushLog.reason = tooLarge ? 'body too large' : 'body could not be read';
    console.warn(`[drc push-in] rejected ${req.method} ${req.originalUrl?.replace(/^(\/api\/v1\/drc\/push)\/[^?]*/, '$1/<redacted>')}: ${tooLarge ? 'body too large' : err.message}`);
    res.status(400).json({ error: tooLarge ? 'The push body is larger than DRC_PUSH_MAX_BODY' : 'The push body could not be read' });
  });

  app.use(express.json({ limit: '25mb' }));
  app.use(express.text({ type: ['text/csv', 'text/plain', 'application/xml', 'text/xml'], limit: '25mb' }));  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    next();
  });

  // ---- sessions: JWT (HS256) ----------------------------------------------
  // The token goes in an httpOnly, SameSite=Strict cookie (browser) or in an
  // "Authorization: Bearer" header (API clients). Every request re-reads the user
  // from the database, so a deleted, deactivated or reset user stops working at
  // once, and a role change applies at once.
  const COOKIE = 'edoc_session';
  const TOKEN_TTL = `${SESSION_HOURS}h`;
  const cookieHeader = (value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${config.server.cookieSecure ? '; Secure' : ''}`;
  const tokenFrom = (req) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
    if (bearer) return bearer[1];
    const cookie = /(?:^|;\s*)edoc_session=([^;]+)/.exec(req.headers.cookie || '');
    return cookie ? cookie[1] : null;
  };
  async function currentUser(req) {
    const token = tokenFrom(req);
    if (!token) return { error: 'Not signed in' };
    let claims;
    try {
      claims = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    } catch (e) {
      return { error: e.name === 'TokenExpiredError' ? 'Session expired. Sign in again.' : 'Not signed in' };
    }
    const u = await db.prepare('SELECT username, role, active, token_version FROM users WHERE username = ?').get(String(claims.sub || ''));
    if (!u || !Number(u.active) || Number(u.token_version) !== Number(claims.tv)) return { error: 'Not signed in' };
    return { user: { username: u.username, role: u.role } };
  }
  const requireRole = (role) => async (req, res, next) => {
    try {
      const { user, error } = await currentUser(req);
      if (!user) return res.status(401).json({ error });
      if (ROLE_RANK[user.role] < ROLE_RANK[role]) return res.status(403).json({ error: `Requires role ${role}` });
      req.user = user;
      next();
    } catch (e) {
      next(e);
    }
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
  app.post('/api/login', wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const u = await db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
    const valid = Boolean(u) && verifySecret(String(password || ''), u.password_hash);
    if (!valid || !Number(u.active)) {
      await svc.audit(null, String(username || '').slice(0, 64), 'LOGIN_FAILED', null, null, null);
      throw new ActionError('Invalid username or password', 401);
    }
    const token = jwt.sign({ username: u.username, role: u.role, tv: Number(u.token_version) }, jwtSecret, {
      algorithm: 'HS256', subject: u.username, expiresIn: TOKEN_TTL,
    });
    await db.prepare('UPDATE users SET last_login_at = ? WHERE username = ?').run(new Date().toISOString(), u.username);
    res.set('Set-Cookie', cookieHeader(token, SESSION_HOURS * 3600));
    await svc.audit(null, u.username, 'LOGIN', null, null, null);
    return { username: u.username, role: u.role, token };
  }));
  app.post('/api/logout', (req, res) => {
    res.set('Set-Cookie', cookieHeader('', 0));
    res.json({ ok: true });
  });
  app.get('/api/me', viewer, (req, res) => res.json(req.user));
  app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

  // ---- machine ingestion (real-time API for source ERPs) -------------------
  // POST /api/v1/documents with header X-API-Key. Body: one document, an array
  // of documents, CSV (Content-Type: text/csv), or UBL 2.1 XML
  // (Content-Type: application/xml).
  const sourceForRequest = async (req) => {
    const src = await findSourceSystemByKey(db, req.get('x-api-key'), apiKeyPepper);
    if (!src) throw new ActionError('Invalid, revoked or missing API key', 401);
    return src;
  };
  // Excel (.xlsx) arrives as a raw binary body; only this route reads that type.
  app.post('/api/v1/documents', express.raw({ type: [XLSX_MIME, ...LEGACY_EXCEL_TYPES], limit: '25mb' }), wrap(async (req, res) => {
    const src = await sourceForRequest(req);
    const opts = { sourceSystem: src.id, channel: 'API', actor: `api:${src.id}` };
    if (req.is(LEGACY_EXCEL_TYPES)) throw new ActionError('Macro-enabled and old .xls files are not accepted. Save the file as .xlsx.', 415);
    if (req.is(XLSX_MIME)) {
      if (!Buffer.isBuffer(req.body)) throw new ActionError('Empty Excel body', 400);
      const check = await checkExcel(req.body);
      if (!check.ok) {
        res.status(422).json({ error: 'The Excel file has problems and was not imported.', problems: check.problems });
        return;
      }
      const out = await svc.ingestCsv(check.csv, { ...opts, fileName: 'upload.xlsx' });
      res.status(out.results.every((r) => r.ok) ? 202 : 207);
      return out;
    }
    const out = await (typeof req.body === 'string' && req.is(['application/xml', 'text/xml'])
      ? svc.ingestXml(req.body, opts)
      : typeof req.body === 'string'
      ? svc.ingestCsv(req.body, opts)
      : svc.ingest(Array.isArray(req.body?.documents) ? req.body.documents : req.body, opts));
    res.status(out.results.every((r) => r.ok) ? 202 : 207);
    return out;
  }));
  app.get('/api/v1/documents/:id', wrap(async (req) => {
    const src = await sourceForRequest(req);
    const d = await svc.get(req.params.id);
    if (d.source_system !== src.id) throw new ActionError('Document not found', 404);
    return { id: d.id, docNumber: d.doc_number, status: d.status, authorityRef: d.authority_ref, validation: d.validation, authorityResponse: d.authority_response };
  }));

  // ---- UI batch upload -----------------------------------------------------
  // Excel upload from the Ingest page: raw .xlsx body; source system and file
  // name come in headers. The file is checked completely before anything is imported.
  app.post('/api/batches/xlsx', operator, express.raw({ type: [XLSX_MIME, ...LEGACY_EXCEL_TYPES], limit: '25mb' }), wrap(async (req, res) => {
    if (req.is(LEGACY_EXCEL_TYPES)) throw new ActionError('Macro-enabled and old .xls files are not accepted. Save the file as .xlsx.', 415);
    if (!Buffer.isBuffer(req.body) || !req.is(XLSX_MIME)) throw new ActionError('Send the file as an .xlsx workbook', 415);
    let fileName = 'upload.xlsx';
    try { fileName = decodeURIComponent(req.get('x-file-name') || fileName); } catch { /* keep default */ }
    const check = await checkExcel(req.body, { fileName });
    if (!check.ok) {
      res.status(422).json({ error: 'The Excel file has problems and was not imported.', problems: check.problems });
      return;
    }
    const out = await svc.ingestCsv(check.csv, { sourceSystem: req.get('x-source-system') || null, channel: 'BATCH_UPLOAD', actor: req.user.username, fileName });
    return { ...out, check: check.summary };
  }));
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
  app.get('/api/documents/export.csv', viewer, wrap(async (req, res) => {
    const { rows } = await svc.list({ ...req.query, limit: 1000 });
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
  app.get('/api/documents/:id/payload', viewer, wrap(async (req, res) => {
    const d = await svc.get(req.params.id);
    if (!d.payload) throw new ActionError('No payload: the document has not passed validation', 404);
    const ext = d.payload_format === 'xml' ? 'xml' : 'json';
    res.set({ 'Content-Type': ext === 'xml' ? 'application/xml' : 'application/json', 'Content-Disposition': `attachment; filename="${d.id}.${ext}"` });
    res.send(d.payload);
  }));
  app.put('/api/documents/:id', operator, wrap(async (req) => {
    await svc.update(req.params.id, req.body, req.user.username);
    return svc.get(req.params.id);
  }));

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
  // Only re-fetches/polls the response. Never submits the invoice again.
  app.post('/api/documents/:id/response/retry', admin, wrap(async (req) => {
    await svc.retryResponse(req.params.id, req.user.username);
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

  app.get('/api/drc/pushes', viewer, wrap(async () => (await svc.listDrcPushes()).map(({ body, ...p }) => ({ ...p, xml: `/api/drc/pushes/${p.id}/xml` }))));
  app.get('/api/drc/pushes/:id/xml', viewer, wrap(async (req, res) => { res.type('application/xml').send(await svc.drcPushContent(Number(req.params.id))); }));
  // Pretty-printed view of one push, in the browser.
  app.get('/api/drc/pushes/:id/view', viewer, wrap(async (req, res) => {
    const f = await svc.drcPushFile(Number(req.params.id));
    res.set(DISPLAY_HEADERS).type('html').send(xmlViewPage(f.label, prettyXml(f.xml)));
  }));
  // The same XML as a file, named after the document (4711_TDD.xml).
  app.get('/api/drc/pushes/:id/download', viewer, wrap(async (req, res) => {
    const f = await svc.drcPushFile(Number(req.params.id));
    res.set('Content-Disposition', `attachment; filename="${f.fileName}"`).type('application/xml').send(f.xml);
  }));
  // Every request to the push endpoint (accepted, refused or failed), newest first. Admin only.
  // ?result=success|failed|all, ?kind=TDD_RECEIPT…, ?limit= (at most 500).
  app.get('/api/drc/push-log', admin, wrap(async (req) => (await svc.pushLog(req.query))
    .map((r) => ({ ...r, view: r.push_id ? `/api/drc/pushes/${r.push_id}/view` : null }))));
  // Counts only (no row detail), for every signed-in user.
  app.get('/api/drc/push-log/summary', viewer, wrap(() => svc.pushLogSummary()));
  // Pushes that did not match any of our documents, and the incoming documents SAP DRC delivered to us.
  app.get('/api/drc/unmatched', viewer, wrap(async () => (await svc.unmatchedPushes()).map((p) => ({ ...p, view: `/api/drc/pushes/${p.id}/view`, download: `/api/drc/pushes/${p.id}/download` }))));
  app.get('/api/incoming', viewer, wrap(async () => (await svc.listIncoming()).map((i) => ({
    ...i, pushView: `/api/drc/pushes/${i.push_id}/view`, invoice: `/api/incoming/${encodeURIComponent(i.id)}/invoice.html`,
  }))));
  // Buyer-side receipts and FTA responses SAP pushed for one incoming document.
  app.get('/api/incoming/:id/attachments', viewer, wrap(async (req) => (await svc.incomingAttachments(req.params.id))
    .map((i) => ({ ...i, view: `/api/drc/pushes/${i.id}/view`, download: `/api/drc/pushes/${i.id}/download` }))));
  // The received invoice as a printable HTML page (same layout as our own invoices).
  app.get('/api/incoming/:id/invoice.html', viewer, wrap(async (req, res) => {
    const xml = await svc.incomingXml(req.params.id);
    const doc = incomingDocumentOf(xml);
    if (!doc) throw new ActionError('The received invoice could not be read', 422);
    res.set(DISPLAY_HEADERS).type('html').send(renderInvoiceHtml(doc, { id: req.params.id, status: 'RECEIVED' }));
  }));
  // Everything DRC pushed for one document (TDD, FTA response, delivery, receipts, errors).
  app.get('/api/documents/:id/attachments', viewer, wrap(async (req) => {
    const d = await svc.get(req.params.id);
    const items = await svc.attachmentsFor(d.id);
    return {
      document: d.doc_number,
      items: items.map((i) => ({ ...i, view: `/api/drc/pushes/${i.id}/view`, download: `/api/drc/pushes/${i.id}/download` })),
      invoice: { display: `/api/documents/${encodeURIComponent(d.id)}/invoice.html`, download: `/api/documents/${encodeURIComponent(d.id)}/invoice.html?download=1` },
    };
  }));
  // The invoice as a readable HTML page (display copy of the document).
  app.get('/api/documents/:id/invoice.html', viewer, wrap(async (req, res) => {
    const d = await svc.get(req.params.id);
    const html = renderInvoiceHtml(d.data, { id: d.id, status: d.status });
    if (req.query.download) res.set('Content-Disposition', `attachment; filename="${safeFileBase(d.doc_number)}.html"`);
    res.set(DISPLAY_HEADERS).type('html').send(html);
  }));
  app.get('/api/dashboard', viewer, wrap(() => svc.dashboard()));
  app.get('/api/audit', viewer, wrap((req) => svc.auditLog(req.query)));
  app.get('/api/countries', viewer, (req, res) => res.json({ common: COMMON_RULES, packs: listPacks() }));

  // ---- administration ------------------------------------------------------
  // The plain key is returned only in the response that creates it; only its
  // hash is stored. Keys of systems managed by .env cannot be changed here.
  app.get('/api/source-systems', viewer, wrap(() => db.prepare(`SELECT id, name, erp_type, auto_submit, active, created_at, key_status, key_updated_at,
      managed_by_env, key_hash_scheme <> '${KEY_SCHEME}' AS legacy_hash FROM source_systems ORDER BY id`).all()));
  app.post('/api/source-systems', admin, wrap(async (req) => {
    const { id, name, erpType, autoSubmit = true } = req.body || {};
    if (!/^[A-Z0-9_-]{2,40}$/.test(id || '')) throw new ActionError('ID must be 2-40 characters: A-Z, 0-9, "-" or "_"');
    if (!name || !erpType) throw new ActionError('Name and ERP type are required');
    if (await db.prepare('SELECT 1 FROM source_systems WHERE id = ?').get(id)) throw new ActionError('Source system already exists', 409);
    const key = newApiKey();
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO source_systems (id, name, erp_type, api_key_hash, auto_submit, active, created_at, key_hash_scheme, key_status, key_updated_at, managed_by_env) VALUES (?,?,?,?,?,1,?,?,'active',?,0)")
      .run(id, name, erpType, hashApiKey(key, apiKeyPepper), autoSubmit ? 1 : 0, now, KEY_SCHEME, now);
    await svc.audit(null, req.user.username, 'SOURCE_SYSTEM_CREATED', null, null, { id });
    return { id, apiKey: key };
  }));
  const uiManagedSource = async (id) => {
    const s = await db.prepare('SELECT * FROM source_systems WHERE id = ?').get(id);
    if (!s) throw new ActionError('Not found', 404);
    if (s.managed_by_env) throw new ActionError(`The API key of ${id} is managed by .env; change it there and restart`, 409);
    return s;
  };
  app.post('/api/source-systems/:id/rotate-key', admin, wrap(async (req) => {
    const s = await uiManagedSource(req.params.id);
    const key = newApiKey();
    await db.prepare("UPDATE source_systems SET api_key_hash = ?, key_hash_scheme = ?, key_status = 'active', key_updated_at = ? WHERE id = ?")
      .run(hashApiKey(key, apiKeyPepper), KEY_SCHEME, new Date().toISOString(), s.id);
    await svc.audit(null, req.user.username, 'API_KEY_ROTATED', null, null, { id: s.id });
    return { id: s.id, apiKey: key };
  }));
  app.post('/api/source-systems/:id/revoke-key', admin, wrap(async (req) => {
    const s = await uiManagedSource(req.params.id);
    await db.prepare("UPDATE source_systems SET key_status = 'revoked', key_updated_at = ? WHERE id = ?").run(new Date().toISOString(), s.id);
    await svc.audit(null, req.user.username, 'API_KEY_REVOKED', null, null, { id: s.id });
    return { ok: true };
  }));
  app.patch('/api/source-systems/:id', admin, wrap(async (req) => {
    const s = await db.prepare('SELECT * FROM source_systems WHERE id = ?').get(req.params.id);
    if (!s) throw new ActionError('Not found', 404);
    const { autoSubmit, active } = req.body || {};
    await db.prepare('UPDATE source_systems SET auto_submit = ?, active = ? WHERE id = ?')
      .run(autoSubmit === undefined ? s.auto_submit : autoSubmit ? 1 : 0, active === undefined ? s.active : active ? 1 : 0, s.id);
    await svc.audit(null, req.user.username, 'SOURCE_SYSTEM_UPDATED', null, null, { id: s.id, autoSubmit, active });
    return { ok: true };
  }));
  createUserRoutes({ app, db, svc, wrap, admin });

  // ---- diagnostic catch-all (DRC_CATCH_ALL=1 only) ----
  // After every route, so only requests nothing else answered reach it; before the
  // static files, which it passes through (GET/HEAD of a file that exists).
  if (config.drc.catchAll) {
    const frontendDir = path.join(__dirname, '..', '..', 'frontend');
    const samplesDir = path.join(__dirname, '..', 'samples');
    app.get('/api/drc/catch', admin, wrap(() => db.prepare('SELECT id, at, method, path, LENGTH(body) AS bytes FROM drc_catch ORDER BY id DESC LIMIT 200').all()));
    app.get('/api/drc/catch/:id/body', admin, wrap(async (req, res) => {
      const row = await db.prepare('SELECT id, body FROM drc_catch WHERE id = ?').get(Number(req.params.id));
      if (!row) throw new ActionError('Not found', 404);
      res.set('Content-Disposition', `attachment; filename="drc-catch-${row.id}.txt"`).type('text/plain; charset=utf-8').send(row.body);
    }));
    app.use(createDrcCatch({
      db, pushUser: config.drc.pushUser, pushPassword: config.drc.pushPassword, frontendDir, samplesDir,
    }));
    console.log('[setup] DRC_CATCH_ALL=1: unhandled requests are logged and stored. Set DRC_CATCH_ALL=0 once the diagnosis is done.');
  }

  app.use(express.static(path.join(__dirname, '..', '..', 'frontend')));
  app.use('/samples', express.static(path.join(__dirname, '..', 'samples')));

  return { app, svc };
}

module.exports = { createApp, drcResponseXml };
