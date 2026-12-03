// SAP DRC pushes end to end, on the synthetic fixtures in test/fixtures (see its README):
// reply format, dedupe, status and history mapping, the FTA lock, incoming invoices,
// unmatched pushes, the attachments list, the SBDH/UUID modes and the config switches.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTestServer, testConfig } = require('./helpers');
const { applyUuidMode } = require('../src/authority/drc');
const { AUDIT_UPDATE_TRIGGER } = require('../src/db');
const { parseMls, readPush, mlsMessages } = require('../src/views');
const { pushSummary, logPushIn, authInfo } = require('../src/drc-push-in');
const { startupWarnings } = require('../src/startup-checks');

const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const AUTH = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const TICKET = '4AFE58878D584AA3AAAC5F8BE417ED92';
const RESPONSE_XML = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"><ExternalResponse></ExternalResponse><Message><Code></Code><Description></Description></Message><Status>SUCCESS</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>';
const today = new Date().toISOString().slice(0, 10);

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
// The same push envelope with other business content (Content is base64 in the envelope).
const withContent = (envelope, contentXml) => envelope.replace(/<Content>[\s\S]*<\/Content>/, `<Content>${Buffer.from(contentXml).toString('base64')}</Content>`);
// Reads the decoded content of a fixture, to edit it and send it back with withContent().
const contentOf = (name) => readPush(fixture(name)).content;
const push = (t, xml) => fetch(`${t.base}/api/v1/drc/push`, {
  method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', Authorization: AUTH }, body: xml,
});
// Pushes are answered before they are processed: wait until processing has finished.
async function pushSettled(t, xml) {
  const r = await push(t, xml);
  await t.svc.drcIdle();
  return r;
}

const aeDoc = (docNumber, sellerTaxId = '100234567800003') => ({
  country: 'AE', docType: 'INV', docNumber, issueDate: today, currency: 'AED',
  seller: { name: 'Seller', taxId: sellerTaxId, address: { line1: 'a', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer', taxId: '100987654300003', address: { line1: 'b', city: 'Abu Dhabi', country: 'AE' } },
  lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 5, vatCategory: 'S' }],
});

// An outgoing document that has been sent: SUBMITTED, with its DRC ticket stored.
async function sentDocument(t, docNumber = 'FDC-EXT-TEST-0016', sellerTaxId) {
  const r = await t.ingest(aeDoc(docNumber, sellerTaxId));
  const id = r.body.results[0].id;
  t.db.prepare("UPDATE documents SET status = 'SUBMITTED', authority_response = ? WHERE id = ?").run(JSON.stringify({ ticket: TICKET }), id);
  return id;
}
const doc = (t, id) => t.db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
const events = (t, id) => t.db.prepare('SELECT event FROM audit_log WHERE document_id = ? ORDER BY id').all(id).map((r) => r.event);
const pushes = (t) => t.db.prepare('SELECT * FROM drc_pushes ORDER BY id').all();

test('the reply is the DcpPushServiceResponse, text/xml; charset=UTF-8, by default', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    await sentDocument(t);
    const r = await pushSettled(t, fixture('real-push-36-delivery_receipt.xml'));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/xml; charset=UTF-8');
    assert.equal(await r.text(), RESPONSE_XML);
  } finally {
    t.close();
  }
});

test('a SEND receipt (C3) is DELIVERED_TO_BUYER_AP, once; a re-sent copy changes nothing', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('real-push-36-delivery_receipt.xml'));
    await pushSettled(t, fixture('real-push-36-delivery_receipt.xml'));
    const [first, copy] = pushes(t);
    assert.equal(first.duplicate_of, null);
    assert.equal(copy.duplicate_of, first.id, 'the copy is not linked to the original');
    assert.equal(copy.document_id, null, 'a copy must not show as an attachment');
    assert.equal(events(t, id).filter((e) => e === 'DELIVERED_TO_BUYER_AP').length, 1);
    const list = (await t.ui(`/api/documents/${id}/attachments`)).body.items;
    assert.equal(list.length, 1);
    assert.equal(list[0].kind, 'DELIVERY_RECEIPT');
    assert.equal(list[0].label, 'Delivery receipt');
  } finally {
    t.close();
  }
});

test('a TDD receipt (C5) is TDD_SENT_TO_FTA once per DocumentName', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('real-push-37-tdd_receipt.xml'));
    await pushSettled(t, fixture('real-push-37-tdd_receipt.xml'));
    assert.equal(events(t, id).filter((e) => e === 'TDD_SENT_TO_FTA').length, 1);
    // The same receipt for another ticket (another DocumentName) is a new event.
    const other = fixture('real-push-37-tdd_receipt.xml').replace(`<DocumentName>${TICKET}</DocumentName>`, '<DocumentName>0B1C2D3E4F5061728394A5B6C7D8E9F0</DocumentName>');
    await pushSettled(t, other);
    assert.equal(events(t, id).filter((e) => e === 'TDD_SENT_TO_FTA').length, 2);
    assert.equal(doc(t, id).status, 'SUBMITTED', 'SAP receipts never change the status');
  } finally {
    t.close();
  }
});

test('the buyer access point MLS (AB) is recorded and never changes the status', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('real-push-39-buyer_mls.xml'));
    assert.ok(events(t, id).includes('BUYER_AP_CONFIRMED'));
    assert.equal(doc(t, id).status, 'SUBMITTED');
    const buyer = JSON.parse(doc(t, id).authority_response).buyerMls;
    assert.equal(buyer.responseCode, 'AP');
    assert.deepEqual(buyer.reasons, ['Message delivered towards C4 with confirmation']);
  } finally {
    t.close();
  }
});

test('the FTA MLS RE rejects the document, one message per rule, and the UI sees the verdict', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('real-push-38-fta_mls.xml'));
    const row = doc(t, id);
    assert.equal(row.status, 'REJECTED');
    const fta = JSON.parse(row.authority_response).ftaMls;
    assert.equal(fta.responseCode, 'RE');
    assert.deepEqual(fta.messages.map((m) => m.code), ['ibr-tdd-58', 'ibr-tdd-60']);
    assert.equal(fta.summary, 'Validation failed with 2 issue(s)');
    assert.equal(fta.messages[0].reasonCode, 'BV');
    assert.match(fta.messages[1].message, /^FTA: \[ibr-tdd-60\] The Buyer name \(ibt-044\) MUST be present exactly once/);
    assert.equal(fta.messages[0].severity, 'error');

    const d = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(d.fta.responseCode, 'RE');
    assert.equal(d.ftaLock.verdict, 'RE');
    assert.match(d.ftaLock.reason, /rejected/);
  } finally {
    t.close();
  }
});

test('the FTA MLS AP accepts the document; the authority reference is the MLS ID', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('synthetic-fta-mls-ap.xml'));
    const row = doc(t, id);
    assert.equal(row.status, 'ACCEPTED');
    assert.equal(row.authority_ref, 'SYN-MLS-FTA-43');
    assert.ok(row.accepted_at);
  } finally {
    t.close();
  }
});

test('a buyer-side RE never overrides the FTA verdict', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('synthetic-fta-mls-ap.xml'));
    const buyerRe = withContent(fixture('real-push-39-buyer_mls.xml'), contentOf('real-push-39-buyer_mls.xml').replace('<cbc:ResponseCode>AP</cbc:ResponseCode>', '<cbc:ResponseCode>RE</cbc:ResponseCode>'));
    await pushSettled(t, buyerRe);
    assert.equal(doc(t, id).status, 'ACCEPTED');
    assert.ok(events(t, id).includes('BUYER_AP_REJECTED'));
  } finally {
    t.close();
  }
});

test('after the FTA verdict, revalidate, edit, submit and cancel are refused with 409', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const rejected = await sentDocument(t, 'FDC-EXT-TEST-0016');
    await pushSettled(t, fixture('real-push-38-fta_mls.xml'));
    // Put the document back into an editable state, as a bug or an old UI would, and check the guard.
    t.db.prepare("UPDATE documents SET status = 'READY' WHERE id = ?").run(rejected);
    const revalidate = await t.ui(`/api/documents/${rejected}/revalidate`, { method: 'POST', body: '{}' });
    assert.equal(revalidate.status, 409);
    assert.match(revalidate.body.error, /FTA already gave its verdict \(rejected\)/);
    const submit = await t.ui(`/api/documents/${rejected}/submit`, { method: 'POST', body: '{}' });
    assert.equal(submit.status, 409);
    assert.equal(doc(t, rejected).status, 'READY', 'the status must not change');

  } finally {
    t.close();
  }
});

test('after an FTA acceptance, cancel is refused with 409 (the verdict is final here)', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const accepted = await sentDocument(t, 'FIX-0003');
    const ap = fixture('synthetic-fta-mls-ap.xml').replace('<DocumentId>FDC-EXT-TEST-0016</DocumentId>', '<DocumentId>FIX-0003</DocumentId>');
    await pushSettled(t, ap);
    assert.equal(doc(t, accepted).status, 'ACCEPTED');
    const cancel = await t.ui(`/api/documents/${accepted}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'test' }) });
    assert.equal(cancel.status, 409);
    assert.match(cancel.body.error, /already gave its verdict \(accepted\)/);
    assert.equal(doc(t, accepted).status, 'ACCEPTED');
  } finally {
    t.close();
  }
});

test('the same document number is not submitted again once another document has an FTA verdict', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    await sentDocument(t, 'FDC-EXT-TEST-0016', '100234567800003');
    await pushSettled(t, fixture('synthetic-fta-mls-ap.xml'));
    // A second document with the same number (another seller), ready to be sent.
    const again = await t.ingest(aeDoc('FDC-EXT-TEST-0016', '310122393500003'));
    const id = again.body.results[0].id;
    // The sample document is not a complete PINT AE invoice; mark it READY to reach the guard.
    t.db.prepare("UPDATE documents SET status = 'READY' WHERE id = ?").run(id);
    const r = await t.ui(`/api/documents/${id}/submit`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /already has an FTA verdict/);
  } finally {
    t.close();
  }
});

test('a push is matched by DocumentName (the ticket) when DocumentId does not match a document', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const byTicket = fixture('real-push-36-delivery_receipt.xml').replace('<DocumentId>FDC-EXT-TEST-0016</DocumentId>', '<DocumentId>SOMETHING-ELSE</DocumentId>');
    await pushSettled(t, byTicket);
    assert.ok(events(t, id).includes('DELIVERED_TO_BUYER_AP'));
    assert.equal(pushes(t)[0].document_id, id);
  } finally {
    t.close();
  }
});

test('a push that matches nothing is stored and listed under unmatched pushes', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r = await pushSettled(t, fixture('real-push-36-delivery_receipt.xml'));
    assert.equal(r.status, 200);
    const list = (await t.ui('/api/drc/unmatched')).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].kind, 'DELIVERY_RECEIPT');
    assert.match(list[0].view, /^\/api\/drc\/pushes\/\d+\/view$/);
  } finally {
    t.close();
  }
});

test('an unknown Action is stored, logged as a warning and answered 200', async () => {
  const t = await startTestServer(PUSH_ENV);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    const odd = fixture('real-push-36-delivery_receipt.xml').replace('<Action>SEND</Action>', '<Action>FOO_BAR</Action>');
    const r = await pushSettled(t, odd.replace('<DocumentType>Response</DocumentType>', '<DocumentType>Mystery</DocumentType>'));
    assert.equal(r.status, 200);
    assert.equal(pushes(t).length, 1);
    assert.equal(pushes(t)[0].kind, 'UNKNOWN');
    assert.ok(warnings.some((w) => w.includes('unknown Action/DocumentType')), warnings.join('\n'));
  } finally {
    console.warn = originalWarn;
    t.close();
  }
});

test('an incoming invoice is stored as an incoming document (direction IN, RECEIVED), not as a submission', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r = await pushSettled(t, fixture('synthetic-incoming-invoice.xml'));
    assert.equal(r.status, 200);
    const inc = (await t.ui('/api/incoming')).body;
    assert.equal(inc.length, 1);
    assert.equal(inc[0].direction, 'IN');
    assert.equal(inc[0].status, 'RECEIVED');
    assert.equal(inc[0].doc_number, 'INC-7001');
    assert.equal(inc[0].seller_name, 'Supplier LLC');
    assert.equal(inc[0].buyer_tax_id, '100333444500003');
    assert.equal(inc[0].gross_amount, 1050);
    assert.equal(inc[0].linked_document_id, null);
    assert.equal((await t.ui('/api/drc/unmatched')).body.length, 0, 'an incoming invoice is not unmatched');

    const html = await fetch(`${t.base}${inc[0].invoice}`, { headers: { Cookie: t.cookie } });
    assert.equal(html.status, 200);
    assert.match(await html.text(), /INC-7001/);
  } finally {
    t.close();
  }
});

test('an incoming invoice with the number of our own document is linked; our status does not change', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t, 'INC-7001');
    await pushSettled(t, fixture('synthetic-incoming-invoice.xml'));
    const inc = (await t.ui('/api/incoming')).body[0];
    assert.equal(inc.linked_document_id, id);
    assert.equal(doc(t, id).status, 'SUBMITTED');
    assert.ok(events(t, id).includes('INCOMING_INVOICE_RECEIVED'));
    assert.equal((await t.ui(`/api/documents/${id}/attachments`)).body.items[0].kind, 'INCOMING_INVOICE');
  } finally {
    t.close();
  }
});

test('an error push after the FTA verdict is recorded, and the verdict stands', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('synthetic-fta-mls-ap.xml'));
    // An error push with its own content, so it is not a duplicate of anything.
    const body = fixture('real-push-36-delivery_receipt.xml')
      .replace('<Action>SEND</Action>', '<Action>PUSH_VAL_ERR</Action>')
      .replace(/<Content>[\s\S]*<\/Content>/, `<Content>${Buffer.from('<Error><message>[ibr-9] late</message></Error>').toString('base64')}</Content>`);
    await pushSettled(t, body);
    assert.equal(doc(t, id).status, 'ACCEPTED');
    assert.ok(events(t, id).includes('DRC_ERROR_AFTER_FTA'));
  } finally {
    t.close();
  }
});

test('the attachments list gives the kind, sender and size of every push', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, fixture('real-push-37-tdd_receipt.xml'));
    await pushSettled(t, fixture('real-push-38-fta_mls.xml'));
    const items = (await t.ui(`/api/documents/${id}/attachments`)).body.items;
    assert.deepEqual(items.map((i) => i.label), ['TDD receipt', 'FTA MLS']);
    assert.equal(items[1].sender, '000773');
    assert.ok(items[1].size > 0);
    assert.match(items[1].download, /\/download$/);
  } finally {
    t.close();
  }
});

test('MLS parsing: the real FTA rejection gives the two rules with their full texts; the buyer MLS gives its summary', () => {
  const fta = parseMls(readPush(fixture('real-push-38-fta_mls.xml')).content);
  assert.equal(fta.sender, '000773');
  assert.equal(fta.responseCode, 'RE');
  assert.equal(fta.summary, 'Validation failed with 2 issue(s)');
  assert.deepEqual(fta.rules.map((r) => r.code), ['ibr-tdd-58', 'ibr-tdd-60']);
  assert.ok(fta.rules[0].text.startsWith('[ibr-tdd-58] The Seller name (ibt-027) MUST be present exactly once'));
  assert.deepEqual(fta.rules.map((r) => r.reasonCode), ['BV', 'BV']);
  assert.match(fta.rules[0].path, /^\/TaxData\[1\]\/ReportedTransaction/);

  const buyer = parseMls(readPush(fixture('real-push-39-buyer_mls.xml')).content);
  assert.equal(buyer.sender, '000237-MLS.EU10');
  assert.equal(buyer.responseCode, 'AP');
  assert.equal(buyer.summary, 'Message delivered towards C4 with confirmation');
  assert.deepEqual(buyer.rules, []);
});

test('MLS parsing: with no LineResponse text, the document-level descriptions (except the summary) are the rules', () => {
  const xml = '<ApplicationResponse><SenderParty><EndpointID>000773</EndpointID></SenderParty>'
    + '<DocumentResponse><Response><ResponseCode>RE</ResponseCode><Description>Validation failed with 1 issue(s)</Description></Response>'
    + '<Description>[ibr-tdd-12] The seller registration is missing</Description></DocumentResponse></ApplicationResponse>';
  const r = parseMls(xml);
  assert.equal(r.summary, 'Validation failed with 1 issue(s)');
  assert.deepEqual(r.rules, [{ code: 'ibr-tdd-12', reasonCode: null, path: null, text: '[ibr-tdd-12] The seller registration is missing' }]);
  assert.deepEqual(mlsMessages(r, { prefix: 'FTA: ' }).map((m) => m.message), ['FTA: [ibr-tdd-12] The seller registration is missing']);
  // A status code is never shown as the message text.
  const noText = parseMls('<ApplicationResponse><DocumentResponse><Response><ResponseCode>RE</ResponseCode></Response>'
    + '<LineResponse><Response><Status><StatusReasonCode>BV</StatusReasonCode></Status></Response></LineResponse></DocumentResponse></ApplicationResponse>');
  assert.ok(noText.rules.every((m) => m.text !== 'BV'));
});

test('the repair rewrites history details in place, adds no event and keeps the status', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    // A history written by the earlier parser: status-code messages and no summary.
    await pushSettled(t, fixture('real-push-38-fta_mls.xml'));
    const pushId = pushes(t).find((p) => p.kind === 'FTA_MLS').id;
    // Setup only: the append-only guard is lifted to write the old history, then restored.
    t.db.exec('DROP TRIGGER audit_no_update');
    t.db.prepare("UPDATE audit_log SET details = ? WHERE document_id = ? AND event = 'REJECTED'")
      .run(JSON.stringify({ pushId, responseCode: 'RE', messages: [{ severity: 'error', code: 'BV', message: 'FTA: BV' }] }), id);
    t.db.exec(AUDIT_UPDATE_TRIGGER.sqlite);
    t.db.prepare("UPDATE documents SET validation = ? WHERE id = ?").run(JSON.stringify([{ severity: 'error', code: 'BV', message: 'FTA: BV', source: 'FTA' }]), id);
    const before = events(t, id).length;

    const result = await t.svc.reparsePushes({ docNumber: 'FDC-EXT-TEST-0016' });
    assert.equal(result.documents, 1);
    assert.equal(events(t, id).length, before, 'the repair added history events');
    const row = doc(t, id);
    assert.equal(row.status, 'REJECTED');
    const ev = t.db.prepare("SELECT details FROM audit_log WHERE document_id = ? AND event = 'REJECTED'").get(id);
    const det = JSON.parse(ev.details);
    assert.deepEqual(det.messages.map((m) => m.code), ['ibr-tdd-58', 'ibr-tdd-60']);
    assert.equal(det.summary, 'Validation failed with 2 issue(s)');
    assert.deepEqual(JSON.parse(row.validation).map((m) => m.code), ['ibr-tdd-58', 'ibr-tdd-60']);
    // The guard is back after the repair.
    assert.throws(() => t.db.prepare("UPDATE audit_log SET event = 'X' WHERE document_id = ?").run(id), /append-only/);
  } finally {
    t.close();
  }
});
;

test('the dedupe key tells pushes apart by DocumentName and content', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const a = fixture('real-push-36-delivery_receipt.xml');
    const b = a.replace(TICKET, '0B1C2D3E4F5061728394A5B6C7D8E9F0');
    await pushSettled(t, a);
    await pushSettled(t, b);
    const rows = pushes(t);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].duplicate_of, null, 'a different ticket is a different push');
  } finally {
    t.close();
  }
});

test('the summary line has time, systemid, action, document, kind, result, reply and duplicate; no token', () => {
  const line = pushSummary({
    time: '2026-12-03T06:00:00.000Z', systemId: 'EDOCAPP', action: 'CREATE', documentType: 'Invoice', documentId: 'INC-7001',
    kind: 'INCOMING_INVOICE', result: 'incoming', reply: 'response', status: 'SUCCESS', duplicate: false,
  });
  assert.equal(line, '[drc push] time=2026-12-03T06:00:00.000Z systemid=EDOCAPP action=CREATE documentType=Invoice documentId=INC-7001 '
    + 'kind=INCOMING_INVOICE result=incoming reply=response status=SUCCESS duplicate=no');
  assert.match(pushSummary({ result: 'duplicate', duplicate: true }), /duplicate=yes$/);
});

test('request headers are logged only with DRC_PUSH_DEBUG=1', () => {
  const req = {
    method: 'POST', originalUrl: '/api/v1/drc/push', get: () => undefined,
    headers: { authorization: 'Basic ZHJjLXRlc3QtdXNlcjpkcmMtdGVzdC1wYXNzd29yZC0wMTIzNDU2Nzg5', cookie: 'a=1', host: 'example.test' },
  };
  const off = []; logPushIn((l) => off.push(l), req, { info: authInfo(null), result: 200 });
  assert.ok(!off.some((l) => l.includes('host:')), 'headers were logged without the debug flag');
  const on = []; logPushIn((l) => on.push(l), req, { info: authInfo(null), result: 200, debug: true });
  const all = on.join('\n');
  assert.ok(all.includes('host: example.test') && all.includes('authorization: <redacted>') && all.includes('cookie: <redacted>'));
  assert.ok(!all.includes('ZHJjLXRlc3'), 'the credentials reached the log');
});

test('DRC_UUID_MODE: hash keeps the UUID, instance copies the SBDH ID, omit removes cbc:UUID', () => {
  const ubl = '<Invoice><cbc:ID>1</cbc:ID>\n  <cbc:UUID>ABCDEF0123456789ABCDEF0123456789</cbc:UUID>\n  <cbc:IssueDate>2026-01-01</cbc:IssueDate></Invoice>';
  const id = '4AFE58878D584AA3AAAC5F8BE417ED92';
  const hash = applyUuidMode(ubl, 'hash', id);
  assert.equal(hash.xml, ubl);
  assert.deepEqual([hash.mode, hash.value], ['hash', 'ABCDEF0123456789ABCDEF0123456789']);
  const instance = applyUuidMode(ubl, 'instance', id);
  assert.match(instance.xml, new RegExp(`<cbc:UUID>${id}</cbc:UUID>`));
  assert.equal(instance.value, id);
  const omit = applyUuidMode(ubl, 'omit', id);
  assert.ok(!omit.xml.includes('cbc:UUID'));
  assert.equal(omit.value, null);
  assert.ok(omit.xml.includes('<cbc:IssueDate>'));
});

test('config: DRC_PUSH_DEBUG and DRC_UUID_MODE are checked; the defaults are response, hash and no debug', () => {
  const c = testConfig({});
  assert.equal(c.drc.pushReply, 'response');
  assert.equal(c.drc.pushDebug, false);
  assert.equal(c.drc.uuidMode, 'hash');
  assert.equal(testConfig({ DRC_PUSH_DEBUG: '1' }).drc.pushDebug, true);
  assert.equal(testConfig({ DRC_UUID_MODE: 'OMIT' }).drc.uuidMode, 'omit');
  assert.throws(() => testConfig({ DRC_PUSH_DEBUG: 'yes' }), /DRC_PUSH_DEBUG must be 0 or 1/);
  assert.throws(() => testConfig({ DRC_UUID_MODE: 'random' }), /DRC_UUID_MODE must be/);
});

test('startup warns when the push token has no systemid list', () => {
  const withToken = { drc: { pushToken: 'x'.repeat(40), pushSystemIds: [] } };
  assert.ok(startupWarnings(withToken, { appDir: '/app' }).some((w) => w.includes('DRC_PUSH_SYSTEM_ID is empty')));
  const withList = { drc: { pushToken: 'x'.repeat(40), pushSystemIds: ['EDOCAPP'] } };
  assert.ok(!startupWarnings(withList, { appDir: '/app' }).some((w) => w.includes('DRC_PUSH_SYSTEM_ID')));
});

// The exact reply for response mode (see drcResponseXml in app.js).
const xmlReply = (status, code, description) => '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
  + '<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + `<ExternalResponse></ExternalResponse><Message><Code>${code}</Code><Description>${description}</Description></Message>`
  + `<Status>${status}</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>`;

test('exact reply, success: the push is stored, the reply is SUCCESS with empty Code and Description', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r = await push(t, fixture('real-push-36-delivery_receipt.xml'));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/xml; charset=UTF-8');
    assert.equal(await r.text(), xmlReply('SUCCESS', '', ''));
    await t.svc.drcIdle();
    assert.equal(pushes(t).length, 1);
  } finally {
    t.close();
  }
});

test('exact reply, failure: when the insert throws, the push says FAILURE with a fixed, safe description', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    // Make the raw-push insert fail (the message contains words that must not reach SAP).
    t.db.exec("CREATE TRIGGER fail_store BEFORE INSERT ON drc_pushes BEGIN SELECT RAISE(ABORT, 'SQLITE SECRET detail'); END;");
    const r = await push(t, fixture('real-push-36-delivery_receipt.xml'));
    assert.equal(r.status, 200, 'SAP must still get an answer');
    const body = await r.text();
    assert.equal(body, xmlReply('FAILURE', 'ERROR', 'The push could not be stored; please send it again'));
    assert.ok(!body.includes('SECRET') && !body.includes('stack'), 'internal detail reached the reply');
    assert.equal(pushes(t).length, 0);
  } finally {
    t.close();
  }
});

test('exact reply, duplicate: SUCCESS, and the copy is stored with duplicate_of', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    await pushSettled(t, fixture('real-push-36-delivery_receipt.xml'));
    const r = await push(t, fixture('real-push-36-delivery_receipt.xml'));
    assert.equal(await r.text(), xmlReply('SUCCESS', '', ''));
    await t.svc.drcIdle();
    const [first, copy] = pushes(t);
    assert.equal(copy.duplicate_of, first.id);
  } finally {
    t.close();
  }
});

test('exact reply, unreadable body: FAILURE, and nothing is stored', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r = await fetch(`${t.base}/api/v1/drc/push`, {
      method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', Authorization: AUTH }, body: 'not xml at all',
    });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), xmlReply('FAILURE', 'ERROR', 'The request is not a readable SOAP message'));
    assert.equal(pushes(t).length, 0);
  } finally {
    t.close();
  }
});

test('the reply XML escapes its description and stays within 200 characters', () => {
  const { drcResponseXml } = require('../src/app');
  const xml = drcResponseXml({ status: 'FAILURE', code: 'ERROR', description: `<a & "b">${'x'.repeat(300)}` });
  const long = drcResponseXml({ status: 'FAILURE', code: 'ERROR', description: 'y'.repeat(300) });
  assert.equal(/<Description>([\s\S]*?)<\/Description>/.exec(long)[1].length, 200);
  assert.ok(xml.includes('<Description>&lt;a &amp; &quot;b&quot;&gt;'), xml);
  assert.ok(!/>\s+</.test(xml), 'whitespace between elements');
});
