const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { startupWarnings, APP_DIR } = require('../src/startup-checks');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { testConfig } = require('./helpers');

const OUTSIDE = path.join(os.tmpdir(), 'edoc-startup-test', 'edoc.db');
const PUSH = { DRC_PUSH_USER: 'drc-test-user', DRC_PUSH_PASSWORD: 'drc-test-password-0123456789' };
const dbWarning = (w) => w.some((x) => /DATABASE_PATH resolves inside the application folder/.test(x));
const pushWarning = (w) => w.some((x) => /DRC_PUSH_USER and DRC_PUSH_PASSWORD, and DRC_PUSH_TOKEN, are not set/.test(x));

test('a database file inside the app folder gets a warning (Hostinger overwrites that folder)', () => {
  const config = testConfig({ DATABASE_PATH: 'data/edoc.db', ...PUSH });
  assert.ok(dbWarning(startupWarnings(config)));
  assert.equal(path.dirname(config.databasePath), path.join(APP_DIR, 'data'));
});

test('a database file outside the app folder gets no warning', () => {
  const config = testConfig({ DATABASE_PATH: OUTSIDE, ...PUSH });
  assert.equal(dbWarning(startupWarnings(config)), false);
});

test('an in-memory database and MySQL get no database warning', () => {
  assert.equal(dbWarning(startupWarnings(testConfig({ ...PUSH }))), false, 'TEST_ENV uses :memory:');
  const mysql = testConfig({ DB_CLIENT: 'mysql', DB_HOST: 'h', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'p', DATABASE_PATH: 'data/edoc.db', ...PUSH });
  assert.equal(dbWarning(startupWarnings(mysql)), false);
});

test('missing DRC push credentials get a warning that names the variables but not their values', () => {
  const w = startupWarnings(testConfig({ DATABASE_PATH: OUTSIDE }));
  assert.ok(pushWarning(w));
  assert.ok(w.every((x) => !x.includes('drc-test-password')));
  assert.equal(pushWarning(startupWarnings(testConfig({ DATABASE_PATH: OUTSIDE, ...PUSH }))), false);
});

test('COOKIE_SECURE=1 makes Express trust the reverse proxy; otherwise it does not', () => {
  const db = openDb(':memory:');
  const secure = createApp({ db, config: testConfig({ COOKIE_SECURE: '1' }) }).app;
  assert.equal(secure.get('trust proxy'), 1);
  const plain = createApp({ db: openDb(':memory:'), config: testConfig({}) }).app;
  assert.equal(plain.get('trust proxy'), false);
});

test('DRC_PUSH_REPLY accepts response (the default), soap, soap-full, envelope and empty', () => {
  assert.equal(testConfig({}).drc.pushReply, 'response');
  assert.equal(testConfig({ DRC_PUSH_REPLY: 'soap' }).drc.pushReply, 'soap');
  assert.equal(testConfig({ DRC_PUSH_REPLY: 'SOAP-FULL' }).drc.pushReply, 'soap-full');
  assert.equal(testConfig({ DRC_PUSH_REPLY: 'envelope' }).drc.pushReply, 'envelope');
  assert.throws(() => testConfig({ DRC_PUSH_REPLY: 'json' }), /DRC_PUSH_REPLY must be/);
});
