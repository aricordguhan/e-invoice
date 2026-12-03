const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, testConfig } = require('./helpers');
const { redactHeaders, basicAuthResult, isStaticFile, safeUrl } = require('../src/drc-catch');

// Test-only credentials and secrets (not real).
const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const BASIC = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const CATCH_ENV = { DRC_CATCH_ALL: '1', DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const SECRETS = ['SESSIONSECRET-123', 'CSRFSECRET-456', 'APIKEYSECRET-789', PUSH_PASSWORD, BASIC.slice(6)];

// Runs fn while capturing console output.
async function capture(fn) {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try { await fn(); } finally { console.log = origLog; console.error = origErr; }
  return logs.join('\n');
}

const stored = (t) => t.db.prepare('SELECT * FROM drc_catch ORDER BY id').all();

test('an unhandled SAP request is stored in full, answered 200 with an empty body, and logged', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const soap = '<soapenv:Envelope><soapenv:Body><Action>SEND</Action><Content>QUJD</Content></soapenv:Body></soapenv:Envelope>';
    let r;
    const logs = await capture(async () => {
      r = await fetch(`${t.base}/sap/bc/x?lang=en`, {
        method: 'POST', headers: { 'Content-Type': 'application/soap+xml', Authorization: BASIC, Cookie: 'edoc_session=SESSIONSECRET-123' }, body: soap,
      });
      await r.text();
    });
    assert.equal(r.status, 200);
    assert.equal(await (await fetch(`${t.base}/sap/bc/x`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' })).text(), '');

    const [row] = stored(t);
    assert.equal(row.method, 'POST');
    assert.equal(row.path, '/sap/bc/x?lang=en');
    assert.equal(row.body, soap, 'the full body is stored');
    const headers = JSON.parse(row.headers_json);
    assert.equal(headers.authorization, '<redacted>');
    assert.equal(headers.cookie, '<redacted>');
    assert.equal(headers['content-type'], 'application/soap+xml');

    assert.match(logs, /\[drc catch\] \d{4}-\d{2}-\d{2}T\S+ POST \/sap\/bc\/x\?lang=en ct=application\/soap\+xml len=\d+ ua=/);
    assert.match(logs, /authorization: <redacted>/);
    assert.match(logs, /basic auth: ok/);
    for (const s of SECRETS) assert.ok(!logs.includes(s), `a secret reached the log: ${s.slice(0, 6)}…`);
  } finally {
    t.close();
  }
});

test('the body log is cut at 3000 characters, the stored body is not', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const big = 'A'.repeat(5000);
    const logs = await capture(async () => {
      await fetch(`${t.base}/sap/big`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: big });
    });
    assert.ok(logs.includes(`body (5000 chars, first 3000): ${'A'.repeat(3000)}`));
    assert.ok(!logs.includes('A'.repeat(3001)));
    assert.equal(stored(t)[0].body.length, 5000);
  } finally {
    t.close();
  }
});

test('a wrong Basic password is refused with 401 (and still stored)', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const bad = `Basic ${Buffer.from(`${PUSH_USER}:nope`).toString('base64')}`;
    const r = await fetch(`${t.base}/sap/bc/x`, { method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: bad }, body: 'x' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /Basic/);
    assert.equal(stored(t).length, 1);
  } finally {
    t.close();
  }
});

test('a CSRF token fetch (GET with X-CSRF-Token: Fetch) gets 200 and x-csrf-token: dummy', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const logs = await capture(async () => {
      const r = await fetch(`${t.base}/sap/anything`, { headers: { 'X-CSRF-Token': 'Fetch', Cookie: 'x=y' } });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-csrf-token'), 'dummy');
    });
    assert.ok(!logs.includes('Fetch') || logs.includes('x-csrf-token: <redacted>'), 'the token header value was logged');
    assert.equal(stored(t)[0].headers_json.includes('"x-csrf-token":"<redacted>"'), true);
  } finally {
    t.close();
  }
});

test('the existing push route is unchanged and is not caught', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const xml = '<soapenv:Envelope><soapenv:Body><n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"><Action>SEND</Action><DocumentId>NONE</DocumentId><Content>PHg+PC94Pg==</Content></n0:DcpPushService></soapenv:Body></soapenv:Envelope>';
    const r = await fetch(`${t.base}/api/v1/drc/push`, { method: 'POST', headers: { 'Content-Type': 'text/xml', Authorization: BASIC }, body: xml });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /<soap:Envelope xmlns:soap="http:\/\/schemas.xmlsoap.org\/soap\/envelope\/"><soap:Body\/><\/soap:Envelope>/);
    assert.equal(stored(t).length, 0, 'the push route was caught by the catch-all');
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM drc_pushes').get().n, 1);
  } finally {
    t.close();
  }
});

test('paths under /api/v1/drc/push/ with more than one segment are caught too (one segment is the token route)', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const r = await fetch(`${t.base}/api/v1/drc/push/extra/more`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'z' });
    assert.equal(r.status, 200);
    assert.equal(stored(t)[0].path, '/api/v1/drc/push/extra/more');
  } finally {
    t.close();
  }
});

test('static pages still load while the catch-all is on', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    const r = await fetch(`${t.base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.equal(stored(t).length, 0, 'the page request was stored');
  } finally {
    t.close();
  }
});

test('with DRC_CATCH_ALL unset, unknown paths are not caught (404 as before)', async () => {
  const t = await startTestServer({ DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD });
  try {
    const r = await fetch(`${t.base}/sap/bc/x`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
    assert.equal(r.status, 404);
    assert.equal(stored(t).length, 0);
  } finally {
    t.close();
  }
});

test('the stored bodies can be downloaded by an administrator only', async () => {
  const t = await startTestServer(CATCH_ENV);
  try {
    await fetch(`${t.base}/sap/dl`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'DOWNLOAD-ME' });
    const id = stored(t)[0].id;
    const r = await fetch(`${t.base}/api/drc/catch/${id}/body`, { headers: { Cookie: t.cookie } });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'DOWNLOAD-ME');
    assert.match(r.headers.get('content-disposition'), /attachment; filename="drc-catch-\d+\.txt"/);
    assert.equal((await fetch(`${t.base}/api/drc/catch/${id}/body`)).status, 401);
    const list = await (await fetch(`${t.base}/api/drc/catch`, { headers: { Cookie: t.cookie } })).json();
    assert.equal(list[0].path, '/sap/dl');
  } finally {
    t.close();
  }
});

test('headers and URLs: secrets are redacted, and the names of the headers stay', () => {
  const h = redactHeaders({ authorization: BASIC, cookie: 'a=b', 'x-csrf-token': 'Fetch', 'x-api-key': 'k', 'user-agent': 'SAP' });
  assert.deepEqual(h, { authorization: '<redacted>', cookie: '<redacted>', 'x-csrf-token': '<redacted>', 'x-api-key': '<redacted>', 'user-agent': 'SAP' });
  assert.equal(safeUrl('/x?token=abc&lang=en&api_key=zz'), '/x?token=<redacted>&lang=en&api_key=<redacted>');
});

test('Basic auth: none, ok and mismatch, and no configured password never matches', () => {
  assert.equal(basicAuthResult(undefined, PUSH_USER, PUSH_PASSWORD), 'none');
  assert.equal(basicAuthResult(BASIC, PUSH_USER, PUSH_PASSWORD), 'ok');
  assert.equal(basicAuthResult(BASIC, PUSH_USER, 'other'), 'mismatch');
  assert.equal(basicAuthResult(BASIC, null, null), 'mismatch');
});

test('static file detection stays inside the static folders', () => {
  const root = require('node:path').join(__dirname, '..', '..', 'frontend');
  const samples = require('node:path').join(__dirname, '..', 'samples');
  assert.equal(isStaticFile('/', root, samples), true);
  assert.equal(isStaticFile('/src/app.js', root, samples), true);
  assert.equal(isStaticFile('/samples/invoices.csv', root, samples), true);
  assert.equal(isStaticFile('/../../package.json', root, samples), false);
  assert.equal(isStaticFile('/sap/bc/x', root, samples), false);
});

test('DRC_CATCH_ALL must be 0 or 1', () => {
  assert.equal(testConfig({ DRC_CATCH_ALL: '1' }).drc.catchAll, true);
  assert.equal(testConfig({}).drc.catchAll, false);
  assert.throws(() => testConfig({ DRC_CATCH_ALL: 'yes' }), /DRC_CATCH_ALL must be 0 or 1/);
});
