// Kenya: KRA eTIMS (electronic Tax Invoice Management System).
const crypto = require('node:crypto');
const { round2 } = require('../model');

const PIN_RE = /^[AP]\d{9}[A-Z]$/;
// eTIMS tax types: A exempt, B 16% standard, C 0% zero-rated, E 8%.
const TAX_TYPE = { 16: 'B', 8: 'E', 0: 'C' };

const pack = {
  code: 'KE',
  name: 'Kenya',
  scheme: 'KRA eTIMS',
  authority: 'Kenya Revenue Authority (KRA)',
  currency: 'KES',
  taxRates: [0, 8, 16],
  payloadFormat: 'json',
  cancelWindowHours: 0, // eTIMS reverses invoices through credit notes

  rules: [
    'Seller KRA PIN: letter A or P, 9 digits, check letter (e.g. P051234567X)',
    'Buyer KRA PIN, when given, must have the same format',
    'VAT rate 16% (B), 8% (E) or 0% (C)',
    'Item classification code required on every line',
    'Credit notes must reference the original invoice number',
  ],

  validate(doc) {
    const m = [];
    const err = (code, field, message) => m.push({ severity: 'error', code, field, message });
    if (!PIN_RE.test(doc.seller.taxId)) err('KE_SELLER_PIN', 'seller.taxId', 'Seller KRA PIN must look like P051234567X');
    if (doc.buyer.taxId && !PIN_RE.test(doc.buyer.taxId)) err('KE_BUYER_PIN', 'buyer.taxId', 'Buyer KRA PIN must look like P051234567X');
    doc.lines.forEach((l, i) => {
      if (!l.itemCode) err('KE_ITEM_CLS', `lines[${i}].itemCode`, `Line ${i + 1}: item classification code is required`);
    });
    if (doc.currency && doc.currency !== 'KES') m.push({ severity: 'warning', code: 'KE_CURRENCY', field: 'currency', message: 'eTIMS reports in KES; a conversion rate will be needed' });
    return m;
  },

  buildPayload(doc) {
    const byType = {};
    for (const l of doc.lines) {
      const t = TAX_TYPE[l.taxRate] || 'A';
      byType[t] = byType[t] || { taxbl: 0, tax: 0 };
      byType[t].taxbl += l.netAmount;
      byType[t].tax += l.taxAmount;
    }
    const total = (t, k) => round2(byType[t]?.[k] || 0);
    return JSON.stringify({
      tin: doc.seller.taxId,
      invcNo: doc.docNumber,
      orgInvcNo: doc.references.originalDocNumber || null,
      rcptTyCd: doc.docType === 'CRN' ? 'R' : 'S',
      salesTyCd: 'N',
      custTin: doc.buyer.taxId || null,
      custNm: doc.buyer.name,
      salesDt: doc.issueDate.replace(/-/g, ''),
      totItemCnt: doc.lines.length,
      taxblAmtA: total('A', 'taxbl'), taxblAmtB: total('B', 'taxbl'), taxblAmtC: total('C', 'taxbl'), taxblAmtE: total('E', 'taxbl'),
      taxRtA: 0, taxRtB: 16, taxRtC: 0, taxRtE: 8,
      taxAmtA: total('A', 'tax'), taxAmtB: total('B', 'tax'), taxAmtC: total('C', 'tax'), taxAmtE: total('E', 'tax'),
      totTaxblAmt: doc.totals.net,
      totTaxAmt: doc.totals.tax,
      totAmt: doc.totals.gross,
      itemList: doc.lines.map((l) => ({
        itemSeq: l.lineNo,
        itemClsCd: l.itemCode,
        itemNm: l.description,
        qty: l.quantity,
        qtyUnitCd: l.unit,
        prc: l.unitPrice,
        dcAmt: l.discount,
        taxTyCd: TAX_TYPE[l.taxRate] || 'A',
        taxblAmt: l.netAmount,
        taxAmt: l.taxAmount,
        totAmt: round2(l.netAmount + l.taxAmount),
      })),
    }, null, 2);
  },

  documentReference(doc) {
    return `KRA${crypto.createHash('sha1').update(`${doc.seller.taxId}${doc.docType}${doc.docNumber}`).digest('hex').slice(0, 16).toUpperCase()}`;
  },
};

module.exports = { pack };
