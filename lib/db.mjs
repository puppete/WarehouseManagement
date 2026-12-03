import pg from 'pg';

let pool;
export function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL 未配置，请先完成服务器配置。');
  const requested = Number(process.env.DATABASE_POOL_SIZE || 20);
  pool = new pg.Pool({
    connectionString,
    max: Number.isInteger(requested) && requested >= 2 && requested <= 100 ? requested : 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000,
    application_name: 'cangxu-wms',
  });
  pool.on('error', error => console.error('数据库连接中断', { code: error.code || 'unknown' }));
  return pool;
}

export async function withTransaction(database, callback) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* retain the original error */ }
    throw error;
  } finally { client.release(); }
}

export async function closePool() {
  if (pool) { const current = pool; pool = undefined; await current.end(); }
}
