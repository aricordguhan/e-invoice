#!/usr/bin/env node
// Read-only report of what the push endpoint saw for one document number.
//
//   node scripts/inspect-push.js <DOC_NUMBER> [--around <ISO time>] [--minutes <N>]
//
// Prints, for the document number:
//   - our outgoing document(s): status, response status, SAP ticket, the seller / buyer
//     participants in the UBL we sent and the SBDH sender / receiver they give;
//   - every drc_push_log row and every stored push (drc_pushes) for it, in time order:
//     time, action / documentType, kind, systemId, HTTP status, duration, match result,
//     side, reply status;
//   - incoming documents with the same number, response attempts and audit events.
// --around adds every push-log row within --minutes (default 10) of that time, for any
// document: use it with the time of a failure in the SAP monitor.
//
// Never prints a push body, decoded content, headers, credentials or the URL token: bodies
// are read only to take out the envelope fields (Action, DocumentType, AltPartnerId, ...).
// Opens the database read-only (SQLite readOnly; MySQL START TRANSACTION READ ONLY, rolled
// back at the end) and never runs the app's schema setup, so it cannot change anything.
'use strict';

const { loadConfig, ConfigError } = require('../src/config');
const { readPush, partyParticipants } = require('../src/views');

function parseArgs(argv) {
  const out = { docNumber: null, around: null, minutes: 10 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--around') out.around = argv[++i];
    else if (a === '--minutes') out.minutes = Number(argv[++i]);
    else if (a === '-h' || a === '--help') out.help = true;
    else if (!out.docNumber) out.docNumber = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (out.around && Number.isNaN(Date.parse(out.around))) throw new Error('--around needs an ISO time, e.g. 2026-12-08T10:15:00Z');
  if (!Number.isFinite(out.minutes) || out.minutes <= 0) throw new Error('--minutes needs a positive number');
  return out;
}

// A read-only query function over the configured database: query(sql, params) -> rows.
async function openReadOnly(config) {
  if (config.database?.client === 'mysql') {
    let mysql;
    try { mysql = require('mysql2/promise'); } catch { throw new ConfigError('DB_CLIENT=mysql needs the mysql2 package. Run: npm install'); }
    const s = config.database.mysql;
    const conn = await mysql.createConnection({
      host: s.host, port: s.port, user: s.user, password: s.password, database: s.database,
      charset: 'utf8mb4', decimalNumbers: true, supportBigNumbers: true, dateStrings: true,
      ...(s.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
    });
    await conn.query('START TRANSACTION READ ONLY');
    return {
      client: 'mysql',
      query: async (sql, params = []) => (await conn.query(sql, params))[0],
      close: async () => { try { await conn.query('ROLLBACK'); } finally { await conn.end(); } },
    };
  }
  const { DatabaseSync } = require('node:sqlite');
  if (config.databasePath === ':memory:') throw new ConfigError('DB_PATH is :memory:; there is nothing to inspect');
  const db = new DatabaseSync(config.databasePath, { readOnly: true });
  return {
    client: 'sqlite',
    query: async (sql, params = []) => db.prepare(sql).all(...params),
    close: async () => db.close(),
  };
}

const placeholders = (n) => new Array(n).fill('?').join(', ');
const uniq = (list) => [...new Set(list.filter((v) => v !== null && v !== undefined && v !== ''))];
const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
const clip = (s, n = 120) => { const v = String(s ?? ''); return v.length > n ? `${v.slice(0, n - 1)}…` : v; };
const iso = (v) => (v ? new Date(v).toISOString() : '');

// A table with fixed columns; empty values print as '-'.
function table(rows, columns) {
  if (!rows.length) return '  (none)';
  const cells = rows.map((r) => columns.map(([key]) => String(r[key] ?? '-') || '-'));
  const widths = columns.map(([, label], i) => Math.max(label.length, ...cells.map((c) => c[i].length)));
  const line = (vals) => `  ${vals.map((v, i) => v.padEnd(widths[i])).join('  ')}`.trimEnd();
  return [line(columns.map(([, label]) => label)), line(widths.map((w) => '-'.repeat(w))), ...cells.map(line)].join('\n');
}

// The participants of an outgoing document, as the push matcher builds them (service.js
// documentParticipants): UBL EndpointID / CompanyID, the stored endpoint, the tax ID and
// the 10-digit TIN of a 15-digit TRN. Lower case.
function participants(doc, which) {
  const ids = new Set(partyParticipants(doc.payload || '', which === 'seller' ? 'AccountingSupplierParty' : 'AccountingCustomerParty'));
  const party = parseJson(doc.data)?.[which] || {};
  const taxId = String((which === 'seller' ? doc.seller_tax_id : doc.buyer_tax_id) || '').trim().toLowerCase();
  if (party.endpointId) ids.add(String(party.endpointId).trim().toLowerCase());
  if (taxId) { ids.add(taxId); if (/^\d{15}$/.test(taxId)) ids.add(taxId.slice(0, 10)); }
  return ids;
}
const participantIn = (p, ids) => { const v = String(p).trim().toLowerCase(); return ids.has(v) || ids.has(v.replace(/^\d{4}:/, '')); };
function sideOf(doc, altPartnerId) {
  if (!altPartnerId) return 'seller (no AltPartnerId)';
  if (participantIn(altPartnerId, participants(doc, 'seller'))) return 'seller';
  if (participantIn(altPartnerId, participants(doc, 'buyer'))) return 'buyer';
  return 'unknown';
}

// "<scheme>:<value>" of the first EndpointID in a UBL party, as authority/drc.js endpointIn reads it.
function endpointIn(xml, partyTag) {
  const part = String(xml || '').split(`<cac:${partyTag}>`)[1] || '';
  const m = /<cbc:EndpointID schemeID="([^"]+)">([^<]+)<\/cbc:EndpointID>/.exec(part.split(`</cac:${partyTag}>`)[0]);
  return m ? `${m[1]}:${m[2]}` : null;
}
const companyIdIn = (xml, partyTag) => {
  const part = (String(xml || '').split(`<cac:${partyTag}>`)[1] || '').split(`</cac:${partyTag}>`)[0];
  return (/<cbc:CompanyID[^>]*>([^<]+)<\/cbc:CompanyID>/.exec(part) || [])[1] || null;
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.docNumber) {
    console.log('Usage: node scripts/inspect-push.js <DOC_NUMBER> [--around <ISO time>] [--minutes <N>]');
    process.exit(args.help ? 0 : 1);
  }
  const config = loadConfig();
  const db = await openReadOnly(config);
  const num = args.docNumber;
  try {
    console.log(`inspect-push  document number: ${num}  database: ${db.client} (read-only)`);
    console.log(`config        DRC_PUSH_REPLY=${config.drc.pushReply}  PEPPOL_SENDER_ID=${config.drc.peppolSenderId || '-'}  PEPPOL_RECEIVER_ID=${config.drc.peppolReceiverId || '-'}  DRC_ENVELOPE=${config.drc.envelope || '-'}`);

    // 1. Our outgoing document(s) with this number.
    const docs = await db.query('SELECT * FROM documents WHERE doc_number = ? ORDER BY created_at', [num]);
    console.log(`\n== Outgoing documents (${docs.length})`);
    console.log(table(docs.map((d) => ({
      id: d.id, type: d.doc_type, status: d.status, response: d.response_status, responseAt: d.response_received_at,
      submitted: d.submitted_at, attempts: d.attempts, ref: d.authority_ref, ticket: parseJson(d.authority_response)?.ticket,
    })), [['id', 'id'], ['type', 'type'], ['status', 'status'], ['response', 'response_status'], ['responseAt', 'response_at'],
      ['submitted', 'submitted_at'], ['attempts', 'attempts'], ['ref', 'authority_ref'], ['ticket', 'ticket (InstanceIdentifier)']]));
    for (const d of docs) {
      const seller = endpointIn(d.payload, 'AccountingSupplierParty');
      const buyer = endpointIn(d.payload, 'AccountingCustomerParty');
      const sbdhSender = config.drc.peppolSenderId || seller;
      const sbdhReceiver = config.drc.peppolReceiverId || buyer;
      console.log(`\n  ${d.id}  participants (from the UBL we stored; payload_format=${d.payload_format || '-'})`);
      console.log(`    UBL seller EndpointID   ${seller || '-'}   CompanyID ${companyIdIn(d.payload, 'AccountingSupplierParty') || '-'}   seller_tax_id ${d.seller_tax_id || '-'}`);
      console.log(`    UBL buyer  EndpointID   ${buyer || '-'}   CompanyID ${companyIdIn(d.payload, 'AccountingCustomerParty') || '-'}   buyer_tax_id ${d.buyer_tax_id || '-'}`);
      console.log(`    SBDH Sender / Receiver  ${sbdhSender || '-'} / ${sbdhReceiver || '-'}   (as toSbdh derives them today)`);
      if (config.drc.peppolSenderId && seller && config.drc.peppolSenderId !== seller) console.log('    MISMATCH  PEPPOL_SENDER_ID differs from the UBL seller EndpointID');
      if (config.drc.peppolReceiverId && buyer && config.drc.peppolReceiverId !== buyer) console.log('    MISMATCH  PEPPOL_RECEIVER_ID differs from the UBL buyer EndpointID');
      console.log(`    UBL cbc:UUID            ${(/<cbc:UUID>([^<]+)<\/cbc:UUID>/.exec(d.payload || '') || [])[1] || '-'}`);
    }
    const docIds = docs.map((d) => d.id);
    const docById = new Map(docs.map((d) => [d.id, d]));

    // 2. Incoming documents with the same number (buyer side).
    const incoming = await db.query('SELECT id, push_id, status, received_at, seller_tax_id, buyer_tax_id, linked_document_id FROM incoming_documents WHERE doc_number = ? ORDER BY received_at', [num]);
    console.log(`\n== Incoming documents with this number (${incoming.length})`);
    console.log(table(incoming, [['id', 'id'], ['push_id', 'push_id'], ['status', 'status'], ['received_at', 'received_at'],
      ['seller_tax_id', 'seller_tax_id'], ['buyer_tax_id', 'buyer_tax_id'], ['linked_document_id', 'linked_document_id']]));
    const incomingIds = incoming.map((r) => r.id);

    // 3. Push log rows whose DocumentId is the number.
    const logRows = await db.query('SELECT * FROM drc_push_log WHERE document_id = ? ORDER BY at, id', [num]);

    // 4. Stored pushes: matched to our document, attached to an incoming one, named in the log,
    //    or carrying <DocumentId>number</DocumentId> (the body is only used as a filter).
    const where = ['body LIKE ?'];
    const params = [`%DocumentId>${num}</%`];
    if (docIds.length) { where.push(`document_id IN (${placeholders(docIds.length)})`); params.push(...docIds); }
    if (incomingIds.length) { where.push(`incoming_document_id IN (${placeholders(incomingIds.length)})`); params.push(...incomingIds); }
    const loggedPushIds = uniq(logRows.map((r) => r.push_id));
    if (loggedPushIds.length) { where.push(`id IN (${placeholders(loggedPushIds.length)})`); params.push(...loggedPushIds); }
    const pushes = await db.query(`SELECT id, received_at, content_type, body, document_id, systemid, partnerid, length, duplicate_of, kind, action,
      match_key, side, incoming_document_id FROM drc_pushes WHERE ${where.join(' OR ')} ORDER BY received_at, id`, params);

    // Log rows for pushes found another way (e.g. refused or older rows without a DocumentId).
    const known = new Set(logRows.map((r) => r.id));
    const pushIds = pushes.map((p) => p.id);
    if (pushIds.length) {
      for (const r of await db.query(`SELECT * FROM drc_push_log WHERE push_id IN (${placeholders(pushIds.length)}) ORDER BY at, id`, pushIds)) {
        if (!known.has(r.id)) { known.add(r.id); logRows.push(r); }
      }
    }
    const logByPush = new Map();
    for (const r of logRows) if (r.push_id !== null && r.push_id !== undefined) logByPush.set(Number(r.push_id), r);

    // One line per stored push, joined with its log row. Bodies are dropped as soon as they are read.
    const pushLines = pushes.map((p) => {
      const info = readPush(p.body);
      p.body = null;
      const doc = p.document_id ? docById.get(p.document_id) : docs[0];
      const log = logByPush.get(Number(p.id));
      return {
        at: iso(p.received_at), source: `push #${p.id}`, action: info.action || p.action, type: info.documentType,
        kind: p.kind || info.kind, systemId: p.systemid, http: log?.http_status, ms: log?.duration_ms, reply: log?.reply_status,
        reason: log?.reason,
        match: p.document_id ? `${p.match_key || '?'} -> ${p.document_id}` : p.incoming_document_id ? `incoming ${p.incoming_document_id}`
          : p.duplicate_of ? 'not processed (re-sent copy)' : 'unmatched',
        side: p.side || (doc ? sideOf(doc, info.altPartnerId) : '-'), dup: p.duplicate_of ? `dup of #${p.duplicate_of}` : '',
        altPartnerId: info.altPartnerId, receiverId: info.receiverId, organizationId: info.organizationId, sender: info.sender,
        receiptFrom: info.receiptFrom, instanceId: info.instanceId, uuid: info.invoiceUuid, bytes: p.length,
      };
    });
    const loggedWithoutPush = logRows.filter((r) => r.push_id === null || r.push_id === undefined || !pushIds.includes(Number(r.push_id))).map((r) => ({
      at: iso(r.at), source: `log #${r.id}`, action: r.action, type: '', kind: r.kind, systemId: r.system_id, http: r.http_status,
      ms: r.duration_ms, reply: r.reply_status, reason: r.reason, match: r.push_id ? `push #${r.push_id} (not loaded)` : 'not stored', side: '', dup: '',
    }));
    const timeline = [...pushLines, ...loggedWithoutPush].sort((a, b) => String(a.at).localeCompare(String(b.at)));
    console.log(`\n== Pushes for ${num}: ${pushes.length} stored, ${logRows.length} push-log rows (times UTC; ms = request start to reply sent)`);
    console.log(table(timeline, [['at', 'time'], ['source', 'source'], ['action', 'action'], ['type', 'documentType'], ['kind', 'kind'],
      ['systemId', 'systemId'], ['http', 'http'], ['ms', 'ms'], ['reply', 'reply'], ['reason', 'log reason'], ['match', 'match'], ['side', 'side'], ['dup', 'duplicate']]));

    console.log('\n== Envelope participants per stored push (identifiers only)');
    console.log(table(pushLines, [['source', 'source'], ['altPartnerId', 'AltPartnerId'], ['receiverId', 'ReceiverId'], ['organizationId', 'OrganizationId'],
      ['sender', 'content SenderParty'], ['receiptFrom', 'receipt From'], ['instanceId', 'InstanceIdentifier'], ['uuid', 'cbc:UUID'], ['bytes', 'bytes']]));

    const ms = timeline.map((r) => Number(r.ms)).filter(Number.isFinite);
    if (ms.length) {
      const sorted = [...ms].sort((a, b) => a - b);
      console.log(`\n  duration ms: min ${sorted[0]}  median ${sorted[Math.floor(sorted.length / 2)]}  max ${sorted[sorted.length - 1]}  (n=${ms.length}).`);
      console.log('  The duration starts when Node gets the request: a cold start of the process before that is not in it.');
    }

    // 5. Response attempts and audit events of our document(s). Details and error bodies are left out.
    if (docIds.length) {
      const attempts = await db.query(`SELECT document_id, at, status, action, error FROM drc_response_attempts WHERE document_id IN (${placeholders(docIds.length)}) ORDER BY at, id`, docIds);
      console.log(`\n== Response attempts (${attempts.length})`);
      console.log(table(attempts.map((a) => ({ ...a, error: a.error ? clip(a.error, 100) : '' })), [['at', 'at'], ['document_id', 'document'], ['status', 'status'], ['action', 'action'], ['error', 'error']]));
      const audit = await db.query(`SELECT document_id, at, actor, event, from_status, to_status FROM audit_log WHERE document_id IN (${placeholders(docIds.length)}) ORDER BY at, id`, docIds);
      console.log(`\n== Audit events (${audit.length})`);
      console.log(table(audit, [['at', 'at'], ['document_id', 'document'], ['event', 'event'], ['actor', 'actor'], ['from_status', 'from'], ['to_status', 'to']]));
    }

    // 6. Every push-log row near a given time (any document), to line up with the SAP monitor.
    if (args.around) {
      const t = Date.parse(args.around);
      const from = new Date(t - args.minutes * 60000).toISOString();
      const to = new Date(t + args.minutes * 60000).toISOString();
      const near = await db.query('SELECT * FROM drc_push_log WHERE at >= ? AND at <= ? ORDER BY at, id', [from, to]);
      console.log(`\n== All push-log rows from ${from} to ${to} (${near.length})`);
      console.log(table(near.map((r) => ({ ...r, at: iso(r.at) })), [['at', 'time'], ['id', 'log id'], ['method', 'method'], ['path_kind', 'path'],
        ['http_status', 'http'], ['duration_ms', 'ms'], ['reply_status', 'reply'], ['reason', 'reason'], ['kind', 'kind'], ['action', 'action'],
        ['document_id', 'DocumentId'], ['push_id', 'push'], ['system_id', 'systemId']]));
    }
  } finally {
    await db.close();
  }
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? `Configuration error: ${e.message}` : `inspect-push failed: ${e.message}`);
  if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ER_ACCESS_DENIED_ERROR') {
    console.error('Check DB_HOST / DB_PORT / DB_USER, and that this machine may connect (Hostinger > Databases > Remote MySQL).');
  }
  process.exit(1);
});
