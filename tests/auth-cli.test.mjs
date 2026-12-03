import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

test('interactive administrator bootstrap hides both password entries and cannot reset an existing installation', {
  skip: !process.env.TEST_DATABASE_URL ? 'Set TEST_DATABASE_URL for PostgreSQL tests.' : !hasPython ? 'TTY smoke test requires Python 3 on Linux.' : false,
}, async () => {
  const schema = `auth_cli_${randomUUID().replaceAll('-', '')}`;
  const setup = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, options: `-c search_path=${schema}` });
  const connection = new URL(process.env.TEST_DATABASE_URL);
  connection.searchParams.set('options', `-c search_path=${schema}`);
  const environment = {
    ...process.env,
    DATABASE_URL: connection.toString(),
    AUTH_TEST_NODE: process.execPath,
    AUTH_TEST_SCRIPT: new URL('../scripts/create-admin.mjs', import.meta.url).pathname,
    AUTH_TEST_PASSWORD: 'TTY-test-only-password-2026!',
  };
  // A real pseudoterminal exercises raw mode. Only booleans and an exit code leave the subprocess;
  // neither the terminal transcript nor connection details are printed, even if the check fails.
  const python = String.raw`
import os, pty, select, subprocess, time, json
master, slave = pty.openpty()
process = subprocess.Popen([os.environ['AUTH_TEST_NODE'], os.environ['AUTH_TEST_SCRIPT']], stdin=slave, stdout=slave, stderr=slave, env=os.environ)
os.close(slave)
password = os.environ['AUTH_TEST_PASSWORD'].encode()
steps = [
  ('管理员账号（'.encode(), b'pty.owner\n'),
  ('管理员姓名：'.encode(), '测试管理员\n'.encode()),
  ('密码（12–128 个字符，不回显）：'.encode(), password + b'\n'),
  ('再次输入密码（不回显）：'.encode(), password + b'\n'),
]
transcript = b''
pending = b''
step = 0
deadline = time.monotonic() + 20
while time.monotonic() < deadline:
    readable, _, _ = select.select([master], [], [], .1)
    if readable:
        try: data = os.read(master, 65536)
        except OSError: break
        if not data: break
        transcript += data
        pending += data
        if step < len(steps) and steps[step][0] in pending:
            os.write(master, steps[step][1])
            pending = b''
            step += 1
    if process.poll() is not None and not readable: break
if process.poll() is None: process.kill()
code = process.wait()
os.close(master)
print(json.dumps({'exitCode': code, 'passwordEchoed': password in transcript, 'promptsCompleted': step, 'created': '已创建'.encode() in transcript, 'alreadyExists': '已有账号'.encode() in transcript}))
`;
  try {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../db/migrations/001_auth.sql', import.meta.url), 'utf8'));
    const first = JSON.parse((await execFileAsync('python3', ['-c', python], { env: environment, timeout: 25000 })).stdout);
    assert.deepEqual(first, { exitCode: 0, passwordEchoed: false, promptsCompleted: 4, created: true, alreadyExists: false });
    const record = (await pool.query('SELECT username,role,must_change_password,password_hash FROM app_users')).rows;
    assert.equal(record.length, 1);
    assert.equal(record[0].username, 'pty.owner');
    assert.equal(record[0].role, 'admin');
    assert.equal(record[0].must_change_password, false);
    const originalHash = record[0].password_hash;
    const second = JSON.parse((await execFileAsync('python3', ['-c', python], { env: environment, timeout: 25000 })).stdout);
    assert.deepEqual(second, { exitCode: 1, passwordEchoed: false, promptsCompleted: 0, created: false, alreadyExists: true });
    assert.equal((await pool.query('SELECT password_hash FROM app_users')).rows[0].password_hash, originalHash);
    const nonInteractive = spawnSync(process.execPath, [environment.AUTH_TEST_SCRIPT], { env: environment, encoding: 'utf8' });
    assert.equal(nonInteractive.status, 1);
    assert.match(nonInteractive.stderr, /交互终端/);
  } finally {
    await pool.end();
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await setup.end();
  }
});
