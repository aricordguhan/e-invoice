const test = require('node:test');
const assert = require('node:assert');
const { createDrcConnector, classify } = require('../src/authority/drc');

const SETTINGS = {
  baseUrl: 'https://drc.example.com/', tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', clientSecret: 'sec',
  submitPath: '/api/edocuments', statusPath: '/api/edocuments/{id}/status', sendAs: 'payload', countries: ['AE'],
};

// Fake fetch: replies are queued per "METHOD url".
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, ...opts });
    const r = routes[`${opts.method} ${url}`];
    if (!r) throw new TypeError('fetch failed');
    const { status = 200, body = {}, headers = {} } = typeof r === 'function' ? r(opts) : r;
    return { ok: status < 400, status, headers: new Headers(headers), text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
}

const token = { 'POST https://auth.example.com/oauth/token': { body: { access_token: 'T1', expires_in: 3600 } } };

test('DRC: submit sends the generated XML with a bearer token and returns DRC\'s ID', async () => {
  const f = fakeFetch({ ...token, 'POST https://drc.example.com/api/edocuments': { status: 201, body: { d: { eDocumentId: 'E-1' } } } });
  const drc = createDrcConnector(SETTINGS, { fetchImpl: f });
  const { ticket } = await drc.submit({ country: 'AE', payload: '<Invoice/>', format: 'xml', reference: 'AE-1', doc: {} });
  assert.equal(ticket, 'E-1');
  const send = f.calls[1];
  assert.equal(send.headers.Authorization, 'Bearer T1');
  assert.equal(send.headers['Content-Type'], 'application/xml');
  assert.equal(send.body, '<Invoice/>');
  assert.match(f.calls[0].headers.Authorization, /^Basic /);
});

test('DRC: the token is reused until it expires', async () => {
  const f = fakeFetch({ ...token, 'POST https://drc.example.com/api/edocuments': { body: { id: 'E-2' } } });
  const drc = createDrcConnector(SETTINGS, { fetchImpl: f });
  await drc.submit({ country: 'AE', payload: '<a/>', format: 'xml', doc: {} });
  await drc.submit({ country: 'AE', payload: '<a/>', format: 'xml', doc: {} });
  assert.equal(f.calls.filter((c) => c.url.includes('oauth')).length, 1);
});

test('DRC: status maps DRC states to cockpit states', async () => {
  let reply = { status: 'IN_PROCESS' };
  const f = fakeFetch({ ...token, 'GET https://drc.example.com/api/edocuments/E-3/status': () => ({ body: reply }) });
  const drc = createDrcConnector(SETTINGS, { fetchImpl: f });
  assert.equal((await drc.status({ ticket: 'E-3' })).state, 'PENDING');
  reply = { status: 'REPORTED', uuid: 'U-9' };
  const ok = await drc.status({ ticket: 'E-3' });
  assert.equal(ok.state, 'ACCEPTED');
  assert.equal(ok.reference, 'U-9');
  reply = { status: 'REJECTED', message: 'Buyer not registered' };
  const bad = await drc.status({ ticket: 'E-3' });
  assert.equal(bad.state, 'REJECTED');
  assert.equal(bad.messages[0].message, 'Buyer not registered');
});

test('DRC: network errors and 5xx are retryable, 4xx and bad login are not', async () => {
  const down = createDrcConnector(SETTINGS, { fetchImpl: fakeFetch({ ...token }) });
  await assert.rejects(down.submit({ country: 'AE', payload: '<a/>', format: 'xml', doc: {} }), (e) => e.retryable === true);
  const busy = createDrcConnector(SETTINGS, { fetchImpl: fakeFetch({ ...token, 'POST https://drc.example.com/api/edocuments': { status: 503 } }) });
  await assert.rejects(busy.submit({ country: 'AE', payload: '<a/>', format: 'xml', doc: {} }), (e) => e.retryable === true);
  const bad = createDrcConnector(SETTINGS, { fetchImpl: fakeFetch({ ...token, 'POST https://drc.example.com/api/edocuments': { status: 400, body: { error: { message: 'Schema error' } } } }) });
  await assert.rejects(bad.submit({ country: 'AE', payload: '<a/>', format: 'xml', doc: {} }), (e) => e.retryable === false && /Schema error/.test(e.message));
  const login = createDrcConnector(SETTINGS, { fetchImpl: fakeFetch({ 'POST https://auth.example.com/oauth/token': { status: 401, body: { error: 'invalid_client' } } }) });
  await assert.rejects(login.checkLogin(), (e) => e.retryable === false && /login failed/.test(e.message));
});

test('DRC: missing settings give a clear, non-retryable error', async () => {
  const drc = createDrcConnector({ ...SETTINGS, submitPath: null }, { fetchImpl: fakeFetch({}) });
  await assert.rejects(drc.submit({ country: 'AE', payload: '<a/>', format: 'xml', doc: {} }), (e) => e.retryable === false && /DRC_SUBMIT_PATH/.test(e.message));
});

test('DRC: classify', () => {
  assert.equal(classify('Accepted'), 'ACCEPTED');
  assert.equal(classify('PROCESS_ERROR'), 'REJECTED');
  assert.equal(classify('WAITING'), 'PENDING');
});
