const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');

// Test-only push credentials (not real).
const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const AUTH = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const today = new Date().toISOString().slice(0, 10);

// A DcpPushService call as SAP sends it: the business content is base64 in <Content>.
const pushXml = ({ action = 'SEND', docId, content = '', docType = '' }) => `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header/><soapenv:Body>
<n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">
<Action>${action}</Action><DocumentId>${docId}</DocumentId>${docType ? `<DocumentType>${docType}</DocumentType>` : ''}
<Content>${Buffer.from(content).toString('base64')}</Content>
</n0:DcpPushService></soapenv:Body></soapenv:Envelope>`;

const push = (base, xml, auth = AUTH) => fetch(`${base}/api/v1/drc/push`, {
  method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"urn:sap-com:document:sap:soap:functions:mc-style"', Authorization: auth }, body: xml,
});

// Pushes are answered before they are processed; wait until processing has finished.
const pushSettled = async (t, xml, auth) => { const r = await push(t.base, xml, auth); await t.svc.drcIdle(); return r; };

// Captures console output while fn runs.
async function capture(fn) {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errors.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origError;
  }
  return { logs, errors };
}

const aeDoc = (docNumber) => ({
  country: 'AE', docType: 'INV', docNumber, issueDate: today, currency: 'AED',
  seller: { name: 'Seller', taxId: '100234567800003', address: { line1: 'a', city: 'Dubai', country: 'AE' } },
  buyer: { name: 'Buyer', taxId: '100987654300003', address: { line1: 'b', city: 'Abu Dhabi', country: 'AE' } },
  lines: [{ description: 'x', quantity: 1, unitPrice: 10, taxRate: 5, vatCategory: 'S' }],
});

const SOAP_ENVELOPE_START = '<soapenv:Envelope';

test('push reply "soap" is the envelope the app sent before the envelope mode became the default', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_REPLY: 'soap' });
  try {
    const r = await pushSettled(t, pushXml({ docId: 'NOPE-1', content: '<x/>' }));
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/xml/);
    const body = await r.text();
    assert.ok(body.startsWith('<?xml version="1.0" encoding="UTF-8"?>' + SOAP_ENVELOPE_START));
    assert.ok(body.includes('<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"/>'));
  } finally {
    t.close();
  }
});

test('push reply "soap-full" uses the full SOAP 1.1 prefix and text/xml with charset', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_REPLY: 'soap-full' });
  try {
    const r = await pushSettled(t, pushXml({ docId: 'NOPE-2', content: '<x/>' }));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/xml; charset=utf-8');
    const body = await r.text();
    assert.ok(body.includes('<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/">'));
    assert.ok(body.includes('<soap-env:Body><n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"/></soap-env:Body>'));
  } finally {
    t.close();
  }
});

test('push reply "empty" answers HTTP 200 with no body', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_REPLY: 'empty' });
  try {
    const r = await pushSettled(t, pushXml({ docId: 'NOPE-3', content: '<x/>' }));
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '');
  } finally {
    t.close();
  }
});

test('a wrong push password is refused whatever the reply mode', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_REPLY: 'empty' });
  try {
    const bad = `Basic ${Buffer.from(`${PUSH_USER}:wrong`).toString('base64')}`;
    assert.equal((await pushSettled(t, pushXml({ docId: 'X' }), bad)).status, 401);
  } finally {
    t.close();
  }
});

test('with DRC_PUSH_DEBUG=1 every push is logged with content type, SOAPAction and the start of the body; never the password', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_DEBUG: '1' });
  try {
    const { logs } = await capture(async () => {
      await pushSettled(t, pushXml({ docId: 'LOG-1', content: '<secret-business-text/>' }));
    });
    const line = logs.find((l) => l.startsWith('[drc push]'));
    assert.ok(line, 'no log line for the push');
    assert.match(line, /Content-Type=text\/xml; charset=utf-8/);
    assert.match(line, /SOAPAction="urn:sap-com:document:sap:soap:functions:mc-style"/);
    const everything = logs.join('\n');
    // The first 2000 characters of the body are logged on purpose (see app.js), so the body text is there.
    assert.ok(everything.includes('[drc push-in]   body (first 2000 characters of'), 'the body start was not logged');
    assert.ok(!everything.includes(PUSH_PASSWORD), 'the password was logged');
  } finally {
    t.close();
  }
});

test('a push that fails while being processed is still answered with 200 and its raw body is kept', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    await t.ingest(aeDoc('PUSH-KEEP-1'));
    // Make the audit write fail, so processing throws after the document was matched.
    t.db.exec("CREATE TRIGGER fail_push BEFORE INSERT ON audit_log WHEN NEW.event = 'REJECTED' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;");
    const xml = pushXml({ action: 'PUSH_VAL_ERR', docId: 'PUSH-KEEP-1', content: '<Error><message>[ibr-1] Bad rule</message></Error>' });
    let r;
    const { errors } = await capture(async () => { r = await pushSettled(t, xml); });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /DcpPushServiceResponse/);
    assert.ok(errors.some((e) => /raw body kept/.test(e)), 'the failure was not logged');
    const stored = t.db.prepare("SELECT body FROM drc_pushes WHERE body LIKE '%PUSH-KEEP-1%'").get();
    assert.ok(stored, 'the raw push was not stored');
    assert.ok(stored.body.includes('PUSH-KEEP-1'));
  } finally {
    t.close();
  }
});

test('while a document awaits the FTA verdict, the latest push milestone is shown; the status does not change', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r = await t.ingest(aeDoc('MILE-1'));
    const id = r.body.results[0].id;
    t.db.prepare("UPDATE documents SET status = 'SUBMITTED' WHERE id = ?").run(id);

    const receipt = (from) => `<DeliveryReport><Receipt><From>${from}</From></Receipt></DeliveryReport>`;
    await pushSettled(t, pushXml({ docId: 'MILE-1', content: receipt('C5') }));
    let d = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(d.status, 'SUBMITTED');
    assert.equal(d.milestone, 'Sent to FTA – awaiting verdict');

    const mls = '<ApplicationResponse><cac:SenderParty><cbc:EndpointID schemeID="0088">000237-MLS.EU10</cbc:EndpointID></cac:SenderParty>'
      + '<cac:DocumentResponse><cbc:ResponseCode>AP</cbc:ResponseCode></cac:DocumentResponse></ApplicationResponse>';
    await pushSettled(t, pushXml({ docId: 'MILE-1', docType: 'MessageLevelResponse', content: mls }));
    d = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(d.status, 'SUBMITTED', 'SAP delivery reports do not change the status');
    assert.equal(d.milestone, 'Confirmed by buyer access point');

    const list = (await t.ui('/api/documents?status=SUBMITTED')).body.rows.find((x) => x.id === id);
    assert.equal(list.milestone, 'Confirmed by buyer access point');
  } finally {
    t.close();
  }
});

test('the milestone is only shown while the document is SUBMITTED', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const r = await t.ingest(aeDoc('MILE-2'));
    const id = r.body.results[0].id;
    t.db.prepare("UPDATE documents SET status = 'SUBMITTED' WHERE id = ?").run(id);
    await pushSettled(t, pushXml({ docId: 'MILE-2', content: '<DeliveryReport><Receipt><From>C5</From></Receipt></DeliveryReport>' }));
    t.db.prepare("UPDATE documents SET status = 'ACCEPTED' WHERE id = ?").run(id);
    const d = (await t.ui(`/api/documents/${id}`)).body;
    assert.equal(d.milestone, null);
  } finally {
    t.close();
  }
});
