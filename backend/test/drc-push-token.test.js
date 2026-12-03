const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, testConfig } = require('./helpers');
const { checkPushToken, redactPushPath } = require('../src/drc-push-in');

// Test-only credentials and secrets (not real).
const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const TOKEN = 'drc-test-token-0123456789abcdef0123456789abcdef';
const SYSTEM_ID = 'EDOCAPP';
const BASIC = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const TOKEN_ENV = { DRC_PUSH_TOKEN: TOKEN, DRC_PUSH_SYSTEM_ID: SYSTEM_ID };
const BOTH_ENV = { ...TOKEN_ENV, DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const PARTNER = '6b1e1f0e-2d3c-4a5b-8c9d-0e1f2a3b4c5d';
const XML = '<soapenv:Envelope><soapenv:Body><n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + '<Action>SEND</Action><DocumentId>NONE</DocumentId><Content>PHg+PC94Pg==</Content></n0:DcpPushService></soapenv:Body></soapenv:Envelope>';
// The default reply (DRC_PUSH_REPLY=response): the DcpPushServiceResponse inside the SOAP envelope.
const RESPONSE_XML = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"><ExternalResponse></ExternalResponse><Message><Code></Code><Description></Description></Message><Status>SUCCESS</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>';

// Runs fn while capturing console output.
async function capture(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try { await fn(); } finally { console.log = orig; }
  return logs.join('\n');
}

const pushTo = (t, path, { method = 'POST', headers = {}, body = XML } = {}) => fetch(`${t.base}${path}`, {
  method, headers: { 'Content-Type': 'text/xml; charset=utf-8', ...headers }, body: method === 'GET' ? undefined : body,
});
const onToken = (t, token = TOKEN, headers = {}) => pushTo(t, `/api/v1/drc/push/${token}`, { headers: { systemid: SYSTEM_ID, partnerid: PARTNER, ...headers } });
const rows = (t) => t.db.prepare('SELECT * FROM drc_pushes ORDER BY id').all();

test('a valid token with an allowed systemid is accepted: 200, empty envelope, stored in full', async () => {
  const t = await startTestServer(TOKEN_ENV);
  try {
    let r;
    const logs = await capture(async () => { r = await onToken(t); });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/xml/);
    assert.equal(await r.text(), RESPONSE_XML);
    const [row] = rows(t);
    assert.equal(row.systemid, SYSTEM_ID);
    assert.equal(row.partnerid, PARTNER);
    assert.equal(row.length, Buffer.byteLength(XML, 'utf8'));
    assert.equal(row.body, XML, 'the body was not stored in full');
    assert.equal(row.content_type, 'text/xml; charset=utf-8');
    assert.ok(row.received_at);
    assert.ok(logs.includes('accepted by: token'), logs);
    assert.ok(logs.includes(`[drc push] time=`) && logs.includes(`systemid=${SYSTEM_ID} action=SEND documentType=- documentId=NONE`), logs);
  } finally {
    t.close();
  }
});

test('the summary line shows the action and document; with DRC_PUSH_DEBUG=1 the body start too; the token is redacted', async () => {
  const t = await startTestServer({ ...TOKEN_ENV, DRC_PUSH_DEBUG: '1' });
  try {
    const long = `${XML}<Pad>${'x'.repeat(3000)}</Pad>`;
    const logs = await capture(async () => { await (await pushTo(t, `/api/v1/drc/push/${TOKEN}`, { headers: { systemid: SYSTEM_ID, partnerid: PARTNER }, body: long })).text(); });
    assert.ok(logs.includes('POST /api/v1/drc/push/<redacted> '), logs);
    assert.ok(!logs.includes(TOKEN), 'the token reached the log');
    const lines = logs.split('\n');
    assert.ok(lines.some((l) => /^\[drc push\] Content-Type=text\/xml; charset=utf-8 SOAPAction=- bytes=\d+$/.test(l)), logs);
    assert.ok(lines.some((l) => l.startsWith('[drc push] time=') && l.includes(`systemid=${SYSTEM_ID} action=SEND documentType=- documentId=NONE`)
      && l.includes('reply=response status=SUCCESS duplicate=no')), logs);
  } finally {
    t.close();
  }
});

test('the body log is the first 2000 characters only', async () => {
  const t = await startTestServer({ ...TOKEN_ENV, DRC_PUSH_DEBUG: '1' });
  try {
    const big = `<soapenv:Envelope><soapenv:Body><Op>${'a'.repeat(5000)}</Op></soapenv:Body></soapenv:Envelope>`;
    const logs = await capture(async () => { await (await pushTo(t, `/api/v1/drc/push/${TOKEN}`, { headers: { systemid: SYSTEM_ID }, body: big })).text(); });
    assert.ok(logs.includes(`body (first 2000 characters of ${big.length}):\n${big.slice(0, 2000)}`));
    assert.ok(!logs.includes(big.slice(0, 2001)), 'more than 2000 characters were logged');
    assert.equal(rows(t)[0].body, big, 'the stored body is not the full body');
  } finally {
    t.close();
  }
});

test('a wrong token is refused with 401 and reason "wrong token"; nothing is stored; the token never appears in the log', async () => {
  const t = await startTestServer(TOKEN_ENV);
  try {
    const wrong = 'drc-test-token-WRONG-0123456789abcdef0123456789';
    let r;
    const logs = await capture(async () => { r = await onToken(t, wrong); await r.text(); });
    assert.equal(r.status, 401);
    assert.ok(logs.includes('result=401') && logs.includes('reason: wrong token'), logs);
    assert.ok(!logs.includes(wrong) && !logs.includes(TOKEN), 'a token reached the log');
    assert.ok(logs.includes('POST /api/v1/drc/push/<redacted>'), logs);
    assert.equal(rows(t).length, 0);
  } finally {
    t.close();
  }
});

test('a token that is a prefix of the right one, or the right one with a suffix, is refused', async () => {
  const t = await startTestServer(TOKEN_ENV);
  try {
    for (const bad of [TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase()]) {
      const r = await onToken(t, bad);
      assert.equal(r.status, 401, bad);
      await r.text();
    }
    assert.equal(rows(t).length, 0);
  } finally {
    t.close();
  }
});

test('the right token from a wrong systemid is refused; a missing systemid is refused too', async () => {
  const t = await startTestServer(TOKEN_ENV);
  try {
    let r;
    const logs = await capture(async () => { r = await pushTo(t, `/api/v1/drc/push/${TOKEN}`, { headers: { systemid: 'OTHERSYS' } }); await r.text(); });
    assert.equal(r.status, 401);
    assert.ok(logs.includes('reason: systemid not allowed'), logs);

    const none = await capture(async () => { r = await pushTo(t, `/api/v1/drc/push/${TOKEN}`); await r.text(); });
    assert.equal(r.status, 401);
    assert.ok(none.includes('reason: no systemid header'), none);
    assert.equal(rows(t).length, 0);
  } finally {
    t.close();
  }
});

test('DRC_PUSH_SYSTEM_ID is a comma-separated list; any listed systemid is accepted', async () => {
  const t = await startTestServer({ DRC_PUSH_TOKEN: TOKEN, DRC_PUSH_SYSTEM_ID: ' EDOCAPP , EDOCTST ' });
  try {
    assert.deepEqual(t.config.drc.pushSystemIds, ['EDOCAPP', 'EDOCTST']);
    for (const sid of ['EDOCAPP', 'EDOCTST']) {
      const r = await pushTo(t, `/api/v1/drc/push/${TOKEN}`, { headers: { systemid: sid } });
      assert.equal(r.status, 200, sid);
      await r.text();
    }
    assert.equal(rows(t).length, 2);
  } finally {
    t.close();
  }
});

test('without DRC_PUSH_SYSTEM_ID the token alone is enough, whatever the systemid header says', async () => {
  const t = await startTestServer({ DRC_PUSH_TOKEN: TOKEN });
  try {
    const r = await pushTo(t, `/api/v1/drc/push/${TOKEN}`);
    assert.equal(r.status, 200);
    await r.text();
    assert.equal(rows(t)[0].systemid, null);
  } finally {
    t.close();
  }
});

test('Basic auth still works on /api/v1/drc/push, and on the token path', async () => {
  const t = await startTestServer(BOTH_ENV);
  try {
    let r = await pushTo(t, '/api/v1/drc/push', { headers: { Authorization: BASIC } });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), RESPONSE_XML);

    // Basic is accepted on the token path too, with or without a systemid.
    r = await pushTo(t, '/api/v1/drc/push/not-the-token', { headers: { Authorization: BASIC } });
    assert.equal(r.status, 200);
    await r.text();
    assert.equal(rows(t).length, 2);
    assert.equal(rows(t)[0].systemid, null, 'a Basic push has no systemid header here');
  } finally {
    t.close();
  }
});

test('a wrong Basic password is still refused on /api/v1/drc/push, and no token is accepted there', async () => {
  const t = await startTestServer(BOTH_ENV);
  try {
    const bad = `Basic ${Buffer.from(`${PUSH_USER}:nope`).toString('base64')}`;
    let r = await pushTo(t, '/api/v1/drc/push', { headers: { Authorization: bad } });
    assert.equal(r.status, 401);
    await r.text();
    // The token belongs in the path. On the plain route it is just a wrong password-less request.
    r = await pushTo(t, '/api/v1/drc/push', { headers: { systemid: SYSTEM_ID, Authorization: TOKEN } });
    assert.equal(r.status, 401);
    await r.text();
    assert.equal(rows(t).length, 0);
  } finally {
    t.close();
  }
});

test('the token route answers 401 with the Basic challenge, and no token configured gives a clear reason', async () => {
  const t = await startTestServer({ DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD });
  try {
    let r;
    const logs = await capture(async () => { r = await pushTo(t, '/api/v1/drc/push/anything', { headers: { systemid: SYSTEM_ID } }); await r.text(); });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('www-authenticate'), 'Basic realm="drc-push"');
    assert.ok(logs.includes('reason: no push token configured'), logs);
  } finally {
    t.close();
  }
});

test('with only the token configured, a request with no credentials is refused (401), not 503', async () => {
  const t = await startTestServer(TOKEN_ENV);
  try {
    const r = await pushTo(t, '/api/v1/drc/push', { headers: { systemid: SYSTEM_ID } });
    assert.equal(r.status, 401);
    await r.text();
  } finally {
    t.close();
  }
});

test('with neither Basic nor the token configured, both routes answer 503', async () => {
  const t = await startTestServer({});
  try {
    for (const path of ['/api/v1/drc/push', `/api/v1/drc/push/${TOKEN}`]) {
      const r = await pushTo(t, path, { headers: { systemid: SYSTEM_ID } });
      assert.equal(r.status, 503, path);
      await r.text();
    }
  } finally {
    t.close();
  }
});

test('a push that the parser does not recognise is still stored and answered 200', async () => {
  const t = await startTestServer(TOKEN_ENV);
  try {
    const odd = '<Something xmlns="urn:example"><Field>value</Field></Something>';
    const r = await pushTo(t, `/api/v1/drc/push/${TOKEN}`, { headers: { systemid: SYSTEM_ID }, body: odd });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), RESPONSE_XML);
    assert.equal(rows(t)[0].body, odd);
  } finally {
    t.close();
  }
});

test('DRC_PUSH_REPLY=soap keeps the old DcpPushServiceResponse reply', async () => {
  const t = await startTestServer({ ...BOTH_ENV, DRC_PUSH_REPLY: 'soap' });
  try {
    const r = await pushTo(t, '/api/v1/drc/push', { headers: { Authorization: BASIC } });
    assert.match(await r.text(), /<n0:DcpPushServiceResponse/);
  } finally {
    t.close();
  }
});

test('the token must be at least 32 characters, like the other secrets', () => {
  assert.throws(() => testConfig({ DRC_PUSH_TOKEN: 'short' }), /DRC_PUSH_TOKEN is too short/);
  assert.equal(testConfig({ DRC_PUSH_TOKEN: TOKEN }).drc.pushToken, TOKEN);
  assert.equal(testConfig({}).drc.pushToken, null);
});

test('checkPushToken: the token is compared exactly, and the system list is optional', () => {
  assert.deepEqual(checkPushToken(TOKEN, SYSTEM_ID, TOKEN, [SYSTEM_ID]), { ok: true, reason: null });
  assert.equal(checkPushToken(TOKEN, undefined, TOKEN, []).ok, true);
  assert.equal(checkPushToken('', SYSTEM_ID, TOKEN, []).reason, 'wrong token');
  assert.equal(checkPushToken(TOKEN, SYSTEM_ID, null, []).reason, 'no push token configured');
});

test('redactPushPath hides the token segment and keeps the rest of the path', () => {
  assert.equal(redactPushPath(`/api/v1/drc/push/${TOKEN}`), '/api/v1/drc/push/<redacted>');
  assert.equal(redactPushPath(`/api/v1/drc/push/${TOKEN}?x=1`), '/api/v1/drc/push/<redacted>?x=1');
  assert.equal(redactPushPath('/api/v1/drc/push?lang=en'), '/api/v1/drc/push?lang=en');
});
