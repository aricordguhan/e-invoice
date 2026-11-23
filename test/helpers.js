// Test-only settings. These values are throwaway fixtures, not real secrets;
// .env is never read by the tests (envFile: false).
const { loadConfig } = require('../src/config');
const { openDb, bootstrap } = require('../src/db');
const { createApp } = require('../src/app');

const TEST_ENV = {
  SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789',
  API_KEY_PEPPER: 'test-api-key-pepper-0123456789abcdef0123456789',
  ADMIN_USERNAME: 'admin',
  ADMIN_INITIAL_PASSWORD: 'test-admin-password',
  DATABASE_PATH: ':memory:',
  API_KEY_SAP_S4_PROD: 'test-key-sap',
  API_KEY_ORACLE_EBS: 'test-key-oracle',
  SIMULATOR_DELAY_MS: '0',
  RETRY_BASE_MS: '0',
};

const testConfig = (overrides = {}) => loadConfig({ env: { ...TEST_ENV, ...overrides }, envFile: false });

// Starts the app on a random port and signs in as the test admin.
async function startTestServer(overrides = {}) {
  const config = testConfig(overrides);
  const db = openDb(config.databasePath);
  bootstrap(db, config, { log: () => {} });
  const { app, svc } = createApp({ db, config });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'edoc-ui' },
    body: JSON.stringify({ username: TEST_ENV.ADMIN_USERNAME, password: TEST_ENV.ADMIN_INITIAL_PASSWORD }),
  });
  if (res.status !== 200) throw new Error(`test login failed: ${res.status}`);
  const cookie = res.headers.get('set-cookie').split(';')[0];

  const ui = (path, opts = {}) => fetch(`${base}${path}`, {
    ...opts,
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'edoc-ui', ...opts.headers },
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const ingest = (body, key = TEST_ENV.API_KEY_SAP_S4_PROD) => fetch(`${base}/api/v1/documents`, {
    method: 'POST', headers: { 'X-API-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const drain = async (n = 3) => { for (let i = 0; i < n; i++) await svc.tick(); };

  return { config, db, svc, server, base, cookie, ui, ingest, drain, close: () => server.close() };
}

module.exports = { TEST_ENV, testConfig, startTestServer };
