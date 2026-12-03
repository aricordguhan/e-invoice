// Logging and authentication for POST /api/v1/drc/push ("push-in": what SAP sends).
// Every request is logged, whatever its method, and whatever the auth result.
// Secrets never reach the log: the password is only compared, and cookies,
// tokens and the Authorization value are redacted.
const crypto = require('node:crypto');
const { redactHeaders, safeUrl } = require('./drc-catch');

// One log value on one line.
const oneLine = (v) => String(v ?? '-').replace(/[\r\n\t]+/g, ' ').slice(0, 300);

// Reads the Authorization header: scheme (Basic, Bearer, none or other), and for
// Basic the username and password. The password is returned for the comparison
// only; it must never be logged.
function authInfo(header) {
  const value = String(header || '').trim();
  if (!value) return { scheme: 'none', user: null, password: null, malformed: false };
  const m = /^(\S+)\s*(.*)$/.exec(value);
  if (!m || m[1].toLowerCase() !== 'basic') {
    const scheme = m && m[1].toLowerCase() === 'bearer' ? 'Bearer' : 'other';
    return { scheme, user: null, password: null, malformed: false };
  }
  const decoded = Buffer.from(m[2].trim(), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return { scheme: 'Basic', user: null, password: null, malformed: true };
  return { scheme: 'Basic', user: decoded.slice(0, colon), password: decoded.slice(colon + 1), malformed: false };
}

// Decides the auth result. Returns { ok, reason, info }; reason is one of the
// 401 reasons: no auth header, wrong scheme, malformed Basic credentials,
// wrong user, wrong password.
function checkPushAuth(header, pushUser, pushPassword) {
  const info = authInfo(header);
  if (info.scheme === 'none') return { ok: false, reason: 'no auth header', info };
  if (info.scheme !== 'Basic') return { ok: false, reason: 'wrong scheme', info };
  if (info.malformed) return { ok: false, reason: 'malformed Basic credentials', info };
  if (info.user !== pushUser) return { ok: false, reason: 'wrong user', info };
  const given = Buffer.from(info.password);
  const want = Buffer.from(String(pushPassword ?? ''));
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return { ok: false, reason: 'wrong password', info };
  return { ok: true, reason: null, info };
}

// Token authentication for /api/v1/drc/push/:token. The token is the path segment;
// it must equal DRC_PUSH_TOKEN (constant time), and, when DRC_PUSH_SYSTEM_ID lists
// systems, the systemid header must be one of them. Returns { ok, reason }.
function checkPushToken(token, systemId, pushToken, allowedSystemIds = []) {
  if (!pushToken) return { ok: false, reason: 'no push token configured' };
  const given = Buffer.from(String(token ?? ''));
  const want = Buffer.from(pushToken);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return { ok: false, reason: 'wrong token' };
  if (allowedSystemIds.length && !allowedSystemIds.includes(systemId)) {
    return { ok: false, reason: systemId ? 'systemid not allowed' : 'no systemid header' };
  }
  return { ok: true, reason: null };
}

// The request path as logged: the token segment of /api/v1/drc/push/<token> is never printed.
function redactPushPath(url) {
  return String(url).replace(/^(\/api\/v1\/drc\/push)\/[^?]*/, '$1/<redacted>');
}

// The "[drc push-in]" lines for one request: the request line, the reason for a
// 401 (or 503), then every header with secrets redacted.
function logPushIn(log, req, { info, result, reason = null }) {
  const at = new Date().toISOString();
  log(`[drc push-in] ${at} ${req.method} ${oneLine(redactPushPath(safeUrl(req.originalUrl)))} ct=${oneLine(req.get('content-type'))} `
    + `len=${oneLine(req.get('content-length'))} ua=${oneLine(req.get('user-agent'))} `
    + `auth=${info.scheme} user=${oneLine(info.user)} result=${result}`);
  if (reason) log(`[drc push-in]   reason: ${reason}`);
  for (const [name, value] of Object.entries(redactHeaders(req.headers))) {
    log(`[drc push-in]   ${name}: ${oneLine(Array.isArray(value) ? value.join(', ') : value)}`);
  }
}

module.exports = { authInfo, checkPushAuth, checkPushToken, redactPushPath, logPushIn, oneLine };
