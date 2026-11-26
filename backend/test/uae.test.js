const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDocument, csvToDocuments } = require('../src/model');
const { validateDocument, hasErrors } = require('../src/validation');
const { pack, dayFirstToIso, cleanTrn } = require('../src/countries/AE');
const C = require('../src/countries/ae-config');
const { createUaeAspConnector } = require('../src/authority/uae-asp');
const { startTestServer, testConfig } = require('./helpers');

const today = new Date().toISOString().slice(0, 10);
const SELLER_TRN = '100234567800003';
const BUYER_TRN = '100987654300003';

const aeDoc = (over = {}) => ({
  country: 'AE', docType: 'INV', docNumber: 'AE-T-1', issueDate: today, currency: 'AED',
  customizationId: C.CUSTOMIZATION_ID, profileId: C.PROFILE_ID,
  seller: { name: 'Seller FZ-LLC', taxId: SELLER_TRN, address: { line1: 'SZR', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer LLC', taxId: BUYER_TRN, address: { line1: 'Corniche', city: 'Abu Dhabi', country: 'AE' } },
  lines: [
    { description: 'Machine', quantity: 2, unitPrice: 100, taxRate: 5, vatCategory: 'S', declaredTaxAmount: 10 },
    { description: 'Export freight', quantity: 1, unitPrice: 50, taxRate: 0, vatCategory: 'Z' },
    { description: 'Training', quantity: 1, unitPrice: 30, taxRate: 0, vatCategory: 'E' },
  ],
  declaredTotals: { net: 280, tax: 10, gross: 290, payable: 290 },
  ...over,
});

const check = (over) => validateDocument(normalizeDocument(aeDoc(over)));
const codes = (msgs, severity = 'error') => msgs.filter((m) => m.severity === severity).map((m) => m.code);
const find = (msgs, code) => msgs.find((m) => m.code === code);

// Every message must name the field, what was found and what is expected.
function assertExplained(msg) {
  assert.ok(msg, 'message missing');
  assert.ok(msg.field, `${msg.code} has no field`);
  assert.match(msg.message, /found/i, `${msg.code} does not say what was found`);
  assert.match(msg.message, /expected|allowed/i, `${msg.code} does not say what is expected`);
}

// ---- validation rules ---------------------------------------------------------

test('a valid UAE invoice and credit note pass with no messages', () => {
  assert.deepEqual(check(), []);
  assert.deepEqual(check({ docType: 'CRN', docNumber: 'AE-CN-1', references: { originalDocNumber: 'AE-T-1' } }), []);
});

test('rule 1 + 5: only invoice and credit note, with a type code', () => {
  const m = check({ docType: 'DBN', references: { originalDocNumber: 'X' } });
  assert.deepEqual(codes(m).sort(), ['AE_DOC_TYPE', 'AE_TYPE_CODE']);
  assertExplained(find(m, 'AE_DOC_TYPE'));
  assertExplained(find(m, 'AE_TYPE_CODE'));
  assert.ok(!codes(m).includes('DOC_TYPE'), 'common rule is replaced, not duplicated');
});

test('rule 2: CustomizationID and ProfileID present, with default fixes', () => {
  const m = check({ customizationId: '', profileId: '' });
  assert.deepEqual(codes(m).sort(), ['AE_CUSTOMIZATION_ID', 'AE_PROFILE_ID']);
  assert.deepEqual(find(m, 'AE_CUSTOMIZATION_ID').fix, { field: 'customizationId', value: C.CUSTOMIZATION_ID, description: `Set CustomizationID to ${C.CUSTOMIZATION_ID}` });
  assert.equal(find(m, 'AE_PROFILE_ID').fix.value, C.PROFILE_ID);
  assertExplained(find(m, 'AE_PROFILE_ID'));
  const other = check({ customizationId: 'urn:other' });
  assert.deepEqual(codes(other, 'warning'), ['AE_CUSTOMIZATION_ID_OTHER']);
  assert.ok(!hasErrors(other));
});

test('rule 3: invoice number present', () => {
  const m = check({ docNumber: '' });
  assert.deepEqual(codes(m), ['AE_INVOICE_NUMBER']);
  assertExplained(find(m, 'AE_INVOICE_NUMBER'));
});

test('rule 4: issue date YYYY-MM-DD; day-first dates get a fix', () => {
  const dotted = check({ issueDate: '05.11.2026' });
  assert.deepEqual(codes(dotted), ['AE_ISSUE_DATE']);
  assertExplained(find(dotted, 'AE_ISSUE_DATE'));
  assert.equal(find(dotted, 'AE_ISSUE_DATE').fix.value, '2026-11-05');
  assert.equal(find(check({ issueDate: '05/11/2026' }), 'AE_ISSUE_DATE').fix.value, '2026-11-05');
  const impossible = find(check({ issueDate: '31.02.2026' }), 'AE_ISSUE_DATE');
  assert.equal(impossible.fix, undefined, 'no fix for a date that does not exist');
  assert.equal(find(check({ issueDate: '2026-13-01' }), 'AE_ISSUE_DATE').fix, undefined);
});

test('rule 6: currency; non-AED needs tax currency AED and VAT in AED', () => {
  const m = check({ currency: 'USD' });
  assert.deepEqual(codes(m).sort(), ['AE_TAX_AMOUNT_AED', 'AE_TAX_CURRENCY']);
  find(m, 'AE_TAX_CURRENCY') && assertExplained(find(m, 'AE_TAX_CURRENCY'));
  assertExplained(find(m, 'AE_TAX_AMOUNT_AED'));
  assert.deepEqual(check({ currency: 'USD', taxCurrency: 'AED', taxAmountInTaxCurrency: 36.73 }), []);
  assert.deepEqual(codes(check({ currency: 'US' })), ['AE_CURRENCY']);
  assert.deepEqual(codes(check({ taxCurrency: 'USD' })), ['AE_TAX_CURRENCY']);
  // Lower-case codes are upper-cased by the model before validation.
  assert.deepEqual(check({ currency: 'aed' }), []);
});

test('rule 7 + 9: seller and buyer legal names', () => {
  const m = check({ seller: { ...aeDoc().seller, name: '' }, buyer: { ...aeDoc().buyer, name: '' } });
  assert.deepEqual(codes(m).sort(), ['AE_BUYER_NAME', 'AE_SELLER_NAME']);
  assertExplained(find(m, 'AE_SELLER_NAME'));
  assertExplained(find(m, 'AE_BUYER_NAME'));
});

test('rule 8: seller TRN exactly 15 digits; spacing fix only when it yields 15 digits', () => {
  const short = check({ seller: { ...aeDoc().seller, taxId: '10023456780000' } });
  assert.deepEqual(codes(short), ['AE_SELLER_TRN']);
  assertExplained(find(short, 'AE_SELLER_TRN'));
  assert.match(find(short, 'AE_SELLER_TRN').message, /14 digits/);
  assert.equal(find(short, 'AE_SELLER_TRN').fix, undefined);

  const spaced = find(check({ seller: { ...aeDoc().seller, taxId: '100 2345-6780 0003' } }), 'AE_SELLER_TRN');
  assert.equal(spaced.fix.value, SELLER_TRN);
  const spacedShort = find(check({ seller: { ...aeDoc().seller, taxId: '100 2345 6780 000' } }), 'AE_SELLER_TRN');
  assert.equal(spacedShort.fix, undefined);
  assert.deepEqual(codes(check({ seller: { ...aeDoc().seller, taxId: '' } })), ['AE_SELLER_TRN']);
});

test('rule 10: missing buyer TRN is a warning; a malformed one is an error', () => {
  const missing = check({ buyer: { ...aeDoc().buyer, taxId: '' } });
  assert.deepEqual(codes(missing), []);
  assert.deepEqual(codes(missing, 'warning'), ['AE_BUYER_TRN_MISSING']);
  assert.match(find(missing, 'AE_BUYER_TRN_MISSING').message, /found nothing/);
  const bad = check({ buyer: { ...aeDoc().buyer, taxId: '12345' } });
  assert.deepEqual(codes(bad), ['AE_BUYER_TRN']);
  assertExplained(find(bad, 'AE_BUYER_TRN'));
  assert.equal(find(check({ buyer: { ...aeDoc().buyer, taxId: '100-987-654-300-003' } }), 'AE_BUYER_TRN').fix.value, BUYER_TRN);
});

test('rule 11: lines need quantity, item name, net amount and VAT category', () => {
  assert.deepEqual(codes(check({ lines: [], declaredTotals: undefined })), ['AE_NO_LINES']);
  const m = check({
    lines: [{ description: '', quantity: 0, unitPrice: 'abc', taxRate: 5 }],
    declaredTotals: undefined,
  });
  for (const c of ['AE_LINE_QTY', 'AE_LINE_NAME', 'AE_LINE_NET', 'AE_LINE_VAT_CATEGORY']) {
    assert.ok(codes(m).includes(c), c);
    assertExplained(find(m, c));
  }
});

test('rule 12: VAT categories, rates and line VAT = rate x net', () => {
  const unknown = check({ lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 5, vatCategory: 'Q' }], declaredTotals: undefined });
  assert.deepEqual(codes(unknown), ['AE_VAT_CATEGORY']);
  assertExplained(find(unknown, 'AE_VAT_CATEGORY'));

  const wrongRate = check({ lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 0, vatCategory: 'S' }], declaredTotals: undefined });
  assert.deepEqual(codes(wrongRate), ['AE_VAT_RATE']);
  assertExplained(find(wrongRate, 'AE_VAT_RATE'));
  assert.deepEqual(codes(check({ lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 5, vatCategory: 'E' }], declaredTotals: undefined })), ['AE_VAT_RATE']);

  const badVat = check({ lines: [{ description: 'x', quantity: 2, unitPrice: 100, taxRate: 5, vatCategory: 'S', declaredTaxAmount: 12 }], declaredTotals: undefined });
  assert.deepEqual(codes(badVat), ['AE_LINE_VAT']);
  assertExplained(find(badVat, 'AE_LINE_VAT'));
  assert.match(find(badVat, 'AE_LINE_VAT').message, /expected 10\.00/);
  // Within the 0.01 tolerance.
  assert.deepEqual(codes(check({ lines: [{ description: 'x', quantity: 2, unitPrice: 100, taxRate: 5, vatCategory: 'S', declaredTaxAmount: 10.01 }], declaredTotals: undefined })), []);
  assert.deepEqual(Object.keys(C.VAT_CATEGORIES), ['S', 'Z', 'E']);
  assert.deepEqual(pack.taxRates, [5, 0]);
});

test('rule 13: line nets must add up to the net total', () => {
  const m = check({ declaredTotals: { net: 300, tax: 10, gross: 310, payable: 310 } });
  assert.deepEqual(codes(m), ['AE_NET_TOTAL']);
  assertExplained(find(m, 'AE_NET_TOTAL'));
  assert.deepEqual(codes(check({ declaredTotals: { net: 280.01, tax: 10, gross: 290.01, payable: 290.01 } })), []);
});

test('rule 14: net + VAT = gross', () => {
  const m = check({ declaredTotals: { net: 280, tax: 10, gross: 295, payable: 295 } });
  assert.deepEqual(codes(m), ['AE_GROSS_TOTAL']);
  assertExplained(find(m, 'AE_GROSS_TOTAL'));
});

test('rule 15: VAT total and payable present when totals are sent', () => {
  const m = check({ declaredTotals: { net: 280, gross: 290 } });
  assert.deepEqual(codes(m).sort(), ['AE_PAYABLE_MISSING', 'AE_VAT_TOTAL_MISSING']);
  assertExplained(find(m, 'AE_VAT_TOTAL_MISSING'));
  assertExplained(find(m, 'AE_PAYABLE_MISSING'));
  assert.deepEqual(codes(check({ declaredTotals: { net: 280, tax: 11, gross: 291, payable: 291 } })), ['AE_VAT_TOTAL']);
  assert.deepEqual(codes(check({ declaredTotals: { net: 280, tax: 10, gross: 290, payable: 200 } })), ['AE_PAYABLE']);
  // Without declared totals, the calculated ones are used.
  assert.deepEqual(check({ declaredTotals: undefined }), []);
});

test('the error sample reports all four problems with fixes where safe', () => {
  const m = check({ issueDate: '05.11.2026', profileId: '', seller: { ...aeDoc().seller, taxId: '10023456780000' }, declaredTotals: { net: 300, tax: 10, gross: 310, payable: 310 } });
  assert.deepEqual(codes(m).sort(), ['AE_ISSUE_DATE', 'AE_NET_TOTAL', 'AE_PROFILE_ID', 'AE_SELLER_TRN']);
  assert.deepEqual(m.filter((x) => x.fix).map((x) => x.code).sort(), ['AE_ISSUE_DATE', 'AE_PROFILE_ID']);
});

test('fix helpers', () => {
  assert.equal(dayFirstToIso('5.1.2026'), '2026-01-05');
  assert.equal(dayFirstToIso('05-11-2026'), null);
  assert.equal(dayFirstToIso('2026-11-05'), null);
  assert.equal(cleanTrn('100 234 567 800 003'), SELLER_TRN);
  assert.equal(cleanTrn(SELLER_TRN), null, 'nothing to clean');
  assert.equal(cleanTrn('10023456780000 3x'), null);
});

test('CSV input carries the UAE fields', () => {
  const header = 'country,docType,docNumber,issueDate,currency,sellerName,sellerTaxId,buyerName,buyerTaxId,customizationId,profileId,lineDescription,quantity,unitPrice,taxRate,vatCategory,lineTaxAmount,declaredNet,declaredTax,declaredGross,declaredPayable';
  const row = (desc, price, rate, cat, vat) => `AE,INV,C-1,${today},AED,S,${SELLER_TRN},B,${BUYER_TRN},${C.CUSTOMIZATION_ID},${C.PROFILE_ID},${desc},1,${price},${rate},${cat},${vat},150,5,155,155`;
  const [doc] = csvToDocuments([header, row('a', 100, 5, 'S', 5), row('b', 50, 0, 'Z', 0)].join('\n'));
  const n = normalizeDocument(doc);
  assert.equal(n.lines[0].vatCategory, 'S');
  assert.equal(n.lines[0].declaredTaxAmount, 5);
  assert.equal(n.declaredTotals.payable, 155);
  assert.deepEqual(validateDocument(n), []);
});

test('other packs ignore the new optional fields', () => {
  const n = normalizeDocument({ country: 'DE', lines: [{ description: 'x', quantity: 1, unitPrice: 1, taxRate: 19 }] });
  assert.equal(n.lines[0].vatCategory, '');
  assert.equal(n.lines[0].declaredTaxAmount, null);
  assert.equal(n.declaredTotals, null);
  assert.equal(n.customizationId, '');
});

// ---- XML output ---------------------------------------------------------------

test('invoice XML follows PINT AE: root, namespace, identifiers, parties, VAT', () => {
  const xml = pack.buildPayload(normalizeDocument(aeDoc()));
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/);
  assert.match(xml, new RegExp(`<cbc:CustomizationID>${C.CUSTOMIZATION_ID}</cbc:CustomizationID>`));
  assert.match(xml, new RegExp(`<cbc:ProfileID>${C.PROFILE_ID}</cbc:ProfileID>`));
  assert.match(xml, /<cbc:IssueDate>\d{4}-\d{2}-\d{2}<\/cbc:IssueDate>/);
  assert.match(xml, /<cbc:InvoiceTypeCode>380<\/cbc:InvoiceTypeCode>/);
  assert.match(xml, /<cbc:DocumentCurrencyCode>AED<\/cbc:DocumentCurrencyCode>/);
  assert.doesNotMatch(xml, /TaxCurrencyCode/);
  assert.match(xml, new RegExp(`<cbc:EndpointID schemeID="0235">${SELLER_TRN.slice(0, 10)}</cbc:EndpointID>`)); // Peppol ID = 10-digit TIN
  assert.match(xml, new RegExp(`<cbc:CompanyID>${BUYER_TRN}</cbc:CompanyID>`));
  assert.match(xml, /<cbc:RegistrationName>Seller FZ-LLC<\/cbc:RegistrationName>/);
  assert.match(xml, /<cbc:TaxAmount currencyID="AED">10\.00<\/cbc:TaxAmount>/);
  for (const cat of ['S', 'Z', 'E']) assert.match(xml, new RegExp(`<cac:TaxCategory><cbc:ID>${cat}</cbc:ID>`));
  assert.match(xml, /<cbc:TaxExemptionReason>Exempt from VAT<\/cbc:TaxExemptionReason>/);
  assert.match(xml, /<cbc:PayableAmount currencyID="AED">290\.00<\/cbc:PayableAmount>/);
  assert.equal((xml.match(/<cac:InvoiceLine>/g) || []).length, 3);
  assert.match(xml, /<\/Invoice>\n$/);
});

test('credit note XML uses the CreditNote root, 381 and the original invoice', () => {
  const xml = pack.buildPayload(normalizeDocument(aeDoc({ docType: 'CRN', docNumber: 'CN-1', references: { originalDocNumber: 'AE-T-1', originalIssueDate: today } })));
  assert.match(xml, /<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"/);
  assert.match(xml, /<cbc:CreditNoteTypeCode>381<\/cbc:CreditNoteTypeCode>/);
  assert.match(xml, /<cac:CreditNoteLine>/);
  assert.match(xml, /<cbc:CreditedQuantity/);
  assert.match(xml, /<cac:InvoiceDocumentReference><cbc:ID>AE-T-1<\/cbc:ID>/);
  assert.match(xml, /<\/CreditNote>\n$/);
});

test('foreign-currency XML states the tax currency and VAT in AED; buyer without TRN has no endpoint', () => {
  const xml = pack.buildPayload(normalizeDocument(aeDoc({
    currency: 'USD', taxCurrency: 'AED', taxAmountInTaxCurrency: 36.73, buyer: { name: 'Walk-in', address: { city: 'Dubai' } },
  })));
  assert.match(xml, /<cbc:TaxCurrencyCode>AED<\/cbc:TaxCurrencyCode>/);
  assert.match(xml, /<cac:TaxTotal><cbc:TaxAmount currencyID="AED">36\.73<\/cbc:TaxAmount><\/cac:TaxTotal>/);
  assert.equal((xml.match(/<cbc:EndpointID/g) || []).length, 1);
  assert.doesNotMatch(xml, /<cbc:CountrySubentity><\/cbc:CountrySubentity>/);
});

test('XML escapes special characters', () => {
  const xml = pack.buildPayload(normalizeDocument(aeDoc({ seller: { ...aeDoc().seller, name: 'A & B <Trading>' } })));
  assert.match(xml, /A &amp; B &lt;Trading&gt;/);
});

// ---- ASP connector -----------------------------------------------------------

test('simulator: accepted, rejected with a reason, connection error', async () => {
  const asp = createUaeAspConnector({ mode: 'simulator', settings: testConfig().connectors.AE, simulator: { delayMs: 0 } });
  const doc = normalizeDocument(aeDoc());
  const ok = await asp.submit({ reference: 'R1', doc });
  const okStatus = await asp.status({ ticket: ok.ticket });
  assert.equal(okStatus.state, 'ACCEPTED');
  assert.equal(okStatus.raw.ftaReporting.status, 'REPORTED');
  assert.equal(okStatus.raw.receiver, `0235:${BUYER_TRN}`);

  const rej = await asp.submit({ reference: 'R2', doc: { ...doc, docNumber: 'AE-REJ-1' } });
  const rejStatus = await asp.status({ ticket: rej.ticket });
  assert.equal(rejStatus.state, 'REJECTED');
  assert.match(rejStatus.messages[0].message, /not registered/);

  await assert.rejects(asp.submit({ reference: 'R3', doc: { ...doc, docNumber: 'AE-ERR-1' } }), (e) => e.retryable === true && /timed out/.test(e.message));
});

test('end to end: UAE invoice accepted via the ASP simulator; no cancellation', async () => {
  const t = await startTestServer();
  try {
    const r = await t.ingest(aeDoc({ docNumber: 'AE-E2E-1' }));
    const id = r.body.results[0].id;
    await t.drain();
    const d = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(d.status, 'ACCEPTED');
    assert.equal(d.payload_format, 'xml');
    assert.match(d.authority_ref, /^AE-[0-9A-F]{24}$/);
    assert.match(d.connector, /UAE ASP.*simulator/);
    assert.equal((await t.ui(`/api/documents/${id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'x' }) })).status, 409);
  } finally { t.close(); }
});

test('end to end: rejection reason and three connection attempts', async () => {
  const t = await startTestServer();
  try {
    const rej = (await t.ingest(aeDoc({ docNumber: 'AE-REJ-9' }))).body.results[0].id;
    const err = (await t.ingest(aeDoc({ docNumber: 'AE-ERR-9' }))).body.results[0].id;
    await t.drain(4);
    const r = (await t.ui(`/api/documents/${rej}`)).body;
    assert.equal(r.status, 'REJECTED');
    assert.match(r.authority_response.messages[0].message, /Rejected by the ASP/);
    const e = (await t.ui(`/api/documents/${err}`)).body;
    assert.equal(e.status, 'ERROR');
    assert.equal(e.attempts, 3);
    assert.equal(e.history.filter((h) => h.event === 'SUBMIT_FAILED').length, 3);
  } finally { t.close(); }
});

test('apply suggested fixes: corrects safe fields only, audited, amounts untouched', async () => {
  const t = await startTestServer();
  try {
    const r = await t.ingest(aeDoc({
      docNumber: 'AE-FIX-1', issueDate: '05.11.2026', profileId: '', customizationId: '',
      seller: { ...aeDoc().seller, taxId: '100 2345 6780 0003' },
      declaredTotals: { net: 300, tax: 10, gross: 310, payable: 310 },
    }));
    const id = r.body.results[0].id;
    let d = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(d.status, 'VALIDATION_FAILED');
    assert.ok(d.allowedActions.includes('apply-fixes'));

    d = (await t.ui(`/api/documents/${id}/apply-fixes`, { method: 'POST' })).body;
    assert.equal(d.data.issueDate, '2026-11-05');
    assert.equal(d.data.profileId, C.PROFILE_ID);
    assert.equal(d.data.customizationId, C.CUSTOMIZATION_ID);
    assert.equal(d.data.seller.taxId, SELLER_TRN);
    // The total mismatch is not something a fix may touch.
    assert.equal(d.data.declaredTotals.net, 300);
    assert.equal(d.data.lines[0].declaredTaxAmount, 10);
    assert.equal(d.status, 'VALIDATION_FAILED');
    assert.deepEqual(d.validation.map((m) => m.code), ['AE_NET_TOTAL']);
    assert.ok(!d.allowedActions.includes('apply-fixes'));
    const h = d.history.find((x) => x.event === 'FIXES_APPLIED');
    assert.equal(h.details.fixes.length, 4);
    assert.equal((await t.ui(`/api/documents/${id}/apply-fixes`, { method: 'POST' })).status, 409);
  } finally { t.close(); }
});

// ---- live mode ---------------------------------------------------------------

test('live mode: clear errors when the ASP is not configured or not implemented', async () => {
  const notConfigured = createUaeAspConnector({ mode: 'live', settings: testConfig().connectors.AE });
  await assert.rejects(notConfigured.submit({}), (e) => e.retryable === false && /UAE_ASP_BASE_URL, UAE_ASP_CLIENT_ID, UAE_ASP_CLIENT_SECRET/.test(e.message));

  const configured = createUaeAspConnector({
    mode: 'live',
    settings: testConfig({ UAE_ASP_BASE_URL: 'https://asp.example', UAE_ASP_CLIENT_ID: 'id', UAE_ASP_CLIENT_SECRET: 'test-only' }).connectors.AE,
  });
  await assert.rejects(configured.submit({}), /not implemented/);

  const t = await startTestServer({ AUTHORITY_MODE: 'live' });
  try {
    const ae = (await t.ingest(aeDoc({ docNumber: 'AE-LIVE-1' }))).body.results[0].id;
    const de = (await t.ingest({
      country: 'DE', docType: 'INV', docNumber: 'DE-LIVE-1', issueDate: today, currency: 'EUR',
      seller: { name: 'S', taxId: 'DE123456789', address: { country: 'DE' } }, buyer: { name: 'B', taxId: 'DE987654321' },
      lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 19 }],
    })).body.results[0].id;
    await t.drain();
    for (const id of [ae, de]) {
      const d = (await t.ui(`/api/documents/${id}`)).body;
      assert.equal(d.status, 'ERROR');
      assert.equal(d.attempts, 1, 'configuration errors are not retried');
    }
    assert.match((await t.ui(`/api/documents/${de}`)).body.authority_response.error, /no live connector exists for DE/);
  } finally { t.close(); }
});
