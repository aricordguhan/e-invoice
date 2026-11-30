// Generates demo batches in samples/: a JSON batch covering every country and
// status path, and a CSV batch (one row per invoice line).
const fs = require('node:fs');
const path = require('node:path');
const { gstinCheckDigit } = require('../src/countries/IN');
const { OPTIONAL_COLUMNS } = require('../src/excel');

const gstin = (first14) => first14 + gstinCheckDigit(first14);
const day = (offset) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
const out = path.join(__dirname, '..', 'samples');

const MH = gstin('27AAPFU0939F1Z'); // Maharashtra supplier
const KA = gstin('29AAGCB7383J1Z'); // Karnataka buyer
const MH2 = gstin('27AABCT3518Q1Z'); // Maharashtra buyer

const inSeller = { name: 'Aricord Industries Pvt Ltd', taxId: MH, address: { line1: 'Plot 12, MIDC Andheri East', city: 'Mumbai', state: '27', postalCode: '400093', country: 'IN' } };
const inBuyerKA = { name: 'Bengaluru Retail LLP', taxId: KA, address: { line1: '44 MG Road', city: 'Bengaluru', state: '29', postalCode: '560001', country: 'IN' } };
const inBuyerMH = { name: 'Pune Traders Ltd', taxId: MH2, address: { line1: '9 FC Road', city: 'Pune', state: '27', postalCode: '411004', country: 'IN' } };

const inLines = [
  { description: 'Industrial valve 2in', itemCode: '84818090', quantity: 10, unit: 'NOS', unitPrice: 1450, taxRate: 18 },
  { description: 'Installation service', itemCode: '998719', quantity: 1, unit: 'OTH', unitPrice: 5000, taxRate: 18, isService: true },
];

const docs = [
  // India: inter-state (IGST) and intra-state (CGST+SGST), accepted.
  { sourceDocId: '9000001001', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'MH/26/0001', issueDate: day(1), currency: 'INR', seller: inSeller, buyer: inBuyerKA, lines: inLines, declaredTotals: { net: 19500, tax: 3510, gross: 23010 } },
  { sourceDocId: '9000001002', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'MH/26/0002', issueDate: day(1), currency: 'INR', seller: inSeller, buyer: inBuyerMH, lines: [{ description: 'Steel flange', itemCode: '73079190', quantity: 25, unit: 'NOS', unitPrice: 320, discount: 500, taxRate: 18 }] },
  // India credit note referencing the first invoice.
  { sourceDocId: '9000001003', country: 'IN', companyCode: '1000', docType: 'CRN', docNumber: 'CN/26/0001', issueDate: day(0), currency: 'INR', seller: inSeller, buyer: inBuyerKA, references: { originalDocNumber: 'MH/26/0001', originalIssueDate: day(1) }, lines: [{ description: 'Return: Industrial valve 2in', itemCode: '84818090', quantity: 2, unit: 'NOS', unitPrice: 1450, taxRate: 18 }] },
  // India: validation failures (bad buyer GSTIN check digit, bad HSN, 13% rate, totals mismatch).
  { sourceDocId: '9000001004', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'MH/26/0003', issueDate: day(2), currency: 'INR', seller: inSeller, buyer: { ...inBuyerKA, taxId: KA.slice(0, 14) + (KA[14] === 'A' ? 'B' : 'A') }, lines: [{ description: 'Pump', itemCode: '841', quantity: 1, unitPrice: 9000, taxRate: 13 }], declaredTotals: { net: 9000, tax: 1620, gross: 10620 } },
  // India: rejected by the authority (document number contains REJ).
  { sourceDocId: '9000001005', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'MH/REJ/0004', issueDate: day(1), currency: 'INR', seller: inSeller, buyer: inBuyerKA, lines: inLines },
  // India: transport error, retried then left in ERROR (document number contains ERR).
  { sourceDocId: '9000001006', country: 'IN', companyCode: '1000', docType: 'INV', docNumber: 'MH/ERR/0005', issueDate: day(1), currency: 'INR', seller: inSeller, buyer: inBuyerMH, lines: inLines },

  // Kenya eTIMS
  { sourceDocId: 'KE-55001', country: 'KE', companyCode: '2000', docType: 'INV', docNumber: 'KE-INV-1001', issueDate: day(3), currency: 'KES', seller: { name: 'Aricord East Africa Ltd', taxId: 'P051234567X', address: { line1: 'Waiyaki Way', city: 'Nairobi', postalCode: '00100', country: 'KE' } }, buyer: { name: 'Mombasa Logistics', taxId: 'P052345678Y', address: { city: 'Mombasa', country: 'KE' } }, lines: [{ description: 'Freight handling', itemCode: '7812000000', quantity: 3, unit: 'U', unitPrice: 12000, taxRate: 16 }, { description: 'Maize flour 2kg', itemCode: '1102200000', quantity: 100, unit: 'BG', unitPrice: 180, taxRate: 0 }] },
  { sourceDocId: 'KE-55002', country: 'KE', companyCode: '2000', docType: 'INV', docNumber: 'KE-INV-1002', issueDate: day(3), currency: 'KES', seller: { name: 'Aricord East Africa Ltd', taxId: 'P05123456', address: { city: 'Nairobi', country: 'KE' } }, buyer: { name: 'Kisumu Agro' }, lines: [{ description: 'Fertiliser', quantity: 10, unitPrice: 3500, taxRate: 16 }] },

  // Nigeria FIRS
  { sourceDocId: 'NG-7001', country: 'NG', companyCode: '3000', docType: 'INV', docNumber: 'NG-2026-0091', issueDate: day(2), currency: 'NGN', seller: { name: 'Aricord Nigeria Ltd', taxId: '12345678-0001', address: { line1: '15 Broad Street', city: 'Lagos', state: 'LA', postalCode: '100001', country: 'NG' } }, buyer: { name: 'Abuja Power Co', taxId: '87654321-0001', address: { line1: '2 Garki', city: 'Abuja', country: 'NG' } }, lines: [{ description: 'Transformer maintenance', itemCode: '998713', quantity: 1, unitPrice: 2500000, taxRate: 7.5, isService: true }] },

  // Saudi Arabia ZATCA
  { sourceDocId: 'SA-8001', country: 'SA', companyCode: '4000', docType: 'INV', docNumber: 'SA-INV-5001', issueDate: day(1), currency: 'SAR', seller: { name: 'Aricord Arabia LLC', taxId: '300000000000003', address: { line1: 'King Fahd Road', city: 'Riyadh', postalCode: '12271', country: 'SA' } }, buyer: { name: 'Jeddah Trading Est', taxId: '310122393500003', address: { line1: 'Tahlia St', city: 'Jeddah', postalCode: '23431', country: 'SA' } }, lines: [{ description: 'Office chairs', itemCode: 'CH-01', quantity: 20, unit: 'PCE', unitPrice: 450, taxRate: 15 }] },

  // Germany PEPPOL
  { sourceDocId: 'DE-9001', country: 'DE', companyCode: '5000', docType: 'INV', docNumber: 'DE-RE-2026-0042', issueDate: day(4), currency: 'EUR', seller: { name: 'Aricord GmbH', taxId: 'DE123456789', address: { line1: 'Hauptstrasse 1', city: 'Berlin', postalCode: '10115', country: 'DE' } }, buyer: { name: 'Muenchen Bau AG', taxId: 'DE987654321', address: { line1: 'Leopoldstr 5', city: 'Muenchen', postalCode: '80802', country: 'DE' } }, lines: [{ description: 'Consulting hours', itemCode: 'SVC-01', quantity: 16, unit: 'HUR', unitPrice: 120, taxRate: 19 }, { description: 'Technical handbook', itemCode: 'BK-77', quantity: 2, unit: 'C62', unitPrice: 39.9, taxRate: 7 }] },

  // Unsupported country
  { sourceDocId: 'BR-1', country: 'BR', docType: 'INV', docNumber: 'NF-1', issueDate: day(1), currency: 'BRL', seller: { name: 'Aricord Brasil', taxId: '12.345.678/0001-90' }, lines: [{ description: 'Item', quantity: 1, unitPrice: 10, taxRate: 0 }] },
];

// ---- United Arab Emirates (PINT AE) -------------------------------------------
const AE_IDS = { customizationId: 'urn:peppol:pint:billing-1@ae-1', profileId: 'urn:peppol:bis:billing' };
const aeSeller = { name: 'Aricord Middle East FZ-LLC', taxId: '100234567800003', address: { line1: 'Office 1203, Al Saqr Tower, Sheikh Zayed Road', city: 'Dubai', state: 'DU', country: 'AE' } };
const aeBuyer = { name: 'Gulf Hospitality LLC', taxId: '100987654300003', address: { line1: 'Corniche Road, Building 7', city: 'Abu Dhabi', state: 'AZ', country: 'AE' } };
const aeLines = [
  { description: 'Commercial coffee machine', itemCode: 'CM-900', quantity: 2, unit: 'H87', unitPrice: 4200, taxRate: 5, vatCategory: 'S', declaredTaxAmount: 420 },
  { description: 'Export freight to Oman', itemCode: 'FRT-OM', quantity: 1, unit: 'C62', unitPrice: 750, taxRate: 0, vatCategory: 'Z', declaredTaxAmount: 0 },
  { description: 'Staff training (exempt)', itemCode: 'TRN-01', quantity: 1, unit: 'C62', unitPrice: 300, taxRate: 0, vatCategory: 'E', declaredTaxAmount: 0 },
];
const aeTotals = { net: 9450, tax: 420, gross: 9870, payable: 9870 };
const dayFirst = (iso) => iso.split('-').reverse().join('.'); // 2026-11-05 -> 05.11.2026
const aeDoc = (over) => ({ country: 'AE', companyCode: '6000', docType: 'INV', issueDate: day(1), currency: 'AED', ...AE_IDS, seller: aeSeller, buyer: aeBuyer, lines: aeLines, declaredTotals: aeTotals, ...over });

docs.push(
  // Valid invoice -> accepted (standard, zero-rated and exempt lines).
  aeDoc({ sourceDocId: 'AE-50001', docNumber: 'AE-INV-1001' }),
  // Valid credit note for the invoice above -> accepted.
  aeDoc({
    sourceDocId: 'AE-50002', docType: 'CRN', docNumber: 'AE-CN-1001', issueDate: day(0),
    references: { originalDocNumber: 'AE-INV-1001', originalIssueDate: day(1) },
    lines: [{ description: 'Return: Commercial coffee machine', itemCode: 'CM-900', quantity: 1, unit: 'H87', unitPrice: 4200, taxRate: 5, vatCategory: 'S', declaredTaxAmount: 210 }],
    declaredTotals: { net: 4200, tax: 210, gross: 4410, payable: 4410 },
  }),
  // Validation errors: 14-digit seller TRN, day-first date, no ProfileID, net total not matching the lines.
  aeDoc({
    sourceDocId: 'AE-50003', docNumber: 'AE-INV-1002', issueDate: dayFirst(day(14)), profileId: undefined,
    seller: { ...aeSeller, taxId: '10023456780000' },
    declaredTotals: { net: 9500, tax: 420, gross: 9920, payable: 9920 },
  }),
  // Valid, but the ASP rejects it (document number contains REJ).
  aeDoc({ sourceDocId: 'AE-50004', docNumber: 'AE-REJ-1003' }),
  // Valid, but the connection to the ASP fails three times (document number contains ERR).
  aeDoc({ sourceDocId: 'AE-50005', docNumber: 'AE-ERR-1004' }),
  // Valid with a warning: USD invoice to a buyer without a TRN; VAT also stated in AED.
  aeDoc({
    sourceDocId: 'AE-50006', docNumber: 'AE-INV-1005', currency: 'USD', taxCurrency: 'AED', taxAmountInTaxCurrency: 114.24,
    buyer: { name: 'Walk-in Trading Est', address: { line1: 'Deira Souk', city: 'Dubai', country: 'AE' } },
    lines: [{ description: 'Espresso cups (set of 12)', itemCode: 'CUP-12', quantity: 20, unit: 'SET', unitPrice: 31.1, taxRate: 5, vatCategory: 'S' }],
    declaredTotals: { net: 622, tax: 31.1, gross: 653.1, payable: 653.1 },
  }),
);

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'invoices.json'), JSON.stringify({ documents: docs }, null, 2));

const header = ['sourceDocId', 'country', 'companyCode', 'docType', 'docNumber', 'issueDate', 'currency', 'sellerName', 'sellerTaxId', 'sellerAddress', 'sellerCity', 'sellerState', 'sellerPostalCode', 'buyerName', 'buyerTaxId', 'buyerAddress', 'buyerCity', 'buyerState', 'buyerPostalCode', 'originalDocNumber', 'lineDescription', 'itemCode', 'quantity', 'unit', 'unitPrice', 'discount', 'taxRate', 'isService',
  'vatCategory', 'lineTaxAmount', 'customizationId', 'profileId', 'taxCurrency', 'taxAmountInTaxCurrency', 'declaredNet', 'declaredTax', 'declaredGross', 'declaredPayable',
  ...OPTIONAL_COLUMNS];
// Values for the optional columns (blank unless the document carries them).
const optionalValues = (d, l) => {
  const v = {
    sellerEndpointId: d.seller.endpointId, sellerLegalId: d.seller.legalId, sellerLegalIdType: d.seller.legalIdType, sellerLegalAuthority: d.seller.legalAuthority,
    buyerEndpointId: d.buyer.endpointId, buyerLegalId: d.buyer.legalId, buyerLegalIdType: d.buyer.legalIdType, buyerLegalAuthority: d.buyer.legalAuthority,
    issueTime: d.issueTime, dueDate: d.dueDate, transactionType: d.transactionType,
    paymentMeansCode: d.payment?.meansCode, iban: d.payment?.iban, bic: d.payment?.bic, commodityCode: l.commodityCode,
  };
  return OPTIONAL_COLUMNS.map((c) => v[c] ?? '');
};
const csvRows = [];
const addCsv = (d) => d.lines.forEach((l) => csvRows.push([
  d.sourceDocId, d.country, d.companyCode, d.docType, d.docNumber, d.issueDate, d.currency,
  d.seller.name, d.seller.taxId, d.seller.address.line1, d.seller.address.city, d.seller.address.state, d.seller.address.postalCode,
  d.buyer.name, d.buyer.taxId, d.buyer.address.line1, d.buyer.address.city, d.buyer.address.state, d.buyer.address.postalCode,
  d.references?.originalDocNumber || '', l.description, l.itemCode, l.quantity, l.unit || '', l.unitPrice, l.discount || '', l.taxRate, l.isService ? 'Y' : '',
  l.vatCategory || '', l.declaredTaxAmount ?? '', d.customizationId || '', d.profileId || '', d.taxCurrency || '', d.taxAmountInTaxCurrency ?? '',
  d.declaredTotals?.net ?? '', d.declaredTotals?.tax ?? '', d.declaredTotals?.gross ?? '', d.declaredTotals?.payable ?? '',
  ...optionalValues(d, l),
]));
for (let i = 10; i < 16; i++) {
  addCsv({ sourceDocId: `CSV-${i}`, country: 'IN', companyCode: '1000', docType: 'INV', docNumber: `MH/26/${String(i).padStart(4, '0')}`, issueDate: day(i % 3), currency: 'INR', seller: inSeller, buyer: i % 2 ? inBuyerKA : inBuyerMH, lines: inLines });
}
// UAE via CSV: one valid invoice, and one whose seller TRN has spaces (fixable with "Apply suggested fixes").
addCsv(aeDoc({ sourceDocId: 'AE-CSV-1', docNumber: 'AE-CSV-2001' }));
addCsv(aeDoc({ sourceDocId: 'AE-CSV-2', docNumber: 'AE-CSV-2002', seller: { ...aeSeller, taxId: '100 2345 6780 0003' } }));
const q = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
fs.writeFileSync(path.join(out, 'invoices.csv'), [header.join(','), ...csvRows.map((r) => r.map(q).join(','))].join('\n') + '\n');

// UBL 2.1 XML, written by the app's own UAE (PINT AE) and Peppol builders and
// wrapped in one <Documents> element. Upload it to try XML ingestion.
const { normalizeDocument } = require('../src/model');
const { getPack } = require('../src/countries');
const xmlDocs = [
  aeDoc({ sourceDocId: 'AE-XML-1', docNumber: 'AE-XML-4001' }),
  { ...docs.find((d) => d.country === 'DE'), sourceDocId: 'DE-XML-1', docNumber: 'DE-RE-2026-XML1' },
];
const ubl = xmlDocs.map((d) => getPack(d.country).buildPayload(normalizeDocument(d)).replace(/^<\?xml[^>]*\?>\s*/, ''));
fs.writeFileSync(path.join(out, 'invoices.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<Documents>\n${ubl.join('')}</Documents>\n`);

console.log(`Wrote ${docs.length} JSON documents, ${csvRows.length} CSV lines and ${xmlDocs.length} UBL XML documents to ${out}`);
