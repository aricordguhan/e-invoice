// XML ingestion: reads UBL 2.1 invoices, credit notes and debit notes (Peppol
// BIS 3.0, PINT AE, ZATCA, or any ERP that exports UBL) and maps them to the
// canonical document model, so they are validated like JSON or CSV input.
//
// A file may hold one UBL document, or a wrapper element (any name) whose
// children are UBL documents, for example <Documents><Invoice>…</Invoice>…</Documents>.
//
// The parser is a small dependency-free reader for well-formed XML. It refuses
// DOCTYPE declarations, so no entity expansion (XXE, "billion laughs") is possible.

const MAX_DOCUMENTS = 5000;
const MAX_DEPTH = 64;

// ---- XML reader ---------------------------------------------------------------

class XmlError extends Error {}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(cp) || cp > 0x10ffff) throw new XmlError(`Invalid character reference ${m}`);
      return String.fromCodePoint(cp);
    }
    if (!(e in ENTITIES)) throw new XmlError(`Unknown entity ${m}`);
    return ENTITIES[e];
  });
}

const localName = (qname) => qname.slice(qname.indexOf(':') + 1);

// Returns the root element: { name (local, no prefix), attrs, children, text }.
function parseXml(input) {
  const s = String(input).replace(/^﻿/, '');
  let i = 0;
  const line = () => s.slice(0, i).split('\n').length;
  const fail = (msg) => { throw new XmlError(`${msg} (line ${line()})`); };
  const stack = [];
  let root = null;

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    const text = s.slice(i, lt < 0 ? s.length : lt);
    if (text.trim()) {
      if (!stack.length) fail('Text outside the root element');
      stack[stack.length - 1].text += decodeEntities(text);
    } else if (stack.length && text) stack[stack.length - 1].text += text;
    if (lt < 0) break;
    i = lt;

    if (s.startsWith('<?', i)) {
      const end = s.indexOf('?>', i);
      if (end < 0) fail('Unclosed processing instruction');
      i = end + 2;
    } else if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i);
      if (end < 0) fail('Unclosed comment');
      i = end + 3;
    } else if (s.startsWith('<![CDATA[', i)) {
      const end = s.indexOf(']]>', i);
      if (end < 0) fail('Unclosed CDATA section');
      if (!stack.length) fail('CDATA outside the root element');
      stack[stack.length - 1].text += s.slice(i + 9, end);
      i = end + 3;
    } else if (s.startsWith('<!', i)) {
      fail('DOCTYPE and entity declarations are not allowed');
    } else if (s[i + 1] === '/') {
      const end = s.indexOf('>', i);
      if (end < 0) fail('Unclosed end tag');
      const name = s.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open || open.qname !== name) fail(`End tag </${name}> does not match <${open ? open.qname : '(none)'}>`);
      i = end + 1;
    } else {
      // Start tag: find its end, skipping '>' inside quoted attribute values.
      let j = i + 1;
      let quote = null;
      for (; j < s.length; j++) {
        const c = s[j];
        if (quote) { if (c === quote) quote = null; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
      }
      if (j >= s.length) fail('Unclosed start tag');
      let body = s.slice(i + 1, j);
      const selfClose = body.endsWith('/');
      if (selfClose) body = body.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(body);
      if (!m) fail('Malformed start tag');
      const qname = m[1];
      const attrs = {};
      const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = attrRe.exec(body.slice(qname.length)))) attrs[localName(a[1])] = decodeEntities(a[3] ?? a[4]);
      const el = { qname, name: localName(qname), attrs, children: [], text: '' };
      if (stack.length) stack[stack.length - 1].children.push(el);
      else if (root) fail('More than one root element');
      else root = el;
      if (!selfClose) {
        stack.push(el);
        if (stack.length > MAX_DEPTH) fail(`Nesting deeper than ${MAX_DEPTH} levels`);
      }
      i = j + 1;
    }
  }
  if (stack.length) throw new XmlError(`Element <${stack[stack.length - 1].qname}> is not closed`);
  if (!root) throw new XmlError('No root element');
  return root;
}

// ---- navigation helpers ------------------------------------------------------

// child(el, 'A', 'B') → first <B> inside first <A>; null-safe.
function child(el, ...path) {
  let cur = el;
  for (const name of path) {
    if (!cur) return null;
    cur = cur.children.find((c) => c.name === name) || null;
  }
  return cur;
}
const children = (el, name) => (el ? el.children.filter((c) => c.name === name) : []);
const text = (el, ...path) => {
  const e = child(el, ...path);
  return e ? e.text.trim() : '';
};
const num = (el, ...path) => {
  const t = text(el, ...path);
  return t === '' ? null : Number(t);
};

// ---- UBL → canonical ---------------------------------------------------------

const UBL_ROOTS = {
  Invoice: { lineTag: 'InvoiceLine', qtyTag: 'InvoicedQuantity', typeTag: 'InvoiceTypeCode' },
  CreditNote: { lineTag: 'CreditNoteLine', qtyTag: 'CreditedQuantity', typeTag: 'CreditNoteTypeCode' },
  DebitNote: { lineTag: 'DebitNoteLine', qtyTag: 'DebitedQuantity', typeTag: 'DebitNoteTypeCode' },
};

// UNTDID 1001 codes. ZATCA sends credit/debit notes as <Invoice> with 381/383.
const CREDIT_CODES = new Set(['381', '396', '81', '83', '532']);
const DEBIT_CODES = new Set(['383', '384', '80', '84']);

function docTypeOf(rootName, typeCode) {
  if (rootName === 'CreditNote') return 'CRN';
  if (rootName === 'DebitNote') return 'DBN';
  if (CREDIT_CODES.has(typeCode)) return 'CRN';
  if (DEBIT_CODES.has(typeCode)) return 'DBN';
  return 'INV';
}

function partyOf(wrapper) {
  const p = child(wrapper, 'Party');
  if (!p) return {};
  const addr = child(p, 'PostalAddress');
  // Prefer the VAT registration; fall back to any tax scheme, then the legal company ID.
  const schemes = children(p, 'PartyTaxScheme');
  const vat = schemes.find((s) => /^VAT$/i.test(text(s, 'TaxScheme', 'ID'))) || schemes[0];
  const legal = child(p, 'PartyLegalEntity', 'CompanyID');
  return {
    name: text(p, 'PartyLegalEntity', 'RegistrationName') || text(p, 'PartyName', 'Name'),
    taxId: text(vat, 'CompanyID') || text(p, 'PartyLegalEntity', 'CompanyID'),
    // Peppol participant ID (UAE: the 10-digit TIN) and legal registration (e.g. trade licence).
    endpointId: text(p, 'EndpointID'),
    legalId: legal ? legal.text.trim() : '',
    legalIdType: legal?.attrs.schemeAgencyID || legal?.attrs.schemeID || '',
    legalAuthority: legal?.attrs.schemeAgencyName || '',
    address: {
      line1: [text(addr, 'StreetName'), text(addr, 'AdditionalStreetName'), text(addr, 'BuildingNumber')].filter(Boolean).join(', '),
      city: text(addr, 'CityName'),
      state: text(addr, 'CountrySubentity'),
      postalCode: text(addr, 'PostalZone'),
      country: text(addr, 'Country', 'IdentificationCode'),
    },
  };
}

function lineOf(l, qtyTag) {
  const qtyEl = child(l, qtyTag);
  const quantity = qtyEl && qtyEl.text.trim() !== '' ? Number(qtyEl.text.trim()) : 1;
  const base = num(l, 'Price', 'BaseQuantity');
  const priceAmount = num(l, 'Price', 'PriceAmount') ?? 0;
  const unitPrice = base && base !== 0 ? priceAmount / base : priceAmount;
  const lineNet = num(l, 'LineExtensionAmount');
  const item = child(l, 'Item');
  const cat = child(item, 'ClassifiedTaxCategory');
  // Line allowances net of charges become the canonical discount, so the
  // recomputed line net matches LineExtensionAmount.
  let discount = 0;
  for (const ac of children(l, 'AllowanceCharge')) {
    const v = num(ac, 'Amount') || 0;
    discount += text(ac, 'ChargeIndicator') === 'true' ? -v : v;
  }
  if (!discount && lineNet !== null && Number.isFinite(quantity * unitPrice)) {
    const diff = Math.round((quantity * unitPrice - lineNet) * 100) / 100;
    if (diff > 0) discount = diff;
  }
  return {
    description: text(item, 'Name') || text(item, 'Description'),
    itemCode: text(item, 'SellersItemIdentification', 'ID') || text(item, 'StandardItemIdentification', 'ID')
      || text(item, 'CommodityClassification', 'ItemClassificationCode'),
    commodityCode: text(item, 'CommodityClassification', 'ItemClassificationCode'),
    quantity,
    unit: qtyEl?.attrs.unitCode || '',
    unitPrice,
    discount: Math.round(discount * 100) / 100,
    taxRate: num(cat, 'Percent') ?? 0,
    vatCategory: text(cat, 'ID'),
    declaredTaxAmount: num(l, 'TaxTotal', 'TaxAmount'),
  };
}

function ublToDocument(root) {
  const spec = UBL_ROOTS[root.name];
  const typeCode = text(root, spec.typeTag);
  const currency = text(root, 'DocumentCurrencyCode');
  const taxCurrency = text(root, 'TaxCurrencyCode');
  const seller = partyOf(child(root, 'AccountingSupplierParty'));
  const buyer = partyOf(child(root, 'AccountingCustomerParty'));

  // There is one TaxTotal per currency: the document currency one carries the
  // VAT total, a second one (if any) the VAT in the tax currency.
  const taxTotals = children(root, 'TaxTotal').map((t) => child(t, 'TaxAmount')).filter(Boolean);
  const inCur = (cur) => taxTotals.find((a) => (a.attrs.currencyID || currency) === cur);
  const docTax = inCur(currency) || taxTotals[0];
  const foreignTax = taxCurrency && taxCurrency !== currency ? inCur(taxCurrency) : null;

  const lmt = child(root, 'LegalMonetaryTotal');
  const pm = child(root, 'PaymentMeans');
  const ref = child(root, 'BillingReference', 'InvoiceDocumentReference');

  return {
    sourceDocId: text(root, 'UUID'),
    country: seller.address?.country || '',
    docType: docTypeOf(root.name, typeCode),
    docNumber: text(root, 'ID'),
    issueDate: text(root, 'IssueDate'),
    issueTime: text(root, 'IssueTime'),
    dueDate: text(root, 'DueDate'),
    transactionType: text(root, 'ProfileExecutionID'),
    ...(pm && { payment: { meansCode: text(pm, 'PaymentMeansCode'), iban: text(pm, 'PayeeFinancialAccount', 'ID'), bic: text(pm, 'PayeeFinancialAccount', 'FinancialInstitutionBranch', 'ID') } }),
    currency,
    customizationId: text(root, 'CustomizationID'),
    profileId: text(root, 'ProfileID'),
    ...(taxCurrency && taxCurrency !== currency && {
      taxCurrency,
      taxAmountInTaxCurrency: foreignTax ? Number(foreignTax.text.trim()) : null,
    }),
    seller,
    buyer,
    references: { originalDocNumber: text(ref, 'ID'), originalIssueDate: text(ref, 'IssueDate') },
    lines: children(root, spec.lineTag).map((l) => lineOf(l, spec.qtyTag)),
    ...(lmt && {
      declaredTotals: {
        net: num(lmt, 'TaxExclusiveAmount') ?? num(lmt, 'LineExtensionAmount'),
        tax: docTax ? Number(docTax.text.trim()) : null,
        gross: num(lmt, 'TaxInclusiveAmount'),
        payable: num(lmt, 'PayableAmount'),
      },
    }),
  };
}

// Parses an XML file and returns canonical documents (raw, not yet normalized).
function xmlToDocuments(xml) {
  const root = parseXml(xml);
  const roots = UBL_ROOTS[root.name] ? [root] : root.children.filter((c) => UBL_ROOTS[c.name]);
  if (!roots.length) {
    throw new XmlError(`No UBL Invoice, CreditNote or DebitNote found (root element is <${root.qname}>)`);
  }
  if (roots.length > MAX_DOCUMENTS) throw new XmlError(`A file can hold at most ${MAX_DOCUMENTS} documents`);
  return roots.map(ublToDocument);
}

module.exports = { parseXml, xmlToDocuments, XmlError };
