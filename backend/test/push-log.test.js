const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTestServer } = require('./helpers');

// Test-only credentials and secrets (not real).
const PUSH_USER = 'drc-log-user';
const PUSH_PASSWORD = 'drc-log-password-0123456789';
const TOKEN = 'drc-log-token-0123456789abcdef0123456789abcdef';
const SYSTEM_ID = 'EDOCAPP';
const BASIC = `Basic ${Buffer.from(`${PUSH_USER}:${PUSH_PASSWORD}`).toString('base64')}`;
const BASIC_ENV = { DRC_PUSH_USER: PUSH_USER, DRC_PUSH_PASSWORD: PUSH_PASSWORD };
const BOTH_ENV = { ...BASIC_ENV, DRC_PUSH_TOKEN: TOKEN, DRC_PUSH_SYSTEM_ID: SYSTEM_ID };
const BODY_MARKER = 'BODY-MARKER-must-not-be-logged';
const XML = '<soapenv:Envelope><soapenv:Body><n0:DcpPushService xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">'
  + `<Action>SEND</Action><DocumentId>NONE</DocumentId><Content>PHg+PC94Pg==</Content><Pad>${BODY_MARKER}</Pad></n0:DcpPushService></soapenv:Body></soapenv:Envelope>`;
const TDD_RECEIPT = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-push-37-tdd_receipt.xml'), 'utf8');
// The default reply (DRC_PUSH_REPLY=response) for a stored push.
const RESPONSE_XML = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"><ExternalResponse></ExternalResponse><Message><Code></Code><Description></Description></Message><Status>SUCCESS</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>';

const push = async (t, { pathName = '/api/v1/drc/push', headers = { Authorization: BASIC }, body = XML, method = 'POST' } = {}) => {
  const r = await fetch(`${t.base}${pathName}`, { method, headers: { 'Content-Type': 'text/xml; charset=utf-8', ...headers }, body });
  return { status: r.status, text: await r.text(), headers: r.headers };
};
const allLog = (t) => t.db.prepare('SELECT * FROM drc_push_log ORDER BY id').all();
const pushes = (t) => t.db.prepare('SELECT * FROM drc_pushes ORDER BY id').all();
// The log row is written after the reply has gone out: wait for it.
async function logRows(t, n) {
  for (let i = 0; i < 200; i++) {
    const rows = allLog(t);
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 10));
  }
  return allLog(t);
}
async function finish(t) {
  await t.svc.drcIdle();
  t.close();
}

test('an accepted push writes one row: HTTP 200, SUCCESS, push_id, kind and document id', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    const r = await push(t, { body: TDD_RECEIPT });
    assert.equal(r.status, 200);
    const rows = await logRows(t, 1);
    assert.equal(rows.length, 1);
    const [row] = rows;
    const [stored] = pushes(t);
    assert.equal(row.http_status, 200);
    assert.equal(row.reply_status, 'SUCCESS');
    assert.equal(row.reason, 'stored');
    assert.equal(row.method, 'POST');
    assert.equal(row.path_kind, 'basic');
    assert.equal(Number(row.push_id), Number(stored.id));
    assert.equal(row.kind, 'TDD_RECEIPT');
    assert.equal(row.action, 'MAP_AND_SEND_TDD');
    assert.equal(row.document_id, 'FDC-EXT-TEST-0016');
    assert.equal(row.bytes, Buffer.byteLength(TDD_RECEIPT, 'utf8'));
    assert.ok(row.duration_ms >= 0);
    assert.ok(row.at);
  } finally {
    await finish(t);
  }
});

test('bad credentials: one row with HTTP 401 and "bad credentials", nothing stored', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    const wrong = `Basic ${Buffer.from(`${PUSH_USER}:wrong-password-xyz`).toString('base64')}`;
    const r = await push(t, { headers: { Authorization: wrong }, body: TDD_RECEIPT });
    assert.equal(r.status, 401);
    assert.equal(r.text, '{"error":"Unauthorized"}');
    const rows = await logRows(t, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].http_status, 401);
    assert.equal(rows[0].reason, 'bad credentials');
    assert.equal(rows[0].reply_status, null);
    assert.equal(rows[0].push_id, null);
    assert.equal(rows[0].kind, 'TDD_RECEIPT');
    assert.equal(rows[0].action, 'MAP_AND_SEND_TDD');
    assert.equal(rows[0].document_id, 'FDC-EXT-TEST-0016');
    assert.equal(pushes(t).length, 0);
  } finally {
    await finish(t);
  }
});

test('push not configured: one row with HTTP 503', async () => {
  const t = await startTestServer();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await push(t, { body: TDD_RECEIPT });
    assert.equal(r.status, 503);
    assert.equal(r.text, '{"error":"DRC push is not configured: set DRC_PUSH_USER and DRC_PUSH_PASSWORD, or DRC_PUSH_TOKEN"}');
    const rows = await logRows(t, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].http_status, 503);
    assert.equal(rows[0].reason, 'push not configured');
    assert.equal(rows[0].kind, 'TDD_RECEIPT');
    assert.equal(rows[0].action, 'MAP_AND_SEND_TDD');
    assert.equal(rows[0].document_id, 'FDC-EXT-TEST-0016');
    assert.equal(pushes(t).length, 0);
  } finally {
    console.warn = warn;
    await finish(t);
  }
});

test('body too large: one row with HTTP 400', async () => {
  const t = await startTestServer({ ...BASIC_ENV, DRC_PUSH_MAX_BODY: '1kb' });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await push(t, { body: `<x>${'a'.repeat(5000)}</x>` });
    assert.equal(r.status, 400);
    const rows = await logRows(t, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].http_status, 400);
    assert.equal(rows[0].reason, 'body too large');
    assert.equal(rows[0].kind, null);
    assert.equal(pushes(t).length, 0);
  } finally {
    console.warn = warn;
    await finish(t);
  }
});

test('a duplicate push is logged as "duplicate" and creates no second original push', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    assert.equal((await push(t)).status, 200);
    await t.svc.drcIdle();
    assert.equal((await push(t)).status, 200);
    const rows = await logRows(t, 2);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].reason, 'stored');
    assert.equal(rows[1].reason, 'duplicate');
    assert.equal(rows[1].reply_status, 'SUCCESS');
    // The existing behaviour keeps the re-sent copy for the record, linked by duplicate_of.
    const originals = pushes(t).filter((p) => p.duplicate_of === null);
    assert.equal(originals.length, 1, 'a second original push was stored');
  } finally {
    await finish(t);
  }
});

test('the log never holds the password, the token, the Authorization header or the body', async () => {
  const t = await startTestServer(BOTH_ENV);
  try {
    await push(t);
    await push(t, { headers: { Authorization: `Basic ${Buffer.from(`${PUSH_USER}:wrong-password-xyz`).toString('base64')}` } });
    await push(t, { pathName: `/api/v1/drc/push/${TOKEN}`, headers: { systemid: SYSTEM_ID }, body: XML.replace('NONE', 'OTHER') });
    await push(t, { pathName: '/api/v1/drc/push/not-the-token-0123456789', headers: { systemid: SYSTEM_ID } });
    const rows = await logRows(t, 4);
    assert.equal(rows.length, 4);
    assert.equal(rows[2].path_kind, 'token');
    const dump = JSON.stringify(rows);
    for (const secret of [PUSH_PASSWORD, 'wrong-password-xyz', TOKEN, 'not-the-token-0123456789', BASIC, BASIC.slice(6), BODY_MARKER, '<soapenv:Envelope', 'PHg+PC94Pg==']) {
      assert.ok(!dump.includes(secret), `the log contains ${secret}`);
    }
  } finally {
    await finish(t);
  }
});

test('/api/drc/push-log is admin-only; ?result=failed returns only failures', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    await push(t);
    await push(t, { headers: {} });
    await logRows(t, 2);

    const all = await t.ui('/api/drc/push-log');
    assert.equal(all.status, 200);
    assert.equal(all.body.length, 2);
    assert.ok(all.body[0].id > all.body[1].id, 'not newest first');
    const failed = await t.ui('/api/drc/push-log?result=failed');
    assert.equal(failed.body.length, 1);
    assert.ok(failed.body.every((r) => r.http_status !== 200 || r.reply_status === 'FAILURE'));
    assert.equal(failed.body[0].result, 'failed');
    const success = await t.ui('/api/drc/push-log?result=success');
    assert.equal(success.body.length, 1);
    assert.equal(success.body[0].reason, 'stored');
    assert.match(success.body[0].view, /^\/api\/drc\/pushes\/\d+\/view$/);

    // A viewer gets the summary but not the log.
    assert.equal((await t.ui('/api/users', { method: 'POST', body: JSON.stringify({ username: 'log-viewer', password: 'viewer-password-123', role: 'viewer' }) })).status, 200);
    const login = await fetch(`${t.base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'edoc-ui' },
      body: JSON.stringify({ username: 'log-viewer', password: 'viewer-password-123' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${t.base}/api/drc/push-log`, { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await fetch(`${t.base}/api/drc/push-log/summary`, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(`${t.base}/api/drc/push-log`)).status, 401);
  } finally {
    await finish(t);
  }
});

test('the summary counts match the rows', async () => {
  const t = await startTestServer({ ...BASIC_ENV, DRC_PUSH_MAX_BODY: '2kb' });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await push(t);
    await push(t, { body: XML.replace('NONE', 'SECOND') });
    await push(t, { headers: {} });
    await push(t, { body: `<x>${'a'.repeat(5000)}</x>` });
    const rows = await logRows(t, 4);
    assert.equal(rows.length, 4);
    const s = (await t.ui('/api/drc/push-log/summary')).body;
    assert.deepEqual({ total: s.last24h.total, success: s.last24h.success, failed: s.last24h.failed }, { total: 4, success: 2, failed: 2 });
    assert.deepEqual({ total: s.last7d.total, success: s.last7d.success, failed: s.last7d.failed }, { total: 4, success: 2, failed: 2 });
    const byReason = Object.fromEntries(s.last24h.failedByReason.map((r) => [r.reason, r.n]));
    assert.deepEqual(byReason, { 'bad credentials': 1, 'body too large': 1 });
    assert.equal(s.lastFailure.reason, 'body too large');
    assert.equal(s.lastFailure.httpStatus, 400);
    assert.ok(s.lastSuccess.at);
  } finally {
    console.warn = warn;
    await finish(t);
  }
});

test('the summary shows the last C5 receipt', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    assert.equal((await t.ui('/api/drc/push-log/summary')).body.lastC5Receipt, null);
    await push(t, { body: TDD_RECEIPT });
    await logRows(t, 1);
    const wrong = `Basic ${Buffer.from(`${PUSH_USER}:wrong-password-xyz`).toString('base64')}`;
    const refused = await push(t, { headers: { Authorization: wrong }, body: TDD_RECEIPT });
    assert.equal(refused.status, 401);
    await logRows(t, 2);
    const s = (await t.ui('/api/drc/push-log/summary')).body;
    assert.equal(s.lastC5Receipt.label, 'Receipt from FTA (C5)');
    assert.ok(s.lastC5Receipt.at);
    assert.deepEqual({ total: s.c5.last24h.total, success: s.c5.last24h.success, failed: s.c5.last24h.failed }, { total: 2, success: 1, failed: 1 });
    assert.deepEqual({ total: s.c5.last7d.total, success: s.c5.last7d.success, failed: s.c5.last7d.failed }, { total: 2, success: 1, failed: 1 });
    assert.equal(s.lastC5Failure.reason, 'bad credentials');
    assert.equal(s.lastC5Failure.httpStatus, 401);
    assert.equal(s.lastC5Failure.documentId, 'FDC-EXT-TEST-0016');
    assert.ok(s.lastC5Failure.at);
  } finally {
    await finish(t);
  }
});

test('?kind=TDD_RECEIPT&result=failed returns only failed C5 rows', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    await push(t, { body: TDD_RECEIPT });
    await logRows(t, 1);
    const wrong = `Basic ${Buffer.from(`${PUSH_USER}:wrong-password-xyz`).toString('base64')}`;
    await push(t, { headers: { Authorization: wrong }, body: TDD_RECEIPT });
    await push(t, { headers: { Authorization: wrong }, body: XML });
    await logRows(t, 3);

    const failedC5 = await t.ui('/api/drc/push-log?kind=TDD_RECEIPT&result=failed');
    assert.equal(failedC5.status, 200);
    assert.equal(failedC5.body.length, 1);
    assert.equal(failedC5.body[0].kind, 'TDD_RECEIPT');
    assert.equal(failedC5.body[0].result, 'failed');
    assert.equal(failedC5.body[0].http_status, 401);
  } finally {
    await finish(t);
  }
});

test('a failing log insert does not change the reply SAP gets', async () => {
  const t = await startTestServer(BASIC_ENV);
  const warnings = [];
  const warn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    t.db.exec('DROP TABLE drc_push_log');
    const r = await push(t);
    assert.equal(r.status, 200);
    assert.equal(r.text, RESPONSE_XML);
    assert.match(r.headers.get('content-type'), /^text\/xml; charset=UTF-8$/);
    assert.equal(pushes(t).length, 1, 'the push was not stored');
    for (let i = 0; i < 200 && !warnings.some((w) => w.includes('[drc push-log]')); i++) await new Promise((res) => setTimeout(res, 10));
    assert.ok(warnings.some((w) => w.includes('[drc push-log] could not write the log row')), warnings.join('\n'));
    // A refused push is answered the same way too.
    assert.equal((await push(t, { headers: {} })).status, 401);
  } finally {
    console.warn = warn;
    await finish(t);
  }
});

test('GET /api/documents filters by responseStatus', async () => {
  const t = await startTestServer(BASIC_ENV);
  try {
    const none = await t.ui('/api/documents?responseStatus=PENDING,FAILED');
    assert.equal(none.status, 200);
    assert.equal(none.body.total, 0);
    const all = await t.ui('/api/documents?responseStatus=NONE');
    assert.equal(all.status, 200);
    assert.ok(all.body.rows.every((r) => r.response_status === 'NONE'));
  } finally {
    await finish(t);
  }
});
