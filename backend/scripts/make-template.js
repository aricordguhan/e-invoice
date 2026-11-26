// Generates samples/invoices-template.xlsx: the Excel layout for batch uploads.
// Columns come from src/excel.js, so the template and the checker always agree.
// Run: npm run template:make
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { COLUMNS, REQUIRED_COLUMNS } = require('../src/excel');
const { parseCsv } = require('../src/model');

const TEXT = new Set(['sourceDocId', 'companyCode', 'docNumber', 'sellerTaxId', 'buyerTaxId', 'itemCode',
  'originalDocNumber', 'sellerPostalCode', 'buyerPostalCode']);
const NUMBER = new Set(['quantity', 'unitPrice', 'discount', 'taxRate', 'lineTaxAmount', 'taxAmountInTaxCurrency',
  'declaredNet', 'declaredTax', 'declaredGross', 'declaredPayable']);

async function main() {
  const dir = path.join(__dirname, '..', 'samples');
  const sample = parseCsv(fs.readFileSync(path.join(dir, 'invoices.csv'), 'utf8'))
    .filter((r) => r.country === 'AE' || r.country === 'IN' || r.country === 'DE' || r.country === 'SA');

  const wb = new ExcelJS.Workbook();
  wb.creator = 'eDocument Compliance Manager';
  const ws = wb.addWorksheet('Invoices');
  ws.addRow(COLUMNS);
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  COLUMNS.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    col.width = Math.max(14, c.length + 2);
    // Text columns are formatted as Text, so typed IDs keep their leading zeros.
    if (TEXT.has(c)) col.numFmt = '@';
    if (c === 'issueDate') col.numFmt = 'yyyy-mm-dd';
    if (NUMBER.has(c)) col.numFmt = '0.00';
  });
  for (const r of sample) {
    ws.addRow(COLUMNS.map((c) => {
      const v = r[c] ?? '';
      if (v === '') return null;
      if (NUMBER.has(c) && !Number.isNaN(Number(v))) return Number(v);
      return v; // dates stay as YYYY-MM-DD text, which the checker accepts
    }));
  }

  const help = wb.addWorksheet('Read me');
  help.addRows([
    ['How to fill in this template'],
    ['1. Keep the header row exactly as it is. Each row is one invoice line; rows with the same docNumber form one invoice.'],
    [`2. Required cells: ${REQUIRED_COLUMNS.join(', ')}.`],
    ['3. Dates: type them as 2026-11-18 (a real date cell is also accepted).'],
    ['4. Tax IDs (TRN/TIN) and document numbers: the column is formatted as Text, so type them without changing the format.'],
    ['5. Amounts: plain numbers with a point as the decimal separator, rounded to 2 decimals on import.'],
    ['6. Save as Excel Workbook (.xlsx). Macro files (.xlsm) and old .xls files are not accepted.'],
  ]);
  help.getColumn(1).width = 120;
  help.getRow(1).font = { bold: true };

  const out = path.join(dir, 'invoices-template.xlsx');
  await wb.xlsx.writeFile(out);
  console.log(`wrote ${out} (${sample.length} example lines)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
