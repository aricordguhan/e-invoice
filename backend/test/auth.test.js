const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');
const { startTestServer, TEST_ENV } = require('./helpers');
const { openDb, hashSecret } = require('../src/db');

const PW = 'long-enough-password-1';

// Request with a Bearer token (API clients).
const bearerGet = (t, token, route) => fetch(`${t.base}${route}`, { headers: { Authorization: `Bearer ${token}` } });

async function call(t, cookie, method, route, body) {
  const r = await fetch(`${t.base}${route}`, {
    method,
    headers: { Cookie: cookie, 'X-Requested-With': 'edoc-ui', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function login(t, username, password) {
  const r = await fetch(`${t.base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'edoc-ui' },
    body: JSON.stringify({ username, password }),
  });
  const body = await r.json().catch(() => ({}));
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  const token = body.token;
  return { status: r.status, body, cookie, token, setCookie: r.headers.get('set-cookie') || '' };
}

test('login: JWT in an httpOnly, SameSite=Strict cookie; wrong password and unknown user are refused', async () => {
  const t = await startTestServer();
  try {
    const ok = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    assert.equal(ok.status, 200);
    assert.ok(ok.token && ok.token.split('.').length === 3, 'a JWT is returned');
    assert.match(ok.setCookie, /edoc_session=.*HttpOnly/);
    assert.match(ok.setCookie, /SameSite=Strict/);
    const claims = jwt.decode(ok.token);
    assert.equal(claims.username, 'admin');
    assert.equal(claims.role, 'admin');
    assert.ok(claims.exp - claims.iat <= 8 * 3600, 'expires within 8 hours');

    const wrong = await login(t, 'admin', 'not-the-password');
    assert.equal(wrong.status, 401);
    const unknown = await login(t, 'nobody', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error, unknown.body.error, 'same message, so usernames are not revealed');

    const failed = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'LOGIN_FAILED'").get();
    assert.ok(Number(failed.n) >= 2);
  } finally {
    t.close();
  }
});

test('Bearer token works for API clients, and a cookie-less request is refused', async () => {
  const t = await startTestServer();
  try {
    const { token } = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    const me = await bearerGet(t, token, '/api/me');
    assert.equal(me.status, 200);
    assert.equal((await me.json()).username, 'admin');
    const none = await fetch(`${t.base}/api/me`);
    assert.equal(none.status, 401);
  } finally {
    t.close();
  }
});

test('an expired token and a forged token are refused', async () => {
  const t = await startTestServer();
  try {
    const now = Math.floor(Date.now() / 1000);
    const expired = jwt.sign({ sub: 'admin', username: 'admin', role: 'admin', tv: 0, exp: now - 60 }, TEST_ENV.JWT_SECRET, { algorithm: 'HS256' });
    const r = await bearerGet(t, expired, '/api/me');
    assert.equal(r.status, 401);
    assert.match((await r.json()).error, /expired/i);

    const forged = jwt.sign({ sub: 'admin', username: 'admin', role: 'admin', tv: 0 }, 'a-different-secret-that-is-long-enough-123', { algorithm: 'HS256' });
    const f = await bearerGet(t, forged, '/api/me');
    assert.equal(f.status, 401);
  } finally {
    t.close();
  }
});

test('viewer and operator are blocked from every admin route; the server checks, not only the UI', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    await call(t, admin.cookie, 'POST', '/api/users', { username: 'viewer.one', password: PW, role: 'viewer' });
    await call(t, admin.cookie, 'POST', '/api/users', { username: 'operator.one', password: PW, role: 'operator' });
    for (const name of ['viewer.one', 'operator.one']) {
      const s = await login(t, name, PW);
      assert.equal(s.status, 200, name);
      assert.equal((await call(t, s.cookie, 'GET', '/api/me')).status, 200, 'signed-in users can read their own profile');
      assert.equal((await call(t, s.cookie, 'GET', '/api/users')).status, 403, `${name} cannot list users`);
      assert.equal((await call(t, s.cookie, 'POST', '/api/users', { username: 'x.user', password: PW, role: 'viewer' })).status, 403);
      assert.equal((await call(t, s.cookie, 'PATCH', '/api/users/viewer.one', { active: false })).status, 403);
      assert.equal((await call(t, s.cookie, 'DELETE', '/api/users/viewer.one')).status, 403);
      assert.equal((await call(t, s.cookie, 'POST', '/api/users/viewer.one/password', { password: PW + 'x' })).status, 403);
      assert.equal((await call(t, s.cookie, 'POST', '/api/source-systems', { id: 'NEW-SYS', name: 'n', erpType: 'e' })).status, 403);
    }
  } finally {
    t.close();
  }
});

test('a deactivated user is cut off at once, even with a valid token; deactivated users cannot sign in', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    await call(t, admin.cookie, 'POST', '/api/users', { username: 'op.two', password: PW, role: 'operator' });
    const op = await login(t, 'op.two', PW);
    assert.equal((await call(t, op.cookie, 'GET', '/api/me')).status, 200);
    assert.equal((await call(t, admin.cookie, 'PATCH', '/api/users/op.two', { active: false })).status, 200);
    assert.equal((await call(t, op.cookie, 'GET', '/api/me')).status, 401, 'the old token stops working');
    assert.equal((await login(t, 'op.two', PW)).status, 401, 'and sign-in is refused');
  } finally {
    t.close();
  }
});

test('a role change applies at once: an operator demoted to viewer loses operator rights', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    await call(t, admin.cookie, 'POST', '/api/users', { username: 'op.three', password: PW, role: 'operator' });
    const op = await login(t, 'op.three', PW);
    assert.equal((await call(t, op.cookie, 'POST', '/api/batches', { content: '' })).status, 400, 'operator passes the role check');
    assert.equal((await call(t, admin.cookie, 'PATCH', '/api/users/op.three', { role: 'viewer' })).status, 200);
    assert.equal((await call(t, op.cookie, 'POST', '/api/batches', { content: '' })).status, 401, 'the old session is ended');
    const again = await login(t, 'op.three', PW);
    assert.equal((await call(t, again.cookie, 'POST', '/api/batches', { content: '' })).status, 403, 'the new session is a viewer');
  } finally {
    t.close();
  }
});

test('password reset ends the old session; short passwords are refused', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    await call(t, admin.cookie, 'POST', '/api/users', { username: 'reset.me', password: PW, role: 'viewer' });
    const user = await login(t, 'reset.me', PW);
    const short = await call(t, admin.cookie, 'POST', '/api/users/reset.me/password', { password: 'eleven-char' });
    assert.equal(short.status, 400);
    assert.match(short.body.error, /at least 12/);
    const newPw = 'brand-new-password-2';
    assert.equal((await call(t, admin.cookie, 'POST', '/api/users/reset.me/password', { password: newPw })).status, 200);
    assert.equal((await call(t, user.cookie, 'GET', '/api/me')).status, 401, 'the old session is gone');
    assert.equal((await login(t, 'reset.me', PW)).status, 401, 'the old password no longer works');
    assert.equal((await login(t, 'reset.me', newPw)).status, 200);
  } finally {
    t.close();
  }
});

test('creating users: 12-character minimum, no duplicates, valid role only', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    assert.equal((await call(t, admin.cookie, 'POST', '/api/users', { username: 'short.pw', password: 'eleven-char', role: 'viewer' })).status, 400);
    assert.equal((await call(t, admin.cookie, 'POST', '/api/users', { username: 'bad.role', password: PW, role: 'owner' })).status, 400);
    assert.equal((await call(t, admin.cookie, 'POST', '/api/users', { username: 'ok.user', password: PW, role: 'viewer' })).status, 200);
    assert.equal((await call(t, admin.cookie, 'POST', '/api/users', { username: 'ok.user', password: PW, role: 'viewer' })).status, 409);
    const list = await call(t, admin.cookie, 'GET', '/api/users');
    const row = list.body.find((u) => u.username === 'ok.user');
    assert.equal(row.active, true);
    assert.equal(row.role, 'viewer');
    assert.ok(row.created_at);
    assert.equal('password_hash' in row, false, 'hashes are never listed');
  } finally {
    t.close();
  }
});

test('an admin cannot delete, demote or deactivate their own account', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    assert.equal((await call(t, admin.cookie, 'DELETE', '/api/users/admin')).status, 400);
    assert.equal((await call(t, admin.cookie, 'PATCH', '/api/users/admin', { role: 'viewer' })).status, 400);
    assert.equal((await call(t, admin.cookie, 'PATCH', '/api/users/admin', { active: false })).status, 400);
    assert.equal((await call(t, admin.cookie, 'GET', '/api/me')).status, 200, 'still signed in');
  } finally {
    t.close();
  }
});

test('the last active admin cannot be removed or demoted, even when two admins act at the same moment', async () => {
  const t = await startTestServer();
  try {
    const a = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    await call(t, a.cookie, 'POST', '/api/users', { username: 'second.admin', password: PW, role: 'admin' });
    const b = await login(t, 'second.admin', PW);
    // Each admin tries to demote the other at the same time. Exactly one may succeed;
    // the other would leave no active admin, so it must get 409.
    const [r1, r2] = await Promise.all([
      call(t, a.cookie, 'PATCH', '/api/users/second.admin', { role: 'viewer' }),
      call(t, b.cookie, 'PATCH', '/api/users/admin', { role: 'viewer' }),
    ]);
    // The second request may be refused at sign-in (its session ended by the first change),
    // with 409 when it reaches the rule. Either way one request succeeds and nothing fails with a server error.
    const statuses = [r1.status, r2.status].sort();
    assert.ok(statuses[0] === 200 && [401, 403, 409].includes(statuses[1]), JSON.stringify([r1, r2]));
    const admins = t.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get();
    assert.equal(Number(admins.n), 1);
  } finally {
    t.close();
  }
});

test('every user change is written to the audit trail', async () => {
  const t = await startTestServer();
  try {
    const admin = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    await call(t, admin.cookie, 'POST', '/api/users', { username: 'audited', password: PW, role: 'operator' });
    await call(t, admin.cookie, 'PATCH', '/api/users/audited', { role: 'viewer' });
    await call(t, admin.cookie, 'PATCH', '/api/users/audited', { active: false });
    await call(t, admin.cookie, 'POST', '/api/users/audited/password', { password: 'another-long-password' });
    await call(t, admin.cookie, 'DELETE', '/api/users/audited');
    const events = t.db.prepare("SELECT event FROM audit_log WHERE event LIKE 'USER_%' ORDER BY id").all().map((r) => r.event);
    assert.deepEqual(events, ['USER_CREATED', 'USER_ROLE_CHANGED', 'USER_DEACTIVATED', 'USER_PASSWORD_RESET', 'USER_DELETED']);
  } finally {
    t.close();
  }
});

test('migration: an existing database without the new columns is upgraded, and its users keep working', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edoc-migrate-'));
  const file = path.join(dir, 'old.db');
  // The table as the first release created it: no active, token_version, last_login_at or updated_at.
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE users (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
    created_at TEXT NOT NULL)`);
  old.prepare('INSERT INTO users VALUES (?,?,?,?)').run('admin', hashSecret(TEST_ENV.ADMIN_INITIAL_PASSWORD), 'admin', '2026-01-01T00:00:00.000Z');
  old.close();

  const migrated = openDb(file);
  const cols = migrated.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  for (const c of ['active', 'token_version', 'last_login_at', 'updated_at']) assert.ok(cols.includes(c), `${c} added`);
  migrated.close();

  const t = await startTestServer({ DATABASE_PATH: file });
  try {
    const s = await login(t, 'admin', TEST_ENV.ADMIN_INITIAL_PASSWORD);
    assert.equal(s.status, 200, 'the existing user can sign in after the upgrade');
    const row = t.db.prepare('SELECT active, last_login_at FROM users WHERE username = ?').get('admin');
    assert.equal(Number(row.active), 1);
    assert.ok(row.last_login_at, 'last login is recorded');
  } finally {
    t.close();
    t.db.close();   // Windows keeps the file locked until the connection is closed
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
