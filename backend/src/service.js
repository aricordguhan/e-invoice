// Document lifecycle:
//
//   ingest -> VALIDATION_FAILED --(edit / revalidate)--> READY
//   ingest -> READY --(submit, or auto-submit)--> QUEUED -> SUBMITTED -> ACCEPTED -> CANCELLED
//                                                     \-> ERROR (retryable)   \-> REJECTED
//   VALIDATION_FAILED / READY / REJECTED / ERROR --(discard)--> DISCARDED
const crypto = require('node:crypto');
const { normalizeDocument, csvToDocuments } = require('./model');
const { xmlToDocuments, XmlError } = require('./xml-import');
const { validateDocument, hasErrors } = require('./validation');
const { getPack } = require('./countries');
const { withTransaction, AUDIT_UPDATE_TRIGGER } = require('./db');
const { parsePush, drcPushLabel, attachmentFileName, readPush, parseMls, mlsMessages, localText, kindLabel, incomingFields, buyerKindLabel, partyParticipants } = require('./views');

const STATUSES = ['VALIDATION_FAILED', 'READY', 'QUEUED', 'SUBMITTED', 'ACCEPTED', 'REJECTED', 'ERROR', 'CANCELLED', 'DISCARDED'];
const EDITABLE = ['VALIDATION_FAILED', 'READY', 'REJECTED', 'ERROR'];
const LOCKED = ['QUEUED', 'SUBMITTED', 'ACCEPTED', 'CANCELLED'];
const MAX_AUTO_RETRIES = 3;
// Milestones from SAP DRC pushes, shown while a document waits for the FTA
// verdict (SUBMITTED). They come from the audit trail and do not change the status.
const MILESTONES = {
  TDD_SENT_TO_FTA: 'Sent to FTA – awaiting verdict',
  DELIVERED_TO_BUYER_AP: 'Delivered to buyer access point',
  BUYER_AP_RECEIVED: 'Received by buyer access point',
  BUYER_AP_CONFIRMED: 'Confirmed by buyer access point',
  BUYER_AP_REJECTED: 'Rejected by buyer access point',
  DRC_PUSH_RECEIVED: 'SAP DRC update received',
};
const MILESTONE_SQL = Object.keys(MILESTONES).map((e) => `'${e}'`).join(',');
// events: the document's audit events, oldest first. The latest milestone wins.
function milestoneLabel(status, events) {
  if (status !== 'SUBMITTED') return null;
  const last = [...events].reverse().find((h) => Object.hasOwn(MILESTONES, h.event));
  return last ? MILESTONES[last.event] : null;
}
// Fields a pack's suggested fix may change. Amounts, quantities, party data and
// VAT data are never changed automatically.
const SAFE_FIX_FIELDS = new Set(['customizationId', 'profileId', 'issueDate', 'currency', 'seller.taxId', 'buyer.taxId']);

function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k];
  o[keys[keys.length - 1]] = value;
}

class ActionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// Runs fn with the audit_log update guard lifted, then puts the guard back, even if fn throws.
// Only the reparse repair needs this; the trigger is absent on a database where it could not be created.
async function withAuditUpdateAllowed(db, fn) {
  const mysql = db.client === 'mysql';
  const present = mysql
    ? await db.prepare("SELECT TRIGGER_NAME AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME = 'audit_no_update'").get()
    : await db.prepare("SELECT name AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'audit_no_update'").get();
  if (!present) return fn();
  await db.exec('DROP TRIGGER audit_no_update');
  try {
    return await fn();
  } finally {
    await db.exec(AUDIT_UPDATE_TRIGGER[mysql ? 'mysql' : 'sqlite']);
  }
}

const now = () => new Date().toISOString();

// authority: from createAuthority(config). retryBaseMs: first retry delay for
// retryable transmission errors (doubles on each attempt).
function createService(db, { authority, retryBaseMs = 2000 }) {
  const audit = async (documentId, actor, event, from, to, details) => {
    await db.prepare('INSERT INTO audit_log (document_id, at, actor, event, from_status, to_status, details) VALUES (?,?,?,?,?,?,?)')
      .run(documentId, now(), actor, event, from ?? null, to ?? null, details == null ? null : JSON.stringify(details));
  };

  const getRow = async (id) => db.prepare('SELECT * FROM documents WHERE id = ?').get(id);

  async function setStatus(row, to, actor, event, details, extra = {}) {
    const cols = Object.keys(extra);
    await db.prepare(`UPDATE documents SET status = ?, updated_at = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`)
      .run(to, now(), ...cols.map((c) => extra[c]), row.id);
    await audit(row.id, actor, event, row.status, to, details);
  }

  // Validates a normalized doc and returns the column values that depend on it.
  function evaluate(doc) {
    const messages = validateDocument(doc);
    const ok = !hasErrors(messages);
    const pack = getPack(doc.country);
    return {
      ok,
      messages,
      payload: ok ? pack.buildPayload(doc) : null,
      payloadFormat: pack ? pack.payloadFormat : null,
    };
  }

  const docColumns = (doc) => ({
    source_doc_id: doc.sourceDocId || null,
    country: doc.country,
    company_code: doc.companyCode || null,
    doc_type: doc.docType,
    doc_number: doc.docNumber,
    issue_date: doc.issueDate,
    currency: doc.currency,
    seller_tax_id: doc.seller.taxId,
    seller_name: doc.seller.name,
    buyer_tax_id: doc.buyer.taxId || null,
    buyer_name: doc.buyer.name || null,
    net_amount: doc.totals.net || 0,
    tax_amount: doc.totals.tax || 0,
    gross_amount: doc.totals.gross || 0,
    data: JSON.stringify(doc),
  });

  // Ingests one raw document from a source system. Re-sending a document that
  // has not reached the authority replaces it; once it has, it is a duplicate.
  async function ingestOne(raw, { sourceSystem, channel, actor, batchId, autoSubmit }) {
    const doc = normalizeDocument(raw);
    const ev = evaluate(doc);
    const status = !ev.ok ? 'VALIDATION_FAILED' : autoSubmit ? 'QUEUED' : 'READY';
    const cols = {
      ...docColumns(doc),
      source_system: sourceSystem,
      status,
      validation: JSON.stringify(ev.messages),
      payload: ev.payload,
      payload_format: ev.payloadFormat,
      ingest_channel: channel,
      batch_id: batchId || null,
      updated_at: now(),
    };

    const existing = await db.prepare('SELECT * FROM documents WHERE country = ? AND seller_tax_id = ? AND doc_type = ? AND doc_number = ?')
      .get(doc.country, doc.seller.taxId, doc.docType, doc.docNumber);

    if (existing) {
      if (LOCKED.includes(existing.status)) {
        return { ok: false, id: existing.id, docNumber: doc.docNumber, error: `Duplicate: document already ${existing.status.toLowerCase()} (${existing.id})` };
      }
      const keys = Object.keys(cols);
      await db.prepare(`UPDATE documents SET ${keys.map((k) => `${k} = ?`).join(', ')}, authority_ref = NULL, authority_response = NULL, attempts = 0 WHERE id = ?`)
        .run(...keys.map((k) => cols[k]), existing.id);
      await audit(existing.id, actor, 'RE_INGESTED', existing.status, status, { channel, sourceSystem, batchId, errors: ev.messages.filter((x) => x.severity === 'error').length });
      return { ok: true, id: existing.id, docNumber: doc.docNumber, status, messages: ev.messages, replaced: true };
    }

    const id = `EDOC-${doc.country || 'XX'}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const row = { id, ...cols, created_at: now() };
    const keys = Object.keys(row);
    await db.prepare(`INSERT INTO documents (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => row[k]));
    await audit(id, actor, 'INGESTED', null, status, { channel, sourceSystem, batchId, errors: ev.messages.filter((x) => x.severity === 'error').length });
    return { ok: true, id, docNumber: doc.docNumber, status, messages: ev.messages };
  }

  async function sourceSystemOrThrow(id) {
    const s = await db.prepare('SELECT * FROM source_systems WHERE id = ?').get(id);
    if (!s) throw new ActionError(`Unknown source system "${id}"`, 404);
    if (!s.active) throw new ActionError(`Source system "${id}" is inactive`, 403);
    return s;
  }

  async function ingest(raws, { sourceSystem, channel, actor, fileName, format = 'json' }) {
    const src = await sourceSystemOrThrow(sourceSystem);
    const list = Array.isArray(raws) ? raws : [raws];
    if (!list.length) throw new ActionError('No documents in request');
    if (list.length > 5000) throw new ActionError('A batch can hold at most 5000 documents');
    const batchId = list.length > 1 || channel === 'BATCH_UPLOAD' ? `BATCH-${crypto.randomBytes(5).toString('hex').toUpperCase()}` : null;
    const opts = { sourceSystem, channel, actor, batchId, autoSubmit: !!src.auto_submit };

    const results = [];
    await withTransaction(db, async () => {
      for (const raw of list) {
        try { results.push(await ingestOne(raw, opts)); } catch (e) { results.push({ ok: false, docNumber: raw?.docNumber, error: e.message }); }
      }
      if (batchId) {
        await db.prepare('INSERT INTO batches VALUES (?,?,?,?,?,?,?,?,?)').run(
          batchId, sourceSystem, fileName || null, format, list.length,
          results.filter((r) => r.ok && r.status !== 'VALIDATION_FAILED').length,
          results.filter((r) => !r.ok || r.status === 'VALIDATION_FAILED').length,
          actor, now(),
        );
      }
    });
    return { batchId, count: results.length, results };
  }

  function ingestCsv(text, opts) {
    return ingest(csvToDocuments(text), { ...opts, format: 'csv' });
  }

  // UBL 2.1 XML: one Invoice/CreditNote/DebitNote, or a wrapper holding several.
  function ingestXml(text, opts) {
    let docs;
    try {
      docs = xmlToDocuments(text);
    } catch (e) {
      if (e instanceof XmlError) throw new ActionError(`File is not a readable UBL XML document: ${e.message}`);
      throw e;
    }
    return ingest(docs, { ...opts, format: 'xml' });
  }

  // ---- actions on existing documents -------------------------------------

  function requireStatus(row, allowed, action) {
    if (!row) throw new ActionError('Document not found', 404);
    if (!allowed.includes(row.status)) throw new ActionError(`Cannot ${action} a document in status ${row.status}`, 409);
  }

  // Once the FTA has given its verdict (MLS AP or RE) the document is final here: it is not
  // revalidated, edited, resubmitted or cancelled. A correction is a separate flow.
  function requireNoFtaVerdict(row, action) {
    const code = ftaVerdict(row.authority_response);
    if (code) {
      throw new ActionError(`Cannot ${action}: the FTA already gave its verdict (${code === 'AP' ? 'accepted' : 'rejected'}). `
        + 'The document is final here; a correction must be issued separately.', 409);
    }
  }

  async function update(id, raw, actor, { event = 'EDITED', details = {} } = {}) {
    const row = await getRow(id);
    requireStatus(row, EDITABLE, 'edit');
    requireNoFtaVerdict(row, 'edit');
    const doc = normalizeDocument(raw);
    const clash = await db.prepare('SELECT id FROM documents WHERE country = ? AND seller_tax_id = ? AND doc_type = ? AND doc_number = ? AND id <> ?')
      .get(doc.country, doc.seller.taxId, doc.docType, doc.docNumber, id);
    if (clash) throw new ActionError(`Another document (${clash.id}) already has this country, seller, type and number`, 409);
    const ev = evaluate(doc);
    const to = ev.ok ? 'READY' : 'VALIDATION_FAILED';
    const cols = { ...docColumns(doc), validation: JSON.stringify(ev.messages), payload: ev.payload, payload_format: ev.payloadFormat, authority_ref: null, authority_response: null, attempts: 0 };
    const before = JSON.parse(row.data);
    const changed = diffFields(before, doc);
    await setStatus(row, to, actor, event, { changed, ...details }, cols);
    return getRow(id);
  }

  // Applies the safe fixes suggested by the current validation messages, then
  // revalidates like a manual edit.
  async function applyFixes(id, actor) {
    const row = await getRow(id);
    requireStatus(row, EDITABLE, 'apply fixes to');
    requireNoFtaVerdict(row, 'apply fixes to');
    const fixes = JSON.parse(row.validation).filter((m) => m.fix).map((m) => m.fix);
    if (!fixes.length) throw new ActionError('This document has no suggested fixes', 409);
    const unsafe = fixes.filter((f) => !SAFE_FIX_FIELDS.has(f.field));
    if (unsafe.length) throw new ActionError(`Refusing to change ${unsafe.map((f) => f.field).join(', ')} automatically`, 409);
    const doc = JSON.parse(row.data);
    for (const f of fixes) setPath(doc, f.field, f.value);
    delete doc.totals;
    doc.lines = doc.lines.map(({ lineNo, netAmount, taxAmount, ...l }) => l);
    return update(id, doc, actor, { event: 'FIXES_APPLIED', details: { fixes: fixes.map((f) => f.description) } });
  }

  async function revalidate(id, actor) {
    const row = await getRow(id);
    requireStatus(row, EDITABLE, 'revalidate');
    requireNoFtaVerdict(row, 'revalidate');
    const doc = JSON.parse(row.data);
    const ev = evaluate(doc);
    await setStatus(row, ev.ok ? 'READY' : 'VALIDATION_FAILED', actor, 'REVALIDATED', { errors: ev.messages.filter((x) => x.severity === 'error').length },
      { validation: JSON.stringify(ev.messages), payload: ev.payload, payload_format: ev.payloadFormat });
    return getRow(id);
  }

  async function submit(id, actor) {
    const row = await getRow(id);
    requireStatus(row, ['READY', 'ERROR'], 'submit');
    requireNoFtaVerdict(row, 'submit');
    // The same number must not go out twice: another document with this number already has an FTA verdict.
    const sameNumber = await db.prepare('SELECT id, authority_response FROM documents WHERE country = ? AND doc_number = ? AND id <> ?').all(row.country, row.doc_number, row.id);
    const decided = sameNumber.find((d) => ftaVerdict(d.authority_response));
    if (decided) throw new ActionError(`Document number ${row.doc_number} already has an FTA verdict on another document (${decided.id})`, 409);
    // Due now; the worker claims it (see submitOne), so manual and automatic submits share one path.
    await setStatus(row, 'QUEUED', actor, 'SUBMIT_REQUESTED', null, { attempts: 0, next_poll_at: null });
    return getRow(id);
  }

  async function discard(id, actor, reason) {
    const row = await getRow(id);
    requireStatus(row, EDITABLE, 'discard');
    await setStatus(row, 'DISCARDED', actor, 'DISCARDED', { reason: reason || null });
    return getRow(id);
  }

  async function cancel(id, actor, reason) {
    const row = await getRow(id);
    requireStatus(row, ['ACCEPTED'], 'cancel');
    requireNoFtaVerdict(row, 'cancel');
    if (!reason) throw new ActionError('A cancellation reason is required');
    const pack = getPack(row.country);
    if (!pack.cancelWindowHours) throw new ActionError(`${pack.name} (${pack.scheme}) does not allow cancellation; issue a credit note instead`, 409);
    const hours = (Date.now() - Date.parse(row.accepted_at)) / 3600000;
    if (hours > pack.cancelWindowHours) throw new ActionError(`Cancellation window of ${pack.cancelWindowHours}h has passed; issue a credit note instead`, 409);

    const res = await authority.connectorFor(row.country).cancel({ country: row.country, reference: row.authority_ref, reason });
    if (res.state === 'CANCELLED') {
      await setStatus(row, 'CANCELLED', actor, 'CANCELLED', { reason, response: res.raw });
    } else {
      await audit(row.id, actor, 'CANCEL_REJECTED', row.status, row.status, { reason, messages: res.messages });
      throw new ActionError(`Authority refused the cancellation: ${res.messages?.map((x) => x.message).join('; ')}`, 409);
    }
    return getRow(id);
  }

  async function refresh(id, actor) {
    const row = await getRow(id);
    requireStatus(row, ['SUBMITTED'], 'refresh');
    const state = await pollOne(row, actor);
    if (state === 'PENDING' && !pollsFor(row.country)) {
      await audit(row.id, actor, 'STATUS_CHECKED', row.status, row.status, { note: 'Waiting for the result that SAP DRC pushes back (this connector does not poll)' });
    }
    return getRow(id);
  }

  // ---- background processing --------------------------------------------

  const SUBMIT_LEASE_MS = 2 * 60 * 1000;
  const POLL_LEASE_MS = 30 * 1000;

  // Some connectors (SAP DRC in SOAP mode) have no status call: their result
  // arrives as a push, so the worker must not poll them.
  const pollsFor = (country) => authority.connectorFor(country).supportsPolling !== false;

  // Claims a row by writing a short lease into next_poll_at, in one UPDATE that
  // only matches while the row is still due. Two app processes that share the
  // database cannot both win the same claim, so a document is sent once.
  async function claim(row, { status, leaseMs, allowNull = true }) {
    const due = allowNull ? '(next_poll_at IS NULL OR next_poll_at <= ?)' : 'next_poll_at <= ?';
    const r = await db.prepare(`UPDATE documents SET next_poll_at = ? WHERE id = ? AND status = ? AND ${due}`)
      .run(new Date(Date.now() + leaseMs).toISOString(), row.id, status, now());
    return r.changes === 1;
  }

  // Sends one QUEUED document. Every send goes through here (auto-submit,
  // manual submit and automatic retries all end up QUEUED), so the claim above
  // is the single guard against duplicate submissions.
  async function submitOne(row, actor = 'system') {
    if (!(await claim(row, { status: 'QUEUED', leaseMs: SUBMIT_LEASE_MS }))) return false;
    const doc = JSON.parse(row.data);
    const pack = getPack(row.country);
    const reference = pack.documentReference(doc, row.payload);
    const connector = authority.connectorFor(row.country);
    const attempts = row.attempts + 1;
    try {
      const { ticket, uuid } = await connector.submit({ country: row.country, payload: row.payload, format: row.payload_format, reference, doc });
      // uuid (SOAP mode): the DRC_UUID_MODE used and the cbc:UUID sent, kept with the document.
      // response_status: the DRC answer to this submission still has to arrive (by push, or by polling).
      await setStatus(row, 'SUBMITTED', actor, 'SUBMITTED', { connector: authority.connectorName(row.country), ticket, attempt: attempts, ...(uuid && { uuid }) },
        {
          submitted_at: now(), attempts, authority_response: JSON.stringify({ ticket, ...(uuid && { uuid }) }),
          next_poll_at: pollsFor(row.country) ? now() : null,
          response_status: 'PENDING', response_received_at: null, response_error: null,
        });
    } catch (e) {
      if (e.validationFailed) {
        // The document cannot be put into a valid SBDH (participant ID missing or
        // conflicting with the configuration). Fix the data or the settings, then resubmit.
        const messages = [{ severity: 'error', code: e.field || 'SBDH_PARTICIPANT', message: e.message, field: e.field || null }];
        await setStatus(row, 'VALIDATION_FAILED', actor, 'VALIDATION_FAILED', { attempt: attempts, error: e.message, messages },
          { attempts, next_poll_at: null, validation: JSON.stringify(messages), authority_response: JSON.stringify({ error: e.message }) });
        return true;
      }
      if (e.rejected) {
        // DRC refused the document (e.g. Schematron rules). The same document
        // would get the same answer, so no automatic retry: one message per rule.
        await setStatus(row, 'REJECTED', actor, 'SUBMIT_REJECTED', { attempt: attempts, error: e.message, messages: e.messages },
          { attempts, next_poll_at: null, validation: JSON.stringify(e.messages), authority_response: JSON.stringify({ ticket: e.ticket, messages: e.messages, fault: e.raw }) });
        return true;
      }
      const retry = e.retryable && attempts < MAX_AUTO_RETRIES;
      const backoffMs = retryBaseMs * 2 ** (attempts - 1);
      await setStatus(row, retry ? 'QUEUED' : 'ERROR', actor, 'SUBMIT_FAILED', { attempt: attempts, error: e.message, willRetry: retry },
        { attempts, next_poll_at: retry ? new Date(Date.now() + backoffMs).toISOString() : null, authority_response: JSON.stringify({ error: e.message }) });
    }
    return true;
  }

  // Asks the connector for the outcome. Returns the state it reported.
  async function pollOne(row, actor = 'system') {
    const { ticket } = JSON.parse(row.authority_response || '{}');
    const connector = authority.connectorFor(row.country);
    const res = await connector.status({ country: row.country, ticket });
    if (res.state === 'PENDING') {
      const next = connector.supportsPolling === false ? null : new Date(Date.now() + 1000).toISOString();
      await db.prepare('UPDATE documents SET next_poll_at = ? WHERE id = ?').run(next, row.id);
      return 'PENDING';
    }
    const response = JSON.stringify({ ticket, ...res.raw, messages: res.messages });
    if (res.state === 'ACCEPTED') {
      await setStatus(row, 'ACCEPTED', actor, 'ACCEPTED', { reference: res.reference, messages: res.messages },
        { authority_ref: res.reference, authority_response: response, accepted_at: now(), next_poll_at: null, response_status: 'RECEIVED', response_received_at: now(), response_error: null });
    } else {
      await setStatus(row, 'REJECTED', actor, 'REJECTED', { messages: res.messages },
        { authority_response: response, next_poll_at: null, response_status: 'RECEIVED', response_received_at: now(), response_error: null });
    }
    return res.state;
  }

  // Fetches the response for a submitted document again, without submitting it.
  // Used by POST /api/documents/:id/response/retry (admin only). Never calls submit.
  async function retryResponse(id, actor = 'system') {
    const row = await getRow(id);
    if (!row) throw new ActionError('Document not found', 404);
    if (row.status !== 'SUBMITTED') throw new ActionError('Only a submitted document has a response to fetch', 409);
    const connector = authority.connectorFor(row.country);
    if (connector.supportsPolling === false) {
      const message = 'This SAP DRC connector has no status endpoint (DRC_PROTOCOL=soap): the response can only arrive by push. Nothing was submitted.';
      await db.prepare("UPDATE documents SET response_status = 'FAILED', response_error = ?, updated_at = ? WHERE id = ?").run(message, now(), id);
      await recordResponseAttempt(id, { status: 'FAILED', action: 'RETRY_RESPONSE', error: message });
      throw new ActionError(message, 409);
    }
    const { ticket } = parseJsonOr(row.authority_response);
    if (!ticket) {
      const message = 'No SAP DRC ticket is stored for this document, so there is nothing to fetch.';
      await db.prepare("UPDATE documents SET response_status = 'FAILED', response_error = ?, updated_at = ? WHERE id = ?").run(message, now(), id);
      await recordResponseAttempt(id, { status: 'FAILED', action: 'RETRY_RESPONSE', error: message });
      throw new ActionError(message, 409);
    }
    try {
      const res = await connector.status({ country: row.country, ticket });
      if (res.state === 'PENDING') {
        await db.prepare("UPDATE documents SET response_status = 'PENDING', response_error = NULL, updated_at = ? WHERE id = ?").run(now(), id);
        await recordResponseAttempt(id, { status: 'PENDING', action: 'RETRY_RESPONSE' });
        return { status: 'PENDING', authority: 'PENDING' };
      }
      const response = JSON.stringify({ ticket, ...res.raw, messages: res.messages });
      if (res.state === 'ACCEPTED') {
        await setStatus(row, 'ACCEPTED', actor, 'ACCEPTED', { reference: res.reference, messages: res.messages },
          { authority_ref: res.reference, authority_response: response, accepted_at: now(), next_poll_at: null,
            response_status: 'RECEIVED', response_received_at: now(), response_error: null });
      } else {
        await setStatus(row, 'REJECTED', actor, 'REJECTED', { messages: res.messages },
          { authority_response: response, next_poll_at: null,
            response_status: 'RECEIVED', response_received_at: now(), response_error: null });
      }
      await recordResponseAttempt(id, { status: 'RECEIVED', action: 'RETRY_RESPONSE' });
      return { status: 'RECEIVED', authority: res.state };
    } catch (e) {
      if (e instanceof ActionError) throw e;
      await db.prepare("UPDATE documents SET response_status = 'FAILED', response_error = ?, updated_at = ? WHERE id = ?")
        .run(String(e.message).slice(0, 500), now(), id);
      await recordResponseAttempt(id, { status: 'FAILED', action: 'RETRY_RESPONSE', error: String(e.message).slice(0, 500) });
      throw e;
    }
  }

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const t = now();
      const queued = await db.prepare("SELECT * FROM documents WHERE status = 'QUEUED' AND (next_poll_at IS NULL OR next_poll_at <= ?) ORDER BY updated_at LIMIT 50").all(t);
      for (const row of queued) await submitOne(row);
      // NULL next_poll_at means "do not poll" (SOAP mode, or finished); only due rows are polled.
      const pending = await db.prepare("SELECT * FROM documents WHERE status = 'SUBMITTED' AND next_poll_at IS NOT NULL AND next_poll_at <= ? ORDER BY updated_at LIMIT 50").all(t);
      for (const row of pending) {
        if (await claim(row, { status: 'SUBMITTED', leaseMs: POLL_LEASE_MS, allowNull: false })) await pollOne(row);
      }
    } finally {
      running = false;
    }
  }

  function startWorker(intervalMs = 1000) {
    const timer = setInterval(() => tick().catch((e) => console.error('[worker]', e)), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  // ---- queries ------------------------------------------------------------

  const FILTERS = {
    status: 'status = ?', country: 'country = ?', sourceSystem: 'source_system = ?', docType: 'doc_type = ?',
    companyCode: 'company_code = ?', batchId: 'batch_id = ?', from: 'issue_date >= ?', to: 'issue_date <= ?',
    // Delivery of SAP DRC's response: NONE, PENDING, RECEIVED, FAILED (comma-separated for several).
    responseStatus: 'response_status = ?',
  };

  async function list(q = {}) {
    const where = [];
    const args = [];
    for (const [k, clause] of Object.entries(FILTERS)) {
      if (!q[k]) continue;
      const values = String(q[k]).split(',').filter(Boolean);
      if (values.length > 1 && clause.endsWith('= ?')) {
        where.push(`${clause.slice(0, -4)} IN (${values.map(() => '?').join(',')})`);
        args.push(...values);
      } else {
        where.push(clause);
        args.push(values[0]);
      }
    }
    if (q.search) {
      where.push('(doc_number LIKE ? OR seller_name LIKE ? OR buyer_name LIKE ? OR buyer_tax_id LIKE ? OR seller_tax_id LIKE ? OR id LIKE ? OR authority_ref LIKE ?)');
      args.push(...Array(7).fill(`%${q.search}%`));
    }
    const sql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Number(q.limit) || 100, 1000);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const sortable = { updated: 'updated_at', issueDate: 'issue_date', gross: 'gross_amount', docNumber: 'doc_number' };
    const order = `${sortable[q.sort] || 'updated_at'} ${q.dir === 'asc' ? 'ASC' : 'DESC'}`;
    const total = Number((await db.prepare(`SELECT COUNT(*) AS n FROM documents ${sql}`).get(...args)).n);
    const rows = (await db.prepare(`SELECT id, source_system, country, company_code, doc_type, doc_number, issue_date, currency, seller_name, seller_tax_id, buyer_name, buyer_tax_id,
      net_amount, tax_amount, gross_amount, status, authority_ref, attempts, ingest_channel, batch_id, updated_at, validation,
      response_status, response_received_at, response_error,
      (SELECT a.event FROM audit_log a WHERE a.document_id = documents.id AND a.event IN (${MILESTONE_SQL}) ORDER BY a.id DESC LIMIT 1) AS milestone_event
      FROM documents ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset))
      .map((r) => {
        const v = JSON.parse(r.validation);
        const milestone = milestoneLabel(r.status, r.milestone_event ? [{ event: r.milestone_event }] : []);
        delete r.validation;
        delete r.milestone_event;
        return { ...r, milestone, errorCount: v.filter((x) => x.severity === 'error').length, warningCount: v.filter((x) => x.severity === 'warning').length };
      });
    const statusCounts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    // Counts ignore the status filter so the status tiles always show the whole picture.
    const countWhere = where.filter((w) => !w.startsWith('status'));
    const countArgs = args.slice(q.status ? String(q.status).split(',').filter(Boolean).length : 0);
    for (const c of await db.prepare(`SELECT status, COUNT(*) AS n FROM documents ${countWhere.length ? `WHERE ${countWhere.join(' AND ')}` : ''} GROUP BY status`).all(...countArgs)) statusCounts[c.status] = Number(c.n);
    return { total, rows, statusCounts };
  }

  async function get(id) {
    const row = await getRow(id);
    if (!row) throw new ActionError('Document not found', 404);
    const pack = getPack(row.country);
    const history = (await db.prepare('SELECT * FROM audit_log WHERE document_id = ? ORDER BY id').all(id))
      .map((h) => ({ ...h, details: h.details ? JSON.parse(h.details) : null }));
    const authorityResponse = row.authority_response ? JSON.parse(row.authority_response) : null;
    const verdict = ftaVerdict(row.authority_response);
    const responseAttempts = await db.prepare('SELECT id, at, status, action, error FROM drc_response_attempts WHERE document_id = ? ORDER BY id DESC LIMIT 20').all(id);
    return {
      ...row,
      data: JSON.parse(row.data),
      validation: JSON.parse(row.validation),
      authority_response: authorityResponse,
      // The delivery of DRC's response, separate from the authority's verdict (row.status).
      responseStatus: row.response_status || 'NONE',
      responseReceivedAt: row.response_received_at || null,
      responseError: row.response_error || null,
      responseAttempts,
      // The FTA's verdict and its rule messages (null until an MLS from 000773 arrives).
      fta: authorityResponse?.ftaMls ?? null,
      // Set once the FTA has decided: the UI disables the actions that would move the document back.
      ftaLock: verdict ? { verdict, reason: `The FTA already ${verdict === 'AP' ? 'accepted' : 'rejected'} this document; it is final here.` } : null,
      milestone: milestoneLabel(row.status, history),
      connector: authority.connectorName(row.country),
      scheme: pack?.scheme,
      history,
      allowedActions: allowedActions(row, pack),
    };
  }

  function allowedActions(row, pack) {
    const a = [];
    if (EDITABLE.includes(row.status)) a.push('edit', 'revalidate', 'discard');
    if (EDITABLE.includes(row.status) && JSON.parse(row.validation).some((m) => m.fix)) a.push('apply-fixes');
    if (['READY', 'ERROR'].includes(row.status)) a.push('submit');
    if (row.status === 'SUBMITTED') a.push('refresh', 'response-retry');
    if (row.status === 'ACCEPTED' && pack?.cancelWindowHours && (Date.now() - Date.parse(row.accepted_at)) / 3600000 <= pack.cancelWindowHours) a.push('cancel');
    return a;
  }

  async function dashboard() {
    const byStatus = await db.prepare('SELECT status, COUNT(*) AS n FROM documents GROUP BY status').all();
    const byCountry = await db.prepare(`SELECT country,
        COUNT(*) AS total,
        SUM(status = 'ACCEPTED') AS accepted,
        SUM(status IN ('REJECTED','VALIDATION_FAILED','ERROR')) AS failed,
        SUM(status IN ('READY','QUEUED','SUBMITTED')) AS in_progress,
        ROUND(SUM(CASE WHEN status = 'ACCEPTED' THEN tax_amount ELSE 0 END), 2) AS tax_reported
      FROM documents GROUP BY country ORDER BY total DESC`).all();
    const bySource = await db.prepare(`SELECT source_system, COUNT(*) AS total, SUM(status = 'ACCEPTED') AS accepted,
        SUM(status IN ('REJECTED','VALIDATION_FAILED','ERROR')) AS failed FROM documents GROUP BY source_system ORDER BY total DESC`).all();
    const topErrors = {};
    for (const r of await db.prepare("SELECT validation FROM documents WHERE status = 'VALIDATION_FAILED'").all()) {
      for (const m of JSON.parse(r.validation)) if (m.severity === 'error') topErrors[m.code] = (topErrors[m.code] || 0) + 1;
    }
    const daily = await db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS ingested,
        SUM(status = 'ACCEPTED') AS accepted FROM documents
        WHERE created_at >= ? GROUP BY day ORDER BY day`).all(new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10));
    const recentBatches = await db.prepare('SELECT * FROM batches ORDER BY created_at DESC LIMIT 10').all();
    return {
      byStatus: Object.fromEntries(STATUSES.map((s) => [s, Number(byStatus.find((x) => x.status === s)?.n || 0)])),
      byCountry,
      bySource,
      topErrors: Object.entries(topErrors).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([code, n]) => ({ code, n })),
      daily,
      recentBatches,
    };
  }

  // ---- SAP DRC pushes ---------------------------------------------------------
  // Each push is stored exactly as received (one INSERT: the only work done before the
  // reply to SAP), then processed: matched to a document, and the document's status
  // and history updated. Re-sent copies of a push are stored with duplicate_of set and
  // change nothing else. Pushes still being processed are tracked; drcIdle() waits for them.

  // sha256 over the SAP message ID when the push has one, else over the raw body.
  // 64 hex characters, so it fits the indexed column on both databases.
  function pushDedupeKey(info, body) {
    const source = info.sapMessageId ? `sap:${info.sapMessageId}` : `body:${body}`;
    return crypto.createHash('sha256').update(String(source)).digest('hex');
  }
  // A re-sent copy gets its own key, so the UNIQUE index on dedupe_key still holds.
  const duplicateKey = () => crypto.createHash('sha256').update(`duplicate:${now()}:${crypto.randomUUID()}`).digest('hex');
  const isDuplicateError = (e) => /UNIQUE constraint failed|ER_DUP_ENTRY|Duplicate entry/i.test(e.message || '');

  // Returns { id, duplicateOf, kind, action, documentType, documentId, documentName }.
  // systemid, partnerid and length come from the request (null when absent).
  async function storeDrcPush({ body, contentType, systemId = null, partnerId = null }) {
    return withTransaction(db, async () => {
      const info = readPush(body);
      const baseKey = pushDedupeKey(info, body);
      const first = await db.prepare('SELECT id FROM drc_pushes WHERE dedupe_key = ? ORDER BY id LIMIT 1').get(baseKey);
      let duplicateOf = first ? Number(first.id) : null;
      let dedupeKey = duplicateOf ? duplicateKey() : baseKey;
      const length = Buffer.byteLength(body, 'utf8');
      const insert = (key) => db.prepare('INSERT INTO drc_pushes (received_at, content_type, body, document_id, systemid, partnerid, length, dedupe_key, duplicate_of, kind, decoded_content, document_name, action, sap_message_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(now(), contentType, body, null, systemId, partnerId, length, key, duplicateOf, info.kind, info.content, info.documentName, info.action, info.sapMessageId);
      let res;
      try {
        res = await insert(dedupeKey);
      } catch (e) {
        if (!isDuplicateError(e)) throw e;
        // Another process stored the same message between the SELECT and the INSERT.
        const winner = await db.prepare('SELECT id FROM drc_pushes WHERE dedupe_key = ? ORDER BY id LIMIT 1').get(baseKey);
        if (!winner) throw e;
        duplicateOf = Number(winner.id);
        dedupeKey = duplicateKey();
        res = await insert(dedupeKey);
      }
      return {
        id: Number(res.lastInsertRowid), duplicateOf, kind: info.kind, action: info.action,
        documentType: info.documentType, documentId: info.documentId, documentName: info.documentName,
        sapMessageId: info.sapMessageId,
      };
    });
  }

  const inFlight = new Set();
  function track(promise) {
    inFlight.add(promise);
    const done = () => inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  }
  async function drcIdle() {
    while (inFlight.size) await Promise.allSettled([...inFlight]);
  }

  function processDrcPush(pushId, { body, contentType } = {}) {
    return track(processPush(pushId, { body, contentType }));
  }

  // Store and process in one call (the replay script and tests use this).
  async function recordDrcPush({ body, contentType, existingId = null }) {
    const id = existingId ?? (await storeDrcPush({ body, contentType })).id;
    return processDrcPush(id, { body, contentType });
  }

  const parseJsonOr = (text, fallback = {}) => {
    try { return JSON.parse(text || 'null') ?? fallback; } catch { return fallback; }
  };
  // The FTA's verdict on a document (AP or RE), or null. Set only by an MLS from sender 000773.
  function ftaVerdict(authorityResponse) {
    const code = parseJsonOr(authorityResponse).ftaMls?.responseCode;
    return code === 'AP' || code === 'RE' ? code : null;
  }

  // Has this event already been written for the document? With documentName, only for that name.
  async function hasEvent(documentId, event, documentName = null) {
    const rows = await db.prepare('SELECT details FROM audit_log WHERE document_id = ? AND event = ?').all(documentId, event);
    return rows.some((r) => documentName === null || parseJsonOr(r.details).documentName === documentName);
  }

  // Matches a push to one of our documents. Correlation order (README):
  //   1. INVOICE_UUID      cbc:UUID of the invoice the message is about
  //   2. INSTANCE_ID       SBDH InstanceIdentifier / DocumentName = the ticket from submit
  //   3. AUTHORITY_REF     the SAP document/message ID returned on submit
  //   4. DOC_NUMBER_TIN    invoice number + the sender's (supplier's) TIN
  //   5. DOC_NUMBER        invoice number alone (kept for receipts that carry no TIN)
  //
  // Which side the push is for: SAP Peppol Exchange also pushes the BUYER participant's messages
  // (same URL), with the same DocumentId (invoice number) as our outgoing document. <AltPartnerId>
  // names the participant the push is for. Each candidate document is checked against it:
  //   seller   AltPartnerId is the document's seller participant: the push is ours, as before
  //   buyer    AltPartnerId is the document's buyer participant: never attached to it (see processPush)
  //   unknown  AltPartnerId is neither seller nor buyer: matched as before (a participant we cannot
  //            place is not proof of a buyer-side push), and the server log warns about it
  // A push without AltPartnerId is matched exactly as before.
  // Returns { doc, matchKey, participant, buyerDoc }; matchKey is stored on the push. participant:
  // seller | unknown. buyerDoc: an outgoing document whose BUYER is AltPartnerId (set when no document matched).
  async function matchDocument(info) {
    const strategies = [];
    if (info.invoiceUuid) {
      const uuid = info.invoiceUuid;
      strategies.push(['INVOICE_UUID', () => db.prepare('SELECT * FROM documents WHERE payload LIKE ? OR authority_response LIKE ? ORDER BY updated_at DESC LIMIT 20')
        .all(`%<cbc:UUID>${uuid}</cbc:UUID>%`, `%"value":"${uuid}"%`)]);
    }
    if (info.instanceId && /^[A-Za-z0-9-]+$/.test(info.instanceId)) {
      strategies.push(['INSTANCE_ID', () => db.prepare('SELECT * FROM documents WHERE authority_response LIKE ? ORDER BY updated_at DESC LIMIT 20')
        .all(`%"ticket":"${info.instanceId}"%`)]);
    }
    if (info.documentId) {
      strategies.push(['AUTHORITY_REF', () => db.prepare('SELECT * FROM documents WHERE authority_ref = ? ORDER BY updated_at DESC LIMIT 20').all(info.documentId)]);
    }
    if (info.documentId && info.supplierTin) {
      // OrganizationId / EndpointID is scheme:value (0235:<TRN>); documents keep the bare TIN.
      const tin = String(info.supplierTin).replace(/^\d{4}:/, '');
      strategies.push(['DOC_NUMBER_TIN', () => db.prepare('SELECT * FROM documents WHERE doc_number = ? AND seller_tax_id = ? ORDER BY created_at DESC LIMIT 20')
        .all(info.documentId, tin)]);
    }
    if (info.documentId) {
      strategies.push(['DOC_NUMBER', () => db.prepare('SELECT * FROM documents WHERE doc_number = ? ORDER BY created_at DESC LIMIT 20').all(info.documentId)]);
    }
    let buyerDoc = null;
    for (const [matchKey, rows] of strategies) {
      for (const row of await rows()) {
        const side = pushSideFor(row, info.altPartnerId);
        if (side !== 'buyer') return { doc: row, matchKey, participant: side, buyerDoc: null };
        if (!buyerDoc) buyerDoc = row;
      }
    }
    return { doc: null, matchKey: null, participant: null, buyerDoc };
  }

  // The participant IDs (lower-case) of an outgoing document's seller or buyer: from the UBL we sent
  // (EndpointID with its scheme, CompanyID), the stored endpoint, and the tax ID (a UAE TRN's first
  // ten digits are the TIN used as Peppol endpoint).
  function documentParticipants(row, which) {
    const ids = new Set(partyParticipants(row.payload || '', which === 'seller' ? 'AccountingSupplierParty' : 'AccountingCustomerParty'));
    const party = parseJsonOr(row.data)?.[which] || {};
    const taxId = String((which === 'seller' ? row.seller_tax_id : row.buyer_tax_id) || '').trim().toLowerCase();
    if (party.endpointId) ids.add(String(party.endpointId).trim().toLowerCase());
    if (taxId) {
      ids.add(taxId);
      if (/^\d{15}$/.test(taxId)) ids.add(taxId.slice(0, 10));
    }
    return ids;
  }
  // Is participant (scheme:value or bare value) one of ids? Compared with and without the scheme.
  const participantIn = (participant, ids) => {
    const p = String(participant).trim().toLowerCase();
    return ids.has(p) || ids.has(p.replace(/^\d{4}:/, ''));
  };
  // seller | buyer | unknown, for a push with this AltPartnerId and an outgoing document. No AltPartnerId: seller.
  function pushSideFor(row, altPartnerId) {
    if (!altPartnerId) return 'seller';
    if (participantIn(altPartnerId, documentParticipants(row, 'seller'))) return 'seller';
    if (participantIn(altPartnerId, documentParticipants(row, 'buyer'))) return 'buyer';
    return 'unknown';
  }

  // The incoming document a buyer-side push belongs to: same invoice number, preferring the one
  // whose buyer is AltPartnerId, then the one linked to the outgoing document whose buyer it is.
  // isBuyer: AltPartnerId is a buyer we know (of an incoming or of an outgoing document).
  async function buyerSideTarget(info, buyerDoc) {
    if (!info.altPartnerId || !info.documentId) return { isBuyer: Boolean(buyerDoc), incoming: null };
    const rows = await db.prepare('SELECT * FROM incoming_documents WHERE doc_number = ? ORDER BY received_at DESC LIMIT 20').all(info.documentId);
    const buyerIds = (r) => {
      const ids = new Set();
      const v = String(r.buyer_tax_id || '').trim().toLowerCase();
      if (v) { ids.add(v); if (/^\d{15}$/.test(v)) ids.add(v.slice(0, 10)); }
      return ids;
    };
    const byBuyer = rows.find((r) => participantIn(info.altPartnerId, buyerIds(r)));
    if (byBuyer) return { isBuyer: true, incoming: byBuyer };
    if (!buyerDoc) return { isBuyer: false, incoming: null };
    return { isBuyer: true, incoming: rows.find((r) => r.linked_document_id === buyerDoc.id) || rows[0] || null };
  }

  // One row per response-delivery attempt (never a submission). Used by the
  // retry endpoint and when a push matches a document.
  async function recordResponseAttempt(documentId, { status, action = null, error = null }) {
    await db.prepare('INSERT INTO drc_response_attempts (document_id, at, status, action, error) VALUES (?,?,?,?,?)')
      .run(documentId, now(), status, action, error);
  }

  async function processPush(pushId, { body }) {
    // The push link, the response-delivery status and the document update are one
    // transaction: a crash cannot leave the push linked but the response marked
    // received (or the other way round).
    return withTransaction(db, async () => {
      const dup = await db.prepare('SELECT duplicate_of FROM drc_pushes WHERE id = ?').get(pushId);
      if (dup?.duplicate_of) return { id: pushId, documentId: null, result: 'duplicate' };
      const info = readPush(body);
      if (info.kind === 'UNKNOWN') {
        console.warn(`[drc push] unknown Action/DocumentType (action=${info.action || '-'} documentType=${info.documentType || '-'}): stored, no change made`);
      }
      if (info.kind === 'INCOMING_INVOICE') return processIncoming(pushId, info);

      const { doc, matchKey, participant, buyerDoc } = await matchDocument(info);
      if (doc && participant === 'unknown') {
        console.warn(`[drc push] AltPartnerId ${info.altPartnerId} is neither the seller nor the buyer participant of ${doc.id} (matched by ${matchKey}); attached as before`);
      }
      if (!doc) {
        // A push for the BUYER's participant: kept with the incoming document for that invoice (or
        // unmatched). It never touches an outgoing document: no status, verdict, response or event.
        const buyer = await buyerSideTarget(info, buyerDoc);
        if (buyer.isBuyer) {
          await db.prepare("UPDATE drc_pushes SET document_id = NULL, match_key = ?, side = 'BUYER', incoming_document_id = ? WHERE id = ?")
            .run(buyer.incoming ? 'BUYER_PARTICIPANT' : null, buyer.incoming?.id ?? null, pushId);
          return { id: pushId, documentId: null, result: buyer.incoming ? 'buyer' : 'buyer-unmatched', incomingId: buyer.incoming?.id ?? null };
        }
        await db.prepare('UPDATE drc_pushes SET document_id = NULL, match_key = NULL WHERE id = ?').run(pushId);
        return { id: pushId, documentId: null, result: 'unmatched' };
      }
      const base = { pushId, action: info.action, documentName: info.documentName, matchKey };
      await db.prepare('UPDATE drc_pushes SET document_id = ?, match_key = ? WHERE id = ?').run(doc.id, matchKey, pushId);
      // The delivery of the response is separate from the authority's verdict.
      await db.prepare("UPDATE documents SET response_status = 'RECEIVED', response_received_at = ?, response_error = NULL, updated_at = ? WHERE id = ?")
        .run(now(), now(), doc.id);
      await recordResponseAttempt(doc.id, { status: 'RECEIVED', action: info.action });

      try {
        if (info.kind === 'DELIVERY_RECEIPT') {
          if (!(await hasEvent(doc.id, 'DELIVERED_TO_BUYER_AP'))) await audit(doc.id, 'sap-drc', 'DELIVERED_TO_BUYER_AP', doc.status, doc.status, { ...base, from: 'C3' });
        } else if (info.kind === 'TDD_RECEIPT') {
          if (!(await hasEvent(doc.id, 'TDD_SENT_TO_FTA', info.documentName))) await audit(doc.id, 'sap-drc', 'TDD_SENT_TO_FTA', doc.status, doc.status, { ...base, from: 'C5' });
        } else if (info.kind === 'BUYER_MLS') {
          // The buyer's access point: it never changes the status, and never overrides the FTA.
          const mls = parseMls(info.content);
          const event = { AB: 'BUYER_AP_RECEIVED', AP: 'BUYER_AP_CONFIRMED', RE: 'BUYER_AP_REJECTED' }[mls.responseCode] || 'BUYER_AP_MLS';
          const details = mlsDetails(info, base, mls, 'Buyer AP: ');
          await db.prepare('UPDATE documents SET authority_response = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify({ ...parseJsonOr(doc.authority_response), buyerMls: { ...details, receivedAt: now() } }), now(), doc.id);
          await audit(doc.id, 'sap-drc', event, doc.status, doc.status, details);
        } else if (info.kind === 'FTA_MLS') {
          await processFtaVerdict(doc, info, base);
        } else if (info.kind === 'ERROR') {
          // Errors from DRC. After the FTA verdict the verdict stands: the error is only recorded.
          if (ftaVerdict(doc.authority_response)) {
            await audit(doc.id, 'sap-drc', 'DRC_ERROR_AFTER_FTA', doc.status, doc.status, { ...base, content: info.content.replace(/\s+/g, ' ').slice(0, 600) });
          } else {
            const errorTexts = [...info.content.matchAll(/<message>([\s\S]*?)<\/message>/g)].map((m) => m[1].trim());
            const errorCode = localText('ErrorCode', info.content);
            const messages = (errorTexts.length ? errorTexts : [localText('ErrorText', info.content) || `SAP DRC reported ${info.action || 'an error'}`])
              .map((m) => ({ severity: 'error', code: (/\[([^\]]+)\]/.exec(m) || [])[1] || errorCode || info.action || 'DRC', message: m }));
            await setStatus(doc, 'REJECTED', 'sap-drc', 'REJECTED', { ...base, messages }, { next_poll_at: null, authority_response: JSON.stringify({ ...parseJsonOr(doc.authority_response), drcError: { pushId, action: info.action, receivedAt: now() } }) });
          }
        } else {
          await audit(doc.id, 'sap-drc', 'DRC_PUSH_RECEIVED', doc.status, doc.status, { ...base, documentType: info.documentType, contentType: null });
        }
      } catch (e) {
        // The push arrived but could not be applied: keep it, mark the response as
        // failed (so the cockpit offers a retry) and answer SAP with success anyway.
        await db.prepare("UPDATE documents SET response_status = 'FAILED', response_error = ?, updated_at = ? WHERE id = ?")
          .run(String(e.message).slice(0, 500), now(), doc.id);
        await recordResponseAttempt(doc.id, { status: 'FAILED', action: info.action, error: String(e.message).slice(0, 500) });
        console.error(`[drc push] could not process the message (raw body kept): ${e.message}`);
        return { id: pushId, documentId: doc.id, result: 'error', error: e.message };
      }
      return { id: pushId, documentId: doc.id, result: 'matched' };
    });
  }

  // The details written with a history event for an MLS (FTA or buyer access point):
  // the summary, the reasons (summary first, then each rule text), the reference and the messages.
  function mlsDetails(info, base, mls, prefix) {
    return {
      ...base,
      action: info.action,
      from: mls.sender,
      responseCode: mls.responseCode,
      summary: mls.summary,
      reasons: [mls.summary, ...mls.rules.map((r) => r.text)].filter(Boolean),
      reference: mls.reference,
      messages: mlsMessages(mls, { prefix }),
    };
  }

  // The validation list keeps the document's own messages and replaces the FTA's (source "FTA"),
  // with no duplicate code and text.
  function mergeFtaValidation(existingJson, messages) {
    const kept = parseJsonOr(existingJson, []).filter((m) => m.source !== 'FTA');
    const seen = new Set();
    const fta = [];
    for (const m of messages) {
      const key = `${m.code}|${m.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fta.push({ ...m, source: 'FTA' });
    }
    return JSON.stringify([...kept, ...fta]);
  }

  // The FTA's Message Level Response on the Tax Data Document. AP = accepted (authority
  // reference = the MLS ID); RE = rejected, with one message per rule (see mlsMessages).
  async function processFtaVerdict(doc, info, base) {
    const mls = parseMls(info.content);
    const details = mlsDetails(info, base, mls, 'FTA: ');
    const fta = { ...details, mlsId: localText('ID', info.content), rules: mls.rules, receivedAt: now() };
    const authority = JSON.stringify({ ...parseJsonOr(doc.authority_response), ftaMls: fta });
    if (mls.responseCode === 'RE') {
      await setStatus(doc, 'REJECTED', 'fta', 'REJECTED', details,
        { authority_response: authority, validation: mergeFtaValidation(doc.validation, details.messages), next_poll_at: null });
    } else if (mls.responseCode === 'AP') {
      await setStatus(doc, 'ACCEPTED', 'fta', 'ACCEPTED', details,
        { authority_ref: fta.mlsId || mls.reference || doc.authority_ref, authority_response: authority, accepted_at: now(), next_poll_at: null });
    } else {
      await db.prepare('UPDATE documents SET authority_response = ?, updated_at = ? WHERE id = ?').run(authority, now(), doc.id);
      await audit(doc.id, 'fta', 'FTA_MLS_RECEIVED', doc.status, doc.status, details);
    }
  }

  // Re-reads the stored FTA and buyer MLS pushes with the current parser and rewrites, in place,
  // the details of their history events, the FTA data on the document and its validation list.
  // No event is added and no status changes. audit_log is append-only, so its update guard is
  // lifted only while this runs, and put back afterwards.
  async function reparsePushes({ docNumber = null, all = false } = {}) {
    if (!docNumber && !all) throw new ActionError('Give a document number or all', 400);
    const rows = await db.prepare(`SELECT p.id, p.body, p.kind, p.document_id FROM drc_pushes p
        JOIN documents d ON d.id = p.document_id
        WHERE p.duplicate_of IS NULL AND p.kind IN ('FTA_MLS', 'BUYER_MLS') ${docNumber ? 'AND d.doc_number = ?' : ''}
        ORDER BY p.id`).all(...(docNumber ? [docNumber] : []));
    const documents = new Set();
    let events = 0;
    await withAuditUpdateAllowed(db, async () => {
      for (const p of rows) {
        const info = readPush(p.body);
        const doc = await getRow(p.document_id);
        if (!doc) continue;
        const mls = parseMls(info.content);
        const eventNames = info.kind === 'FTA_MLS' ? ['REJECTED', 'ACCEPTED'] : ['BUYER_AP_RECEIVED', 'BUYER_AP_CONFIRMED', 'BUYER_AP_REJECTED', 'BUYER_AP_MLS'];
        const details = mlsDetails(info, { pushId: p.id, documentName: info.documentName }, mls, info.kind === 'FTA_MLS' ? 'FTA: ' : 'Buyer AP: ');
        const marks = eventNames.map((e) => `'${e}'`).join(',');
        for (const ev of await db.prepare(`SELECT id, details FROM audit_log WHERE document_id = ? AND event IN (${marks})`).all(doc.id)) {
          const old = parseJsonOr(ev.details);
          if (old.pushId !== p.id) continue;
          await db.prepare('UPDATE audit_log SET details = ? WHERE id = ?').run(JSON.stringify({ ...old, ...details }), ev.id);
          events++;
        }
        const prev = parseJsonOr(doc.authority_response);
        if (info.kind === 'FTA_MLS') {
          const fta = { ...(prev.ftaMls || {}), ...details, mlsId: localText('ID', info.content), rules: mls.rules };
          const validation = mls.responseCode === 'RE' ? mergeFtaValidation(doc.validation, details.messages) : doc.validation;
          await db.prepare('UPDATE documents SET authority_response = ?, validation = ? WHERE id = ?')
            .run(JSON.stringify({ ...prev, ftaMls: fta }), validation, doc.id);
        } else if (prev.buyerMls) {
          await db.prepare('UPDATE documents SET authority_response = ? WHERE id = ?')
            .run(JSON.stringify({ ...prev, buyerMls: { ...prev.buyerMls, ...details } }), doc.id);
        }
        documents.add(doc.id);
      }
    });
    return { pushes: rows.length, documents: documents.size, events };
  }

  // An incoming invoice (CREATE / Invoice): stored as an incoming document, not a submission.
  async function processIncoming(pushId, info) {
    const f = incomingFields(info.content);
    const linked = f.docNumber ? await db.prepare('SELECT id, status FROM documents WHERE doc_number = ? ORDER BY created_at DESC LIMIT 1').get(f.docNumber) : null;
    await db.prepare('UPDATE drc_pushes SET document_id = ? WHERE id = ?').run(linked ? linked.id : null, pushId);
    const existing = await db.prepare('SELECT id FROM incoming_documents WHERE push_id = ?').get(pushId);
    const incomingId = existing?.id || crypto.randomUUID();
    if (!existing) {
      await db.prepare(`INSERT INTO incoming_documents (id, push_id, direction, status, received_at, doc_number, issue_date, currency,
          seller_tax_id, seller_name, buyer_tax_id, buyer_name, net_amount, tax_amount, gross_amount, linked_document_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(incomingId, pushId, 'IN', 'RECEIVED', now(), f.docNumber, f.issueDate, f.currency,
          f.seller.taxId, f.seller.name, f.buyer.taxId, f.buyer.name, f.net, f.tax, f.gross, linked ? linked.id : null);
    }
    // The outgoing document with the same number keeps its status; the link is recorded only.
    if (linked) await audit(linked.id, 'sap-drc', 'INCOMING_INVOICE_RECEIVED', linked.status, linked.status, { pushId, incomingId, docNumber: f.docNumber });
    return { id: pushId, documentId: linked ? linked.id : null, result: 'incoming', incomingId };
  }

  // Incoming documents, newest first (the cockpit's "Incoming" list).
  async function listIncoming() {
    return (await db.prepare(`SELECT i.*, (SELECT COUNT(*) FROM drc_pushes p WHERE p.incoming_document_id = i.id AND p.duplicate_of IS NULL) AS buyer_messages
        FROM incoming_documents i ORDER BY i.received_at DESC LIMIT 100`).all()).map((r) => ({ ...r, buyer_messages: Number(r.buyer_messages || 0) }));
  }

  // The buyer-side pushes (receipts, FTA MLS) kept with one incoming document, oldest first.
  async function incomingAttachments(incomingId) {
    if (!(await db.prepare('SELECT id FROM incoming_documents WHERE id = ?').get(incomingId))) throw new ActionError('Incoming document not found', 404);
    const rows = await db.prepare('SELECT id, received_at, body, kind, action FROM drc_pushes WHERE incoming_document_id = ? AND duplicate_of IS NULL ORDER BY id').all(incomingId);
    return rows.map((r) => {
      const info = readPush(r.body);
      const kind = r.kind || info.kind;
      return {
        id: r.id, receivedAt: r.received_at, kind, label: buyerKindLabel(kind), short: drcPushLabel(parsePush(r.body)).short,
        action: r.action || info.action, documentType: info.documentType, sender: info.sender || null, size: info.bytes,
      };
    });
  }

  // Pushes that did not match one of our documents (and are not duplicates or incoming invoices).
  async function unmatchedPushes() {
    // Buyer-side pushes kept with an incoming document are not unmatched.
    const rows = await db.prepare("SELECT id, received_at, action, kind, document_name, systemid, side, body FROM drc_pushes WHERE document_id IS NULL AND incoming_document_id IS NULL AND duplicate_of IS NULL AND (kind IS NULL OR kind <> 'INCOMING_INVOICE') ORDER BY id DESC LIMIT 100").all();
    return rows.map((r) => {
      const info = readPush(r.body);
      const kind = r.kind || info.kind;
      return {
        id: r.id, receivedAt: r.received_at, action: r.action || info.action, documentType: info.documentType, documentId: info.documentId,
        documentName: r.document_name || info.documentName, kind, side: r.side || null,
        kindLabel: r.side === 'BUYER' ? buyerKindLabel(kind) : kindLabel(kind), systemid: r.systemid,
      };
    });
  }

  // The XML of one push, decoded (the business document inside DRC's envelope).
  async function drcPushContent(id) {
    const row = await db.prepare('SELECT body, decoded_content FROM drc_pushes WHERE id = ?').get(id);
    if (!row) throw new ActionError('Push not found', 404);
    if (row.decoded_content) return row.decoded_content;
    return readPush(row.body).content || row.body;
  }

  async function listDrcPushes() {
    return db.prepare('SELECT p.id, p.received_at, p.content_type, p.document_id, p.kind, p.action, p.duplicate_of, p.systemid, d.doc_number, p.body FROM drc_pushes p LEFT JOIN documents d ON d.id = p.document_id ORDER BY p.id DESC LIMIT 50').all();
  }

  // Everything SAP DRC pushed for one document, oldest first, with its kind and sender.
  // Re-sent copies are not listed (they have duplicate_of set).
  async function attachmentsFor(documentId) {
    const rows = await db.prepare('SELECT id, received_at, body, kind, action, duplicate_of FROM drc_pushes WHERE document_id = ? AND duplicate_of IS NULL ORDER BY id').all(documentId);
    return rows.map((r) => {
      const info = readPush(r.body);
      const kind = r.kind || info.kind;
      return {
        id: r.id, receivedAt: r.received_at, kind, label: kindLabel(kind), short: drcPushLabel(parsePush(r.body)).short,
        action: r.action || info.action, documentType: info.documentType,
        sender: info.sender || null, size: info.bytes,
      };
    });
  }

  // One push as a file: the decoded XML and a name such as 4711_TDD.xml.
  async function drcPushFile(id) {
    const row = await db.prepare('SELECT p.body, d.doc_number FROM drc_pushes p LEFT JOIN documents d ON d.id = p.document_id WHERE p.id = ?').get(id);
    if (!row) throw new ActionError('Push not found', 404);
    const { label, short } = drcPushLabel(parsePush(row.body));
    return { xml: await drcPushContent(id), label, fileName: attachmentFileName(row.doc_number || `push-${id}`, short) };
  }

  // The XML of one incoming document (the received invoice), for its HTML view.
  async function incomingXml(incomingId) {
    const row = await db.prepare('SELECT p.decoded_content, p.body FROM incoming_documents i JOIN drc_pushes p ON p.id = i.push_id WHERE i.id = ?').get(incomingId);
    if (!row) throw new ActionError('Incoming document not found', 404);
    return row.decoded_content || readPush(row.body).content;
  }

  // ---- push log: every request to the SAP DRC push endpoint ----------------------
  // Written by app.js after the reply has gone out. Holds no body, header, credential or token.
  const PUSH_LOG_FAILED = "(http_status <> 200 OR reply_status = 'FAILURE')";
  const PUSH_LOG_OK = "(http_status = 200 AND (reply_status IS NULL OR reply_status <> 'FAILURE'))";
  const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
  const intOrNull = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : null);

  async function logPushAttempt(e) {
    await db.prepare(`INSERT INTO drc_push_log (at, method, path_kind, http_status, reply_status, reason, kind, action, document_id, push_id, system_id, bytes, duration_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(e.at || now(), clip(e.method, 16) || '-', ['basic', 'token', 'none'].includes(e.pathKind) ? e.pathKind : 'none',
        intOrNull(e.httpStatus) ?? 0, ['SUCCESS', 'FAILURE'].includes(e.replyStatus) ? e.replyStatus : null,
        clip(e.reason, 80), clip(e.kind, 40), clip(e.action, 80), clip(e.documentId, 255), intOrNull(e.pushId),
        clip(e.systemId, 255), intOrNull(e.bytes), intOrNull(e.durationMs));
  }

  // The label the push log shows for a kind (the TDD receipt is the FTA's C5 receipt).
  const PUSH_LOG_LABEL = {
    TDD_RECEIPT: 'Receipt from FTA (C5)',
    DELIVERY_RECEIPT: 'Receipt from buyer access point (C3)',
    FTA_MLS: 'FTA response (MLS)',
    BUYER_MLS: 'Delivery to buyer (MLS)',
  };
  const pushLogLabel = (kind) => (kind ? PUSH_LOG_LABEL[kind] || kindLabel(kind) : null);
  // side: BUYER when the stored push was for the buyer's participant (known once it is processed).
  const pushLogRow = (r) => {
    const failed = Number(r.http_status) !== 200 || r.reply_status === 'FAILURE';
    const label = pushLogLabel(r.kind);
    return {
      ...r, push_id: r.push_id == null ? null : Number(r.push_id), side: r.side || null,
      label: label && r.side === 'BUYER' ? `${label} (buyer)` : label, result: failed ? 'failed' : 'success',
    };
  };
  // Leaves out log rows of stored buyer-side pushes (for the C5 figures, which are about our own documents).
  const NOT_BUYER_SIDE = "NOT EXISTS (SELECT 1 FROM drc_pushes bp WHERE bp.id = drc_push_log.push_id AND bp.side = 'BUYER')";

  // Newest first. result: success | failed | all; kind: a push kind; limit: at most 500.
  async function pushLog(q = {}) {
    const where = [];
    const args = [];
    if (q.result === 'failed') where.push(PUSH_LOG_FAILED);
    else if (q.result === 'success') where.push(PUSH_LOG_OK);
    if (q.kind) { where.push('drc_push_log.kind = ?'); args.push(String(q.kind)); }
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const rows = await db.prepare(`SELECT drc_push_log.id, drc_push_log.at, drc_push_log.method, drc_push_log.path_kind, drc_push_log.http_status,
          drc_push_log.reply_status, drc_push_log.reason, drc_push_log.kind, drc_push_log.action, drc_push_log.document_id, drc_push_log.push_id,
          drc_push_log.system_id, drc_push_log.bytes, drc_push_log.duration_ms, p.side
        FROM drc_push_log LEFT JOIN drc_pushes p ON p.id = drc_push_log.push_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY drc_push_log.id DESC LIMIT ?`).all(...args, limit);
    return rows.map(pushLogRow);
  }

  // Counts for the last 24 hours and 7 days, the last success and failure, and the last C5 receipt.
  async function pushLogSummary() {
    const window = async (ms, kind = null) => {
      const since = new Date(Date.now() - ms).toISOString();
      const kindFilter = kind ? ` AND kind = ? AND ${NOT_BUYER_SIDE}` : '';
      const args = kind ? [since, kind] : [since];
      const c = await db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN ${PUSH_LOG_OK} THEN 1 ELSE 0 END) AS success
          FROM drc_push_log WHERE at >= ?${kindFilter}`).get(...args);
      const reasons = await db.prepare(`SELECT reason, COUNT(*) AS n FROM drc_push_log WHERE at >= ?${kindFilter} AND ${PUSH_LOG_FAILED} GROUP BY reason ORDER BY n DESC`).all(...args);
      const total = Number(c?.total || 0);
      const success = Number(c?.success || 0);
      return { total, success, failed: total - success, failedByReason: reasons.map((r) => ({ reason: r.reason || 'unknown', n: Number(r.n) })) };
    };
    const lastSuccess = await db.prepare(`SELECT at, kind, document_id FROM drc_push_log WHERE ${PUSH_LOG_OK} ORDER BY id DESC LIMIT 1`).get();
    const lastFailure = await db.prepare(`SELECT at, reason, http_status, reply_status FROM drc_push_log WHERE ${PUSH_LOG_FAILED} ORDER BY id DESC LIMIT 1`).get();
    const lastC5Failure = await db.prepare(`SELECT at, reason, http_status, document_id FROM drc_push_log
        WHERE kind = 'TDD_RECEIPT' AND ${PUSH_LOG_FAILED} AND ${NOT_BUYER_SIDE} ORDER BY id DESC LIMIT 1`).get();
    // From the stored pushes, so receipts that arrived before the log existed count too. Our own C5 only.
    const c5 = await db.prepare(`SELECT p.id, p.received_at, d.doc_number FROM drc_pushes p LEFT JOIN documents d ON d.id = p.document_id
        WHERE p.kind = 'TDD_RECEIPT' AND p.duplicate_of IS NULL AND (p.side IS NULL OR p.side <> 'BUYER') ORDER BY p.id DESC LIMIT 1`).get();
    return {
      last24h: await window(24 * 3600 * 1000),
      last7d: await window(7 * 24 * 3600 * 1000),
      c5: {
        last24h: await window(24 * 3600 * 1000, 'TDD_RECEIPT'),
        last7d: await window(7 * 24 * 3600 * 1000, 'TDD_RECEIPT'),
      },
      lastSuccess: lastSuccess ? { at: lastSuccess.at, kind: lastSuccess.kind, label: pushLogLabel(lastSuccess.kind), documentId: lastSuccess.document_id } : null,
      lastFailure: lastFailure ? { at: lastFailure.at, reason: lastFailure.reason, httpStatus: Number(lastFailure.http_status), replyStatus: lastFailure.reply_status } : null,
      lastC5Failure: lastC5Failure ? { at: lastC5Failure.at, reason: lastC5Failure.reason, httpStatus: Number(lastC5Failure.http_status), documentId: lastC5Failure.document_id } : null,
      lastC5Receipt: c5 ? { at: c5.received_at, pushId: Number(c5.id), docNumber: c5.doc_number || null, kind: 'TDD_RECEIPT', label: PUSH_LOG_LABEL.TDD_RECEIPT } : null,
    };
  }

  async function docNumberOf(documentId) {
    if (!documentId) return null;
    return (await db.prepare('SELECT doc_number FROM documents WHERE id = ?').get(documentId))?.doc_number ?? null;
  }

  // Runs one pass of the worker now. Hostinger stops an idle Node process, and
  // the timer does not run while it is stopped, so requests kick the worker too.
  function kick() {
    tick().catch((e) => console.error('[worker]', e));
  }

  async function auditLog(q = {}) {
    const where = [];
    const args = [];
    if (q.documentId) { where.push('document_id = ?'); args.push(q.documentId); }
    if (q.actor) { where.push('actor = ?'); args.push(q.actor); }
    if (q.event) { where.push('event = ?'); args.push(q.event); }
    const limit = Math.min(Number(q.limit) || 200, 2000);
    return (await db.prepare(`SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, limit))
      .map((h) => ({ ...h, details: h.details ? JSON.parse(h.details) : null }));
  }

  return {
    ingest, ingestCsv, ingestXml, update, applyFixes, revalidate, submit, discard, cancel, refresh,
    list, get, dashboard, auditLog, tick, kick, submitOne, pollOne, retryResponse, startWorker, audit,
    storeDrcPush, processDrcPush, recordDrcPush, drcIdle, listDrcPushes, drcPushContent, drcPushFile, attachmentsFor, docNumberOf,
    unmatchedPushes, listIncoming, incomingAttachments, incomingXml, reparsePushes, recordResponseAttempt,
    logPushAttempt, pushLog, pushLogSummary,
  };
}

// Lists the dotted paths whose values differ between two documents.
function diffFields(a, b, prefix = '', out = []) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    if (k === 'totals') continue;
    const p = prefix ? `${prefix}.${k}` : k;
    const x = a?.[k];
    const y = b?.[k];
    if (x && y && typeof x === 'object' && typeof y === 'object') diffFields(x, y, p, out);
    else if (JSON.stringify(x) !== JSON.stringify(y)) out.push(p);
  }
  return out;
}

module.exports = { createService, ActionError, STATUSES };
