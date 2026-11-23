// India: GST e-Invoice via the Invoice Registration Portal (IRP), schema 1.1.
const crypto = require('node:crypto');
const { round2 } = require('../model');

const STATES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
};

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function gstinCheckDigit(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

function isValidGstin(g) {
  return GSTIN_RE.test(g) && STATES[g.slice(0, 2)] !== undefined && gstinCheckDigit(g.slice(0, 14)) === g[14];
}

const stateOf = (party) => (GSTIN_RE.test(party.taxId) ? party.taxId.slice(0, 2) : party.address.state);

// Indian financial year (April-March) of an ISO date, e.g. 2026-11-19 -> "2026-27".
function financialYear(iso) {
  const [y, m] = iso.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

const pack = {
  code: 'IN',
  name: 'India',
  scheme: 'GST e-Invoice (IRP)',
  authority: 'Invoice Registration Portal (NIC/IRP)',
  currency: 'INR',
  taxRates: [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40],
  payloadFormat: 'json',
  cancelWindowHours: 24,

  rules: [
    'Supplier and recipient GSTIN: format, state code and check digit',
    'Document number: 1-16 chars, letters/digits/"/"/"-", must not start with 0, "/" or "-"',
    'HSN/SAC code on every line: 4, 6 or 8 digits; services use SAC (starts with 99)',
    'PIN codes: 6 digits',
    'GST rate must be a notified slab',
    'Place of supply decides CGST+SGST (same state) or IGST (inter-state)',
    'Warning when the document is older than 30 days (IRP time limit for large taxpayers)',
  ],

  validate(doc) {
    const m = [];
    const err = (code, field, message) => m.push({ severity: 'error', code, field, message });
    const warn = (code, field, message) => m.push({ severity: 'warning', code, field, message });

    if (!isValidGstin(doc.seller.taxId)) err('IN_SELLER_GSTIN', 'seller.taxId', `Supplier GSTIN "${doc.seller.taxId}" is invalid (format, state code or check digit)`);
    if (!doc.buyer.taxId) err('IN_BUYER_GSTIN_REQ', 'buyer.taxId', 'Recipient GSTIN is required for B2B e-invoices');
    else if (doc.buyer.taxId !== 'URP' && !isValidGstin(doc.buyer.taxId)) err('IN_BUYER_GSTIN', 'buyer.taxId', `Recipient GSTIN "${doc.buyer.taxId}" is invalid (format, state code or check digit)`);
    if (doc.seller.taxId && doc.seller.taxId === doc.buyer.taxId) err('IN_SAME_GSTIN', 'buyer.taxId', 'Supplier and recipient GSTIN cannot be the same');

    if (doc.docNumber && !/^[A-Za-z1-9][A-Za-z0-9/-]{0,15}$/.test(doc.docNumber)) {
      err('IN_DOCNO', 'docNumber', 'Document number must be 1-16 characters (letters, digits, "/" and "-") and must not start with 0, "/" or "-"');
    }
    if (doc.currency && doc.currency !== 'INR') warn('IN_CURRENCY', 'currency', 'Domestic e-invoices are normally in INR; values will be reported as given');

    for (const [role, p] of [['seller', doc.seller], ['buyer', doc.buyer]]) {
      if (!p.name) err('IN_LGLNM', `${role}.name`, `${role === 'seller' ? 'Supplier' : 'Recipient'} legal name is required`);
      if (!p.address.line1) err('IN_ADDR', `${role}.address.line1`, `${role === 'seller' ? 'Supplier' : 'Recipient'} address line 1 is required`);
      if (!p.address.city) err('IN_LOC', `${role}.address.city`, `${role === 'seller' ? 'Supplier' : 'Recipient'} location (city) is required`);
      if (!/^[1-9][0-9]{5}$/.test(p.address.postalCode)) err('IN_PIN', `${role}.address.postalCode`, `${role === 'seller' ? 'Supplier' : 'Recipient'} PIN code must be 6 digits`);
    }

    doc.lines.forEach((l, i) => {
      if (!/^(\d{4}|\d{6}|\d{8})$/.test(l.itemCode)) err('IN_HSN', `lines[${i}].itemCode`, `Line ${i + 1}: HSN/SAC code must be 4, 6 or 8 digits`);
      else if (l.isService && !l.itemCode.startsWith('99')) err('IN_SAC', `lines[${i}].itemCode`, `Line ${i + 1}: service lines need a SAC code starting with 99`);
    });

    if (doc.issueDate) {
      const ageDays = (Date.now() - Date.parse(doc.issueDate)) / 86400000;
      if (ageDays > 30) warn('IN_30_DAYS', 'issueDate', `Document is ${Math.floor(ageDays)} days old; taxpayers with AATO >= 10 Cr must report within 30 days`);
    }
    return m;
  },

  buildPayload(doc) {
    const intra = stateOf(doc.seller) === stateOf(doc.buyer);
    const [y, mo, d] = doc.issueDate.split('-');
    const items = doc.lines.map((l) => {
      const tax = l.taxAmount;
      return {
        SlNo: String(l.lineNo),
        PrdDesc: l.description,
        IsServc: l.isService ? 'Y' : 'N',
        HsnCd: l.itemCode,
        Qty: l.quantity,
        Unit: l.unit,
        UnitPrice: l.unitPrice,
        TotAmt: round2(l.quantity * l.unitPrice),
        Discount: l.discount,
        AssAmt: l.netAmount,
        GstRt: l.taxRate,
        IgstAmt: intra ? 0 : tax,
        CgstAmt: intra ? round2(tax / 2) : 0,
        SgstAmt: intra ? round2(tax - round2(tax / 2)) : 0,
        TotItemVal: round2(l.netAmount + tax),
      };
    });
    const sum = (k) => round2(items.reduce((s, i) => s + i[k], 0));
    const party = (p, extra = {}) => ({
      Gstin: p.taxId,
      LglNm: p.name,
      ...extra,
      Addr1: p.address.line1,
      Loc: p.address.city,
      Pin: Number(p.address.postalCode),
      Stcd: stateOf(p),
    });
    return JSON.stringify({
      Version: '1.1',
      TranDtls: { TaxSch: 'GST', SupTyp: 'B2B', RegRev: 'N', IgstOnIntra: 'N' },
      DocDtls: { Typ: doc.docType, No: doc.docNumber, Dt: `${d}/${mo}/${y}` },
      SellerDtls: party(doc.seller),
      BuyerDtls: party(doc.buyer, { Pos: stateOf(doc.buyer) }),
      ItemList: items,
      ValDtls: {
        AssVal: sum('AssAmt'),
        CgstVal: sum('CgstAmt'),
        SgstVal: sum('SgstAmt'),
        IgstVal: sum('IgstAmt'),
        TotInvVal: sum('TotItemVal'),
      },
      ...(doc.references.originalDocNumber && {
        RefDtls: { PrecDocDtls: [{ InvNo: doc.references.originalDocNumber, InvDt: doc.references.originalIssueDate || undefined }] },
      }),
    }, null, 2);
  },

  // IRN = SHA-256 of supplier GSTIN, financial year, document type and number.
  documentReference(doc) {
    return crypto.createHash('sha256').update(`${doc.seller.taxId}${financialYear(doc.issueDate)}${doc.docType}${doc.docNumber.toUpperCase()}`).digest('hex');
  },
};

module.exports = { pack, isValidGstin, gstinCheckDigit, financialYear };
