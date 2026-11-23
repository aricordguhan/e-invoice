// SAP Document and Reporting Compliance (DRC), cloud edition, on SAP BTP.
//
// With this connector the app hands each validated document to DRC, and DRC
// does the country submission (for the UAE: to the ASP / Peppol network). The
// cockpit then tracks the status that DRC returns.
//
// Authentication: OAuth2 client credentials from the BTP service key
// (DRC_TOKEN_URL, DRC_CLIENT_ID, DRC_CLIENT_SECRET). The access token is cached
// until shortly before it expires.
//
// The exact DRC endpoint paths and field names depend on the API you use from
// the SAP Business Accelerator Hub, so they are settings rather than code:
//   DRC_SUBMIT_PATH   path of the "send document" call, appended to DRC_BASE_URL
//   DRC_STATUS_PATH   path of the "get status" call; {id} is replaced by the ID
//                     that the submit call returned
//   DRC_SEND_AS       payload  = send the country file the app generated (PINT AE XML)
//                     document = send the app's canonical invoice JSON
// Every DRC reply is stored in full under "Authority response", so the mapping
// below can be adjusted once real replies have been seen.
//
// Errors: network failures, HTTP 429 and 5xx are retryable (the worker retries
// with back-off); 401/403 and other 4xx replies are not, and show DRC's message.

const ACCEPTED_WORDS = ['accept', 'success', 'complete', 'reported', 'delivered', 'cleared', 'sent', 'approved'];
const REJECTED_WORDS = ['reject', 'error', 'fail', 'invalid', 'denied', 'cancel'];
const ID_FIELDS = ['id', 'ID', 'uuid', 'UUID', 'eDocumentId', 'edocumentId', 'documentId', 'messageId', 'MessageId', 'requestId', 'ticket'];
const STATUS_FIELDS = ['status', 'Status', 'processStatus', 'ProcessStatus', 'state', 'State', 'eDocumentStatus', 'statusCode'];
const REFERENCE_FIELDS = ['authorityReference', 'reference', 'Reference', 'irn', 'Irn', 'IRN', 'clearanceId', 'peppolMessageId', 'uuid', 'UUID'];

class DrcError extends Error {
  constructor(message, { retryable = false, status = null } = {}) {
    super(message);
    this.retryable = retryable;
    this.httpStatus = status;
  }
}

// Finds the first field from `names` anywhere in a (possibly nested) reply,
// including OData's { d: { ... } } and { value: [ ... ] } wrappers.
function pick(obj, names, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return undefined;
  for (const n of names) {
    const v = obj[n];
    if (v !== undefined && v !== null && v !== '' && typeof v !== 'object') return v;
  }
  for (const v of Object.values(obj)) {
    const found = pick(Array.isArray(v) ? v[0] : v, names, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function classify(statusText) {
  const s = String(statusText || '').toLowerCase();
  if (REJECTED_WORDS.some((w) => s.includes(w))) return 'REJECTED';
  if (ACCEPTED_WORDS.some((w) => s.includes(w))) return 'ACCEPTED';
  return 'PENDING';
}

function messagesFrom(body) {
  const list = pick(body, ['message', 'Message', 'errorMessage', 'error_description', 'detail', 'text']);
  return list ? [{ code: String(pick(body, ['code', 'errorCode', 'Code']) || 'DRC'), message: String(list) }] : [];
}

function createDrcConnector(settings, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const missing = [['baseUrl', 'DRC_BASE_URL'], ['tokenUrl', 'DRC_TOKEN_URL'], ['clientId', 'DRC_CLIENT_ID'], ['clientSecret', 'DRC_CLIENT_SECRET'], ['submitPath', 'DRC_SUBMIT_PATH'], ['statusPath', 'DRC_STATUS_PATH']]
    .filter(([k]) => !settings[k]).map(([, env]) => env);
  const base = String(settings.baseUrl || '').replace(/\/+$/, '');
  const url = (p) => `${base}/${String(p).replace(/^\/+/, '')}`;
  let token = null;

  function notConfigured() {
    throw new DrcError(`SAP DRC connection is not configured: set ${missing.join(', ')} in .env`);
  }

  async function call(method, target, { body, headers = {}, auth } = {}) {
    let res;
    try {
      res = await fetchImpl(target, { method, headers: { Accept: 'application/json', ...headers, ...(auth ? { Authorization: auth } : {}) }, body });
    } catch (e) {
      throw new DrcError(`Could not reach SAP DRC (${new URL(target).host}): ${e.cause?.code || e.message}`, { retryable: true });
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 2000) }; }
    return { res, json };
  }

  async function accessToken() {
    if (token && token.expiresAt > now()) return token.value;
    const basic = Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64');
    const { res, json } = await call('POST', settings.tokenUrl, {
      auth: `Basic ${basic}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok || !json.access_token) {
      const why = json.error_description || json.error || `HTTP ${res.status}`;
      throw new DrcError(`SAP DRC login failed: ${why}. Check DRC_TOKEN_URL, DRC_CLIENT_ID and DRC_CLIENT_SECRET (BTP service key).`,
        { retryable: res.status >= 500 || res.status === 429, status: res.status });
    }
    token = { value: json.access_token, expiresAt: now() + Math.max(60, (Number(json.expires_in) || 3600) - 60) * 1000 };
    return token.value;
  }

  async function authed(method, path, opts = {}) {
    let { res, json } = await call(method, url(path), { ...opts, auth: `Bearer ${await accessToken()}` });
    if (res.status === 401) { // token revoked or expired early: log in once more
      token = null;
      ({ res, json } = await call(method, url(path), { ...opts, auth: `Bearer ${await accessToken()}` }));
    }
    if (!res.ok) {
      const msg = messagesFrom(json)[0]?.message || `HTTP ${res.status}`;
      const hint = res.status === 403 ? ' (the service key lacks the needed role/scope)' : res.status === 404 ? ' (check DRC_SUBMIT_PATH / DRC_STATUS_PATH)' : '';
      throw new DrcError(`SAP DRC refused the request: ${msg}${hint}`, { retryable: res.status >= 500 || res.status === 429, status: res.status });
    }
    return { res, json };
  }

  return {
    name: 'SAP DRC cloud edition',

    async submit({ country, payload, format, reference, doc }) {
      if (missing.length) notConfigured();
      const asDocument = settings.sendAs === 'document';
      const body = asDocument ? JSON.stringify({ country, reference, document: doc }) : payload;
      const contentType = asDocument ? 'application/json' : (format === 'xml' ? 'application/xml' : 'application/json');
      const { res, json } = await authed('POST', settings.submitPath, { body, headers: { 'Content-Type': contentType } });
      const location = res.headers.get('location');
      const id = pick(json, ID_FIELDS) || (location ? location.split('/').filter(Boolean).pop() : null);
      if (!id) throw new DrcError(`SAP DRC accepted the request but returned no document ID; reply: ${JSON.stringify(json).slice(0, 300)}`);
      return { ticket: String(id) };
    },

    async status({ ticket }) {
      if (missing.length) notConfigured();
      const { json } = await authed('GET', settings.statusPath.replace('{id}', encodeURIComponent(ticket)));
      const statusText = pick(json, STATUS_FIELDS);
      const state = classify(statusText);
      return {
        state,
        reference: state === 'ACCEPTED' ? String(pick(json, REFERENCE_FIELDS) || ticket) : undefined,
        messages: state === 'PENDING' ? [] : (messagesFrom(json).length ? messagesFrom(json) : [{ code: String(statusText || state), message: `SAP DRC status: ${statusText || state}` }]),
        raw: { drcStatus: statusText ?? null, drc: json },
      };
    },

    async cancel() {
      return { state: 'REJECTED', messages: [{ code: 'NOT_SUPPORTED', message: 'Cancel in SAP DRC directly; UAE corrections are made with a credit note' }], raw: {} };
    },

    // Used by scripts/drc-check.js: proves the service key works, nothing more.
    async checkLogin() {
      if (['baseUrl', 'tokenUrl', 'clientId', 'clientSecret'].some((k) => !settings[k])) notConfigured();
      await accessToken();
      return { expiresInSeconds: Math.round((token.expiresAt - now()) / 1000) };
    },
  };
}

module.exports = { createDrcConnector, classify, pick, DrcError };
