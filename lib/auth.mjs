import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { getPool } from './db.mjs';

export const SESSION_COOKIE = 'cangxu_session';
export const SESSION_SECONDS = 8 * 60 * 60;
export const ROLES = Object.freeze(['admin', 'operator', 'viewer']);
const scryptAsync = promisify(scrypt);
const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export class AuthError extends Error {
  constructor(message, status = 400, code = 'INVALID_REQUEST', retryAfter = undefined) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function getAuthConfig(environment = process.env) {
  try {
    if (!environment.APP_ORIGIN) throw new Error('Missing origin');
    const url = new URL(environment.APP_ORIGIN);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('Invalid origin');
    }
    const localHttp = environment.ALLOW_LOCAL_HTTP === 'true' && url.protocol === 'http:'
      && ['localhost', '127.0.0.1'].includes(url.hostname) && url.port !== ''
      && Number(url.port) >= 1024 && Number(url.port) <= 65535;
    if (environment.NODE_ENV === 'production' && url.protocol !== 'https:' && !localHttp) throw new Error('HTTPS required');
    return { origin: url.origin, secureCookie: url.protocol === 'https:' };
  } catch {
    throw new AuthError('服务器访问地址尚未正确配置，请联系管理员。', 503, 'ORIGIN_NOT_CONFIGURED');
  }
}

export function verifyWriteOrigin(request, environment = process.env) {
  const { origin } = getAuthConfig(environment);
  if (request.headers.get('origin') !== origin) {
    throw new AuthError('请求来源不正确，请从系统的正式地址重新打开页面。', 403, 'INVALID_ORIGIN');
  }
  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new AuthError('请求必须使用 JSON 格式。', 415, 'UNSUPPORTED_MEDIA_TYPE');
  }
}

export function normalizeUsername(value) {
  if (typeof value !== 'string' || value.length > 256) {
    throw new AuthError('账号须为 3–64 位字母、数字、点、下划线或短横线。');
  }
  const username = value.normalize('NFKC').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username)) {
    throw new AuthError('账号须以字母或数字开头，使用 3–64 位字母、数字、点、下划线或短横线。');
  }
  return username;
}

function displayName(value) {
  if (typeof value !== 'string') throw new AuthError('请填写员工姓名。');
  const name = value.trim();
  if (!name || [...name].length > 80 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new AuthError('员工姓名须为 1–80 个字符，不能含控制字符。');
  }
  return name;
}

function passwordInBounds(value) {
  return typeof value === 'string' && value.length <= 256 && [...value].length <= 128 && Buffer.byteLength(value, 'utf8') <= 512;
}

export function validatePassword(value) {
  if (!passwordInBounds(value) || [...value].length < 12 || !value.trim()) {
    throw new AuthError('密码须为 12–128 个字符，建议使用较长且不重复使用的密码。', 400, 'PASSWORD_POLICY');
  }
}

export async function hashPassword(password) {
  validatePassword(password);
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32, SCRYPT);
  return `scrypt-v1$32768$8$3$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password, encoded) {
  if (!passwordInBounds(password)) return false;
  const parts = typeof encoded === 'string' ? encoded.split('$') : [];
  const validHash = parts.length === 6 && parts[0] === 'scrypt-v1' && parts[1] === '32768' && parts[2] === '8' && parts[3] === '3'
    && /^[a-f0-9]{32}$/.test(parts[4]) && /^[a-f0-9]{64}$/.test(parts[5]);
  // The same expensive operation runs for unknown accounts, with no account information in the response.
  const salt = validHash ? Buffer.from(parts[4], 'hex') : Buffer.alloc(16);
  const candidate = await scryptAsync(password, salt, 32, SCRYPT);
  const expected = validHash ? Buffer.from(parts[5], 'hex') : Buffer.alloc(32);
  return timingSafeEqual(candidate, expected) && validHash;
}

export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function toUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    warehouseId: row.warehouse_id,
    mustChangePassword: row.must_change_password,
  };
}

function toManagedUser(row) {
  return { ...toUser(row), active: row.active, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() };
}

export function assertUserAccess(user, options = {}) {
  if (!user) throw new AuthError('请先登录。', 401, 'UNAUTHENTICATED');
  if (user.mustChangePassword && !options.allowPasswordChange) {
    throw new AuthError('请先修改临时密码。', 403, 'PASSWORD_CHANGE_REQUIRED');
  }
  if (options.roles && !options.roles.includes(user.role)) {
    throw new AuthError('当前账号没有执行此操作的权限。', 403, 'FORBIDDEN');
  }
  return user;
}

function allowKeys(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new AuthError('提交的参数不正确。');
  }
}

function roleValue(role) {
  if (!ROLES.includes(role)) throw new AuthError('员工角色不正确。');
  return role;
}

function accountLimitKey(username) {
  return `account:${createHash('sha256').update(username).digest('hex')}`;
}

async function reserveLoginAttempt(username, pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock order is stable across processes. A small deployment-wide ceiling also bounds unknown-account hashing.
    const rules = [
      { key: 'all-logins', max: 120, seconds: 60 },
      { key: accountLimitKey(username), max: 8, seconds: 15 * 60 },
    ];
    for (const rule of rules) {
      await client.query('INSERT INTO auth_login_limits (key) VALUES ($1) ON CONFLICT (key) DO NOTHING', [rule.key]);
      const { rows: [row] } = await client.query('SELECT *, now() AS db_now FROM auth_login_limits WHERE key=$1 FOR UPDATE', [rule.key]);
      const now = new Date(row.db_now).getTime();
      if (row.blocked_until && new Date(row.blocked_until).getTime() > now) {
        const retry = Math.max(1, Math.ceil((new Date(row.blocked_until).getTime() - now) / 1000));
        throw new AuthError('登录尝试过于频繁，请稍后再试。', 429, 'LOGIN_RATE_LIMITED', retry);
      }
      const expired = now - new Date(row.window_started_at).getTime() >= rule.seconds * 1000;
      const nextAttempts = (expired ? 0 : row.attempts) + 1;
      await client.query(
        `UPDATE auth_login_limits SET attempts=$2::integer,
           window_started_at=CASE WHEN $3::boolean THEN now() ELSE window_started_at END,
           blocked_until=CASE WHEN $2::integer >= $4::integer THEN now() + $5::integer * interval '1 second' ELSE NULL END,
           updated_at=now() WHERE key=$1`,
        [rule.key, nextAttempts, expired, rule.max, rule.seconds],
      );
    }
    await client.query("DELETE FROM auth_login_limits WHERE updated_at < now() - interval '2 days'");
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function authenticateUser(input, pool = getPool()) {
  allowKeys(input, ['username', 'password']);
  const submitted = typeof input.username === 'string' ? input.username.slice(0, 256).normalize('NFKC').trim().toLowerCase() : '';
  await reserveLoginAttempt(submitted, pool);
  let username;
  try { username = normalizeUsername(input.username); } catch { username = null; }
  const { rows: [snapshot] } = username
    ? await pool.query('SELECT * FROM app_users WHERE username=$1', [username])
    : { rows: [] };
  const valid = await verifyPassword(input.password, snapshot?.password_hash);
  if (!valid || !snapshot?.active) throw new AuthError('账号或密码不正确，或账号已停用。', 401, 'INVALID_CREDENTIALS');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [current] } = await client.query('SELECT * FROM app_users WHERE id=$1 FOR UPDATE', [snapshot.id]);
    if (!current?.active || current.password_hash !== snapshot.password_hash) {
      throw new AuthError('账号或密码不正确，或账号已停用。', 401, 'INVALID_CREDENTIALS');
    }
    const token = randomBytes(32).toString('base64url');
    const { rows: [session] } = await client.query(
      "INSERT INTO sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+$3*interval '1 second') RETURNING expires_at",
      [hashSessionToken(token), current.id, SESSION_SECONDS],
    );
    await client.query('DELETE FROM sessions WHERE user_id=$1 AND expires_at<=now()', [current.id]);
    await client.query('DELETE FROM auth_login_limits WHERE key=$1', [accountLimitKey(submitted)]);
    await client.query('COMMIT');
    return { user: toUser(current), token, expiresAt: new Date(session.expires_at) };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function getSessionUser(token, pool = getPool()) {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  const { rows: [row] } = await pool.query(
    `SELECT u.* FROM sessions s JOIN app_users u ON u.id=s.user_id
       WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true`,
    [hashSessionToken(token)],
  );
  return row ? toUser(row) : null;
}

export async function revokeSession(token, pool = getPool()) {
  if (typeof token === 'string' && TOKEN.test(token)) {
    await pool.query('DELETE FROM sessions WHERE token_hash=$1', [hashSessionToken(token)]);
  }
}

async function withAccountTransaction(actor, pool, callback, requireAdmin = true) {
  if (!actor || !UUID.test(actor.id ?? '')) throw new AuthError('请先登录。', 401, 'UNAUTHENTICATED');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [locator] } = await client.query('SELECT warehouse_id FROM app_users WHERE id=$1', [actor.id]);
    if (!locator) throw new AuthError('请先登录。', 401, 'UNAUTHENTICATED');
    // Every account mutation takes this warehouse lock before any user row lock.
    // Last-admin counts and the actor's current privileges therefore use one serial transaction.
    await client.query('SELECT id FROM warehouses WHERE id=$1 FOR UPDATE', [locator.warehouse_id]);
    const { rows: [row] } = await client.query('SELECT * FROM app_users WHERE id=$1 FOR UPDATE', [actor.id]);
    if (!row?.active) throw new AuthError('账号已停用，请重新登录。', 401, 'UNAUTHENTICATED');
    const current = assertUserAccess(toUser(row), requireAdmin ? { roles: ['admin'] } : { allowPasswordChange: true });
    const value = await callback(client, current, row);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') throw new AuthError('此账号已存在，请使用其他账号。', 409, 'USERNAME_EXISTS');
    throw error;
  } finally { client.release(); }
}

export async function listUsers(actor, pool = getPool()) {
  return withAccountTransaction(actor, pool, async (client, current) => {
    const { rows } = await client.query('SELECT * FROM app_users WHERE warehouse_id=$1 ORDER BY created_at,id', [current.warehouseId]);
    return rows.map(toManagedUser);
  });
}

export async function createUser(actor, input, pool = getPool()) {
  allowKeys(input, ['username', 'displayName', 'password', 'role']);
  const username = normalizeUsername(input.username);
  const name = displayName(input.displayName);
  const role = roleValue(input.role);
  const passwordHash = await hashPassword(input.password);
  return withAccountTransaction(actor, pool, async (client, current) => {
    const { rows: [row] } = await client.query(
      `INSERT INTO app_users (id,username,display_name,password_hash,role,warehouse_id,must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING *`,
      [randomUUID(), username, name, passwordHash, role, current.warehouseId],
    );
    return toManagedUser(row);
  });
}

async function targetUser(client, current, id) {
  if (typeof id !== 'string' || !UUID.test(id)) throw new AuthError('没有找到该员工。', 404, 'USER_NOT_FOUND');
  const { rows: [row] } = await client.query('SELECT * FROM app_users WHERE id=$1 AND warehouse_id=$2 FOR UPDATE', [id, current.warehouseId]);
  if (!row) throw new AuthError('没有找到该员工。', 404, 'USER_NOT_FOUND');
  return row;
}

export async function updateUser(actor, id, input, pool = getPool()) {
  allowKeys(input, ['displayName', 'role', 'active']);
  if (Object.keys(input).length === 0) throw new AuthError('请提交要修改的员工信息。');
  if ('displayName' in input) displayName(input.displayName);
  if ('role' in input) roleValue(input.role);
  if ('active' in input && typeof input.active !== 'boolean') throw new AuthError('账号状态不正确。');
  return withAccountTransaction(actor, pool, async (client, current) => {
    const previous = await targetUser(client, current, id);
    const nextRole = input.role ?? previous.role;
    const nextActive = input.active ?? previous.active;
    if (previous.role === 'admin' && previous.active && (nextRole !== 'admin' || !nextActive)) {
      const { rows: [count] } = await client.query("SELECT count(*)::integer AS count FROM app_users WHERE warehouse_id=$1 AND role='admin' AND active=true", [current.warehouseId]);
      if (count.count <= 1) throw new AuthError('必须保留至少一名启用中的管理员。', 409, 'LAST_ADMIN');
    }
    const { rows: [row] } = await client.query(
      'UPDATE app_users SET display_name=$2,role=$3,active=$4,updated_at=now() WHERE id=$1 RETURNING *',
      [id, 'displayName' in input ? displayName(input.displayName) : previous.display_name, nextRole, nextActive],
    );
    const sessionsRevoked = previous.role !== nextRole || previous.active !== nextActive;
    if (sessionsRevoked) await client.query('DELETE FROM sessions WHERE user_id=$1', [id]);
    return { user: toManagedUser(row), sessionsRevoked };
  });
}

export async function resetUserPassword(actor, id, password, pool = getPool()) {
  const passwordHash = await hashPassword(password);
  return withAccountTransaction(actor, pool, async (client, current) => {
    await targetUser(client, current, id);
    const { rows: [row] } = await client.query('UPDATE app_users SET password_hash=$2,must_change_password=true,updated_at=now() WHERE id=$1 RETURNING *', [id, passwordHash]);
    await client.query('DELETE FROM sessions WHERE user_id=$1', [id]);
    return toManagedUser(row);
  });
}

export async function changePassword(actor, currentPassword, newPassword, pool = getPool()) {
  if (!actor || !UUID.test(actor.id ?? '')) throw new AuthError('请先登录。', 401, 'UNAUTHENTICATED');
  validatePassword(newPassword);
  if (currentPassword === newPassword) throw new AuthError('新密码不能与原密码相同。', 400, 'PASSWORD_UNCHANGED');
  const { rows: [snapshot] } = await pool.query('SELECT password_hash FROM app_users WHERE id=$1 AND active=true', [actor.id]);
  if (!await verifyPassword(currentPassword, snapshot?.password_hash) || !snapshot) {
    throw new AuthError('原密码不正确。', 400, 'WRONG_CURRENT_PASSWORD');
  }
  const nextHash = await hashPassword(newPassword);
  return withAccountTransaction(actor, pool, async (client, current, row) => {
    if (snapshot.password_hash !== row.password_hash) throw new AuthError('账号密码刚被修改，请重新登录后再试。', 409, 'PASSWORD_CHANGED');
    await client.query('UPDATE app_users SET password_hash=$2,must_change_password=false,updated_at=now() WHERE id=$1', [current.id, nextHash]);
    await client.query('DELETE FROM sessions WHERE user_id=$1', [current.id]);
    return { ok: true };
  }, false);
}

export async function createInitialAdmin(input, pool = getPool()) {
  allowKeys(input, ['username', 'displayName', 'password']);
  const username = normalizeUsername(input.username);
  const name = displayName(input.displayName);
  const passwordHash = await hashPassword(input.password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(173514, 1)');
    const { rows: [existing] } = await client.query("SELECT count(*)::integer AS count FROM app_users WHERE role='admin'");
    if (existing.count > 0) throw new AuthError('管理员已存在，初始化已停止；不会覆盖或重置已有账号。', 409, 'ALREADY_INITIALIZED');
    // Never silently repurpose an existing staff-only database into a new installation.
    const { rows: [users] } = await client.query('SELECT count(*)::integer AS count FROM app_users');
    if (users.count > 0) throw new AuthError('已存在员工数据，请由现有管理员处理账号。', 409, 'ALREADY_INITIALIZED');
    const { rows: warehouses } = await client.query('SELECT * FROM warehouses ORDER BY created_at,id FOR UPDATE');
    if (warehouses.length > 1) throw new AuthError('存在多个仓库，请先确认数据库配置。', 409, 'WAREHOUSE_CONFIGURATION');
    let warehouseId = warehouses[0]?.id;
    if (!warehouseId) {
      warehouseId = randomUUID();
      await client.query('INSERT INTO warehouses (id,code,name) VALUES ($1,$2,$3)', [warehouseId, 'MAIN', '主仓库']);
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO app_users (id,username,display_name,password_hash,role,active,must_change_password,warehouse_id)
       VALUES ($1,$2,$3,$4,'admin',true,false,$5) RETURNING *`,
      [randomUUID(), username, name, passwordHash, warehouseId],
    );
    await client.query('COMMIT');
    return toUser(row);
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') throw new AuthError('管理员初始化冲突，请检查已有账号。', 409, 'ALREADY_INITIALIZED');
    throw error;
  } finally { client.release(); }
}
