const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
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
// DRC_PROTOCOL=soap sends the way SAP S/4HANA does: the UBL document wrapped in
// a Standard Business Document Header (SBDH) inside a SOAP 1.1 envelope, posted
// to the Peppol Exchange service in DRC_SUBMIT_PATH (for example
// /cxf/PeppolSendDocumentTest). That service answers only "received"; the
// outcome (validation, delivery, FTA status) is shown in Peppol Exchange >
// Monitor, so in this mode the cockpit keeps the document as Submitted.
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

// DRC refused the document (a SOAP fault, e.g. a Schematron check failure).
// Not retryable: the same document gets the same answer. `messages` has one
// entry per rule, `raw` is the fault XML and `ticket` the SBDH instance ID.
class DrcRejection extends DrcError {
  constructor(message, { messages = [], raw = null, ticket = null } = {}) {
    super(message, { retryable: false });
    this.rejected = true;
    this.messages = messages;
    this.raw = raw;
    this.ticket = ticket;
  }
}

// The document cannot be put into a valid SBDH (missing or conflicting Peppol
// participant IDs). It is not a transmission error: sending it again would fail
// the same way, so the document is parked as VALIDATION_FAILED instead of retried.
class DrcValidationError extends DrcError {
  constructor(message, { field = null } = {}) {
    super(message, { retryable: false });
    this.validationFailed = true;
    this.field = field;
  }
}

const decodeXml = (s) => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&amp;/g, '&');

// Rule IDs as DRC and the Peppol Schematron print them: [ibr-143-ae],
// [ibr-tdd-…], [aligned-ibrp-…], or a bare PEPPOL-… identifier.
const RULE_ID = /\[((?:ibr|aligned-ibrp)[\w.-]*|PEPPOL-[\w.-]+)\]|(?<![\w[-])(PEPPOL-[A-Z0-9]+(?:-[A-Z0-9]+)*)(?![\w-])/g;

// Reads a SOAP Fault from a reply body. Returns null when there is none;
// otherwise the fault code and string, the raw fault XML, and one message per
// rule: the rule ID followed by the rule text up to the next rule.
function soapFault(text) {
  const m = /<(?:\w+:)?Fault\b[\s\S]*?<\/(?:\w+:)?Fault>/.exec(String(text || ''));
  if (!m) return null;
  const xml = m[0];
  const field = (name) => {
    const f = new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml);
    return f ? decodeXml(f[1]).replace(/\s+/g, ' ').trim() : '';
  };
  const faultCode = field('faultcode');
  const faultString = field('faultstring');
  // Tags become spaces so each rule's text runs on from its ID to the next one.
  const flat = decodeXml(xml.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const hits = [...flat.matchAll(RULE_ID)];
  const messages = hits.map((h, i) => ({
    severity: 'error',
    code: h[1] || h[2],
    message: flat.slice(h.index, i + 1 < hits.length ? hits[i + 1].index : flat.length).trim(),
  }));
  if (!messages.length) {
    messages.push({ severity: 'error', code: faultCode || 'SOAP_FAULT', message: faultString || flat.slice(0, 500) || 'SAP DRC returned a SOAP fault' });
  }
  const seen = new Set();
  const unique = messages.filter((x) => {
    const key = `${x.code}|${x.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { faultCode, faultString, messages: unique, raw: xml };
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

// Reads the first <cbc:EndpointID schemeID="..">value</cbc:EndpointID> inside the given party element.
function endpointIn(xml, partyTag) {
  const part = xml.split(`<cac:${partyTag}>`)[1] || '';
  const m = /<cbc:EndpointID schemeID="([^"]+)">([^<]+)<\/cbc:EndpointID>/.exec(part.split(`</cac:${partyTag}>`)[0]);
  return m ? `${m[1]}:${m[2]}` : null;
}

// Wraps a UBL Invoice / CreditNote in an SBDH, as SAP S/4HANA sends it to Peppol Exchange.
// senderId / receiverId are PEPPOL_SENDER_ID / PEPPOL_RECEIVER_ID: when set they override
// the EndpointIDs in the document. If both are present and differ, the document would go
// out as the wrong participant, so it is refused instead of sent (DrcValidationError).
function toSbdh(ublXml, { instanceId, createdAt, senderId = null, receiverId = null }) {
  const body = String(ublXml).replace(/^\s*<\?xml[^>]*\?>\s*/, '');
  const root = /^<(Invoice|CreditNote)\b/.exec(body)?.[1];
  if (!root) throw new DrcValidationError('SBDH mode needs a UBL Invoice or CreditNote payload (set DRC_SEND_AS=payload and DRC_ENVELOPE=sbdh)');
  const ns = `urn:oasis:names:specification:ubl:schema:xsd:${root}-2`;
  const customization = /<cbc:CustomizationID>([^<]+)</.exec(body)?.[1] || '';
  const docSender = endpointIn(body, 'AccountingSupplierParty');
  const docReceiver = endpointIn(body, 'AccountingCustomerParty');
  const sender = senderId || docSender;
  const receiver = receiverId || docReceiver;
  if (!sender || !receiver) {
    throw new DrcValidationError('SBDH mode needs a seller and a buyer Peppol participant ID: set PEPPOL_SENDER_ID and PEPPOL_RECEIVER_ID, or put both EndpointID values in the document', { field: !sender ? 'PEPPOL_SENDER_ID' : 'PEPPOL_RECEIVER_ID' });
  }
  if (senderId && docSender && senderId !== docSender) {
    throw new DrcValidationError(`PEPPOL_SENDER_ID (${senderId}) does not match the document's seller EndpointID (${docSender}); the document was not sent`, { field: 'PEPPOL_SENDER_ID' });
  }
  if (receiverId && docReceiver && receiverId !== docReceiver) {
    throw new DrcValidationError(`PEPPOL_RECEIVER_ID (${receiverId}) does not match the document's buyer EndpointID (${docReceiver}); the document was not sent`, { field: 'PEPPOL_RECEIVER_ID' });
  }
  const x = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  return `<sh:StandardBusinessDocument xmlns:sh="http://www.unece.org/cefact/namespaces/StandardBusinessDocumentHeader">
<sh:StandardBusinessDocumentHeader>
<sh:HeaderVersion>1.0</sh:HeaderVersion>
<sh:Sender><sh:Identifier Authority="iso6523-actorid-upis">${x(sender)}</sh:Identifier></sh:Sender>
<sh:Receiver><sh:Identifier Authority="iso6523-actorid-upis">${x(receiver)}</sh:Identifier></sh:Receiver>
<sh:DocumentIdentification>
<sh:Standard>${ns}</sh:Standard>
<sh:TypeVersion>2.1</sh:TypeVersion>
<sh:InstanceIdentifier>${x(instanceId)}</sh:InstanceIdentifier>
<sh:Type>${root}</sh:Type>
<sh:CreationDateAndTime>${x(createdAt)}</sh:CreationDateAndTime>
</sh:DocumentIdentification>
<sh:BusinessScope>
<sh:Scope><sh:Type>DOCUMENTID</sh:Type><sh:InstanceIdentifier>${x(`${ns}::${root}##${customization}::2.1`)}</sh:InstanceIdentifier></sh:Scope>
<sh:Scope><sh:Type>PROCESSID</sh:Type><sh:InstanceIdentifier/></sh:Scope>
</sh:BusinessScope>
</sh:StandardBusinessDocumentHeader>
${body.trim()}
</sh:StandardBusinessDocument>`;
}

// DRC_UUID_MODE (for testing why buyer-side S/4 systems do not get the TDD result):
//   hash      default: the UBL keeps the cbc:UUID the payload was built with (a hash of the key fields)
//   instance  cbc:UUID gets the same value as the SBDH InstanceIdentifier
//   omit      no cbc:UUID in the document (as SAP S/4 sends it)
// Returns { xml, mode, value }; value is the cbc:UUID sent (null when omitted).
function applyUuidMode(ublXml, mode, instanceId) {
  const xml = String(ublXml);
  const tag = /<cbc:UUID>([^<]*)<\/cbc:UUID>/;
  if (mode === 'instance') {
    return tag.test(xml)
      ? { xml: xml.replace(tag, `<cbc:UUID>${instanceId}</cbc:UUID>`), mode, value: instanceId }
      : { xml, mode, value: null };
  }
  if (mode === 'omit') return { xml: xml.replace(/[ \t]*<cbc:UUID>[^<]*<\/cbc:UUID>\r?\n?/, ''), mode, value: null };
  return { xml, mode: 'hash', value: tag.exec(xml)?.[1] ?? null };
}

const soapEnvelope = (inner) => `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header/><soapenv:Body>
${inner}
</soapenv:Body></soapenv:Envelope>`;

// fetch-like call over HTTPS that presents a client certificate (mTLS), for
// DRC_AUTH=x509. Returns { ok, status, headers.get(), text() } like fetch.
function mtlsFetch({ cert, key }) {
  const agent = new https.Agent({ cert, key, keepAlive: true });
  return (target, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = https.request(target, { method, headers, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode,
          headers: { get: (n) => { const v = res.headers[String(n).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : v ?? null; } },
          text: async () => text });
      });
    });
    req.on('error', (e) => reject(Object.assign(new Error(e.message), { cause: e })));
    if (body) req.write(body);
    req.end();
  });
}

function createDrcConnector(settings, { fetchImpl = globalThis.fetch, now = () => Date.now(), log = (...m) => console.log(...m) } = {}) {
  const x509 = settings.auth === 'x509';
  if (x509 && settings.certFile && settings.keyFile && fetchImpl === globalThis.fetch) {
    try {
      fetchImpl = mtlsFetch({ cert: fs.readFileSync(settings.certFile), key: fs.readFileSync(settings.keyFile) });
    } catch (e) {
      throw new DrcError(`Cannot read the DRC certificate or key file (DRC_CERT_FILE / DRC_KEY_FILE): ${e.message}`);
    }
  }
  const soap = settings.protocol === 'soap';
  const missing = [['baseUrl', 'DRC_BASE_URL'], ['tokenUrl', 'DRC_TOKEN_URL'], ['clientId', 'DRC_CLIENT_ID'], ...(x509 ? [['certFile', 'DRC_CERT_FILE'], ['keyFile', 'DRC_KEY_FILE']] : [['clientSecret', 'DRC_CLIENT_SECRET']]), ['submitPath', 'DRC_SUBMIT_PATH'], ...(soap ? [] : [['statusPath', 'DRC_STATUS_PATH']])]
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
    // Non-JSON replies (SOAP) are kept whole, up to a generous limit, so a
    // fault with many Schematron rules is not cut short.
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 50000) }; }
    return { res, json };
  }

  async function accessToken() {
    if (token && token.expiresAt > now()) return token.value;
    // x509: the client certificate proves who we are; the client ID goes in the body.
    const { res, json } = x509
      ? await call('POST', settings.tokenUrl, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=client_credentials&client_id=${encodeURIComponent(settings.clientId)}`,
      })
      : await call('POST', settings.tokenUrl, {
        auth: `Basic ${Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64')}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      });
    if (!res.ok || !json.access_token) {
      const why = json.error_description || json.error || `HTTP ${res.status}`;
      throw new DrcError(`SAP DRC login failed: ${why}. ${x509 ? 'Check DRC_TOKEN_URL (the …authentication.cert… URL), DRC_CLIENT_ID and that the certificate in DRC_CERT_FILE is the one in the BTP binding.' : 'Check DRC_TOKEN_URL, DRC_CLIENT_ID and DRC_CLIENT_SECRET (BTP service key).'}`,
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
    // A SOAP fault (HTTP 500 or 200) is DRC refusing the document, e.g. a
    // Schematron check failure: not retryable, and every rule is kept.
    const fault = soapFault(json.raw);
    if (fault && ![401, 403, 404, 429].includes(res.status)) {
      throw new DrcRejection(`SAP DRC rejected the document: ${fault.messages.map((m) => m.message).join(' | ')}`,
        { messages: fault.messages, raw: fault.raw });
    }
    if (!res.ok) {
      const faultText = /<(?:\w+:)?(?:faultstring|Text)[^>]*>([^<]*)</.exec(json.raw || '')?.[1];
      const msg = messagesFrom(json)[0]?.message || faultText || `HTTP ${res.status}${json.raw ? `: ${json.raw.slice(0, 200)}` : ''}`;
      const hint = res.status === 403 ? ' (the service key lacks the needed role/scope)' : res.status === 404 ? ' (check DRC_SUBMIT_PATH / DRC_STATUS_PATH)' : '';
      throw new DrcError(`SAP DRC refused the request: ${msg}${hint}`, { retryable: res.status >= 500 || res.status === 429, status: res.status });
    }
    return { res, json };
  }

  // One line per submit call in the hosting log: time, method, path, status,
  // duration and document number. No credentials, no document content.
  async function logged(method, path, opts, docNumber) {
    const started = Date.now();
    const line = (status) => log(`[access] ${new Date().toISOString()} DRC ${method} ${path} ${status} ${Date.now() - started}ms doc=${docNumber || '-'}`);
    try {
      const out = await authed(method, path, opts);
      line(out.res.status);
      return out;
    } catch (e) {
      line(e.httpStatus || (e.rejected ? 'fault' : 'error'));
      throw e;
    }
  }

  return {
    name: 'SAP DRC cloud edition',
    // SOAP mode has no status call: the result arrives as a push, so the
    // worker must not poll the document.
    supportsPolling: !soap,

    async submit({ country, payload, format, reference, doc }) {
      if (missing.length) notConfigured();
      const envelopeMode = settings.envelope || 'auto';
      const withSbdh = envelopeMode === 'sbdh' || (envelopeMode === 'auto' && soap);
      // DRC_ENVELOPE=sbdh also wraps a REST submit; SOAP always needs its SOAP
      // envelope, but DRC_ENVELOPE=none sends the UBL document without an SBDH.
      if (soap || withSbdh) {
        if (format !== 'xml') throw new DrcValidationError('SBDH mode needs an XML payload (set DRC_SEND_AS=payload)');
        const instanceId = crypto.randomUUID().replace(/-/g, '').toUpperCase();
        const uuid = applyUuidMode(payload, settings.uuidMode || 'hash', instanceId);
        const inner = withSbdh
          ? toSbdh(uuid.xml, {
            instanceId,
            createdAt: new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
            senderId: settings.peppolSenderId || null,
            receiverId: settings.peppolReceiverId || null,
          })
          : uuid.xml;
        const body = soap ? soapEnvelope(inner) : inner;
        const headers = soap
          ? { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' }
          : { 'Content-Type': 'application/xml' };
        try {
          await logged('POST', settings.submitPath, { body, headers }, doc?.docNumber);
        } catch (e) {
          if (e instanceof DrcRejection) e.ticket = instanceId; // so a later push can be matched
          throw e;
        }
        // Peppol Exchange answers "received" only; the outcome comes by push.
        // uuid: the mode and the cbc:UUID value sent, stored with the document.
        return { ticket: instanceId, uuid: { mode: uuid.mode, value: uuid.value } };
      }
      const asDocument = settings.sendAs === 'document';
      const body = asDocument ? JSON.stringify({ country, reference, document: doc }) : payload;
      const contentType = asDocument ? 'application/json' : (format === 'xml' ? 'application/xml' : 'application/json');
      const { res, json } = await logged('POST', settings.submitPath, { body, headers: { 'Content-Type': contentType } }, doc?.docNumber);
      const location = res.headers.get('location');
      const id = pick(json, ID_FIELDS) || (location ? location.split('/').filter(Boolean).pop() : null);
      if (!id) throw new DrcError(`SAP DRC accepted the request but returned no document ID; reply: ${JSON.stringify(json).slice(0, 300)}`);
      return { ticket: String(id) };
    },

    async status({ ticket }) {
      if (missing.length) notConfigured();
      if (soap) {
        return { state: 'PENDING', messages: [], raw: { drcStatus: null, drc: { note: `Sent to SAP DRC Peppol Exchange as SBDH instance ${ticket}. Check the result in Peppol Exchange > Monitor > Documents.` } } };
      }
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
      if (['baseUrl', 'tokenUrl', 'clientId', ...(x509 ? ['certFile', 'keyFile'] : ['clientSecret'])].some((k) => !settings[k])) notConfigured();
      await accessToken();
      return { expiresInSeconds: Math.round((token.expiresAt - now()) / 1000) };
    },
  };
}

module.exports = { createDrcConnector, classify, pick, DrcError, DrcRejection, DrcValidationError, soapFault, toSbdh, applyUuidMode };
