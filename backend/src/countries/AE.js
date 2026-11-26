// United Arab Emirates: e-invoicing under the Peppol 5-corner model, UBL 2.1
// following Peppol PINT AE. Documents go to the seller's Accredited Service
// Provider (ASP), which delivers them to the buyer's ASP; both report to the FTA.
//
// Identifiers, VAT categories and rates live in ./ae-config.js.
const crypto = require('node:crypto');
const { round2 } = require('../model');
const { esc } = require('./ubl');
const C = require('./ae-config');

const TRN_RE = /^\d{15}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_FIRST_RE = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/;

const show = (v) => (v === '' || v === null || v === undefined ? 'nothing' : `"${v}"`);
const near = (a, b) => Math.abs(round2(a) - round2(b)) <= C.TOLERANCE;
const isRealDate = (iso) => ISO_DATE_RE.test(iso) && !Number.isNaN(Date.parse(iso)) && new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) === iso;

// 05.11.2026 or 05/11/2026 -> 2026-11-05 (day first, UAE convention).
function dayFirstToIso(s) {
  const m = DAY_FIRST_RE.exec(s);
  if (!m) return null;
  const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return isRealDate(iso) ? iso : null;
}

// A TRN with spaces or dashes, which become exactly 15 digits once removed.
function cleanTrn(s) {
  const cleaned = String(s || '').replace(/[\s-]/g, '');
  return cleaned !== s && TRN_RE.test(cleaned) ? cleaned : null;
}

const lineVat = (l) => (l.declaredTaxAmount ?? l.taxAmount);

function validate(doc) {
  const m = [];
  // fix: { field, value, description } — a safe correction the operator can apply.
  const add = (severity, code, field, message, fix) => m.push({ severity, code, field, message, ...(fix && { fix }) });
  const err = (...a) => add('error', ...a);
  const warn = (...a) => add('warning', ...a);

  // 1 + 5. Document type, UBL root and type code
  if (!C.UBL_ROOTS[doc.docType]) {
    err('AE_DOC_TYPE', 'docType', `Document type (docType): found ${show(doc.docType)}; expected INV (invoice, UBL <Invoice>) or CRN (credit note, UBL <CreditNote>).`);
  }
  if (!C.TYPE_CODES[doc.docType]) {
    err('AE_TYPE_CODE', 'docType', `Document type code: found no PINT AE type code for document type ${show(doc.docType)}; expected 380 (invoice) or 381 (credit note).`);
  }

  // 2. Specification and process identifiers
  if (!doc.customizationId) {
    err('AE_CUSTOMIZATION_ID', 'customizationId', `CustomizationID (customizationId): found nothing; expected the PINT AE specification identifier "${C.CUSTOMIZATION_ID}".`,
      { field: 'customizationId', value: C.CUSTOMIZATION_ID, description: `Set CustomizationID to ${C.CUSTOMIZATION_ID}` });
  } else if (doc.customizationId !== C.CUSTOMIZATION_ID) {
    warn('AE_CUSTOMIZATION_ID_OTHER', 'customizationId', `CustomizationID (customizationId): found ${show(doc.customizationId)}; the configured PINT AE value is "${C.CUSTOMIZATION_ID}". The document's value is used as sent.`);
  }
  if (!doc.profileId) {
    err('AE_PROFILE_ID', 'profileId', `ProfileID (profileId): found nothing; expected the business process identifier "${C.PROFILE_ID}".`,
      { field: 'profileId', value: C.PROFILE_ID, description: `Set ProfileID to ${C.PROFILE_ID}` });
  }

  // 3. Invoice number
  if (!doc.docNumber) err('AE_INVOICE_NUMBER', 'docNumber', 'Invoice number (docNumber): found nothing; expected the document number from the source system.');

  // 4. Issue date
  if (!isRealDate(doc.issueDate)) {
    const iso = dayFirstToIso(doc.issueDate);
    err('AE_ISSUE_DATE', 'issueDate', `Issue date (issueDate): found ${show(doc.issueDate)}; expected a valid date written YYYY-MM-DD${iso ? ` (here ${iso})` : ''}.`,
      iso && { field: 'issueDate', value: iso, description: `Rewrite ${doc.issueDate} as ${iso} (day first)` });
  }

  // 6. Currency and tax currency
  if (!/^[A-Z]{3}$/.test(doc.currency)) {
    err('AE_CURRENCY', 'currency', `Currency (currency): found ${show(doc.currency)}; expected a 3-letter ISO 4217 code, normally ${C.CURRENCY}.`);
  } else if (doc.currency !== C.CURRENCY) {
    if (doc.taxCurrency !== C.CURRENCY) {
      err('AE_TAX_CURRENCY', 'taxCurrency', `Tax currency (taxCurrency): found ${show(doc.taxCurrency)}; expected ${C.CURRENCY} because the invoice currency is ${doc.currency}, and VAT must also be stated in ${C.CURRENCY}.`);
    }
    if (!Number.isFinite(doc.taxAmountInTaxCurrency)) {
      err('AE_TAX_AMOUNT_AED', 'taxAmountInTaxCurrency', `VAT total in ${C.CURRENCY} (taxAmountInTaxCurrency): found ${show(doc.taxAmountInTaxCurrency)}; expected the VAT total converted to ${C.CURRENCY}, required when the invoice currency is ${doc.currency}.`);
    }
  } else if (doc.taxCurrency && doc.taxCurrency !== C.CURRENCY) {
    err('AE_TAX_CURRENCY', 'taxCurrency', `Tax currency (taxCurrency): found ${show(doc.taxCurrency)}; expected ${C.CURRENCY} or nothing.`);
  }

  // 7 + 8. Seller
  if (!doc.seller.name) err('AE_SELLER_NAME', 'seller.name', 'Seller legal registration name (seller.name): found nothing; expected the name registered with the FTA.');
  if (!TRN_RE.test(doc.seller.taxId)) {
    const fixed = cleanTrn(doc.seller.taxId);
    const digits = doc.seller.taxId.replace(/\D/g, '').length;
    err('AE_SELLER_TRN', 'seller.taxId', `Seller TRN (seller.taxId): found ${show(doc.seller.taxId)}${doc.seller.taxId ? ` (${digits} digits${/\D/.test(doc.seller.taxId) ? ' plus other characters' : ''})` : ''}; expected exactly 15 digits.`,
      fixed && { field: 'seller.taxId', value: fixed, description: `Remove spaces and dashes: ${fixed}` });
  }

  // 9 + 10. Buyer
  if (!doc.buyer.name) err('AE_BUYER_NAME', 'buyer.name', 'Buyer legal name (buyer.name): found nothing; expected the buyer\'s registered name.');
  if (!doc.buyer.taxId) {
    warn('AE_BUYER_TRN_MISSING', 'buyer.taxId', 'Buyer TRN (buyer.taxId): found nothing. Allowed when the buyer is not VAT-registered; otherwise add the buyer\'s 15-digit TRN so the document can be routed to the buyer\'s ASP.');
  } else if (!TRN_RE.test(doc.buyer.taxId)) {
    const fixed = cleanTrn(doc.buyer.taxId);
    err('AE_BUYER_TRN', 'buyer.taxId', `Buyer TRN (buyer.taxId): found ${show(doc.buyer.taxId)} (${doc.buyer.taxId.replace(/\D/g, '').length} digits); expected exactly 15 digits, or no TRN if the buyer is not VAT-registered.`,
      fixed && { field: 'buyer.taxId', value: fixed, description: `Remove spaces and dashes: ${fixed}` });
  }

  // 11 + 12. Lines and VAT
  if (!doc.lines.length) err('AE_NO_LINES', 'lines', 'Invoice lines (lines): found none; expected at least one line.');
  doc.lines.forEach((l, i) => {
    const f = (k) => `lines[${i}].${k}`;
    const n = `Line ${i + 1}`;
    if (!(l.quantity > 0)) err('AE_LINE_QTY', f('quantity'), `${n} quantity (${f('quantity')}): found ${show(l.quantity)}; expected a number greater than 0.`);
    if (!l.description) err('AE_LINE_NAME', f('description'), `${n} item name (${f('description')}): found nothing; expected a description of the goods or service.`);
    if (!Number.isFinite(l.netAmount)) {
      const bad = (v) => (Number.isFinite(v) ? v : 'not a number');
      err('AE_LINE_NET', f('unitPrice'), `${n} net amount (quantity × unit price − discount): found quantity ${bad(l.quantity)}, unit price ${bad(l.unitPrice)}, discount ${bad(l.discount)}; expected numbers so the net amount can be calculated.`);
    }

    if (!l.vatCategory) {
      err('AE_LINE_VAT_CATEGORY', f('vatCategory'), `${n} VAT category (${f('vatCategory')}): found nothing; expected one of ${Object.entries(C.VAT_CATEGORIES).map(([k, v]) => `${k} (${v.label})`).join(', ')}.`);
      return;
    }
    const cat = C.VAT_CATEGORIES[l.vatCategory];
    if (!cat) {
      err('AE_VAT_CATEGORY', f('vatCategory'), `${n} VAT category (${f('vatCategory')}): found ${show(l.vatCategory)}; expected one of ${Object.keys(C.VAT_CATEGORIES).join(', ')}.`);
      return;
    }
    const rateOk = l.taxRate === cat.rate;
    if (!rateOk) {
      err('AE_VAT_RATE', f('taxRate'), `${n} VAT rate (${f('taxRate')}): found ${l.taxRate}%; expected ${cat.rate}% for category ${l.vatCategory} (${cat.label}).`);
    }
    if (Number.isFinite(l.netAmount) && (rateOk || l.declaredTaxAmount !== null)) {
      const expected = round2((l.netAmount * cat.rate) / 100);
      const found = lineVat(l);
      if (!Number.isFinite(found) || !near(found, expected)) {
        err('AE_LINE_VAT', l.declaredTaxAmount !== null ? f('declaredTaxAmount') : f('taxRate'),
          `${n} VAT amount: found ${show(found)}; expected ${expected.toFixed(2)} (${cat.rate}% of net ${round2(l.netAmount).toFixed(2)}, tolerance ${C.TOLERANCE}).`);
      }
    }
  });

  // 13, 14, 15. Document totals. Declared totals (from the ERP) are checked
  // against the lines; without them the app's calculated totals are used.
  const sumNet = round2(doc.lines.reduce((s, l) => s + (Number.isFinite(l.netAmount) ? l.netAmount : 0), 0));
  const sumVat = round2(doc.lines.reduce((s, l) => s + (Number.isFinite(lineVat(l)) ? lineVat(l) : 0), 0));
  const d = doc.declaredTotals || {};
  const net = d.net ?? sumNet;
  const vat = d.tax ?? sumVat;
  const gross = d.gross ?? round2(net + vat);

  if (d.net !== null && d.net !== undefined && !near(d.net, sumNet)) {
    err('AE_NET_TOTAL', 'declaredTotals.net', `Document net total (declaredTotals.net): found ${d.net}; expected ${sumNet.toFixed(2)}, the sum of the line net amounts (tolerance ${C.TOLERANCE}).`);
  }
  if (d.tax !== null && d.tax !== undefined && !near(d.tax, sumVat)) {
    err('AE_VAT_TOTAL', 'declaredTotals.tax', `Document VAT total (declaredTotals.tax): found ${d.tax}; expected ${sumVat.toFixed(2)}, the sum of the line VAT amounts (tolerance ${C.TOLERANCE}).`);
  }
  if (Number.isFinite(net) && Number.isFinite(vat) && Number.isFinite(gross) && !near(net + vat, gross)) {
    err('AE_GROSS_TOTAL', 'declaredTotals.gross', `Document gross total (declaredTotals.gross): found ${gross}; expected ${round2(net + vat).toFixed(2)} = net ${net} + VAT ${vat} (tolerance ${C.TOLERANCE}).`);
  }
  if (doc.declaredTotals) {
    if (d.tax === null) err('AE_VAT_TOTAL_MISSING', 'declaredTotals.tax', 'Document VAT total (declaredTotals.tax): found nothing; expected the total VAT amount, because totals were sent.');
    if (d.payable === null) {
      err('AE_PAYABLE_MISSING', 'declaredTotals.payable', 'Amount payable (declaredTotals.payable): found nothing; expected the amount due, because totals were sent.');
    } else if (Number.isFinite(gross) && !near(d.payable, gross)) {
      err('AE_PAYABLE', 'declaredTotals.payable', `Amount payable (declaredTotals.payable): found ${d.payable}; expected ${round2(gross).toFixed(2)}, the gross total (prepaid amounts and rounding are not supported by this pack).`);
    }
  }
  return m;
}

// ---- PINT AE UBL output -------------------------------------------------------

const amt = (n, cur) => `currencyID="${esc(cur)}">${round2(n).toFixed(2)}`;

function taxCategory(tag, code, rate) {
  const cat = C.VAT_CATEGORIES[code];
  return `<cac:${tag}><cbc:ID>${esc(code)}</cbc:ID><cbc:Percent>${rate}</cbc:Percent>${cat.exemptionReason ? `<cbc:TaxExemptionReason>${esc(cat.exemptionReason)}</cbc:TaxExemptionReason>` : ''}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:${tag}>`;
}

// Emirate codes for CountrySubentity (PINT AE). Common spellings are mapped.
const EMIRATES = { DXB: 'DXB', DU: 'DXB', DUBAI: 'DXB', AUH: 'AUH', AZ: 'AUH', AD: 'AUH', 'ABU DHABI': 'AUH',
  SHJ: 'SHJ', SH: 'SHJ', SHARJAH: 'SHJ', AJM: 'AJM', AJ: 'AJM', AJMAN: 'AJM', UAQ: 'UAQ', UQ: 'UAQ', 'UMM AL QUWAIN': 'UAQ',
  RAK: 'RAK', RK: 'RAK', 'RAS AL KHAIMAH': 'RAK', FUJ: 'FUJ', FU: 'FUJ', FUJAIRAH: 'FUJ' };
const emirate = (s) => EMIRATES[String(s || '').trim().toUpperCase()] || s;

// Peppol participant ID: the explicit endpointId (UAE TIN, 10 digits) or, when
// not given, the first 10 digits of the TRN. VAT-group members must send
// endpointId, because their TIN differs from the group TRN.
const endpointOf = (p) => p.endpointId || (TRN_RE.test(p.taxId) ? p.taxId.slice(0, 10) : null);

function party(tag, p) {
  const trn = TRN_RE.test(p.taxId) ? p.taxId : null;
  const endpoint = endpointOf(p);
  const legal = p.legalId ? `<cbc:CompanyID schemeAgencyID="${esc(p.legalIdType || 'TL')}"${p.legalAuthority ? ` schemeAgencyName="${esc(p.legalAuthority)}"` : ''}>${esc(p.legalId)}</cbc:CompanyID>` : '';
  return `  <cac:${tag}><cac:Party>
${endpoint ? `    <cbc:EndpointID schemeID="${C.PEPPOL_TRN_SCHEME}">${esc(endpoint)}</cbc:EndpointID>\n` : ''}    <cac:PartyName><cbc:Name>${esc(p.name)}</cbc:Name></cac:PartyName>
    <cac:PostalAddress>
      <cbc:StreetName>${esc(p.address.line1)}</cbc:StreetName>
      <cbc:CityName>${esc(p.address.city)}</cbc:CityName>
${p.address.state ? `      <cbc:CountrySubentity>${esc(emirate(p.address.state))}</cbc:CountrySubentity>\n` : ''}      <cac:Country><cbc:IdentificationCode>${esc(p.address.country || 'AE')}</cbc:IdentificationCode></cac:Country>
    </cac:PostalAddress>
${trn ? `    <cac:PartyTaxScheme><cbc:CompanyID>${esc(trn)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>\n` : ''}    <cac:PartyLegalEntity><cbc:RegistrationName>${esc(p.name)}</cbc:RegistrationName>${legal}</cac:PartyLegalEntity>
${tag === 'AccountingSupplierParty' ? `    <cac:Contact><cbc:Name>${esc(p.name)}</cbc:Name></cac:Contact>\n` : ''}  </cac:Party></cac:${tag}>`;
}

// BTAE-07 unique identifier: stable per document (same input, same UUID), 32 hex characters like S/4.
const uuidOf = (doc) => crypto.createHash('sha256').update(`${doc.seller.taxId}|${doc.docType}|${doc.docNumber}|${doc.issueDate}`).digest('hex').slice(0, 32).toUpperCase();

function buildPayload(doc) {
  const { root, ns } = C.UBL_ROOTS[doc.docType];
  const credit = doc.docType === 'CRN';
  const cur = doc.currency;
  const lineTag = credit ? 'CreditNoteLine' : 'InvoiceLine';
  const qtyTag = credit ? 'CreditedQuantity' : 'InvoicedQuantity';
  const typeTag = credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode';

  const groups = new Map();
  for (const l of doc.lines) {
    const key = `${l.vatCategory}|${l.taxRate}`;
    const g = groups.get(key) || { code: l.vatCategory, rate: l.taxRate, net: 0, vat: 0 };
    g.net += l.netAmount;
    g.vat += lineVat(l);
    groups.set(key, g);
  }
  const vatTotal = round2([...groups.values()].reduce((s, g) => s + g.vat, 0));
  const net = round2(doc.lines.reduce((s, l) => s + l.netAmount, 0));
  const gross = round2(net + vatTotal);
  const foreign = cur !== C.CURRENCY;

  const subtotals = [...groups.values()].map((g) => `    <cac:TaxSubtotal>
      <cbc:TaxableAmount ${amt(g.net, cur)}</cbc:TaxableAmount>
      <cbc:TaxAmount ${amt(g.vat, cur)}</cbc:TaxAmount>
      ${taxCategory('TaxCategory', g.code, g.rate)}
    </cac:TaxSubtotal>`).join('\n');

  const lines = doc.lines.map((l) => `  <cac:${lineTag}>
    <cbc:ID>${l.lineNo}</cbc:ID>
    <cbc:${qtyTag} unitCode="${esc(l.unit)}">${l.quantity}</cbc:${qtyTag}>
    <cbc:LineExtensionAmount ${amt(l.netAmount, cur)}</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Description>${esc(l.description)}</cbc:Description>
      <cbc:Name>${esc(l.description)}</cbc:Name>${l.itemCode ? `\n      <cac:SellersItemIdentification><cbc:ID>${esc(l.itemCode)}</cbc:ID></cac:SellersItemIdentification>` : ''}${l.commodityCode ? `\n      <cac:CommodityClassification><cbc:ItemClassificationCode listID="HS">${esc(l.commodityCode)}</cbc:ItemClassificationCode></cac:CommodityClassification>` : ''}
      ${taxCategory('ClassifiedTaxCategory', l.vatCategory, l.taxRate)}
    </cac:Item>
    <cac:Price><cbc:PriceAmount ${amt(l.unitPrice, cur)}</cbc:PriceAmount><cbc:BaseQuantity unitCode="${esc(l.unit)}">1</cbc:BaseQuantity><cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:Amount ${amt(0, cur)}</cbc:Amount><cbc:BaseAmount ${amt(l.unitPrice, cur)}</cbc:BaseAmount></cac:AllowanceCharge></cac:Price>
    <cac:ItemPriceExtension><cbc:Amount ${amt(l.netAmount + lineVat(l), cur)}</cbc:Amount><cac:TaxTotal><cbc:TaxAmount ${amt(lineVat(l), cur)}</cbc:TaxAmount></cac:TaxTotal></cac:ItemPriceExtension>
  </cac:${lineTag}>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="${ns}" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>${esc(doc.customizationId || C.CUSTOMIZATION_ID)}</cbc:CustomizationID>
  <cbc:ProfileID>${esc(doc.profileId || C.PROFILE_ID)}</cbc:ProfileID>
  <cbc:ProfileExecutionID>${esc(doc.transactionType || '00000000')}</cbc:ProfileExecutionID>
  <cbc:ID>${esc(doc.docNumber)}</cbc:ID>
  <cbc:UUID>${uuidOf(doc)}</cbc:UUID>
  <cbc:IssueDate>${esc(doc.issueDate)}</cbc:IssueDate>
${doc.issueTime ? `  <cbc:IssueTime>${esc(doc.issueTime)}</cbc:IssueTime>\n` : ''}${doc.dueDate && !credit ? `  <cbc:DueDate>${esc(doc.dueDate)}</cbc:DueDate>\n` : ''}  <cbc:${typeTag}>${C.TYPE_CODES[doc.docType]}</cbc:${typeTag}>
  <cbc:DocumentCurrencyCode>${esc(cur)}</cbc:DocumentCurrencyCode>
${foreign ? `  <cbc:TaxCurrencyCode>${C.CURRENCY}</cbc:TaxCurrencyCode>\n` : ''}${doc.references.originalDocNumber ? `  <cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${esc(doc.references.originalDocNumber)}</cbc:ID>${doc.references.originalIssueDate ? `<cbc:IssueDate>${esc(doc.references.originalIssueDate)}</cbc:IssueDate>` : ''}</cac:InvoiceDocumentReference></cac:BillingReference>\n` : ''}${party('AccountingSupplierParty', doc.seller)}
${party('AccountingCustomerParty', doc.buyer)}
  <cac:Delivery><cbc:ActualDeliveryDate>${esc(doc.issueDate)}</cbc:ActualDeliveryDate></cac:Delivery>
${doc.payment && doc.payment.meansCode ? `  <cac:PaymentMeans><cbc:PaymentMeansCode>${esc(doc.payment.meansCode)}</cbc:PaymentMeansCode><cbc:PaymentID>${esc(doc.docNumber)}</cbc:PaymentID>${doc.payment.iban ? `<cac:PayeeFinancialAccount><cbc:ID>${esc(doc.payment.iban)}</cbc:ID>${doc.payment.bic ? `<cac:FinancialInstitutionBranch><cbc:ID>${esc(doc.payment.bic)}</cbc:ID></cac:FinancialInstitutionBranch>` : ''}</cac:PayeeFinancialAccount>` : ''}</cac:PaymentMeans>\n` : ''}${doc.dueDate && !credit ? `  <cac:PaymentTerms><cbc:Note>Payable by ${esc(doc.dueDate)}</cbc:Note></cac:PaymentTerms>\n` : ''}  <cac:TaxTotal>
    <cbc:TaxAmount ${amt(vatTotal, cur)}</cbc:TaxAmount>
${subtotals}
  </cac:TaxTotal>
${foreign ? `  <cac:TaxTotal><cbc:TaxAmount ${amt(doc.taxAmountInTaxCurrency, C.CURRENCY)}</cbc:TaxAmount></cac:TaxTotal>\n` : ''}  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount ${amt(net, cur)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount ${amt(net, cur)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount ${amt(gross, cur)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount ${amt(gross, cur)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lines}
</${root}>
`;
}

const pack = {
  code: 'AE',
  name: 'United Arab Emirates',
  scheme: 'Peppol PINT AE (5-corner, via ASP)',
  authority: 'Accredited Service Provider (ASP), reporting to the FTA',
  currency: C.CURRENCY,
  taxRates: [...new Set(Object.values(C.VAT_CATEGORIES).map((c) => c.rate))],
  payloadFormat: 'xml',
  cancelWindowHours: 0, // corrections are made with a credit note

  // Common rules this pack checks itself, with UAE-specific wording and fixes.
  replacesCommonRules: ['DOC_TYPE', 'DOC_NUMBER_REQ', 'ISSUE_DATE', 'CURRENCY', 'SELLER_NAME', 'SELLER_TAX_ID',
    'NO_LINES', 'LINE_DESC', 'LINE_QTY', 'LINE_TAX_RATE', 'TOTAL_MISMATCH'],

  rules: [
    'Invoice (UBL Invoice, type code 380) or credit note (UBL CreditNote, 381); credit notes reference the original invoice',
    `CustomizationID and ProfileID present (defaults ${C.CUSTOMIZATION_ID} / ${C.PROFILE_ID}, can be applied as a fix)`,
    'Invoice number and a valid issue date (YYYY-MM-DD; day-first dates like 05.11.2026 can be converted as a fix)',
    `Currency: 3-letter ISO code, normally ${C.CURRENCY}; any other currency needs tax currency ${C.CURRENCY} and the VAT total in ${C.CURRENCY}`,
    'Seller legal name and TRN (exactly 15 digits) required',
    'Buyer legal name required; buyer TRN optional (warning) but must be 15 digits when given',
    'Each line: quantity, item name, net amount and VAT category S (5%), Z (0%) or E (exempt)',
    `Line VAT = category rate × net; sum of lines = net total; net + VAT = gross; VAT total and payable present (tolerance ${C.TOLERANCE})`,
    'No cancellation: corrections are made with a credit note',
  ],

  validate,
  buildPayload,

  documentReference(doc, payload) {
    return `AE-${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24).toUpperCase()}`;
  },
};

module.exports = { pack, dayFirstToIso, cleanTrn };
