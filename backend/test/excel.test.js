const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { checkExcel, COLUMNS, XLSX_MIME, MAX_LINES } = require('../src/excel');
const { startTestServer, TEST_ENV } = require('./helpers');

// Builds an .xlsx buffer. rows are objects keyed by column name.
async function workbook(rows, { headers = COLUMNS, sheetName = 'Invoices', setup } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.addRow(headers);
  for (const r of rows) ws.addRow(headers.map((h) => (r[h] === undefined ? null : r[h])));
  if (setup) setup(ws);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const line = (over = {}) => ({
  sourceDocId: '9000001', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'INV-0001',
  issueDate: '2026-11-18', currency: 'INR', sellerName: 'Seller Ltd', sellerTaxId: '27AAPFU0939F1Z5',
  buyerName: 'Buyer Ltd', buyerTaxId: '29AAGCB7383J1Z4', lineDescription: 'Valve', quantity: 2,
  unitPrice: 100, taxRate: 18, declaredNet: 200, declaredTax: 36, declaredGross: 236, ...over,
});

test('a good file passes and is converted to the CSV layout', async () => {
  const buf = await workbook([
    line(),
    line({ lineDescription: 'Pipe', quantity: 1, unitPrice: 10.456 }),
  ]);
  const r = await checkExcel(buf, { fileName: 'invoices.xlsx' });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(r.summary, { invoices: 1, lines: 2 });
  const [header, first, second] = r.csv.trim().split('\n');
  assert.equal(header, COLUMNS.join(','));
  assert.ok(first.includes('INV-0001'));
  assert.ok(second.includes(',10.46,'), 'amounts are rounded to 2 decimals');
});

test('wrong headers are reported by column name, before any row checks', async () => {
  const headers = COLUMNS.filter((c) => c !== 'sellerName').map((c) => (c === 'buyerName' ? 'buyer' : c));
  const buf = await workbook([line()], { headers });
  const r = await checkExcel(buf);
  assert.equal(r.ok, false);
  const texts = r.problems.map((p) => p.text);
  assert.ok(texts.some((t) => t.includes("Sheet 'Invoices', row 1, column 'sellerName': column is missing from the header row")), texts.join('\n'));
  assert.ok(texts.some((t) => t.includes("column 'buyer': is an unknown column")), texts.join('\n'));
});

test('a TRN stored as a number is refused with the fix in the message', async () => {
  const buf = await workbook([line({ country: 'AE', currency: 'AED', sellerTaxId: 100314157700003, customizationId: 'x' })]);
  const r = await checkExcel(buf);
  assert.equal(r.ok, false);
  const p = r.problems.find((x) => x.column === 'sellerTaxId');
  assert.ok(p, 'sellerTaxId problem reported');
  assert.equal(p.row, 2);
  assert.match(p.text, /Sheet 'Invoices', row 2, column 'sellerTaxId': .* stored as a number/);
  assert.match(p.text, /Format the column as Text/);
});

test('a TRN in scientific notation text is refused', async () => {
  const buf = await workbook([line({ country: 'AE', currency: 'AED', sellerTaxId: '1.00314E+14' })]);
  const r = await checkExcel(buf);
  assert.ok(r.problems.some((p) => p.column === 'sellerTaxId' && /scientific notation/.test(p.text)), JSON.stringify(r.problems));
});

test('a UAE TRN typed with spaces is accepted and cleaned', async () => {
  const buf = await workbook([line({ country: 'AE', currency: 'AED', sellerTaxId: '100 2345 6780 0003' })]);
  const r = await checkExcel(buf);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.ok(r.csv.includes('100234567800003'));
});

test('leading zeros in text IDs are kept', async () => {
  const buf = await workbook([line({ docNumber: '000123', sellerTaxId: '0123456789' })]);
  const r = await checkExcel(buf);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.ok(r.csv.includes(',000123,'));
  assert.ok(r.csv.includes(',0123456789,'));
});

test('Excel date serials and real dates become YYYY-MM-DD', async () => {
  const serial = await workbook([line({ docNumber: 'A-1', issueDate: 46000 })]);
  const real = await workbook([line({ docNumber: 'A-2', issueDate: new Date(Date.UTC(2026, 10, 18)) })]);
  const a = await checkExcel(serial);
  const b = await checkExcel(real);
  assert.equal(a.ok, true, JSON.stringify(a.problems));
  assert.equal(b.ok, true, JSON.stringify(b.problems));
  assert.ok(a.csv.includes(',2025-12-09,'), a.csv);   // serial 46000
  assert.ok(b.csv.includes(',2026-11-18,'), b.csv);
});

test('a bad date is reported with the expected format', async () => {
  const r = await checkExcel(await workbook([line({ issueDate: '18/11/2026' })]));
  assert.ok(r.problems.some((p) => p.column === 'issueDate' && /YYYY|2026-11-18/.test(p.text)), JSON.stringify(r.problems));
});

test('formula results are used, and an Excel error is reported', async () => {
  const buf = await workbook([line({ quantity: 'x', unitPrice: 'x' })], {
    setup: (ws) => {
      // COLUMNS: quantity is column W, unitPrice is column Y.
      ws.getCell('W2').value = { formula: 'ROUND(1+1,0)', result: 2 };      // quantity: formula result 2
      ws.getCell('Y2').value = { formula: '1/0', result: '#DIV/0!' };       // unitPrice: Excel error
    },
  });
  const r = await checkExcel(buf);
  assert.ok(r.problems.some((p) => p.column === 'unitPrice' && /#DIV\/0!/.test(p.text)), JSON.stringify(r.problems));
  assert.ok(!r.problems.some((p) => p.column === 'quantity'), 'formula result 2 is accepted');
});

test('an empty file and a header-only file are refused', async () => {
  const empty = await checkExcel(Buffer.alloc(0));
  assert.equal(empty.ok, false);
  assert.match(empty.problems[0].text, /empty/);
  const headerOnly = await checkExcel(await workbook([]));
  assert.equal(headerOnly.ok, false);
  assert.match(headerOnly.problems[0].text, /no invoice lines/);
});

test('an empty required cell is reported with its row and column', async () => {
  const r = await checkExcel(await workbook([line({ lineDescription: '' })]));
  assert.ok(r.problems.some((p) => p.row === 2 && p.column === 'lineDescription' && /empty but required/.test(p.text)));
});

test('duplicate document numbers and inconsistent invoice headers are reported', async () => {
  const dup = await checkExcel(await workbook([
    line({ docNumber: 'X-1', sellerTaxId: '27AAPFU0939F1Z5' }),
    line({ docNumber: 'X-2' }),
    line({ docNumber: 'X-1', sellerTaxId: '29AAGCB7383J1Z4', sellerName: 'Other' }),
  ]));
  assert.ok(dup.problems.some((p) => /duplicate document number/.test(p.text)), JSON.stringify(dup.problems));

  const split = await checkExcel(await workbook([
    line({ docNumber: 'Y-1' }), line({ docNumber: 'Y-2' }), line({ docNumber: 'Y-1', lineDescription: 'again' }),
  ]));
  assert.ok(split.problems.some((p) => /not next to its other lines/.test(p.text)), JSON.stringify(split.problems));

  const conflict = await checkExcel(await workbook([
    line({ docNumber: 'Z-1', issueDate: '2026-11-18' }), line({ docNumber: 'Z-1', issueDate: '2026-11-19' }),
  ]));
  assert.ok(conflict.problems.some((p) => p.column === 'issueDate' && /differs from row 2/.test(p.text)), JSON.stringify(conflict.problems));
});

test('a macro-enabled file is rejected', async () => {
  const good = await workbook([line()]);
  const macro = await checkExcel(Buffer.concat([good, Buffer.from('xl/vbaProject.bin')]));
  assert.equal(macro.ok, false);
  assert.match(macro.problems[0].text, /macros/);
  const byName = await checkExcel(good, { fileName: 'invoices.xlsm' });
  assert.equal(byName.ok, false);
  assert.match(byName.problems[0].text, /not accepted/);
});

test('an old .xls file (OLE format) is rejected with the fix', async () => {
  const r = await checkExcel(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]));
  assert.equal(r.ok, false);
  assert.match(r.problems[0].text, /old Excel \.xls/);
});

test('too many lines are refused', async () => {
  const rows = Array.from({ length: MAX_LINES + 1 }, (_, i) => line({ docNumber: `B-${i}` }));
  const r = await checkExcel(await workbook(rows));
  assert.equal(r.ok, false);
  assert.match(r.problems[0].text, new RegExp(`limit is ${MAX_LINES}`));
});

test('the generated template passes the checker', async () => {
  const file = path.join(__dirname, '..', 'samples', 'invoices-template.xlsx');
  assert.ok(fs.existsSync(file), 'run npm run template:make first');
  const r = await checkExcel(fs.readFileSync(file));
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.ok(r.summary.lines > 0);
});

test('API: .xlsx is imported when clean, and refused with 422 when not', async () => {
  const t = await startTestServer();
  try {
    const good = await workbook([line({ docNumber: 'API-XLS-1' })]);
    const ok = await fetch(`${t.base}/api/v1/documents`, {
      method: 'POST', headers: { 'X-API-Key': TEST_ENV.API_KEY_SAP_S4_PROD, 'Content-Type': XLSX_MIME }, body: good,
    });
    const okBody = await ok.json();
    assert.equal(ok.status, 202, JSON.stringify(okBody));
    assert.equal(okBody.results[0].docNumber, 'API-XLS-1');

    const bad = await workbook([line({ docNumber: 'API-XLS-2', sellerTaxId: 100314157700003 })]);
    const refused = await fetch(`${t.base}/api/v1/documents`, {
      method: 'POST', headers: { 'X-API-Key': TEST_ENV.API_KEY_SAP_S4_PROD, 'Content-Type': XLSX_MIME }, body: bad,
    });
    const refusedBody = await refused.json();
    assert.equal(refused.status, 422);
    assert.ok(refusedBody.problems.some((p) => p.column === 'sellerTaxId' && /Format the column as Text/.test(p.text)));

    const macroType = await fetch(`${t.base}/api/v1/documents`, {
      method: 'POST', headers: { 'X-API-Key': TEST_ENV.API_KEY_SAP_S4_PROD, 'Content-Type': 'application/vnd.ms-excel.sheet.macroEnabled.12' }, body: good,
    });
    assert.equal(macroType.status, 415);

    const noKey = await fetch(`${t.base}/api/v1/documents`, { method: 'POST', headers: { 'X-API-Key': 'wrong', 'Content-Type': XLSX_MIME }, body: good });
    assert.equal(noKey.status, 401);
  } finally {
    t.close();
  }
});

test('UI: the Ingest upload accepts a clean file and returns the summary; problems give 422', async () => {
  const t = await startTestServer();
  try {
    const url = `${t.base}/api/batches/xlsx`;
    const headers = { Cookie: t.cookie, 'X-Requested-With': 'edoc-ui', 'Content-Type': XLSX_MIME, 'X-Source-System': 'SAP-S4-PROD', 'X-File-Name': encodeURIComponent('ui.xlsx') };
    const good = await fetch(url, { method: 'POST', headers, body: await workbook([line({ docNumber: 'UI-1' })]) });
    const body = await good.json();
    assert.equal(good.status, 200, JSON.stringify(body));
    assert.deepEqual(body.check, { invoices: 1, lines: 1 });

    const bad = await fetch(url, { method: 'POST', headers, body: await workbook([line({ docNumber: 'UI-2', issueDate: 'soon' })]) });
    assert.equal(bad.status, 422);
    assert.ok((await bad.json()).problems[0].text.includes("column 'issueDate'"));

    const noCsrf = await fetch(url, { method: 'POST', headers: { ...headers, 'X-Requested-With': undefined }, body: await workbook([line()]) });
    assert.equal(noCsrf.status, 403);
  } finally {
    t.close();
  }
});
