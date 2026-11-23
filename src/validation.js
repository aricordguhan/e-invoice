// Pre-submission validation: rules every document must pass, followed by the
// rules of its country pack. Errors block submission; warnings do not.
const { DOC_TYPES, round2 } = require('./model');
const { getPack } = require('./countries');

const COMMON_RULES = [
  'Country must have a compliance pack',
  'Document type INV, CRN or DBN; credit/debit notes reference the original invoice',
  'Document number, issue date (not in the future) and 3-letter currency are required',
  'Seller name and tax ID are required',
  'At least one line; quantity > 0, unit price >= 0, discount <= line amount',
  'Tax rate must be one of the country\'s rates',
  'Totals sent by the ERP must match the recalculated totals (tolerance 0.01)',
];

function validateDocument(doc) {
  const m = [];
  const err = (code, field, message) => m.push({ severity: 'error', code, field, message });
  const pack = getPack(doc.country);

  if (!pack) err('COUNTRY_UNSUPPORTED', 'country', `No compliance pack for country "${doc.country || '(empty)'}"`);
  if (!DOC_TYPES.includes(doc.docType)) err('DOC_TYPE', 'docType', `Document type must be one of ${DOC_TYPES.join(', ')}`);
  if (!doc.docNumber) err('DOC_NUMBER_REQ', 'docNumber', 'Document number is required');

  if (!/^\d{4}-\d{2}-\d{2}$/.test(doc.issueDate) || Number.isNaN(Date.parse(doc.issueDate))) {
    err('ISSUE_DATE', 'issueDate', 'Issue date must be a valid YYYY-MM-DD date');
  } else if (doc.issueDate > new Date().toISOString().slice(0, 10)) {
    err('ISSUE_DATE_FUTURE', 'issueDate', 'Issue date cannot be in the future');
  }
  if (!/^[A-Z]{3}$/.test(doc.currency)) err('CURRENCY', 'currency', 'Currency must be a 3-letter ISO code');

  if (!doc.seller.name) err('SELLER_NAME', 'seller.name', 'Seller name is required');
  if (!doc.seller.taxId) err('SELLER_TAX_ID', 'seller.taxId', 'Seller tax ID is required');
  if ((doc.docType === 'CRN' || doc.docType === 'DBN') && !doc.references.originalDocNumber) {
    err('ORIGINAL_REF', 'references.originalDocNumber', 'Credit and debit notes must reference the original invoice number');
  }

  if (!doc.lines.length) err('NO_LINES', 'lines', 'Document must have at least one line');
  doc.lines.forEach((l, i) => {
    const f = (k) => `lines[${i}].${k}`;
    if (!l.description) err('LINE_DESC', f('description'), `Line ${i + 1}: description is required`);
    if (!(l.quantity > 0)) err('LINE_QTY', f('quantity'), `Line ${i + 1}: quantity must be greater than 0`);
    if (!(l.unitPrice >= 0)) err('LINE_PRICE', f('unitPrice'), `Line ${i + 1}: unit price must be a number >= 0`);
    if (!(l.discount >= 0) || l.discount > l.quantity * l.unitPrice) err('LINE_DISCOUNT', f('discount'), `Line ${i + 1}: discount must be between 0 and the line amount`);
    if (Number.isNaN(l.taxRate)) err('LINE_TAX_RATE', f('taxRate'), `Line ${i + 1}: tax rate must be a number`);
    else if (pack && !pack.taxRates.includes(l.taxRate)) err('LINE_TAX_RATE', f('taxRate'), `Line ${i + 1}: tax rate ${l.taxRate}% is not valid in ${pack.name} (${pack.taxRates.join(', ')})`);
  });

  if (doc.declaredTotals) {
    for (const k of ['net', 'tax', 'gross']) {
      const declared = doc.declaredTotals[k];
      if (Number.isFinite(declared) && Math.abs(round2(declared) - doc.totals[k]) > 0.01) {
        err('TOTAL_MISMATCH', `totals.${k}`, `Declared ${k} total ${declared} does not match the calculated ${doc.totals[k]}`);
      }
    }
  }

  if (!pack) return m;
  // A pack may replace common rules it checks itself in more detail, so the
  // same problem is not reported twice.
  const replaced = new Set(pack.replacesCommonRules || []);
  return [...m.filter((x) => !replaced.has(x.code)), ...pack.validate(doc)];
}

const hasErrors = (messages) => messages.some((x) => x.severity === 'error');

module.exports = { validateDocument, hasErrors, COMMON_RULES };
