// Shared UBL 2.1 invoice/credit-note writer used by the ZATCA and PEPPOL packs.
const { round2 } = require('../model');

const esc = (s) => String(s ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
const amt = (n, cur) => `currencyID="${esc(cur)}">${round2(n).toFixed(2)}`;

function party(tag, p, schemeTaxId) {
  return `  <cac:${tag}><cac:Party>
    <cac:PostalAddress>
      <cbc:StreetName>${esc(p.address.line1)}</cbc:StreetName>
      <cbc:CityName>${esc(p.address.city)}</cbc:CityName>
      <cbc:PostalZone>${esc(p.address.postalCode)}</cbc:PostalZone>
      <cbc:CountrySubentity>${esc(p.address.state)}</cbc:CountrySubentity>
      <cac:Country><cbc:IdentificationCode>${esc(p.address.country)}</cbc:IdentificationCode></cac:Country>
    </cac:PostalAddress>
    <cac:PartyTaxScheme><cbc:CompanyID>${esc(p.taxId)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>${esc(schemeTaxId)}</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>
    <cac:PartyLegalEntity><cbc:RegistrationName>${esc(p.name)}</cbc:RegistrationName></cac:PartyLegalEntity>
  </cac:Party></cac:${tag}>`;
}

// options: { customizationId, profileId, typeCode, extraHeader, taxCategory(rate) }
function buildUbl(doc, o) {
  const credit = doc.docType === 'CRN';
  const root = credit ? 'CreditNote' : 'Invoice';
  const lineTag = credit ? 'CreditNoteLine' : 'InvoiceLine';
  const qtyTag = credit ? 'CreditedQuantity' : 'InvoicedQuantity';
  const cur = doc.currency;

  const groups = new Map();
  for (const l of doc.lines) {
    const g = groups.get(l.taxRate) || { net: 0, tax: 0 };
    g.net += l.netAmount;
    g.tax += l.taxAmount;
    groups.set(l.taxRate, g);
  }
  const subtotals = [...groups].map(([rate, g]) => `    <cac:TaxSubtotal>
      <cbc:TaxableAmount ${amt(g.net, cur)}</cbc:TaxableAmount>
      <cbc:TaxAmount ${amt(g.tax, cur)}</cbc:TaxAmount>
      <cac:TaxCategory><cbc:ID>${o.taxCategory(rate)}</cbc:ID><cbc:Percent>${rate}</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory>
    </cac:TaxSubtotal>`).join('\n');

  const lines = doc.lines.map((l) => `  <cac:${lineTag}>
    <cbc:ID>${l.lineNo}</cbc:ID>
    <cbc:${qtyTag} unitCode="${esc(l.unit)}">${l.quantity}</cbc:${qtyTag}>
    <cbc:LineExtensionAmount ${amt(l.netAmount, cur)}</cbc:LineExtensionAmount>
    <cac:Item><cbc:Name>${esc(l.description)}</cbc:Name>${l.itemCode ? `<cac:SellersItemIdentification><cbc:ID>${esc(l.itemCode)}</cbc:ID></cac:SellersItemIdentification>` : ''}
      <cac:ClassifiedTaxCategory><cbc:ID>${o.taxCategory(l.taxRate)}</cbc:ID><cbc:Percent>${l.taxRate}</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price><cbc:PriceAmount ${amt(l.unitPrice, cur)}</cbc:PriceAmount></cac:Price>
  </cac:${lineTag}>`).join('\n');

  const billingRef = doc.references.originalDocNumber
    ? `  <cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${esc(doc.references.originalDocNumber)}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>\n`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>${esc(o.customizationId)}</cbc:CustomizationID>
  <cbc:ProfileID>${esc(o.profileId)}</cbc:ProfileID>
  <cbc:ID>${esc(doc.docNumber)}</cbc:ID>
${o.extraHeader || ''}  <cbc:IssueDate>${esc(doc.issueDate)}</cbc:IssueDate>
  <cbc:${credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'}${o.typeCodeName ? ` name="${esc(o.typeCodeName)}"` : ''}>${o.typeCode}</cbc:${credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'}>
  <cbc:DocumentCurrencyCode>${esc(cur)}</cbc:DocumentCurrencyCode>
${billingRef}${party('AccountingSupplierParty', doc.seller, 'VAT')}
${party('AccountingCustomerParty', doc.buyer, 'VAT')}
  <cac:TaxTotal>
    <cbc:TaxAmount ${amt(doc.totals.tax, cur)}</cbc:TaxAmount>
${subtotals}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount ${amt(doc.totals.net, cur)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount ${amt(doc.totals.net, cur)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount ${amt(doc.totals.gross, cur)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount ${amt(doc.totals.gross, cur)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lines}
</${root}>
`;
}

module.exports = { buildUbl, esc };
