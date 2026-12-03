import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, chmod, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { assertManifest, assertSchema, loadManifest, parseArchiveRows } from '../scripts/check-release.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const oldId = '1'.repeat(40), newId = '2'.repeat(40);
const oldImage = `ghcr.io/acme/cangxu@sha256:${'a'.repeat(64)}`;
const newImage = `ghcr.io/acme/cangxu@sha256:${'b'.repeat(64)}`;
const hash = 'a'.repeat(64);
const manifest = { releaseId: newId, apiCompatibility: 1, migrations: { '001_auth.sql': hash } };
const stateText = (slot = 'blue') => `WMS_ACTIVE_SLOT=${slot}\nWMS_RELEASE_ID=${slot === 'blue' ? oldId : newId}\nWMS_BLUE_IMAGE=${oldImage}\nWMS_GREEN_IMAGE=${slot === 'blue' ? oldImage : newImage}\n`;

// This executable simulates Docker command outcomes. It does not claim to test
// Docker networking, Caddy itself, image building, or a real PostgreSQL server.
const mockDocker = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2), root = process.env.WMS_MOCK_ROOT;
const statePath = path.join(root, 'mock.json');
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const runtime = path.join(root, 'deploy', 'runtime');
const env = file => fs.existsSync(file) ? Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split('\n').map(x=>{const i=x.indexOf('=');return [x.slice(0,i),x.slice(i+1)];})) : {};
const committed = env(path.join(runtime, 'current.env'));
fs.appendFileSync(path.join(root, 'events.jsonl'), JSON.stringify({args, route:state.route, committedSlot:committed.WMS_ACTIVE_SLOT, running:[...state.running]})+'\n');
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const fail = message => { process.stderr.write('MOCK: '+message+'\n'); save(); process.exit(1); };
const once = name => { if (state.failure === name && !state.failed) { state.failed=true; return true; } return false; };
if (args[0] === 'pull') {
  if (state.pausePull) {
    const marker=path.join(root,'pull.waiting'); fs.writeFileSync(marker,'waiting');
    const limit=Date.now()+10000;
    while(!fs.existsSync(marker+'.continue')) { if(Date.now()>limit)fail('mock pull timed out'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); }
  }
  if(once('pull'))fail('image pull rejected');
} else if (args[0] === 'build') {
  const image=args[args.indexOf('--tag')+1], release=args[args.indexOf('--build-arg')+1].split('=')[1];
  state.images[image]=release;
} else if (args[0] === 'image' && args[1] === 'inspect') {
  process.stdout.write((state.images[args.at(-1)] || 'missing')+'\n');
} else if (args[0] === 'run') {
  if(args.includes('--metadata') && once('metadata'))fail('manifest mismatch');
} else if (args[0] === 'create') {
  process.stdout.write('mock-extract-container\n');
} else if (args[0] === 'cp') {
  fs.mkdirSync(path.join(args[2],'chunks'),{recursive:true});
  fs.writeFileSync(path.join(args[2],'chunks','test.js'),'console.log("asset")');
} else if (args[0] === 'rm') {
} else if (args[0] === 'compose') {
  const commands=['version','exec','run','up','stop','ps','logs','start'];
  const index=args.findIndex((v,i)=>i>0 && commands.includes(v));
  if(index<0)fail('unsupported compose command '+args.join(' '));
  const command=args[index], tail=args.slice(index+1);
  let config={};
  for(let i=1;i<index;i++)if(args[i]==='--env-file')config={...config,...env(args[++i])};
  const imageFor=service=>config[service==='app_blue'?'WMS_BLUE_IMAGE':'WMS_GREEN_IMAGE'];
  const expectedFor=service=>state.images[imageFor(service)];
  if(command==='version')process.stdout.write('Docker Compose MOCK\n');
  else if(command==='ps'){
    const service=tail.at(-1);
    if(tail.includes('-q')&&state.running.includes(service))process.stdout.write('mock-'+service+'\n');
  }else if(command==='up'){
    const service=tail.at(-1);
    if(!state.running.includes(service))state.running.push(service);
    if(service.startsWith('app_'))state.appIds[service]=expectedFor(service);
    if(service==='gateway'){
      const caddy=fs.readFileSync(path.join(runtime,'gateway','Caddyfile'),'utf8');
      state.route=/reverse_proxy app_(blue|green):3000/.exec(caddy)[1];
    }
    if(service==='app_green'&&once('candidate-health'))fail('candidate health failed');
  }else if(command==='run'){
    if(tail.includes('--empty-database')&&once('existing-database'))fail('database already has data; refusing bootstrap');
    if(tail.includes('scripts/migrate.mjs'))state.migrations++;
    if(tail.includes('--schema')&&tail.at(-1)===process.env.WMS_MOCK_NEW_ID&&once('schema'))fail('schema incompatible');
  }else if(command==='exec'){
    const service=tail[0]==='-T'?tail[1]:tail[0];
    if(tail.includes('--probe')){
      const at=tail.indexOf('--probe'), target=tail[at+1], id=tail[at+2];
      if(!state.running.includes(service))fail('probe app stopped');
      if(target==='http://127.0.0.1:3000'&&service==='app_green'&&once('candidate-version'))fail('wrong candidate version');
      if(target==='http://gateway:8080'){
        if(state.appIds['app_'+state.route]!==id)fail('gateway routes wrong version');
        if(state.route==='green'&&(once('post-probe')||once('rollback-reload')))fail('post-cutover probe failed');
      }else if(state.appIds[service]!==id)fail('direct probe wrong version');
    }
    if(service==='gateway'&&tail.includes('validate')&&once('validate'))fail('candidate caddy invalid');
    if(service==='gateway'&&tail.includes('reload')){
      const caddy=fs.readFileSync(path.join(runtime,'gateway','Caddyfile'),'utf8');
      const next=/reverse_proxy app_(blue|green):3000/.exec(caddy)[1];
      if(next==='green'&&once('reload'))fail('atomic reload rejected; old route retained');
      if(next==='blue'&&state.failure==='rollback-reload'&&state.failed)fail('rollback reload unavailable');
      state.route=next;
    }
  }else if(command==='stop'){
    for(const service of tail.filter(x=>/^app_(blue|green)$/.test(x))){
      if(service==='app_blue'&&once('stop-old'))fail('old process refused stop');
      state.running=state.running.filter(x=>x!==service);
    }
  }else if(command==='start'){
    const service=tail.at(-1);if(!state.running.includes(service))state.running.push(service);
  }
}else fail('unsupported command '+args.join(' '));
save();
`;

async function fixture(t, { failure = null, initialized = true, pausePull = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cangxu-deploy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'deploy', 'runtime', 'gateway'), { recursive: true });
  await mkdir(join(directory, 'bin'));
  for (const file of ['wms', 'compose.yaml', 'compose.https.yaml', 'deploy/common.sh', 'deploy/release.sh', 'deploy/up.sh', 'deploy/upgrade.sh', 'deploy/backup.sh', 'deploy/restore.sh']) await copyFile(join(project, file), join(directory, file));
  await chmod(join(directory, 'wms'), 0o755);
  await writeFile(join(directory, '.env'), `DEPLOY_MODE=local\nAPP_ORIGIN=http://localhost:3000\nAPP_PORT=3000\nDB_ADMIN_PASSWORD=${'c'.repeat(64)}\nDB_APP_PASSWORD=${'d'.repeat(64)}\n`);
  await writeFile(join(directory, 'bin', 'docker'), mockDocker, { mode: 0o755 });
  await writeFile(join(directory, 'bin', 'sleep'), '#!/bin/sh\nprintf \'{"sleep":"%s"}\\n\' "$1" >> "$WMS_MOCK_ROOT/events.jsonl"\n', { mode: 0o755 });
  await writeFile(join(directory, 'events.jsonl'), '');
  await writeFile(join(directory, 'mock.json'), JSON.stringify({ failure, pausePull, failed: false, route: 'blue', migrations: 0, running: initialized ? ['db', 'app_blue', 'gateway'] : [], images: { [oldImage]: oldId, [newImage]: newId }, appIds: { app_blue: oldId } }));
  if (initialized) {
    await writeFile(join(directory, 'deploy', 'runtime', 'current.env'), stateText());
    await writeFile(join(directory, 'deploy', 'runtime', 'gateway', 'Caddyfile'), ':8080 {\n reverse_proxy app_blue:3000\n}\n');
    await mkdir(join(directory, 'deploy', 'runtime', 'assets', oldId, '_next', 'static'), { recursive: true });
    await mkdir(join(directory, 'deploy', 'runtime', 'manifests'), { recursive: true });
    await writeFile(join(directory, 'deploy', 'runtime', 'assets', oldId, '_next', 'static', 'old.js'), 'old asset retained');
    await writeFile(join(directory, 'deploy', 'runtime', 'manifests', `${oldId}.image`), `${oldImage}\n`);
  }
  const environment = { ...process.env, PATH: `${join(directory, 'bin')}:${process.env.PATH}`, WMS_MOCK_ROOT: directory, WMS_MOCK_NEW_ID: newId };
  const start = (args = ['release', newImage, newId]) => {
    const child = spawn('bash', [join(directory, 'wms'), ...args], { cwd: directory, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', value => output += value);
    child.stderr.on('data', value => output += value);
    return { child, done: new Promise((resolveResult, reject) => { child.on('error', reject); child.on('exit', code => resolveResult({ code, output })); }) };
  };
  return {
    directory, start, run: async args => start(args).done,
    state: async () => JSON.parse(await readFile(join(directory, 'mock.json'), 'utf8')),
    events: async () => (await readFile(join(directory, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse),
    committed: () => readFile(join(directory, 'deploy', 'runtime', 'current.env'), 'utf8'),
  };
}

function assertNoDatabaseMutation(events) {
  assert.equal(events.some(event => event.args?.some(arg => /migrate[.]mjs|pg_restore|DROP|DELETE|down/.test(arg))), false, 'release must never migrate, restore, or remove data');
  assert.equal(events.some(event => event.args?.includes('stop') && event.args.at(-1) === 'db'), false);
}

async function exists(path) { try { await access(path); return true; } catch { return false; } }

async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error('Timed out waiting for test condition');
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}

test('release guard accepts only exact migration sets and compatible API version', () => {
  assert.equal(assertManifest(manifest, newId), manifest);
  assert.doesNotThrow(() => assertSchema(manifest, [{ name: '001_auth.sql', checksum: hash }]));
  for (const invalid of [[], [{ name: '001_auth.sql', checksum: 'b'.repeat(64) }], [{ name: 'extra.sql', checksum: hash }], [{ name: '001_auth.sql', checksum: hash }, { name: '002_new.sql', checksum: hash }], [{ name: '001_auth.sql', checksum: hash }, { name: '001_auth.sql', checksum: hash }]]) assert.throws(() => assertSchema(manifest, invalid));
  for (const invalid of [{ ...manifest, apiCompatibility: 2 }, { ...manifest, apiCompatibility: '1' }, { ...manifest, releaseId: '../escape' }, { ...manifest, migrations: {} }, { ...manifest, migrations: { '../001_auth.sql': hash } }]) assert.throws(() => assertManifest(invalid, newId));
  assert.throws(() => assertManifest(manifest, oldId));
});

test('release guard detects modified or unlisted migration files inside image metadata', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cangxu-manifest-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'db', 'migrations'), { recursive: true });
  const sql = 'SELECT 1;\n';
  const value = { ...manifest, migrations: { '001_auth.sql': createHash('sha256').update(sql).digest('hex') } };
  await writeFile(join(directory, 'release.json'), JSON.stringify(value));
  await writeFile(join(directory, 'db', 'migrations', '001_auth.sql'), sql);
  assert.deepEqual(await loadManifest(newId, directory), value);
  await writeFile(join(directory, 'db', 'migrations', '001_auth.sql'), 'SELECT 2;\n');
  await assert.rejects(loadManifest(newId, directory));
  await writeFile(join(directory, 'db', 'migrations', '001_auth.sql'), sql);
  await writeFile(join(directory, 'db', 'migrations', '002_extra.sql'), sql);
  await assert.rejects(loadManifest(newId, directory));
});

test('backup schema parser rejects malformed, missing, and duplicate migration records', () => {
  assert.deepEqual(parseArchiveRows(`001_auth.sql\t${hash}\n`), [{ name: '001_auth.sql', checksum: hash }]);
  for (const text of ['', `001_auth.sql ${hash}`, `001_auth.sql\t${hash}\textra`, `../001_auth.sql\t${hash}`]) assert.throws(() => parseArchiveRows(text));
  assert.throws(() => assertSchema(manifest, parseArchiveRows(`001_auth.sql\t${hash}\n001_auth.sql\t${hash}\n`)));
});

test('mocked Docker: release checks candidate, atomically switches, commits, drains old slot and retains old assets', async t => {
  const f = await fixture(t);
  const result = await f.run();
  assert.equal(result.code, 0, result.output);
  const state = await f.state();
  assert.equal(state.route, 'green');
  assert.deepEqual(state.running.sort(), ['app_green', 'db', 'gateway']);
  assert.match(await f.committed(), /WMS_ACTIVE_SLOT=green/);
  assert.equal(await readFile(join(f.directory, 'deploy', 'runtime', 'assets', oldId, '_next', 'static', 'old.js'), 'utf8'), 'old asset retained');
  assert.equal(await exists(join(f.directory, 'deploy', 'runtime', 'assets', newId, '_next', 'static', 'chunks', 'test.js')), true);
  const events = await f.events();
  const candidateUp = events.findIndex(e => e.args?.includes('up') && e.args.at(-1) === 'app_green');
  const directProbe = events.findIndex(e => e.args?.includes('--probe') && e.args.includes('http://127.0.0.1:3000'));
  const reload = events.findIndex(e => e.args?.includes('reload'));
  const stopOld = events.findIndex(e => e.args?.includes('stop') && e.args.at(-1) === 'app_blue');
  assert.ok(candidateUp >= 0 && directProbe > candidateUp && reload > directProbe && stopOld > reload);
  assert.equal(events[candidateUp].route, 'blue');
  assert.equal(events[stopOld].committedSlot, 'green');
  assert.equal(events.some(e => e.sleep === '60'), true);
  assert.equal(events.some(e => e.args?.includes('up') && e.args.at(-1) === 'gateway'), false, 'normal release never recreates the stable gateway');
  assert.equal(await exists(join(f.directory, 'deploy', 'runtime', 'transaction')), false);
  assertNoDatabaseMutation(events);
});

for (const failure of ['pull', 'metadata', 'schema', 'candidate-health', 'candidate-version', 'validate', 'reload', 'post-probe']) {
  test(`mocked Docker: ${failure} failure leaves the old route and database intact`, async t => {
    const f = await fixture(t, { failure });
    const result = await f.run();
    assert.notEqual(result.code, 0, result.output);
    assert.equal((await f.state()).route, 'blue');
    assert.equal((await f.state()).running.includes('app_blue'), true);
    assert.equal((await f.state()).running.includes('app_green'), false);
    assert.equal(await f.committed(), stateText());
    assertNoDatabaseMutation(await f.events());
  });
}

test('mocked Docker: a rollback transport failure keeps both processes and a recovery journal', async t => {
  const f = await fixture(t, { failure: 'rollback-reload' });
  const result = await f.run();
  assert.notEqual(result.code, 0);
  assert.deepEqual((await f.state()).running.sort(), ['app_blue', 'app_green', 'db', 'gateway']);
  assert.equal((await f.state()).route, 'green');
  assert.equal(await f.committed(), stateText());
  assert.equal(await exists(join(f.directory, 'deploy', 'runtime', 'transaction')), true);
  assert.match(result.output, /已保留两个实例/);
});

test('mocked Docker: failure to stop old slot does not undo an already committed release', async t => {
  const f = await fixture(t, { failure: 'stop-old' });
  assert.notEqual((await f.run()).code, 0);
  assert.equal((await f.state()).route, 'green');
  assert.match(await f.committed(), /WMS_ACTIVE_SLOT=green/);
  assert.equal(await exists(join(f.directory, 'deploy', 'runtime', 'transaction')), true);
  const retry = await f.run();
  assert.equal(retry.code, 0, retry.output);
  assert.equal((await f.state()).running.includes('app_blue'), false);
  assert.equal(await exists(join(f.directory, 'deploy', 'runtime', 'transaction')), false);
});

test('mocked Docker: interrupted uncommitted cutover recovers old route before reusing the spare slot', async t => {
  const f = await fixture(t);
  const transaction = join(f.directory, 'deploy', 'runtime', 'transaction');
  await mkdir(transaction);
  await writeFile(join(transaction, 'old.env'), stateText());
  await writeFile(join(transaction, 'new.env'), stateText('green'));
  const state = await f.state();
  state.route = 'green'; state.running.push('app_green'); state.appIds.app_green = newId;
  await writeFile(join(f.directory, 'mock.json'), JSON.stringify(state));
  const result = await f.run();
  assert.equal(result.code, 0, result.output);
  const events = await f.events();
  const firstReload = events.findIndex(e => e.args?.includes('reload'));
  const oldGreenStop = events.findIndex(e => e.args?.includes('stop') && e.args.at(-1) === 'app_green');
  const newGreenUp = events.findIndex(e => e.args?.includes('up') && e.args.at(-1) === 'app_green');
  assert.ok(firstReload >= 0 && oldGreenStop > firstReload && newGreenUp > oldGreenStop);
  assert.equal(events[oldGreenStop].route, 'blue');
  assert.equal((await f.state()).route, 'green');
  assertNoDatabaseMutation(events);
});

test('mocked Docker with real flock: a concurrent release fails before touching either application', async t => {
  const f = await fixture(t, { pausePull: true });
  const first = f.start();
  t.after(() => { if (first.child.exitCode === null) first.child.kill('SIGKILL'); });
  const marker = join(f.directory, 'pull.waiting');
  await until(() => exists(marker));
  const before = (await f.events()).length;
  const second = await f.run();
  assert.equal(second.code, 75, second.output);
  const additions = (await f.events()).slice(before).filter(e => e.args);
  assert.equal(additions.every(e => e.args.includes('version')), true);
  await writeFile(`${marker}.continue`, 'continue');
  const result = await first.done;
  assert.equal(result.code, 0, result.output);
  assert.equal((await f.state()).route, 'green');
});

test('mocked Docker: mutable image references and command-shaped arguments are rejected', async t => {
  const f = await fixture(t);
  for (const args of [['release', 'ghcr.io/acme/cangxu:latest', newId], ['release', newImage, `${newId};touch bad`], ['release', '$(touch bad)', newId]]) {
    assert.notEqual((await f.run(args)).code, 0);
  }
  assert.equal((await f.state()).route, 'blue');
  assert.equal(await exists(join(f.directory, 'bad')), false);
  assert.equal((await f.events()).filter(e => e.args).every(e => e.args.includes('version')), true);
});

test('mocked Docker: first up migrates once; repeated up reuses the active image without migrating or rebuilding', async t => {
  const f = await fixture(t, { initialized: false });
  const initial = await f.run(['up']);
  assert.equal(initial.code, 0, initial.output);
  assert.equal((await f.state()).migrations, 1);
  const committed = await f.committed();
  const second = await f.run(['up']);
  assert.equal(second.code, 0, second.output);
  assert.equal((await f.state()).migrations, 1);
  assert.equal(await f.committed(), committed);
  assert.equal((await f.events()).filter(e => e.args?.[0] === 'build').length, 1);
});

test('deployment shell syntax and persistent volume identity remain valid', async () => {
  const scripts = ['wms', 'deploy/common.sh', 'deploy/up.sh', 'deploy/release.sh', 'deploy/upgrade.sh', 'deploy/backup.sh', 'deploy/restore.sh'];
  for (const script of scripts) {
    const result = spawnSync('bash', ['-n', join(project, script)], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const compose = await readFile(join(project, 'compose.yaml'), 'utf8');
  assert.match(compose, /name: cangxu-wms_warehouse_data/);
  assert.match(compose, /127[.]0[.]0[.]1:\$\{APP_PORT:-3000\}:8080/);
  const entrypoint = await readFile(join(project, 'deploy/entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /check-release[.]mjs --schema/);
  assert.doesNotMatch(entrypoint, /migrate[.]mjs/);
});

test('mocked Docker: missing deployment state with an existing database refuses all migrations', async t => {
  const f = await fixture(t, { initialized: false, failure: 'existing-database' });
  const result = await f.run(['up']);
  assert.notEqual(result.code, 0, result.output);
  assert.equal((await f.state()).migrations, 0);
  assert.equal(await exists(join(f.directory, 'deploy', 'runtime', 'current.env')), false);
  assert.equal((await f.state()).running.some(service => service.startsWith('app_')), false);
  assertNoDatabaseMutation(await f.events());
});
