const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, describeConfig, ConfigError, requireInitialAdminPassword } = require('../src/config');
const { openDb, bootstrap, hashApiKey, legacyHashApiKey, findSourceSystemByKey } = require('../src/db');
const { TEST_ENV, testConfig, startTestServer } = require('./helpers');

const tmpEnv = (text) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edoc-env-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, text);
  return file;
};

test('.env file is loaded; real environment variables win', async () => {
  const file = tmpEnv(`PORT=4100\nHOST=0.0.0.0\nCOOKIE_SECURE=1\nJWT_SECRET=${'s'.repeat(40)}\nAPI_KEY_PEPPER=${'p'.repeat(40)}\nUAE_ASP_BASE_URL=https://asp.example\nAUTHORITY_MODE=live\n`);
  const c = loadConfig({ envFile: file, env: { PORT: '4200' } });
  assert.equal(c.server.port, 4200);
  assert.equal(c.server.host, '0.0.0.0');
  assert.equal(c.server.cookieSecure, true);
  assert.equal(c.authorityMode, 'live');
  assert.equal(c.connectors.AE.baseUrl, 'https://asp.example');
  assert.equal(c.connectors.AE.clientSecret, null);
  assert.ok(c.meta.envFileLoaded);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.server));
});

test('defaults when optional variables are empty', async () => {
  const c = testConfig({ PORT: '', HOST: '', AUTHORITY_MODE: '' });
  assert.equal(c.server.port, 3000);
  assert.equal(c.server.host, '127.0.0.1');
  assert.equal(c.authorityMode, 'simulator');
  assert.equal(c.server.cookieSecure, false);
});

test('startup stops with the name of a missing or weak required setting', async () => {
  const base = { ...TEST_ENV };
  for (const name of ['JWT_SECRET', 'API_KEY_PEPPER']) {
    const env = { ...base };
    delete env[name];
    assert.throws(() => loadConfig({ env, envFile: false }), (e) => e instanceof ConfigError && e.message.includes(name));
    assert.throws(() => loadConfig({ env: { ...base, [name]: 'short' }, envFile: false }), (e) => e.message.includes(name) && /too short/.test(e.message));
  }
  assert.throws(() => testConfig({ AUTHORITY_MODE: 'prod' }), /AUTHORITY_MODE/);
  assert.throws(() => testConfig({ PORT: 'abc' }), /PORT/);
  assert.throws(() => testConfig({ COOKIE_SECURE: 'yes' }), /COOKIE_SECURE/);
});

test('ADMIN_INITIAL_PASSWORD is required only on first run', async () => {
  const noPw = testConfig({ ADMIN_INITIAL_PASSWORD: '' });
  const db = openDb(':memory:');
  await assert.rejects(bootstrap(db, noPw, { log: () => {} }), (e) => e instanceof ConfigError && e.message.includes('ADMIN_INITIAL_PASSWORD'));
  assert.throws(() => requireInitialAdminPassword(testConfig({ ADMIN_INITIAL_PASSWORD: 'short' })), /too short/);
  await bootstrap(db, testConfig(), { log: () => {} }); // first run with a password
  await assert.doesNotReject(bootstrap(db, noPw, { log: () => {} })); // later runs without
});

test('startup log names variables but never prints values', async () => {
  const c = testConfig();
  const lines = [];
  const text = describeConfig(c);
  await bootstrap(openDb(':memory:'), c, { log: (l) => lines.push(l) });
  const all = [text, ...lines].join('\n');
  assert.match(all, /JWT_SECRET/);
  for (const [name, value] of Object.entries(TEST_ENV)) {
    if (['DATABASE_PATH', 'ADMIN_USERNAME', 'SIMULATOR_DELAY_MS', 'RETRY_BASE_MS'].includes(name)) continue;
    assert.ok(!all.includes(value), `${name} value leaked into the log`);
  }
});

test('API keys from .env are stored only as peppered hashes', async () => {
  const c = testConfig();
  const db = openDb(':memory:');
  await bootstrap(db, c, { log: () => {} });
  const rows = db.prepare('SELECT * FROM source_systems').all();
  assert.deepEqual(rows.map((r) => r.id).sort(), ['ORACLE-EBS', 'SAP-S4-PROD']); // DYNAMICS key not set
  const dump = JSON.stringify(rows);
  assert.ok(!dump.includes(TEST_ENV.API_KEY_SAP_S4_PROD));
  const sap = rows.find((r) => r.id === 'SAP-S4-PROD');
  assert.equal(sap.api_key_hash, hashApiKey(TEST_ENV.API_KEY_SAP_S4_PROD, c.apiKeyPepper));
  assert.notEqual(sap.api_key_hash, legacyHashApiKey(TEST_ENV.API_KEY_SAP_S4_PROD));
  assert.equal(sap.managed_by_env, 1);
  assert.equal((await findSourceSystemByKey(db, TEST_ENV.API_KEY_SAP_S4_PROD, c.apiKeyPepper)).id, 'SAP-S4-PROD');
  assert.equal((await findSourceSystemByKey(db, 'wrong', c.apiKeyPepper)), null);
  // A different pepper does not match.
  assert.equal((await findSourceSystemByKey(db, TEST_ENV.API_KEY_SAP_S4_PROD, 'x'.repeat(40))), null);
});

test('changing a key in .env replaces the old one', async () => {
  const db = openDb(':memory:');
  await bootstrap(db, testConfig(), { log: () => {} });
  const c2 = testConfig({ API_KEY_SAP_S4_PROD: 'test-key-sap-v2' });
  await bootstrap(db, c2, { log: () => {} });
  assert.equal((await findSourceSystemByKey(db, 'test-key-sap', c2.apiKeyPepper)), null);
  assert.equal((await findSourceSystemByKey(db, 'test-key-sap-v2', c2.apiKeyPepper)).id, 'SAP-S4-PROD');
});

test('migration: plain-text keys are hashed, legacy hashes upgrade on use, old demo keys are revoked', async () => {
  const c = testConfig({ API_KEY_ORACLE_EBS: '' });
  const db = openDb(':memory:');
  await bootstrap(db, c, { log: () => {} });
  // Simulate rows written by version 1.0 (before key_hash_scheme existed).
  const ins = db.prepare("INSERT INTO source_systems (id, name, erp_type, api_key_hash, created_at, key_hash_scheme) VALUES (?, 'n', 'e', ?, 'x', 'sha256')");
  ins.run('PLAIN-SYS', 'plain-text-key');
  ins.run('LEGACY-SYS', legacyHashApiKey('legacy-key'));
  ins.run('ORACLE-EBS', legacyHashApiKey('old-demo-key'));

  const logs = [];
  const report = await bootstrap(db, c, { log: (l) => logs.push(l) });
  assert.deepEqual(report.migratedPlaintext, ['PLAIN-SYS']);
  assert.deepEqual(report.legacyHashes, ['LEGACY-SYS']);
  assert.deepEqual(report.revoked, ['ORACLE-EBS']);
  assert.ok(logs.some((l) => l.includes('LEGACY-SYS')));
  assert.ok(!logs.join('\n').includes('plain-text-key'));

  assert.equal((await findSourceSystemByKey(db, 'plain-text-key', c.apiKeyPepper)).id, 'PLAIN-SYS');
  assert.equal((await findSourceSystemByKey(db, 'old-demo-key', c.apiKeyPepper)), null);
  assert.equal((await findSourceSystemByKey(db, 'legacy-key', c.apiKeyPepper)).id, 'LEGACY-SYS');
  const upgraded = db.prepare("SELECT * FROM source_systems WHERE id = 'LEGACY-SYS'").get();
  assert.equal(upgraded.key_hash_scheme, 'hmac-sha256');
  assert.equal(upgraded.api_key_hash, hashApiKey('legacy-key', c.apiKeyPepper));
});

test('UI keys: shown once, hashed, rotate and revoke; .env keys are locked', async () => {
  const t = await startTestServer();
  try {
    const created = await t.ui('/api/source-systems', { method: 'POST', body: JSON.stringify({ id: 'TALLY', name: 'Tally', erpType: 'Tally' }) });
    assert.equal(created.status, 200);
    const key1 = created.body.apiKey;
    assert.match(key1, /^edoc_[0-9a-f]{48}$/);
    assert.ok(!JSON.stringify(t.db.prepare('SELECT * FROM source_systems').all()).includes(key1));
    const list = (await t.ui('/api/source-systems')).body;
    assert.ok(!JSON.stringify(list).includes('api_key_hash'));
    assert.equal(list.find((s) => s.id === 'SAP-S4-PROD').managed_by_env, 1);

    const doc = { country: 'XX', docNumber: '1' };
    assert.equal((await t.ingest(doc, key1)).status, 202);

    const rotated = await t.ui('/api/source-systems/TALLY/rotate-key', { method: 'POST' });
    const key2 = rotated.body.apiKey;
    assert.notEqual(key2, key1);
    assert.equal((await t.ingest(doc, key1)).status, 401);
    assert.equal((await t.ingest(doc, key2)).status, 202);

    assert.equal((await t.ui('/api/source-systems/TALLY/revoke-key', { method: 'POST' })).status, 200);
    assert.equal((await t.ingest(doc, key2)).status, 401);
    assert.equal((await t.ui('/api/source-systems')).body.find((s) => s.id === 'TALLY').key_status, 'revoked');

    for (const action of ['rotate-key', 'revoke-key']) {
      const r = await t.ui(`/api/source-systems/SAP-S4-PROD/${action}`, { method: 'POST' });
      assert.equal(r.status, 409);
      assert.match(r.body.error, /managed by \.env/);
    }
  } finally {
    t.close();
  }
});
