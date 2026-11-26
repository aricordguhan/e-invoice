// EU countries exchanging e-invoices over PEPPOL (BIS Billing 3.0, UBL 2.1).
const crypto = require('node:crypto');
const { buildUbl } = require('./ubl');

const COUNTRIES = {
  DE: { name: 'Germany', vat: /^DE\d{9}$/, rates: [0, 7, 19], example: 'DE123456789' },
  BE: { name: 'Belgium', vat: /^BE[01]\d{9}$/, rates: [0, 6, 12, 21], example: 'BE0123456789' },
  NL: { name: 'Netherlands', vat: /^NL\d{9}B\d{2}$/, rates: [0, 9, 21], example: 'NL123456789B01' },
  FR: { name: 'France', vat: /^FR[0-9A-Z]{2}\d{9}$/, rates: [0, 2.1, 5.5, 10, 20], example: 'FR12345678901' },
};
const TYPE_CODES = { INV: 380, CRN: 381, DBN: 383 };

function makePack(code) {
  const c = COUNTRIES[code];
  const pack = {
    code,
    name: c.name,
    scheme: 'PEPPOL BIS Billing 3.0',
    authority: 'PEPPOL network (access point)',
    currency: 'EUR',
    taxRates: c.rates,
    payloadFormat: 'xml',
    cancelWindowHours: 0,

    rules: [
      `Seller VAT ID format ${c.example}`,
      'Buyer name and VAT ID or address country required',
      `VAT rate one of ${c.rates.join(', ')}%`,
      'Credit notes must reference the original invoice (BR-55)',
    ],

    validate(doc) {
      const m = [];
      const err = (codeId, field, message) => m.push({ severity: 'error', code: codeId, field, message });
      if (!c.vat.test(doc.seller.taxId)) err(`${code}_SELLER_VAT`, 'seller.taxId', `Seller VAT ID must look like ${c.example}`);
      if (!doc.buyer.name) err('PEPPOL_BUYER_NAME', 'buyer.name', 'Buyer name is required (BR-07)');
      if (!doc.buyer.taxId && !doc.buyer.address.country) err('PEPPOL_BUYER_ID', 'buyer', 'Buyer VAT ID or address country is required');
      if (!doc.seller.address.country) err('PEPPOL_SELLER_COUNTRY', 'seller.address.country', 'Seller address country is required (BR-09)');
      return m;
    },

    buildPayload(doc) {
      return buildUbl(doc, {
        customizationId: 'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0',
        profileId: 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0',
        typeCode: TYPE_CODES[doc.docType],
        taxCategory: (rate) => (rate > 0 ? 'S' : 'Z'),
      });
    },

    documentReference(doc, payload) {
      return `PEPPOL-${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 20).toUpperCase()}`;
    },
  };
  return pack;
}

module.exports = { packs: Object.keys(COUNTRIES).map(makePack) };
