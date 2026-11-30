const test = require('node:test');
const assert = require('node:assert/strict');
const { escapeHtml, parsePush, drcPushLabel, attachmentFileName, prettyXml, renderInvoiceHtml, xmlViewPage } = require('../src/views');

// A DcpPushService call with base64 content, as SAP sends it.
const push = (action, content, docType = '') => {
  const b64 = Buffer.from(content).toString('base64');
  return `<soapenv:Envelope><soapenv:Body><n0:DcpPushService><Action>${action}</Action><DocumentId>4711</DocumentId>`
    + `${docType ? `<DocumentType>${docType}</DocumentType>` : ''}<Content>${b64}</Content></n0:DcpPushService></soapenv:Body></soapenv:Envelope>`;
};
const labelOf = (body) => drcPushLabel(parsePush(body));

const FTA_RE = '<ApplicationResponse><cac:SenderParty><cbc:EndpointID schemeID="0088">000773</cbc:EndpointID></cac:SenderParty>'
  + '<cac:DocumentResponse><cbc:ResponseCode>RE</cbc:ResponseCode></cac:DocumentResponse></ApplicationResponse>';
const SAP_AP = '<ApplicationResponse><cac:SenderParty><cbc:EndpointID schemeID="0088">000237-MLS.EU10</cbc:EndpointID></cac:SenderParty>'
  + '<cac:DocumentResponse><cbc:ResponseCode>AP</cbc:ResponseCode></cac:DocumentResponse></ApplicationResponse>';

test('escapeHtml escapes the five HTML characters and tolerates null', () => {
  assert.equal(escapeHtml(`<a href="x">Tom & 'Jerry'</a>`), '&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(42), '42');
});

test('push labels: FTA response, delivery to buyer, receipts, error and Tax Data Document', () => {
  assert.deepEqual(labelOf(push('SEND', FTA_RE, 'MessageLevelResponse')), { short: 'FTA-RE', label: 'FTA response – RE' });
  assert.deepEqual(labelOf(push('SEND', SAP_AP, 'MessageLevelResponse')), { short: 'DELIVERY-AP', label: 'Delivery to buyer – AP' });
  assert.deepEqual(labelOf(push('SEND', '<DeliveryReport><Receipt><From>C5</From></Receipt></DeliveryReport>')),
    { short: 'RECEIPT-C5', label: 'Receipt from FTA (C5)' });
  assert.deepEqual(labelOf(push('SEND', '<DeliveryReport><Receipt><From>C3</From></Receipt></DeliveryReport>')),
    { short: 'RECEIPT-C3', label: 'Receipt from buyer access point (C3)' });
  assert.deepEqual(labelOf(push('PUSH_VAL_ERR', '<Error><message>[ibr-1] bad</message></Error>')), { short: 'ERROR', label: 'Error document' });
  assert.deepEqual(labelOf(push('MAP_AND_SEND_TDD', '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/>')),
    { short: 'TDD', label: 'Tax Data Document' });
  assert.deepEqual(labelOf(push('CREATE', '<Foo/>')), { short: 'DRC', label: 'SAP DRC message' });
});

test('an FTA response without a code is labelled with a question mark, not a wrong code', () => {
  const noCode = '<ApplicationResponse><cac:SenderParty><cbc:EndpointID>000773</cbc:EndpointID></cac:SenderParty></ApplicationResponse>';
  assert.equal(labelOf(push('SEND', noCode, 'MessageLevelResponse')).label, 'FTA response – ?');
});

test('file names are safe and carry the short code', () => {
  assert.equal(attachmentFileName('MH/26/0010', 'TDD'), 'MH_26_0010_TDD.xml');
  assert.equal(attachmentFileName('../../x"y', 'FTA-RE'), '.._.._x_y_FTA-RE.xml');
  assert.ok(!attachmentFileName('a/b\\c', 'TDD').includes('/') && !attachmentFileName('a/b\\c', 'TDD').includes('\\'));
});

test('prettyXml indents nested elements and keeps a text-only element on one line', () => {
  const out = prettyXml('<a><b>1</b><c><d>x</d></c><e/></a>');
  assert.equal(out, '<a>\n  <b>1</b>\n  <c>\n    <d>x</d>\n  </c>\n  <e/>\n</a>');
});

test('the invoice HTML escapes every party, line and payment value and shows the totals', () => {
  const doc = {
    docType: 'INV', docNumber: 'AE-1', issueDate: '2026-11-30', currency: 'AED',
    seller: { name: 'Acme <img src=x onerror=alert(1)>', taxId: '100234567800003', endpointId: '1234567890', address: { line1: 'A & B', city: 'Dubai', country: 'AE' } },
    buyer: { name: '"Buyer" <script>alert(2)</script>', taxId: '', address: {} },
    lines: [{ description: '<b>Machine</b>', itemCode: 'M&1', quantity: 2, unit: 'NOS', unitPrice: 100, netAmount: 200, taxRate: 5, vatCategory: 'S', taxAmount: 10 }],
    totals: { net: 200, tax: 10, gross: 210 },
    payment: { meansCode: '30', iban: 'AE07<x>', bic: '' },
  };
  const html = renderInvoiceHtml(doc, { id: 'EDOC-AE-1', status: 'ACCEPTED' });
  for (const raw of ['<img src=x', '<script>alert', '<b>Machine</b>']) {
    assert.ok(!html.includes(raw), `raw markup from the data reached the page: ${raw}`);
  }
  assert.ok(html.includes('Acme &lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&quot;Buyer&quot; &lt;script&gt;alert(2)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b&gt;Machine&lt;/b&gt;'));
  assert.ok(html.includes('AE07&lt;x&gt;'));
  assert.ok(html.includes('Peppol endpoint: <span class="mono">1234567890</span>'));
  assert.ok(html.includes('210.00 AED'), 'gross total missing');
  assert.ok(html.includes('5% S'), 'line VAT rate and category missing');
  assert.ok(html.includes('AE07&lt;x&gt;'));
  assert.ok(html.includes('Tax invoice'));
  assert.ok(html.includes('EDOC-AE-1'));
});

test('the invoice HTML is well formed for a credit note title and missing optional fields', () => {
  const html = renderInvoiceHtml({ docType: 'CRN', docNumber: 'CN-9', seller: {}, buyer: {}, lines: [], totals: {} }, {});
  assert.ok(html.includes('Credit note'));
  assert.ok(html.startsWith('<!doctype html>'));
});

test('the XML view page escapes the XML it shows', () => {
  const page = xmlViewPage('FTA response – RE', prettyXml('<x><![CDATA[<script>]]></x>'));
  assert.ok(!page.includes('<script>'), 'script tag shown unescaped');
  assert.ok(page.includes('&lt;script&gt;') || page.includes('CDATA'));
  assert.ok(page.includes('<h1>FTA response – RE</h1>'));
});
