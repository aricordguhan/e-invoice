// User administration. Every route is admin-only on the server (the `admin`
// middleware checks the role on each request, not just in the UI). Every change
// is written to the audit trail.
//
// Rules:
// - passwords: at least 12 characters, stored only as scrypt salted hashes
// - an admin cannot delete, demote or deactivate their own account
// - the last active admin can never be removed, demoted or deactivated
// - a changed role, a deactivation, a deletion or a password reset ends the
//   user's existing sessions (checked on every request, see app.js)
const { hashSecret } = require('./db');
const { ActionError } = require('./service');

const ROLES = ['viewer', 'operator', 'admin'];
const PASSWORD_MIN = 12;
const USERNAME_RE = /^[a-z0-9._-]{3,40}$/i;
const now = () => new Date().toISOString();

function createUserRoutes({ app, db, svc, wrap, admin }) {
  // User changes run one at a time, so two admins cannot demote each other at
  // the same moment and leave no admin. This covers one running process, which
  // is how the app is deployed.
  let queue = Promise.resolve();
  const exclusive = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  const isActive = (u) => Number(u.active) === 1;
  const find = (username) => db.prepare('SELECT username, role, active, created_at, last_login_at FROM users WHERE username = ?').get(String(username));
  const activeAdmins = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get()).n);
  const audit = (actor, event, details) => svc.audit(null, actor, event, null, null, details);
  const checkPassword = (p) => {
    if (typeof p !== 'string' || p.length < PASSWORD_MIN) throw new ActionError(`Password must be at least ${PASSWORD_MIN} characters`);
  };
  const checkRole = (r) => {
    if (!ROLES.includes(r)) throw new ActionError('Role must be viewer, operator or admin');
  };

  app.get('/api/users', admin, wrap(async () => {
    const rows = await db.prepare('SELECT username, role, active, created_at, last_login_at FROM users ORDER BY username').all();
    return rows.map((u) => ({ ...u, active: isActive(u) }));
  }));

  app.post('/api/users', admin, wrap((req) => exclusive(async () => {
    const { username, password, role } = req.body || {};
    if (!USERNAME_RE.test(username || '')) throw new ActionError('Username must be 3-40 characters: letters, digits, ".", "_" or "-"');
    checkPassword(password);
    checkRole(role);
    if (await find(username)) throw new ActionError('A user with this name already exists', 409);
    const t = now();
    await db.prepare('INSERT INTO users (username, password_hash, role, created_at, active, token_version, updated_at) VALUES (?,?,?,?,1,0,?)')
      .run(username, hashSecret(password), role, t, t);
    await audit(req.user.username, 'USER_CREATED', { username, role });
    return { ok: true, username, role, active: true };
  })));

  // Change the role and/or the active flag.
  app.patch('/api/users/:username', admin, wrap((req) => exclusive(async () => {
    const target = req.params.username;
    const { role, active } = req.body || {};
    if (role !== undefined) checkRole(role);
    if (active !== undefined && typeof active !== 'boolean') throw new ActionError('active must be true or false');
    const u = await find(target);
    if (!u) throw new ActionError('User not found', 404);
    const newRole = role ?? u.role;
    const newActive = active ?? isActive(u);
    if (target === req.user.username && (newRole !== 'admin' || !newActive)) {
      throw new ActionError('You cannot demote or deactivate your own account', 400);
    }
    const wasActiveAdmin = u.role === 'admin' && isActive(u);
    const staysActiveAdmin = newRole === 'admin' && newActive;
    if (wasActiveAdmin && !staysActiveAdmin && (await activeAdmins()) <= 1) {
      throw new ActionError('The last active admin cannot be removed or demoted', 409);
    }
    if (newRole === u.role && newActive === isActive(u)) return { ok: true };
    await db.prepare('UPDATE users SET role = ?, active = ?, token_version = token_version + 1, updated_at = ? WHERE username = ?')
      .run(newRole, newActive ? 1 : 0, now(), target);
    if (newRole !== u.role) await audit(req.user.username, 'USER_ROLE_CHANGED', { username: target, from: u.role, to: newRole });
    if (newActive !== isActive(u)) await audit(req.user.username, newActive ? 'USER_ACTIVATED' : 'USER_DEACTIVATED', { username: target });
    return { ok: true };
  })));

  app.post('/api/users/:username/password', admin, wrap((req) => exclusive(async () => {
    const target = req.params.username;
    const { password } = req.body || {};
    checkPassword(password);
    if (!(await find(target))) throw new ActionError('User not found', 404);
    await db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE username = ?')
      .run(hashSecret(password), now(), target);
    await audit(req.user.username, 'USER_PASSWORD_RESET', { username: target });
    return { ok: true };
  })));

  app.delete('/api/users/:username', admin, wrap((req) => exclusive(async () => {
    const target = req.params.username;
    if (target === req.user.username) throw new ActionError('You cannot delete your own account', 400);
    const u = await find(target);
    if (!u) throw new ActionError('User not found', 404);
    if (u.role === 'admin' && isActive(u) && (await activeAdmins()) <= 1) {
      throw new ActionError('The last active admin cannot be removed', 409);
    }
    await db.prepare('DELETE FROM users WHERE username = ?').run(target);
    await audit(req.user.username, 'USER_DELETED', { username: target, role: u.role });
    return { ok: true };
  })));
}

module.exports = { createUserRoutes, PASSWORD_MIN, ROLES };
