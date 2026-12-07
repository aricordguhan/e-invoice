// Buyer-side pushes: SAP Peppol Exchange also pushes the BUYER participant's messages to this app
// (same URL), with the same DocumentId (invoice number) as our outgoing document. <AltPartnerId>
// says whose message it is. A buyer-side push must never attach to our outgoing (seller) document.
//
// Synthetic fixtures only (made-up IDs): synthetic-c5-tdd-receipt-buyer.xml and
// synthetic-fta-mls-re-buyer.xml carry AltPartnerId 0235:1009876543, the participant of the test
// buyer (TRN 100987654300003); the test seller is 0235:1002345678 (TRN 100234567800003).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTestServer } = require('./helpers');
const { readPush } = require('../src/views');

// Test-only credentials (not real).
const PUSH_USER = 'buyer-side-user';
const PUSH_PASSWORD = 'buyer-side-password-0123456789';
const AUTH = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const BUYER_C5 = fixture('synthetic-c5-tdd-receipt-buyer.xml');
const BUYER_MLS_RE = fixture('synthetic-fta-mls-re-buyer.xml');
const SELLER_C5 = fixture('synthetic-c5-tdd-receipt.xml');
const DOC_NUMBER = 'SYN-C5-0001';
const TICKET = '00000000000000000000000000000C5A';
const BUYER = '0235:1009876543';
const SELLER = '0235:1002345678';
// The same push for our own (seller) participant.
const asSeller = (xml) => xml.split(`<AltPartnerId>${BUYER}</AltPartnerId>`).join(`<AltPartnerId>${SELLER}</AltPartnerId>`);

const SUCCESS = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
  + '<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + '<ExternalResponse></ExternalResponse><Message><Code></Code><Description></Description></Message>'
  + '<Status>SUCCESS</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>';

async function push(t, body) {
  const r = await fetch(`${t.base}/api/v1/drc/push`, {
    method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', Authorization: AUTH }, body,
  });
  const out = { status: r.status, contentType: r.headers.get('content-type'), duplicate: r.headers.get('x-drc-duplicate'), text: await r.text() };
  await t.svc.drcIdle();
  return out;
}
const pushes = (t) => t.db.prepare('SELECT * FROM drc_pushes ORDER BY id').all();
const docRow = (t, id) => t.db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
const events = (t, id) => t.db.prepare('SELECT event FROM audit_log WHERE document_id = ? ORDER BY id').all(id).map((r) => r.event);
const attempts = (t, id) => t.db.prepare('SELECT * FROM drc_response_attempts WHERE document_id = ?').all(id);
async function finish(t) {
  await t.svc.drcIdle();
  t.close();
}

// Our outgoing UAE invoice SYN-C5-0001: SUBMITTED, waiting for SAP's response push.
async function sentDocument(t) {
  const today = new Date().toISOString().slice(0, 10);
  const r = await t.ingest({
    country: 'AE', docType: 'INV', docNumber: DOC_NUMBER, issueDate: today, currency: 'AED',
    seller: { name: 'Seller', taxId: '100234567800003', address: { line1: 'a', city: 'Dubai', country: 'AE' } },
    buyer: { name: 'Buyer', taxId: '100987654300003', address: { line1: 'b', city: 'Abu Dhabi', country: 'AE' } },
    lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 5, vatCategory: 'S' }],
  });
  const id = r.body.results[0].id;
  t.db.prepare("UPDATE documents SET status = 'SUBMITTED', response_status = 'PENDING', authority_response = ? WHERE id = ?")
    .run(JSON.stringify({ ticket: TICKET }), id);
  return id;
}
// The same invoice as the buyer received it (an incoming document, as processIncoming stores it).
function incomingDocument(t, linkedId) {
  t.db.prepare(`INSERT INTO incoming_documents (id, push_id, direction, status, received_at, doc_number, currency, seller_tax_id, buyer_tax_id, linked_document_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('INC-SYN-0001', 900001, 'IN', 'RECEIVED', new Date().toISOString(), DOC_NUMBER, 'AED', '1002345678', '1009876543', linkedId);
  return 'INC-SYN-0001';
}
// Everything a push could change on the outgoing document, as one comparable value.
const snapshot = (t, id) => ({ doc: docRow(t, id), events: events(t, id), attempts: attempts(t, id) });

test('readPush returns AltPartnerId and ReceiverId from the envelope', () => {
  const info = readPush(BUYER_C5);
  assert.equal(info.altPartnerId, BUYER);
  assert.equal(info.receiverId, '0242:000000-TEST');
  assert.equal(info.kind, 'TDD_RECEIPT');
  assert.equal(info.documentId, DOC_NUMBER);
  const mls = readPush(BUYER_MLS_RE);
  assert.equal(mls.altPartnerId, BUYER);
  assert.equal(mls.receiverId, BUYER);
  assert.equal(mls.kind, 'FTA_MLS');
  assert.equal(readPush('<x/>').altPartnerId, null);
});

test('buyer-side C5 receipt with no incoming document: unmatched, SUCCESS, outgoing document untouched', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const before = snapshot(t, id);
    const r = await push(t, BUYER_C5);
    assert.equal(r.status, 200);
    assert.equal(r.contentType, 'text/xml; charset=UTF-8');
    assert.equal(r.text, SUCCESS);

    const [p] = pushes(t);
    assert.equal(p.side, 'BUYER');
    assert.equal(p.document_id, null, 'attached to the outgoing document');
    assert.equal(p.incoming_document_id, null);
    assert.equal(p.kind, 'TDD_RECEIPT');
    assert.deepEqual(snapshot(t, id), before, 'the outgoing document, its history or its response attempts changed');
    assert.ok(!events(t, id).includes('TDD_SENT_TO_FTA'));
    assert.equal(docRow(t, id).response_status, 'PENDING');

    const unmatched = (await t.ui('/api/drc/unmatched')).body;
    assert.equal(unmatched.length, 1);
    assert.equal(unmatched[0].kindLabel, 'Buyer TDD receipt (C5)');
    assert.equal(unmatched[0].side, 'BUYER');
    assert.deepEqual((await t.ui(`/api/documents/${id}/attachments`)).body.items, []);
  } finally {
    await finish(t);
  }
});

test('buyer-side C5 receipt is kept with the incoming document of that invoice', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const incomingId = incomingDocument(t, id);
    const before = snapshot(t, id);
    const r = await push(t, BUYER_C5);
    assert.equal(r.text, SUCCESS);

    const [p] = pushes(t);
    assert.equal(p.side, 'BUYER');
    assert.equal(p.incoming_document_id, incomingId);
    assert.equal(p.document_id, null);
    assert.equal(p.match_key, 'BUYER_PARTICIPANT');
    assert.deepEqual(snapshot(t, id), before);

    const incoming = (await t.ui('/api/incoming')).body.find((i) => i.id === incomingId);
    assert.equal(incoming.buyer_messages, 1);
    const items = (await t.ui(`/api/incoming/${incomingId}/attachments`)).body;
    assert.equal(items.length, 1);
    assert.equal(items[0].label, 'Buyer TDD receipt (C5)');
    assert.equal(items[0].kind, 'TDD_RECEIPT');
    assert.match(items[0].view, /^\/api\/drc\/pushes\/\d+\/view$/);
    assert.deepEqual((await t.ui('/api/drc/unmatched')).body, [], 'a push kept with an incoming document is not unmatched');
    assert.equal((await t.ui('/api/incoming/NO-SUCH/attachments')).status, 404);
  } finally {
    await finish(t);
  }
});

test('the buyer participant is recognised from an incoming document alone (no outgoing document)', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const incomingId = incomingDocument(t, null);
    await push(t, BUYER_C5);
    const [p] = pushes(t);
    assert.equal(p.side, 'BUYER');
    assert.equal(p.incoming_document_id, incomingId);
  } finally {
    await finish(t);
  }
});

test('buyer-side FTA MLS (RE) never changes the outgoing document verdict or status', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const incomingId = incomingDocument(t, id);
    const before = snapshot(t, id);
    const r = await push(t, BUYER_MLS_RE);
    assert.equal(r.status, 200);
    assert.equal(r.text, SUCCESS);

    const d = docRow(t, id);
    assert.equal(d.status, 'SUBMITTED');
    assert.equal(d.response_status, 'PENDING');
    assert.equal(JSON.parse(d.authority_response).ftaMls, undefined, 'an FTA verdict was recorded on the outgoing document');
    assert.deepEqual(snapshot(t, id), before);
    assert.ok(!events(t, id).includes('REJECTED'));

    const ui = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(ui.fta, null);
    assert.equal(ui.ftaLock, null);

    const [p] = pushes(t);
    assert.equal(p.side, 'BUYER');
    assert.equal(p.incoming_document_id, incomingId);
    const items = (await t.ui(`/api/incoming/${incomingId}/attachments`)).body;
    assert.equal(items[0].label, 'FTA response to buyer TDD');
  } finally {
    await finish(t);
  }
});

test('buyer-side FTA MLS (RE) after our own verdict leaves the accepted document as it is', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const ftaMls = { responseCode: 'AP', summary: 'accepted', messages: [] };
    t.db.prepare("UPDATE documents SET status = 'ACCEPTED', response_status = 'RECEIVED', authority_response = ? WHERE id = ?")
      .run(JSON.stringify({ ticket: TICKET, ftaMls }), id);
    const before = snapshot(t, id);
    await push(t, BUYER_MLS_RE);
    assert.deepEqual(snapshot(t, id), before);
    assert.equal(docRow(t, id).status, 'ACCEPTED');
    assert.deepEqual(JSON.parse(docRow(t, id).authority_response).ftaMls, ftaMls);
  } finally {
    await finish(t);
  }
});

test('control: the same FTA MLS (RE) for our seller participant does reject the outgoing document', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const r = await push(t, asSeller(BUYER_MLS_RE));
    assert.equal(r.text, SUCCESS);
    const d = docRow(t, id);
    assert.equal(d.status, 'REJECTED');
    assert.equal(JSON.parse(d.authority_response).ftaMls.responseCode, 'RE');
    const [p] = pushes(t);
    assert.equal(p.document_id, id);
    assert.equal(p.side, null);
  } finally {
    await finish(t);
  }
});

test('control: a C5 receipt for our seller participant still attaches as before', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    incomingDocument(t, id);
    await push(t, asSeller(BUYER_C5).replace('00000000000000000000000000000B5A', TICKET));
    const [p] = pushes(t);
    assert.equal(p.document_id, id);
    assert.equal(p.side, null);
    assert.equal(p.incoming_document_id, null);
    assert.equal(docRow(t, id).response_status, 'RECEIVED');
    assert.equal(events(t, id).filter((e) => e === 'TDD_SENT_TO_FTA').length, 1);
  } finally {
    await finish(t);
  }
});

test('seller C5 then buyer C5 for the same invoice: one TDD_SENT_TO_FTA, each kept on its own side', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const incomingId = incomingDocument(t, id);
    await push(t, SELLER_C5);
    const afterSeller = snapshot(t, id);
    await push(t, BUYER_C5);
    assert.deepEqual(snapshot(t, id), afterSeller, 'the buyer receipt changed the outgoing document');
    assert.equal(events(t, id).filter((e) => e === 'TDD_SENT_TO_FTA').length, 1);
    const [seller, buyer] = pushes(t);
    assert.equal(seller.document_id, id);
    assert.equal(buyer.incoming_document_id, incomingId);
    const attachments = (await t.ui(`/api/documents/${id}/attachments`)).body.items;
    assert.deepEqual(attachments.map((a) => a.id), [seller.id], 'the buyer receipt is listed on our document');
  } finally {
    await finish(t);
  }
});

test('a re-sent buyer-side push is a duplicate as before: same reply, nothing attached', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const before = snapshot(t, id);
    await push(t, BUYER_C5);
    const r = await push(t, BUYER_C5);
    assert.equal(r.text, SUCCESS);
    assert.equal(r.duplicate, 'true');
    const [first, copy] = pushes(t);
    assert.equal(copy.duplicate_of, first.id);
    assert.equal(copy.document_id, null);
    assert.deepEqual(snapshot(t, id), before);
  } finally {
    await finish(t);
  }
});

test('push log and summary: buyer-side kinds show "(buyer)" and are not counted as our C5', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    await sentDocument(t);
    await push(t, BUYER_C5);
    let rows = [];
    for (let i = 0; i < 200 && !rows.length; i++) {
      rows = (await t.ui('/api/drc/push-log')).body;
      if (!rows.length) await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(rows.length, 1);
    assert.equal(rows[0].side, 'BUYER');
    assert.equal(rows[0].label, 'Receipt from FTA (C5) (buyer)');
    assert.equal(rows[0].result, 'success');
    const s = (await t.ui('/api/drc/push-log/summary')).body;
    assert.equal(s.lastC5Receipt, null, 'a buyer receipt is reported as our last C5');
    assert.equal(s.c5.last24h.total, 0);
    assert.equal(s.last24h.total, 1, 'the push itself is still counted');
  } finally {
    await finish(t);
  }
});
