// Excel (.xlsx) batch reader. It checks the whole file first and returns every
// problem it finds. Only a file with no problems is turned into CSV text, which
// then goes through the same ingest path as a CSV upload.
const ExcelJS = require('exceljs');
const { round2 } = require('./model');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_LINES = 10000;      // invoice lines (rows) per file
const MAX_PROBLEMS = 200;     // problems listed before "and N more"

// Optional columns (used by some country packs, e.g. UAE PINT AE). A file may
// leave them out of the header row; the rest of the layout is required.
const OPTIONAL_COLUMNS = [
  'sellerEndpointId', 'sellerLegalId', 'sellerLegalIdType', 'sellerLegalAuthority',
  'buyerEndpointId', 'buyerLegalId', 'buyerLegalIdType', 'buyerLegalAuthority',
  'issueTime', 'dueDate', 'transactionType', 'paymentMeansCode', 'iban', 'bic', 'commodityCode',
];
// Same columns as the CSV layout, in the same order.
const COLUMNS = [
  'sourceDocId', 'country', 'companyCode', 'docType', 'docNumber', 'issueDate', 'currency',
  'sellerName', 'sellerTaxId', 'sellerAddress', 'sellerCity', 'sellerState', 'sellerPostalCode',
  'buyerName', 'buyerTaxId', 'buyerAddress', 'buyerCity', 'buyerState', 'buyerPostalCode',
  'originalDocNumber', 'lineDescription', 'itemCode', 'quantity', 'unit', 'unitPrice', 'discount',
  'taxRate', 'isService', 'vatCategory', 'lineTaxAmount', 'customizationId', 'profileId',
  'taxCurrency', 'taxAmountInTaxCurrency', 'declaredNet', 'declaredTax', 'declaredGross', 'declaredPayable',
  ...OPTIONAL_COLUMNS,
];
// Identifiers and codes: always read as text, so leading zeros and long numbers survive.
const TEXT_COLUMNS = new Set(['sourceDocId', 'companyCode', 'docNumber', 'sellerTaxId', 'buyerTaxId', 'itemCode',
  'originalDocNumber', 'sellerPostalCode', 'buyerPostalCode',
  'sellerEndpointId', 'sellerLegalId', 'sellerLegalIdType', 'sellerLegalAuthority',
  'buyerEndpointId', 'buyerLegalId', 'buyerLegalIdType', 'buyerLegalAuthority',
  'issueTime', 'transactionType', 'paymentMeansCode', 'iban', 'bic', 'commodityCode']);
const DATE_COLUMNS = new Set(['issueDate', 'dueDate']);
const NUMBER_COLUMNS = new Set(['quantity', 'unitPrice', 'discount', 'taxRate', 'lineTaxAmount',
  'taxAmountInTaxCurrency', 'declaredNet', 'declaredTax', 'declaredGross', 'declaredPayable']);
const MONEY_COLUMNS = new Set(['unitPrice', 'discount', 'lineTaxAmount', 'taxAmountInTaxCurrency',
  'declaredNet', 'declaredTax', 'declaredGross', 'declaredPayable']);
const REQUIRED_COLUMNS = ['docNumber', 'country', 'issueDate', 'currency', 'sellerName', 'lineDescription', 'quantity', 'unitPrice'];
const LINE_COLUMNS = new Set(['lineDescription', 'itemCode', 'quantity', 'unit', 'unitPrice', 'discount',
  'taxRate', 'isService', 'vatCategory', 'lineTaxAmount', 'commodityCode']);
const HEADER_COLUMNS = COLUMNS.filter((c) => !LINE_COLUMNS.has(c));
const FORMULA_ERRORS = /^#(N\/A|VALUE!|REF!|DIV\/0!|NUM!|NAME\?|NULL!)$/;

// One line of text for a problem, e.g.
// Sheet 'Invoices', row 12, column 'sellerTaxId': '1.00314E+14' is in scientific notation. Format the column as Text...
function describe(p) {
  const where = [p.sheet != null && `Sheet '${p.sheet}'`, p.row != null && `row ${p.row}`, p.column && `column '${p.column}'`]
    .filter(Boolean).join(', ');
  const value = p.value != null && p.value !== '' ? `'${p.value}' ` : '';
  return `${where ? `${where}: ` : ''}${value}${p.message}${p.fix ? ` ${p.fix}` : ''}`;
}

const isoDate = (d) => d.toISOString().slice(0, 10);
const isoFromSerial = (n) => new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000);
const isRealIsoDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

// Cell value with formulas replaced by their results.
function cellValue(cell) {
  let v = cell.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('formula' in v || 'sharedFormula' in v) {
      v = v.result;
    } else if (Array.isArray(v.richText)) {
      v = v.richText.map((t) => t.text).join('');
    } else if (v.error) {
      return { error: String(v.error) };
    }
  }
  if (typeof v === 'string' && FORMULA_ERRORS.test(v.trim())) return { error: v.trim() };
  if (v && typeof v === 'object' && !(v instanceof Date) && v.error) return { error: String(v.error) };
  return { value: v === undefined ? null : v };
}

const isEmpty = (v) => v === null || (typeof v === 'string' && v.trim() === '');

// Checks an .xlsx file. Returns { ok, problems, summary, csv, sheet }.
async function checkExcel(buffer, { fileName = null } = {}) {
  const problems = [];
  const done = (extra = {}) => {
    const shown = problems.slice(0, MAX_PROBLEMS).map((p) => ({ ...p, text: describe(p) }));
    if (problems.length > MAX_PROBLEMS) shown.push({ message: `…and ${problems.length - MAX_PROBLEMS} more problems.`, text: `…and ${problems.length - MAX_PROBLEMS} more problems.` });
    return { ok: problems.length === 0, problems: shown, ...extra };
  };
  const fileProblem = (message, fix) => { problems.push({ message, fix }); return done(); };

  // ---- file-level checks: type, macros, damage -------------------------------
  if (fileName && /\.(xlsm|xls|xlsb)$/i.test(fileName)) {
    return fileProblem('is not accepted. Only .xlsx files can be uploaded.', 'Save the file as Excel Workbook (.xlsx), without macros.');
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return fileProblem('The file is empty.', 'Choose a file that contains invoice lines.');
  if (buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) === false) {
    if (buffer.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
      return fileProblem('is an old Excel .xls file.', 'Open it in Excel and save it as Excel Workbook (.xlsx).');
    }
    return fileProblem('is not an Excel .xlsx file.', 'Open the file in Excel and save it as Excel Workbook (.xlsx).');
  }
  // A macro-enabled workbook always contains this part; the name is also stored in plain text in the zip index.
  if (buffer.includes('vbaProject.bin')) {
    return fileProblem('contains macros (.xlsm). Macro files are not accepted.', 'Save a copy as Excel Workbook (.xlsx), which cannot contain macros.');
  }

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    return fileProblem('could not be opened as an Excel workbook.', 'The file may be damaged or password-protected. Save it again from Excel.');
  }
  const sheet = wb.worksheets[0];
  if (!sheet) return fileProblem('has no sheets.', 'Put the invoice lines on the first sheet.');
  const sheetName = sheet.name;
  const at = (row, column, value, message, fix) => problems.push({ sheet: sheetName, row, column, value, message, fix });

  // ---- header row ------------------------------------------------------------
  const colIndex = new Map();
  const headerProblems = problems.length;
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const name = String(cell.text ?? '').trim().replace(/^﻿/, '');
    if (!name) return;
    if (colIndex.has(name)) return at(1, name, '', 'appears twice in the header row.', 'Keep one column with this name.');
    if (!COLUMNS.includes(name)) return at(1, name, '', 'is an unknown column.', 'Remove it, or rename it to one of the template columns.');
    colIndex.set(name, colNumber);
  });
  for (const name of COLUMNS) {
    if (!colIndex.has(name) && !OPTIONAL_COLUMNS.includes(name)) at(1, name, '', 'column is missing from the header row.', 'Add it, spelled exactly as in the template (samples/invoices-template.xlsx).');
  }
  if (problems.length > headerProblems) return done();

  // ---- data rows -------------------------------------------------------------
  const dataRows = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber > 1) dataRows.push({ rowNumber, row });
  });
  if (!dataRows.length) return fileProblem('has no invoice lines below the header row.', 'Add one row per invoice line.');
  if (dataRows.length > MAX_LINES) {
    return fileProblem(`has ${dataRows.length} invoice lines; the limit is ${MAX_LINES} per file.`, 'Split the file into smaller files.');
  }

  const records = [];
  for (const { rowNumber, row } of dataRows) {
    const out = {};
    for (const name of COLUMNS) {
      const cell = colIndex.has(name) ? row.getCell(colIndex.get(name)) : null;
      const display = cell ? String(cell.text ?? '').trim() : '';
      const got = cell ? cellValue(cell) : { value: null };
      if (got.error) { at(rowNumber, name, display, `contains the Excel error ${got.error}.`, 'Fix the formula or type the value instead.'); out[name] = ''; continue; }
      const v = got.value;
      if (isEmpty(v)) {
        if (REQUIRED_COLUMNS.includes(name)) at(rowNumber, name, '', 'is empty but required.', 'Fill in this cell.');
        out[name] = '';
        continue;
      }

      if (TEXT_COLUMNS.has(name)) {
        if (typeof v === 'number') {
          at(rowNumber, name, display || String(v), 'is stored as a number, so Excel can drop leading zeros or show scientific notation.', 'Format the column as Text and type the value again.');
          out[name] = ''; continue;
        }
        if (v instanceof Date || typeof v === 'boolean') {
          at(rowNumber, name, display, 'is not text.', 'Format the column as Text and type the value again.');
          out[name] = ''; continue;
        }
        // Tax IDs may be typed with spaces ("100 2345 6780 0003"); the spaces are removed, as the country rules do.
        const s = name.endsWith('TaxId') ? String(v).replace(/\s+/g, '') : String(v).trim();
        if (/^\d+(\.\d+)?E[+-]?\d+$/i.test(s)) {
          at(rowNumber, name, s, 'is in scientific notation and has lost digits.', 'Format the column as Text and type the value again.');
          out[name] = ''; continue;
        }
        out[name] = s;
        continue;
      }

      if (DATE_COLUMNS.has(name)) {
        let iso = null;
        if (v instanceof Date) iso = isoDate(v);
        else if (typeof v === 'number' && v >= 1 && v < 2958466) iso = isoDate(isoFromSerial(v));
        else if (typeof v === 'string' && isRealIsoDate(v.trim())) iso = v.trim();
        if (iso) { out[name] = iso; continue; }
        at(rowNumber, name, display || String(v), 'is not a valid date.', 'Type the date as 2026-11-18, or format the cell as a date.');
        out[name] = ''; continue;
      }

      if (NUMBER_COLUMNS.has(name)) {
        let n = null;
        if (typeof v === 'number') n = v;
        else if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) n = Number(v.trim());
        if (n === null || !Number.isFinite(n)) {
          at(rowNumber, name, display || String(v), 'is not a plain number.', 'Type a number such as 12.50, without currency symbols or text.');
          out[name] = ''; continue;
        }
        out[name] = MONEY_COLUMNS.has(name) ? String(round2(n)) : String(n);
        continue;
      }

      out[name] = v instanceof Date ? isoDate(v) : String(v).trim();
    }

    // Tax registration numbers for UAE sellers must be 15 digits.
    if (out.country === 'AE' && out.sellerTaxId && !/^\d{15}$/.test(out.sellerTaxId)) {
      at(rowNumber, 'sellerTaxId', out.sellerTaxId, 'is not a 15-digit TRN.', 'Format the column as Text and type the 15-digit TRN.');
    }
    records.push({ rowNumber, out });
  }

  // ---- grouping: rows with the same document number form one invoice ----------
  const invoices = new Map();   // key -> { first, header }
  const numberOwner = new Map(); // docNumber -> key
  let prevKey = null;
  for (const { rowNumber, out } of records) {
    if (!out.docNumber) continue;
    const key = [out.country, out.sellerTaxId, out.docType || 'INV', out.docNumber].join('|');
    if (invoices.has(key) && prevKey !== key) {
      at(rowNumber, 'docNumber', out.docNumber, `appears again, not next to its other lines (first at row ${invoices.get(key).first}).`, 'Put all lines of one invoice in consecutive rows.');
    }
    if (!invoices.has(key)) {
      invoices.set(key, { first: rowNumber, header: Object.fromEntries(HEADER_COLUMNS.map((c) => [c, out[c]])) });
    } else {
      const { first, header } = invoices.get(key);
      for (const c of HEADER_COLUMNS) {
        if (out[c] !== header[c]) at(rowNumber, c, out[c], `differs from row ${first} for the same invoice.`, 'Use the same value on every line of one invoice.');
      }
    }
    if (numberOwner.has(out.docNumber) && numberOwner.get(out.docNumber) !== key) {
      at(rowNumber, 'docNumber', out.docNumber, 'is already used by another invoice in this file (duplicate document number).', 'Give each invoice its own document number.');
    }
    numberOwner.set(out.docNumber, key);
    prevKey = key;
  }

  const summary = { invoices: invoices.size, lines: records.length };
  if (problems.length) return done({ sheet: sheetName, summary });

  const quote = (s) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const csv = [COLUMNS.join(','), ...records.map((r) => COLUMNS.map((c) => quote(r.out[c] ?? '')).join(','))].join('\n') + '\n';
  return done({ sheet: sheetName, summary, csv });
}

module.exports = { checkExcel, describe, XLSX_MIME, COLUMNS, OPTIONAL_COLUMNS, TEXT_COLUMNS, DATE_COLUMNS, NUMBER_COLUMNS, MAX_LINES, REQUIRED_COLUMNS };
