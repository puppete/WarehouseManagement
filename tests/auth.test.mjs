import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  AuthError, SESSION_SECONDS, assertUserAccess, authenticateUser, changePassword, createInitialAdmin, createUser,
  getAuthConfig, getSessionUser, hashPassword, hashSessionToken, listUsers, normalizeUsername, resetUserPassword,
  revokeSession, updateUser, validatePassword, verifyPassword, verifyWriteOrigin,
} from '../lib/auth.mjs';

const firstPassword = 'Test-only-initial-passphrase-2026';
const temporaryPassword = 'Test-only-temporary-passphrase-2026';
const personalPassword = 'Test-only-personal-passphrase-2026';
const errorCode = (code) => (error) => error instanceof AuthError && error.code === code;

test('passwords use independent salts, bounded scrypt, and fail closed for malformed values', async () => {
  const first = await hashPassword(firstPassword);
  const second = await hashPassword(firstPassword);
  assert.notEqual(first, second);
  assert.match(first, /^scrypt-v1\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
  assert.equal(await verifyPassword(firstPassword, first), true);
  assert.equal(await verifyPassword('wrong-test-password', first), false);
  assert.equal(await verifyPassword(firstPassword, 'scrypt-v1$999999999$8$3$bad$hash'), false);
  assert.equal(await verifyPassword(null, first), false);
  assert.equal(await verifyPassword('x'.repeat(10000), first), false);
  assert.throws(() => validatePassword('short'), errorCode('PASSWORD_POLICY'));
  assert.throws(() => validatePassword(' '.repeat(20)), errorCode('PASSWORD_POLICY'));
  assert.throws(() => validatePassword('x'.repeat(129)), errorCode('PASSWORD_POLICY'));
  assert.equal(normalizeUsername('  ＡＤＭＩＮ.One  '), 'admin.one');
});

test('production origin and cookie configuration only permit explicitly enabled loopback HTTP', () => {
  const production = { NODE_ENV: 'production' };
  assert.deepEqual(getAuthConfig({ ...production, APP_ORIGIN: 'https://warehouse.example' }), { origin: 'https://warehouse.example', secureCookie: true });
  for (const APP_ORIGIN of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:3100']) {
    assert.throws(() => getAuthConfig({ ...production, APP_ORIGIN }), errorCode('ORIGIN_NOT_CONFIGURED'));
    assert.deepEqual(getAuthConfig({ ...production, APP_ORIGIN, ALLOW_LOCAL_HTTP: 'true' }), { origin: APP_ORIGIN, secureCookie: false });
  }
  for (const APP_ORIGIN of ['http://warehouse.example', 'http://localhost:80', 'http://localhost', 'http://127.0.0.1:1023', 'http://127.0.0.2:3000', 'http://localhost.evil.test:3000', 'https://warehouse.example/a', 'https://user:password@warehouse.example', 'https://warehouse.example?x=1', 'https://warehouse.example/#x', 'file:///tmp']) {
    assert.throws(() => getAuthConfig({ ...production, APP_ORIGIN, ALLOW_LOCAL_HTTP: 'true' }), errorCode('ORIGIN_NOT_CONFIGURED'));
  }
  assert.throws(() => getAuthConfig(production), errorCode('ORIGIN_NOT_CONFIGURED'));
  const config = { ...production, APP_ORIGIN: 'https://warehouse.example' };
  const request = (origin, type = 'application/json') => new Request('https://warehouse.example/api/auth/login', { method: 'POST', headers: { ...(origin ? { origin } : {}), 'Content-Type': type }, body: '{}' });
  assert.doesNotThrow(() => verifyWriteOrigin(request('https://warehouse.example', 'application/json; charset=utf-8'), config));
  assert.throws(() => verifyWriteOrigin(request('https://attacker.example'), config), errorCode('INVALID_ORIGIN'));
  assert.throws(() => verifyWriteOrigin(request(null), config), errorCode('INVALID_ORIGIN'));
  assert.throws(() => verifyWriteOrigin(request('https://warehouse.example', 'text/plain'), config), errorCode('UNSUPPORTED_MEDIA_TYPE'));
});

test('role checks deny unauthenticated, viewer writes, and unmodified temporary passwords', () => {
  assert.throws(() => assertUserAccess(null), errorCode('UNAUTHENTICATED'));
  const viewer = { id: randomUUID(), role: 'viewer', mustChangePassword: false };
  assert.equal(assertUserAccess(viewer), viewer);
  assert.throws(() => assertUserAccess(viewer, { roles: ['admin', 'operator'] }), errorCode('FORBIDDEN'));
  assert.throws(() => assertUserAccess({ ...viewer, mustChangePassword: true }), errorCode('PASSWORD_CHANGE_REQUIRED'));
  assert.doesNotThrow(() => assertUserAccess({ ...viewer, mustChangePassword: true }, { allowPasswordChange: true }));
});

test('PostgreSQL authentication, shared warehouse, revocation, permissions, and concurrent admin protection', { skip: !process.env.TEST_DATABASE_URL }, async (suite) => {
  // Each test run owns a separate schema; it never truncates another test suite's data.
  const connectionString = process.env.TEST_DATABASE_URL;
  const schema = `auth_test_${randomUUID().replaceAll('-', '')}`;
  const setup = new pg.Pool({ connectionString, max: 2 });
  const pool = new pg.Pool({ connectionString, max: 12, options: `-c search_path=${schema}` });
  const secondPool = new pg.Pool({ connectionString, max: 12, options: `-c search_path=${schema}` });
  let admin, viewer, operator, secondAdmin, remainingAdmin;
  try {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../db/migrations/001_auth.sql', import.meta.url), 'utf8'));

    await suite.test('bootstrap creates exactly one warehouse and refuses repeat initialization', async () => {
      admin = await createInitialAdmin({ username: 'OWNER.Admin', displayName: '仓库管理员', password: firstPassword }, pool);
      assert.equal(admin.username, 'owner.admin');
      assert.equal(admin.role, 'admin');
      assert.equal(admin.mustChangePassword, false);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM warehouses')).rows[0].n, 1);
      await assert.rejects(createInitialAdmin({ username: 'another.admin', displayName: '重复初始化', password: firstPassword }, secondPool), errorCode('ALREADY_INITIALIZED'));
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_users')).rows[0].n, 1);
    });

    await suite.test('session token is opaque, only its hash is stored, and expiry/logout invalidate it', async () => {
      const session = await authenticateUser({ username: ' OWNER.ADMIN ', password: firstPassword }, pool);
      assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
      assert.equal((await getSessionUser(session.token, secondPool)).id, admin.id);
      const record = (await pool.query('SELECT * FROM sessions WHERE user_id=$1', [admin.id])).rows[0];
      assert.equal(record.token_hash, hashSessionToken(session.token));
      assert.equal(Object.hasOwn(record, 'token'), false);
      assert.ok(Math.abs((new Date(record.expires_at) - new Date(record.created_at)) / 1000 - SESSION_SECONDS) < 1);
      await pool.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [hashSessionToken(session.token)]);
      assert.equal(await getSessionUser(session.token, pool), null);
      const next = await authenticateUser({ username: admin.username, password: firstPassword }, pool);
      await revokeSession(next.token, secondPool);
      assert.equal(await getSessionUser(next.token, pool), null);
      assert.equal(await getSessionUser('invalid-token', pool), null);
      await assert.rejects(authenticateUser({ username: admin.username, password: temporaryPassword }, pool), errorCode('INVALID_CREDENTIALS'));
    });

    await suite.test('employees inherit the shared warehouse and receive temporary-password restrictions', async () => {
      viewer = await createUser(admin, { username: 'employee.viewer', displayName: '查看员工', password: temporaryPassword, role: 'viewer' }, pool);
      operator = await createUser(admin, { username: 'employee.operator', displayName: '操作员工', password: temporaryPassword, role: 'operator' }, pool);
      secondAdmin = await createUser(admin, { username: 'second.admin', displayName: '第二管理员', password: temporaryPassword, role: 'admin' }, pool);
      for (const user of [viewer, operator, secondAdmin]) {
        assert.equal(user.warehouseId, admin.warehouseId);
        assert.equal(user.mustChangePassword, true);
      }
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM warehouses')).rows[0].n, 1);
      const listing = await listUsers(admin, pool);
      assert.equal(listing.length, 4);
      assert.equal(listing.some((user) => 'password_hash' in user || 'password' in user || 'token' in user), false);
      const first = await authenticateUser({ username: viewer.username, password: temporaryPassword }, pool);
      const second = await authenticateUser({ username: viewer.username, password: temporaryPassword }, secondPool);
      assert.throws(() => assertUserAccess(first.user), errorCode('PASSWORD_CHANGE_REQUIRED'));
      await assert.rejects(changePassword(first.user, 'incorrect-password', personalPassword, pool), errorCode('WRONG_CURRENT_PASSWORD'));
      await changePassword(first.user, temporaryPassword, personalPassword, pool);
      assert.equal(await getSessionUser(first.token, pool), null);
      assert.equal(await getSessionUser(second.token, pool), null);
      const changed = await authenticateUser({ username: viewer.username, password: personalPassword }, pool);
      viewer = changed.user;
      assert.equal(viewer.mustChangePassword, false);
      await changePassword(operator, temporaryPassword, personalPassword, pool);
      await changePassword(secondAdmin, temporaryPassword, personalPassword, pool);
    });

    await suite.test('viewer cannot elevate privileges even with a forged actor role', async () => {
      const forged = { ...viewer, role: 'admin' };
      await assert.rejects(listUsers(forged, pool), errorCode('FORBIDDEN'));
      await assert.rejects(updateUser(forged, viewer.id, { role: 'admin' }, pool), errorCode('FORBIDDEN'));
      await assert.rejects(createUser(forged, { username: 'forged.user', displayName: '不允许', role: 'admin', password: temporaryPassword }, pool), errorCode('FORBIDDEN'));
      assert.equal((await pool.query('SELECT role FROM app_users WHERE id=$1', [viewer.id])).rows[0].role, 'viewer');
      await assert.rejects(createUser(admin, { username: 'extra.warehouse', displayName: '不允许', role: 'viewer', password: temporaryPassword, warehouseId: randomUUID() }, pool), errorCode('INVALID_REQUEST'));
    });

    await suite.test('role change, reset, and disabling revoke sessions and block old credentials', async () => {
      const beforeRoleChange = await authenticateUser({ username: operator.username, password: personalPassword }, pool);
      const changed = await updateUser(admin, operator.id, { role: 'viewer' }, secondPool);
      assert.equal(changed.sessionsRevoked, true);
      assert.equal(await getSessionUser(beforeRoleChange.token, pool), null);
      const beforeReset = await authenticateUser({ username: operator.username, password: personalPassword }, pool);
      await resetUserPassword(admin, operator.id, temporaryPassword, pool);
      assert.equal(await getSessionUser(beforeReset.token, pool), null);
      await assert.rejects(authenticateUser({ username: operator.username, password: personalPassword }, pool), errorCode('INVALID_CREDENTIALS'));
      const reset = await authenticateUser({ username: operator.username, password: temporaryPassword }, pool);
      assert.equal(reset.user.mustChangePassword, true);
      await updateUser(admin, operator.id, { active: false }, pool);
      assert.equal(await getSessionUser(reset.token, pool), null);
      await assert.rejects(authenticateUser({ username: operator.username, password: temporaryPassword }, secondPool), errorCode('INVALID_CREDENTIALS'));
      await updateUser(admin, operator.id, { active: true }, pool);
    });

    await suite.test('concurrent administrator demotions preserve one active admin', async () => {
      const outcomes = await Promise.allSettled([
        updateUser(admin, admin.id, { role: 'viewer' }, pool),
        updateUser(secondAdmin, secondAdmin.id, { role: 'viewer' }, secondPool),
      ]);
      assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
      const rejected = outcomes.find((result) => result.status === 'rejected');
      assert.equal(rejected.reason.code, 'LAST_ADMIN');
      const active = (await pool.query("SELECT id FROM app_users WHERE role='admin' AND active=true AND warehouse_id=$1", [admin.warehouseId])).rows;
      assert.equal(active.length, 1);
      remainingAdmin = active[0].id === admin.id ? admin : secondAdmin;
      await assert.rejects(updateUser(remainingAdmin, remainingAdmin.id, { active: false }, pool), errorCode('LAST_ADMIN'));
      await assert.rejects(updateUser(remainingAdmin, remainingAdmin.id, { role: 'operator' }, pool), errorCode('LAST_ADMIN'));
      const formerAdmin = active[0].id === admin.id ? secondAdmin : admin;
      await assert.rejects(updateUser(formerAdmin, operator.id, { active: false }, pool), errorCode('FORBIDDEN'));
    });

    await suite.test('account targets are constrained to the actor warehouse', async () => {
      const warehouseId = randomUUID(), foreignId = randomUUID();
      const storedHash = (await pool.query('SELECT password_hash FROM app_users WHERE id=$1', [remainingAdmin.id])).rows[0].password_hash;
      await pool.query('INSERT INTO warehouses (id,code,name) VALUES ($1,$2,$3)', [warehouseId, 'FOREIGN_TEST', '隔离测试']);
      await pool.query("INSERT INTO app_users (id,username,display_name,password_hash,role,must_change_password,warehouse_id) VALUES ($1,'foreign.admin','其他仓库',$2,'admin',false,$3)", [foreignId, storedHash, warehouseId]);
      await assert.rejects(updateUser(remainingAdmin, foreignId, { role: 'viewer' }, pool), errorCode('USER_NOT_FOUND'));
      await assert.rejects(resetUserPassword(remainingAdmin, foreignId, temporaryPassword, pool), errorCode('USER_NOT_FOUND'));
      assert.equal((await listUsers(remainingAdmin, pool)).some((user) => user.id === foreignId), false);
    });

    await suite.test('normalized duplicate usernames cannot race through account creation', async () => {
      const input = { username: 'unique.employee', displayName: '重复账号测试', role: 'viewer', password: temporaryPassword };
      const outcomes = await Promise.allSettled([
        createUser(remainingAdmin, input, pool),
        createUser(remainingAdmin, { ...input, username: 'UNIQUE.EMPLOYEE' }, secondPool),
      ]);
      assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(outcomes.find((result) => result.status === 'rejected').reason.code, 'USERNAME_EXISTS');
    });

    await suite.test('database-backed login limits hold across concurrent independent connection pools', async () => {
      const attempts = await Promise.allSettled(Array.from({ length: 12 }, (_, index) => authenticateUser({ username: viewer.username, password: 'wrong-test-password-for-rate-limit' }, index % 2 ? pool : secondPool)));
      assert.equal(attempts.every((result) => result.status === 'rejected'), true);
      assert.equal(attempts.filter((result) => result.reason.code === 'INVALID_CREDENTIALS').length, 8);
      assert.equal(attempts.filter((result) => result.reason.code === 'LOGIN_RATE_LIMITED').length, 4);
      await assert.rejects(authenticateUser({ username: viewer.username, password: personalPassword }, secondPool), errorCode('LOGIN_RATE_LIMITED'));
      await pool.query("UPDATE auth_login_limits SET window_started_at=now()-interval '16 minutes',blocked_until=now()-interval '1 second' WHERE key<>'all-logins'");
      const recovered = await authenticateUser({ username: viewer.username, password: personalPassword }, secondPool);
      assert.equal(recovered.user.id, viewer.id);
    });
  } finally {
    await Promise.all([pool.end(), secondPool.end()]);
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await setup.end();
  }
});
