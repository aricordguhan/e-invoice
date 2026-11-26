// Nigeria: FIRS Merchant-Buyer Solution (MBS) e-invoicing.
const crypto = require('node:crypto');

const TIN_RE = /^\d{8}-\d{4}$/;
const TYPE_CODES = { INV: '380', CRN: '381', DBN: '383' };

const pack = {
  code: 'NG',
  name: 'Nigeria',
  scheme: 'FIRS e-Invoicing (MBS)',
  authority: 'Federal Inland Revenue Service (FIRS)',
  currency: 'NGN',
  taxRates: [0, 7.5],
  payloadFormat: 'json',
  cancelWindowHours: 72,

  rules: [
    'Seller TIN: 8 digits, hyphen, 4 digits (e.g. 12345678-0001)',
    'Buyer TIN required for B2B invoices, same format',
    'VAT rate 7.5% or 0%',
    'Seller address line and city are required',
  ],

  validate(doc) {
    const m = [];
    const err = (code, field, message) => m.push({ severity: 'error', code, field, message });
    if (!TIN_RE.test(doc.seller.taxId)) err('NG_SELLER_TIN', 'seller.taxId', 'Seller TIN must look like 12345678-0001');
    if (!doc.buyer.taxId) err('NG_BUYER_TIN_REQ', 'buyer.taxId', 'Buyer TIN is required for B2B invoices');
    else if (!TIN_RE.test(doc.buyer.taxId)) err('NG_BUYER_TIN', 'buyer.taxId', 'Buyer TIN must look like 12345678-0001');
    if (!doc.seller.address.line1 || !doc.seller.address.city) err('NG_SELLER_ADDR', 'seller.address', 'Seller address line and city are required');
    return m;
  },

  buildPayload(doc) {
    const party = (p) => ({
      party_name: p.name,
      tin: p.taxId,
      postal_address: { street_name: p.address.line1, city_name: p.address.city, postal_zone: p.address.postalCode, state: p.address.state, country: p.address.country || 'NG' },
    });
    return JSON.stringify({
      business_id: doc.companyCode || null,
      irn: pack.documentReference(doc),
      issue_date: doc.issueDate,
      invoice_type_code: TYPE_CODES[doc.docType],
      document_currency_code: doc.currency,
      tax_currency_code: 'NGN',
      billing_reference: doc.references.originalDocNumber ? [{ irn: doc.references.originalDocNumber, issue_date: doc.references.originalIssueDate || null }] : [],
      accounting_supplier_party: party(doc.seller),
      accounting_customer_party: party(doc.buyer),
      tax_total: [{ tax_amount: doc.totals.tax, tax_subtotal: [{ taxable_amount: doc.totals.net, tax_amount: doc.totals.tax, tax_category: { id: 'STANDARD_VAT', percent: 7.5 } }] }],
      legal_monetary_total: { line_extension_amount: doc.totals.net, tax_exclusive_amount: doc.totals.net, tax_inclusive_amount: doc.totals.gross, payable_amount: doc.totals.gross },
      invoice_line: doc.lines.map((l) => ({
        hsn_code: l.itemCode,
        product_category: l.isService ? 'Services' : 'Goods',
        invoiced_quantity: l.quantity,
        line_extension_amount: l.netAmount,
        discount_amount: l.discount,
        item: { name: l.description },
        price: { price_amount: l.unitPrice, base_quantity: 1, price_unit: l.unit },
        tax: { percent: l.taxRate, amount: l.taxAmount },
      })),
    }, null, 2);
  },

  // FIRS IRN format: <invoice number>-<service id>-<YYYYMMDD>.
  documentReference(doc) {
    const serviceId = crypto.createHash('sha1').update(doc.seller.taxId).digest('hex').slice(0, 8).toUpperCase();
    return `${doc.docNumber.replace(/[^A-Za-z0-9]/g, '')}-${serviceId}-${doc.issueDate.replace(/-/g, '')}`;
  },
};

module.exports = { pack };
