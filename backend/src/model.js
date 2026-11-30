// Canonical external-document model. Every source ERP is mapped into this
// shape before validation, so country packs only need to know one format.
//
// {
//   sourceDocId, country, companyCode, docType: 'INV'|'CRN'|'DBN',
//   docNumber, issueDate: 'YYYY-MM-DD', currency,
//   seller: { name, taxId, endpointId?, legalId?, legalIdType?, legalAuthority?,
//             address: { line1, city, state, postalCode, country } },
//   buyer:  { name, taxId, address: { ... } },
//   references: { originalDocNumber, originalIssueDate },
//   lines: [{ description, itemCode, quantity, unit, unitPrice, discount, taxRate, isService,
//             vatCategory,          // optional UNCL 5305 code (S, Z, E…); required by AE
//             declaredTaxAmount,    // optional line VAT as sent by the ERP (null if not sent)
//             netAmount, taxAmount }],
//   declaredTotals: { net, tax, gross, payable }   // as sent by the ERP, if any; missing fields are null
//   totals: { net, tax, gross }           // computed here
//
//   Optional, used by packs that need them (AE):
//   customizationId, profileId,           // UBL specification / process identifiers
//   taxCurrency, taxAmountInTaxCurrency   // VAT total in the tax currency when it differs
// }

const DOC_TYPES = ['INV', 'CRN', 'DBN'];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const num = (v, fallback = 0) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : NaN;
};
// Optional amount: null when not sent, so "missing" can be told apart from 0.
const optNum = (v) => num(v, null);

function normalizeParty(p = {}) {
  const a = p.address || {};
  return {
    name: str(p.name),
    taxId: str(p.taxId).toUpperCase(),
    // Optional (used by AE): Peppol participant ID (UAE: 10-digit TIN) and
    // legal registration (type TL/EID/PAS/CD, number, issuing authority).
    endpointId: str(p.endpointId ?? p.peppolId),
    legalId: str(p.legalId),
    legalIdType: str(p.legalIdType).toUpperCase(),
    legalAuthority: str(p.legalAuthority),
    address: {
      line1: str(a.line1 ?? p.addressLine1),
      city: str(a.city ?? p.city),
      state: str(a.state ?? p.state),
      postalCode: str(a.postalCode ?? p.postalCode),
      country: str(a.country ?? p.country).toUpperCase(),
    },
  };
}

function normalizeDocument(input = {}) {
  const lines = (Array.isArray(input.lines) ? input.lines : []).map((l, i) => {
    const quantity = num(l.quantity, 1);
    const unitPrice = num(l.unitPrice);
    const discount = num(l.discount, 0);
    const taxRate = num(l.taxRate, 0);
    const netAmount = round2(quantity * unitPrice - discount);
    return {
      lineNo: i + 1,
      description: str(l.description),
      itemCode: str(l.itemCode ?? l.hsnCode),
      commodityCode: str(l.commodityCode ?? l.hsCode),
      quantity,
      unit: str(l.unit) || 'NOS',
      unitPrice,
      discount,
      taxRate,
      isService: l.isService === true || /^(true|y|yes|1)$/i.test(str(l.isService)),
      vatCategory: str(l.vatCategory).toUpperCase(),
      declaredTaxAmount: optNum(l.declaredTaxAmount),
      netAmount,
      taxAmount: round2((netAmount * taxRate) / 100),
    };
  });

  const net = round2(lines.reduce((s, l) => s + l.netAmount, 0));
  const tax = round2(lines.reduce((s, l) => s + l.taxAmount, 0));
  const dt = input.declaredTotals || input.totals;

  return {
    sourceDocId: str(input.sourceDocId),
    country: str(input.country).toUpperCase(),
    companyCode: str(input.companyCode),
    docType: str(input.docType || 'INV').toUpperCase(),
    docNumber: str(input.docNumber),
    issueDate: str(input.issueDate).slice(0, 10),
    issueTime: str(input.issueTime),
    dueDate: str(input.dueDate).slice(0, 10),
    transactionType: str(input.transactionType),
    payment: input.payment ? {
      meansCode: str(input.payment.meansCode),
      iban: str(input.payment.iban).replace(/\s+/g, ''),
      bic: str(input.payment.bic),
    } : null,
    currency: str(input.currency).toUpperCase(),
    seller: normalizeParty(input.seller),
    buyer: normalizeParty(input.buyer),
    references: {
      originalDocNumber: str(input.references?.originalDocNumber),
      originalIssueDate: str(input.references?.originalIssueDate),
    },
    customizationId: str(input.customizationId),
    profileId: str(input.profileId),
    taxCurrency: str(input.taxCurrency).toUpperCase(),
    taxAmountInTaxCurrency: optNum(input.taxAmountInTaxCurrency),
    lines,
    declaredTotals: dt ? { net: optNum(dt.net), tax: optNum(dt.tax), gross: optNum(dt.gross), payable: optNum(dt.payable) } : null,
    totals: { net, tax, gross: round2(net + tax) },
  };
}

// Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().replace(/^﻿/, ''));
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// Peppol / UAE identifiers of a party, from the optional <party>EndpointId, <party>LegalId, ... columns.
function partyIds(r, p) {
  return {
    endpointId: r[`${p}EndpointId`],
    legalId: r[`${p}LegalId`],
    legalIdType: r[`${p}LegalIdType`],
    legalAuthority: r[`${p}LegalAuthority`],
  };
}

// CSV batches have one row per invoice line; header fields repeat on each row
// and rows are grouped into documents by their document key.
function csvToDocuments(text) {
  const docs = new Map();
  for (const r of parseCsv(text)) {
    const key = [r.country, r.sellerTaxId, r.docType || 'INV', r.docNumber].join('|');
    if (!docs.has(key)) {
      docs.set(key, {
        sourceDocId: r.sourceDocId,
        country: r.country,
        companyCode: r.companyCode,
        docType: r.docType || 'INV',
        docNumber: r.docNumber,
        issueDate: r.issueDate,
        currency: r.currency,
        seller: { name: r.sellerName, taxId: r.sellerTaxId, addressLine1: r.sellerAddress, city: r.sellerCity, state: r.sellerState, postalCode: r.sellerPostalCode, country: r.country, ...partyIds(r, 'seller') },
        buyer: { name: r.buyerName, taxId: r.buyerTaxId, addressLine1: r.buyerAddress, city: r.buyerCity, state: r.buyerState, postalCode: r.buyerPostalCode, country: r.buyerCountry || r.country, ...partyIds(r, 'buyer') },
        references: { originalDocNumber: r.originalDocNumber, originalIssueDate: r.originalIssueDate },
        customizationId: r.customizationId,
        profileId: r.profileId,
        taxCurrency: r.taxCurrency,
        taxAmountInTaxCurrency: r.taxAmountInTaxCurrency,
        // Optional header fields (see OPTIONAL_COLUMNS in excel.js).
        issueTime: r.issueTime,
        dueDate: r.dueDate,
        transactionType: r.transactionType,
        ...([r.paymentMeansCode, r.iban, r.bic].some(Boolean) && {
          payment: { meansCode: r.paymentMeansCode, iban: r.iban, bic: r.bic },
        }),
        // Declared totals repeat on every row of the document; any one set enables the checks.
        ...([r.declaredNet, r.declaredTax, r.declaredGross, r.declaredPayable].some(Boolean) && {
          declaredTotals: { net: r.declaredNet, tax: r.declaredTax, gross: r.declaredGross, payable: r.declaredPayable },
        }),
        lines: [],
      });
    }
    docs.get(key).lines.push({
      description: r.lineDescription,
      itemCode: r.itemCode,
      quantity: r.quantity,
      unit: r.unit,
      unitPrice: r.unitPrice,
      discount: r.discount,
      taxRate: r.taxRate,
      isService: r.isService,
      vatCategory: r.vatCategory,
      declaredTaxAmount: r.lineTaxAmount,
      commodityCode: r.commodityCode,
    });
  }
  return [...docs.values()];
}

module.exports = { DOC_TYPES, normalizeDocument, parseCsv, csvToDocuments, round2 };
