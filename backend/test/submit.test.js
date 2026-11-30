const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, bootstrap } = require('../src/db');
const { createService } = require('../src/service');
const { createDrcConnector } = require('../src/authority/drc');
const C = require('../src/countries/ae-config');
const { testConfig } = require('./helpers');

const SOURCE = 'SAP-S4-PROD';
const TODAY = new Date().toISOString().slice(0, 10);
const SELLER_TRN = '100234567800003';
const BUYER_TRN = '100987654300003';

const aeDoc = (docNumber) => ({
  country: 'AE', docType: 'INV', docNumber, issueDate: TODAY, currency: 'AED',
  customizationId: C.CUSTOMIZATION_ID, profileId: C.PROFILE_ID,
  seller: { name: 'Seller FZ-LLC', taxId: SELLER_TRN, address: { line1: 'SZR', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer LLC', taxId: BUYER_TRN, address: { line1: 'Corniche', city: 'Abu Dhabi', country: 'AE' } },
  lines: [{ description: 'Machine', quantity: 2, unitPrice: 100, taxRate: 5, vatCategory: 'S' }],
});

const SUBMIT_PATH = '/cxf/PeppolSendDocumentTest';
const SOAP_SETTINGS = {
  baseUrl: 'https://drc.example.com', tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', clientSecret: 'sec',
  submitPath: SUBMIT_PATH, statusPath: null, sendAs: 'payload', protocol: 'soap', auth: 'secret', countries: ['AE'],
};
const REST_SETTINGS = {
  ...SOAP_SETTINGS, protocol: 'rest', submitPath: '/api/edocuments', statusPath: '/api/edocuments/{id}/status',
};

const reply = (status, text) => ({ ok: status < 400, status, headers: new Headers(), text: async () => text });

// Fake DRC transport. `handlers` maps "METHOD path-suffix" to a function returning { status, text }.
function fakeDrc(handlers) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, method: opts.method, headers: opts.headers || {} });
    if (url.endsWith('/oauth/token')) return reply(200, JSON.stringify({ access_token: 'T', expires_in: 3600 }));
    const key = Object.keys(handlers).find((k) => {
      const [m, suffix] = k.split(' ');
      return opts.method === m && url.endsWith(suffix);
    });
    if (!key) return reply(404, '{}');
    const r = handlers[key](opts);
    return reply(r.status, r.text);
  };
  fn.calls = calls;
  fn.count = (method, suffix) => calls.filter((c) => c.method === method && c.url.endsWith(suffix)).length;
  return fn;
}

const OK_SOAP = () => ({ status: 200, text: '' });
const FAULT_TWO_RULES = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault>
<faultcode>soap:Server</faultcode><faultstring>SCHEMATRON_CHECK_FAILED</faultstring>
<detail><ns2:Error xmlns:ns2="urn:x"><message>[ibr-143-ae] Seller TRN must be 15 digits &amp; start with 100</message><message>[ibr-tdd-01] Buyer endpoint missing</message></ns2:Error></detail>
</soap:Fault></soap:Body></soap:Envelope>`;

async function serviceOn(db, connector) {
  const authority = { connectorFor: () => connector, connectorName: () => connector.name };
  return createService(db, { authority, retryBaseMs: 0 });
}

async function freshDb() {
  const config = testConfig();
  const db = openDb(':memory:');
  await bootstrap(db, config, { log: () => {} });
  return db;
}

const row = async (db, id) => db.prepare('SELECT * FROM documents WHERE id = ?').get(id);

test('two app processes sharing one database file send a document once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edoc-claim-'));
  const file = path.join(dir, 'edoc.db');
  try {
    const db1 = openDb(file);
    await bootstrap(db1, testConfig(), { log: () => {} });
    const db2 = openDb(file); // the second process: its own connection to the same file
    const drcFetch = fakeDrc({ 'POST /cxf/PeppolSendDocumentTest': OK_SOAP });
    const connector = createDrcConnector(SOAP_SETTINGS, { fetchImpl: drcFetch });
    const svc1 = await serviceOn(db1, connector);
    const svc2 = await serviceOn(db2, connector);

    const r = await svc1.ingest(aeDoc('CLAIM-1'), { sourceSystem: SOURCE, channel: 'API', actor: 'test' });
    assert.equal(r.results[0].status, 'QUEUED');

    await Promise.all([svc1.tick(), svc2.tick(), svc1.tick(), svc2.tick()]);
    assert.equal(drcFetch.count('POST', SUBMIT_PATH), 1, 'the document was sent more than once');
    assert.equal((await row(db1, r.results[0].id)).status, 'SUBMITTED');
    db1.close();
    db2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two concurrent submitOne calls on the same row reach the connector once', async () => {
  const db = await freshDb();
  const drcFetch = fakeDrc({ 'POST /cxf/PeppolSendDocumentTest': OK_SOAP });
  const connector = createDrcConnector(SOAP_SETTINGS, { fetchImpl: drcFetch });
  const svc = await serviceOn(db, connector);
  const r = await svc.ingest(aeDoc('CLAIM-2'), { sourceSystem: SOURCE, channel: 'API', actor: 'test' });
  const doc = await row(db, r.results[0].id);

  const results = await Promise.all([svc.submitOne(doc), svc.submitOne(doc)]);
  assert.deepEqual(results.sort(), [false, true], 'exactly one call wins the claim');
  assert.equal(drcFetch.count('POST', SUBMIT_PATH), 1);
});

test('a manual submit of an ERROR document goes through the same claim', async () => {
  const db = await freshDb();
  const drcFetch = fakeDrc({ 'POST /cxf/PeppolSendDocumentTest': OK_SOAP });
  const svc = await serviceOn(db, createDrcConnector(SOAP_SETTINGS, { fetchImpl: drcFetch }));
  const r = await svc.ingest(aeDoc('CLAIM-3'), { sourceSystem: SOURCE, channel: 'API', actor: 'test' });
  const id = r.results[0].id;
  // Pretend an earlier attempt failed with a retry scheduled far in the future.
  db.prepare("UPDATE documents SET status = 'ERROR', next_poll_at = ? WHERE id = ?").run('2999-01-01T00:00:00.000Z', id);
  await svc.submit(id, 'test');
  assert.equal((await row(db, id)).next_poll_at, null, 'manual submit makes the document due now');
  await svc.tick();
  assert.equal(drcFetch.count('POST', SUBMIT_PATH), 1);
  assert.equal((await row(db, id)).status, 'SUBMITTED');
});

test('SOAP mode: a Schematron fault is a rejection with one message per rule, not retried', async () => {
  const db = await freshDb();
  const drcFetch = fakeDrc({ 'POST /cxf/PeppolSendDocumentTest': () => ({ status: 500, text: FAULT_TWO_RULES }) });
  const svc = await serviceOn(db, createDrcConnector(SOAP_SETTINGS, { fetchImpl: drcFetch }));
  const r = await svc.ingest(aeDoc('FAULT-1'), { sourceSystem: SOURCE, channel: 'API', actor: 'test' });
  const id = r.results[0].id;

  await svc.tick();
  await svc.tick();
  const d = await row(db, id);
  assert.equal(d.status, 'REJECTED');
  assert.equal(d.attempts, 1, 'a rejection is not retried');
  assert.equal(drcFetch.count('POST', SUBMIT_PATH), 1);

  const validation = JSON.parse(d.validation);
  assert.deepEqual(validation.map((m) => m.code), ['ibr-143-ae', 'ibr-tdd-01']);
  assert.equal(validation[0].message, '[ibr-143-ae] Seller TRN must be 15 digits & start with 100');
  assert.equal(validation[1].message, '[ibr-tdd-01] Buyer endpoint missing');

  const response = JSON.parse(d.authority_response);
  assert.equal(response.messages.length, 2, 'the authority response tab shows the rules too');
  assert.ok(response.fault.includes('SCHEMATRON_CHECK_FAILED'), 'the raw fault is kept');
  assert.ok(response.ticket && /^[0-9A-F]{32}$/.test(response.ticket), 'the SBDH instance ID is kept for matching a later push');
  assert.ok((await svc.get(id)).history.some((h) => h.event === 'SUBMIT_REJECTED'), 'the rejection is in the audit trail');
});

test('SOAP mode: no polling after submit; the manual check says it is waiting for the push', async () => {
  const db = await freshDb();
  const drcFetch = fakeDrc({ 'POST /cxf/PeppolSendDocumentTest': OK_SOAP });
  const svc = await serviceOn(db, createDrcConnector(SOAP_SETTINGS, { fetchImpl: drcFetch }));
  const r = await svc.ingest(aeDoc('NOPOLL-1'), { sourceSystem: SOURCE, channel: 'API', actor: 'test' });
  const id = r.results[0].id;
  await svc.tick();
  assert.equal((await row(db, id)).status, 'SUBMITTED');
  assert.equal((await row(db, id)).next_poll_at, null);

  const callsBefore = drcFetch.calls.length;
  for (let i = 0; i < 5; i++) await svc.tick();
  assert.equal(drcFetch.calls.length, callsBefore, 'the worker made calls to DRC while waiting for the push');

  await svc.refresh(id, 'test');
  const after = await svc.get(id);
  assert.equal(after.status, 'SUBMITTED');
  assert.equal((await row(db, id)).next_poll_at, null, 'a manual check does not start polling');
  assert.ok(after.history.some((h) => h.event === 'STATUS_CHECKED'));
});

test('REST mode still polls until the authority answers', async () => {
  const db = await freshDb();
  let status = 'IN_PROCESS';
  const drcFetch = fakeDrc({
    'POST /api/edocuments': () => ({ status: 201, text: JSON.stringify({ id: 'E-9' }) }),
    'GET /api/edocuments/E-9/status': () => ({ status: 200, text: JSON.stringify({ status, uuid: 'U-9' }) }),
  });
  const svc = await serviceOn(db, createDrcConnector(REST_SETTINGS, { fetchImpl: drcFetch }));
  const r = await svc.ingest(aeDoc('REST-1'), { sourceSystem: SOURCE, channel: 'API', actor: 'test' });
  const id = r.results[0].id;
  await svc.tick();
  assert.equal((await row(db, id)).status, 'SUBMITTED');
  assert.ok((await row(db, id)).next_poll_at, 'REST mode schedules the next poll');

  // Make the poll due now and let the worker find the answer.
  db.prepare('UPDATE documents SET next_poll_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
  status = 'REPORTED';
  await svc.tick();
  assert.equal((await row(db, id)).status, 'ACCEPTED');
  assert.equal((await row(db, id)).authority_ref, 'U-9');
});
