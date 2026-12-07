// The outbound SBDH envelope, the inbound correlation order / dedupe reply, and
// the separate response-delivery status with its admin retry. Test-only values;
// no real participant IDs, credentials or customer data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTestServer, testConfig } = require('./helpers');
const { openDb, bootstrap, hashSecret } = require('../src/db');
const { createService } = require('../src/service');
const { createDrcConnector, toSbdh, DrcValidationError } = require('../src/authority/drc');
const C = require('../src/countries/ae-config');

const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const AUTH = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const TICKET = '4AFE58878D584AA3AAAC5F8BE417ED92';
const TODAY = new Date().toISOString().slice(0, 10);

const aeDoc = (docNumber, sellerTaxId = '100234567800003') => ({
  country: 'AE', docType: 'INV', docNumber, issueDate: TODAY, currency: 'AED',
  customizationId: C.CUSTOMIZATION_ID, profileId: C.PROFILE_ID,
  seller: { name: 'Seller', taxId: sellerTaxId, address: { line1: 'a', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer', taxId: '100987654300003', address: { line1: 'b', city: 'Abu Dhabi', country: 'AE' } },
  lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 5, vatCategory: 'S' }],
});

const base64 = (s) => Buffer.from(s).toString('base64');
// A DcpPushService call (not a SOAP envelope, so a duplicate is answered JSON).
const dcp = ({ action = 'SEND', documentType = 'Response', documentId = 'NONE', documentName = null, content = '', extra = '' } = {}) =>
  '<n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + `<Action>${action}</Action><DocumentType>${documentType}</DocumentType>`
  + (documentId ? `<DocumentId>${documentId}</DocumentId>` : '')
  + (documentName ? `<DocumentName>${documentName}</DocumentName>` : '')
  + `<Content>${base64(content)}</Content>${extra}</n0:DcpPushService>`;

async function post(t, body) {
  return fetch(`${t.base}/api/v1/drc/push`, {
    method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', Authorization: AUTH }, body,
  });
}
async function pushSettled(t, body) {
  const r = await post(t, body);
  await t.svc.drcIdle();
  return r;
}
async function sentDocument(t, { docNumber = 'RESP-1', authorityResponse = { ticket: TICKET } } = {}) {
  // No background submission: the test sets the state it wants to exercise.
  t.db.prepare("UPDATE source_systems SET auto_submit = 0 WHERE id = 'SAP-S4-PROD'").run();
  const r = await t.ingest(aeDoc(docNumber));
  const id = r.body.results[0].id;
  t.db.prepare("UPDATE documents SET status = 'SUBMITTED', authority_response = ? WHERE id = ?")
    .run(JSON.stringify(authorityResponse), id);
  return id;
}
const row = (t, id) => t.db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
const lastPush = (t) => t.db.prepare('SELECT * FROM drc_pushes ORDER BY id DESC LIMIT 1').get();

// A tiny DRC transport for the connector tests.
function fakeTransport(handler) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    if (url.endsWith('/oauth/token')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ access_token: 'T', expires_in: 3600 }) };
    }
    calls.push({ url, method: opts.method, headers: opts.headers || {}, body: opts.body });
    const out = handler(opts) || { status: 200, text: '' };
    return { ok: out.status < 400, status: out.status, headers: new Headers(), text: async () => out.text };
  };
  fn.calls = calls;
  return fn;
}

const UBL = '<Invoice><cbc:CustomizationID>urn:peppol:pint:ae</cbc:CustomizationID>'
  + '<cac:AccountingSupplierParty><cbc:EndpointID schemeID="0235">1000619393</cbc:EndpointID></cac:AccountingSupplierParty>'
  + '<cac:AccountingCustomerParty><cbc:EndpointID schemeID="0235">1000000001</cbc:EndpointID></cac:AccountingCustomerParty>'
  + '<cbc:UUID>ABCDEF0123456789ABCDEF0123456789</cbc:UUID></Invoice>';

test('config: DRC_ENVELOPE, DRC_PUSH_MAX_BODY and PEPPOL participant IDs are validated', () => {
  const c = testConfig({});
  assert.equal(c.drc.envelope, 'auto');
  assert.equal(c.drc.pushMaxBody, '5mb');
  assert.equal(c.peppol.senderId, null);
  assert.equal(testConfig({ DRC_ENVELOPE: 'SBDH' }).drc.envelope, 'sbdh');
  assert.equal(testConfig({ DRC_PUSH_MAX_BODY: '512kb' }).drc.pushMaxBody, '512kb');
  assert.equal(testConfig({ PEPPOL_SENDER_ID: '0235:1000619393' }).peppol.senderId, '0235:1000619393');
  assert.throws(() => testConfig({ DRC_ENVELOPE: 'sometimes' }), /DRC_ENVELOPE must be "auto", "sbdh" or "none"/);
  assert.throws(() => testConfig({ DRC_PUSH_MAX_BODY: 'big' }), /DRC_PUSH_MAX_BODY/);
  assert.throws(() => testConfig({ PEPPOL_SENDER_ID: '1000619393' }), /PEPPOL_SENDER_ID must be a Peppol participant ID/);
  assert.throws(() => testConfig({ PEPPOL_RECEIVER_ID: '0242:' }), /PEPPOL_RECEIVER_ID must be a Peppol participant ID/);
});

test('.env.example lists the new settings with empty placeholders', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', '..', '.env.example'), 'utf8');
  for (const name of ['PEPPOL_SENDER_ID', 'PEPPOL_RECEIVER_ID', 'DRC_ENVELOPE', 'DRC_PUSH_MAX_BODY', 'DRC_PUSH_USER', 'DRC_PUSH_PASSWORD']) {
    assert.match(text, new RegExp(`^${name}=\\s*$`, 'm'), `${name} is missing or has a value`);
  }
  assert.ok(!/PEPPOL_SENDER_ID=0235/.test(text), 'a real-looking participant ID is in .env.example');
});

test('toSbdh: the configured sender/receiver are used; a mismatch is a validation error', () => {
  const opts = { instanceId: 'INSTANCE-1', createdAt: '2026-01-01T00:00:00Z', senderId: '0235:1000619393', receiverId: '0235:1000000001' };
  const xml = toSbdh(UBL, opts);
  assert.match(xml, /<sh:Identifier Authority="iso6523-actorid-upis">0235:1000619393<\/sh:Identifier>/);
  assert.match(xml, /<sh:Identifier Authority="iso6523-actorid-upis">0235:1000000001<\/sh:Identifier>/);
  assert.match(xml, /<sh:InstanceIdentifier>INSTANCE-1<\/sh:InstanceIdentifier>/);
  assert.throws(() => toSbdh(UBL, { ...opts, senderId: '0235:9999999999' }), DrcValidationError);
  assert.throws(() => toSbdh('<Invoice></Invoice>', { ...opts, senderId: null, receiverId: null }), DrcValidationError);
});

test('connector: DRC_ENVELOPE=sbdh wraps a REST submit in an SBDH with the configured IDs', async () => {
  const transport = fakeTransport(() => ({ status: 200, text: JSON.stringify({ id: 'DRC-1' }) }));
  const connector = createDrcConnector({
    baseUrl: 'https://drc.example.com', tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'c', clientSecret: 's',
    submitPath: '/api/edocuments', statusPath: '/api/edocuments/{id}', protocol: 'rest', sendAs: 'payload', auth: 'secret',
    envelope: 'sbdh', peppolSenderId: '0235:1000619393', peppolReceiverId: '0235:1000000001',
  }, { fetchImpl: transport });
  const out = await connector.submit({ country: 'AE', payload: UBL, format: 'xml', reference: 'r', doc: { docNumber: '1' } });
  const sent = transport.calls[0];
  assert.equal(sent.headers['Content-Type'], 'application/xml');
  assert.match(sent.body, /StandardBusinessDocument/);
  assert.match(sent.body, /0235:1000619393/);
  assert.match(out.ticket, /^[0-9A-F]{32}$/);
});

test('connector: DRC_ENVELOPE=none in SOAP mode sends no SBDH, only the SOAP envelope', async () => {
  const transport = fakeTransport(() => ({ status: 200, text: '' }));
  const connector = createDrcConnector({
    baseUrl: 'https://drc.example.com', tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'c', clientSecret: 's',
    submitPath: '/cxf/PeppolSendDocumentTest', statusPath: null, protocol: 'soap', sendAs: 'payload', auth: 'secret',
    envelope: 'none', uuidMode: 'hash',
  }, { fetchImpl: transport });
  await connector.submit({ country: 'AE', payload: UBL, format: 'xml', reference: 'r', doc: { docNumber: '1' } });
  assert.match(transport.calls[0].body, /soapenv:Envelope/);
  assert.ok(!transport.calls[0].body.includes('StandardBusinessDocument'));
});

test('a participant-ID mismatch parks the document as VALIDATION_FAILED, without retrying', async () => {
  const config = testConfig();
  const db = openDb(':memory:');
  await bootstrap(db, config, { log: () => {} });
  const calls = { submit: 0 };
  const connector = {
    name: 'fake DRC', supportsPolling: false,
    async submit() { calls.submit++; throw new DrcValidationError('PEPPOL_SENDER_ID does not match the document', { field: 'PEPPOL_SENDER_ID' }); },
    async status() { return { state: 'PENDING', messages: [], raw: {} }; },
    async cancel() {},
  };
  const svc = createService(db, { authority: { connectorFor: () => connector, connectorName: () => connector.name }, retryBaseMs: 0 });
  const r = await svc.ingest(aeDoc('MISMATCH-1'), { sourceSystem: 'SAP-S4-PROD', channel: 'API', actor: 'test' });
  await svc.tick();
  await svc.tick();
  const d = await db.prepare('SELECT * FROM documents WHERE id = ?').get(r.results[0].id);
  assert.equal(d.status, 'VALIDATION_FAILED');
  assert.equal(calls.submit, 1, 'a VALIDATION_FAILED document was submitted again');
  assert.match(JSON.parse(d.validation)[0].message, /PEPPOL_SENDER_ID/);
  db.close();
});

test('inbound correlation: the invoice UUID is tried before the other keys and the key is stored', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    t.db.prepare('UPDATE documents SET payload = ? WHERE id = ?').run('<Invoice><cbc:UUID>ABCDEF0123456789</cbc:UUID></Invoice>', id);
    await pushSettled(t, dcp({ documentId: 'NO-SUCH-DOC', documentName: 'NO-SUCH-INSTANCE', content: '<Invoice><cbc:UUID>ABCDEF0123456789</cbc:UUID></Invoice>' }));
    const p = lastPush(t);
    assert.equal(p.document_id, id);
    assert.equal(p.match_key, 'INVOICE_UUID');
  } finally {
    t.close();
  }
});

test('inbound correlation: the SBDH instance ID (DocumentName) is tried next', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    await pushSettled(t, dcp({ documentId: 'NO-SUCH-DOC', documentName: TICKET, content: '<DeliveryReport/>' }));
    const p = lastPush(t);
    assert.equal(p.document_id, id);
    assert.equal(p.match_key, 'INSTANCE_ID');
  } finally {
    t.close();
  }
});

test('inbound correlation: the submitted SAP document ID (authority_ref) is used when the instance does not match', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t, { docNumber: 'REF-1', authorityResponse: { ticket: 'OTHER' } });
    t.db.prepare("UPDATE documents SET authority_ref = 'SAP-DOC-9' WHERE id = ?").run(id);
    await pushSettled(t, dcp({ documentId: 'SAP-DOC-9', content: '<DeliveryReport/>' }));
    const p = lastPush(t);
    assert.equal(p.document_id, id);
    assert.equal(p.match_key, 'AUTHORITY_REF');
  } finally {
    t.close();
  }
});

test('inbound correlation: invoice number + supplier TIN picks the right document when numbers repeat', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const first = await sentDocument(t, { docNumber: 'SAME-1', authorityResponse: { ticket: 'T1' } });
    // Same invoice number, different seller: ingest keeps them as two documents.
    const r = await t.ingest(aeDoc('SAME-1', '100999999900003'));
    const second = r.body.results[0].id;
    t.db.prepare("UPDATE documents SET status = 'SUBMITTED', authority_response = ? WHERE id = ?")
      .run(JSON.stringify({ ticket: 'T2' }), second);
    await pushSettled(t, dcp({
      documentId: 'SAME-1', content: '<DeliveryReport/>',
      extra: '<OrganizationId>0235:100999999900003</OrganizationId>',
    }));
    const p = lastPush(t);
    assert.equal(p.document_id, second);
    assert.equal(p.match_key, 'DOC_NUMBER_TIN');
    assert.notEqual(p.document_id, first);
  } finally {
    t.close();
  }
});

test('DRC_PUSH_MAX_BODY rejects a larger push with 400 and stores nothing', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_MAX_BODY: '1kb' });
  try {
    const r = await post(t, dcp({ documentId: 'BIG-1', content: '<x>' + 'y'.repeat(2000) + '</x>' }));
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /DRC_PUSH_MAX_BODY/);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM drc_pushes').get().n, 0);
  } finally {
    t.close();
  }
});

test('a duplicate push is answered 200 {"duplicate":true} for a non-SOAP body and changes nothing', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const body = dcp({ documentId: 'RESP-1', documentName: null, content: '<DeliveryReport/>' });
    const first = await pushSettled(t, body);
    assert.equal(first.status, 200);
    const copy = await post(t, body);
    assert.equal(copy.status, 200);
    assert.deepEqual(await copy.json(), { ok: true, duplicate: true });
    assert.equal(copy.headers.get('x-drc-duplicate'), 'true');
    await t.svc.drcIdle();
    const rows = t.db.prepare('SELECT id, duplicate_of FROM drc_pushes ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].duplicate_of, rows[0].id);
    assert.equal(row(t, id).status, 'SUBMITTED');
  } finally {
    t.close();
  }
});

test('response delivery is tracked separately: PENDING after submit, RECEIVED after a push, authority status unchanged', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    assert.equal(row(t, id).response_status, 'NONE', 'the helper did not submit, so there is no response yet');
    await pushSettled(t, dcp({ documentId: 'RESP-1', content: '<DeliveryReport><Receipt><From>C3</From></Receipt></DeliveryReport>' }));
    const d = row(t, id);
    assert.equal(d.status, 'SUBMITTED', 'a response receipt must not change the authority verdict');
    assert.equal(d.response_status, 'RECEIVED');
    assert.ok(d.response_received_at);
    const attempts = t.db.prepare('SELECT status FROM drc_response_attempts WHERE document_id = ?').all(id);
    assert.ok(attempts.some((a) => a.status === 'RECEIVED'));
  } finally {
    t.close();
  }
});

test('retry fetches the response and never submits the invoice again', async () => {
  const config = testConfig();
  const db = openDb(':memory:');
  await bootstrap(db, config, { log: () => {} });
  const calls = { submit: 0, status: 0 };
  const connector = {
    name: 'fake polling connector', supportsPolling: true,
    async submit() { calls.submit++; return { ticket: 'TICKET-1' }; },
    async status() { calls.status++; return { state: 'ACCEPTED', reference: 'REF-1', messages: [], raw: { drcStatus: 'ACCEPTED' } }; },
    async cancel() {},
  };
  const svc = createService(db, { authority: { connectorFor: () => connector, connectorName: () => connector.name }, retryBaseMs: 0 });
  const r = await svc.ingest(aeDoc('RETRY-1'), { sourceSystem: 'SAP-S4-PROD', channel: 'API', actor: 'test' });
  const id = r.results[0].id;
  // Submit only (no poll): the response is still pending until the retry fetches it.
  await svc.submitOne(await db.prepare('SELECT * FROM documents WHERE id = ?').get(id));
  assert.equal(calls.submit, 1);
  assert.equal((await db.prepare('SELECT status, response_status FROM documents WHERE id = ?').get(id)).response_status, 'PENDING');

  await svc.retryResponse(id, 'admin');
  const d = await db.prepare('SELECT status, response_status, authority_ref FROM documents WHERE id = ?').get(id);
  assert.equal(d.status, 'ACCEPTED');
  assert.equal(d.response_status, 'RECEIVED');
  assert.equal(d.authority_ref, 'REF-1');
  assert.equal(calls.status, 1, 'the retry did not poll');
  assert.equal(calls.submit, 1, 'the retry submitted the invoice again');
  db.close();
});

test('retry is refused for a SOAP connector with no status endpoint, and records why', async () => {
  const config = testConfig();
  const db = openDb(':memory:');
  await bootstrap(db, config, { log: () => {} });
  const calls = { submit: 0 };
  const connector = {
    name: 'fake SOAP connector', supportsPolling: false,
    async submit() { calls.submit++; return { ticket: 'TICKET-1' }; },
    async status() { throw new Error('must not be called'); },
    async cancel() {},
  };
  const svc = createService(db, { authority: { connectorFor: () => connector, connectorName: () => connector.name }, retryBaseMs: 0 });
  const r = await svc.ingest(aeDoc('RETRY-2'), { sourceSystem: 'SAP-S4-PROD', channel: 'API', actor: 'test' });
  const id = r.results[0].id;
  await svc.submitOne(await db.prepare('SELECT * FROM documents WHERE id = ?').get(id));
  await assert.rejects(() => svc.retryResponse(id, 'admin'), /no status endpoint/);
  assert.equal(calls.submit, 1, 'the retry submitted the invoice again');
  const d = await db.prepare('SELECT response_status, response_error FROM documents WHERE id = ?').get(id);
  assert.equal(d.response_status, 'FAILED');
  assert.match(d.response_error, /response can only arrive by push/);
  db.close();
});

test('the response retry endpoint is admin-only', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sentDocument(t);
    const now = new Date().toISOString();
    t.db.prepare('INSERT INTO users (username, password_hash, role, created_at, active, token_version, updated_at) VALUES (?,?,?,?,1,0,?)')
      .run('operator-1', hashSecret('operator-password-1'), 'operator', now, now);
    const login = await fetch(`${t.base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'edoc-ui' },
      body: JSON.stringify({ username: 'operator-1', password: 'operator-password-1' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const r = await fetch(`${t.base}/api/documents/${id}/response/retry`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'edoc-ui' }, body: '{}',
    });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /admin/i);
  } finally {
    t.close();
  }
});
