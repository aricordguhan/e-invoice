const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { startTestServer } = require('./helpers');
const { isValidGstin, gstinCheckDigit, financialYear } = require('../src/countries/IN');
const { normalizeDocument, csvToDocuments } = require('../src/model');
const { validateDocument } = require('../src/validation');

const gstin = (s) => s + gstinCheckDigit(s);
const today = new Date().toISOString().slice(0, 10);
const SELLER = gstin('27AAPFU0939F1Z');
const BUYER_KA = gstin('29AAGCB7383J1Z');
const BUYER_MH = gstin('27AABCT3518Q1Z');

const inDoc = (over = {}) => ({
  country: 'IN', docType: 'INV', docNumber: 'T/1', issueDate: today, currency: 'INR',
  seller: { name: 'Seller', taxId: SELLER, address: { line1: 'a', city: 'Mumbai', postalCode: '400001' } },
  buyer: { name: 'Buyer', taxId: BUYER_KA, address: { line1: 'b', city: 'Bengaluru', postalCode: '560001' } },
  lines: [{ description: 'Valve', itemCode: '84818090', quantity: 2, unitPrice: 100, taxRate: 18 }],
  ...over,
});

let t;
let base;
let cookie;
let ui;
let ingest;
let drain;

test.before(async () => {
  t = await startTestServer();
  ({ base, cookie, ui, ingest } = t);
  drain = () => t.drain();
  t.db.prepare('UPDATE source_systems SET auto_submit = 0 WHERE id = ?').run('ORACLE-EBS');
});
test.after(() => t.close());

test('GSTIN check digit and financial year', () => {
  assert.ok(isValidGstin(SELLER));
  assert.ok(!isValidGstin(SELLER.slice(0, 14) + (SELLER[14] === 'A' ? 'B' : 'A')));
  assert.equal(financialYear('2026-03-31'), '2025-26');
  assert.equal(financialYear('2026-04-01'), '2026-27');
});

test('validation catches bad rate, HSN and total mismatch', () => {
  const doc = normalizeDocument(inDoc({ lines: [{ description: 'x', itemCode: '12', quantity: 1, unitPrice: 10, taxRate: 13 }], declaredTotals: { net: 10, tax: 5, gross: 15 } }));
  const codes = validateDocument(doc).map((m) => m.code);
  for (const c of ['LINE_TAX_RATE', 'IN_HSN', 'TOTAL_MISMATCH']) assert.ok(codes.includes(c), c);
});

test('CSV rows are grouped into documents', () => {
  const csv = 'country,sellerTaxId,docNumber,lineDescription,quantity,unitPrice,taxRate\nIN,X,1,a,1,10,18\nIN,X,1,b,2,5,18\nIN,X,2,c,1,1,0\n';
  const docs = csvToDocuments(csv);
  assert.equal(docs.length, 2);
  assert.equal(docs[0].lines.length, 2);
});

test('API rejects a missing or wrong key', async () => {
  const r = await fetch(`${base}/api/v1/documents`, { method: 'POST', headers: { 'X-API-Key': 'nope', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
});

test('valid India invoice is auto-submitted and accepted with an IRN', async () => {
  const r = await ingest(inDoc({ docNumber: 'T/100' }));
  assert.equal(r.status, 202);
  const { id, status } = r.body.results[0];
  assert.equal(status, 'QUEUED');
  await drain();
  const d = (await ui(`/api/documents/${id}`)).body;
  assert.equal(d.status, 'ACCEPTED');
  assert.match(d.authority_ref, /^[0-9a-f]{64}$/);
  const payload = JSON.parse(d.payload);
  assert.equal(payload.ValDtls.IgstVal, 36); // inter-state MH -> KA
  assert.ok(d.history.some((h) => h.event === 'ACCEPTED'));
});

test('intra-state invoice splits CGST and SGST', async () => {
  const r = await ingest(inDoc({ docNumber: 'T/101', buyer: { name: 'B', taxId: BUYER_MH, address: { line1: 'x', city: 'Pune', postalCode: '411001' } } }));
  const d = (await ui(`/api/documents/${r.body.results[0].id}`)).body;
  const v = JSON.parse(d.payload).ValDtls;
  assert.equal(v.CgstVal, 18);
  assert.equal(v.SgstVal, 18);
  assert.equal(v.IgstVal, 0);
});

test('invalid document is held, then fixed in the cockpit and submitted', async () => {
  const r = await ingest(inDoc({ docNumber: 'T/102', lines: [{ description: 'x', itemCode: '1', quantity: 1, unitPrice: 10, taxRate: 18 }] }));
  const { id, status } = r.body.results[0];
  assert.equal(status, 'VALIDATION_FAILED');

  const fixed = await ui(`/api/documents/${id}`, { method: 'PUT', body: JSON.stringify(inDoc({ docNumber: 'T/102' })) });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.status, 'READY');
  assert.ok(fixed.body.history.find((h) => h.event === 'EDITED').details.changed.includes('lines.0.itemCode'));

  assert.equal((await ui(`/api/documents/${id}/submit`, { method: 'POST' })).body.status, 'QUEUED');
  await drain();
  assert.equal((await ui(`/api/documents/${id}`)).body.status, 'ACCEPTED');
});

test('authority rejection and transmission error paths', async () => {
  const rej = (await ingest(inDoc({ docNumber: 'T/REJ1' }))).body.results[0].id;
  const err = (await ingest(inDoc({ docNumber: 'T/ERR1' }))).body.results[0].id;
  await drain();
  assert.equal((await ui(`/api/documents/${rej}`)).body.status, 'REJECTED');
  // The transport error is retried (no backoff in tests) and gives up after 3 attempts.
  const e = (await ui(`/api/documents/${err}`)).body;
  assert.equal(e.status, 'ERROR');
  assert.equal(e.attempts, 3);
  const failures = e.history.filter((h) => h.event === 'SUBMIT_FAILED');
  assert.deepEqual(failures.map((h) => h.details.willRetry), [true, true, false]);
});

test('duplicates of accepted documents are refused', async () => {
  await ingest(inDoc({ docNumber: 'T/200' }));
  await drain();
  const again = await ingest(inDoc({ docNumber: 'T/200' }));
  assert.equal(again.status, 207);
  assert.equal(again.body.results[0].ok, false);
  assert.match(again.body.results[0].error, /Duplicate/);
});

test('cancel within the window; Saudi documents cannot be cancelled', async () => {
  const id = (await ingest(inDoc({ docNumber: 'T/300' }))).body.results[0].id;
  await drain();
  const noReason = await ui(`/api/documents/${id}/cancel`, { method: 'POST', body: '{}' });
  assert.equal(noReason.status, 400);
  const ok = await ui(`/api/documents/${id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'Wrong buyer' }) });
  assert.equal(ok.body.status, 'CANCELLED');

  const sa = (await ingest({
    country: 'SA', docType: 'INV', docNumber: 'SA-1', issueDate: today, currency: 'SAR',
    seller: { name: 'S', taxId: '300000000000003', address: { line1: 'x', city: 'Riyadh', postalCode: '12271', country: 'SA' } },
    buyer: { name: 'B', taxId: '310122393500003', address: { country: 'SA' } },
    lines: [{ description: 'Chair', quantity: 1, unitPrice: 100, taxRate: 15 }],
  })).body.results[0].id;
  await drain();
  const d = (await ui(`/api/documents/${sa}`)).body;
  assert.equal(d.status, 'ACCEPTED');
  assert.match(d.payload, /<cbc:InvoiceTypeCode name="0100000">388</);
  assert.equal((await ui(`/api/documents/${sa}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'x' }) })).status, 409);
});

test('manual release when auto-submit is off, and batch upload via UI', async () => {
  const csv = 'country,sellerTaxId,sellerName,sellerAddress,sellerCity,sellerPostalCode,buyerName,buyerTaxId,buyerAddress,buyerCity,buyerPostalCode,docNumber,issueDate,currency,lineDescription,itemCode,quantity,unitPrice,taxRate\n'
    + `IN,${SELLER},S,a,Mumbai,400001,B,${BUYER_KA},b,Blr,560001,B/1,${today},INR,Valve,84818090,1,100,18\n`;
  const r = await ui('/api/batches', { method: 'POST', body: JSON.stringify({ sourceSystem: 'ORACLE-EBS', fileName: 't.csv', format: 'csv', content: csv }) });
  assert.equal(r.status, 200);
  assert.ok(r.body.batchId);
  assert.equal(r.body.results[0].status, 'READY');
  const list = (await ui(`/api/documents?batchId=${r.body.batchId}`)).body;
  assert.equal(list.total, 1);
});

test('audit log is append-only', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO audit_log (at, actor, event) VALUES ('x','y','z')").run();
  assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /append-only/);
  assert.throws(() => db.prepare("UPDATE audit_log SET actor = 'q'").run(), /append-only/);
});

test('UI endpoints need a session and the CSRF header', async () => {
  assert.equal((await fetch(`${base}/api/documents`)).status, 401);
  const r = await fetch(`${base}/api/documents-bulk`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('API accepts a {"documents": [...]} envelope', async () => {
  const r = await ingest({ documents: [inDoc({ docNumber: 'T/400' }), inDoc({ docNumber: 'T/401' })] });
  assert.equal(r.status, 202);
  assert.equal(r.body.count, 2);
  assert.ok(r.body.batchId);
});
