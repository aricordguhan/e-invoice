const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');
const { createDrcConnector } = require('../src/authority/drc');
const C = require('../src/countries/ae-config');

// Test-only push credentials (not real).
const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const AUTH = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const today = new Date().toISOString().slice(0, 10);

const pushXml = (docId, action, content, docType = '') => `<?xml version="1.0"?><soapenv:Envelope><soapenv:Body>
<n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"><Action>${action}</Action>
<DocumentId>${docId}</DocumentId>${docType ? `<DocumentType>${docType}</DocumentType>` : ''}
<Content>${Buffer.from(content).toString('base64')}</Content></n0:DcpPushService></soapenv:Body></soapenv:Envelope>`;

const FTA_RE = '<ApplicationResponse><cac:SenderParty><cbc:EndpointID schemeID="0088">000773</cbc:EndpointID></cac:SenderParty>'
  + '<cac:DocumentResponse><cbc:ResponseCode>RE</cbc:ResponseCode><cac:DocumentReference><cbc:ID>x</cbc:ID></cac:DocumentReference></cac:DocumentResponse>'
  + '<cbc:Description>[ibr-1] Bad &amp; wrong</cbc:Description></ApplicationResponse>';

// A valid PINT AE invoice (so auto-submit queues it).
const aeDoc = (docNumber, over = {}) => ({
  country: 'AE', docType: 'INV', docNumber, issueDate: today, currency: 'AED',
  customizationId: C.CUSTOMIZATION_ID, profileId: C.PROFILE_ID,
  seller: { name: 'Seller <FZ-LLC>', taxId: '100234567800003', address: { line1: 'SZR', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer LLC', taxId: '100987654300003', address: { line1: 'Corniche', city: 'Abu Dhabi', country: 'AE' } },
  lines: [{ description: 'Machine', quantity: 2, unitPrice: 100, taxRate: 5, vatCategory: 'S' }],
  ...over,
});

const get = (t, path) => fetch(`${t.base}${path}`, { headers: { Cookie: t.cookie } });

async function pushSettled(t, xml) {
  const r = await fetch(`${t.base}/api/v1/drc/push`, {
    method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', Authorization: AUTH }, body: xml,
  });
  await t.svc.drcIdle();
  return r;
}

async function sampleDocument(t, docNumber) {
  const r = await t.ingest(aeDoc(docNumber));
  const id = r.body.results[0].id;
  t.db.prepare("UPDATE documents SET status = 'SUBMITTED' WHERE id = ?").run(id);
  await pushSettled(t, pushXml(docNumber, 'SEND', '<DeliveryReport><Receipt><From>C5</From></Receipt></DeliveryReport>'));
  await pushSettled(t, pushXml(docNumber, 'SEND', FTA_RE, 'MessageLevelResponse'));
  return id;
}

test('attachments: every push for the document, labelled, oldest first, with view and download links', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sampleDocument(t, 'ATT-1');
    const r = await get(t, `/api/documents/${id}/attachments`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.document, 'ATT-1');
    assert.deepEqual(body.items.map((i) => i.label), ['Receipt from FTA (C5)', 'FTA response – RE']);
    assert.equal(body.items[0].short, 'RECEIPT-C5');
    assert.match(body.items[1].view, /^\/api\/drc\/pushes\/\d+\/view$/);
    assert.match(body.items[1].download, /^\/api\/drc\/pushes\/\d+\/download$/);
    assert.match(body.invoice.display, /\/invoice\.html$/);
  } finally {
    t.close();
  }
});

test('attachments: the download is the decoded XML under a document-based name', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sampleDocument(t, 'ATT-2');
    const items = (await (await get(t, `/api/documents/${id}/attachments`)).json()).items;
    const r = await get(t, items[1].download);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-disposition'), 'attachment; filename="ATT-2_FTA-RE.xml"');
    assert.match(await r.text(), /<cbc:ResponseCode>RE<\/cbc:ResponseCode>/);
  } finally {
    t.close();
  }
});

test('attachments: the view page shows the XML escaped, under a script-blocking policy', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = await sampleDocument(t, 'ATT-3');
    const items = (await (await get(t, `/api/documents/${id}/attachments`)).json()).items;
    const r = await get(t, items[1].view);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
    const html = await r.text();
    assert.ok(html.includes('&lt;cbc:ResponseCode&gt;RE&lt;/cbc:ResponseCode&gt;'), 'the XML is not shown escaped');
    assert.ok(html.includes('Bad &amp;amp; wrong'), 'the description is not escaped twice-correctly');
  } finally {
    t.close();
  }
});

test('the invoice HTML: a display copy with escaped data, a download name, and the same security headers', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r0 = await t.ingest(aeDoc('ATT-4'));
    const id = r0.body.results[0].id;
    const shown = await get(t, `/api/documents/${id}/invoice.html`);
    assert.equal(shown.status, 200);
    assert.match(shown.headers.get('content-type'), /^text\/html/);
    assert.match(shown.headers.get('content-security-policy'), /script-src|default-src 'none'/);
    assert.equal(shown.headers.get('content-disposition'), null);
    const html = await shown.text();
    assert.ok(html.includes('Seller &lt;FZ-LLC&gt;'), 'seller name not escaped');
    assert.ok(!html.includes('<FZ-LLC>'));

    const dl = await get(t, `/api/documents/${id}/invoice.html?download=1`);
    assert.equal(dl.headers.get('content-disposition'), 'attachment; filename="ATT-4.html"');
  } finally {
    t.close();
  }
});

test('the attachment and invoice endpoints need a signed-in user', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const id = (await t.ingest(aeDoc('ATT-5'))).body.results[0].id;
    for (const path of [`/api/documents/${id}/attachments`, `/api/documents/${id}/invoice.html`, '/api/drc/pushes/1/download']) {
      const r = await fetch(`${t.base}${path}`);
      assert.equal(r.status, 401, path);
    }
  } finally {
    t.close();
  }
});

test('the worker runs after an ingest request, without waiting for the timer', async () => {
  const t = await startTestServer({ ...PUSH_ENV, SIMULATOR_DELAY_MS: '0' });
  try {
    const r = await t.ingest(aeDoc('KICK-1'));
    const id = r.body.results[0].id;
    assert.equal(r.body.results[0].status, 'QUEUED');
    const deadline = Date.now() + 3000;
    let status = 'QUEUED';
    while (status === 'QUEUED' && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 20));
      status = t.db.prepare('SELECT status FROM documents WHERE id = ?').get(id).status;
    }
    assert.notEqual(status, 'QUEUED', 'the queued document was not sent after the request');
  } finally {
    t.close();
  }
});

test('access log: a push is logged with its status, duration and document number, never the content', async () => {
  const t = await startTestServer(PUSH_ENV);
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await t.ingest(aeDoc('LOG-ACC-1'));
    await pushSettled(t, pushXml('LOG-ACC-1', 'SEND', '<DeliveryReport><Receipt><From>C5</From></Receipt></DeliveryReport>'));
  } finally {
    console.log = orig;
    t.close();
  }
  const line = logs.find((l) => l.startsWith('[access] POST /api/v1/drc/push 200'));
  assert.ok(line, 'no access line for the push');
  assert.match(line, /doc=LOG-ACC-1/);
  assert.match(line, /\d+ms/);
  assert.ok(!logs.join('\n').includes(PUSH_PASSWORD));
});

test('access log: each DRC submit call gets one line with time, path, status, duration and document number', async () => {
  const lines = [];
  const reply = (status, text) => ({ ok: status < 400, status, headers: new Headers(), text: async () => text });
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/oauth/token')) return reply(200, JSON.stringify({ access_token: 'SECRET-TOKEN-VALUE', expires_in: 3600 }));
    return reply(200, '');
  };
  const drc = createDrcConnector({
    baseUrl: 'https://drc.example.com', tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', clientSecret: 'sec',
    submitPath: '/cxf/PeppolSendDocumentTest', sendAs: 'payload', protocol: 'soap', auth: 'secret', countries: ['AE'],
  }, { fetchImpl, log: (l) => lines.push(l) });
  await drc.submit({ country: 'AE', payload: '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"><cac:AccountingSupplierParty><cac:Party><cbc:EndpointID schemeID="0088">100234567800003</cbc:EndpointID></cac:Party></cac:AccountingSupplierParty><cac:AccountingCustomerParty><cac:Party><cbc:EndpointID schemeID="0088">100987654300003</cbc:EndpointID></cac:Party></cac:AccountingCustomerParty></Invoice>', format: 'xml', doc: { docNumber: 'DRC-LOG-1' } });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[access\] \d{4}-\d{2}-\d{2}T[\d:.]+Z DRC POST \/cxf\/PeppolSendDocumentTest 200 \d+ms doc=DRC-LOG-1$/);
  assert.ok(!lines[0].includes('SECRET-TOKEN-VALUE') && !lines[0].includes('Bearer'));
});
