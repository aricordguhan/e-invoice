const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');
const { authInfo, checkPushAuth, logPushIn } = require('../src/drc-push-in');

// Test-only credentials and secrets (not real).
const PUSH_USER = 'drc-test-user';
const PUSH_PASSWORD = 'drc-test-password-0123456789';
const PUSH_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const GOOD = basic(PUSH_USER, PUSH_PASSWORD);
const SECRETS = ['SESSIONSECRET-123', 'CSRFSECRET-456', 'APIKEYSECRET-789', PUSH_PASSWORD, GOOD.slice(6), 'BEARERSECRET-000'];
const XML = '<soapenv:Envelope><soapenv:Body><n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + '<Action>SEND</Action><DocumentId>NONE</DocumentId><Content>PHg+PC94Pg==</Content></n0:DcpPushService></soapenv:Body></soapenv:Envelope>';

// Runs fn while capturing console output.
async function capture(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try { await fn(); } finally { console.log = orig; }
  return logs.join('\n');
}

const pushIn = (t, { method = 'POST', headers = {}, body = XML } = {}) => fetch(`${t.base}/api/v1/drc/push`, {
  method, headers: { 'Content-Type': 'text/xml; charset=utf-8', ...headers }, body: method === 'GET' || method === 'HEAD' ? undefined : body,
});

test('authInfo: scheme and Basic username only; the password is separate and never in the scheme', () => {
  assert.deepEqual(authInfo(undefined).scheme, 'none');
  assert.equal(authInfo('Bearer abc').scheme, 'Bearer');
  assert.equal(authInfo('Digest x=y').scheme, 'other');
  const b = authInfo(GOOD);
  assert.equal(b.scheme, 'Basic');
  assert.equal(b.user, PUSH_USER);
  assert.equal(b.password, PUSH_PASSWORD);
  assert.equal(authInfo('Basic bm9jb2xvbg==').malformed, true, 'no colon in the credentials');
});

test('checkPushAuth gives one reason per failure, and passes the right credentials', () => {
  assert.deepEqual(checkPushAuth(undefined, PUSH_USER, PUSH_PASSWORD).reason, 'no auth header');
  assert.equal(checkPushAuth('Bearer BEARERSECRET-000', PUSH_USER, PUSH_PASSWORD).reason, 'wrong scheme');
  assert.equal(checkPushAuth(basic('someone-else', PUSH_PASSWORD), PUSH_USER, PUSH_PASSWORD).reason, 'wrong user');
  assert.equal(checkPushAuth(basic(PUSH_USER, 'nope'), PUSH_USER, PUSH_PASSWORD).reason, 'wrong password');
  assert.equal(checkPushAuth('Basic bm9jb2xvbg==', PUSH_USER, PUSH_PASSWORD).reason, 'malformed Basic credentials');
  assert.equal(checkPushAuth(GOOD, PUSH_USER, PUSH_PASSWORD).ok, true);
});

test('a POST with no Authorization header is logged with auth=none and result=401, and says why', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    let r;
    const logs = await capture(async () => { r = await pushIn(t); await r.text(); });
    assert.equal(r.status, 401);
    assert.match(logs, /\[drc push-in\] \d{4}-\d{2}-\d{2}T\S+ POST \/api\/v1\/drc\/push ct=text\/xml; charset=utf-8 len=\d+ ua=\S+ auth=none user=- result=401/);
    assert.match(logs, /\[drc push-in\]   reason: no auth header/);
  } finally {
    t.close();
  }
});

test('each 401 reason is logged: wrong scheme, wrong user, wrong password; the password is never printed', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    const cases = [
      { headers: { Authorization: 'Bearer BEARERSECRET-000' }, reason: 'wrong scheme', scheme: 'Bearer' },
      { headers: { Authorization: basic('someone-else', PUSH_PASSWORD) }, reason: 'wrong user', scheme: 'Basic', user: 'someone-else' },
      { headers: { Authorization: basic(PUSH_USER, 'nope') }, reason: 'wrong password', scheme: 'Basic', user: PUSH_USER },
    ];
    for (const c of cases) {
      let r;
      const logs = await capture(async () => { r = await pushIn(t, { headers: c.headers }); await r.text(); });
      assert.equal(r.status, 401, c.reason);
      assert.ok(logs.includes(`auth=${c.scheme} user=${c.user || '-'} result=401`), `${c.reason}: ${logs}`);
      assert.ok(logs.includes(`reason: ${c.reason}`), c.reason);
      assert.ok(!logs.includes(PUSH_PASSWORD), 'the password reached the log');
      assert.ok(!logs.includes('nope') || c.reason !== 'wrong password', 'the wrong password reached the log');
      assert.ok(!logs.includes(GOOD.slice(6)), 'the encoded credentials reached the log');
    }
  } finally {
    t.close();
  }
});

test('a correct request is logged with auth=Basic, the username, result=200 and is processed as before', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    let r;
    const logs = await capture(async () => { r = await pushIn(t, { headers: { Authorization: GOOD } }); });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /DcpPushServiceResponse xmlns:ns0="urn:sap-com:document:sap:soap:functions:mc-style"\/>/);
    assert.ok(logs.includes(`auth=Basic user=${PUSH_USER} result=200`), logs);
    assert.ok(!logs.includes('reason:'), 'a reason was logged for a success');
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM drc_pushes').get().n, 1);
  } finally {
    t.close();
  }
});

test('all headers are logged (DRC_PUSH_DEBUG=1), with authorization, cookie and x-csrf-token redacted', async () => {
  const t = await startTestServer({ ...PUSH_ENV, DRC_PUSH_DEBUG: '1' });
  try {
    const logs = await capture(async () => {
      await pushIn(t, {
        headers: {
          Authorization: GOOD, Cookie: 'edoc_session=SESSIONSECRET-123', 'X-CSRF-Token': 'CSRFSECRET-456',
          'X-API-Key': 'APIKEYSECRET-789', 'User-Agent': 'SAP-BTP-Destination/1.0', 'SOAPAction': '"urn:x"',
        },
      });
    });
    assert.match(logs, /\[drc push-in\]   authorization: <redacted>/);
    assert.match(logs, /\[drc push-in\]   cookie: <redacted>/);
    assert.match(logs, /\[drc push-in\]   x-csrf-token: <redacted>/);
    assert.match(logs, /\[drc push-in\]   soapaction: "urn:x"/);
    assert.match(logs, /\[drc push-in\]   user-agent: SAP-BTP-Destination\/1\.0/);
    for (const s of SECRETS) assert.ok(!logs.includes(s), `a secret reached the log: ${s.slice(0, 8)}…`);
  } finally {
    t.close();
  }
});

test('the CSRF handshake: GET and HEAD with X-CSRF-Token: fetch get 200 and x-csrf-token: dummy, without auth', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    let g;
    const logs = await capture(async () => {
      g = await fetch(`${t.base}/api/v1/drc/push`, { headers: { 'X-CSRF-Token': 'Fetch' } });
      await g.text();
    });
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('x-csrf-token'), 'dummy');
    assert.match(logs, /GET \/api\/v1\/drc\/push .* auth=none user=- result=200/);
    assert.ok(!logs.includes('Fetch') || logs.includes('x-csrf-token: <redacted>'));

    const h = await fetch(`${t.base}/api/v1/drc/push`, { method: 'HEAD', headers: { 'X-CSRF-Token': 'fetch' } });
    assert.equal(h.status, 200);
    assert.equal(h.headers.get('x-csrf-token'), 'dummy');
  } finally {
    t.close();
  }
});

test('a GET without the handshake header still needs auth (401 with reason)', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    let r;
    const logs = await capture(async () => { r = await pushIn(t, { method: 'GET' }); await r.text(); });
    assert.equal(r.status, 401);
    assert.ok(logs.includes('GET /api/v1/drc/push') && logs.includes('result=401') && logs.includes('reason: no auth header'));
  } finally {
    t.close();
  }
});

test('every method is logged: an authenticated PUT is answered 200 with no body and not stored', async () => {
  const t = await startTestServer(PUSH_ENV);
  try {
    let r;
    const logs = await capture(async () => { r = await pushIn(t, { method: 'PUT', headers: { Authorization: GOOD } }); });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '');
    assert.ok(logs.includes('PUT /api/v1/drc/push') && logs.includes('result=200'));
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM drc_pushes').get().n, 0);
  } finally {
    t.close();
  }
});

test('when the push credentials are not configured the request is logged with result=503', async () => {
  const t = await startTestServer({});
  try {
    let r;
    const logs = await capture(async () => { r = await pushIn(t, { headers: { Authorization: GOOD } }); await r.text(); });
    assert.equal(r.status, 503);
    assert.ok(logs.includes('result=503') && logs.includes('reason: DRC_PUSH_USER/DRC_PUSH_PASSWORD and DRC_PUSH_TOKEN are not set'));
  } finally {
    t.close();
  }
});

test('logPushIn writes the request line, the reason and the redacted headers', () => {
  const lines = [];
  const req = {
    method: 'POST', originalUrl: '/api/v1/drc/push?token=TOPSECRET&lang=en',
    get: (n) => ({ 'content-type': 'text/xml', 'content-length': '12', 'user-agent': 'UA' })[n.toLowerCase()],
    headers: { authorization: GOOD, cookie: 'a=SESSIONSECRET-123', host: 'example.test' },
  };
  logPushIn((l) => lines.push(l), req, { info: authInfo(GOOD), result: 401, reason: 'wrong password', debug: true });
  const all = lines.join('\n');
  assert.match(all, /POST \/api\/v1\/drc\/push\?token=<redacted>&lang=en ct=text\/xml len=12 ua=UA auth=Basic user=drc-test-user result=401/);
  assert.ok(all.includes('reason: wrong password'));
  assert.ok(all.includes('authorization: <redacted>') && all.includes('cookie: <redacted>') && all.includes('host: example.test'));
  assert.ok(!all.includes('TOPSECRET') && !all.includes('SESSIONSECRET-123') && !all.includes(PUSH_PASSWORD));
});
