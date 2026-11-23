// UAE e-invoicing settings in one place.
//
// !!! CONFIRM AGAINST THE CURRENT PEPPOL PINT AE SPECIFICATION !!!
// These defaults come from the public PINT AE / UAE e-invoicing material at the
// time of writing. The FTA and OpenPeppol revise them; check the identifiers,
// codes and rates below against the specification your ASP certifies against
// before going live.

module.exports = {
  // BT-24 Specification identifier (cbc:CustomizationID). CONFIRM.
  CUSTOMIZATION_ID: 'urn:peppol:pint:billing-1@ae-1',
  // BT-23 Business process type (cbc:ProfileID). CONFIRM.
  PROFILE_ID: 'urn:peppol:bis:billing',

  // Peppol participant identifier scheme for a UAE TRN (EndpointID schemeID). CONFIRM.
  PEPPOL_TRN_SCHEME: '0235',

  // UNTDID 1001 document type codes.
  TYPE_CODES: { INV: '380', CRN: '381' },

  // UBL 2.1 root elements and namespaces.
  UBL_ROOTS: {
    INV: { root: 'Invoice', ns: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2' },
    CRN: { root: 'CreditNote', ns: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2' },
  },

  CURRENCY: 'AED',

  // UNCL 5305 VAT category codes allowed by this pack, with the UAE rate.
  // Rates come from UAE VAT law (Federal Decree-Law No. 8 of 2017). CONFIRM.
  VAT_CATEGORIES: {
    S: { rate: 5, label: 'Standard rated (5%)' },
    Z: { rate: 0, label: 'Zero rated (0%)' },
    E: { rate: 0, label: 'Exempt', exemptionReason: 'Exempt from VAT' },
  },

  // Tolerance for amount comparisons.
  TOLERANCE: 0.01,
};
