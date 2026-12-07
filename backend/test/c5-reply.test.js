// The reply SAP Peppol Exchange gets for a C5 (TDD) receipt push, on the sanitized fixture
// test/fixtures/synthetic-c5-tdd-receipt.xml (invented IDs, no certificate, no signature).
//
// These tests pin the exact reply: HTTP status, Content-Type and body. The reply shape is checked
// against SAP's DCPPUSHSERVICE WSDL in push-contract.test.js (fixture dcppushservice.wsdl).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTestServer } = require('./helpers');
const { readPush } = require('../src/views');

// Test-only credentials (not real).
const PUSH_USER = 'c5-test-user';
const PUSH_PASSWORD = 'c5-test-password-0123456789';
const AUTH = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };

const C5 = fs.readFileSync(path.join(__dirname, 'fixtures', 'synthetic-c5-tdd-receipt.xml'), 'utf8');
const DOC_NUMBER = 'SYN-C5-0001';
const TICKET = '00000000000000000000000000000C5A';
const SOAP11 = 'http://schemas.xmlsoap.org/soap/envelope/';
const SOAP12 = 'http://www.w3.org/2003/05/soap-envelope';

// The current reply for DRC_PUSH_REPLY=response (drcResponseXml in src/app.js).
const reply = (status, code = '', description = '') => `<soap:Envelope xmlns:soap="${SOAP11}"><soap:Body>`
  + '<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + `<ExternalResponse></ExternalResponse><Message><Code>${code}</Code><Description>${description}</Description></Message>`
  + `<Status>${status}</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>`;

const push = async (t, { auth = AUTH, body = C5 } = {}) => {
  const r = await fetch(`${t.base}/api/v1/drc/push`, {
    method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', ...(auth ? { Authorization: auth } : {}) }, body,
  });
  return { status: r.status, contentType: r.headers.get('content-type'), headers: r.headers, text: await r.text() };
};
const pushes = (t) => t.db.prepare('SELECT * FROM drc_pushes ORDER BY id').all();
const doc = (t, id) => t.db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
const tddEvents = (t, id) => t.db.prepare("SELECT event FROM audit_log WHERE document_id = ? AND event = 'TDD_SENT_TO_FTA'").all(id).length;
async function logRows(t, n) {
  for (let i = 0; i < 200; i++) {
    const rows = t.db.prepare('SELECT * FROM drc_push_log ORDER BY id').all();
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 10));
  }
  return t.db.prepare('SELECT * FROM drc_push_log ORDER BY id').all();
}
async function finish(t) {
  await t.svc.drcIdle();
  t.close();
}

// A UAE document that was sent to SAP: SUBMITTED, waiting for the response push.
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

test('the sanitized fixture is a C5 receipt: MAP_AND_SEND_TDD, TDD_RECEIPT, receipt from C5', () => {
  const info = readPush(C5);
  assert.equal(info.action, 'MAP_AND_SEND_TDD');
  assert.equal(info.kind, 'TDD_RECEIPT');
  assert.equal(info.receiptFrom, 'C5');
  assert.equal(info.documentId, DOC_NUMBER);
  // The outer push is SOAP 1.1; the AS4 receipt inside Content is SOAP 1.2.
  assert.ok(C5.includes(`xmlns:soap="${SOAP11}"`));
  assert.ok(info.content.includes(SOAP12));
});

test('C5 success: 200, text/xml; charset=UTF-8, SUCCESS; stored, matched, authority status kept', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const r = await push(t);
    assert.equal(r.status, 200);
    assert.equal(r.contentType, 'text/xml; charset=UTF-8');
    assert.equal(r.text, reply('SUCCESS'));
    // The reply uses the outer envelope's SOAP version (1.1), not the 1.2 of the receipt inside.
    assert.ok(r.text.includes(SOAP11) && !r.text.includes(SOAP12));
    await t.svc.drcIdle();
    const [p] = pushes(t);
    assert.equal(p.kind, 'TDD_RECEIPT');
    assert.equal(p.document_id, id);
    const d = doc(t, id);
    assert.equal(d.status, 'SUBMITTED', 'a C5 receipt never changes the authority status');
    assert.equal(d.response_status, 'RECEIVED');
    assert.equal(tddEvents(t, id), 1);
  } finally {
    await finish(t);
  }
});

test('C5 storage failure: 200 with FAILURE and a fixed description; nothing stored or applied', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    t.db.exec("CREATE TRIGGER fail_store BEFORE INSERT ON drc_pushes BEGIN SELECT RAISE(ABORT, 'SQLITE SECRET detail'); END;");
    const r = await push(t);
    assert.equal(r.status, 200);
    assert.equal(r.contentType, 'text/xml; charset=UTF-8');
    assert.equal(r.text, reply('FAILURE', 'ERROR', 'The push could not be stored; please send it again'));
    assert.ok(!r.text.includes('SECRET'));
    await t.svc.drcIdle();
    assert.equal(pushes(t).length, 0);
    const d = doc(t, id);
    assert.equal(d.status, 'SUBMITTED');
    assert.equal(d.response_status, 'PENDING', 'an unstored receipt does not mark the response received');
    assert.equal(tddEvents(t, id), 0);
    const [row] = await logRows(t, 1);
    assert.equal(row.reply_status, 'FAILURE');
    assert.equal(row.kind, 'TDD_RECEIPT');
  } finally {
    await finish(t);
  }
});

test('C5 duplicate: the same SUCCESS reply, X-DRC-Duplicate, and no second update', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await push(t);
    await t.svc.drcIdle();
    const r = await push(t);
    assert.equal(r.status, 200);
    assert.equal(r.contentType, 'text/xml; charset=UTF-8');
    assert.equal(r.text, reply('SUCCESS'));
    assert.equal(r.headers.get('x-drc-duplicate'), 'true');
    await t.svc.drcIdle();
    const [first, copy] = pushes(t);
    assert.equal(copy.duplicate_of, first.id);
    assert.equal(tddEvents(t, id), 1);
  } finally {
    await finish(t);
  }
});

test('C5 bad authentication: 401 JSON with the Basic challenge; nothing stored; logged as a C5', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const wrong = `Basic ${Buffer.from(`${PUSH_USER}:wrong-password-xyz`).toString('base64')}`;
    const r = await push(t, { auth: wrong });
    assert.equal(r.status, 401);
    assert.equal(r.contentType, 'application/json; charset=utf-8');
    assert.equal(r.text, '{"error":"Unauthorized"}');
    assert.equal(r.headers.get('www-authenticate'), 'Basic realm="drc-push"');
    assert.equal(pushes(t).length, 0);
    assert.equal(doc(t, id).response_status, 'PENDING');
    const [row] = await logRows(t, 1);
    assert.equal(row.http_status, 401);
    assert.equal(row.reason, 'bad credentials');
    assert.equal(row.kind, 'TDD_RECEIPT');
    assert.equal(row.document_id, DOC_NUMBER);
  } finally {
    await finish(t);
  }
});
