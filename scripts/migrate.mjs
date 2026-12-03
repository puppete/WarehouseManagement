import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from '../lib/db.mjs';
import { assertEmptyDatabase } from '../lib/migration-safety.mjs';

const args = process.argv.slice(2);
const initialOnly = args.length === 1 && args[0] === '--initial-only';
if (args.length && !initialOnly) {
  console.error('用法：node scripts/migrate.mjs [--initial-only]');
  process.exit(2);
}
const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const db = getPool();
const client = await db.connect();
try {
  // A session lock prevents two app starts from applying migrations together.
  await client.query("SELECT pg_advisory_lock(hashtext('cangxu-schema-migrations'))");
  if (initialOnly) await assertEmptyDatabase(client);
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const files = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();
  for (const name of files) {
    const sql = await readFile(join(directory, name), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const previous = await client.query('SELECT checksum FROM schema_migrations WHERE name=$1', [name]);
    if (previous.rowCount) {
      if (previous.rows[0].checksum !== checksum) throw new Error(`已执行的迁移文件被修改：${name}。请保留旧文件并新增迁移。`);
      continue;
    }
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)', [name, checksum]);
      await client.query('COMMIT');
      console.log(`数据库迁移完成：${name}`);
    } catch (error) { await client.query('ROLLBACK'); throw error; }
  }
  console.log('数据库结构已就绪。');
} catch (error) {
  console.error('数据库迁移失败：', error.message);
  process.exitCode = 1;
} finally {
  try { await client.query("SELECT pg_advisory_unlock(hashtext('cangxu-schema-migrations'))"); } catch { /* connection may be lost */ }
  client.release();
  await closePool();
}
