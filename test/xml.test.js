const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseXml, xmlToDocuments, XmlError } = require('../src/xml-import');
const { normalizeDocument } = require('../src/model');
const { validateDocument } = require('../src/validation');
const { getPack } = require('../src/countries');
const C = require('../src/countries/ae-config');
const { startTestServer, TEST_ENV } = require('./helpers');

const today = new Date().toISOString().slice(0, 10);
const aeDoc = (over = {}) => ({
  country: 'AE', docType: 'INV', docNumber: 'AE-X-1', issueDate: today, currency: 'AED',
  customizationId: C.CUSTOMIZATION_ID, profileId: C.PROFILE_ID,
  seller: { name: 'Seller FZ-LLC', taxId: '100234567800003', address: { line1: 'SZR', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer LLC', taxId: '100987654300003', address: { line1: 'Corniche', city: 'Abu Dhabi', country: 'AE' } },
  lines: [
    { description: 'Machine', quantity: 2, unitPrice: 100, taxRate: 5, vatCategory: 'S', declaredTaxAmount: 10 },
    { description: 'Export freight', quantity: 1, unitPrice: 50, taxRate: 0, vatCategory: 'Z' },
  ],
  declaredTotals: { net: 250, tax: 10, gross: 260, payable: 260 },
  ...over,
});
const deDoc = (over = {}) => ({
  country: 'DE', docType: 'INV', docNumber: 'DE-X-1', issueDate: today, currency: 'EUR',
  seller: { name: 'Aricord GmbH', taxId: 'DE123456789', address: { line1: 'Hauptstrasse 1', city: 'Berlin', postalCode: '10115', country: 'DE' } },
  buyer: { name: 'Bau AG', taxId: 'DE987654321', address: { line1: 'Leopoldstr 5', city: 'Muenchen', postalCode: '80802', country: 'DE' } },
  lines: [{ description: 'Consulting', itemCode: 'SVC-01', quantity: 16, unit: 'HUR', unitPrice: 120, taxRate: 19 }],
  ...over,
});
// The UBL the app itself would send, read back in.
const roundTrip = (doc) => {
  const xml = getPack(doc.country).buildPayload(normalizeDocument(doc));
  const [back] = xmlToDocuments(xml);
  return normalizeDocument(back);
};
const errors = (doc) => validateDocument(doc).filter((m) => m.severity === 'error');

// ---- XML reader -----------------------------------------------------------------

test('XML reader: namespaces, attributes, entities, CDATA and comments', () => {
  const root = parseXml('﻿<?xml version="1.0"?><!-- c --><a:Root xmlns:a="urn:x"><a:B k=\'v&amp;w\'>x &lt; y &#38; &#x41;</a:B><C><![CDATA[<raw>]]></C><D/></a:Root>');
  assert.equal(root.name, 'Root');
  assert.equal(root.children[0].attrs.k, 'v&w');
  assert.equal(root.children[0].text, 'x < y & A');
  assert.equal(root.children[1].text, '<raw>');
  assert.equal(root.children[2].name, 'D');
});

test('XML reader refuses DOCTYPE (no entity expansion) and malformed XML', () => {
  assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY e "boom">]><x>&e;</x>'), /DOCTYPE/);
  assert.throws(() => parseXml('<a><b></a>'), XmlError);
  assert.throws(() => parseXml('<a>'), /not closed/);
  assert.throws(() => parseXml('<a/><b/>'), /More than one root/);
  assert.throws(() => parseXml('<a>&nbsp;</a>'), /Unknown entity/);
  assert.throws(() => xmlToDocuments('<Order><ID>1</ID></Order>'), /No UBL Invoice/);
});

// ---- UBL mapping ----------------------------------------------------------------

test('UAE (PINT AE) invoice round-trips through UBL and still validates', () => {
  const d = roundTrip(aeDoc());
  assert.equal(d.country, 'AE');
  assert.equal(d.docNumber, 'AE-X-1');
  assert.equal(d.customizationId, C.CUSTOMIZATION_ID);
  assert.equal(d.seller.taxId, '100234567800003');
  assert.deepEqual(d.lines.map((l) => [l.description, l.quantity, l.unitPrice, l.taxRate, l.vatCategory]), [['Machine', 2, 100, 5, 'S'], ['Export freight', 1, 50, 0, 'Z']]);
  assert.deepEqual(d.declaredTotals, { net: 250, tax: 10, gross: 260, payable: 260 });
  assert.deepEqual(errors(d), []);
});

test('UAE foreign-currency invoice keeps the tax currency amount', () => {
  const d = roundTrip(aeDoc({ currency: 'USD', taxCurrency: 'AED', taxAmountInTaxCurrency: 36.73 }));
  assert.equal(d.currency, 'USD');
  assert.equal(d.taxCurrency, 'AED');
  assert.equal(d.taxAmountInTaxCurrency, 36.73);
  assert.equal(d.declaredTotals.tax, 10, 'document-currency VAT total, not the AED one');
  assert.deepEqual(errors(d), []);
});

test('credit notes: UBL CreditNote root, and ZATCA-style Invoice with type code 381', () => {
  const crn = roundTrip(aeDoc({ docType: 'CRN', docNumber: 'AE-CN-1', references: { originalDocNumber: 'AE-X-1', originalIssueDate: today } }));
  assert.equal(crn.docType, 'CRN');
  assert.equal(crn.references.originalDocNumber, 'AE-X-1');
  assert.equal(crn.references.originalIssueDate, today);
  assert.deepEqual(errors(crn), []);

  const zatca = xmlToDocuments('<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cbc="c"><cbc:ID>SA-1</cbc:ID><cbc:InvoiceTypeCode name="0100000">381</cbc:InvoiceTypeCode></Invoice>');
  assert.equal(zatca[0].docType, 'CRN');
  assert.equal(xmlToDocuments('<DebitNote><ID>D-1</ID></DebitNote>')[0].docType, 'DBN');
});

test('Peppol (DE) invoice round-trips and validates', () => {
  const d = roundTrip(deDoc());
  assert.equal(d.country, 'DE');
  assert.equal(d.lines[0].unit, 'HUR');
  assert.equal(d.lines[0].itemCode, 'SVC-01');
  assert.deepEqual(d.totals, { net: 1920, tax: 364.8, gross: 2284.8 });
  assert.deepEqual(errors(d), []);
});

test('line allowances and price base quantity map to discount and unit price', () => {
  const [doc] = xmlToDocuments(`<Invoice xmlns:cbc="c" xmlns:cac="a"><cbc:ID>X</cbc:ID>
    <cac:InvoiceLine><cbc:InvoicedQuantity unitCode="C62">10</cbc:InvoicedQuantity><cbc:LineExtensionAmount>90.00</cbc:LineExtensionAmount>
      <cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:Amount>10.00</cbc:Amount></cac:AllowanceCharge>
      <cac:Item><cbc:Name>Bolt</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>19</cbc:Percent></cac:ClassifiedTaxCategory></cac:Item>
      <cac:Price><cbc:PriceAmount>100.00</cbc:PriceAmount><cbc:BaseQuantity>10</cbc:BaseQuantity></cac:Price></cac:InvoiceLine></Invoice>`);
  const l = normalizeDocument(doc).lines[0];
  assert.deepEqual([l.quantity, l.unitPrice, l.discount, l.netAmount, l.unit], [10, 10, 10, 90, 'C62']);
});

test('a wrapper element can hold several UBL documents; the sample file reads cleanly', () => {
  const strip = (x) => x.replace(/^<\?xml[^>]*\?>\s*/, '');
  const xml = `<Batch>${strip(getPack('AE').buildPayload(normalizeDocument(aeDoc())))}${strip(getPack('DE').buildPayload(normalizeDocument(deDoc())))}</Batch>`;
  assert.deepEqual(xmlToDocuments(xml).map((d) => d.docNumber), ['AE-X-1', 'DE-X-1']);

  const sample = path.join(__dirname, '..', 'samples', 'invoices.xml');
  if (fs.existsSync(sample)) {
    for (const d of xmlToDocuments(fs.readFileSync(sample, 'utf8'))) assert.deepEqual(errors(normalizeDocument(d)), [], d.docNumber);
  }
});

// ---- HTTP -----------------------------------------------------------------------

let t;
test.before(async () => {
  t = await startTestServer();
  t.db.prepare('UPDATE source_systems SET auto_submit = 0').run();
});
test.after(() => t.close());

test('UI: XML batch upload', async () => {
  const xml = getPack('AE').buildPayload(normalizeDocument(aeDoc({ docNumber: 'AE-UI-XML-1' })));
  const r = await t.ui('/api/batches', { method: 'POST', body: JSON.stringify({ sourceSystem: 'ORACLE-EBS', fileName: 'inv.xml', format: 'xml', content: xml }) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.results.map((x) => [x.docNumber, x.status]), [['AE-UI-XML-1', 'READY']]);
  assert.equal(t.db.prepare('SELECT format FROM batches WHERE id = ?').get(r.body.batchId).format, 'xml');

  const bad = await t.ui('/api/batches', { method: 'POST', body: JSON.stringify({ sourceSystem: 'ORACLE-EBS', fileName: 'x.xml', format: 'xml', content: '<Invoice><ID>1</Invoice>' }) });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not a readable UBL XML/);
});

test('API: POST application/xml', async () => {
  const xml = getPack('DE').buildPayload(normalizeDocument(deDoc({ docNumber: 'DE-API-XML-1' })));
  const res = await fetch(`${t.base}/api/v1/documents`, {
    method: 'POST', headers: { 'X-API-Key': TEST_ENV.API_KEY_SAP_S4_PROD, 'Content-Type': 'application/xml' }, body: xml,
  });
  const body = await res.json();
  assert.equal(res.status, 202, JSON.stringify(body));
  assert.equal(body.results[0].docNumber, 'DE-API-XML-1');
  assert.equal(body.results[0].ok, true);
});
