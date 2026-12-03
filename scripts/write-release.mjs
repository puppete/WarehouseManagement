import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const releaseId = process.env.RELEASE_ID || 'development';
if (!/^(?:[a-f0-9]{40}|local-[a-z0-9]+(?:-[a-z0-9]+)*|development)$/.test(releaseId) || releaseId.length > 100) {
  throw new Error('RELEASE_ID must be a commit SHA, local-* release, or development.');
}
const directory = join(root, 'db', 'migrations');
const names = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();
const migrations = {};
for (const name of names) migrations[name] = createHash('sha256').update(await readFile(join(directory, name))).digest('hex');
await writeFile(join(root, 'release.json'), JSON.stringify({ releaseId, apiCompatibility: 1, migrations }, null, 2) + '\n');
console.log(`Release metadata written: ${releaseId}`);
