// Saudi Arabia: ZATCA FATOORA phase 2 (UBL 2.1, standard tax invoices / clearance).
const crypto = require('node:crypto');
const { buildUbl } = require('./ubl');

const VAT_RE = /^3\d{13}3$/;
const TYPE_CODES = { INV: 388, CRN: 381, DBN: 383 };

const pack = {
  code: 'SA',
  name: 'Saudi Arabia',
  scheme: 'ZATCA FATOORA (Phase 2)',
  authority: 'Zakat, Tax and Customs Authority (ZATCA)',
  currency: 'SAR',
  taxRates: [0, 15],
  payloadFormat: 'xml',
  cancelWindowHours: 0, // cleared invoices are corrected with a credit note, not cancelled

  rules: [
    'Seller VAT number: 15 digits, starting and ending with 3',
    'Buyer VAT number required for standard (B2B) tax invoices',
    'VAT rate 15% (standard) or 0% (zero-rated/exempt)',
    'Credit and debit notes must reference the original invoice',
    'Seller address requires street, city and 5-digit postal code',
  ],

  validate(doc) {
    const m = [];
    const err = (code, field, message) => m.push({ severity: 'error', code, field, message });
    if (!VAT_RE.test(doc.seller.taxId)) err('SA_SELLER_VAT', 'seller.taxId', 'Seller VAT number must be 15 digits starting and ending with 3');
    if (!doc.buyer.taxId) err('SA_BUYER_VAT_REQ', 'buyer.taxId', 'Buyer VAT number is required for standard tax invoices');
    else if (doc.buyer.address.country === 'SA' || !doc.buyer.address.country) {
      if (!VAT_RE.test(doc.buyer.taxId)) err('SA_BUYER_VAT', 'buyer.taxId', 'Buyer VAT number must be 15 digits starting and ending with 3');
    }
    if (!doc.seller.address.line1 || !doc.seller.address.city) err('SA_SELLER_ADDR', 'seller.address', 'Seller street and city are required');
    if (!/^\d{5}$/.test(doc.seller.address.postalCode)) err('SA_POSTAL', 'seller.address.postalCode', 'Seller postal code must be 5 digits');
    if (!doc.buyer.name) err('SA_BUYER_NAME', 'buyer.name', 'Buyer name is required');
    return m;
  },

  buildPayload(doc) {
    const uuid = crypto.createHash('md5').update(`${doc.seller.taxId}|${doc.docType}|${doc.docNumber}`).digest('hex')
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    return buildUbl(doc, {
      customizationId: 'urn:zatca:fatoora:ubl:2.1',
      profileId: 'reporting:1.0',
      typeCode: TYPE_CODES[doc.docType],
      typeCodeName: '0100000', // standard tax invoice
      extraHeader: `  <cbc:UUID>${uuid}</cbc:UUID>\n`,
      taxCategory: (rate) => (rate > 0 ? 'S' : 'Z'),
    });
  },

  // ZATCA identifies a cleared invoice by the SHA-256 hash of its XML.
  documentReference(doc, payload) {
    return crypto.createHash('sha256').update(payload).digest('base64');
  },
};

module.exports = { pack };
