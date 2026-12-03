import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releasePattern = /^(?:[a-f0-9]{40}|local-[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const migrationPattern = /^\d+_[a-z0-9_-]+\.sql$/i;
const checksumPattern = /^[a-f0-9]{64}$/;
const checksum = value => createHash('sha256').update(value).digest('hex');

export function assertManifest(manifest, expectedId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('发布清单格式无效。');
  if (!releasePattern.test(manifest.releaseId || '') || manifest.releaseId.length > 100 || (expectedId && manifest.releaseId !== expectedId)) throw new Error('镜像版本与请求的版本不一致。');
  if (manifest.apiCompatibility !== 1) throw new Error('接口兼容版本已变化，不能自动发布。');
  if (!manifest.migrations || typeof manifest.migrations !== 'object' || Array.isArray(manifest.migrations)) throw new Error('发布清单缺少数据库校验值。');
  const entries = Object.entries(manifest.migrations);
  if (!entries.length || entries.some(([name, hash]) => !migrationPattern.test(name) || typeof hash !== 'string' || !checksumPattern.test(hash))) throw new Error('发布清单中的数据库校验值无效。');
  return manifest;
}

export function assertSchema(manifest, rows) {
  assertManifest(manifest);
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row.name !== 'string' || seen.has(row.name) || !Object.hasOwn(manifest.migrations, row.name) || manifest.migrations[row.name] !== row.checksum) throw new Error('数据库迁移名称或校验值与镜像不一致；自动发布已停止，数据库未修改。');
    seen.add(row.name);
  }
  if (seen.size !== Object.keys(manifest.migrations).length) throw new Error('镜像包含尚未执行的数据库迁移；请安排单独的维护升级，自动发布不会执行迁移。');
}

export async function loadManifest(expectedId, directory = root) {
  const manifest = assertManifest(JSON.parse(await readFile(join(directory, 'release.json'), 'utf8')), expectedId);
  if (directory === root && process.env.RELEASE_ID !== manifest.releaseId) throw new Error('镜像运行环境与发布清单版本不一致。');
  const migrationDirectory = join(directory, 'db', 'migrations');
  const files = (await readdir(migrationDirectory)).filter(name => migrationPattern.test(name)).sort();
  const rows = await Promise.all(files.map(async name => ({ name, checksum: checksum(await readFile(join(migrationDirectory, name))) })));
  assertSchema(manifest, rows);
  return manifest;
}

export function parseArchiveRows(text) {
  const rows = text.trim().split('\n').map(line => {
    const parts = line.trimEnd().split('\t');
    if (parts.length !== 2 || !migrationPattern.test(parts[0]) || !checksumPattern.test(parts[1])) throw new Error('备份数据库版本记录无效。');
    return { name: parts[0], checksum: parts[1] };
  });
  return rows;
}

async function verifyDatabase(manifest, requireEmpty = false) {
  const { getPool, closePool } = await import('../lib/db.mjs');
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN READ ONLY');
    if (requireEmpty) {
      const { assertEmptyDatabase } = await import('../lib/migration-safety.mjs');
      await assertEmptyDatabase(client);
    } else {
      const result = await client.query('SELECT name, checksum FROM public.schema_migrations ORDER BY name');
      assertSchema(manifest, result.rows);
    }
    await client.query('COMMIT');
  } finally {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* Preserve the original validation failure. */ }
      client.release();
    }
    await closePool();
  }
}

async function firstStaticFile(directory, prefix = '') {
  for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isFile() && item.name.endsWith('.js')) return relative;
    if (item.isDirectory()) {
      const result = await firstStaticFile(join(directory, item.name), relative);
      if (result) return result;
    }
  }
}

async function probe(baseUrl, expectedId, assets) {
  if (!['http://127.0.0.1:3000', 'http://gateway:8080'].includes(baseUrl)) throw new Error('健康检查地址无效。');
  for (const path of ['/api/health', '/api/version']) {
    const response = await fetch(`${baseUrl}${path}`, { cache: 'no-store', signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error(`发布健康检查失败：${path} HTTP ${response.status}`);
    const value = await response.json();
    if (path === '/api/health' && value.status !== 'ok') throw new Error('数据库健康检查未通过。');
    if (path === '/api/version' && (value.releaseId !== expectedId || value.apiCompatibility !== 1)) throw new Error('流量入口返回了错误的发布版本或接口版本。');
  }
  if (assets) {
    const relative = await firstStaticFile(join(root, '.next', 'static'));
    if (!relative) throw new Error('镜像缺少浏览器静态资源。');
    const assetPath = relative.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(`${baseUrl}/releases/${expectedId}/_next/static/${assetPath}`, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok || checksum(Buffer.from(await response.arrayBuffer())) !== checksum(await readFile(join(root, '.next', 'static', relative)))) throw new Error('新版本静态资源未正确提供，已停止发布。');
  }
}

async function main() {
  const [mode, first, second, third] = process.argv.slice(2);
  if (mode === '--probe' && releasePattern.test(second || '') && (!third || third === '--assets') && process.argv.length <= 6) {
    await probe(first, second, third === '--assets');
    return;
  }
  if (!['--metadata', '--schema', '--archive-schema', '--empty-database'].includes(mode) || !releasePattern.test(first || '') || second !== undefined) throw new Error('发布检查参数无效。');
  const manifest = await loadManifest(first);
  if (mode === '--schema' || mode === '--empty-database') await verifyDatabase(manifest, mode === '--empty-database');
  if (mode === '--archive-schema') {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    assertSchema(manifest, parseArchiveRows(text));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`发布检查失败：${error.message}`); process.exitCode = 1; });
}
