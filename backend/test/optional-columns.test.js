const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { csvToDocuments, normalizeDocument } = require('../src/model');
const { getPack } = require('../src/countries');
const { checkExcel, COLUMNS, OPTIONAL_COLUMNS } = require('../src/excel');
const C = require('../src/countries/ae-config');

const TODAY = '2026-11-30';

// One UAE invoice line with every optional column filled in.
const FULL = {
  sourceDocId: 'OPT-1', country: 'AE', companyCode: '6000', docType: 'INV', docNumber: 'AE-OPT-1', issueDate: TODAY, currency: 'AED',
  customizationId: C.CUSTOMIZATION_ID, profileId: C.PROFILE_ID,
  sellerName: 'Seller FZ-LLC', sellerTaxId: '100234567800003', sellerAddress: 'Office 1203 SZR', sellerCity: 'Dubai',
  sellerEndpointId: '1234567890', sellerLegalId: 'CN-778899', sellerLegalIdType: 'TL', sellerLegalAuthority: 'DED',
  buyerName: 'Buyer LLC', buyerTaxId: '100987654300003', buyerAddress: 'Corniche', buyerCity: 'Abu Dhabi',
  buyerEndpointId: '0987654321', buyerLegalId: 'CN-112233', buyerLegalIdType: 'TL', buyerLegalAuthority: 'DED',
  issueTime: '10:30:00', dueDate: '2026-12-30', transactionType: 'B2B',
  lineDescription: 'Machine', itemCode: 'M-1', commodityCode: '84818090', quantity: '2', unit: 'NOS', unitPrice: '100', taxRate: '5', vatCategory: 'S',
  paymentMeansCode: '30', iban: 'AE070331234567890123456', bic: 'ABCDAEAD',
};

const csvOf = (rows, headers = COLUMNS) => [headers.join(','), ...rows.map((r) => headers.map((h) => r[h] ?? '').join(','))].join('\n') + '\n';

test('CSV: the optional columns reach the document (party IDs, times, payment, commodity code)', () => {
  const [doc] = csvToDocuments(csvOf([FULL]));
  const nd = normalizeDocument(doc);
  assert.equal(nd.seller.endpointId, '1234567890');
  assert.equal(nd.seller.legalId, 'CN-778899');
  assert.equal(nd.seller.legalIdType, 'TL');
  assert.equal(nd.seller.legalAuthority, 'DED');
  assert.equal(nd.buyer.endpointId, '0987654321');
  assert.equal(nd.issueTime, '10:30:00');
  assert.equal(nd.dueDate, '2026-12-30');
  assert.equal(nd.transactionType, 'B2B');
  assert.deepEqual(nd.payment, { meansCode: '30', iban: 'AE070331234567890123456', bic: 'ABCDAEAD' });
  assert.equal(nd.lines[0].commodityCode, '84818090');
});

test('CSV: a file without the optional columns still reads, with those fields empty', () => {
  const required = COLUMNS.filter((c) => !OPTIONAL_COLUMNS.includes(c));
  const [doc] = csvToDocuments(csvOf([FULL], required));
  const nd = normalizeDocument(doc);
  assert.equal(nd.seller.endpointId, '');
  assert.equal(nd.payment, null);
  assert.equal(nd.dueDate, '');
});

test('UAE XML carries the optional fields: endpoint, issue time, due date, payment means and IBAN', () => {
  const [doc] = csvToDocuments(csvOf([FULL]));
  const xml = getPack('AE').buildPayload(normalizeDocument(doc));
  assert.match(xml, /<cbc:EndpointID schemeID="[^"]+">1234567890<\/cbc:EndpointID>/);
  assert.match(xml, /<cbc:IssueTime>10:30:00<\/cbc:IssueTime>/);
  assert.match(xml, /<cbc:DueDate>2026-12-30<\/cbc:DueDate>/);
  assert.match(xml, /<cbc:PaymentMeansCode>30<\/cbc:PaymentMeansCode>/);
  assert.ok(xml.includes('AE070331234567890123456'), 'IBAN missing from the XML');
});

test('CSV: several lines of one invoice keep their own commodity codes', () => {
  const second = { ...FULL, lineDescription: 'Freight', itemCode: 'F-1', commodityCode: '49019900', quantity: '1', unitPrice: '50' };
  const [doc] = csvToDocuments(csvOf([FULL, second]));
  assert.deepEqual(doc.lines.map((l) => l.commodityCode), ['84818090', '49019900']);
});

// ---- Excel ----------------------------------------------------------------------

async function workbook(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Invoices');
  ws.addRow(headers);
  for (const r of rows) ws.addRow(headers.map((h) => r[h] ?? null));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('Excel: a workbook without the optional columns is still accepted (existing templates keep working)', async () => {
  const required = COLUMNS.filter((c) => !OPTIONAL_COLUMNS.includes(c));
  const file = await workbook(required, [{ ...FULL }]);
  const check = await checkExcel(file);
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.ok(check.csv.split('\n')[0].includes('sellerEndpointId'), 'the output keeps the full layout');
});

test('Excel: optional columns are read; IBAN typed as a number is refused (it could lose digits)', async () => {
  const good = await checkExcel(await workbook(COLUMNS, [{ ...FULL }]));
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  assert.ok(good.csv.includes('1234567890'));

  const bad = await checkExcel(await workbook(COLUMNS, [{ ...FULL, iban: 70331234567890123456 }]));
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => p.column === 'iban'), 'the iban problem is not reported against the iban column');
});

test('Excel: a missing required column is still an error', async () => {
  const headers = COLUMNS.filter((c) => c !== 'docNumber');
  const check = await checkExcel(await workbook(headers, [{ ...FULL }]));
  assert.equal(check.ok, false);
  assert.ok(check.problems.some((p) => p.column === 'docNumber' && /missing/.test(p.message)));
});

test('the template and the sample CSV carry the optional columns', () => {
  const samples = path.join(__dirname, '..', 'samples');
  const header = fs.readFileSync(path.join(samples, 'invoices.csv'), 'utf8').split(/\r?\n/)[0].split(',');
  for (const c of OPTIONAL_COLUMNS) assert.ok(header.includes(c), `sample CSV lacks ${c}`);
});
